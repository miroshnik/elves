#!/usr/bin/env bun
/**
 * test-break — a check by breaking: can the check fail. Applies an edit to the project's source, runs the test command,
 * expects red and always rolls the edit back; prints ✅ (failed) / ❌ (didn't fail) for each break. The agent picks the
 * break for one check — this is a proof, not mutation testing.
 *
 *   bun test-break.ts --file <file> --find <fragment> --replace <replacement> [--name <name>] [--no-baseline] -- <test command…>
 *   bun test-break.ts --plan breaks.json [--no-baseline] [-- <test command…>]
 *   bun test-break.ts --restore
 *
 * A plan is JSON `[{ name, file, find, replace, cmd? }]`: `cmd` — a string for `sh -c`, without it — the command after
 * `--`. The `find` fragment occurs in the file exactly once. Each break is a separate run: the first red test in a serial
 * group hides the rest. Before the breaks — a baseline run of each command: red even without a break, ✅ would prove
 * nothing — code 2 (`--no-baseline` skips it).
 *
 * What a run left running — a server its test started — is stopped when it ends, with a line about it (leftovers.ts of
 * the slot skill, tests/capabilities/slot/leftovers).
 *
 * Rollback: after the run; on SIGINT, SIGTERM, SIGHUP the test command is killed together with its processes and the
 * file is restored. For an abort with no chance of rollback (kill -9, a closed session) a journal is written before the
 * break (`.git/test-break.json`, outside git — `.test-break.json`), and the next run or `--restore` restores the file
 * from it; the file was edited after the abort — the journal doesn't touch it, code 2. Codes: 0 — failed on every break,
 * 1 — there is a ❌, 2 — a call error, a red baseline run, the journal not applied.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { leftLines, runMark, stopLeft } from "../../slot/scripts/leftovers.ts";

const USAGE = [
  "test-break --file <file> --find <fragment> --replace <replacement> [--name <name>] [--no-baseline] -- <test command…>",
  "test-break --plan breaks.json [--no-baseline] [-- <test command…>]",
  "test-break --restore",
].join("\n");
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

Proves that a check can fail: breaks the code, runs the test command, expects it to fail and restores the code.
A ✅ line means that the command failed on the break, a ❌ line that it didn't notice it.

  --file, --find, --replace   The break: in this file the fragment, which must occur exactly once, is replaced.
  --plan                      Several breaks from a JSON file, [{ name, file, find, replace, cmd? }], with a run for each.
                              cmd is a shell command to run instead of the one after --.
  --no-baseline               Skips the first run without a break, which must be green.
  --restore                   Restores the file after a run that was killed. The next run does it too. A file that has been
                              edited since is left alone.

Exit codes: 0 — the command failed on every break, 1 — some break wasn't noticed, 2 — a wrong call, a failed run without a
break, or a file that couldn't be restored.

Examples:
  test-break --file src/audit.ts --find "writeAudit(" --replace "void (" -- bun test tests/standards/audit
  test-break --plan breaks.json -- bun test`;

interface Break {
  name: string;
  file: string;
  find: string;
  replace: string;
  cmd?: string;
}

/** The test command: argv after `--` or a plan string for `sh -c`. */
type Command = string[];

/** A record of an applied break: by it the next run restores the file if the rollback didn't happen. */
interface Journal {
  name: string;
  file: string;
  original: string;
  broken: string;
}

class Failure extends Error {}

function journalPath(): string {
  const r = spawnSync("git", ["rev-parse", "--git-path", "test-break.json"], {
    encoding: "utf8",
  });
  return r.status === 0 && r.stdout.trim()
    ? path.resolve(r.stdout.trim())
    : path.resolve(".test-break.json");
}

/** Restore the file from the journal of an aborted run; no journal — nothing. The file was edited after the break — leave it. */
function restoreJournal(journal: string): void {
  if (!existsSync(journal)) return;
  const j = JSON.parse(readFileSync(journal, "utf8")) as Journal;
  const rel = path.relative(process.cwd(), j.file) || j.file;
  const now = existsSync(j.file) ? readFileSync(j.file, "utf8") : null;
  if (now === j.original) {
    rmSync(journal);
    return;
  }
  if (now !== j.broken) {
    throw new Failure(
      `${rel} changed after the breakage «${j.name}» — journal ${journal} not applied: compare the file by hand and delete the journal`,
    );
  }
  writeFileSync(j.file, j.original);
  rmSync(journal);
  console.log(
    `test-break: restored ${rel} after an interrupted run (breakage «${j.name}»)`,
  );
}

/** The break is applicable: the file exists, the fragment occurs in it exactly once. */
function check(b: Break): void {
  if (!existsSync(b.file))
    throw new Failure(`breakage «${b.name}»: no file ${b.file}`);
  const n = readFileSync(b.file, "utf8").split(b.find).length - 1;
  if (n === 0)
    throw new Failure(
      `breakage «${b.name}»: «${b.find}» not found in ${b.file}`,
    );
  if (n > 1)
    throw new Failure(
      `breakage «${b.name}»: «${b.find}» occurs ${n} times in ${b.file} — make the fragment longer`,
    );
}

