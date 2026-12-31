#!/usr/bin/env bun
/**
 * test-shard — a CI shard's Playwright files by the durations of the last green run, not by the count of tests.
 * Playwright's `--shard` doesn't look at time: it cuts the suite in a row by the count of tests in path order; the heavy
 * tests of one folder go to one shard, the PR waits for it, the others stand idle. The script lays out the files
 * greedily — the longest into the lightest shard — and prints the shard's filters, one per line; CI passes them to the
 * runner instead of `--shard`. bun test does it itself — `bun test --shard=<k>/<n> --timings=<file>… --update-timings`
 * (#832), any `--runner` but `playwright` is a call error that names it.
 *
 *   bun test-shard.ts --shard <k>/<n> --runner playwright --list <file|-> [--report <file>]… [--root DIR]
 *
 * - `--list` — the run's test files: `playwright test --list --reporter=json`; its absolute paths become relative to the
 *   root (`--root`, default — the current directory: the runner reads the filters from it).
 * - `--report` — the last green run's reports, Playwright JSON as for spec-doc; a report's path is matched to the listed
 *   file it ends with — a report from another machine works. A missing report file isn't an error: the reports are an
 *   artifact of the previous run, and it may be gone. No durations — the files are split equally by count; a file
 *   without a measurement gets the mean.
 * - A filter — an escaped regular expression anchored at the end of the path. A filter that also takes another file (a
 *   path that ends another path) — both go into one shard: the shard's filters take exactly its files.
 * - The same inputs give the same shards: files and ties — by path, without time or randomness.
 *
 * Codes: 0 — the shard is printed (an empty one too: more shards than files — stdout is empty, CI doesn't start the
 * runner: without filters it would run everything), 2 — a call error (arguments, the list or a report unreadable).
 * Runs under Bun, no dependencies.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { loadDurations } from "./speclib.ts";

const posix = path.posix;

const USAGE =
  "test-shard --shard <k>/<n> --runner playwright --list <file|-> [--report <file>]… [--root DIR]";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

Prints the Playwright test files that one CI shard should run, so that all shards take about the same time.
The durations come from the reports of the last green run: the longest file goes to the shard with the least work. The files
are printed as regular expressions, one per line, to be passed to playwright test instead of its own --shard option. If a
shard gets no files, nothing is printed: don't start Playwright then, because without files it runs all tests.

  --list     The output of playwright test --list --reporter=json, from a file or from stdin (-).
  --report   A Playwright JSON report of the last green run. A missing file is skipped. A test file without a duration
             counts as an average one; without any durations each shard gets the same number of files.
  --root     The directory where the runner is started, the current one by default.

bun test does this by itself: bun test --shard=<k>/<n> --timings=<file> --update-timings.
Exit codes: 0 — printed, 2 — a wrong call.

Examples:
  test-shard --shard 1/2 --runner playwright --list .test-files.json --report .test-last/.test-playwright.json`;

class Fail extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

type Json = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The run's test files from the list: paths relative to the root, without repeats, by path. */
function listed(file: string, roots: string[]): string[] {
  let text: string;
  try {
    text = readFileSync(file === "-" ? 0 : file, "utf8");
  } catch (e) {
    throw new Fail(`--list ${file}: ${(e as Error).message}`, 2);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined; // not JSON — the same error as another JSON
  }
  if (
    !data ||
    typeof data !== "object" ||
    !("suites" in data && "config" in data)
  )
    throw new Fail(
      `--list ${file}: unknown format (expected playwright test --list --reporter=json)`,
      2,
    );
  // a file's suite — the path relative to config.rootDir
  const d = data as Json;
  const rootDir = str((d.config as Json | null)?.rootDir).replace(/\\/g, "/");
  const paths = (Array.isArray(d.suites) ? (d.suites as Json[]) : []).map(
    (s) => {
      const f = (str(s.file) || str(s.title)).replace(/\\/g, "/");
      return rootDir ? posix.join(rootDir, f) : f;
    },
  );
  const out = new Set<string>();
  for (const p of paths) if (p) out.add(relative(p, roots));
  return [...out].sort();
}

/** A path from the list — relative to the root; the root is given as is and as the real path (a symlink in it). */
function relative(p: string, roots: string[]): string {
  if (!posix.isAbsolute(p)) return posix.normalize(p);
  for (const root of roots) {
    const rel = posix.relative(root, p);
    if (rel && rel !== ".." && !rel.startsWith("../")) return rel;
  }
  throw new Fail(
    `${p}: outside the root ${roots[0]} — run from the repository root or pass --root`,
    2,
  );
}

/**
 * The listed files' durations, ms. A report's path goes to the listed file it ends with (the longest such); several
 * paths of one report end with one listed file — the shortest is that file, the others lie deeper, in a directory the
 * list doesn't have. A file in several reports — the longest duration: the same report passed twice doesn't double it.
 */
function durations(files: string[], reports: string[]): Map<string, number> {
  const byName = new Map<string, string[]>();
  for (const f of files)
    byName.set(posix.basename(f), [
      ...(byName.get(posix.basename(f)) ?? []),
      f,
    ]);
  const out = new Map<string, number>();
  for (const report of reports) {
    if (!existsSync(report)) {
      console.error(`test-shard: no report ${report} — no durations from it`);
      continue;
    }
    let found: Map<string, number>;
    try {
      found = loadDurations(report);
    } catch (e) {
      throw new Fail(`--report ${(e as Error).message}`, 2);
    }
    const mine = new Map<string, { length: number; ms: number }>();
    for (const [p, ms] of found) {
      const f = (byName.get(posix.basename(p)) ?? [])
        .filter((l) => p === l || p.endsWith("/" + l))
        .sort((a, b) => b.length - a.length)[0];
      if (!f) continue;
      const seen = mine.get(f);
      if (!seen || p.length < seen.length)
        mine.set(f, { length: p.length, ms });
    }
    for (const [f, { ms }] of mine) out.set(f, Math.max(out.get(f) ?? 0, ms));
  }
  return out;
}

