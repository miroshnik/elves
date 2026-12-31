#!/usr/bin/env bun
/**
 * precommit — the checks before a commit in one call (AGENTS.md, "Git, PRs and merging"; docs/testing.md): the
 * project's `lint`, `typecheck`, `test:standards` and `test --changed=<base>`, and the format of the files changed
 * since the base (`bun fmt --check`, #830 — the only one that isn't a package.json script), all at once — each script
 * is wrapped in the machine queue by the flow install (the slot skill), so the queue decides how many go together. Each
 * check ran as a separate call, and on every round of fixes all of them again, with the runner's long output in the
 * agent's context: ≈ 15 turns per task (#671). Here — one line per check as it finishes, then the details of the failed
 * ones only.
 *
 * A test check's result is the runner's summary, not the exit code (docs/testing.md, "Run and result"): `bun test` —
 * the `pass`/`fail` lines, Playwright — `passed`/`failed`/`flaky`/`did not run`/`interrupted`; the project's runners
 * are these two (epic #906), another runner's summary isn't one. No summary — the run didn't finish, whatever the code; failed tests with code 0 (a wrapper that lost
 * it) — failed; a green summary with a code other than 0 — failed too: something broke outside the tests. `lint`, the format and
 * `typecheck` have no summary — their code is the result. A missing script — an `○` line, not a failure.
 *
 * A test that reads a file at run time (`readFileSync("infra/x.tf")`, a YAML or SQL fixture) and doesn't import it — the
 * import graph of `--changed` doesn't see it (#929): a changed file that isn't a module (`.tf`, `.yaml`, `.sql`, `.json`,
 * `.md`, …) runs, by path, the test files whose text names its file name — one more `test` check. Its files the `test`
 * script ignores (`--path-ignore-patterns`, the `test:standards` level) leave `bun test` with `filters did not match` —
 * nothing of `test`'s to run, not a failure: `test:standards` runs in full anyway. The two `test` checks go in turn,
 * not at once: a project's runner starts a run by clearing its directories (the entry-point log), and the second run
 * would erase the first one's (#949).
 *
 * A round of fixes costs what the edit costs (#947): a check that was green leaves a mark (`green.ts`), and the next run
 * repeats only the checks whose inputs changed since. The inputs of `lint`, the format and `test:standards` — the whole
 * tree (a linter's files and what a standard reads aren't known here), of `typecheck` — the tree without `.md`; `test`
 * runs what the edit affects since its green snapshot — `--changed=<snapshot>`: the rest of the branch's affected tests
 * were green on the same inputs. A changed lock file, package.json, bunfig.toml or tsconfig, another merge-base or
 * Bun — the branch's affected tests again. The full run is CI's.
 *
 * A new entry point without a capability test (#947): the project has `test:entry-points` — after green tests the
 * script runs with `--since <merge-base>`: the entry points the branch adds against the calls of this run's tests, of
 * the earlier green runs of the branch (`green.ts` keeps them; a changed test file's — not) and of the project's own
 * log (e2e run by hand, `.test-journal`, if it is newer than its test file). Each test check writes a log of its own
 * (`TEST_JOURNAL`). A mocked entry point isn't called, so it isn't in the log. The whole registry is CI's.
 *
 * The machine's Elves is newer than a project not updated yet (#1017): its scripts `test:spec` and `spec:claims` run as
 * `test:standards` and `test:entry-points` do (`scriptIn`), its harness reads `SPEC_JOURNAL` and writes
 * `.spec-journal`.
 *
 * Interrupted (SIGINT, SIGTERM — `timeout`, SIGHUP): the last line names the checks without a result, the code —
 * 128 + the signal's number; the checks that finished green are marked. kill -9 leaves no chance to print: the first
 * line names the run's checks and what the last line of a finished run looks like.
 *
 * The scripts run by `bun run` (`projectCommands` of the github skill — the one answer of the flow,
 * tests/standards/scripts/package-manager), from the git root. The details of a failed check — its output without the lines of
 * passed tests, the last DETAIL lines, and the file with the whole output.
 *
 * What a check left running — a server its test started and didn't stop — is stopped when the check ends or the run is
 * interrupted (leftovers.ts of the slot skill, tests/capabilities/slot/leftovers), with a line under the check's, green too; a
 * script in the queue does it itself, and its line comes from the check's output.
 *
 * The machine slept while the failed checks ran (macOS, `pmset -g log`; the github skill's sleep.ts, #930) — the summary
 * line names the sleep and its length: the tests failed by timeout are the sleep, the next step is the same run.
 *
 * Codes: 0 — all green, 1 — a check failed, 2 — a call error (arguments, no package.json), 128 + N — interrupted by signal N. Runs under Bun, only node:
 * APIs; a project runs it from its package as `elves precommit` (bin/elves.ts imports `main` and `HELP`).
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { projectCommands } from "../../github/scripts/github.ts";
import locale from "../../github/scripts/locale.ts";
import { scriptIn } from "../../github/scripts/old-names.ts";
import { sleepLine } from "../../github/scripts/sleep.ts";
import {
  leftLines,
  leftLinesIn,
  runMark,
  stopLeft,
} from "../../slot/scripts/leftovers.ts";
import type { Left } from "../../slot/scripts/leftovers.ts";
import { git, marksOf } from "./green.ts";
import type { Call, Marks } from "./green.ts";

const USAGE = "precommit [--base <ref>]";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

The checks before a commit in one call: the project's package.json scripts lint, typecheck, test:standards and test of what
the change affects (test --changed=<base>, by default origin/main; in a batch — origin/<batch branch>), and the format
of the files changed since the base (bun fmt --check; a ❌ names the files, bun fmt <file> fixes, or the [fmt] it took
from a bunfig.toml above the checkout) — all at once, a script through its machine queue. A changed file that isn't a module (.tf, .yaml, .sql, .json, .md, …) —
the import graph doesn't see a test reading it at run time — runs by path the test files that name its file name: one
more test check, after the first test run. Prints a line per check as it finishes, then the details of the failed
ones only: their output without the passed tests and the file with the whole output. A test check's result is the
runner's summary (bun test, Playwright), not the exit code: no summary — the run didn't finish. A script
the project doesn't have — an ○ line. A check green earlier whose inputs didn't change since — «already green on <sha>»,
not run again; test after a small edit — only what the edit affects (the marks — elves-precommit.json in the git
directory; delete it to run everything, e.g. after a change of .env). The project has test:entry-points — an entry point the
branch adds that no capability test calls is a ❌. Interrupted — the last line names the checks without a result. The machine slept during the failed checks (macOS, pmset -g log) — the
summary line names the sleep: run the same checks again. Code 0 — all green, 1 — a check failed, 2 — a call error, 128 + N — interrupted by signal N.

Examples:
  precommit
  precommit --base origin/batch/2026-10-26-1`;

/** Lines of a failed check's output in the details: the end, where the runner puts its failures and summary. */
const DETAIL = 80;

