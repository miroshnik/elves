#!/usr/bin/env bun
/**
 * test-red — red on base (#844): the tests a PR adds fail on the base code. «A check is written before the code and is
 * red first» held on the agent's word: `test-break` ran 22 times on ~500 merged PRs, and a migration found 165 tests
 * counted as coverage that caught no breakage. Here it is a mechanism: `github pr premerge` runs it once per PR, before
 * the merge.
 *
 *   bun test-red.ts [--base origin/main] [--also REF] [--head HEAD] [--root DIR]
 *
 * The added tests — spec-diff's `added` by static parsing: a harness test only a run names isn't in it (an invariant
 * has its own violator), nor a renamed or moved one. The base — the merge-base of `--base` and the head. In a temporary
 * worktree at the base (`inTempWorktree` of the github skill) the `tests/` tree is the head's — the tests and their
 * helpers, the code is the base's; dependencies by the base's lockfile; the runner runs only the added tests' files,
 * filtered by the tests' full names, into a report. An added test must be red there: failed, or its file didn't load
 * (it imports what the PR adds). Green — ❌ with its name: it doesn't check the PR's change.
 *
 * A test of existing behavior (a migrated spec, a test «from code» by a decision's trace) — a mark in a comment right
 * before its `it` or its `describe`: `// spec-existing #N: reason`. It must be green on the base; red — ❌ «the mark
 * isn't needed» (a ratchet). A mark without the number or the reason, or not before a test — ❌.
 *
 * The second base `--also` (#892) — a PR into a batch: the base is the batch, its release's base is main, and a test of
 * the behavior another task of the batch brought is green on the batch, red on main. The added tests green on the base
 * run on the code of `--also` too (its merge-base with the head; the same commit — no second run): red there without
 * the mark — ✅, the test checks what the base adds to it; with the mark — ❌ «the mark isn't needed» against it, the
 * release would be red by it; green there too — the verdict as without the second base.
 *
 * The runner — the project's: bun test (the `bun:test` import, otherwise a test of a Bun project), e2e — Playwright (its
 * import or the `.e2e.` name; the app runs from the task's stack, not from the base code — not checked). No Vitest or
 * Jest (epic #906): a file of another runner, a project not on Bun — ○ lines, not checked.
 *
 * What the run on the base left running — a server a test started — is stopped before the worktree is removed, with a line
 * about it (leftovers.ts of the slot skill, tests/capabilities/slot/leftovers): a server from a removed directory is
 * nobody's.
 *
 * Interruption: a signal to the run's process group (Ctrl-C, a closed session) stops the runner, the worktree is
 * removed; a run killed without that chance (kill -9) left its worktree — the next run removes it (its pid is in the
 * directory name). Codes: 0 — every checked test passes, 1 — a ❌, 2 — a call error (arguments, git, dependencies, the
 * run didn't finish or was interrupted).
 */

import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  GhError,
  inTempWorktree,
  packageManager,
  projectCommands,
} from "../../github/scripts/github.ts";
import type { Io } from "../../github/scripts/github.ts";
import { leftLines, runMark, stopLeft } from "../../slot/scripts/leftovers.ts";
import { addedTests } from "./spec-diff.ts";
import * as L from "./speclib.ts";
import type { Existing, Test } from "./speclib.ts";

const USAGE =
  "test-red [--base origin/main] [--also REF] [--head HEAD] [--root DIR]";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

Checks that the tests added by a branch fail on the code before it, so that each of them checks the change.
The code of the merge-base goes into a temporary worktree together with the tests/ folder of the branch, and the added tests
run there. A test that passes gets a ❌ line. A test of behavior that existed before needs a comment right before its it or
describe: // spec-existing #N: reason. Such a test must pass there; if it fails, the comment is wrong and gets a ❌ line.
Playwright tests aren't checked.

  --also   A second base, for a PR into a batch: the default branch. If another task of the batch brought the behavior
           already, an added test passes on the first base; it is enough that it fails on this one.

Exit codes: 0 — no ❌ line, 1 — at least one, 2 — a wrong call, or the run didn't finish.