/**
 * Does the filter of file `a` also take file `b`: Playwright tests the regular expression against the absolute path, and
 * `(^|/)<a>$` takes a file whose path ends with `/<a>`.
 */
const takes = (a: string, b: string, root: string): boolean =>
  `${root}/${b}`.endsWith(`/${a}`);

const escapeRe = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The filter of a file: it takes the file and at most files of its group (`groupsOf`). */
const filterOf = (file: string): string => `/(^|\\/)${escapeRe(file)}$/`;

/** Files whose filters take one another — groups (a union of the "takes" relation), each by path. */
function groupsOf(files: string[], root: string): string[][] {
  const parent = files.map((_, i) => i);
  const find = (i: number): number =>
    parent[i] === i ? i : (parent[i] = find(parent[i]!));
  for (let i = 0; i < files.length; i++)
    for (let j = 0; j < files.length; j++)
      if (i !== j && takes(files[i]!, files[j]!, root))
        parent[find(j)] = find(i);
  const groups = new Map<number, string[]>();
  files.forEach((f, i) =>
    groups.set(find(i), [...(groups.get(find(i)) ?? []), f]),
  );
  return [...groups.values()];
}

/**
 * Greedy layout: groups from the heaviest into the lightest shard (ties — the first). The sort is stable: groups of one
 * weight stay in path order — the list is sorted.
 */
function layout(
  groups: { files: string[]; weight: number }[],
  n: number,
): { files: string[]; load: number }[] {
  const shards = Array.from({ length: n }, () => ({
    files: [] as string[],
    load: 0,
  }));
  const order = [...groups].sort((x, y) => y.weight - x.weight);
  for (const g of order) {
    const lightest = shards.reduce((best, s) =>
      s.load < best.load ? s : best,
    );
    lightest.files.push(...g.files);
    lightest.load += g.weight;
  }
  return shards;
}

const sec = (ms: number): string => `${Math.round(ms / 1000)} s`;

export function main(argv: string[]): number {
  try {
    let opts;
    try {
      opts = parseArgs({
        args: argv,
        options: {
          shard: { type: "string" },
          runner: { type: "string" },
          list: { type: "string" },
          report: { type: "string", multiple: true, default: [] },
          root: { type: "string" },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (e) {
      throw new Fail(`${(e as Error).message}\n${USAGE}`, 2);
    }
    const v = opts.values;
    if (v.help) return (console.log(HELP), 0);
    const m = /^(\d+)\/(\d+)$/.exec(v.shard ?? "");
    const [k, n] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
    if (!m || k < 1 || k > n)
      throw new Fail(
        `--shard: <k>/<n> with 1 ≤ k ≤ n is needed, not «${v.shard ?? ""}»\n${USAGE}`,
        2,
      );
    if (v.runner !== "playwright")
      throw new Fail(
        `--runner «${v.runner ?? ""}»: only playwright — bun test splits its files by durations itself: bun test --shard=${k}/${n} --timings=<file>… --update-timings\n${USAGE}`,
        2,
      );
    if (!v.list) throw new Fail(`--list <file|-> is required\n${USAGE}`, 2);
    const root = path.resolve(v.root ?? process.cwd()).replace(/\\/g, "/");
    if (!existsSync(root))
      throw new Fail(`--root ${root}: no such directory`, 2);
    const real = realpathSync(root).replace(/\\/g, "/");

    const files = listed(v.list, [root, real]);
    const measured = durations(files, v.report);
    const known = [...measured.values()];
    // no durations at all — every file weighs the same: the split is by count
    const mean = known.length
      ? known.reduce((a, b) => a + b, 0) / known.length
      : 1;
    const weight = (f: string): number => measured.get(f) ?? mean;
    const groups = groupsOf(files, real).map((g) => ({
      files: g,
      weight: g.reduce((s, f) => s + weight(f), 0),
    }));
    for (const g of groups)
      if (g.files.length > 1)
        console.error(
          `test-shard: one shard for ${g.files.join(", ")} — the filter of one also takes another`,
        );
    const shards = layout(groups, n);
    const mine = shards[k - 1]!;
    const total = shards.reduce((s, x) => s + x.load, 0);
    const count = `shard ${k}/${n} — ${mine.files.length} of ${files.length} files`;
    if (!known.length)
      console.error(
        `test-shard: no durations of the last green run — the files are split equally by count; ${count}`,
      );
    else {
      const unknown = files.filter((f) => !measured.has(f)).length;
      console.error(
        `test-shard: ${count}, ${sec(mine.load)} of ${sec(total)} by the last green run${unknown ? `; ${unknown} without a measurement — the mean, ${sec(mean)}` : ""}`,
      );
    }
    const out = [...mine.files].sort().map((f) => filterOf(f));
    if (out.length) process.stdout.write(out.join("\n") + "\n");
    return 0;
  } catch (e) {
    console.error(`test-shard: ${(e as Error).message}`);
    return e instanceof Fail ? e.code : 2;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
