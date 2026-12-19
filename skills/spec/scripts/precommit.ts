#!/usr/bin/env bun
/**
 * precommit — the checks before a commit in one call (AGENTS.md, "Git, PRs and merging"; docs/testing.md): the
 * project's `lint`, `typecheck`, `test:spec` and `test --changed=<base>`, all at once — each script is wrapped in the
 * machine queue by the flow install (the slot skill), so the queue decides how many go together. Each check ran as a
 * separate call, and on every round of fixes all of them again, with the runner's long output in the agent's context:
 * ≈ 15 turns per task (#671). Here — one line per check as it finishes, then the details of the failed ones only.
 *
 * A test check's result is the runner's summary, not the exit code (docs/testing.md, "Run and result"): `bun test` —
 * the `pass`/`fail` lines, Playwright — `passed`/`failed`/`flaky`/`did not run`/`interrupted`; the project's runners
 * are these two (epic #906), another runner's summary isn't one. No summary — the run didn't finish, whatever the code; failed tests with code 0 (a wrapper that lost
 * it) — failed; a green summary with a code other than 0 — failed too: something broke outside the tests. `lint` and
 * `typecheck` have no summary — their code is the result. A missing script — an `○` line, not a failure.
 *
 * A test that reads a file at run time (`readFileSync("infra/x.tf")`, a YAML or SQL fixture) and doesn't import it — the
 * import graph of `--changed` doesn't see it (#929): a changed file that isn't a module (`.tf`, `.yaml`, `.sql`, `.json`,
 * `.md`, …) runs, by path, the test files whose text names its file name — one more `test` check. Its files the `test`
 * script ignores (`--path-ignore-patterns`, the `test:spec` level) leave `bun test` with `filters did not match` — nothing
 * of `test`'s to run, not a failure: `test:spec` runs in full anyway. The two `test` checks go in turn, not at once: a
 * project's runner starts a run by clearing its directories (the entry-point log), and the second run would erase the
 * first one's (#949).
 *
 * The scripts run by `bun run` (`projectCommands` of the github skill — the one answer of the flow,
 * tests/standards/scripts/package-manager), from the git root. The details of a failed check — its output without the lines of
 * passed tests, the last DETAIL lines, and the file with the whole output.
 *
 * The machine slept while the failed checks ran (macOS, `pmset -g log`; the github skill's sleep.ts, #930) — the summary
 * line names the sleep and its length: the tests failed by timeout are the sleep, the next step is the same run.
 *
 * Codes: 0 — all green, 1 — a check failed, 2 — a call error (arguments, no package.json). Runs under Bun, only node:
 * APIs; a project runs it from its package as `elves precommit` (bin/elves.ts imports `main` and `HELP`).
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { projectCommands } from "../../github/scripts/github.ts";
import locale from "../../github/scripts/locale.ts";
import { sleepLine } from "../../github/scripts/sleep.ts";

const USAGE = "precommit [--base <ref>]";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

The checks before a commit in one call: the project's package.json scripts lint, typecheck, test:spec and test of what
the change affects (test --changed=<base>, by default origin/main; in a batch — origin/<batch branch>) — all at once,
each through the machine queue of its script. A changed file that isn't a module (.tf, .yaml, .sql, .json, .md, …) —
the import graph doesn't see a test reading it at run time — runs by path the test files that name its file name: one
more test check, after the first test run. Prints a line per check as it finishes, then the details of the failed
ones only: their output without the passed tests and the file with the whole output. A test check's result is the
runner's summary (bun test, Playwright), not the exit code: no summary — the run didn't finish. A script
the project doesn't have — an ○ line. The machine slept during the failed checks (macOS, pmset -g log) — the
summary line names the sleep: run the same checks again. Code 0 — all green, 1 — a check failed, 2 — a call error.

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
}

/** A module the import graph follows; any other changed file only a test that names it reaches. */
const MODULE = /\.(?:[cm]?[jt]sx?)$/;
/** A test file of `bun test`: `.test`, `_test_`, `.spec`, `_spec_` in the name. */
const TEST_FILE = /(?:\.|_)(?:test|spec)_?\.[cm]?[jt]sx?$/;