Examples:
  test-red
  test-red --base origin/batch/2026-11-16-1 --also origin/main --head 1a2b3c4`;

/** A run of the base longer than this is a hang, not a slow test: the run is stopped, code 2. */
const RUN_TIMEOUT_MS = 10 * 60_000;
/** The temporary worktree's directory prefix: `elves-red-<pid>-…` — the next run finds a killed run's worktree by it. */
const PREFIX = "red";
const STALE = /^elves-red-(\d+)-/;
const INTERRUPTS = new Set(["SIGINT", "SIGTERM", "SIGHUP"]);
/** A runner that catches the group's signal exits with 128 + its number: SIGHUP, SIGINT, SIGTERM. */
const INTERRUPTED_CODES = new Set([129, 130, 143]);

type Runner = "bun" | "playwright";

/** A runner by the test file's import. */
const IMPORTS: [RegExp, Runner][] = [
  [/\bfrom\s+["']bun:test["']/, "bun"],
  [/\bfrom\s+["']@playwright\/test["']/, "playwright"],
];

class Failure extends Error {}
class Interrupted extends Error {}

function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw new Failure(`git ${args.join(" ")}: ${r.error.message}`);
  if (r.status !== 0)
    throw new Failure(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
}

/** A process is alive: a signal 0 reaches it (EPERM — alive, of another user). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Worktrees of test-red runs killed without a chance to remove theirs (kill -9): the pid in the directory name is dead.
 * A live run's worktree — a parallel premerge in another worktree of the checkout — stays.
 */
function removeStale(top: string): void {
  const dirs = git(["worktree", "list", "--porcelain"], top)
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length));
  let removed = false;
  for (const dir of dirs) {
    const m = STALE.exec(path.basename(dir));
    if (!m || alive(Number(m[1]))) continue;
    spawnSync("git", ["worktree", "remove", "--force", dir], { cwd: top });
    rmSync(dir, { recursive: true, force: true });
    removed = true;
    console.log(
      `test-red: removed the worktree of an interrupted run — ${dir}`,
    );
  }
  if (removed) spawnSync("git", ["worktree", "prune"], { cwd: top });
}

/** The file's runner: its import, otherwise e2e by the name, bun test in a project on Bun (`bun`); none — null. */
export function runnerOf(
  file: string,
  source: string,
  bun: boolean,
): Runner | null {
  for (const [re, runner] of IMPORTS) if (re.test(source)) return runner;
  if (/\.e2e\.[cm]?[jt]sx?$/.test(file)) return "playwright";
  return bun ? "bun" : null;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * The name filter: the full names — describes and the name joined by a space, as bun test matches
 * `--test-name-pattern` — whole, any of them.
 */
export function namePattern(tests: Test[]): string {
  const names = [
    ...new Set(tests.map((t) => [...t.describes, t.name].join(" "))),
  ];
  return `^(?:${names.map(escapeRe).join("|")})$`;
}

/** The run's command: bun test of only the files (`./` — the file's path, not a substring), filtered by the names, JUnit — into `report`. */
export function commandOf(
  files: string[],
  pattern: string,
  report: string,
): string[] {
  return [
    "bun",
    "test",
    ...files.map((f) => `./${f}`),
    "--test-name-pattern",
    pattern,
    "--reporter=junit",
    `--reporter-outfile=${report}`,
  ];
}

/**
 * A process in the base's worktree; a signal of the group (the runner killed by it) — interrupted, a timeout — not
 * finished. Whatever the outcome, what it left running is stopped. Its output goes to a file, not a pipe: a server a
 * test left behind would hold the pipe open, and the run would wait for it until the timeout.
 */
function run(
  cmd: string[],
  cwd: string,
): { status: number | null; out: string } {
  const { mark, env } = runMark();
  const dir = mkdtempSync(path.join(os.tmpdir(), "elves-red-output-"));
  const file = path.join(dir, "output.log");
  const fd = openSync(file, "w");
  let r: ReturnType<typeof spawnSync>;
  let out: string;
  try {
    r = spawnSync(cmd[0]!, cmd.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", fd, fd],
      timeout: RUN_TIMEOUT_MS,
    });
    for (const l of leftLines("test-red", stopLeft([mark]))) console.log(l);
    out = readFileSync(file, "utf8");
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
  // before the signal: a timeout stops the run with SIGTERM too
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new Failure(
      `${cmd.join(" ")} didn't finish in ${RUN_TIMEOUT_MS / 60_000} min`,
    );
  if (r.signal && INTERRUPTS.has(r.signal)) throw new Interrupted(r.signal);
  if (r.status !== null && INTERRUPTED_CODES.has(r.status))
    throw new Interrupted(`code ${r.status}`);
  if (r.error) throw new Failure(`${cmd[0]} didn't start: ${r.error.message}`);
  return { status: r.status, out };
}