/** A check: the package.json script, its arguments, whether its result is a test runner's summary, its name in the line. */
interface Check {
  script: string;
  args: string[];
  tests: boolean;
  label?: string;
  /** `bun test` with `filters did not match` — no file of the script's, nothing to run: ok (the runtime reads' check). */
  unmatchedOk?: boolean;
  /** The new entry points' check: its last line is its summary, NOT_COMPARED — its own code. */
  entryPoints?: boolean;
  /** Its own entry-point log's directory. */
  journal?: string;
  /** The command — not a package.json script. */
  command?: string[];
}

/** A module the import graph follows; any other changed file only a test that names it reaches. */
const MODULE = /\.(?:[cm]?[jt]sx?)$/;
/** A test file of `bun test`: `.test`, `_test_`, `.spec`, `_spec_` in the name. */
const TEST_FILE = /(?:\.|_)(?:test|spec)_?\.[cm]?[jt]sx?$/;

/** What every test may depend on and the import graph doesn't show: a change of it — the branch's affected tests again. */
const SHARED =
  /(?:^|\/)(?:bun\.lockb?|package\.json|bunfig\.toml|tsconfig[^/]*\.json)$/;

const lines = (root: string, args: string[]): string[] =>
  (git(root, args) ?? "").split("\n").filter(Boolean);

