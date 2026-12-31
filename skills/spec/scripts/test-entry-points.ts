#!/usr/bin/env bun
/**
 * test-entry-points — checks the entry-point registry against the call log: every entry point (route, page, job,
 * command) is called by at least one capability test. The log is written by the harness's `journal` during the run;
 * logs of shards and runners are gathered from the directory and its subdirectories (a directory per runner). A call
 * not from `tests/capabilities/` doesn't count: claimed behavior is a capability, not a standard or a helper. Ids in
 * the registry don't repeat (a repeat would hide an uncovered entry point behind a covered one), every id of the log is
 * in the registry (otherwise the format diverged or the registry is incomplete).
 *
 *   bun test-entry-points.ts --entries <entries.json | entries.ts> [--journal .test-journal] [--exceptions <directory>]
 *                      [--standard tests/standards/entry-points] [--section <name>] [--report .test-entry-points.xml]
 *
 *   bun test-entry-points.ts --entries <…> --since <ref> [--journal …] [--exceptions …]
 *
 * `--since <ref>` — before the push (#947, `precommit` calls it): only the entry points the branch adds — in the registry
 * now, not in the registry of the merge-base with the ref, read in a temporary worktree there (dependencies — the
 * checkout's `node_modules`) — against the calls of a part of the tests. The rest of the registry, repeats, ids not
 * from it and the exceptions need the whole run: they are CI's. No report. No registry to compare with (the branch
 * brings it, a build writes it, it doesn't load there) — code 3: nothing is checked. `--ids` prints the registry's ids
 * as a JSON line.
 *
 * The registry is a JSON array of strings or a project module (default — an array or a function that returns it): entry
 * points from the code, not a hand-written list. Exceptions — the standard folder's `exceptions/` directory (a topic's
 * section — `exceptions/<section>/`), a file per exception (`{ item, issue, reason }`): an entry point without a test,
 * with a task, until a test appears; once it appears — "remove the exception". The report is JUnit in the standard's
 * folder (`spec-doc` puts it into the spec with the description from the standard's `<folder>.md`; with `--section` — a
 * section of the topic `--standard` (#685), the description from `<section>.md`; without both flags a registry
 * `tests/standards/<topic>/<section>.entries.ts` names that topic and section, #751). Codes: 0 — everything is claimed,
 * 1 — there are unclaimed ones or exception errors, 2 — a call error, 3 — with `--since`, no registry to compare with.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { GhError, inTempWorktree } from "../../github/scripts/github.ts";
import locale from "../../github/scripts/locale.ts";
import { git } from "./green.ts";
import { exceptionFiles } from "./harness.ts";
import type { Exception } from "./harness.ts";

const USAGE =
  "test-entry-points --entries <entries.json | entries.ts> [--journal .test-journal] [--exceptions tests/standards/entry-points/exceptions] [--standard tests/standards/entry-points] [--section <name>] [--report .test-entry-points.xml] [--since <ref> | --ids]";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

Checks that every entry point of the project is called by at least one capability test.
Entry points are routes, pages, jobs and commands. The project lists them from its code in the file of --entries: a JSON
array of strings, or a module that exports the array or a function returning it. The calls come from the log that journal()
of harness.ts writes during the run.

  --journal      The directory with the logs, .test-journal by default.
  --exceptions   The directory with the entry points that have no test yet, a file with a task for each.
  --standard, --section, --report
                 Where the result goes in the specification, and the JUnit file for spec-doc.
  --since        Checks only the entry points that the branch adds since its merge-base with <ref>, and writes no report.
  --ids          Prints the names of all entry points as a JSON line.

Exit codes: 0 — every entry point is called, 1 — some aren't, or an exception is wrong, 2 — a wrong call, 3 — with --since:
the base has no list to compare with.

Examples:
  test-entry-points --entries tests/standards/entry-points/entries.ts
  test-entry-points --entries tests/standards/routes/entry-points.entries.ts   # in the specification: topic routes, section entry-points
  test-entry-points --entries entries.json --journal .test-journal --report .test-entry-points.xml
  test-entry-points --entries tests/standards/entry-points/entries.ts --since origin/main`;
const CAPABILITIES = "tests/capabilities/";

interface Case {
  name: string;
  failure?: string;
}

/** A JSON file or a project module: default — a value or a function that returns it. */
async function load(file: string): Promise<unknown> {
  if (file.endsWith(".json")) return JSON.parse(readFileSync(file, "utf8"));
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  const v = mod.default;
  return typeof v === "function" ? await (v as () => unknown)() : v;
}