const tail = (out: string, n = 15) =>
  out
    .split("\n")
    .filter((l) => l.trim())
    .slice(-n)
    .join("\n");
const nameOf = (t: Test) =>
  `${t.path}: ${[...t.describes, t.name].join(" › ")}`;
const sameTest = (a: Test, b: Test) =>
  a.path === b.path &&
  a.name === b.name &&
  a.describes.length === b.describes.length &&
  a.describes.every((d, i) => d === b.describes[i]);

/** An added test's outcome on the base: red, green, or not checked (with why). */
export type Outcome =
  | { kind: "red"; loaded: boolean }
  | { kind: "green" }
  | { kind: "unchecked"; why: string };

/** bun test's record of a file's error outside its tests (Bun 1.5): a failed testcase of this name at the file's top. */
const UNHANDLED = "(unhandled error)";

/**
 * The outcome of each added test of a run: its record in the report — failed is red, passed is green, skipped is not
 * checked; no record — its file didn't load, red: bun test writes an import that doesn't resolve or a throw at load as
 * the file's failed record `(unhandled error)`, a file that doesn't parse — without records at all, and the run
 * failed; otherwise the test didn't run under its static name — not checked.
 */
export function outcomesOf(
  tests: Test[],
  reported: Test[],
  status: number | null,
  where = "base",
): Outcome[] {
  const files = new Set(reported.map((t) => t.path));
  const broken = new Set(
    reported
      .filter(
        (r) =>
          r.name === UNHANDLED && !r.describes.length && r.status === "failed",
      )
      .map((r) => r.path),
  );
  return tests.map((t): Outcome => {
    const found = reported.filter((r) => sameTest(r, t));
    if (found.length) {
      const s = found.map((r) => r.status).reduce(L.combineStatus);
      if (s === "failed") return { kind: "red", loaded: true };
      if (s === "passed") return { kind: "green" };
      return { kind: "unchecked", why: `${s} on ${where}` };
    }
    if (broken.has(t.path) || (!files.has(t.path) && status !== 0))
      return { kind: "red", loaded: false };
    return {
      kind: "unchecked",
      why: "not in the run under this name (computed at run time?)",
    };
  });
}

const markAt = (t: Test, m: Existing) => `${t.path}:${m.line}`;

/** A checkout: its git top, the root's path in it (a workspace package) and the head. */
interface Checkout {
  top: string;
  prefix: string;
  head: string;
}

/**
 * The tests on the code of `base` with the head's `tests/`, in a temporary worktree: each run test's outcome and the ○
 * lines of the files not run. `where` — the base's name in the lines: «base» or the second base's ref.
 */