/** The files changed against the base: from the merge base, committed or not, untracked too. No base or git — none. */
const changedSince = (root: string, base: string): string[] => [
  ...lines(root, ["diff", "--name-only", "--merge-base", base]),
  ...lines(root, ["ls-files", "--others", "--exclude-standard"]),
];

/**
 * The test files that read the change at run time: the changed files that aren't modules, and the project's test files
 * whose text names their file name — as `./<path>`, a path for `bun test`.
 */
function runtimeReaders(root: string, changed: string[]): string[] {
  const names = [
    ...new Set(
      changed.filter((f) => !MODULE.test(f)).map((f) => path.basename(f)),
    ),
  ];
  if (!names.length) return [];
  const tests = lines(root, [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
  ]).filter((f) => TEST_FILE.test(f));
  return tests
    .filter((t) => {
      let text: string;
      try {
        text = readFileSync(path.join(root, t), "utf8");
      } catch {
        return false;
      }
      return names.some((n) => text.includes(n));
    })
    .sort()
    .map((t) => `./${t}`);
}

/** The runtime reads' check: the `test` script by the paths of the test files that read the change. */
const readersCheck = (files: string[]): Check => ({
  script: "test",
  args: files,
  tests: true,
  label: `test <${files.length} test file${files.length === 1 ? "" : "s"} naming a changed non-module file>`,
  unmatchedOk: true,
});

/** The entry points the branch adds against the calls in `journal`: the project's `script`, its later arguments win. */
const entryPointsCheck = (
  script: string,
  base: string,
  journal: string,
): Check => ({
  script,
  args: ["--since", base, "--journal", journal],
  tests: false,
  label: script,
  entryPoints: true,
});
/** `test-entry-points --since`: there is no registry to compare with — neither green nor a failure. */
const NOT_COMPARED = 3;

const FMT = "bun fmt --check";
/**
 * The format of the files that differ from the merge base, untracked ones too — `bun fmt` finds them itself and skips
 * what it doesn't format. `--no-script` — a project's `fmt` script would run instead and write.
 */
const formatCheck = (base: string): Check => ({
  script: "fmt",
  args: [],
  tests: false,
  label: FMT,
  command: ["bun", "fmt", "--no-script", "--check", `--changed=${base}`],
});
/**
 * The `bunfig.toml` above the checkout whose `[fmt]` `bun fmt` takes when the checkout's own has none (#1001): in a
 * worktree inside the main checkout (`.claude/worktrees/`) its `ignorePatterns` may leave no files, and the check is
 * silently green.
 */
function outerFmt(root: string): string | undefined {
  const hasFmt = (dir: string): boolean => {
    try {
      const text = readFileSync(path.join(dir, "bunfig.toml"), "utf8");
      return "fmt" in Bun.TOML.parse(text);
    } catch {
      return false; // no file, or one Bun can't parse: `bun fmt` itself says so
    }
  };
  if (hasFmt(root)) return undefined;
  for (let dir = root; dir !== path.dirname(dir);) {
    dir = path.dirname(dir);
    if (hasFmt(dir)) return path.join(dir, "bunfig.toml");
  }
  return undefined;
}
/** The files `bun fmt --check` names: its lines before «N files need formatting»; none — it failed on something else. */
export function unformatted(output: string): string[] {
  const all = plain(output).split("\n");
  const end = all.findIndex((l) => /^\d+ files? needs? formatting/.test(l));
  return all.slice(0, Math.max(end, 0)).filter((l) => l.trim());
}