/** Entry point → test files that called it (all logs of the directory and subdirectories — a directory per runner). */
function readJournal(dir: string): Map<string, Set<string>> {
  const calls = new Map<string, Set<string>>();
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" });
  for (const f of files.filter((f) => f.endsWith(".jsonl")).sort()) {
    for (const line of readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const { id, test } = JSON.parse(line) as {
        id: string;
        test: string | null;
      };
      calls.set(
        id,
        (calls.get(id) ?? new Set()).add(test ?? "(not from a test)"),
      );
    }
  }
  return calls;
}

/** The registry's ids: an entry is a string or an object with `id`. */
async function idsOf(entries: string): Promise<string[]> {
  const raw = await load(path.resolve(entries));
  if (!Array.isArray(raw))
    throw new Error(`${entries}: the registry is an array of entry points`);
  return raw.map((e) =>
    typeof e === "string" ? e : String((e as { id?: unknown }).id),
  );
}

/** The registry's ids at a commit, read in a temporary worktree by this script's `--ids`; a string — why there are none. */
function idsAt(commit: string, entries: string): string[] | string {
  const cwd = process.cwd();
  const top = git(cwd, ["rev-parse", "--show-toplevel"])!.trim();
  const prefix = git(cwd, ["rev-parse", "--show-prefix"])!.trim();
  const rel = path.relative(cwd, path.resolve(entries));
  const io = {
    gh: () => {
      throw new Error("test-entry-points: gh isn't needed");
    },
    out: (l: string) => console.log(l),
    err: (l: string) => console.error(l),
    env: process.env,
    cwd: top,
  };
  // a signal meanwhile doesn't kill the script before the worktree is removed
  const hold = () => {};
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, hold);
  try {
    return inTempWorktree(io, "claims", commit, (dir) => {
      const root = path.join(dir, prefix);
      if (!existsSync(path.join(root, rel))) return "it isn't there";
      for (const at of new Set(["", prefix])) {
        const modules = path.join(top, at, "node_modules");
        if (
          existsSync(modules) &&
          !existsSync(path.join(dir, at, "node_modules"))
        )
          symlinkSync(modules, path.join(dir, at, "node_modules"));
      }
      const r = spawnSync(
        process.execPath,
        [
          "--no-env-file",
          fileURLToPath(import.meta.url),
          "--entries",
          rel,
          "--ids",
        ],
        { cwd: root, encoding: "utf8" },
      );
      if (r.status !== 0)
        return (r.stderr ?? "").trim().split("\n").at(-1) || `code ${r.status}`;
      return JSON.parse(r.stdout.trim().split("\n").at(-1)!) as string[];
    });
  } catch (e) {
    if (e instanceof GhError) return e.message;
    throw e;
  } finally {
    for (const s of signals) process.off(s, hold);
  }
}