let child: ReturnType<typeof spawn> | null = null;
let applied: { journal: string; j: Journal } | null = null;

/** Roll the applied break back: the file to its original state, the journal away. */
function undo(): void {
  if (!applied) return;
  writeFileSync(applied.j.file, applied.j.original);
  rmSync(applied.journal, { force: true });
  applied = null;
}

/** Run the command in its own process group (a signal goes to the whole group); the exit code and the output tail. */
function run(cmd: Command): Promise<{ code: number; tail: string }> {
  return new Promise((resolve, reject) => {
    const out: string[] = [];
    const { mark, env } = runMark();
    const p = spawn(cmd[0]!, cmd.slice(1), {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    child = p;
    // on exit, not on close: what the run left may hold its output open
    p.on("exit", () => {
      for (const l of leftLines("test-break", stopLeft([mark], p.pid)))
        console.log(l);
    });
    const keep = (d: Buffer) => {
      out.push(d.toString("utf8"));
      if (out.length > 200) out.splice(0, out.length - 200);
    };
    p.stdout!.on("data", keep);
    p.stderr!.on("data", keep);
    p.on("error", (e) => {
      child = null;
      reject(
        new Failure(
          `the test command didn't start: ${cmd.join(" ")}: ${e.message}`,
        ),
      );
    });
    p.on("close", (code, signal) => {
      child = null;
      resolve({
        code: code ?? (signal ? 128 : 1),
        tail: out.join("").split("\n").slice(-20).join("\n"),
      });
    });
  });
}

function onSignal(signal: NodeJS.Signals): void {
  if (child?.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      /* the group has already exited */
    }
  }
  const file = applied && path.relative(process.cwd(), applied.j.file);
  undo();
  console.error(
    `test-break: interrupted (${signal})${file ? ` — ${file} restored` : ""}`,
  );
  process.exit(signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143);
}

const label = (cmd: Command) =>
  cmd[0] === "sh" && cmd[1] === "-c" ? cmd[2]! : cmd.join(" ");

export async function main(argv: string[]): Promise<number> {
  let opts;
  try {
    opts = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        file: { type: "string" },
        find: { type: "string" },
        replace: { type: "string" },
        name: { type: "string" },
        plan: { type: "string" },
        restore: { type: "boolean", default: false },
        "no-baseline": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    console.error(`test-break: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const v = opts.values;
  if (v.help) return (console.log(HELP), 0);
  const journal = journalPath();
  try {
    restoreJournal(journal);
    if (v.restore) return 0;

    const fallback: Command = opts.positionals;
    let breaks: Break[];
    if (v.plan) {
      breaks = JSON.parse(readFileSync(v.plan, "utf8")) as Break[];
      if (!Array.isArray(breaks) || !breaks.length)
        throw new Failure(
          `plan ${v.plan} must be a non-empty array [{ name, file, find, replace, cmd? }]`,
        );
    } else if (v.file && v.find !== undefined && v.replace !== undefined) {
      breaks = [
        {
          name: v.name ?? `${v.find} → ${v.replace}`,
          file: v.file,
          find: v.find,
          replace: v.replace,
        },
      ];
    } else {
      throw new Failure(
        `a breakage is needed: --file, --find and --replace, or --plan\n${USAGE}`,
      );
    }
    const cmdOf = (b: Break): Command =>
      b.cmd ? ["sh", "-c", b.cmd] : fallback;
    for (const b of breaks) {
      if (!cmdOf(b).length)
        throw new Failure(
          `breakage «${b.name}»: no test command — after -- or in the plan's cmd`,
        );
      check(b);
    }

    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
      process.on(s, onSignal);

    if (!v["no-baseline"]) {
      const cmds = new Map(
        breaks.map((b) => [JSON.stringify(cmdOf(b)), cmdOf(b)]),
      );
      for (const cmd of cmds.values()) {
        const r = await run(cmd);
        if (r.code !== 0)
          throw new Failure(
            `the run is red even without a breakage — breakages not applied: ${label(cmd)} (code ${r.code})\n${r.tail}`,
          );
      }
    }

    let caught = 0;
    for (const b of breaks) {
      const original = readFileSync(b.file, "utf8");
      const j: Journal = {
        name: b.name,
        file: path.resolve(b.file),
        original,
        broken: original.replace(b.find, () => b.replace),
      };
      // the journal goes before the edit: if aborted after it, the next run finds what to restore
      writeFileSync(journal, JSON.stringify(j));
      applied = { journal, j };
      writeFileSync(j.file, j.broken);
      let r: { code: number };
      try {
        r = await run(cmdOf(b));
      } finally {
        undo();
      }
      if (r.code !== 0) {
        caught++;
        console.log(`✅ failed: ${b.name} (${b.file})`);
      } else {
        console.log(
          `❌ didn't fail: ${b.name} (${b.file}) — the check doesn't catch this breakage`,
        );
      }
    }
    console.log(
      `total: ${caught} of ${breaks.length} breakages made the check fail; files are in their original state`,
    );
    return caught === breaks.length ? 0 : 1;
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    console.error(`test-break: ${e.message}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