/** Names in the ❌ line of the format; the rest — in the details. */
const NAMED = 10;
/** The ❌ line of the format: its files. */
function formatText(output: string): string | undefined {
  const files = unformatted(output);
  if (!files.length) return undefined;
  const more = files.length - NAMED;
  return `not formatted: ${files.slice(0, NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

const checksFor = (base: string): Check[] => [
  { script: "lint", args: [], tests: false },
  formatCheck(base),
  { script: "typecheck", args: [], tests: false },
  { script: "test:standards", args: [], tests: true },
  { script: "test", args: [`--changed=${base}`], tests: true },
];

/** A test runner's summary: bad — failed, errors, flaky, not run, interrupted; good — passed. */
export interface Summary {
  passed: number;
  bad: number;
}

/** A colour or cursor code of a terminal: ESC [ … letter. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const plain = (s: string) => s.replace(ANSI, "").replace(/\r/g, "");
const sum = (text: string, re: RegExp) =>
  [...text.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);

/**
 * The runner's summary in its output, or null — none: the run didn't finish. Several runs of one script (`bun test a &&
 * bun test b`) — their sum.
 */
export function summaryOf(output: string): Summary | null {
  const text = plain(output);
  // bun test: « 12 pass», « 1 fail», « 1 error» — lines of their own at the end
  if (/^ *\d+ pass$/m.test(text) || /^Ran \d+ tests? across/m.test(text))
    return {
      passed: sum(text, /^ *(\d+) pass$/gm),
      bad: sum(text, /^ *(\d+) fail$/gm) + sum(text, /^ *(\d+) errors?$/gm),
    };
  // Playwright: «  3 passed (5.1s)», «  1 failed», «  1 flaky», «  2 did not run», «  1 interrupted»
  if (/^ +\d+ (?:passed|failed|flaky|did not run|interrupted)\b/m.test(text))
    return {
      passed: sum(text, /^ +(\d+) passed\b/gm),
      bad: ["failed", "flaky", "did not run", "interrupted"].reduce(
        (n, w) => n + sum(text, new RegExp(`^ +(\\d+) ${w}\\b`, "gm")),
        0,
      ),
    };
  return null;
}

/** A finished check: ok, the line about it, its output, when it ran (ms). */
interface Outcome {
  check: Check;
  ok: boolean;
  /** Nothing was checked (NOT_COMPARED): an ○ line, neither a failure nor a mark. */
  none?: boolean;
  line: string;
  output: string;
  start: number;
  end: number;
}

/** The verdict: by the summary for a test check (no summary — not finished), by the code for the rest. */
export function verdict(
  tests: boolean,
  code: number | string,
  output: string,
  unmatchedOk = false,
): { ok: boolean; text: string } {
  const exit = typeof code === "number" ? `code ${code}` : code;
  if (!tests)
    return code === 0 ? { ok: true, text: "ok" } : { ok: false, text: exit };
  const s = summaryOf(output);
  if (
    !s &&
    unmatchedOk &&
    /^The following filters did not match any test files/m.test(plain(output))
  )
    return { ok: true, text: "none of them the test script runs" };
  if (!s)
    return {
      ok: false,
      text: `no runner summary — the run didn't finish (${exit})`,
    };
  const counts = `${s.bad ? `${s.bad} failed, ` : ""}${s.passed} passed`;
  if (s.bad)
    return {
      ok: false,
      text: counts + (code === 0 ? ` (${exit} — the summary decides)` : ""),
    };
  if (code !== 0)
    return {
      ok: false,
      text: `${counts}, but ${exit} — an error outside the tests`,
    };
  return { ok: true, text: counts };
}

/** The script's command with its arguments — `bun run` passes them on as is. */
const command = (root: string, check: Check): string[] =>
  check.command ?? [...projectCommands(root).run(check.script), ...check.args];