/** `--since`: the entry points the branch adds, each called by a capability test or an exception. */
async function checkNew(
  ref: string,
  entries: string,
  journal: string,
  exceptions: Exception[],
): Promise<number> {
  const none = (why: string) => (
    console.error(
      `test-entry-points: ${why} — the new entry points aren't known, the whole registry is checked in CI`,
    ),
    3
  );
  const base = git(process.cwd(), ["merge-base", ref, "HEAD"])?.trim();
  if (!base) throw new Error(`--since ${ref}: no merge-base with HEAD`);
  if (entries.endsWith(".json") && !existsSync(entries))
    return none(`no registry ${entries}: a build writes it`);
  const now = [...new Set(await idsOf(entries))].sort();
  const before = idsAt(base, entries);
  if (typeof before === "string")
    return none(`no registry ${entries} on ${base.slice(0, 7)} (${before})`);
  const known = new Set([...before, ...exceptions.map((e) => e.item)]);
  const added = now.filter((id) => !known.has(id));
  const calls = existsSync(journal)
    ? readJournal(journal)
    : new Map<string, Set<string>>();
  const unclaimed = added.filter((id) => !claimedIn(calls, id));
  for (const id of unclaimed) {
    const from = [...(calls.get(id) ?? [])].sort();
    console.error(
      `test-entry-points: ✗ ${id} is not called by any capability test${from.length ? ` (calls: ${from.join(", ")})` : ""} — add a test that calls it, not a mock; a test of another runner (e2e) calls it — run that test: its log counts`,
    );
  }
  console.error(
    `test-entry-points: new entry points since ${base.slice(0, 7)}: ${added.length}, not called by capability tests: ${unclaimed.length}${unclaimed.length ? ` — ${unclaimed.join(", ")}` : ""}`,
  );
  return unclaimed.length ? 1 : 0;
}

/** The entry point is called by a capability test: a call from a standard or a helper isn't claimed behavior. */
const claimedIn = (calls: Map<string, Set<string>>, id: string): boolean =>
  [...(calls.get(id) ?? [])].some((t) => t.startsWith(CAPABILITIES));

const esc = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

