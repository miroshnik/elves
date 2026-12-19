/**
 * The mark of green checks — how `precommit` knows what a round of fixes has to repeat (#947). One call ran the whole
 * set again after a one-file edit: ≈ 8,000 tests of the branch, 4–5 minutes, for one new test file.
 *
 * A check that finished green leaves a record in `elves-precommit.json` of the worktree's git directory: the snapshot —
 * a commit of the working tree as it was at the start of the run, untracked files too, ignored ones not; a clean tree
 * is HEAD itself — the merge-base with the base and the Bun version. No ref holds the snapshot: git's gc removes it in
 * weeks, and a mark without its commit is no mark. The next run compares the trees: a check whose inputs didn't change
 * isn't repeated. What isn't in the tree — `.env*`, installed dependencies, a database — the mark doesn't see: the run
 * after such a change goes with the file deleted.
 *
 * A library of `precommit`, not a command.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

/** A call of an entry point in the harness's journal: its id and the test file it came from. */
export interface Call {
  id: string;
  test: string | null;
}

/** A check's last green run; `calls` — the entry points the affected tests of the branch called, the `test` check's. */
interface Mark {
  snapshot: string;
  base: string;
  bun: string;
  calls?: Call[];
}

const MARKS = "elves-precommit.json";

/** git's output, or null — it failed: no repository, no such revision. */
export function git(
  root: string,
  args: string[],
  env: Record<string, string> = {},
): string | null {
  const r = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return r.status === 0 ? r.stdout : null;
}

/** The working tree as a commit: HEAD when nothing differs from it, otherwise a commit no ref holds; git failed — null. */
function snapshotOf(root: string): string | null {
  const index = git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ])?.trim();
  const head = git(root, ["rev-parse", "--verify", "HEAD"])?.trim();
  if (!index || !head) return null;
  const dir = mkdtempSync(path.join(os.tmpdir(), "elves-index-"));
  try {
    // the index of its own: the user's staged changes stay as they are; a copy — git rereads only the changed files
    const own = { GIT_INDEX_FILE: path.join(dir, "index") };
    if (existsSync(index)) {
      copyFileSync(index, own.GIT_INDEX_FILE);
      // git rereads a file not older than its index (edited within the same second): a copy newer than the original
      // would hide the edit
      const at = Math.floor(statSync(index).mtimeMs / 1000);
      utimesSync(own.GIT_INDEX_FILE, at, at);
    }
    if (git(root, ["add", "-A", "--", ":/"], own) === null) return null;
    const tree = git(root, ["write-tree"], own)?.trim();
    if (!tree) return null;
    if (tree === git(root, ["rev-parse", "HEAD^{tree}"])?.trim()) return head;
    const author = [
      "-c",
      "user.name=elves",
      "-c",
      "user.email=elves@localhost",
    ];
    return (
      git(root, [
        ...author,
        "commit-tree",
        tree,
        "-p",
        head,
        "-m",
        "elves precommit: the working tree",
      ])?.trim() ?? null
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The marks of this worktree against the state of the tree now. */
export interface Marks {
  /** The merge-base with the base. */
  base: string;
  /** The last green run of the check that still counts: its snapshot, the files changed since, the calls it kept. */
  of(
    check: string,
  ): { snapshot: string; changed: string[]; calls: Call[] } | null;
  /** The check is green on the tree of this run's start. */
  set(check: string, calls?: Call[]): void;
}

/** The marks for a base, or null — there is nothing to compare: no git, no commit, no such base. */
export function marksOf(root: string, baseRef: string): Marks | null {
  const base = git(root, ["merge-base", baseRef, "HEAD"])?.trim();
  const file = git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    MARKS,
  ])?.trim();
  const snapshot = base && file ? snapshotOf(root) : null;
  if (!base || !file || !snapshot) return null;
  let marks: Record<string, Mark> = {};
  try {
    marks = JSON.parse(readFileSync(file, "utf8")) as Record<string, Mark>;
  } catch {
    // no file yet, or one cut off by a kill: every check runs
  }
  const bun = process.versions["bun"] ?? "";
  return {
    base,
    of(check) {
      const m = marks[check];
      // another base — other affected tests; another Bun — another runner: the mark says nothing about them
      if (!m || m.base !== base || m.bun !== bun) return null;
      const changed = git(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        m.snapshot,
        snapshot,
      ]);
      return changed === null
        ? null
        : {
            snapshot: m.snapshot,
            changed: changed.split("\0").filter(Boolean),
            calls: m.calls ?? [],
          };
    },
    set(check, calls) {
      marks[check] = { snapshot, base, bun, ...(calls ? { calls } : {}) };
      try {
        writeFileSync(file, JSON.stringify(marks, null, 1) + "\n");
      } catch {
        // a git directory this process can't write to (a sandbox): the next run repeats the check
      }
    },
  };
}