const nameOf = (check: Check): string =>
  check.label ?? [check.script, ...check.args].join(" ");

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * All the checks at once, the checks of one script in turn: two runs of one script share its directories in the checkout
 * — a runner that clears its entry-point log at the start would erase the log of the run next to it (#949).
 */
function runChecks(
  root: string,
  checks: Check[],
  running: Running,
): Promise<Outcome[]> {
  const last = new Map<string, Promise<Outcome>>();
  return Promise.all(
    checks.map((c) => {
      const before = last.get(c.script);
      const run = before
        ? before.then(() => runCheck(root, c, running))
        : runCheck(root, c, running);
      last.set(c.script, run);
      return run;
    }),
  );
}

/** The checks without a result yet, and their processes: what an interrupted run names and stops. */
interface Running {
  pending: Set<Check>;
  /** Each check's process and the mark of everything it starts. */
  children: Map<ChildProcess, string>;
  /** A check finished — before its promise: an interruption right after it keeps the mark. */
  finished: (o: Outcome) => void;
}

/** The last `test-entry-points: …` line of its output that isn't a finding — the summary; an older package's — `spec-claims: …`. */
const entryPointsText = (output: string): string | undefined =>
  [
    ...plain(output).matchAll(
      /^(?:test-entry-points|spec-claims): (?!✗)(.*)$/gm,
    ),
  ].at(-1)?.[1];

/** One check: the script by the package manager, stdout and stderr together; the outcome line goes out as it finishes. */
function runCheck(
  root: string,
  check: Check,
  running: Running,
): Promise<Outcome> {
  const [cmd, ...args] = command(root, check) as [string, ...string[]];
  const start = Date.now();
  const { mark, env } = runMark();
  return new Promise((resolve) => {
    let output = "";
    let left: Left = { stopped: [], away: [] };
    const done = (code: number | string) => {
      const none = check.entryPoints === true && code === NOT_COMPARED;
      const outer = check.label === FMT ? outerFmt(root) : undefined;
      const v = none
        ? { ok: true, text: "" }
        : outer
          ? {
              ok: false,
              text: `takes [fmt] of ${outer}, outside this checkout: add [fmt] to bunfig.toml here, an empty section is enough`,
            }
          : verdict(check.tests, code, output, check.unmatchedOk);
      const text =
        (check.entryPoints && entryPointsText(output)) ||
        (check.label === FMT && !outer && !v.ok && formatText(output)) ||
        v.text;
      const line = `${none ? "○" : v.ok ? "✅" : "❌"} ${nameOf(check)} — ${text} [${seconds(Date.now() - start)}]`;
      // the queue's own lines are in the check's output; what runs on after them isn't named twice
      const queue = leftLinesIn(plain(output));
      const away = left.away.filter(
        (p) => !queue.some((l) => l.includes(` ${p.pid} `)),
      );
      const about = [...queue, ...leftLines("precommit", { ...left, away })];
      process.stdout.write(
        [line, ...about.map((l) => `  ${l}`), ""].join("\n"),
      );
      const outcome = {
        check,
        ok: v.ok,
        none,
        line,
        output,
        start,
        end: Date.now(),
      };
      running.children.delete(p);
      running.pending.delete(check);
      running.finished(outcome);
      resolve(outcome);
    };
    const p = spawn(cmd, args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        // the harness of a package before #1017 reads the old variable
        ...(check.journal && {
          TEST_JOURNAL: check.journal,
          SPEC_JOURNAL: check.journal,
        }),
        ...env,
      },
    });
    running.children.set(p, mark);
    // on exit, not on close: what the check left may hold its output open
    p.on("exit", () => (left = stopLeft([mark])));
    p.stdout.on("data", (d) => (output += d));
    p.stderr.on("data", (d) => (output += d));
    p.on("error", (e) => done(`not started: ${e.message}`));
    p.on("close", (code, signal) => done(code ?? `killed by ${signal}`));
  });
}

/**
 * The details of a failed check: its output without the lines of passed or skipped tests and without the package
 * manager's echo of the script's command (`$ …` of bun run), the last DETAIL lines.
 */
export function detailsOf(output: string): string[] {
  const lines = plain(output)
    .split("\n")
    .filter(
      (l) => !/^\s*(?:\(pass\)|\(skip\)|\(todo\)|✓|√|ok \d)|^\$ /.test(l),
    );
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines.length > DETAIL
    ? [
        `… ${lines.length - DETAIL} lines above — in the file`,
        ...lines.slice(-DETAIL),
      ]
    : lines;
}

/** Each call once: the kept ones and a new run's repeat each other. */
const unique = (calls: Call[]): Call[] => [
  ...new Map(calls.map((c) => [`${c.id}\0${c.test}`, c])).values(),
];

/** The calls in the logs of a directory and its subdirectories; `fresh` — only a log newer than its test file counts. */
function callsIn(dir: string, fresh?: string): Call[] {
  let files: string[];
  try {
    files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(
      (f) => f.endsWith(".jsonl"),
    );
  } catch {
    return [];
  }
  const all = files.flatMap((f) => {
    const log = path.join(dir, f);
    const calls = readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l): Call[] => {
        try {
          return [JSON.parse(l) as Call];
        } catch {
          return []; // a line cut off by a killed run
        }
      });
    if (fresh === undefined) return calls;
    const at = statSync(log).mtimeMs;
    return calls.filter((c) => {
      const test =
        c.test === null
          ? undefined
          : statSync(path.join(fresh, c.test), { throwIfNoEntry: false });
      return test !== undefined && test.mtimeMs <= at;
    });
  });
  return unique(all);
}