function runOn(
  c: Checkout,
  base: string,
  tests: Test[],
  where: string,
): { results: Map<Test, Outcome>; unchecked: string[] } {
  const files = [...new Set(tests.map((t) => t.path))].sort();
  const the = where === "base" ? "the base" : where;
  const results = new Map<Test, Outcome>();
  const unchecked: string[] = [];
  const io: Io = {
    gh: () => {
      throw new Error("test-red: gh isn't needed");
    },
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    env: process.env,
    cwd: c.top,
  };
  inTempWorktree(io, `${PREFIX}-${process.pid}`, base, (dir) => {
    git(
      [
        "restore",
        `--source=${c.head}`,
        "--worktree",
        "--",
        c.prefix ? `${c.prefix}/${L.TESTS}` : L.TESTS,
      ],
      dir,
    );
    const root = path.join(dir, c.prefix);
    // dependencies by the lockfile of the root, in a workspace — of the git top
    const installIn = projectCommands(root).install ? root : dir;
    const install = projectCommands(installIn).install;
    const bun = packageManager(root).bun;
    const byRunner = new Map<Runner | null, string[]>();
    for (const f of files) {
      const r = runnerOf(f, readFileSync(path.join(root, f), "utf8"), bun);
      byRunner.set(r, [...(byRunner.get(r) ?? []), f]);
    }
    for (const f of byRunner.get("playwright") ?? [])
      unchecked.push(
        `○ ${f}: e2e — not checked on ${where} (the app runs from the task's stack, not from the base code)`,
      );
    for (const f of byRunner.get(null) ?? [])
      unchecked.push(
        `○ ${f}: not a bun test file (no bun:test import, the project isn't on Bun) — not checked`,
      );
    const group = byRunner.get("bun") ?? [];
    if (!group.length) return;
    if (install) {
      const r = run(install, installIn);
      if (r.status !== 0)
        throw new Failure(
          `installing dependencies on ${the} failed (${install.join(" ")}):\n${tail(r.out)}`,
        );
    }
    const reports = mkdtempSync(path.join(os.tmpdir(), "elves-red-report-"));
    try {
      const ofGroup = tests.filter((t) => group.includes(t.path));
      const report = path.join(reports, "bun.xml");
      const r = run(commandOf(group, namePattern(ofGroup), report), root);
      // bun test writes the report whatever loaded — a file that didn't load is in it: no report — the run didn't finish
      if (!existsSync(report))
        throw new Failure(
          `bun test wrote no report — the run on ${the} didn't finish (code ${r.status}):\n${tail(r.out)}`,
        );
      outcomesOf(ofGroup, L.loadReport(report, root), r.status, where).forEach(
        (o, i) => results.set(ofGroup[i]!, o),
      );
    } finally {
      rmSync(reports, { recursive: true, force: true });
    }
  });
  return { results, unchecked };
}