const git = (root: string, args: string[]): string[] => {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : [];
};

/**
 * The test files that read the change at run time: the changed files against the base (from the merge base, committed
 * or not, untracked too) that aren't modules, and the project's test files whose text names their file name — as
 * `./<path>`, a path for `bun test`. No base or git — none.
 */
export function runtimeReaders(root: string, base: string): string[] {
  const changed = [...git(root, ["diff", "--name-only", "--merge-base", base]), ...git(root, ["ls-files", "--others", "--exclude-standard"])];
  const names = [...new Set(changed.filter((f) => !MODULE.test(f)).map((f) => path.basename(f)))];
  if (!names.length) return [];
  const tests = git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]).filter((f) => TEST_FILE.test(f));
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

const checksFor = (base: string): Check[] => [
  { script: "lint", args: [], tests: false },
  { script: "typecheck", args: [], tests: false },
  { script: "test:spec", args: [], tests: true },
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
const sum = (text: string, re: RegExp) => [...text.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);

/**
 * The runner's summary in its output, or null — none: the run didn't finish. Several runs of one script (`bun test a &&
 * bun test b`) — their sum.
 */
export function summaryOf(output: string): Summary | null {
  const text = plain(output);
  // bun test: « 12 pass», « 1 fail», « 1 error» — lines of their own at the end
  if (/^ *\d+ pass$/m.test(text) || /^Ran \d+ tests? across/m.test(text))
    return { passed: sum(text, /^ *(\d+) pass$/gm), bad: sum(text, /^ *(\d+) fail$/gm) + sum(text, /^ *(\d+) errors?$/gm) };
  // Playwright: «  3 passed (5.1s)», «  1 failed», «  1 flaky», «  2 did not run», «  1 interrupted»
  if (/^ +\d+ (?:passed|failed|flaky|did not run|interrupted)\b/m.test(text))
    return {
      passed: sum(text, /^ +(\d+) passed\b/gm),
      bad: ["failed", "flaky", "did not run", "interrupted"].reduce((n, w) => n + sum(text, new RegExp(`^ +(\\d+) ${w}\\b`, "gm")), 0),
    };
  return null;
}

/** A finished check: ok, the line about it, its output, when it ran (ms). */
interface Outcome {
  check: Check;
  ok: boolean;
  line: string;
  output: string;
  start: number;
  end: number;
}

/** The verdict: by the summary for a test check (no summary — not finished), by the code for the rest. */
export function verdict(tests: boolean, code: number | string, output: string, unmatchedOk = false): { ok: boolean; text: string } {
  const exit = typeof code === "number" ? `code ${code}` : code;
  if (!tests) return code === 0 ? { ok: true, text: "ok" } : { ok: false, text: exit };
  const s = summaryOf(output);
  if (!s && unmatchedOk && /^The following filters did not match any test files/m.test(plain(output)))
    return { ok: true, text: "none of them the test script runs" };
  if (!s) return { ok: false, text: `no runner summary — the run didn't finish (${exit})` };
  const counts = `${s.bad ? `${s.bad} failed, ` : ""}${s.passed} passed`;
  if (s.bad) return { ok: false, text: counts + (code === 0 ? ` (${exit} — the summary decides)` : "") };
  if (code !== 0) return { ok: false, text: `${counts}, but ${exit} — an error outside the tests` };
  return { ok: true, text: counts };
}

/** The script's command with its arguments — `bun run` passes them on as is. */
const command = (root: string, check: Check): string[] => [...projectCommands(root).run(check.script), ...check.args];

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * All the checks at once, the checks of one script in turn: two runs of one script share its directories in the checkout
 * — a runner that clears its entry-point log at the start would erase the log of the run next to it (#949).
 */
function runChecks(root: string, checks: Check[]): Promise<Outcome[]> {
  const last = new Map<string, Promise<Outcome>>();
  return Promise.all(
    checks.map((c) => {
      const before = last.get(c.script);
      const run = before ? before.then(() => runCheck(root, c)) : runCheck(root, c);
      last.set(c.script, run);
      return run;
    }),
  );
}

/** One check: the script by the package manager, stdout and stderr together; the outcome line goes out as it finishes. */
function runCheck(root: string, check: Check): Promise<Outcome> {
  const [cmd, ...args] = command(root, check) as [string, ...string[]];
  const start = Date.now();
  return new Promise((resolve) => {
    let output = "";
    const done = (code: number | string) => {
      const v = verdict(check.tests, code, output, check.unmatchedOk);
      const name = check.label ?? [check.script, ...check.args].join(" ");
      const line = `${v.ok ? "✅" : "❌"} ${name} — ${v.text} [${seconds(Date.now() - start)}]`;
      process.stdout.write(line + "\n");
      resolve({ check, ok: v.ok, line, output, start, end: Date.now() });
    };
    const p = spawn(cmd, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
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
    .filter((l) => !/^\s*(?:\(pass\)|\(skip\)|\(todo\)|✓|√|ok \d)|^\$ /.test(l));
  while (lines.length && !lines.at(-1)!.trim()) lines.pop();
  return lines.length > DETAIL ? [`… ${lines.length - DETAIL} lines above — in the file`, ...lines.slice(-DETAIL)] : lines;
}

class Fail extends Error {}

export async function main(argv: string[]): Promise<number> {
  let base: string;
  try {
    const { values } = parseArgs({ args: argv, options: { base: { type: "string" }, help: { type: "boolean", short: "h" } } });
    if (values.help) return console.log(HELP), 0;
    base = values.base ?? "origin/main";
    if (!base) throw new Fail("--base <ref>: a ref is needed");
  } catch (e) {
    console.error(`precommit: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const root = locale.projectRoot(process.cwd());
  let scripts: Record<string, unknown>;
  try {
    scripts = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch (e) {
    console.error(`precommit: no package.json in ${root} to take the scripts from — ${(e as Error).message}`);
    return 2;
  }
  const all = checksFor(base);
  const present = all.filter((c) => typeof scripts[c.script] === "string");
  for (const c of all) if (!present.includes(c)) console.log(`○ ${c.script} — no such script in package.json`);
  if (!present.length) return console.log("precommit: no checks to run"), 0;
  const readers = present.some((c) => c.script === "test") ? runtimeReaders(root, base) : [];
  if (readers.length) present.push(readersCheck(readers));
  const outcomes = await runChecks(root, present);
  const failed = outcomes.filter((o) => !o.ok);
  if (!failed.length) return console.log(`precommit: all ${outcomes.length} green`), 0;
  const dir = mkdtempSync(path.join(os.tmpdir(), "elves-precommit-"));
  for (const [i, o] of failed.entries()) {
    // two failed checks of one script (the `test` runs) — a file each: test.log, test-2.log (#972)
    const nth = failed.slice(0, i).filter((f) => f.check.script === o.check.script).length + 1;
    const file = path.join(dir, `${o.check.script.replace(/[^a-z0-9-]/gi, "-")}${nth > 1 ? `-${nth}` : ""}.log`);
    writeFileSync(file, o.output);
    console.log(`\n${o.line}\n${detailsOf(o.output).join("\n")}\nthe whole output: ${file}`);
  }
  // the machine slept while the failed checks ran (#930): their timeouts are the sleep — the summary names it
  const slept = sleepLine(Math.min(...failed.map((o) => o.start)), Math.max(...failed.map((o) => o.end)));
  console.log(`\nprecommit: ${failed.length} of ${outcomes.length} failed — ${failed.map((o) => o.check.script).join(", ")}${slept ? `; ${slept}` : ""}`);
  return 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