/** What a run repeats: the checks to run, and the calls the earlier green runs of the branch keep. */
interface Plan {
  run: Check[];
  kept: Call[];
  /** How many checks are already green. */
  skipped: number;
}

/**
 * The checks whose inputs changed since they were green; the rest — a line each with the snapshot they are green on.
 * `test` — what the edit since its green snapshot affects, the runtime reads of the edit too.
 */
function planOf(
  root: string,
  base: string,
  checks: Check[],
  marks: Marks | null,
): Plan {
  const run: Check[] = [];
  let kept: Call[] = [];
  let skipped = 0;
  for (const c of checks) {
    const green = marks?.of(c.script) ?? null;
    const changed =
      green &&
      (c.script === "typecheck"
        ? green.changed.filter((f) => !f.endsWith(".md"))
        : green.changed);
    const on = green?.snapshot.slice(0, 7);
    if (changed && !changed.length) {
      console.log(`✅ ${nameOf(c)} — already green on ${on}`);
      skipped++;
      if (c.script === "test") kept = green!.calls;
      continue;
    }
    if (c.script !== "test") {
      run.push(c);
      continue;
    }
    const since =
      green && !green.changed.some((f) => SHARED.test(f)) ? green : null;
    if (since) {
      kept = since.calls.filter(
        (call) => !call.test || !since.changed.includes(call.test),
      );
      run.push({
        ...c,
        args: [`--changed=${since.snapshot}`],
        label: `test --changed=${on} (the rest of the branch — already green there)`,
      });
    } else run.push(c);
    const readers = runtimeReaders(
      root,
      since ? since.changed : changedSince(root, base),
    );
    if (readers.length) run.push(readersCheck(readers));
  }
  return { run, kept, skipped };
}

/** Signals that stop a run: a `timeout`, Ctrl-C, a closed session. */
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

class Fail extends Error {}