export async function main(argv: string[]): Promise<number> {
  let opts;
  try {
    opts = parseArgs({
      args: argv,
      options: {
        base: { type: "string", default: "origin/main" },
        head: { type: "string", default: "HEAD" },
        also: { type: "string" },
        root: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    console.error(`test-red: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const v = opts.values;
  if (v.help) return (console.log(HELP), 0);
  // a signal to the group stops the runner too: the handler only keeps test-red alive till the worktree is removed
  const hold = () => {};
  for (const s of INTERRUPTS) process.on(s, hold);
  try {
    const abs = path.resolve(v.root ?? process.cwd());
    const top = git(["rev-parse", "--show-toplevel"], abs).trim();
    const prefix = path.relative(top, abs).split(path.sep).join("/");
    removeStale(top);
    const head = git(
      ["rev-parse", "--verify", `${v.head}^{commit}`],
      top,
    ).trim();
    const base = git(["merge-base", v.base!, head], top).trim();
    let added: Test[];
    try {
      added = addedTests(base, head, abs);
    } catch (e) {
      throw new Failure(`the added tests: ${(e as Error).message}`);
    }
    if (!added.length) {
      console.log(
        `○ test-red: the head adds no tests to tests/ against ${v.base} (merge-base ${base.slice(0, 7)}) — nothing to run`,
      );
      return 0;
    }
    const files = [...new Set(added.map((t) => t.path))].sort();
    console.log(
      `test-red: ${added.length} added ${added.length > 1 ? "tests" : "test"} in ${files.length} ${files.length > 1 ? "files" : "file"} — on the base code ${base.slice(0, 7)} (merge-base with ${v.base}) with the head's tests/`,
    );

    const bad: string[] = [];
    // the marks of the added tests' files: one without the number or the reason, or before no test, marks nothing
    const rel = (f: string) => (prefix ? `${prefix}/${f}` : f);
    for (const f of files) {
      for (const m of L.scanJs(f, git(["show", `${head}:${rel(f)}`], top))
        .existing) {
        if (m.issue === null || !m.reason)
          bad.push(
            `❌ ${f}:${m.line}: the spec-existing mark needs the task number and the reason — // spec-existing #N: reason`,
          );
        else if (!m.attached)
          bad.push(
            `❌ ${f}:${m.line}: the spec-existing mark isn't right before an it or a describe — it marks nothing`,
          );
      }
    }

    const checkout: Checkout = { top, prefix, head };
    const { results, unchecked } = runOn(checkout, base, added, "base");
    // the second base (#892): the tests green on the base run on its code too — a PR into a batch, the release's base
    const green = [...results]
      .filter(([, o]) => o.kind === "green")
      .map(([t]) => t);
    let also = new Map<Test, Outcome>();
    const second =
      v.also && green.length
        ? git(["merge-base", v.also, head], top).trim()
        : base;
    if (v.also && second !== base) {
      console.log(
        `test-red: ${green.length} added ${green.length > 1 ? "tests" : "test"} green on base — on the code of ${v.also} too, ${second.slice(0, 7)} (merge-base with ${v.also})`,
      );
      const r = runOn(checkout, second, green, v.also);
      also = r.results;
      unchecked.push(...r.unchecked);
    }

    let red = 0;
    let existing = 0;
    let ahead = 0;
    for (const [t, o] of results) {
      const mark = t.existing;
      const there = also.get(t);
      if (there?.kind === "unchecked")
        unchecked.push(`○ ${there.why} — not checked: ${nameOf(t)}`);
      if (o.kind === "unchecked")
        unchecked.push(`○ ${o.why} — not checked: ${nameOf(t)}`);
      else if (o.kind === "green" && there?.kind === "red" && mark)
        bad.push(
          `❌ red on ${v.also}, yet marked existing behavior (${markAt(t, mark)}) — against ${v.also} the mark isn't needed: the release adds the behavior, remove it: ${nameOf(t)}`,
        );
      else if (o.kind === "green" && there?.kind === "red") ahead++;
      else if (o.kind === "green" && mark) existing++;
      else if (o.kind === "green")
        bad.push(
          `❌ green on base: ${nameOf(t)} — it doesn't check the PR's change: make it fail without the PR's code, or mark existing behavior right before its it or describe: // spec-existing #N: reason`,
        );
      else if (mark)
        bad.push(
          `❌ red on base, yet marked existing behavior (${markAt(t, mark)}) — the mark isn't needed, remove it: ${nameOf(t)}`,
        );
      else red++;
    }
    for (const l of [...unchecked, ...bad]) console.log(l);
    if (red)
      console.log(
        `✅ ${red} added ${red > 1 ? "tests are" : "test is"} red on base`,
      );
    if (ahead)
      console.log(
        `✅ ${ahead} added ${ahead > 1 ? "tests" : "test"} green on base ${ahead > 1 ? "are" : "is"} red on ${v.also} — ${ahead > 1 ? "they check" : "it checks"} what the base adds to ${v.also}`,
      );
    if (existing)
      console.log(
        `✅ ${existing} existing-behavior ${existing > 1 ? "tests are" : "test is"} green on base`,
      );
    console.log(
      `test-red: ${bad.length ? `${bad.length} ❌` : "every checked test passes"}${unchecked.length ? `, ${unchecked.length} not checked` : ""}`,
    );
    return bad.length ? 1 : 0;
  } catch (e) {
    if (e instanceof Interrupted) {
      console.error(
        `test-red: interrupted (${e.message}) — the worktree is removed`,
      );
      return 2;
    }
    if (!(e instanceof Failure) && !(e instanceof GhError)) throw e;
    console.error(`test-red: ${e.message}`);
    return 2;
  } finally {
    for (const s of INTERRUPTS) process.off(s, hold);
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