/** JUnit as in `bun test`: a suite per file, a nested suite — describe, testcase with file. */
function junit(file: string, describe: string, cases: Case[]): string {
  const f = esc(file);
  const body = cases
    .map((c) =>
      c.failure
        ? `      <testcase name="${esc(c.name)}" file="${f}">\n        <failure message="${esc(c.failure)}" />\n      </testcase>`
        : `      <testcase name="${esc(c.name)}" file="${f}" />`,
    )
    .join("\n");
  const failures = cases.filter((c) => c.failure).length;
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="test-entry-points" tests="${cases.length}" failures="${failures}">
  <testsuite name="${f}" file="${f}" tests="${cases.length}" failures="${failures}">
    <testsuite name="${esc(describe)}" file="${f}" tests="${cases.length}" failures="${failures}">
${body}
    </testsuite>
  </testsuite>
</testsuites>
`;
}

const DEFAULT_STANDARD = "tests/standards/entry-points";
/** A registry `tests/standards/<topic>/<section>.entries.<ext>` — its topic and section (#751). */
const SECTION_ENTRIES =
  /(?:^|\/)(tests\/standards\/[^/]+)\/([^/]+)\.entries\.(?:[cm]?[jt]s|json)$/;

/**
 * Where the report goes: explicit `--standard`/`--section` win; without them a registry
 * `tests/standards/<topic>/<section>.entries.ts` names its topic and section — a registry moved to another topic takes
 * its report along, a default path hidden in the script would leave it under the old one (#751); otherwise — `tests/standards/entry-points`.
 */
function reportPlace(
  entries: string,
  standard?: string,
  section?: string,
): { standard: string; section: string } {
  const m = SECTION_ENTRIES.exec(entries.split(path.sep).join("/"));
  const topic = (standard ?? m?.[1] ?? DEFAULT_STANDARD).replace(/\/+$/, "");
  const name =
    section ??
    (standard === undefined && m ? m[2]! : path.posix.basename(topic));
  return { standard: topic, section: name };
}

export async function main(argv: string[]): Promise<number> {
  let opts;
  try {
    opts = parseArgs({
      args: argv,
      options: {
        entries: { type: "string" },
        journal: { type: "string", default: ".test-journal" },
        exceptions: { type: "string" },
        standard: { type: "string" },
        section: { type: "string" },
        report: { type: "string", default: ".test-entry-points.xml" },
        since: { type: "string" },
        ids: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    console.error(`test-entry-points: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const v = opts.values;
  if (v.help) return (console.log(HELP), 0);
  if (!v.entries) return (console.error(USAGE), 2);
  let entries: string[];
  let repeated: string[];
  let exceptions: Exception[] = [];
  let calls: Map<string, Set<string>>;
  try {
    if (v.since !== undefined)
      return await checkNew(
        v.since,
        v.entries,
        v.journal,
        v.exceptions ? exceptionFiles(v.exceptions) : [],
      );
    const ids = await idsOf(v.entries);
    if (v.ids) return (console.log(JSON.stringify(ids)), 0);
    const count = new Map<string, number>();
    for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1);
    entries = [...count.keys()].sort();
    repeated = entries
      .filter((id) => count.get(id)! > 1)
      .map((id) => `${id} ×${count.get(id)}`);
    if (v.exceptions) {
      exceptions = exceptionFiles(v.exceptions);
    }
    if (!existsSync(v.journal)) {
      throw new Error(
        `no log ${v.journal} — the harness's journal writes it during the test run (shard logs go into one directory)`,
      );
    }
    calls = readJournal(v.journal);
  } catch (e) {
    console.error(`test-entry-points: ${(e as Error).message}`);
    return 2;
  }

  // check test names are in the project language, like the harness's names: they go into the spec
  const N = locale.names(locale.projectLanguage());
  const claimed = (id: string) => claimedIn(calls, id);
  const excepted = new Map(exceptions.map((e) => [e.item, e]));
  const cases: Case[] = [];
  cases.push({
    name: locale.fill(N.spec.harness.registryNotEmpty, {
      registry: N.spec.claims.registry,
      tag: "",
    }),
    failure: entries.length
      ? undefined
      : "the entry-point registry is empty — the selection from the code is wrong",
  });
  cases.push({
    name: N.spec.claims.unique,
    failure: repeated.length
      ? `an id repeats in the registry: ${repeated.join(", ")} — each entry point has its own id, otherwise an uncovered one hides behind a covered one`
      : undefined,
  });
  for (const id of entries.filter((id) => !excepted.has(id))) {
    const from = [...(calls.get(id) ?? [])].sort();
    cases.push({
      name: locale.fill(N.spec.claims.called, { entry: id }),
      failure: claimed(id)
        ? undefined
        : `${id} is not called by any capability test${from.length ? ` (calls: ${from.join(", ")})` : ""} — add a test or remove the entry point`,
    });
  }
  const registered = new Set(entries);
  const unknown = [...calls.keys()]
    .filter((id) => !registered.has(id))
    .sort()
    .map((id) => `${id} (calls: ${[...calls.get(id)!].sort().join(", ")})`);
  cases.push({
    name: N.spec.claims.known,
    failure: unknown.length
      ? `ids from the log are not in the registry: ${unknown.join("; ")} — the log's id format diverged from the registry, the registry is incomplete, or the log is left over from a previous run (resetJournal)`
      : undefined,
  });
  for (const e of [...excepted.values()].sort((a, b) =>
    a.item < b.item ? -1 : 1,
  )) {
    let failure: string | undefined;
    if (!Number.isInteger(e.issue) || e.issue <= 0)
      failure = `exception ${e.item} has no issue`;
    else if (!e.reason?.trim()) failure = `exception ${e.item} has no reason`;
    else if (!entries.includes(e.item))
      failure = `entry point ${e.item} is not in the registry — remove the exception: delete ${e.file}`;
    else if (claimed(e.item))
      failure = `${e.item} is already called by a capability test — remove the exception: delete ${e.file} (#${e.issue})`;
    cases.push({
      name: locale.fill(N.spec.harness.exception, {
        tag: "",
        item: e.item,
        issue: e.issue,
      }),
      failure,
    });
  }

  const { standard, section } = reportPlace(v.entries, v.standard, v.section);
  // a section of a topic (#685) — its file `<section>.test.ts`: spec-doc shows it under the section with `<section>.md`
  writeFileSync(
    v.report,
    junit(`${standard}/${section}.test.ts`, N.spec.claims.describe, cases),
  );
  const unclaimed = entries.filter((id) => !excepted.has(id) && !claimed(id));
  const failed = cases.filter((c) => c.failure);
  console.error(
    `test-entry-points: entry points: ${entries.length}, not called by capability tests: ${unclaimed.length}, exceptions: ${excepted.size}; report: ${v.report}`,
  );
  for (const c of failed) console.error(`test-entry-points: ✗ ${c.failure}`);
  return failed.length ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