export async function main(argv: string[]): Promise<number> {
  let base: string;
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        base: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) return (console.log(HELP), 0);
    base = values.base ?? "origin/main";
    if (!base) throw new Fail("--base <ref>: a ref is needed");
  } catch (e) {
    console.error(`precommit: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const root = locale.projectRoot(process.cwd());
  let scripts: Record<string, unknown>;
  try {
    scripts =
      (
        JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
          scripts?: Record<string, unknown>;
        }
      ).scripts ?? {};
  } catch (e) {
    console.error(
      `precommit: no package.json in ${root} to take the scripts from — ${(e as Error).message}`,
    );
    return 2;
  }
  // a project not updated yet has a check under its old name
  const all = checksFor(base).map((c) => ({
    ...c,
    script: scriptIn(scripts, c.script) ?? c.script,
  }));
  const based = git(root, ["merge-base", base, "HEAD"]) !== null;
  const present = all.filter((c) =>
    c.command ? based : typeof scripts[c.script] === "string",
  );
  for (const c of all)
    if (!present.includes(c))
      console.log(
        c.command
          ? `○ ${nameOf(c)} — not checked: no common commit with ${base}`
          : `○ ${c.script} — no such script in package.json`,
      );
  if (!present.length) return (console.log("precommit: no checks to run"), 0);
  const marks = marksOf(root, base);
  const { run, kept, skipped } = planOf(root, base, present, marks);
  const logs = mkdtempSync(path.join(os.tmpdir(), "elves-precommit-journal-"));
  // new entry points: the project has the registry's script, the calls come from the affected tests
  const entryPoints = scriptIn(scripts, "test:entry-points");
  const claims =
    marks && entryPoints && typeof scripts["test"] === "string"
      ? entryPointsCheck(entryPoints, marks.base, logs)
      : null;
  // a log of its own for each test check: a runner clears its log at the start, next to it — another check's
  if (claims)
    for (const [i, c] of run.entries())
      if (c.tests)
        c.journal = path.join(logs, `${i}-${c.script.replace(":", "-")}`);
  const testRuns = run.filter((c) => c.script === "test");
  const testLogs = testRuns
    .map((c) => c.journal)
    .filter((d) => d !== undefined);
  const green = new Set<Check>();
  const claimsGreen = claims ? marks!.of(claims.script) : null;
  const claimsDue =
    claims !== null && !(claimsGreen && !claimsGreen.changed.length);
  const running: Running = {
    pending: new Set(claimsDue ? [...run, claims] : run),
    children: new Map(),
    finished: (o) => {
      if (!o.ok || o.none) return;
      green.add(o.check);
      if (o.check.script !== "test") marks?.set(o.check.script);
      else if (testRuns.every((c) => green.has(c)))
        marks?.set(
          "test",
          claims
            ? unique([...kept, ...testLogs.flatMap((d) => callsIn(d))])
            : undefined,
        );
    },
  };
  const interrupted = (signal: (typeof SIGNALS)[number]) => {
    for (const p of running.children.keys()) p.kill(signal);
    rmSync(logs, { recursive: true, force: true });
    console.log(
      `precommit: interrupted by ${signal} — no result: ${[...running.pending].map(nameOf).join(", ")}`,
    );
    stopLeft([...running.children.values()]);
    process.exit(128 + os.constants.signals[signal]);
  };
  for (const s of SIGNALS) process.on(s, interrupted);
  const outcomes: Outcome[] = [];
  try {
    if (running.pending.size)
      console.log(
        `precommit: running ${[...new Set([...running.pending].map((c) => c.script))].join(", ")} — the last line is «precommit: …» with the result; none — the run didn't finish`,
      );
    outcomes.push(...(await runChecks(root, run, running)));
    if (claims && !claimsDue)
      console.log(
        `✅ ${claims.script} — already green on ${claimsGreen!.snapshot.slice(0, 7)}`,
      );
    else if (claims && testRuns.some((c) => !green.has(c)))
      console.log(
        `○ ${claims.script} — not checked: the calls come from the affected tests, and they failed`,
      );
    else if (claims) {
      mkdirSync(path.join(logs, "kept"));
      const calls = [
        ...kept,
        ...[".test-journal", ".spec-journal"].flatMap((dir) =>
          callsIn(path.join(root, dir), root),
        ),
      ];
      writeFileSync(
        path.join(logs, "kept", "calls.jsonl"),
        calls.map((c) => JSON.stringify(c) + "\n").join(""),
      );
      outcomes.push(await runCheck(root, claims, running));
    }
  } finally {
    for (const s of SIGNALS) process.off(s, interrupted);
    rmSync(logs, { recursive: true, force: true });
  }
  const failed = outcomes.filter((o) => !o.ok);
  const count =
    skipped +
    (claims && !claimsDue ? 1 : 0) +
    outcomes.filter((o) => !o.none).length;
  if (!failed.length) return (console.log(`precommit: all ${count} green`), 0);
  const dir = mkdtempSync(path.join(os.tmpdir(), "elves-precommit-"));
  for (const [i, o] of failed.entries()) {
    // two failed checks of one script (the `test` runs) — a file each: test.log, test-2.log (#972)
    const nth =
      failed.slice(0, i).filter((f) => f.check.script === o.check.script)
        .length + 1;
    const file = path.join(
      dir,
      `${o.check.script.replace(/[^a-z0-9-]/gi, "-")}${nth > 1 ? `-${nth}` : ""}.log`,
    );
    writeFileSync(file, o.output);
    console.log(
      `\n${o.line}\n${detailsOf(o.output).join("\n")}\nthe whole output: ${file}`,
    );
  }
  // the machine slept while the failed checks ran (#930): their timeouts are the sleep — the summary names it
  const slept = sleepLine(
    Math.min(...failed.map((o) => o.start)),
    Math.max(...failed.map((o) => o.end)),
  );
  console.log(
    `\nprecommit: ${failed.length} of ${count} failed — ${failed.map((o) => o.check.script).join(", ")}${slept ? `; ${slept}` : ""}`,
  );
  return 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
