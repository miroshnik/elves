#!/usr/bin/env bun
/**
 * actuals — task actuals from Claude Code transcripts.
 *
 * Subcommands:
 *   actuals fact     — actual (the agent's active hours) from Claude Code transcripts for an issue
 *   actuals period   — summary of all the repo's sessions over a period, not tied to tasks: the flow before and after
 *   actuals usage    — the flow's use over a period: calls of its commands, --help, reference reads, bypasses, the unused
 *
 * Runs on Bun (`bun actuals.ts …`), only `node:` APIs + the `gh` CLI. The source of truth is GitHub (the comment with the
 * HTML marker <!-- fact {...} --> and, where the repository has a board, the project field "Actual, h"). Without --write
 * nothing is written to GitHub.
 */

import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import {
  linkedProjects,
  LINKED_PROJECTS,
  mainProject,
} from "../../github/scripts/board.ts";
import { BYPASSES } from "../../github/scripts/bypasses.ts";
import {
  overviewEntry,
  readyCommand,
  SandboxRefusal,
  sandboxLine,
  sandboxRefusal,
} from "../../github/scripts/command.ts";
import locale from "../../github/scripts/locale.ts";
import type { Names, Plural } from "../../github/scripts/locale.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const HOME = os.homedir();
// The skill's personal state (repository registry, cache) lives in an agent-neutral directory:
// $ELVES_CONFIG_DIR, otherwise ~/.config/elves — one expression in all scripts (the Elves config-dir standard):
// github pins a task to a session in the same directory.
export const STATE_DIR =
  process.env.ELVES_CONFIG_DIR || path.join(HOME, ".config", "elves");
export const REGISTRY_PATH = path.join(STATE_DIR, "repos.json");
const CACHE_DIR = path.join(STATE_DIR, "cache", "actuals");
// The actual's source: local Claude Code transcripts (~/.claude/projects). Other agents' sessions (#836) and Claude
// Code cloud sessions (#837) aren't read.
const PROJECTS_DIR = path.join(HOME, ".claude", "projects");
// Session pinning to tasks: `github task start` writes <state directory>/sessions/<session id> with the line
// owner/repo#N — "this session works on this task" (taskOf).
export const PINS_DIR = path.join(STATE_DIR, "sessions");
// A dispatcher's hand-outs: `github task queue --assignment` appends to <state directory>/dispatchers/<session id>.tasks
// a line `owner/repo#N <worktree>` per task — "a subagent of this session works on this task".
const HANDOUTS_DIR = path.join(STATE_DIR, "dispatchers");

/**
 * The caches of when the skill was `est` (#1018) — `cache/usage.json` and `cache/<owner>__<repo>/` — and the Codex index
 * no version reads any more (#836): removed on the first run, the caches are built anew under the skill's name.
 */
function dropFormerCaches(): void {
  const dir = path.dirname(CACHE_DIR);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir))
    if (/^(?:usage|codex-index)\.json$|__/.test(name))
      rmSync(path.join(dir, name), { recursive: true, force: true });
}

function ensureConfigDir(): void {
  mkdirSync(STATE_DIR, { recursive: true });
}

// Project fields by dictionary key (`fields` in the github skill's locales): "Actual, h" and its Russian name are
// one field, a name in any language; comments are written in the project language (`locale.projectLanguage`), parsed
// in any.
export const FIELD_FACT = "actual";
export const FIELD_STATUS = "status";
export const FIELD_TOK = "tokens"; // an optional field: present in the project — filled in, absent — skipped

/** Key of a project field by its name in any dictionary language; not one of these — null. */
function fieldKey(name: string | undefined): string | null {
  if (name === "Status") return FIELD_STATUS;
  for (const n of locale.everyNames()) {
    if (name === n.fields.actual) return FIELD_FACT;
    if (name === n.fields.tokens) return FIELD_TOK;
  }
  return null;
}
/** Names in the project language of the current directory. */
const projectNames = (): Names => locale.names(locale.projectLanguage());
/** Field name in output: as in the project; no field — in the project language. */
function fieldShown(meta: Meta, key: string): string {
  const n = projectNames();
  const byKey: Record<string, string> = {
    [FIELD_FACT]: n.fields.actual,
    [FIELD_TOK]: n.fields.tokens,
    [FIELD_STATUS]: "Status",
  };
  return meta.fields[key]?.name ?? byKey[key] ?? key;
}

// Task types = conventional commit types + research (a spike without code). The same words are
// branch prefixes: <type>/<issue>-<slug> (an area prefix is allowed: <area>/<type>/<issue>-<slug>).
export const TASK_TYPES = [
  "feat",
  "fix",
  "docs",
  "refactor",
  "perf",
  "test",
  "chore",
  "ci",
  "build",
  "research",
] as const;
// the same copy — TASK_TYPES and TASK_BRANCH_RE in skills/github/scripts/github.ts and skills/task-env/scripts/task-env.ts:
// no shared module: github and task-env import no other skill (tests/standards/scripts/skill-imports); the standard
// tests/standards/scripts/task-branch keeps the parsing identical
const BRANCH_CONV_RE = new RegExp(
  "^(?:[\\p{L}\\p{N}_.-]+/)?(" + TASK_TYPES.join("|") + ")/(\\d{1,6})-",
  "iu",
);
const PR_PAGE = 50;
const PR_MAX = 500;
const SESSION_CACHE_V = 27; // transcript cache format version (changed — reparse): 27 — a record without a branch and a
// task hint, the subagents' tasks by number (Session.tasks)
const PROJECT_META_TTL = 86400; // a day: reread the cache of project/field ids

// Repository registry — the personal file <state directory>/repos.json (not part of the skill's repo).
// Format: {"owner/repo": {"paths": ["/abs/path/to/checkout", ...]}}
// Without an entry the repo is determined from git remote origin of the current directory; paths are needed to find
// transcripts (~/.claude/projects). The board isn't in the registry: it is the github skill's rule (`mainProject`, #880).
type Registry = Record<string, { paths?: string[] }>;

// Files not counted in the diff: lock files, snapshots, minified code, build output.
const DIFF_EXCLUDE = new RegExp(
  "(^|/)(package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|bun\\.lockb?|Cargo\\.lock|" +
    "poetry\\.lock|composer\\.lock|Gemfile\\.lock|go\\.sum|Podfile\\.lock)$" +
    "|(^|/)__snapshots__/|\\.snap$|\\.min\\.(js|css)$|(^|/)(dist|build)/|\\.generated\\.",
  "i",
);

export class ActualsError extends Error {}

/** The number exists, but not as an issue (usually it's a PR). */
export class NotAnIssue extends ActualsError {}

const errIs = (e: unknown, text: string) =>
  String((e as Error).message ?? e)
    .toLowerCase()
    .includes(text.toLowerCase());

function die(msg: string, code = 1): never {
  console.error(`error: ${msg}`);
  process.exit(code);
}

// ----------------------------------------------------------------------------
// Utilities
// ----------------------------------------------------------------------------

/** ISO string (UTC, with Z or an offset) → epoch seconds. */
export function parseTs(s: string | null | undefined): number | null {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t / 1000;
}

const two = (n: number) => String(n).padStart(2, "0");

function fmtLocal(epoch: number): string {
  const d = new Date(epoch * 1000);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function fmtH(h: number | null | undefined, digits = 2): string {
  if (h === null || h === undefined) return "—";
  const s = h.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
  return s || "0";
}

export function plural(n: number, one: string, other: string): string {
  return Math.abs(n) === 1 ? one : other;
}

export function parseSince(s: string): number {
  const m = /^(\d+)([dhwm])$/.exec(s.trim());
  if (!m)
    throw new ActualsError(
      `invalid period «${s}», expected like 90d / 12w / 6m / 48h`,
    );
  const secs: Record<string, number> = {
    h: 3600,
    d: 86400,
    w: 7 * 86400,
    m: 30 * 86400,
  };
  return parseInt(m[1]!, 10) * secs[m[2]!]!;
}

/**
 * round(x, nd) as in Python: to the nearest, and an exact half (0.125 → 0.12) — to even.
 * This way the actuals match those the former Python script computed; toFixed alone rounds a half up.
 */
export function pyRound(x: number, nd: number): number {
  const long = x.toFixed(nd + 30); // exact decimal expansion of the binary value
  const dot = long.indexOf(".");
  const tail = long.slice(dot + 1 + nd);
  if (/^50*$/.test(tail)) {
    const kept = Number(long.slice(0, dot + 1 + nd));
    const lastDigit = Number(nd > 0 ? long[dot + nd] : long[dot - 1]);
    if (lastDigit % 2 === 0) return kept;
    return Number((kept + Math.sign(x) * 10 ** -nd).toFixed(nd));
  }
  return Number(x.toFixed(nd));
}
const round2 = (x: number) => pyRound(x, 2);
const round1 = (x: number) => pyRound(x, 1);

/** Like json.dumps(ensure_ascii=False): separators ", " and ": " — markers stay readable and compatible. */
export function pyDumps(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(pyDumps).join(", ") + "]";
  return (
    "{" +
    Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => JSON.stringify(k) + ": " + pyDumps(x))
      .join(", ") +
    "}"
  );
}

export function loadJson<T>(file: string, dflt: T): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return dflt;
  }
}

export function saveJson(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  // each write has its own temp file: concurrent actuals runs (parallel sessions, sweep) write one cache (#347)
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}

function mtimeOf(file: string): number {
  return statSync(file).mtimeMs / 1000;
}

const sameMtime = (a: unknown, b: number) =>
  typeof a === "number" && Math.abs(a - b) < 1e-3;

/** *.jsonl recursively (like glob **\/*.jsonl), sorted. */
function walkJsonl(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const fn of names.sort()) {
      const full = path.join(d, fn);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (fn.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

const uniqSortedNums = (xs: number[]) => [...new Set(xs)].sort((a, b) => a - b);
const uniqSortedStrs = (xs: string[]) => [...new Set(xs)].sort();
const pad = (s: string, n: number, right = false) =>
  right ? s.padStart(n) : s.padEnd(n);

// ----------------------------------------------------------------------------
// gh
// ----------------------------------------------------------------------------

/** The network didn't come back over all the retries of a gh call: no point going further down the list (#353). */
export class NetworkError extends ActualsError {}

/** A network or GitHub server failure (timeout, dropped connection, 5xx) — not a request error: a retry may succeed. */
const NETWORK_FAILURE =
  /dial tcp|i\/o timeout|timed out|TLS handshake|connection reset|connection refused|broken pipe|unexpected EOF|no such host|network is unreachable|stream error|Client\.Timeout|deadline exceeded|HTTP 5\d\d|status code: 5\d\d/i;
/** The request didn't reach GitHub: the connection wasn't established. */
const NOT_SENT = /dial tcp|TLS handshake|no such host|network is unreachable/i;

/** Pauses before gh call retries on a network failure, ms: `ELVES_GH_RETRY_MS`, comma-separated, else 2, 5, 15 s. */
function retryPauses(): number[] {
  const env = process.env.ELVES_GH_RETRY_MS;
  return env === undefined
    ? [2000, 5000, 15000]
    : env.split(",").filter(Boolean).map(Number);
}

/**
 * A command; gh is retried with pauses on a network failure (#353). `idempotent: false` (a new comment) — retry only if
 * the request wasn't sent: otherwise GitHub may have accepted it, and a retry would duplicate the comment.
 */
function run(cmd: string[], stdin?: string, idempotent = true): string {
  const pauses = cmd[0] === "gh" ? retryPauses() : [];
  const what = `command ${cmd.slice(0, 3).join(" ")}…`;
  for (let attempt = 0; ; attempt++) {
    const r = spawnSync(cmd[0]!, cmd.slice(1), {
      input: stdin,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });
    if (r.error) {
      if ((r.error as NodeJS.ErrnoException).code === "ENOENT")
        throw new ActualsError(
          `command '${cmd[0]}' not found; the gh CLI must be installed`,
        );
      throw new ActualsError(`${what}: ${r.error.message}`);
    }
    if (r.status === 0) return r.stdout;
    const err = (r.stderr || "").trim();
    // gh in the sandbox fails on TLS (#868): not a network failure — a retry fails the same, the entry prints the command
    const refusal = cmd[0] === "gh" ? sandboxRefusal(err) : null;
    if (refusal) throw refusal;
    const failed = `${what} exited with code ${r.status}: ${err.slice(0, 500)}`;
    if (!pauses.length || !NETWORK_FAILURE.test(err))
      throw new ActualsError(failed);
    if (!idempotent && !NOT_SENT.test(err))
      throw new ActualsError(
        `${failed} — network failure, but the request may have reached GitHub: no retry, so as not to post it twice; check and retry`,
      );
    if (attempt >= pauses.length)
      throw new NetworkError(
        `${failed} — network failure, retries: ${pauses.length}`,
      );
    console.error(
      `network failure, retry in ${pauses[attempt]! / 1000} s: ${what}`,
    );
    Bun.sleepSync(pauses[attempt]!);
  }
}

function ghGraphql(query: string, variables: Record<string, unknown>): Any {
  const out = run(
    ["gh", "api", "graphql", "--input", "-"],
    JSON.stringify({ query, variables }),
  );
  const data = JSON.parse(out);
  if (data.errors && data.errors.length) {
    const msgs = data.errors.map((e: Any) => e.message ?? "").join("; ");
    if (!data.data) throw new ActualsError(`GraphQL: ${msgs}`);
    console.error(`GraphQL warning: ${msgs}`);
  }
  return data.data;
}

function ghRest(p: string, method = "GET", body?: unknown): Any {
  const cmd = ["gh", "api", "-X", method, p];
  let stdin: string | undefined;
  if (body !== undefined) {
    cmd.push("--input", "-");
    stdin = JSON.stringify(body);
  }
  const out = run(cmd, stdin, method !== "POST");
  return out.trim() ? JSON.parse(out) : null;
}

// ----------------------------------------------------------------------------
// Repository registry and projects
// ----------------------------------------------------------------------------

function loadRegistry(): Registry {
  ensureConfigDir();
  if (!existsSync(REGISTRY_PATH)) {
    saveJson(REGISTRY_PATH, {});
    console.error(`created the registry ${REGISTRY_PATH}`);
  }
  const reg = loadJson<unknown>(REGISTRY_PATH, null);
  if (!reg || typeof reg !== "object" || Array.isArray(reg))
    throw new ActualsError(`the registry ${REGISTRY_PATH} is corrupted`);
  return reg as Registry;
}

// The checkout's GitHub repository by its origin — a copy of originRepo from skills/github/scripts/github.ts and skills/task-env/scripts/task-env.ts:
// no shared module: github and task-env import no other skill (tests/standards/scripts/skill-imports); the
// tests/standards/scripts/origin-repo standard keeps the parsing identical
const ORIGIN_RE =
  /^(?:[a-z][a-z\d+.-]*:\/\/(?:[^@/\s]+@)?(?:ssh\.)?github\.com(?::\d+)?\/|(?:[^@/\s:]+@)?(?:ssh\.)?github\.com:)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

/** `owner/repo` of a GitHub origin URL (host github.com or ssh.github.com, any case, with a port), otherwise null. */
export function originRepo(url: string): string | null {
  const m = ORIGIN_RE.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

function detectRepo(): string {
  const r = spawnSync("git", ["remote", "get-url", "origin"], {
    encoding: "utf8",
  });
  if (r.error) throw new ActualsError("git not found; pass --repo owner/repo");
  if (r.status !== 0)
    throw new ActualsError(
      "couldn't determine the repository from git remote origin; pass --repo owner/repo",
    );
  const url = r.stdout.trim();
  const repo = originRepo(url);
  if (!repo)
    throw new ActualsError(
      `couldn't parse the remote «${url}»; pass --repo owner/repo`,
    );
  return repo;
}

function resolveRepo(arg?: string): string {
  const repo = arg || detectRepo();
  if (!/^[\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+$/u.test(repo))
    throw new ActualsError(
      `invalid --repo format «${repo}», expected owner/repo`,
    );
  return repo;
}

/** `repos/<owner>/<repo>` once per run, by any of its names: a GET by a renamed repository's former name follows the rename. */
const repoInfos = new Map<string, Any>();
function repoInfo(full: string): Any {
  const key = full.toLowerCase();
  if (!repoInfos.has(key)) {
    const info = ghRest(`repos/${full}`);
    repoInfos.set(key, info);
    if (typeof info?.full_name === "string")
      repoInfos.set(info.full_name.toLowerCase(), info);
  }
  return repoInfos.get(key);
}

/**
 * The repository's current name (#560): GitHub answers a renamed repository's former name with it. Reads by the former
 * name work, but a write (`gh api -X POST|PATCH`) gets HTTP 307, which gh doesn't repeat for a non-GET, and the registry
 * knows the repository by its current name. No such repository or no access — the name as given: the reads after it say
 * so; the network — an error, as for any other call.
 */
function canonicalRepo(full: string): string {
  try {
    const name = repoInfo(full)?.full_name;
    return typeof name === "string" && name ? name : full;
  } catch (e) {
    if (e instanceof NetworkError || !(e instanceof ActualsError)) throw e;
    return full;
  }
}

/** The repository of a command: `--repo` or the checkout's origin, under its current name. */
const repoOf = (arg?: string): string => canonicalRepo(resolveRepo(arg));

// ----------------------------------------------------------------------------
// Data types: PRs, task rows, sessions
// ----------------------------------------------------------------------------

export interface PR {
  number: number;
  title: string | null;
  state: string | null;
  headRefName: string;
  baseRefName: string;
  body: string;
  mergedAt: number | null;
  updatedAt: number | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  mergeCommit: string | null;
  closing: number[];
  commits: { oid: string; at: number | null }[];
  commits_total: number;
  files: { path: string; a: number; d: number }[];
  why?: string;
}

/** A task row: with a board — its item, without one — the repository's issue (Repo.taskRows, #847). */
export interface Row {
  /** The board item; no board — null. */
  item_id: string | null;
  issue_id: string;
  number: number;
  title: string;
  state: string;
  stateReason: string | null;
  closedAt: number | null;
  createdAt: number | null;
  labels: string[];
  /** The organization's issue type ("Epic"); a personal account has no types — an epic has the `epic` label. */
  issueType?: string | null;
  /** Number of the task's epic (the sub-issue parent). */
  parent?: number | null;
  /** The recorded actual, h: the board's «Actual, h» field; no board — `h` of the «Actual» marker. */
  fact: number | null;
  /** The board's Status; no board — null. */
  status: string | null;
  fact_marker: Any | null;
}

/** The issue fields of a task row — in the board's items and in the repository's issues alike. */
const ROW_ISSUE_FIELDS = `id number title state stateReason closedAt createdAt issueType{name} parent{number}
              labels(first:15){nodes{name}} comments(last:25){nodes{databaseId body}}`;

/** A task row from an issue node (ROW_ISSUE_FIELDS); the actual and Status — the caller's: the board's fields or the marker. */
function issueRow(c: Any, itemId: string | null): Row {
  const row: Row = {
    item_id: itemId,
    issue_id: c.id,
    number: c.number,
    title: c.title,
    state: c.state,
    stateReason: c.stateReason ?? null,
    closedAt: parseTs(c.closedAt),
    createdAt: parseTs(c.createdAt),
    labels: c.labels.nodes.map((l: Any) => l.name),
    issueType: c.issueType?.name ?? null,
    parent: c.parent?.number ?? null,
    fact: null,
    status: null,
    fact_marker: null,
  };
  for (const cm of c.comments.nodes) {
    const fm = parseMarker(cm.body, "fact");
    if (fm) row.fact_marker = fm;
  }
  return row;
}

interface Meta {
  id: string;
  number: number;
  title: string;
  /** Fields by key (FIELD_*): id, name in the project, options. */
  fields: Record<
    string,
    { id: string; name: string; options: Record<string, string> }
  >;
  fetched_at: number;
}

/** A record of a session: [ts, input, uidx, agent]. */
export type Rec = [
  ts: number,
  /** The record ends a wait for input: INPUT_HUMAN — a human prompt, INPUT_OTHER — other input: a command, a
   * coordinator's message to a subagent, a permission approved by the user; 0 — it doesn't. */
  input: number,
  /** The row of Session.usage the record is the first of; -1 — none. */
  uidx: number,
  /** 0 — the session itself, k — its k-th subagent. */
  agent: number,
];

/** Summary of a Claude Code session, as in the sessions.json cache. */
export interface Session {
  sid: string;
  cwds: string[]; // all record directories in order of appearance: a session may move to another repository mid-work
  ev: Rec[];
  tasks: string[]; // the tasks the subagents' assignments name (taskHintIn), by number: agent k — tasks[k - 1], "" — none
  calls?: Call[]; // wait calls (CI, after the merge, local checks) — the actual's split of waits
  perm?: boolean; // whether tool results carry the permission decision — a wait for the user's approval is told apart;
  // absent — no tool results
  usage: Any[][]; // [mid, in, out, cw5, cw1, cr]
  call_kinds?: number[]; // the kinds of each response's tool calls, by usage row: a mask over CALL_KINDS (kindBit), 0 —
  // no calls; absent — no response with calls
  mtime?: number;
  v?: number;
}

/** Turn context from which a turn is "tail": turns with such context were 20 % of turns and 45 % of tokens. */
export const TAIL_CTX = 400_000;

/** The subset of Repo the actual computation needs (in tests — a stub without GitHub). */
export interface FactRepo {
  full: string;
  sessions(): Session[];
  commitDiff(oid: string): number | null;
  /** Session pinning to tasks: session id → `owner/repo#N` (loadPins). */
  pins(): Map<string, string>;
}

const PR_FIELDS = `number title state headRefName baseRefName body mergedAt updatedAt additions deletions changedFiles
        mergeCommit{oid} closingIssuesReferences(first:20){nodes{number}}
        commits(first:100){totalCount nodes{commit{oid authoredDate}}}
        files(first:100){nodes{path additions deletions}}`;

function packPr(p: Any): PR {
  return {
    number: p.number,
    title: p.title ?? null,
    state: p.state ?? null,
    headRefName: p.headRefName || "",
    baseRefName: p.baseRefName || "",
    body: p.body || "",
    mergedAt: parseTs(p.mergedAt),
    updatedAt: parseTs(p.updatedAt),
    additions: p.additions || 0,
    deletions: p.deletions || 0,
    changedFiles: p.changedFiles || 0,
    mergeCommit: p.mergeCommit?.oid ?? null,
    closing: (p.closingIssuesReferences?.nodes ?? []).map((n: Any) => n.number),
    commits: (p.commits?.nodes ?? []).map((c: Any) => ({
      oid: c.commit.oid,
      at: parseTs(c.commit.authoredDate),
    })),
    commits_total: p.commits?.totalCount ?? 0,
    files: (p.files?.nodes ?? []).map((f: Any) => ({
      path: f.path,
      a: f.additions,
      d: f.deletions,
    })),
  };
}

const nowTs = () => Date.now() / 1000;

/** A repository + its GitHub project + caches. */
class Repo implements FactRepo {
  full: string;
  owner: string;
  name: string;
  paths: string[];
  cacheDir: string;
  optRefreshed = false;
  private meta_: Meta | null | undefined = undefined; // null — no board
  private prs_: Map<number, PR> | null = null;
  private parsed_: Parsed | null = null;
  private rows_: Row[] | null = null;
  private pins_: Map<string, string> | null = null;

  constructor(full: string, registry: Registry) {
    this.full = full;
    const [owner, name] = full.split("/") as [string, string];
    this.owner = owner;
    this.name = name;
    this.paths = registry[full]?.paths ?? [];
    this.cacheDir = path.join(CACHE_DIR, full.replace("/", "__"));
  }

  // --- project ----------------------------------------------------------
  /**
   * The board (the repository's GitHub project) by the flow's one rule — `mainProject` of the github skill (#880): its
   * id, field ids and Status options. The choice is read every run — closing the project ends the board at once; the
   * fields are cached on disk for a day per project. No open linked project — no board, null: the actual is then the
   * comment alone (#847); a network or GraphQL error stays an error, not "no board".
   */
  board(force = false): Meta | null {
    if (this.meta_ !== undefined && !force) return this.meta_;
    const linked = `query($o:String!,$r:String!){ repository(owner:$o,name:$r){ ${LINKED_PROJECTS} } }`;
    const main = mainProject({
      name: this.name,
      linked: linkedProjects(
        ghGraphql(linked, { o: this.owner, r: this.name }).repository
          .projectsV2,
      ),
    });
    if (!main) {
      this.meta_ = null;
      return null;
    }
    const file = path.join(this.cacheDir, "project.json");
    const cached = force ? null : loadJson<Meta | null>(file, null);
    if (
      cached &&
      cached.id === main.id &&
      cached.fields?.[FIELD_FACT]?.name &&
      nowTs() - (cached.fetched_at || 0) < PROJECT_META_TTL
    ) {
      this.meta_ = cached;
      return cached;
    }
    const q = `query($id:ID!){ node(id:$id){ ... on ProjectV2{ id title number
          fields(first:50){ nodes{ __typename
            ... on ProjectV2Field{ id name dataType }
            ... on ProjectV2SingleSelectField{ id name dataType options{ id name } } } } } } }`;
    const pv: Any = ghGraphql(q, { id: main.id })?.node ?? null;
    if (!pv)
      throw new ActualsError(`project «${main.title}» (${main.url}) not found`);
    const fields: Meta["fields"] = {};
    for (const f of pv.fields.nodes) {
      const key = fieldKey(f.name);
      if (key) {
        const options: Record<string, string> = {};
        for (const o of f.options ?? []) options[o.name] = o.id;
        fields[key] = { id: f.id, name: f.name, options };
      }
    }
    const missing = [FIELD_FACT, FIELD_STATUS]
      .filter((k) => !fields[k])
      .map((k) => fieldShown({ fields } as Meta, k));
    if (missing.length)
      throw new ActualsError(
        `project «${main.title}» (${main.url}) has no fields: ${missing.join(", ")}`,
      );
    const meta: Meta = {
      id: pv.id,
      number: pv.number,
      title: pv.title,
      fields,
      fetched_at: nowTs(),
    };
    saveJson(file, meta);
    this.meta_ = meta;
    return meta;
  }

  /** The board, which must be there: the fields are written only where it is. */
  projectMeta(force = false): Meta {
    const meta = this.board(force);
    if (!meta)
      throw new ActualsError(
        `repository ${this.full} has no board: no open project linked to it`,
      );
    return meta;
  }

  /** Task rows, once per run: with a board — its items, without one — the repository's issues (#847). */
  taskRows(): Row[] {
    if (this.rows_ === null)
      this.rows_ = this.board() ? this.projectItems() : this.repoIssues();
    return this.rows_;
  }

  /** Session pinning to tasks, once per run. */
  pins(): Map<string, string> {
    if (this.pins_ === null) this.pins_ = loadPins();
    return this.pins_;
  }

  /** All board items with fields and the issue's latest comments. */
  private projectItems(): Row[] {
    const meta = this.projectMeta();
    const q = `
        query($id:ID!,$c:String){ node(id:$id){ ... on ProjectV2{
          items(first:100,after:$c){ pageInfo{hasNextPage endCursor} nodes{ id type
            content{ __typename ... on Issue{ ${ROW_ISSUE_FIELDS} } }
            fieldValues(first:20){ nodes{ __typename
              ... on ProjectV2ItemFieldNumberValue{ number field{ ... on ProjectV2Field{name} } }
              ... on ProjectV2ItemFieldSingleSelectValue{ name field{ ... on ProjectV2SingleSelectField{name} } } } } } } } } }
        `;
    const rows: Row[] = [];
    let cursor: string | null = null;
    for (;;) {
      const items: Any = ghGraphql(q, { id: meta.id, c: cursor }).node.items;
      for (const it of items.nodes) {
        const c = it.content ?? {};
        if (c.__typename !== "Issue") continue;
        const row = issueRow(c, it.id);
        for (const fv of it.fieldValues.nodes) {
          const key = fieldKey(fv.field?.name);
          if (key === FIELD_FACT) row.fact = fv.number ?? null;
          else if (key === FIELD_STATUS) row.status = fv.name ?? null;
        }
        rows.push(row);
      }
      if (!items.pageInfo.hasNextPage) break;
      cursor = items.pageInfo.endCursor;
    }
    return rows;
  }

  /** All of the repository's issues with their latest comments — without a board: the actual is `h` of the «Actual» marker, no Status. */
  private repoIssues(): Row[] {
    const q = `query($o:String!,$r:String!,$c:String){ repository(owner:$o,name:$r){
          issues(first:100,after:$c){ pageInfo{hasNextPage endCursor} nodes{ ${ROW_ISSUE_FIELDS} } } } }`;
    const rows: Row[] = [];
    let cursor: string | null = null;
    for (;;) {
      const conn: Any = ghGraphql(q, { o: this.owner, r: this.name, c: cursor })
        .repository.issues;
      for (const c of conn.nodes) {
        const row = issueRow(c, null);
        const h = row.fact_marker?.h;
        row.fact = typeof h === "number" ? h : null;
        rows.push(row);
      }
      if (!conn.pageInfo.hasNextPage) break;
      cursor = conn.pageInfo.endCursor;
    }
    return rows;
  }

  // --- PR ---------------------------------------------------------------
  /** Cache of merged PRs (incrementally by updatedAt). */
  prs(): Map<number, PR> {
    if (this.prs_ !== null) return this.prs_;
    const file = path.join(this.cacheDir, "prs.json");
    const cache = loadJson<Any>(file, { prs: {} });
    let prs = new Map<number, PR>();
    for (const [k, v] of Object.entries(cache.prs ?? {}))
      prs.set(Number(k), v as PR);
    if ([...prs.values()].some((v) => !("baseRefName" in v))) prs = new Map(); // old cache format — reread
    const knownMax = prs.size
      ? Math.max(...[...prs.values()].map((v) => v.updatedAt || 0))
      : 0;
    const q = `query($o:String!,$r:String!,$c:String){ repository(owner:$o,name:$r){ pullRequests(first:${PR_PAGE},after:$c,states:[MERGED],orderBy:{field:UPDATED_AT,direction:DESC}){ pageInfo{hasNextPage endCursor} nodes{ ${PR_FIELDS} } } } }`;
    let cursor: string | null = null;
    let fetched = 0;
    let stop = false;
    while (!stop && fetched < PR_MAX) {
      const data = ghGraphql(q, { o: this.owner, r: this.name, c: cursor });
      const conn = data.repository.pullRequests;
      for (const p of conn.nodes) {
        const packed = packPr(p);
        fetched++;
        if (
          prs.size &&
          (packed.updatedAt || 0) <= knownMax &&
          prs.has(packed.number)
        ) {
          stop = true;
          break;
        }
        prs.set(packed.number, packed);
      }
      if (!conn.pageInfo.hasNextPage) break;
      cursor = conn.pageInfo.endCursor;
    }
    this.prs_ = prs;
    this.savePrs();
    return prs;
  }

  private savePrs(): void {
    saveJson(path.join(this.cacheDir, "prs.json"), {
      prs: Object.fromEntries(this.prs_!),
    });
  }

  /** One PR (including unmerged ones) — from the cache or by a request. null — only if there's no such PR. */
  pr(number: number): PR | null {
    const prs = this.prs();
    const cached = prs.get(number);
    if (cached) return cached;
    const q = `query($o:String!,$r:String!,$n:Int!){ repository(owner:$o,name:$r){ pullRequest(number:$n){ ${PR_FIELDS} } } }`;
    let data: Any;
    try {
      data = ghGraphql(q, { o: this.owner, r: this.name, n: number });
    } catch (e) {
      if (
        e instanceof ActualsError &&
        errIs(e, "Could not resolve to a PullRequest")
      )
        return null;
      throw e;
    }
    const p = data.repository.pullRequest;
    if (!p) return null;
    const packed = packPr(p);
    if (packed.state === "MERGED") {
      prs.set(number, packed);
      this.savePrs();
    }
    return packed;
  }

  /** Diff of a single commit (for an issue without a PR): lines without lock files/snapshots/minified code. Cached. */
  commitDiff(oid: string): number | null {
    const file = path.join(this.cacheDir, "commits.json");
    const cache = loadJson<Record<string, number>>(file, {});
    if (oid in cache) return cache[oid]!;
    let data: Any;
    try {
      data = ghRest(`repos/${this.full}/commits/${oid}`);
    } catch (e) {
      if (!(e instanceof ActualsError)) throw e;
      console.error(
        `warning: diff of commit ${oid.slice(0, 7)} not fetched: ${e.message}`,
      );
      return null;
    }
    let n = 0;
    for (const f of data.files ?? [])
      if (!DIFF_EXCLUDE.test(f.filename || ""))
        n += (f.additions || 0) + (f.deletions || 0);
    cache[oid] = n;
    saveJson(file, cache);
    return n;
  }

  // --- transcripts -------------------------------------------------------
  private parsed(): Parsed {
    if (this.parsed_ === null) this.parsed_ = loadSessions(this);
    return this.parsed_;
  }

  /** Sessions for the actual: the repository's own and other repositories' that handed its tasks out (loadSessions). */
  sessions(): Session[] {
    const { own, handed } = this.parsed();
    return [...own, ...handed];
  }

  /** Sessions for a period summary: the repository's own — a dispatcher elsewhere is another repository's work. */
  ownSessions(): Session[] {
    return this.parsed().own;
  }
}

// ----------------------------------------------------------------------------
// Markers in comments
// ----------------------------------------------------------------------------

export function parseMarker(
  body: string | null | undefined,
  kind: string,
): Any | null {
  if (!body) return null;
  const m = new RegExp(
    "<!--\\s*" + kind + "\\s+(\\{[\\s\\S]*?\\})\\s*-->",
  ).exec(body);
  if (!m) return null;
  try {
    return JSON.parse(m[1]!);
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------------------
// Claude Code transcripts
// ----------------------------------------------------------------------------

const encodePath = (p: string) => p.replace(/[^A-Za-z0-9]/g, "-");

// "#N" — boundaries like \w in Python (letters and digits of any alphabet)
const ISSUE_REF_RE = /(?<![\p{L}\p{N}_/])#(\d{1,6})(?![\p{L}\p{N}_])/gu;
const ISSUE_URL_RE =
  /github\.com\/([\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+)\/issues\/(\d{1,6})(?!\d)/gu; // issue URL with the repo
// Not human prompts: notifications, service insertions, automatic routines (scheduled-task).
const SKIP_PROMPT_PREFIXES = [
  "<task-notification",
  "<\\task-notification",
  "<local-command",
  "<command-",
  "<system-reminder",
  "<\\system-reminder",
  "<bash-",
  "<scheduled-task",
  "<\\scheduled-task",
];

const refsIn = (txt: string) =>
  uniqSortedNums(
    [...txt.matchAll(ISSUE_REF_RE)].map((m) => parseInt(m[1]!, 10)),
  );
const urlsIn = (txt: string) =>
  uniqSortedStrs(
    [...txt.matchAll(ISSUE_URL_RE)].map(
      (m) => `${m[1]}#${parseInt(m[2]!, 10)}`,
    ),
  );

// Subagent assignment: a number or link right after the word "task" (`subagentPrompt.task` in any dictionary language:
// "Task #42") or at the very start is the task; after "epic" (`subagentPrompt.epic`, with any ending) and "PR" it isn't
const ISSUE_ALT = String.raw`#(\d{1,6})(?![\p{L}\p{N}_])|(?:https?:\/\/)?github\.com\/([\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+)\/issues\/(\d{1,6})(?!\d)`;
const TASK_WORDS = locale
  .every((n) => n.subagentPrompt.task)
  .map(locale.escapeRe)
  .join("|");
const EPIC_WORDS = locale
  .every((n) => n.subagentPrompt.epic)
  .map((w) => `${locale.escapeRe(w)}\\p{L}*`)
  .join("|");
const TASK_WORD_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:${TASK_WORDS})\s+(?:${ISSUE_ALT})`,
  "iu",
);
const TASK_LEAD_RE = new RegExp(String.raw`^\s*(?:${ISSUE_ALT})`, "u");
const NOT_TASK_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}_])(?:${EPIC_WORDS}|PR)\s*[:—-]?\s*(?:${ISSUE_ALT})`,
  "giu",
);
// The repository after the task in a dispatcher executor's assignment — "Task #42 in o/r: …", "Task #42 «title» in o/r
// (epic #40): …" (`queue` of the github skill): the word before it is the one `queue.prompt` has in every dictionary
// language; the repository is followed by the epic or the colon. Each repository has its own numbers (#824).
const REPO_WORDS = locale
  .every(
    (n) => /#\{number\}\s+(\p{L}+)\s+\{repo\}/u.exec(n.queue.prompt)?.[1] ?? "",
  )
  .filter(Boolean)
  .map(locale.escapeRe)
  .join("|");
const TASK_REPO_RE = REPO_WORDS
  ? new RegExp(
      String.raw`^(?:\s+«[^\n]*?»)?\s+(?:${REPO_WORDS})\s+([\p{L}\p{N}_.-]+\/[\p{L}\p{N}_.-]+)(?=\s*[(:])`,
      "iu",
    )
  : null;

/**
 * The task from a subagent assignment: "Task #42 (epic #40). …" — 42, "#42 (epic #40): …" — 42, an issue link or the
 * repository after the number ("Task #42 in o/r: …" — a dispatcher's executor) — with the repository (`o/r#42`).
 * Without these signs — as before: exactly one number without links or exactly one link (and the number matching it),
 * not counting numbers after "epic" and "PR". The hint takes all of the subagent's records from the session's task
 * (taskOf), so when unclear there is none: "look at #42 and #39" — empty.
 */
function taskHintIn(txt: string): string {
  const key = (m: RegExpExecArray) => {
    if (!m[1]) return `${m[2]}#${parseInt(m[3]!, 10)}`;
    const repo = TASK_REPO_RE?.exec(txt.slice(m.index + m[0].length))?.[1];
    return repo ? `${repo}#${parseInt(m[1], 10)}` : String(parseInt(m[1], 10));
  };
  const m = TASK_WORD_RE.exec(txt) ?? TASK_LEAD_RE.exec(txt);
  if (m) return key(m);
  const rest = txt.replace(NOT_TASK_RE, " ");
  const nums = refsIn(rest);
  const urls = urlsIn(rest);
  if (
    urls.length === 1 &&
    (!nums.length ||
      (nums.length === 1 && nums[0] === parseInt(urls[0]!.split("#")[1]!, 10)))
  )
    return urls[0]!;
  if (nums.length === 1 && !urls.length) return String(nums[0]);
  return "";
}

function textOfContent(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    const parts: string[] = [];
    for (const b of c) {
      if (b && typeof b === "object") {
        const o = b as Any;
        if (o.type === "text") parts.push(o.text || "");
        else if (typeof o.content === "string" || Array.isArray(o.content))
          parts.push(textOfContent(o.content));
      } else if (typeof b === "string") parts.push(b);
    }
    return parts.join("\n");
  }
  return "";
}

// The app's insertion into the prompt text: Claude Code desktop (Code tab) puts it before the
// human's text. An unclosed one runs to the end of the text.
const REMINDER_RE = /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g;

/** Prompt text without <system-reminder> insertions: by it we decide if it's a human and look up the task number. */
function promptText(c: unknown): string {
  return textOfContent(c).replace(REMINDER_RE, "");
}

function isHumanPrompt(r: Any): boolean {
  if (r.type !== "user" || r.isSidechain || r.isMeta) return false;
  const origin = r.origin;
  if (
    origin &&
    typeof origin === "object" &&
    origin.kind &&
    origin.kind !== "human"
  )
    return false;
  const c = r.message?.content;
  if (
    Array.isArray(c) &&
    c.some((b: Any) => b && typeof b === "object" && b.type === "tool_result")
  )
    return false;
  const txt = promptText(c).replace(/^\s+/, "");
  if (!txt) return false;
  return !SKIP_PROMPT_PREFIXES.some((p) => txt.startsWith(p));
}

/** A session being read: its own transcript and its subagents' go into one accumulator. */
interface Acc {
  cwds: string[];
  ev: Rec[];
  tasks: string[]; // Session.tasks
  usage: Any[][];
  kinds: number[]; // the kinds of each response's tool calls (Session.call_kinds), by usage row
  mids: Map<string, number>; // a response's id → its row in usage
  calls: Call[]; // wait calls (Session.calls)
  perm: boolean | null; // whether tool results carry the permission decision (Session.perm); null — no tool results
}

const newAcc = (): Acc => ({
  cwds: [],
  ev: [],
  tasks: [],
  usage: [],
  kinds: [],
  mids: new Map(),
  calls: [],
  perm: null,
});

/** How much of a transcript is read at once. */
const CHUNK = 1 << 20;

/**
 * A transcript's lines, read chunk by chunk: a session's file grows to gigabytes — more than a string holds, — so
 * neither the file nor its text is ever whole in memory, only the current line.
 */
function* linesOf(file: string): Generator<string> {
  const fd = openSync(file, "r");
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    let head: Buffer[] = []; // the pieces of a line that began in the previous chunks
    for (let n; (n = readSync(fd, chunk, 0, CHUNK, null)) > 0;) {
      const read = chunk.subarray(0, n);
      let from = 0;
      for (let at; (at = read.indexOf(10, from)) >= 0; from = at + 1) {
        const tail = read.subarray(from, at);
        yield (head.length ? Buffer.concat([...head, tail]) : tail).toString();
        head = [];
      }
      if (from < n) head.push(Buffer.from(read.subarray(from))); // a copy: the chunk is read into again
    }
    if (head.length) yield Buffer.concat(head).toString();
  } finally {
    closeSync(fd);
  }
}

function* jsonlRecords(file: string): Generator<Any> {
  for (const raw of linesOf(file)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      yield JSON.parse(line);
    } catch {
      continue;
    }
  }
}

// ----------------------------------------------------------------------------
// Waits: for input (not the task's time) and of calls (the actual's split, #518)
// ----------------------------------------------------------------------------

/** A record's input mark (Rec): a human prompt; other input — a command, a coordinator's message, an approval. */
export const INPUT_HUMAN = 1;
export const INPUT_OTHER = 2;

/**
 * A wait call: [start, end, kind, agent, slot queue s] — from the tool call to its result, a background command — to the
 * session's notification; kind — WAIT_KINDS[kind - 1]; agent — as on a record (Rec).
 */
export type Call = [number, number, number, number, number];

/** Kinds of waits in the actual's split, in priority order: a moment inside two calls at once goes to the first one. */
export const WAIT_KINDS = ["ci", "merged", "checks"] as const;

// the ci-wait skill's command: `pr`, `status`, `run` — CI before the merge, `merged`, `issue` — after the merge and the
// deploy (and a red main's bug); `gh pr checks --watch` — the same CI wait by hand
const CI_WAIT_RE =
  /(?:ci-wait|wait-ci)(?:\.sh)?['"]?\s+(pr|status|merged|run|issue)\b/; // wait-ci — before #1018, see FORMER
const GH_WATCH_RE = /\bgh\s+pr\s+checks\b[^;&|\n]*--watch\b/;
// local checks: typecheck, lint, test* and e2e as package scripts (options of bun before the name —
// `bun --filter web test`; no npm, pnpm or Yarn, epic #906), the tools themselves (`bun test` — the package script
// form above; no Vitest or Jest), a command under slot (its script with a quoted command, slot.sh sourced) — reading
// slot's files isn't a check
const CHECKS_RE =
  /(?:^|[\s;&|(])(?:bun(?:\s+--?[\w-]+(?:[= ][^\s;&|-][^\s;&|]*)?){0,3}\s+(?:run\s+)?(?:typecheck|lint|test(?::[\w.-]+)?|e2e(?::[\w.-]+)?)(?![\w:-])|(?:bunx\s+)?(?:tsc|eslint)(?![\w.-])|playwright\s+test\b|(?:\.|source)\s+\S*\/slot\.sh\b|slot\s+['"])|\/slot\.ts['"]?\s+['"]/;

/** The command without heredoc bodies: a file written by `cat <<EOF` or a `python3 - <<EOF` script isn't run by the shell. */
function withoutHeredocs(cmd: string): string {
  const out: string[] = [];
  let end: string | null = null;
  for (const line of cmd.split("\n")) {
    if (end !== null) {
      if (line.trim() === end) end = null;
      continue;
    }
    out.push(line);
    end = /<<-?\s*['"]?([\w-]+)['"]?/.exec(line)?.[1] ?? null;
  }
  return out.join("\n");
}

/** The kind of a wait call by its command (WAIT_KINDS index + 1); 0 — not a wait. */
export function waitKind(command: string): number {
  const cmd = withoutHeredocs(command);
  const ci = CI_WAIT_RE.exec(cmd);
  if (ci) return ci[1] === "merged" || ci[1] === "issue" ? 2 : 1;
  if (GH_WATCH_RE.test(cmd)) return 1;
  return CHECKS_RE.test(cmd) ? 3 : 0;
}

// ----------------------------------------------------------------------------
// Turn kinds: the agent's work and the overhead around it (#664)
// ----------------------------------------------------------------------------

/**
 * Kinds of a turn by its tool calls: flow — the flow's overhead (its scripts, gh, git mechanics, CI waits); harness —
 * the agent app's own tools (the session, the plan, background tasks, subagents, ToolSearch); checks — lint,
 * typecheck, tests; work — the rest: reading, editing, search, other commands, a turn without calls.
 */
export const CALL_KINDS = ["work", "flow", "harness", "checks"] as const;
export type CallKind = (typeof CALL_KINDS)[number];

// the flow's skills whose scripts are its mechanics — run by their path: the machine's copy, a clone, a project's package
const FLOW_SKILLS = [
  "github",
  "actuals",
  "ci-wait",
  "slot",
  "task-env",
  "spec",
];
/**
 * What transcripts from before #1017 and #1018 call by a former name, and its name now: a skill and its script, a
 * script's command. The machine keeps a year of transcripts, and `fact --recompute`, `period` and `usage` read the old
 * with the new — longer than the transition of old-names.ts lives, so the table is its own.
 */
const FORMER: Record<string, string> = {
  est: "actuals",
  "wait-ci": "ci-wait",
  "task actualize": "epic refresh",
  "spec-red": "test-red",
  "spec-break": "test-break",
  "spec-shard": "test-shard",
  "spec-claims": "test-entry-points",
  "spec-run": "ci-last-green",
  "spec-lint": "lint-rules",
};
const nameNow = (name: string) => FORMER[name] ?? name;
/** A flow skill's directory in a path, under its former name too — a part of a regular expression. */
const SKILL_DIR = [...FLOW_SKILLS, "est"].join("|");
const RUNNER = String.raw`(?:(?:bun|bunx|node|tsx|bash|sh|zsh)(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+)?['"]?(?:[^\s'"]*\/)?`;

/**
 * What a tool call is: the first row that matches wins, none — work. A row matches by the tool's name (`tool`) or by
 * one of the simple commands of the call's shell command (`cmd`, commandSegments). A new flow command — a row here.
 */
const CALL_RULES: (
  { tool: RegExp; kind: CallKind } | { cmd: RegExp; kind: CallKind }
)[] = [
  {
    tool: /^(?:ToolSearch|TodoWrite|Task\w*|Agent|Skill|SendMessage|SubagentHandback|Monitor|ScheduleWakeup|BashOutput|KillShell|AskUserQuestion|EnterPlanMode|ExitPlanMode|EnterWorktree|ExitWorktree|ListSkills|SearchSkills|ListPlugins|SearchPlugins|update_plan)$/,
    kind: "harness",
  },
  { tool: /^mcp__ccd_/, kind: "harness" }, // the desktop app: the session's name and archive, the plan, the PR monitor
  { cmd: CHECKS_RE, kind: "checks" }, // before the flow's scripts: a check under slot is a check
  {
    cmd: new RegExp(String.raw`^${RUNNER}skills\/(?:${SKILL_DIR})\/scripts\/`),
    kind: "flow",
  },
  { cmd: new RegExp(String.raw`^${RUNNER}bin\/elves\.ts\b`), kind: "flow" }, // the installer from a clone
  {
    cmd: /^(?:bunx\s+(?:-\S+\s+)*@miroshnik\/elves|elves)(?:@\S*)?(?:\s|$)/,
    kind: "flow",
  }, // check, update
  { cmd: /^gh(?:\s|$)/, kind: "flow" },
  {
    cmd: /^git(?:\s+-[Cc]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(?:grep|blame)\b/,
    kind: "work",
  }, // searching the code
  { cmd: /^git(?:\s|$)/, kind: "flow" },
];

// words before a command that don't change what it runs: `VAR=…`, shell keywords, `time`, `timeout 60`, `env`, `nohup`
const LEAD_RE =
  /^(?:[A-Za-z_]\w*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|\S*)|(?:if|then|else|elif|do|while|until|!|\{|time|env|command|exec|nohup)(?=\s|$)|timeout\s+(?:-\S+\s+)*\S+)\s*/;

/**
 * A shell command's simple commands: split by `&&`, `||`, `;`, `|`, `&`, a newline, a parenthesis, `$(` and a backtick
 * outside quotes, without heredoc bodies and the leading words of LEAD_RE.
 */
export function commandSegments(command: string): string[] {
  const src = withoutHeredocs(command);
  const segs: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === "\\" && quote === '"') cur += c + (src[++i] ?? "");
      else {
        cur += c;
        if (c === quote) quote = "";
      }
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === "\\") cur += c + (src[++i] ?? "");
    else if (";&|\n()`".includes(c) || (c === "$" && src[i + 1] === "(")) {
      segs.push(cur);
      cur = "";
    } else cur += c;
  }
  segs.push(cur);
  return segs
    .map((s) => {
      let x = s.trim();
      for (let m = LEAD_RE.exec(x); m?.[0]; m = LEAD_RE.exec(x))
        x = x.slice(m[0].length);
      return x;
    })
    .filter(Boolean);
}

/** The kind of a tool call by its tool's name and its shell command, if it has one (CALL_RULES). */
export function callKind(tool: string, command?: unknown): CallKind {
  const segs =
    typeof command === "string" && command ? commandSegments(command) : [];
  for (const r of CALL_RULES)
    if ("tool" in r ? r.tool.test(tool) : segs.some((s) => r.cmd.test(s)))
      return r.kind;
  return "work";
}

/** The bit of a call's kind in a turn's mask (Session.call_kinds). */
const kindBit = (k: CallKind) => 1 << CALL_KINDS.indexOf(k);

/**
 * The kinds of a turn by the mask of its calls' kinds: the turn is split between them equally — a share of 1/n to each;
 * no calls — work.
 */
export function turnKinds(mask: number | undefined): CallKind[] {
  const ks = CALL_KINDS.filter((k) => (mask ?? 0) & kindBit(k));
  return ks.length ? ks : ["work"];
}

/** Turns by kind, zero. */
const noKinds = (): Record<CallKind, number> => ({
  work: 0,
  flow: 0,
  harness: 0,
  checks: 0,
});

/** Seconds a command waited in the machine queue: the `slot: waited 1 min 5 s` lines of its output, summed. */
export function slotWaitIn(txt: string): number {
  let s = 0;
  for (const m of txt.matchAll(/slot: waited (?:(\d+) min )?(\d+) s/g))
    s += Number(m[1] ?? 0) * 60 + Number(m[2]);
  return s;
}

/** The slot queue of a background command — from its output file while it exists (the notification has no output). */
function outputSlotWait(file: string | null): number {
  if (!file) return 0;
  try {
    return statSync(file).size < 5e6
      ? slotWaitIn(readFileSync(file, "utf8"))
      : 0;
  } catch {
    return 0;
  }
}

const tagIn = (txt: string, tag: string) =>
  new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(txt)?.[1]?.trim() || null;

/**
 * The user's own permission decision in the dialog (not by the settings' rules or the classifier): the call waited for
 * the user's approval — a wait for input. A rule the user saved earlier (`user_permanent`) doesn't ask.
 */
const askedUser = (r: Any) => {
  const s = r.permissionDecision?.source;
  return (
    typeof s === "string" && s.startsWith("user") && s !== "user_permanent"
  );
};

/** Tools whose call is a question to the user: the result is their answer. */
const ASK_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

/**
 * Whether a user record that isn't a tool result ends a wait for input. Not input: a background command's notification
 * and a background subagent's hand-back — the session waited for its own work; a subagent's assignment and the
 * harness's insertions into its stream; the user's interrupt of the agent's work.
 * Input: at the session's top level — everything else (a human prompt, a command, the app's event, another session's
 * message); in a subagent — the coordinator's message (SendMessage: a dispatcher's executor waited for the owner's
 * answer) and the text of a continuation.
 */
function isInput(r: Any, subagent: boolean, first: boolean): boolean {
  const kind =
    r.origin && typeof r.origin === "object" ? r.origin.kind : undefined;
  const txt = promptText(r.message?.content).trimStart();
  if (
    kind === "task-notification" ||
    txt.startsWith("<task-notification") ||
    txt.startsWith("<\\task-notification")
  )
    return false;
  if (kind === "peer" && r.origin.handback) return false;
  if (txt.startsWith("[Request interrupted by user")) return false;
  if (!subagent) return true;
  if (first) return false;
  return kind === "coordinator" || !r.isMeta;
}

/**
 * Parse one jsonl (a session or its subagent) into the shared accumulator acc.
 *
 * Subagents (<sid>/subagents/**\/*.jsonl — Agent/Workflow) are part of the same session: their records go into the
 * timeline, but the "human" prompts in them are assignments from the orchestrator, not from a human. A subagent's
 * assignment names its task ("Task #N (epic #M)", "#N" or an issue URL — taskHintIn): all of its records go to that task
 * (taskOf). agent — 0 for the session itself, k for the k-th subagent: the number goes into the record.
 */
function scanJsonl(file: string, acc: Acc, agent: number): void {
  const subagent = agent > 0;
  let assigned = !subagent; // the subagent's assignment is read
  // tool calls: id → start, the wait kind (waitKind), the tool, whether it went to the background; a background
  // command's task id → its call id (the notification may name only the task)
  const calls = new Map<
    string,
    { at: number; kind: number; name: string; bg: boolean }
  >();
  const bgTask = new Map<string, string>();
  let firstUser = true; // a subagent's first user record is the assignment
  /** A background command's notification ends its call: the wait call — from the launch to it. */
  const notified = (txt: string, at: number) => {
    for (const part of txt.split("<task-notification>").slice(1)) {
      const id =
        tagIn(part, "tool-use-id") ??
        bgTask.get(tagIn(part, "task-id") ?? "") ??
        null;
      const call = id ? calls.get(id) : undefined;
      if (!call) continue;
      calls.delete(id!);
      if (call.kind)
        acc.calls.push([
          call.at,
          at,
          call.kind,
          agent,
          outputSlotWait(tagIn(part, "output-file")),
        ]);
    }
  };
  for (const r of jsonlRecords(file)) {
    const t = r.type;
    const ts = r.timestamp ? parseTs(r.timestamp) : null;
    if (r.cwd && !acc.cwds.includes(r.cwd)) acc.cwds.push(r.cwd);
    // a background command's notification enters the session's queue when the command ends — the end of its call; the
    // session may take it later or absorb it mid-turn without a record of its own
    if (
      t === "queue-operation" &&
      r.operation === "enqueue" &&
      ts !== null &&
      typeof r.content === "string"
    )
      notified(r.content, ts);
    if (t !== "user" && t !== "assistant") continue;
    if (ts === null) continue;
    const human = !subagent && isHumanPrompt(r);
    const msg = r.message ?? {};
    const content = msg.content;
    // A wait for input ends with this record (#518): a human prompt; a user record that isn't a tool result and isn't a
    // notification of the session's own work (isInput); a tool result the user approved in the permission dialog or
    // answered (AskUserQuestion)
    let input = human ? INPUT_HUMAN : 0;
    if (t === "user") {
      const results = Array.isArray(content)
        ? content.filter(
            (b: Any) => b && typeof b === "object" && b.type === "tool_result",
          )
        : [];
      if (results.length) {
        acc.perm = !!acc.perm || !!r.permissionDecision;
        if (
          askedUser(r) ||
          results.some((b: Any) =>
            ASK_TOOLS.has(calls.get(b.tool_use_id)?.name ?? ""),
          )
        )
          input = INPUT_OTHER;
      } else {
        if (!human && isInput(r, subagent, firstUser)) input = INPUT_OTHER;
        notified(textOfContent(content), ts);
      }
      firstUser = false;
    }
    if (!assigned && t === "user") {
      // a subagent's first prompt is the assignment from the orchestrator
      const txt = textOfContent(content);
      if (txt.trim()) {
        assigned = true;
        acc.tasks[agent - 1] = taskHintIn(txt);
      }
    }
    // Tokens: usage is duplicated on every record of one response (per content block) —
    // count it once per message.id. Input and cache are the same on every record, output_tokens is not: a subagent's
    // response is written while it streams, the first record has a partial count, the final one is the largest (#660).
    let uidx = -1;
    if (t === "assistant") {
      const u = msg.usage;
      const mid = msg.id;
      const model = msg.model;
      const seen = mid ? acc.mids.get(mid) : undefined;
      if (seen !== undefined && u && typeof u === "object") {
        const row = acc.usage[seen]!;
        row[2] = Math.max(row[2], Math.trunc(u.output_tokens || 0));
      } else if (
        u &&
        typeof u === "object" &&
        mid &&
        model &&
        model !== "<synthetic>"
      ) {
        acc.mids.set(mid, acc.usage.length);
        const cc = u.cache_creation ?? {};
        const cw = Math.trunc(u.cache_creation_input_tokens || 0);
        const cw1 = Math.trunc(cc.ephemeral_1h_input_tokens || 0);
        let cw5 = Math.trunc(cc.ephemeral_5m_input_tokens || 0);
        if (cw1 + cw5 === 0) cw5 = cw;
        uidx = acc.usage.length;
        acc.usage.push([
          mid.slice(-12),
          Math.trunc(u.input_tokens || 0),
          Math.trunc(u.output_tokens || 0),
          cw5,
          cw1,
          Math.trunc(u.cache_read_input_tokens || 0),
        ]);
        acc.kinds.push(0);
      }
    }
    const kindRow =
      t === "assistant" && msg.id ? acc.mids.get(msg.id) : undefined; // the response's usage row: its calls' kinds
    acc.ev.push([ts, input, uidx, agent]);
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (t === "assistant" && b.type === "tool_use") {
        const cmd =
          b.input && typeof b.input === "object" ? b.input.command : null;
        if (b.id)
          calls.set(b.id, {
            at: ts,
            kind: typeof cmd === "string" ? waitKind(cmd) : 0,
            name: String(b.name ?? ""),
            bg: !!(
              b.input &&
              typeof b.input === "object" &&
              b.input.run_in_background
            ),
          });
        if (kindRow !== undefined)
          acc.kinds[kindRow]! |= kindBit(callKind(String(b.name ?? ""), cmd));
      } else if (t === "user" && b.type === "tool_result") {
        const tur = r.toolUseResult;
        // a wait call ends with its result; a command that went to the background — with its notification (notified)
        const call = calls.get(b.tool_use_id);
        const bgId =
          tur && typeof tur === "object" && tur.backgroundTaskId
            ? String(tur.backgroundTaskId)
            : null;
        if (call && (call.bg || bgId)) {
          if (bgId) bgTask.set(bgId, b.tool_use_id);
        } else if (call) {
          calls.delete(b.tool_use_id);
          if (!call.kind) continue;
          let txt = textOfContent(b.content);
          if (tur && typeof tur === "object")
            txt += `\n${tur.stdout ?? ""}\n${tur.stderr ?? ""}`;
          acc.calls.push([call.at, ts, call.kind, agent, slotWaitIn(txt)]);
        }
      }
    }
  }
}

/** A session's subagent transcripts: <dir>/<sid>/subagents/**\/*.jsonl. */
function subagentFiles(file: string): string[] {
  const sdir = path.join(file.slice(0, -6), "subagents");
  let isDir: boolean;
  try {
    isDir = statSync(sdir).isDirectory();
  } catch {
    isDir = false;
  }
  return isDir ? walkJsonl(sdir) : [];
}

const byTs = (a: Any[], b: Any[]) => (a[0] as number) - (b[0] as number);

/** Compact summary of one session: the top-level jsonl + its subagents. */
export function parseSessionFile(file: string): Session {
  const acc = newAcc();
  scanJsonl(file, acc, 0);
  const subs = subagentFiles(file);
  for (const [k, sf] of subs.entries()) {
    acc.tasks.push("");
    try {
      scanJsonl(sf, acc, k + 1);
    } catch {
      continue;
    }
  }
  acc.ev.sort(byTs);
  return {
    sid: path.basename(file).slice(0, -6),
    cwds: acc.cwds,
    ev: acc.ev,
    tasks: acc.tasks,
    usage: acc.usage,
    ...kindsOf(acc),
    ...callsOf(acc),
  };
}

/** The kinds of the session's responses' calls (Session.call_kinds): absent — no response with calls. */
const kindsOf = (acc: Acc): Pick<Session, "call_kinds"> =>
  acc.kinds.some(Boolean) ? { call_kinds: acc.kinds } : {};

/** The session's wait calls (by start) and whether its tool results tell a wait for the user's approval apart. */
const callsOf = (acc: Acc): Pick<Session, "calls" | "perm"> => ({
  ...(acc.calls.length ? { calls: acc.calls.sort(byTs) } : {}),
  ...(acc.perm !== null ? { perm: acc.perm } : {}),
});

/** Session key in output — 8 chars of the id, the UUID start. */
const sidKey = (sid: string) => sid.slice(0, 8);

/**
 * A session belongs to the repository if at least one of its records was made in its directory (or a worktree
 * inside): sessions are also started outside the project and then moved into it.
 */
export function inRepo(s: Session, paths: string[]): boolean {
  return !s.cwds.length || s.cwds.some((c) => cwdMatches(c, paths)); // no directory in the records — don't discard
}

function cwdMatches(cwd: string, paths: string[]): boolean {
  return paths.some(
    (p) => cwd === p || cwd.startsWith(p.replace(/\/+$/, "") + "/"),
  );
}

/** Session mtime including subagents (their files are appended later than the top level). */
function sessionMtime(file: string): number {
  let m = mtimeOf(file);
  for (const sf of subagentFiles(file)) {
    try {
      m = Math.max(m, mtimeOf(sf));
    } catch {
      /* the file is gone — doesn't matter */
    }
  }
  return m;
}

/** Claude Code transcripts by work directory: ~/.claude/projects/<path-with-dashes>*\/*.jsonl. */
function transcriptFilesIn(
  paths: string[],
  projectsDir = PROJECTS_DIR,
): string[] {
  const encs = paths.map(encodePath);
  return transcriptFilesWhere(
    (d) => encs.some((e) => d.startsWith(e)),
    projectsDir,
  );
}

/** Claude Code transcripts in ~/.claude/projects directories whose name fits match. */
function transcriptFilesWhere(
  match: (dir: string) => boolean,
  projectsDir = PROJECTS_DIR,
): string[] {
  let dirs: string[];
  try {
    dirs = readdirSync(projectsDir).filter(match);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const d of dirs) {
    let names: string[];
    try {
      names = readdirSync(path.join(projectsDir, d));
    } catch {
      continue;
    }
    for (const fn of names)
      if (fn.endsWith(".jsonl")) files.push(path.join(projectsDir, d, fn));
  }
  return uniqSortedStrs(files);
}

/**
 * The session pin: `owner/repo#N` — the task, anything else — not a pin. github has the same parse: it imports no other
 * skill (tests/standards/scripts/skill-imports, tests/standards/scripts/session-pin).
 */
export function sessionPin(
  text: string,
): { slug: string; number: number } | null {
  const m = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text.trim());
  return m ? { slug: m[1]!, number: Number(m[2]) } : null;
}

/**
 * Session pinning to tasks: the file is the session id, the line in it is the task `owner/repo#N` (sessionPin); anything
 * else (`.gitignore`) is skipped.
 */
export function loadPins(dir = PINS_DIR): Map<string, string> {
  const out = new Map<string, string>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const sid of names) {
    if (sid.startsWith(".")) continue;
    let pin: ReturnType<typeof sessionPin>;
    try {
      pin = sessionPin(readFileSync(path.join(dir, sid), "utf8"));
    } catch {
      continue;
    }
    if (pin) out.set(sid, `${pin.slug}#${pin.number}`);
  }
  return out;
}

/** The tasks dispatchers handed out to their subagents: the session's id and `owner/repo#N`, a pair per line of HANDOUTS_DIR. */
function loadHandouts(dir = HANDOUTS_DIR): [string, string][] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith(".tasks"));
  } catch {
    return [];
  }
  return names.flatMap((f) =>
    readFileSync(path.join(dir, f), "utf8")
      .split("\n")
      .flatMap((l): [string, string][] => {
        const task = sessionPin(l.trim().split(" ")[0]!);
        return task
          ? [[path.basename(f, ".tasks"), `${task.slug}#${task.number}`]]
          : [];
      }),
  );
}

/**
 * Transcripts of the sessions linked to the repository's tasks — by a pin (loadPins) or a hand-out (loadHandouts) — in
 * any ~/.claude/projects directory: both name the session by id, and the id is its transcript's file name. A session
 * started outside registry directories is found too.
 */
export function linkedTranscripts(
  slug: string,
  links: Iterable<[string, string]>,
  projectsDir = PROJECTS_DIR,
): string[] {
  const prefix = slug.toLowerCase() + "#";
  const sids = new Set(
    [...links]
      .filter(([, task]) => task.toLowerCase().startsWith(prefix))
      .map(([sid]) => sid),
  );
  return sids.size
    ? transcriptFilesWhere(() => true, projectsDir).filter((f) =>
        sids.has(path.basename(f, ".jsonl")),
      )
    : [];
}

/**
 * The repository's sessions from parsed transcripts by file: from its directories and those pinned to its tasks
 * (`pinned` — their files).
 */
export function selectSessions(
  parsed: Record<string, Session>,
  paths: string[],
  pinned: Set<string>,
): Session[] {
  return Object.entries(parsed)
    .filter(([f, s]) => s.ev.length && (pinned.has(f) || inRepo(s, paths)))
    .map(([, s]) => s);
}

/** The parsed sessions: the repository's own (selectSessions) and other repositories' that handed its tasks out. */
interface Parsed {
  own: Session[];
  handed: Session[];
}

/** Transcript parsing with an mtime cache (incremental). */
function loadSessions(repo: Repo): Parsed {
  if (!repo.paths.length)
    throw new ActualsError(
      `no local paths for ${repo.full} in ${REGISTRY_PATH} — nowhere to look for transcripts`,
    );
  const file = path.join(repo.cacheDir, "sessions.json");
  const cache = loadJson<Record<string, Session>>(file, {});
  const out: Record<string, Session> = {};
  let changed = false;
  const pinned = new Set(linkedTranscripts(repo.full, repo.pins()));
  const dispatchers = linkedTranscripts(repo.full, loadHandouts());
  for (const f of uniqSortedStrs([
    ...transcriptFilesIn(repo.paths),
    ...pinned,
    ...dispatchers,
  ])) {
    let mtime: number;
    try {
      mtime = sessionMtime(f);
    } catch {
      continue;
    }
    const c = cache[f];
    if (c && sameMtime(c.mtime, mtime) && c.v === SESSION_CACHE_V) {
      out[f] = c;
      continue;
    }
    let s: Session;
    try {
      s = parseSessionFile(f);
    } catch (e) {
      console.error(`skipped ${f}: ${(e as Error).message}`);
      continue;
    }
    s.mtime = mtime;
    s.v = SESSION_CACHE_V;
    out[f] = s;
    changed = true;
  }
  const same =
    Object.keys(cache).length === Object.keys(out).length &&
    Object.keys(cache).every((k) => k in out);
  if (changed || !same) saveJson(file, out);
  const own = selectSessions(out, repo.paths, pinned);
  const handed = dispatchers
    .map((f) => out[f])
    .filter((s): s is Session => !!s && !own.includes(s))
    // another repository's session: a number without a repository in its assignment isn't our task (taskOf)
    .map((s) => ({
      ...s,
      tasks: s.tasks.map((t) => (t.includes("#") ? t : "")),
    }));
  return { own, handed };
}

// ----------------------------------------------------------------------------
// The task's PRs and closing commits — what it shipped, in the comment
// ----------------------------------------------------------------------------

/** Task branch by the canon — `[<area>/]<type>/<N>-<slug>`: type (lowercase) and number, otherwise null. */
export function taskBranch(
  branch: string | null | undefined,
): { type: string; issue: number } | null {
  const m = BRANCH_CONV_RE.exec(branch || "");
  return m ? { type: m[1]!.toLowerCase(), issue: parseInt(m[2]!, 10) } : null;
}

const branchTokens = (branch: string | null | undefined) =>
  (branch || "").split(/[/_\-.]+/).filter(Boolean);
const isDigits = (s: string) => /^\d+$/.test(s);

/**
 * A branch by the <type>/N-slug convention — task N and only it: a number in the slug (a response code, a version)
 * isn't the number. Otherwise — the number as a separate token (issue-N-…, /N-…, -N-…), neighboring tokens not purely
 * numeric (so that dates like 2026-09-16 aren't caught).
 */
export function branchHasIssue(
  branch: string | null | undefined,
  n: number,
): boolean {
  const conv = taskBranch(branch);
  if (conv) return conv.issue === n;
  const toks = branchTokens(branch);
  const sn = String(n);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]!;
    const prev = i > 0 ? toks[i - 1]! : "";
    const nxt = i + 1 < toks.length ? toks[i + 1]! : "";
    if ([`issue${sn}`, `issues${sn}`, `gh${sn}`].includes(t.toLowerCase()))
      return true;
    if (t === sn) {
      if (isDigits(prev) || isDigits(nxt)) continue;
      if (n < 10 && !["issue", "issues", "gh"].includes(prev.toLowerCase()))
        continue; // single-digit numbers — only with an explicit issue-N
      return true;
    }
  }
  return false;
}

/** Task type from a <type>/N-slug branch, if the branch follows the convention. */
export function branchType(branch: string | null | undefined): string | null {
  return taskBranch(branch)?.type ?? null;
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const words = (pick: (n: Names) => string) =>
  locale.every(pick).flatMap((s) => s.split(" "));
const CLOSING_WORDS = words((n) => n.actuals.closingWords)
  .map(locale.escapeRe)
  .join("|");

function closingRe(repo: Pick<Repo, "owner" | "name">, n: number): RegExp {
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])(?:${CLOSING_WORDS})` +
      `[\\s:]*(?:#|https://github\\.com/${reEscape(repo.owner)}/${reEscape(repo.name)}/issues/)${n}(?!\\d)`,
    "iu",
  );
}

function fetchIssue(repo: Repo, number: number): Any {
  const q = `
    query($o:String!,$r:String!,$n:Int!){ repository(owner:$o,name:$r){ issue(number:$n){
      id number title body state stateReason closedAt createdAt url
      issueType{name}
      labels(first:20){nodes{name}}
      closedByPullRequestsReferences(first:20){nodes{number repository{nameWithOwner}}}
      timelineItems(first:100,itemTypes:[CROSS_REFERENCED_EVENT,CONNECTED_EVENT]){ nodes{ __typename
        ... on CrossReferencedEvent{ source{ __typename ... on PullRequest{ number repository{nameWithOwner} } } }
        ... on ConnectedEvent{ subject{ __typename ... on PullRequest{ number repository{nameWithOwner} } } } } }
      closedEvents: timelineItems(last:10,itemTypes:[CLOSED_EVENT]){ nodes{ __typename
        ... on ClosedEvent{ closer{ __typename ... on PullRequest{ number repository{nameWithOwner} } ... on Commit{ oid authoredDate } } } } }
      projectItems(first:10){ nodes{ id project{ id } } }
      comments(last:100){ nodes{ databaseId body author{login} } }
    } } }`;
  let data: Any;
  try {
    data = ghGraphql(q, { o: repo.owner, r: repo.name, n: number });
  } catch (e) {
    if (e instanceof ActualsError && errIs(e, "Could not resolve to an Issue"))
      throw new NotAnIssue(`#${number} is not an issue in ${repo.full}`);
    throw e;
  }
  const issue = data.repository.issue;
  if (!issue)
    throw new ActualsError(`issue #${number} not found in ${repo.full}`);
  // close events — into the common timeline list (the fact marker is looked for in the last 100 comments)
  issue.timelineItems.nodes.push(...(issue.closedEvents?.nodes ?? []));
  return issue;
}

/** The issue's item in the project; not in the project — null. */
function issueItemId(issue: Any, meta: Meta): string | null {
  for (const it of issue.projectItems?.nodes ?? [])
    if (it.project.id === meta.id) return it.id;
  return null;
}

type Closer = { oid: string; at: number | null };

/** What PR linking needs from a repository: the name, the PR cache and a PR by number. */
type LinkRepo = Pick<Repo, "full" | "owner" | "name" | "prs" | "pr">;

/** Issue → PRs (strong and weak links) and closing commits. */
export function resolveLinks(
  repo: LinkRepo,
  issue: Any,
): [PR[], Closer[], boolean] {
  const n: number = issue.number;
  const same = (o: Any) =>
    (o?.repository?.nameWithOwner ?? repo.full) === repo.full;
  const strong = new Map<number, string>();
  const weak = new Map<number, string>();
  let closers: Closer[] = [];
  const add = (
    d: Map<number, string>,
    num: number | undefined,
    why: string,
  ) => {
    if (num && num !== n && !d.has(num)) d.set(num, why);
  };

  for (const p of issue.closedByPullRequestsReferences.nodes)
    if (same(p)) add(strong, p.number, "closed the issue");
  for (const t of issue.timelineItems.nodes) {
    const tn = t.__typename;
    if (tn === "CrossReferencedEvent") {
      const s = t.source ?? {};
      if (s.__typename === "PullRequest" && same(s))
        add(weak, s.number, "mention");
    } else if (tn === "ConnectedEvent") {
      const s = t.subject ?? {};
      if (s.__typename === "PullRequest" && same(s))
        add(strong, s.number, "linked by hand");
    } else if (tn === "ClosedEvent") {
      const c = t.closer ?? {};
      if (c.__typename === "PullRequest" && same(c))
        add(strong, c.number, "closed the issue");
      else if (c.__typename === "Commit")
        closers.push({ oid: c.oid, at: parseTs(c.authoredDate) });
    }
  }

  const prs = repo.prs();
  const crx = closingRe(repo, n);
  const mention = new RegExp(`(?<![\\p{L}\\p{N}_/])#${n}(?!\\d)`, "u");
  const closerOids = new Set(closers.map((c) => c.oid));
  for (const [num, p] of prs) {
    if (p.closing.includes(n)) add(strong, num, "closingIssuesReferences");
    else if (p.mergeCommit && closerOids.has(p.mergeCommit))
      add(strong, num, "the merge commit closed the issue");
    else if (p.commits.some((c) => closerOids.has(c.oid)))
      add(strong, num, "a PR commit closed the issue");
    else if (crx.test(p.body)) add(strong, num, `Closes #${n} in the PR body`);
    else if (branchHasIssue(p.headRefName, n))
      add(strong, num, "number in the branch");
    else if (mention.test(p.body)) add(weak, num, "mention in the PR body");
  }
  for (const num of strong.keys()) weak.delete(num);
  // A mention in a PR that closes other tasks is someone else's work: otherwise a task without its own PR gets that PR,
  // its diff and the type from its branch.
  for (const num of [...weak.keys()]) {
    const p = repo.pr(num);
    if (p && p.closing.length && !p.closing.includes(n)) weak.delete(num);
  }
  // Weak links are used only if there are no strong ones
  const [use, weakUsed] = strong.size ? [strong, false] : [weak, weak.size > 0];
  const prObjs: PR[] = [];
  for (const [num, why] of [...use.entries()].sort((a, b) => a[0] - b[0])) {
    const p = repo.pr(num);
    if (p) prObjs.push({ ...p, why });
  }
  // closing commits that belong to none of the found PRs
  const prOids = new Set<string>();
  for (const p of prObjs) {
    for (const c of p.commits) prOids.add(c.oid);
    if (p.mergeCommit) prOids.add(p.mergeCommit);
  }
  closers = closers.filter((c) => !prOids.has(c.oid));
  return [prObjs, closers, weakUsed];
}

// ----------------------------------------------------------------------------
// Computing the actual from transcripts
// ----------------------------------------------------------------------------

function diffSize(pr: PR): number {
  if (pr.files.length && pr.files.length >= Math.min(pr.changedFiles, 100)) {
    return pr.files
      .filter((f) => !DIFF_EXCLUDE.test(f.path))
      .reduce((s, f) => s + f.a + f.d, 0);
  }
  return pr.additions + pr.deletions;
}

export interface Detail {
  sid: string;
  start: number;
  hours: number;
  prompts: number;
  /** The records by what links them to the task: `pin` — the session's pin, `subagent` — the assignment. */
  rules: Record<string, number>;
}

export interface Fact {
  issue: number;
  h: number | null;
  wall: number | null;
  /** `none` — no session works on the task; `partial` — an epic with a subtask without an actual. */
  cov: "full" | "partial" | "none";
  sessions: number;
  prompts: number;
  agents?: number; // subagents whose work is linked to the task (fan-out); absent — the actual predates the feature
  steps?: number; // task turns — model responses, one per message.id, subagents included; absent — the actual
  // predates the feature
  steps_agents?: number; // of them, subagents'
  tail?: number; // turns with context larger than TAIL_CTX — the most expensive
  preamble?: number; // context of the first top-level turn of the earliest session — the rules and tools
  ctx_end?: number; // context of the last top-level turn of the latest session
  kinds?: Record<CallKind, number>; // the turns by kind (CALL_KINDS, turnKinds): a turn of several — an equal share each
  rewrites?: number; // turns that rewrote the cache after a pause longer than its TTL (cacheRewrites)
  rewrite_tok?: number; // the tokens they wrote again
  prs: number[];
  commits: number;
  diff: number;
  diff_na?: boolean;
  details: Detail[];
  tok: Any;
  title?: string;
  weak_links?: boolean;
  links?: { pr: number; branch: string; why: string }[];
  type?: string | null;
  closers?: string[];
  epic?: boolean;
  subtasks?: Any[];
  sub_missing?: number;
  waits?: Waits; // the actual's split by waits, minutes (#518); absent — no time or an epic
  perm_unknown?: number; // linked sessions whose transcript doesn't tell a wait for the user's approval apart
}

/**
 * The actual's split, minutes: CI on the PR (`ci-wait pr`, `run`), after the merge and the deploy (`ci-wait merged`,
 * `issue`), local checks (typecheck, test*, lint, commands under slot), of them the slot queue, and the rest — the model
 * and the other tools. A moment inside calls of two kinds goes to the first by WAIT_KINDS; ci + merged + checks + rest =
 * the actual.
 */
export interface Waits {
  ci: number;
  merged: number;
  checks: number;
  slot: number;
  rest: number;
}

/**
 * Whether the interval from record j — the previous record of the same agent — to record i is the agent's time (#518):
 * it doesn't end with input (a wait for input isn't the task's time, however long), and it's no longer than gap or lies
 * inside a wait call of that agent (CI, checks — whole, however long). A longer pause outside a wait — the machine
 * asleep mid-call, a background process killed days later — isn't counted.
 */
export function agentTime(
  s: Pick<Session, "ev" | "calls">,
  i: number,
  j: number,
  gap: number,
): boolean {
  if (j < 0) return false;
  const [b, input, , k] = s.ev[i]!;
  const a = s.ev[j]![0];
  if (input) return false;
  if (b - a <= gap) return true;
  return (s.calls ?? []).some(
    (c) => c[3] === k && c[0] <= a + 1 && b <= c[1] + 1,
  );
}

/** The split of the time `all` (merged intervals) worth h hours by the wait calls' intervals of each kind and the queue. */
export function splitWaits(
  all: [number, number][],
  byKind: [number, number][][],
  queue: [number, number][],
  h: number,
): Waits | null {
  const total = ivTotal(all);
  if (total <= 0 || h <= 0) return null;
  const min = (sec: number) => round1((sec / total) * h * 60); // seconds of the union → minutes of the actual
  let taken: [number, number][] = [];
  const own = byKind.map((iv) => {
    const x = subtractIntervals(intersectIntervals(iv, all), taken);
    taken = mergeIntervals([...taken, ...x]);
    return x;
  });
  const [ci, merged, checks] = own.map((x) => min(ivTotal(x))) as [
    number,
    number,
    number,
  ];
  const slot = min(ivTotal(intersectIntervals(queue, own[2]!)));
  return {
    ci,
    merged,
    checks,
    slot,
    rest: Math.max(0, round1(h * 60 - ci - merged - checks)),
  };
}

/**
 * For each record of the timeline — the index of the previous record of the same agent (the session itself or one
 * subagent), -1 — none. An interval of active time pairs records of one agent: parallel subagents' records interleave
 * in the session's timeline, and a neighbor there is usually another agent's (#490).
 */
function prevOfSameAgent(ev: Rec[]): number[] {
  const last = new Map<number, number>();
  return ev.map(([, , , agent], i) => {
    const prev = last.get(agent) ?? -1;
    last.set(agent, i);
    return prev;
  });
}

/** Cache TTLs, s: a write to the 5-minute cache (cw5) and to the 1-hour one (cw1). */
const TTL_5M = 300;
const TTL_1H = 3600;

/**
 * Turns that rewrote the cache after a pause (#664): since the previous turn of the same agent more time passed than
 * the TTL of the cache the response writes — 5 minutes or an hour, by its cache_creation (cw5, cw1), — the cache
 * expired, and the context is written again instead of read. The pause — between the turns'
 * requests: a request goes after the agent's record before the turn (a tool result, a prompt), and the cache's TTL
 * runs from the previous request. Index in ev of such a turn's first record → the rewritten tokens.
 */
export function cacheRewrites(
  s: Pick<Session, "ev" | "usage">,
  prev = prevOfSameAgent(s.ev),
): Map<number, number> {
  const out = new Map<number, number>();
  const lastReq = new Map<number, number>(); // agent → its previous turn's request
  s.ev.forEach(([ts, , uidx, agent], i) => {
    const u = s.usage[uidx];
    if (!u) return;
    const j = prev[i]!;
    const req = j >= 0 ? s.ev[j]![0] : ts;
    const was = lastReq.get(agent);
    lastReq.set(agent, req);
    if (was === undefined) return;
    const cw5 = req - was > TTL_5M ? u[3] : 0;
    const cw1 = req - was > TTL_1H ? u[4] : 0;
    if (cw5 + cw1 > 0) out.set(i, cw5 + cw1);
  });
  return out;
}

/**
 * The task a session's agent works on — `owner/repo#N` in lower case: a subagent's — the one its assignment names
 * (Session.tasks), otherwise the task the session is pinned to (`pin`); neither — null. The assignment is first: a
 * dispatcher's or a pinned session's executor of another task has the session's id and so its pin (#546). An assignment
 * without a repository — a task of the pin's repository, without a pin — of `repo`, where the session works. An agent has
 * one task, so no record goes into two actuals.
 */
export function taskOf(
  s: Pick<Session, "tasks">,
  agent: number,
  pin: string | undefined,
  repo: string,
): string | null {
  const named = agent > 0 ? s.tasks[agent - 1] : "";
  if (!named) return pin?.toLowerCase() ?? null;
  const task = named.includes("#")
    ? named
    : `${pin?.split("#")[0] ?? repo}#${named}`;
  return task.toLowerCase();
}

/**
 * The task's actual: the time, turns and tokens of the agents that work on it (taskOf) in the repository's sessions; the
 * PRs and closing commits give only what the task shipped — the list, the commits and the diff.
 */
export function computeFact(
  repo: FactRepo,
  number: number,
  prObjs: PR[],
  closers: Closer[],
  gapMin = 30,
): Fact {
  const gap = gapMin * 60;
  const pins = repo.pins();
  const task = `${repo.full}#${number}`.toLowerCase();

  const intervals: [number, number][] = []; // the active time of all the task's agents
  const tok = { in: 0, out: 0, cw: 0, cr: 0 };
  const seenMids = new Set<string>();
  let sessions = 0;
  let prompts = 0;
  let agents = 0; // the task's subagents: a fan-out signal
  // turns — model responses, one per message.id; a task's tokens grow quadratically with their number
  let steps = 0;
  let stepsAgents = 0;
  let tail = 0;
  const kinds = noKinds(); // the turns by kind and the cache rewrites after a pause — the flow's overhead (#664)
  let rewrites = 0;
  let rewriteTok = 0;
  let first: { at: number; context: number | null } | null = null; // the earliest session and its first top-level turn
  let last: { at: number; context: number | null } | null = null; // the latest one and its last top-level turn
  const details: Detail[] = [];
  // the task's time inside wait calls by kind (WAIT_KINDS) and in the slot queue — the actual's split
  const waitIv: [number, number][][] = WAIT_KINDS.map(() => []);
  const queueIv: [number, number][] = [];
  let permUnknown = 0;

  for (const s of repo.sessions()) {
    const pin = pins.get(s.sid);
    const mine = new Set(
      [0, ...s.tasks.map((_, k) => k + 1)].filter(
        (agent) => taskOf(s, agent, pin, repo.full) === task,
      ),
    );
    if (!mine.size) continue;
    const prev = prevOfSameAgent(s.ev);
    const rewritten = cacheRewrites(s, prev);
    const rules: Record<string, number> = {};
    const seen = new Set<number>(); // the task's agents with records
    const time = new Map<number, [number, number][]>(); // the active time by agent
    let own = 0; // the session's prompts
    let start: number | null = null;
    let end = 0;
    let firstTurn: number | null = null; // the contexts of the session's first and last top-level turns
    let lastTurn: number | null = null;
    for (const [i, [ts, input, uidx, agent]] of s.ev.entries()) {
      if (!mine.has(agent)) continue;
      const rule = agent > 0 && s.tasks[agent - 1] ? "subagent" : "pin";
      rules[rule] = (rules[rule] ?? 0) + 1;
      seen.add(agent);
      start ??= ts;
      end = ts;
      if (input === INPUT_HUMAN) own++;
      const j = prev[i]!;
      if (agentTime(s, i, j, gap)) {
        const iv = time.get(agent) ?? [];
        iv.push([s.ev[j]![0], ts]);
        time.set(agent, iv);
      }
      const u = s.usage[uidx];
      if (!u || seenMids.has(u[0])) continue; // a resumed session copies the history — don't count twice
      seenMids.add(u[0]);
      const cw = u[3] + u[4];
      const ctx: number = u[1] + cw + u[5];
      steps++;
      if (agent > 0) stepsAgents++;
      else {
        firstTurn ??= ctx;
        lastTurn = ctx;
      }
      if (ctx > TAIL_CTX) tail++;
      const ks = turnKinds(s.call_kinds?.[uidx]);
      for (const k of ks) kinds[k] += 1 / ks.length;
      const rw = rewritten.get(i);
      if (rw) {
        rewrites++;
        rewriteTok += rw;
      }
      tok.in += u[1];
      tok.out += u[2];
      tok.cw += cw;
      tok.cr += u[5];
    }
    if (start === null) continue;
    // a wait call is the task's wait as far as its agent's time is the task's
    for (const [a, z, kind, agent, queue] of s.calls ?? []) {
      const iv = time.get(agent);
      if (!iv || !kind || kind > WAIT_KINDS.length) continue;
      waitIv[kind - 1]!.push(...intersectIntervals([[a, z]], iv));
      if (queue > 0)
        queueIv.push(...intersectIntervals([[a, Math.min(z, a + queue)]], iv));
    }
    if (s.perm === false) permUnknown++;
    sessions++;
    prompts += own;
    agents += [...seen].filter((agent) => agent > 0).length;
    // parallel agents work at the same time: the session's hours are their union, like the total
    const active = [...time.values()].flat();
    intervals.push(...active);
    if (first === null || start < first.at)
      first = { at: start, context: firstTurn };
    if (last === null || end > last.at) last = { at: end, context: lastTurn };
    details.push({
      sid: s.sid,
      start,
      hours: round2(ivTotal(active) / 3600),
      prompts: own,
      rules,
    });
  }

  let diff = prObjs.reduce((s, p) => s + diffSize(p), 0);
  let diffNa = false;
  for (const c of closers) {
    const d = repo.commitDiff(c.oid);
    if (d === null) diffNa = true;
    else diff += d;
  }
  const h = sessions ? round2(ivTotal(intervals) / 3600) : null;
  const total = tok.in + tok.out + tok.cw + tok.cr;
  const waits =
    h === null
      ? null
      : splitWaits(mergeIntervals(intervals), waitIv, queueIv, h);
  return {
    issue: number,
    h,
    wall: first && last ? round1((last.at - first.at) / 3600) : null,
    cov: sessions ? "full" : "none",
    sessions,
    prompts,
    agents,
    steps,
    steps_agents: stepsAgents,
    tail,
    kinds: roundKinds(kinds),
    rewrites,
    rewrite_tok: rewriteTok,
    ...(first?.context != null ? { preamble: first.context } : {}),
    ...(last?.context != null ? { ctx_end: last.context } : {}),
    prs: prObjs.map((p) => p.number),
    commits:
      prObjs.reduce((s, p) => s + (p.commits_total || p.commits.length), 0) +
      closers.length,
    diff,
    diff_na: diffNa,
    details: details.sort((a, b) => a.start - b.start),
    tok: total > 0 ? { ...tok, total } : null,
    perm_unknown: permUnknown,
    ...(waits ? { waits } : {}),
  };
}

/** Turns by kind to a tenth — the actual's, as its marker keeps them. */
const roundKinds = (k: Record<CallKind, number>): Record<CallKind, number> => ({
  work: round1(k.work),
  flow: round1(k.flow),
  harness: round1(k.harness),
  checks: round1(k.checks),
});

const fmtMtok = (n: number | null | undefined) => fmtH((n || 0) / 1e6, 2);

/**
 * "Turns: 250 (subagents 2, their turns 120), preamble 104K, context at the end 581K, turns with context > 400K —
 * 31 %."
 */
function stepsTxt(res: Fact, language = locale.projectLanguage()): string {
  const k = (v: number | null | undefined) =>
    v === null || v === undefined ? "—" : String(Math.round(v / 1000));
  const n = res.steps ?? 0;
  const share = n ? Math.round(((res.tail ?? 0) / n) * 100) : 0;
  return locale.fill(locale.names(language).actuals.fact.steps, {
    n,
    agents: res.agents ?? 0,
    agentSteps: res.steps_agents ?? 0,
    preamble: k(res.preamble),
    end: k(res.ctx_end),
    tail: TAIL_CTX / 1000,
    share,
  });
}

/**
 * "Overhead: flow turns 30, harness 12, checks 15 of 250; cache rewrites after a pause 4 — 0.64 M tokens." — the
 * turns of the flow's overhead and the tokens the cache rewrites wrote again (#664), whole turns.
 */
function overheadTxt(res: Fact, language = locale.projectLanguage()): string {
  const k = res.kinds ?? noKinds();
  const m = (v: number) => String(Math.round(v));
  return locale.fill(locale.names(language).actuals.fact.overhead, {
    flow: m(k.flow),
    harness: m(k.harness),
    checks: m(k.checks),
    n: res.steps ?? 0,
    rewrites: res.rewrites ?? 0,
    mtok: fmtMtok(res.rewrite_tok),
  });
}

/** "Waits: CI 4 min · after the merge 4 · checks 6 (slot queue 1) · rest 15." — whole minutes. */
export function waitsTxt(
  w: Waits,
  language = locale.projectLanguage(),
): string {
  const n = locale.names(language);
  const m = (v: number) => String(Math.round(v));
  const slot =
    w.checks > 0
      ? locale.fill(n.actuals.fact.waitsSlot, { slot: m(w.slot) })
      : "";
  return locale.fill(n.actuals.fact.waits, {
    ci: m(w.ci),
    merged: m(w.merged),
    checks: m(w.checks),
    slot,
    rest: m(w.rest),
  });
}

/** "Tokens: 12.3 M (input … · output … · cache write … · cache read …)." */
function tokensTxt(res: Fact, language = locale.projectLanguage()): string {
  const t = res.tok;
  if (!t) return "";
  const n = locale.names(language);
  let s = locale.fill(n.actuals.fact.tokens, { total: fmtMtok(t.total) });
  if ("in" in t)
    s += locale.fill(n.actuals.fact.tokensSplit, {
      in: fmtMtok(t.in),
      out: fmtMtok(t.out),
      cw: fmtMtok(t.cw),
      cr: fmtMtok(t.cr),
    });
  return s + ".";
}

export function mergeIntervals(iv: [number, number][]): [number, number][] {
  const sorted = [...iv].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Length of the union of intervals, s. */
const ivTotal = (iv: [number, number][]) =>
  mergeIntervals(iv).reduce((s, [a, b]) => s + (b - a), 0);

/** The part of intervals a inside intervals b. */
export function intersectIntervals(
  a: [number, number][],
  b: [number, number][],
): [number, number][] {
  const x = mergeIntervals(a);
  const y = mergeIntervals(b);
  const out: [number, number][] = [];
  for (let i = 0, j = 0; i < x.length && j < y.length;) {
    const lo = Math.max(x[i]![0], y[j]![0]);
    const hi = Math.min(x[i]![1], y[j]![1]);
    if (lo < hi) out.push([lo, hi]);
    if (x[i]![1] < y[j]![1]) i++;
    else j++;
  }
  return out;
}

/** The part of intervals a outside intervals b. */
export function subtractIntervals(
  a: [number, number][],
  b: [number, number][],
): [number, number][] {
  const y = mergeIntervals(b);
  const out: [number, number][] = [];
  for (const [a0, a1] of mergeIntervals(a)) {
    let lo = a0;
    for (const [b0, b1] of y) {
      if (b1 <= lo || b0 >= a1) continue;
      if (b0 > lo) out.push([lo, b0]);
      lo = Math.max(lo, b1);
      if (lo >= a1) break;
    }
    if (lo < a1) out.push([lo, a1]);
  }
  return out;
}

// ----------------------------------------------------------------------------
// The "Actual" comment
// ----------------------------------------------------------------------------

function findMarkerComment(issue: Any, kind: string): Any | null {
  for (const c of issue.comments.nodes)
    if (parseMarker(c.body, kind) !== null) return c;
  return null;
}

const alt = (xs: string[]) => xs.map(locale.escapeRe).join("|");
// "+ manually: N h" in any dictionary language: a human writes the line, the language may have changed
const MANUAL_WORDS = locale
  .every((n) => n.actuals.manual)
  .map((m) => m.replace(/^\+\s*/, "").replace(/:$/, ""));
const MANUAL_RE = new RegExp(
  String.raw`^\+\s*(?:${alt(MANUAL_WORDS)}):\s*([\d.,]+)\s*(?:${alt(locale.every((n) => n.actuals.hours))})`,
  "iu",
);

/** The line "+ manually: N h" (`actuals.manual` in any dictionary language) a human added: its hours and the line. */
export function extractKeptLines(
  body: string | null | undefined,
): [number, string[]] {
  let manual = 0.0;
  const lines: string[] = [];
  for (const line of (body || "").split(/\r?\n/)) {
    const s = line.trim();
    const m = MANUAL_RE.exec(s);
    if (m) {
      manual = parseFloat(m[1]!.replace(",", "."));
      lines.push(s);
    }
  }
  return [manual, lines];
}

/** The agent whose sessions give the actual: local Claude Code sessions only (#836, #837). */
const AGENT = "Claude Code";

/**
 * The "Actual" comment in the project language (`language`, by default — of the current directory); the marker is the
 * same in all languages.
 */
export function factCommentBody(
  res: Fact,
  keptLines: string[],
  manual: number,
  language = locale.projectLanguage(),
): string {
  const n = locale.names(language);
  const count = (forms: Plural, x: number) => locale.count(language, forms, x);
  const h = res.h;
  let text: string;
  if (h === null) {
    text = n.actuals.fact.unavailable;
  } else {
    const na = res.agents ?? 0;
    const subagents = na ? ` ${count(n.actuals.fact.subagents, na)},` : "";
    const body = {
      h: fmtH(h),
      agents: AGENT,
      sessions: count(n.actuals.fact.sessions, res.sessions),
      prompts: count(n.actuals.fact.prompts, res.prompts),
      subagents,
      wall: fmtH(res.wall, 1),
      cov: res.cov,
    };
    text = `${n.comments.actual} ${locale.fill(n.actuals.fact.body, body)}`;
  }
  text += res.prs.length
    ? locale.fill(n.actuals.fact.prs, {
        list: res.prs.map((p) => `#${p}`).join(", "),
      })
    : n.actuals.fact.noPr;
  text += locale.fill(n.actuals.fact.diff, {
    commits: count(n.actuals.fact.commits, res.commits),
    diff: diffTxt(res, language),
  });
  if (res.tok) text += "\n" + tokensTxt(res, language);
  if (res.steps) text += "\n" + stepsTxt(res, language);
  if (res.steps && res.kinds) text += "\n" + overheadTxt(res, language);
  if (res.waits) text += "\n" + waitsTxt(res.waits, language);
  const marker: Record<string, unknown> = {
    v: 1,
    h,
    manual,
    wall: res.wall,
    cov: res.cov,
    sessions: res.sessions,
    prompts: res.prompts,
    agents: res.agents ?? 0,
    prs: res.prs,
    commits: res.commits,
    diff: res.diff,
  };
  if (res.waits) marker.waits = res.waits; // minutes, by kind of wait
  if (res.tok) marker.tok = res.tok;
  if (res.steps)
    Object.assign(marker, {
      steps: res.steps,
      steps_agents: res.steps_agents ?? 0,
      tail: res.tail ?? 0,
      preamble: res.preamble ?? null,
      ctx_end: res.ctx_end ?? null,
    });
  if (res.steps && res.kinds)
    Object.assign(marker, {
      kinds: res.kinds,
      rewrites: res.rewrites ?? 0,
      rewrite_tok: res.rewrite_tok ?? 0,
    });
  if (res.type) marker.type = res.type; // type from the branch by the <type>/N-slug convention
  return [text, ...keptLines, `<!-- fact ${pyDumps(marker)} -->`].join("\n");
}

const diffTxt = (res: Fact, language = locale.projectLanguage()) =>
  res.diff_na
    ? locale.names(language).actuals.fact.diffNa
    : locale.fill(locale.names(language).actuals.fact.diffLines, {
        n: res.diff,
      });

function upsertComment(
  repo: Repo,
  issue: Any,
  kind: string,
  body: string,
): string {
  const existing = findMarkerComment(issue, kind);
  if (existing) {
    ghRest(
      `repos/${repo.full}/issues/comments/${existing.databaseId}`,
      "PATCH",
      { body },
    );
    return "updated";
  }
  ghRest(`repos/${repo.full}/issues/${issue.number}/comments`, "POST", {
    body,
  });
  return "created";
}

function setNumberField(
  repo: Repo,
  issue: Any,
  fieldName: string,
  value: number,
): void {
  let meta = repo.projectMeta();
  let itemId = issueItemId(issue, meta);
  if (!itemId) {
    const q =
      "mutation($p:ID!,$c:ID!){ addProjectV2ItemById(input:{projectId:$p,contentId:$c}){ item{ id } } }";
    itemId = ghGraphql(q, { p: meta.id, c: issue.id }).addProjectV2ItemById.item
      .id;
  }
  const q = `mutation($p:ID!,$i:ID!,$f:ID!,$v:Float!){
      updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,value:{number:$v}}){ projectV2Item{ id } } }`;
  try {
    ghGraphql(q, {
      p: meta.id,
      i: itemId,
      f: meta.fields[fieldName]!.id,
      v: Number(value),
    });
  } catch (e) {
    if (
      !(e instanceof ActualsError) ||
      !(errIs(e, "not found") || errIs(e, "could not resolve"))
    )
      throw e;
    // stale cache of the project/field id — reread and retry once
    meta = repo.projectMeta(true);
    ghGraphql(q, {
      p: meta.id,
      i: itemId,
      f: meta.fields[fieldName]!.id,
      v: Number(value),
    });
  }
}

/** Set an optional number field if the project has it (otherwise false). */
function setOptionalNumberField(
  repo: Repo,
  issue: Any,
  fieldName: string,
  value: number,
): boolean {
  let meta = repo.projectMeta();
  if (!meta.fields[fieldName] && !repo.optRefreshed) {
    repo.optRefreshed = true;
    meta = repo.projectMeta(true); // the metadata cache may be older than the field
  }
  if (!meta.fields[fieldName]) return false;
  setNumberField(repo, issue, fieldName, value);
  return true;
}

// ----------------------------------------------------------------------------
// The fact command
// ----------------------------------------------------------------------------

function factForIssue(repo: Repo, number: number, gap: number): [Any, Fact] {
  let issue: Any;
  try {
    issue = fetchIssue(repo, number);
  } catch (e) {
    if (!(e instanceof NotAnIssue)) throw e;
    throw new ActualsError(
      repo.pr(number)
        ? `#${number} is a PR in ${repo.full}, not an issue: actuals fact takes the task's number`
        : `#${number} not found in ${repo.full} either as an issue or as a PR`,
    );
  }
  const labels: string[] = issue.labels.nodes.map((l: Any) => l.name);
  const itype = String(issue.issueType?.name ?? "").toLowerCase();
  // epic — by the issue type "Epic" in any dictionary language; the epic label is the fallback for repos without types
  if (
    locale.every((n) => n.issueTypes.epic.toLowerCase()).includes(itype) ||
    labels.includes("epic")
  )
    return factForEpic(repo, issue, gap);
  const [prObjs, closers, weakUsed] = resolveLinks(repo, issue);
  const res = computeFact(repo, number, prObjs, closers, gap);
  res.title = issue.title;
  res.weak_links = weakUsed;
  res.links = prObjs.map((p) => ({
    pr: p.number,
    branch: p.headRefName,
    why: p.why!,
  }));
  res.type = res.links.map((l) => branchType(l.branch)).find((t) => t) ?? null;
  res.closers = closers.map((c) => c.oid.slice(0, 7));
  res.epic = false;
  return [issue, res];
}

/**
 * An epic's actual = the sum of its subtasks' actuals: from the "Actual, h" field (+ "manually" from the marker), and
 * for subtasks without the field — from transcripts.
 */
function factForEpic(repo: Repo, issue: Any, gap: number): [Any, Fact] {
  const number: number = issue.number;
  let subs: Any[] = [];
  for (let page = 1; ; page++) {
    const chunk: Any[] =
      ghRest(
        `repos/${repo.full}/issues/${number}/sub_issues?per_page=100&page=${page}`,
      ) ?? [];
    subs = subs.concat(chunk);
    if (chunk.length < 100) break;
  }
  const rows = new Map(repo.taskRows().map((r) => [r.number, r]));
  const board = repo.board();
  let total = 0.0;
  let tokTotal = 0;
  const parts: Any[] = [];
  let missing = 0;
  for (const s of subs) {
    const row = rows.get(s.number);
    let h: number | null;
    let cov: string;
    let src: string;
    let sTok: number | undefined;
    if (row && row.fact !== null) {
      const fm = row.fact_marker ?? {};
      const manual = Number(fm.manual || 0);
      h = row.fact + manual;
      cov = fm.cov || "field";
      src =
        (board
          ? `field «${fieldShown(board, FIELD_FACT)}»`
          : "the «Actual» comment") +
        (manual ? ` + manually ${fmtH(manual)} h` : "");
      sTok = fm.tok?.total;
    } else {
      const [, r] = factForIssue(repo, s.number, gap);
      h = r.h;
      cov = r.cov;
      src = "transcripts";
      sTok = r.tok?.total;
    }
    tokTotal += Math.trunc(sTok || 0);
    parts.push({
      issue: s.number,
      state: s.state,
      h,
      cov,
      src,
      title: s.title,
    });
    if (h === null) missing++;
    else total += h;
  }
  const res: Fact = {
    issue: number,
    title: issue.title,
    epic: true,
    h: subs.length && missing < subs.length ? round2(total) : null,
    wall: null,
    cov:
      subs.length && missing === 0
        ? "full"
        : missing < subs.length
          ? "partial"
          : "none",
    sessions: 0,
    prompts: 0,
    prs: [],
    commits: 0,
    diff: 0,
    subtasks: parts,
    sub_missing: missing,
    details: [],
    links: [],
    closers: [],
    weak_links: false,
    tok: tokTotal ? { total: tokTotal } : null,
  };
  return [issue, res];
}

function printFact(repo: Repo, res: Fact): void {
  console.log(`== ${repo.full}#${res.issue}: ${res.title}`);
  if (res.epic) {
    console.log(
      `epic: ${res.subtasks!.length} ${plural(res.subtasks!.length, "subtask", "subtasks")}, without an actual: ${res.sub_missing}`,
    );
    for (const p of res.subtasks!)
      console.log(
        `  #${pad(String(p.issue), 5)} ${pad(p.state, 6)} ${pad(fmtH(p.h), 6, true)} h  ${pad(p.cov, 7)} ${pad(p.title.slice(0, 50), 50)} [${p.src}]`,
      );
    console.log(
      `epic actual: ${fmtH(res.h)} h (sum of the subtasks with an actual), coverage ${res.cov}`,
    );
    if (res.tok) console.log(tokensTxt(res, "en"));
    return;
  }
  for (const l of res.links ?? [])
    console.log(
      `PR #${l.pr} (branch ${l.branch}) — ${l.why}` +
        (res.weak_links ? "  [WEAK LINK]" : ""),
    );
  if (res.closers?.length)
    console.log("closed by commit: " + res.closers.join(", "));
  if (!res.links?.length && !res.closers?.length)
    console.log("no PRs or commits found");
  if (res.h === null) {
    console.log(
      `actual unavailable: no session is pinned to #${res.issue} (github task start) and no subagent's assignment names it (coverage none)`,
    );
  } else {
    console.log(
      `actual: ${fmtH(res.h)} h active in ${AGENT}; ${res.sessions} sess., ${res.prompts} prompts, wall ${fmtH(res.wall, 1)} h, coverage ${res.cov}`,
    );
  }
  if (res.tok) console.log(tokensTxt(res, "en"));
  if (res.steps && res.kinds) console.log(overheadTxt(res, "en"));
  if (res.waits) console.log(waitsTxt(res.waits, "en"));
  // a wait for the user's approval is told apart by the permission decision on a tool result (Claude Code); without it
  // the wait is inside the call's time (#518)
  if (res.h !== null && res.perm_unknown)
    console.log(
      `○ waits for permission approval aren't told apart in ${res.perm_unknown} ${plural(res.perm_unknown, "session", "sessions")} (no permission decision in the transcript: an older Claude Code) — they're in the call time`,
    );
  console.log(
    `secondary: PR ${res.prs.map((p) => `#${p}`).join(", ") || "none"}; commits ${res.commits}; diff ${diffTxt(res, "en")} (without lock files / snapshots / minified)`,
  );
  for (const d of res.details) {
    const rules = Object.entries(d.rules)
      .map(([k, v]) => `${k}:${v}`)
      .join(", ");
    console.log(
      `  session ${sidKey(d.sid)} ${fmtLocal(d.start)}: ${d.hours} h, ${d.prompts} prompts [${rules}]`,
    );
  }
}

/** Writes the actual (the comment and, where there's a board, its fields); returns the comment body. */
function writeFact(repo: Repo, issue: Any, res: Fact): string {
  const existing = findMarkerComment(issue, "fact");
  const [manual, kept] = extractKeptLines(existing ? existing.body : "");
  const body = factCommentBody(res, kept, manual);
  const what = upsertComment(repo, issue, "fact", body);
  let msg = `«Actual» comment ${what}`;
  if (!repo.board()) {
    // the fields are the board's: without one the comment's marker holds the actual (#847)
    console.log(
      `${msg}; no project fields: the repository has no board — the actual is the comment`,
    );
    return body;
  }
  if (res.h !== null) {
    setNumberField(repo, issue, FIELD_FACT, res.h);
    msg += `, field «${fieldShown(repo.projectMeta(), FIELD_FACT)}» = ${fmtH(res.h)}`;
  }
  if (res.tok) {
    const mtok = round2(res.tok.total / 1e6);
    const name = `«${fieldShown(repo.projectMeta(), FIELD_TOK)}»`;
    msg += setOptionalNumberField(repo, issue, FIELD_TOK, mtok)
      ? `, ${name} = ${fmtH(mtok)}`
      : ` (the project has no field ${name} — skipped)`;
  }
  console.log(msg);
  return body;
}

const EPIC_TYPES = new Set(
  locale.every((n) => n.issueTypes.epic).map((t) => t.toLowerCase()),
);
/** An epic's row: the issue type "Epic" in any dictionary language, the `epic` label — for repos without types. */
const isEpicRow = (r: Row): boolean =>
  r.labels.includes("epic") ||
  EPIC_TYPES.has((r.issueType ?? "").toLowerCase());

/**
 * Actuals to recompute after a change of the actual's definition (#518): closed tasks of the window with a recorded
 * actual, newest first, then their closed epics.
 */
export function factsRecorded(rows: Row[], since: number, now: number): Row[] {
  const done = (r: Row) =>
    r.state === "CLOSED" && r.stateReason !== "NOT_PLANNED";
  const tasks = rows
    .filter(
      (r) =>
        done(r) &&
        !isEpicRow(r) &&
        r.fact !== null &&
        (r.closedAt || 0) >= now - since,
    )
    .sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
  const parents = new Set(tasks.map((r) => r.parent));
  return [
    ...tasks,
    ...rows.filter((r) => done(r) && isEpicRow(r) && parents.has(r.number)),
  ];
}

/**
 * Why a new count doesn't overwrite a recorded actual — one rule for `fact <N> --write` and the recomputation: it finds
 * fewer sessions than the marker recorded, or none — their transcripts are gone (cleanupPeriodDays), or the actual is from
 * before the pins, when a branch or a commit linked a session too (#1013). An epic has no sessions of its own: its sum
 * stays when no subtask has an actual. null — overwrite.
 */
function whyKept(
  fm: Any,
  res: Pick<Fact, "cov" | "sessions" | "epic">,
): string | null {
  if (res.epic)
    return res.cov === "none" ? "none of its subtasks has an actual" : null;
  const was = typeof fm?.sessions === "number" ? fm.sessions : 0;
  if (res.cov !== "none" && res.sessions >= was) return null;
  return `sessions ${was} → ${res.sessions} — transcripts gone or the session not pinned to the task`;
}

interface FactArgs {
  number?: number;
  repo?: string;
  write: boolean;
  gap: number;
  json: boolean;
  sweep: boolean;
  since: string;
  recompute?: boolean;
}

/** Exit code: 1 — a sweep with --write failed to write something (#353). */
function cmdFact(args: FactArgs): number {
  const registry = loadRegistry();
  if (args.gap < 1)
    throw new ActualsError(`--gap must be ≥ 1 minute, got ${args.gap}`);
  if (args.sweep && args.number !== undefined)
    throw new ActualsError(
      "an issue number and --sweep are incompatible: one or the other",
    );
  if (args.recompute && !args.sweep)
    throw new ActualsError(
      "--recompute — only with --sweep: recomputing the recorded actuals of the window",
    );
  const repo = new Repo(repoOf(args.repo), registry);
  // the board and its fields before the transcripts: a board without the fields — the error at once; no board — the
  // actual is the comment (#847)
  repo.board();
  if (args.sweep) {
    const since = parseSince(args.since);
    const now = nowTs();
    let rows: Row[];
    if (args.recompute) {
      rows = factsRecorded(repo.taskRows(), since, now);
      console.log(
        `== ${repo.full}: closed with an actual in ${args.since} (with their epics): ${rows.length}`,
      );
    } else {
      rows = repo
        .taskRows()
        .filter(
          (r) =>
            r.state === "CLOSED" &&
            r.fact === null &&
            r.stateReason !== "NOT_PLANNED" &&
            (r.closedAt || 0) >= now - since,
        );
      rows.sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
      console.log(
        `== ${repo.full}: closed without an actual in ${args.since}: ${rows.length}`,
      );
    }
    const stats: Record<string, number> = { full: 0, partial: 0, none: 0 };
    let total = 0.0;
    let epicsTotal = 0.0;
    // one task's error — a line, and on down the list; a network that didn't come back over the retries — stop: the
    // following ones would wait through the same retries (#353)
    const failed: number[] = [];
    let left: Row[] = [];
    const failure = (r: Row, what: string, e: unknown, i: number) => {
      if (!(e instanceof ActualsError)) throw e;
      console.log(`  #${r.number}: ${what}: ${e.message}`);
      failed.push(r.number);
      if (e instanceof NetworkError) left = rows.slice(i + 1);
      return e instanceof NetworkError;
    };
    for (const [i, r] of rows.entries()) {
      let issue: Any;
      let res: Fact;
      try {
        [issue, res] = factForIssue(repo, r.number, args.gap);
      } catch (e) {
        if (failure(r, "error", e, i)) break;
        continue;
      }
      stats[res.cov] = (stats[res.cov] ?? 0) + 1;
      const h = res.h;
      if (h !== null) {
        if (res.epic)
          epicsTotal += h; // an epic is the sum of its subtasks, not in the overall total (otherwise double counting)
        else total += h;
      }
      let extra = res.epic
        ? "epic"
        : res.prs.length
          ? "PR " + res.prs.map((p) => `#${p}`).join(", ")
          : "no PR";
      if (res.weak_links) extra += " (weak link)";
      // recomputing: the previous hours sit alongside so the difference is visible before --write
      if (args.recompute) extra += `; was ${fmtH(r.fact)} h`;
      // the recorded actual stays when its transcripts are gone: a recomputation would count only what's left of them
      const kept = args.recompute ? whyKept(r.fact_marker, res) : null;
      if (kept) extra += `; kept: ${kept}`;
      console.log(
        `  #${pad(String(r.number), 5)} ${pad(fmtH(h), 6, true)} h  ${pad(res.cov, 7)} ${pad(extra, 26)} ${r.title.slice(0, 50)}`,
      );
      if (args.write && res.cov !== "none" && !kept) {
        let body: string;
        try {
          body = writeFact(repo, issue, res);
        } catch (e) {
          if (failure(r, "error writing", e, i)) break;
          continue;
        }
        // further in this same sweep an epic adds up its subtasks' actuals from the task rows — they need the
        // written one, not the previous one
        if (h !== null) r.fact = h;
        r.fact_marker = parseMarker(body, "fact");
      }
    }
    if (left.length)
      console.log(
        `the network didn't come back within the retries — sweep stopped, not processed: ${left.length}`,
      );
    console.log(
      `total: full ${stats.full}, partial ${stats.partial}, none ${stats.none}; sum of hours ${fmtH(total)} (without epics; epics ${fmtH(epicsTotal)} h — the sum of their subtasks)`,
    );
    if (!args.write) console.log("(nothing written without --write)");
    else if (failed.length || left.length) {
      const missed = [...failed, ...left.map((r) => r.number)];
      console.log(
        `not written: ${missed.length} — ${missed.map((n) => `#${n}`).join(", ")}`,
      );
      const opts = `--repo ${repo.full}${args.gap === 30 ? "" : ` --gap ${args.gap}`}`;
      // a regular sweep takes only tasks without an actual — it would skip the written ones; a
      // recomputation would recompute them too
      console.log(
        !args.recompute
          ? `retry: actuals fact --sweep --since ${args.since} ${opts} --write — it skips the written ones`
          : `retry task by task, in order (a sweep would recompute the written ones too): actuals fact <N> ${opts} --write — ${missed.map((n) => `#${n}`).join(", ")}`,
      );
      return 1;
    }
    return 0;
  }
  if (args.number === undefined)
    throw new ActualsError("pass an issue number or --sweep");
  const [issue, res] = factForIssue(repo, args.number, args.gap);
  if (args.json) {
    const out: Any = { ...res };
    delete out.details;
    console.log(JSON.stringify(out, null, 1));
  } else {
    printFact(repo, res);
  }
  if (!args.write) {
    if (!args.json) console.log("(nothing written without --write)");
    return 0;
  }
  // only recorded hours are kept: without them the comment is written with no sessions too — it says «unavailable»
  const was = parseMarker(findMarkerComment(issue, "fact")?.body, "fact");
  const kept = typeof was?.h === "number" ? whyKept(was, res) : null;
  if (kept) console.log(`kept: ${fmtH(was.h)} h — ${kept}`);
  else writeFact(repo, issue, res);
  return 0;
}

// ----------------------------------------------------------------------------
// The period command — summary of all the repo's sessions over a period, not tied to tasks
// ----------------------------------------------------------------------------

/** A moment for --since/--until: 90d / 12w / 6m / 48h ago, a YYYY-MM-DD date (local midnight) or an ISO time. */
export function parseWhen(s: string, now = nowTs()): number {
  const v = s.trim();
  if (/^\d+[dhwm]$/.test(v)) return now - parseSince(v);
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (d)
    return (
      new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])).getTime() / 1000
    );
  const t = /^\d{4}-\d{2}-\d{2}T/.test(v) ? parseTs(v) : null;
  if (t === null)
    throw new ActualsError(
      `invalid date «${s}»: expected YYYY-MM-DD, an ISO time or 90d / 12w / 6m / 48h`,
    );
  return t;
}

/** Periods [start, end): the i-th --until closes the i-th --since, without it — until now. */
export function parsePeriods(
  since: string[],
  until: string[],
  now = nowTs(),
): [number, number][] {
  if (!since.length)
    throw new ActualsError(
      "pass --since: the start of the period (YYYY-MM-DD, an ISO time or 90d)",
    );
  if (until.length > since.length)
    throw new ActualsError(
      "--until without its --since: periods are pairs --since … [--until …] in order",
    );
  return since.map((s, i) => {
    const a = parseWhen(s, now);
    const z = i < until.length ? parseWhen(until[i]!, now) : now;
    if (!(a < z))
      throw new ActualsError(
        `period ${i + 1}: the end isn't after the start (${fmtLocal(a)} … ${fmtLocal(z)})`,
      );
    return [a, z];
  });
}

/** Summary of the repository's sessions over the period [since, until): everything the agent did, not tied to tasks. */
export interface Period {
  since: number;
  until: number;
  sessions: number; // sessions with records in the period
  prs: number; // PRs merged in the period
  h: number; // agent hours, s: active time per session, summed
  machine: number; // machine hours, s: the union of active intervals of all sessions
  tok: number; // total tokens
  out: number; // of them output
  steps: number; // turns — model responses, one per message.id
  kinds: Record<CallKind, number>; // the turns by kind (turnKinds): work and the overhead
  // around it — the flow, the harness, checks; a turn of several kinds — an equal share to each
  rewrites: number; // turns that rewrote the cache after a pause longer than its TTL (cacheRewrites)
  rewrite_tok: number; // the tokens they wrote again
  agents: number; // subagents with records in the period
  prompts: number; // human prompts
}

/**
 * Period summary over all sessions — like the actual, but without linking: active time is the intervals between
 * neighboring records of one agent of a session that are the agent's time (agentTime: not a wait for input, no longer
 * than gap or inside a wait call), both ends in the period, a session's agents — by their union; tokens — once
 * per model response (a resumed session copies the history); machine hours — the union of all sessions' time, their
 * ratio to agent hours is parallelism.
 */
export function periodSummary(
  sessions: Session[],
  prs: PR[],
  since: number,
  until: number,
  gapMin = 30,
): Period {
  const gap = gapMin * 60;
  const seen = new Set<string>();
  const all: [number, number][] = [];
  const res: Period = {
    since,
    until,
    sessions: 0,
    prs: 0,
    h: 0,
    machine: 0,
    tok: 0,
    out: 0,
    steps: 0,
    kinds: noKinds(),
    rewrites: 0,
    rewrite_tok: 0,
    agents: 0,
    prompts: 0,
  };
  const inside = (t: number) => t >= since && t < until;
  for (const s of sessions) {
    const ev = s.ev;
    const prevOf = prevOfSameAgent(ev);
    const rewritten = cacheRewrites(s, prevOf); // by the previous turn, even one before the period
    const agents = new Set<number>();
    const own: [number, number][] = [];
    let touched = false;
    for (const [i, [t, input, uidx, agent]] of ev.entries()) {
      if (!inside(t)) continue;
      touched = true;
      if (input === INPUT_HUMAN) res.prompts++;
      if (agent > 0) agents.add(agent);
      const j = prevOf[i]!;
      if (j >= 0 && ev[j]![0] >= since && agentTime(s, i, j, gap))
        own.push([ev[j]![0], t]);
      const u = s.usage[uidx];
      if (!u || seen.has(u[0])) continue;
      seen.add(u[0]);
      res.steps++;
      res.tok += u[1] + u[2] + u[3] + u[4] + u[5];
      res.out += u[2];
      const ks = turnKinds(s.call_kinds?.[uidx]);
      for (const k of ks) res.kinds[k] += 1 / ks.length;
      const rw = rewritten.get(i);
      if (rw) {
        res.rewrites++;
        res.rewrite_tok += rw;
      }
    }
    if (touched) res.sessions++;
    res.agents += agents.size;
    // parallel agents of a session overlap: the session's time is their union
    const time = mergeIntervals(own);
    res.h += ivTotal(time);
    all.push(...time);
  }
  res.machine = mergeIntervals(all).reduce((a, [x, y]) => a + (y - x), 0);
  res.prs = prs.filter((p) => p.mergedAt !== null && inside(p.mergedAt)).length;
  return res;
}

/** Turn kinds in the period table. */
const KIND_LABEL: Record<CallKind, string> = {
  work: "work",
  flow: "flow",
  harness: "harness",
  checks: "check",
};
const KINDS_NOTE =
  "Turn kinds: flow — the flow's scripts, gh, git, CI waits; harness — the app's tools, ToolSearch; check — lint, typecheck, tests; work — the rest; a turn of several kinds — an equal share to each. A cache rewrite — a turn after a pause longer than the TTL of its cache write (5 min or 1 h).";

/** Period table: totals, also per merged PR; for two periods the "after / before" ratio. */
export function periodTable(ps: Period[]): string[] {
  const when = (t: number) => {
    const s = fmtLocal(t);
    return s.endsWith(" 00:00") ? s.slice(0, 10) : s;
  };
  const heads = ps.map((p) => `${when(p.since)} … ${when(p.until)}`);
  const int = (v: number) => String(Math.round(v));
  const one = (v: number) => fmtH(v, 1);
  const hrs = (v: number) => fmtH(v, 2);
  const mln = (v: number) => fmtH(v / 1e6, 1);
  const thou = (v: number) => String(Math.round(v / 1e3));
  const h = (p: Period) => p.h / 3600;
  const m = (p: Period) => p.machine / 3600;
  const perPr = (f: (p: Period) => number | null) => (p: Period) => {
    const v = f(p);
    return v === null || !p.prs ? null : v / p.prs;
  };
  type Line = [string, (p: Period) => number | null, (v: number) => string];
  const kindSteps = (k: CallKind) => (p: Period) => p.kinds[k];
  const lines: (Line | string)[] = [
    ["sessions", (p) => p.sessions, int],
    ["merged PRs", (p) => p.prs, int],
    ["agent hours (sum over sessions)", h, hrs],
    ["machine hours (union of sessions)", m, hrs],
    [
      "session parallelism",
      (p) => (p.machine ? p.h / p.machine : null),
      (v) => `×${one(v)}`,
    ],
    ["tokens, M", (p) => p.tok, mln],
    ["output, K", (p) => p.out, thou],
    ["turns", (p) => p.steps, int],
    ...CALL_KINDS.map((k): Line => [
      `  ${KIND_LABEL[k]} turns`,
      kindSteps(k),
      int,
    ]),
    ["cache rewrites after a pause > TTL", (p) => p.rewrites, int],
    ["  their cache write, M", (p) => p.rewrite_tok, fmtMtok],
    ["subagents", (p) => p.agents, int],
    ["human prompts", (p) => p.prompts, int],
    "per merged PR:",
    ["  agent hours", perPr(h), hrs],
    ["  machine hours", perPr(m), hrs],
    ["  tokens, M", perPr((p) => p.tok), mln],
    ["  output, K", perPr((p) => p.out), thou],
    ["  turns", perPr((p) => p.steps), one],
    ...CALL_KINDS.map((k): Line => [
      `    ${KIND_LABEL[k]} turns`,
      perPr(kindSteps(k)),
      one,
    ]),
    ["  cache rewrites", perPr((p) => p.rewrites), one],
    ["    their cache write, M", perPr((p) => p.rewrite_tok), fmtMtok],
    ["  subagents", perPr((p) => p.agents), one],
    ["  human prompts", perPr((p) => p.prompts), one],
  ];
  const ratio = ps.length === 2;
  const ratioOf = (f: (p: Period) => number | null) => {
    const [a, b] = [f(ps[0]!), f(ps[1]!)];
    return a && b !== null ? `×${fmtH(b / a, 2)}` : "—";
  };
  const head = ["", ...heads, ...(ratio ? ["after / before"] : [])];
  const rows = lines.map((l) =>
    typeof l === "string"
      ? l
      : [
          l[0],
          ...ps.map((p) => {
            const v = l[1](p);
            return v === null ? "—" : l[2](v);
          }),
          ...(ratio ? [ratioOf(l[1])] : []),
        ],
  );
  const widths = head.map((x, i) =>
    Math.max(
      x.length,
      ...rows.map((r) => (typeof r === "string" ? 0 : r[i]!.length)),
    ),
  );
  const fmt = (r: string[]) =>
    r
      .map((x, i) => (i ? pad(x, widths[i]!, true) : pad(x, widths[0]!)))
      .join("  ")
      .trimEnd();
  const out = [
    fmt(head),
    ...rows.map((r) => (typeof r === "string" ? r : fmt(r))),
  ];
  out.push("");
  out.push(KINDS_NOTE);
  return out;
}

interface PeriodArgs {
  repo?: string;
  periods: [number, number][];
  gap: number;
}

function cmdPeriod(args: PeriodArgs): void {
  const repo = new Repo(repoOf(args.repo), loadRegistry());
  const sessions = repo.ownSessions();
  const prs = [...repo.prs().values()];
  console.log(
    `== ${repo.full}: all of the repository's sessions over the period, without linking to tasks`,
  );
  for (const line of periodTable(
    args.periods.map(([a, z]) => periodSummary(sessions, prs, a, z, args.gap)),
  ))
    console.log(line);
}

// ----------------------------------------------------------------------------
// The flow's use: what of its commands and references the agent calls (#845)
// ----------------------------------------------------------------------------

/**
 * A use of the flow in a transcript: [time, agent, id, kind, what, detail]. agent — as on a record (Rec); id
 * — the tool call's id and the use's number in it: a resumed session copies the history, a use counts once. `call` and
 * `help` (with --help or -h) — a flow script's call: the script and its command words; `read` — a reference read: its
 * key (`github/reference.md`, `docs/testing.md`) and the file ("" — the Skill tool); `bypass` — a bypass of a flow
 * command by the guard hook's list: its label and the repository the call names ("" — none, the session's own).
 */
export type Use = [
  ts: number,
  agent: number,
  id: string,
  kind: "call" | "help" | "read" | "bypass",
  what: string,
  detail: string,
];

/** A session's uses of the flow — its top level and its subagents; spans — [agent, first, last] of their tool calls. */
export interface UsageSession {
  file: string;
  cwds: string[];
  spans: [number, number, number][];
  uses: Use[];
}

/** A simple command's words: split by blanks outside quotes, the quotes removed. */
function shellWords(seg: string): string[] {
  const out: string[] = [];
  let cur: string | null = null;
  let quote = "";
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i]!;
    if (quote) {
      if (c === quote) quote = "";
      else
        cur =
          (cur ?? "") +
          (c === "\\" && quote === '"' && i + 1 < seg.length ? seg[++i]! : c);
    } else if (c === "'" || c === '"') {
      quote = c;
      cur ??= "";
    } else if (c === " " || c === "\t") {
      if (cur !== null) out.push(cur);
      cur = null;
    } else
      cur = (cur ?? "") + (c === "\\" && i + 1 < seg.length ? seg[++i]! : c);
  }
  if (cur !== null) out.push(cur);
  return out;
}

// a flow skill's script by its path (the machine's copy, a clone, a project's package) and the installer `elves`
const FLOW_SCRIPT_RE = new RegExp(
  String.raw`(?:^|\/)skills\/(?:${SKILL_DIR})\/scripts\/([\w.-]+)\.(?:ts|sh)$`,
);
const INSTALLER_RE =
  /^(?:elves|@miroshnik\/elves(?:@[\w.-]+)?|github:miroshnik\/elves(?:#[\w./-]+)?)$|(?:^|\/)(?:bin\/elves\.ts|\.bin\/elves)$/;
const SCRIPT_RUNNERS = new Set([
  "bun",
  "bunx",
  "node",
  "tsx",
  "bash",
  "sh",
  "zsh",
]);
const COMMAND_WORD = /^[a-z][a-z0-9-]*$/;

/**
 * A flow script's call in a simple command: the script (`github`, `ci-wait`, the installer — `elves`), its command words
 * up to the first argument (at most three), by their names now, and whether it asks for --help; otherwise null.
 */
function flowCall(
  seg: string,
): { script: string; words: string; help: boolean } | null {
  const w = shellWords(seg);
  let i = 0;
  if (SCRIPT_RUNNERS.has(path.basename(w[0] ?? "")))
    for (i = 1; i < w.length && w[i]!.startsWith("-"); i++);
  const at = w[i] ?? "";
  const script =
    FLOW_SCRIPT_RE.exec(at)?.[1] ?? (INSTALLER_RE.test(at) ? "elves" : null);
  if (!script) return null;
  const rest = w.slice(i + 1);
  const words: string[] = [];
  for (const x of rest) {
    if (words.length === 3 || !COMMAND_WORD.test(x)) break;
    words.push(x);
  }
  return {
    script: nameNow(script),
    words: nameNow(words.join(" ")),
    help: rest.includes("--help") || rest.includes("-h"),
  };
}

/** The guard hook's rules (BYPASSES): command words and the label in the report — with the flag that makes a bypass. */
const BYPASS_RULES = BYPASSES.map((b) => {
  const words = (/^Bash\((.+?)(?: \*)?\)$/.exec(b.rule)?.[1] ?? "")
    .split(" ")
    .filter(Boolean);
  return {
    b,
    words,
    label: [...words, ...(b.when ? [b.when[0]!] : [])].join(" "),
  };
});

/**
 * A bypass of a flow command in a simple command — by the guard hook's list (`github hook guard`, one list for both):
 * its label and the repository the call names by `--repo`, `-R` or an issue URL ("" — none); otherwise null.
 */
function bypassCall(seg: string): { rule: string; repo: string } | null {
  const w = shellWords(seg);
  for (const { b, words, label } of BYPASS_RULES) {
    if (
      w.length < words.length ||
      words.some((x, k) => (k ? w[k] : path.basename(w[k]!)) !== x)
    )
      continue;
    let repo = "";
    const flags: string[] = [];
    const args = w.slice(words.length);
    for (let k = 0; k < args.length; k++) {
      const a = args[k]!;
      const url =
        /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/(?:issues|pull)\/\d+/i.exec(
          a,
        );
      if (url) repo = url[1]!;
      if (!a.startsWith("-") || a === "-") continue;
      const long = a.startsWith("--");
      const name = long ? a.split("=")[0]! : a.slice(0, 2);
      if (name !== "--repo" && name !== "-R") {
        flags.push(name);
        continue;
      }
      // a value in the same word: `--repo=o/r`, `-Ro/r`, `-R=o/r`
      const inline = long
        ? a.includes("=")
          ? a.slice(a.indexOf("=") + 1)
          : undefined
        : a.length > 2
          ? a.slice(2).replace(/^=/, "")
          : undefined;
      repo = (inline ?? args[++k] ?? "")
        .replace(/^(?:https?:\/\/)?github\.com\//i, "")
        .replace(/(?:\.git)?\/?$/, "");
    }
    if (b.when && !flags.some((f) => b.when!.includes(f))) continue;
    if (b.only && flags.some((f) => !b.only!.includes(f))) continue;
    return { rule: label, repo };
  }
  return null;
}

const SHELL_READERS = new Set([
  "cat",
  "head",
  "tail",
  "sed",
  "less",
  "more",
  "bat",
  "nl",
]);
const SKILL_REF_RE = new RegExp(
  String.raw`\/skills\/(${SKILL_DIR})\/([^/]+\.md)$`,
);
const elvesRoots = new Map<string, boolean>();

/** A directory whose `docs/` are Elves': the machine's (`~/.claude/skills/elves`), the package, a clone or its worktree. */
function elvesRoot(dir: string): boolean {
  if (dir.endsWith("/elves")) return true;
  const root = dir.replace(/\/\.claude\/worktrees\/[^/]+$/, "");
  if (!elvesRoots.has(root))
    elvesRoots.set(
      root,
      existsSync(path.join(root, "skills", "ci-wait", "SKILL.md")),
    );
  return elvesRoots.get(root)!;
}

/** The flow's reference a file is: `<skill>/<file>.md` of a flow skill, `docs/<file>.md` of Elves; otherwise null. */
function flowRef(file: string): string | null {
  const skill = SKILL_REF_RE.exec(file);
  if (skill) return `${nameNow(skill[1]!)}/${skill[2]}`;
  const doc = /^(.*)\/docs\/([^/]+\.md)$/.exec(file);
  return doc && elvesRoot(doc[1]!) ? `docs/${doc[2]}` : null;
}

/** A shell word as a file: `~` and `$HOME` — the home directory, a relative one — from the record's directory. */
const shellPath = (word: string, cwd: string) =>
  path.resolve(
    cwd || "/",
    word.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, os.homedir()),
  );

/** The flow's uses in one tool call: flow commands and bypasses in its shell command, reference reads. */
function usesOf(
  name: string,
  input: Any,
  cwd: string,
): [Use[3], string, string][] {
  const out: [Use[3], string, string][] = [];
  if (name === "Bash" && typeof input.command === "string") {
    for (const seg of commandSegments(input.command)) {
      const call = flowCall(seg);
      if (call)
        out.push([call.help ? "help" : "call", call.script, call.words]);
      const bypass = bypassCall(seg);
      if (bypass) out.push(["bypass", bypass.rule, bypass.repo]);
      const w = shellWords(seg);
      if (!SHELL_READERS.has(w[0] ?? "")) continue;
      for (const a of w.slice(1)) {
        const file =
          a.startsWith("-") || !a.endsWith(".md") ? null : shellPath(a, cwd);
        const ref = file ? flowRef(file) : null;
        if (ref) out.push(["read", ref, file!]);
      }
    }
  } else if (name === "Read" && typeof input.file_path === "string") {
    const ref = flowRef(input.file_path);
    if (ref) out.push(["read", ref, input.file_path]);
  } else if (name === "Skill") {
    // the Elves plugin's skill is `elves:<name>` (#860), a skill link of a previous version — `<name>`
    const skill = nameNow(String(input.skill).replace(/^elves:/, ""));
    if (FLOW_SKILLS.includes(skill))
      out.push(["read", `${skill}/SKILL.md`, ""]);
  }
  return out;
}

/** One transcript's uses into the session's: only records with tool calls are parsed. */
function scanUsageFile(file: string, agent: number, into: UsageSession): void {
  let first = Infinity;
  let last = -Infinity;
  for (const raw of linesOf(file)) {
    if (!raw.includes('"tool_use"')) continue;
    let r: Any;
    try {
      r = JSON.parse(raw);
    } catch {
      continue;
    }
    const ts =
      r?.type === "assistant" && Array.isArray(r.message?.content)
        ? parseTs(r.timestamp)
        : null;
    if (ts === null) continue;
    const cwd = typeof r.cwd === "string" ? r.cwd : "";
    if (cwd && !into.cwds.includes(cwd)) into.cwds.push(cwd);
    for (const b of r.message.content) {
      if (b?.type !== "tool_use") continue;
      first = Math.min(first, ts);
      last = Math.max(last, ts);
      const uses = usesOf(
        String(b.name ?? ""),
        b.input && typeof b.input === "object" ? b.input : {},
        cwd,
      );
      uses.forEach(([kind, what, detail], k) =>
        into.uses.push([ts, agent, `${b.id ?? ts}:${k}`, kind, what, detail]),
      );
    }
  }
  if (first <= last) into.spans.push([agent, first, last]);
}

/** A session's uses of the flow: its top-level transcript and its subagents' (agent k — the k-th, as in parseSessionFile). */
export function scanUsage(file: string): UsageSession {
  const s: UsageSession = { file, cwds: [], spans: [], uses: [] };
  scanUsageFile(file, 0, s);
  for (const [k, sf] of subagentFiles(file).entries()) {
    try {
      scanUsageFile(sf, k + 1, s);
    } catch {
      continue;
    }
  }
  return s;
}

/** The flow's commands and references: what the report counts and, without a call, names a candidate for removal. */
export interface Universe {
  /** A script's commands from its --help overview; [""] — a script without commands, only arguments. */
  commands: Record<string, string[]>;
  /** References: `<skill>/<file>.md` of the flow's skills, `docs/<file>.md` of Elves. */
  refs: string[];
  /**
   * The references that are Claude Code's path-scoped rules (`ruleRefs`): they load with their files, without a read in
   * the transcript, so a month without reads doesn't make them candidates.
   */
  rules?: string[];
}

/**
 * Elves' `docs/<file>.md` with a `paths:` list in the frontmatter — the ones `install -g` links into `~/.claude/rules`
 * (`pathRules` in bin/elves.ts reads the same frontmatter; this is its mirror: actuals doesn't import the installer).
 */
export function ruleRefs(docs: string): string[] {
  return mdIn(docs)
    .filter((f) => {
      try {
        return /^---\n(?:[^\n]*\n)*?paths:\n[ \t]+-/.test(
          readFileSync(path.join(docs, f), "utf8"),
        );
      } catch {
        return false;
      }
    })
    .map((f) => `docs/${f}`);
}

/** The skills' directory next to this script: a clone's, the package's or the machine's plugin's. */
const SKILLS_DIR = path.resolve(import.meta.dir, "../..");

/** A script's commands in its --help overview: the words after its name up to the first argument (scripts#cli-help). */
function overviewCommands(name: string, overview: string): string[] {
  const re = new RegExp(
    String.raw`^ {2}(?:bun --no-env-file \S*\/)?${reEscape(name)}((?: [a-z][a-z0-9-]*)+)(?= |$)`,
    "gm",
  );
  return [...new Set([...overview.matchAll(re)].map((m) => m[1]!.trim()))];
}

const mdIn = (dir: string) => {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".md"))
      .sort();
  } catch {
    return [];
  }
};

/**
 * The flow next to this script: each flow script's commands from its --help — offline and without writes (standard
 * scripts#cli-help), so a new command is in the report without a change here; the installer's commands of a skill
 * (`elves task-env up`) are the skill's. References — the md files of the flow's skills and of Elves `docs/`, next
 * to `skills/`.
 */
function flowUniverse(skillsDir = SKILLS_DIR): Universe {
  const root = path.dirname(skillsDir);
  const scripts: [string, string][] = [];
  for (const skill of FLOW_SKILLS) {
    const dir = path.join(skillsDir, skill, "scripts");
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const fn of names) {
      const file = path.join(dir, fn);
      try {
        if (
          statSync(file).isFile() &&
          readFileSync(file, "utf8").startsWith("#!")
        )
          scripts.push([fn.replace(/\.(?:ts|sh)$/, ""), file]);
      } catch {
        continue;
      }
    }
  }
  if (existsSync(path.join(root, "bin", "elves.ts")))
    scripts.push(["elves", path.join(root, "bin", "elves.ts")]);
  const names = new Set(scripts.map(([n]) => n));
  const commands: Record<string, string[]> = {};
  for (const [name, file] of scripts) {
    const opts = { encoding: "utf8", timeout: 30_000 } as const;
    const r = file.endsWith(".sh")
      ? spawnSync("bash", [file, "--help"], opts)
      : spawnSync(process.execPath, ["--no-env-file", file, "--help"], opts);
    const cmds = overviewCommands(name, r.stdout ?? "").filter(
      (c) => !(name === "elves" && names.has(c.split(" ")[0]!)),
    );
    commands[name] = cmds.length ? cmds : [""];
  }
  const docs = [path.join(root, "docs"), path.join(root, "elves", "docs")].find(
    (d) => existsSync(d),
  );
  const refs = [
    ...FLOW_SKILLS.flatMap((s) =>
      mdIn(path.join(skillsDir, s)).map((f) => `${s}/${f}`),
    ),
    ...(docs ? mdIn(docs).map((f) => `docs/${f}`) : []),
  ];
  return { commands, refs, rules: docs ? ruleRefs(docs) : [] };
}

/** A command's calls: in all, of them in subagents and with --help. */
export interface UsageRow {
  calls: number;
  sub: number;
  help: number;
}

/** The flow's use over the period [since, until). */
export interface Usage {
  since: number;
  until: number;
  sessions: number; // sessions with tool calls in the period
  agents: number; // of their subagents
  calls: Record<string, UsageRow>; // by command: `github task show`, a script without commands — `slot`
  unknown: string[]; // called commands a script's --help doesn't name
  total: number; // calls of the flow's commands
  help: number; // of them with --help
  reads: Record<string, number>; // reads by reference
  bypasses: Record<string, number>; // bypasses by the guard hook's rule
  idle: string[]; // commands without a call — candidates for removal
  unread: string[]; // references without a read — candidates too
}

/** A session for the report: its repository and the repository's directories (its working tree). */
export interface UsageInput {
  session: UsageSession;
  repo: string | null;
  paths: string[];
}

/** A call's command in the universe; a skill's command through the installer (`elves task-env up`) — the skill's. */
function commandKey(
  script: string,
  words: string,
  u: Universe,
): { key: string; known: boolean } {
  let s = script;
  let ws = words ? words.split(" ") : [];
  if (s === "elves" && ws[0] && u.commands[ws[0]])
    [s, ws] = [ws[0], ws.slice(1)];
  const cmds = u.commands[s];
  if (!cmds) return { key: [s, ...ws].join(" "), known: true }; // a script the universe doesn't have: nothing to check against
  const line = `${ws.join(" ")} `;
  const hit = cmds
    .filter((c) => c && line.startsWith(`${c} `))
    .sort((a, b) => b.length - a.length)[0];
  if (hit) return { key: `${s} ${hit}`, known: true };
  // the script itself: one without commands (the words are its arguments) or its overview
  if (cmds.includes("") || !ws.length) return { key: s, known: true };
  // a group of commands (`github task --help`) — the words start some command
  return {
    key: [s, ...ws].join(" "),
    known: cmds.some((c) => `${c} `.startsWith(line)),
  };
}

/**
 * The flow's use over [since, until): calls of the flow's commands — sessions and their subagents, a resumed session's
 * copied history once — of them --help, reference reads (a file of the session's own working tree — its repository's
 * directories but `node_modules` — is its work, not a reference), bypasses (a call naming another repository isn't one),
 * and the commands and references without a call.
 */
export function usageSummary(
  sessions: UsageInput[],
  u: Universe,
  since: number,
  until: number,
): Usage {
  const res: Usage = {
    since,
    until,
    sessions: 0,
    agents: 0,
    calls: {},
    unknown: [],
    total: 0,
    help: 0,
    reads: {},
    bypasses: {},
    idle: [],
    unread: [],
  };
  const seen = new Set<string>();
  const unknown = new Set<string>();
  const own = (file: string, paths: string[]) =>
    !!file &&
    !file.includes("/node_modules/") &&
    paths.some(
      (p) => file === p || file.startsWith(p.replace(/\/+$/, "") + "/"),
    );
  const add = (m: Record<string, number>, k: string) =>
    (m[k] = (m[k] ?? 0) + 1);
  for (const { session: s, repo, paths } of sessions) {
    const spans = s.spans.filter(([, a, z]) => a < until && z >= since);
    if (spans.length) res.sessions++;
    res.agents += spans.filter(([agent]) => agent > 0).length;
    for (const [ts, agent, id, kind, what, detail] of s.uses) {
      if (ts < since || ts >= until || seen.has(id)) continue;
      seen.add(id);
      if (kind === "call" || kind === "help") {
        const { key, known } = commandKey(what, detail, u);
        const row = (res.calls[key] ??= { calls: 0, sub: 0, help: 0 });
        row.calls++;
        res.total++;
        if (agent > 0) row.sub++;
        if (kind === "help") {
          row.help++;
          res.help++;
        }
        if (!known) unknown.add(key);
      } else if (kind === "read") {
        if (!own(detail, paths)) add(res.reads, what);
      } else if (!detail || detail.toLowerCase() === repo?.toLowerCase())
        add(res.bypasses, what);
    }
  }
  for (const [s, cmds] of Object.entries(u.commands))
    for (const c of cmds)
      if (!res.calls[c ? `${s} ${c}` : s]) res.idle.push(c ? `${s} ${c}` : s);
  res.idle.sort();
  res.unread = u.refs
    .filter((r) => !res.reads[r] && !u.rules?.includes(r))
    .sort();
  res.unknown = [...unknown].sort();
  return res;
}

/** A table: the first column left-aligned, the numbers right-aligned; no rows — «none». */
function usageRows(head: string[], rows: string[][]): string[] {
  const widths = head.map((_, i) =>
    Math.max(...[head, ...rows].map((r) => r[i]!.length)),
  );
  const fmt = (r: string[]) =>
    r
      .map((x, i) => (i ? pad(x, widths[i]!, true) : pad(x, widths[0]!)))
      .join("  ")
      .trimEnd();
  return [fmt(head), ...(rows.length ? rows.map(fmt) : ["  none"])];
}

/** The mark of a called command the script's --help doesn't name: removed or mistyped. */
const NOT_IN_HELP = " (not in --help)";
const USAGE_NOTE =
  "A command only a hook or CI calls (github hook guard, test-shard) has no calls in transcripts; a reference with paths: loads as a Claude Code rule, without a read, and isn't listed. A candidate gets a removal task or a «keep, because …» line in its decision's md.";

/** The report: the commands by calls, the --help share, reads, bypasses and the candidates for removal. */
export function usageTable(u: Usage, title: string): string[] {
  const day = (t: number) => fmtLocal(t).slice(0, 10);
  const days = Math.round((u.until - u.since) / 86400);
  const byCount = <T>(m: Record<string, T>, n: (v: T) => number) =>
    Object.entries(m).sort(
      (a, b) => n(b[1]) - n(a[1]) || a[0].localeCompare(b[0]),
    );
  const unknown = new Set(u.unknown);
  const out = [
    `== ${title}: the flow's use over ${days} ${plural(days, "day", "days")} (${day(u.since)} … ${day(u.until)}) — ${u.sessions} ${plural(u.sessions, "session", "sessions")}, ${u.agents} ${plural(u.agents, "subagent", "subagents")} with tool calls`,
    "",
  ];
  const calls = byCount(u.calls, (r) => r.calls).map(([k, r]) => [
    `  ${k}${unknown.has(k) ? NOT_IN_HELP : ""}`,
    String(r.calls),
    String(r.sub),
    String(r.help),
  ]);
  out.push(
    ...usageRows(
      ["Calls of the flow's commands", "calls", "in subagents", "--help"],
      calls,
    ),
  );
  out.push(
    `--help: ${u.help} of ${u.total} ${plural(u.total, "call", "calls")} (${u.total ? Math.round((u.help / u.total) * 100) : 0} %)`,
    "",
  );
  out.push(
    ...usageRows(
      [
        "Reads of the flow's references — Read, a shell read, the Skill tool",
        "reads",
      ],
      byCount(u.reads, (n) => n).map(([k, n]) => [`  ${k}`, String(n)]),
    ),
    "",
  );
  out.push(
    ...usageRows(
      ["Bypasses of the flow's commands — the guard hook's list", "calls"],
      byCount(u.bypasses, (n) => n).map(([k, n]) => [`  ${k}`, String(n)]),
    ),
    "",
  );
  out.push(
    "Candidates for removal — nothing called or read them over the period:",
    `  commands: ${u.idle.join(", ") || "—"}`,
    `  references: ${u.unread.join(", ") || "—"}`,
    USAGE_NOTE,
  );
  return out;
}

/** The cache of transcripts' uses (by mtime); a change of the bypass list — a reparse. */
const USAGE_CACHE_V = 1;

/** The transcripts' uses: a transcript not changed since the period's start has no records in it and isn't read. */
function loadUsage(files: string[], since: number): UsageSession[] {
  const file = path.join(CACHE_DIR, "usage.json");
  const sig = `${USAGE_CACHE_V}:${JSON.stringify(BYPASS_RULES.map((r) => [r.label, r.b.only ?? []]))}`;
  const cache = loadJson<{
    sig?: string;
    files?: Record<string, UsageSession & { mtime: number }>;
  }>(file, {});
  const files_ = cache.sig === sig ? { ...cache.files } : {};
  let changed = cache.sig !== sig;
  const out: UsageSession[] = [];
  for (const f of files) {
    let mtime: number;
    try {
      mtime = sessionMtime(f);
    } catch {
      continue;
    }
    if (mtime < since) continue;
    let s = files_[f];
    if (!s || !sameMtime(s.mtime, mtime)) {
      try {
        s = { ...scanUsage(f), mtime };
      } catch (e) {
        console.error(`skipped ${f}: ${(e as Error).message}`);
        continue;
      }
      files_[f] = s;
      changed = true;
    }
    out.push(s);
  }
  for (const f of Object.keys(files_))
    if (!existsSync(f)) {
      delete files_[f];
      changed = true;
    }
  if (changed) saveJson(file, { sig, files: files_ });
  return out;
}

interface UsageArgs {
  repo?: string;
  all: boolean;
  since: string;
}

/**
 * The flow's use in the repository's sessions — its directories and the sessions pinned to its tasks — or in all of the
 * registry's. Only transcripts: the repository is taken from the registry, GitHub only for a former name of it.
 */
function cmdUsage(args: UsageArgs): void {
  if (args.all && args.repo)
    throw new ActualsError("pass --repo or --all-repos, not both");
  const registry = loadRegistry();
  const since = parseWhen(args.since);
  const until = nowTs();
  const named = (full: string) =>
    Object.keys(registry).find((k) => k.toLowerCase() === full.toLowerCase());
  const pathsOf = (full: string) => registry[full]?.paths ?? [];
  let repos: string[];
  if (args.all) repos = Object.keys(registry).filter((k) => pathsOf(k).length);
  else {
    const given = resolveRepo(args.repo);
    const full = named(given) ?? named(canonicalRepo(given)) ?? given;
    if (!pathsOf(full).length)
      throw new ActualsError(
        `no local paths for ${full} in ${REGISTRY_PATH} — nowhere to look for transcripts`,
      );
    repos = [full];
  }
  const pins = loadPins();
  const pinned = new Map<string, string>(); // a pinned session's transcript → its task's repository
  const files = new Set<string>();
  for (const full of repos) {
    for (const f of transcriptFilesIn(pathsOf(full))) files.add(f);
    for (const f of linkedTranscripts(full, pins)) {
      files.add(f);
      pinned.set(f, full);
    }
  }
  const inputs: UsageInput[] = [];
  for (const s of loadUsage([...files].sort(), since)) {
    const repo =
      pinned.get(s.file) ??
      repos.find((r) => s.cwds.some((c) => cwdMatches(c, pathsOf(r))));
    if (repo) inputs.push({ session: s, repo, paths: pathsOf(repo) });
  }
  const title = args.all ? "all registry repositories" : repos[0]!;
  for (const line of usageTable(
    usageSummary(inputs, flowUniverse(), since, until),
    title,
  ))
    console.log(line);
}

// ----------------------------------------------------------------------------
// CLI
// ----------------------------------------------------------------------------

/**
 * Help — `--help` or `-h` anywhere in the arguments (tests/standards/scripts/cli-help): a command's synopsis (the first
 * paragraph), what it does and examples; `actuals --help` — the synopses of all. The dispatcher takes only the commands from
 * here: a command without help can't be called.
 */
const HELP: Record<string, string> = {
  fact: `actuals fact <N> [--repo o/r] [--write] [--gap 30] [--json]
actuals fact --sweep [--since 90d] [--repo o/r] [--write]
actuals fact --sweep --recompute [--since 90d] [--repo o/r] [--write]

Counts the hours and tokens that a task took, from the transcripts of its sessions. This is the task's actual, and that of
an epic is the sum of its subtasks.
A wait for the user's input is never counted. Any other pause is counted if it isn't longer than --gap minutes, a wait for
CI or checks always.
A session belongs to a task if github task start pinned it to the task. A subagent belongs to it if its assignment names it:
«Task #N», or «Task #N in owner/repo» from another repository's session. A branch, a commit, a PR or the session's name
don't count.

  --json        Prints the actual as JSON.
  --write       Records the actual in a comment on the task and in the board's fields. A repeated call updates the comment
                and keeps the line «+ manually: N h» that a person wrote. If the task has no sessions, the comment says so.
                A recorded actual stays, with a «kept» line, if fewer sessions are found than it was counted from: the
                transcripts of the others are gone. github task close runs the command with this flag.
  --sweep       Goes over the closed tasks of the period that have no actual yet; without --write it only prints them.
  --recompute   With --sweep: goes over the actuals already recorded and their epics. It keeps an actual by the same rule
                as --write.

Exit codes: 0 — done, 1 — an error, or some actuals weren't written: a «not written» line has the command to retry, 2 — an
unknown option.

Examples:
  actuals fact 42
  actuals fact --sweep --since 90d --write
  actuals fact --sweep --recompute --since 365d --write`,
  period: `actuals period --since DATE [--until DATE] [--since DATE [--until DATE]] [--repo o/r] [--gap 30]

Sums up all sessions of the repository over a period, or compares two periods. It prints the hours, the tokens, the turns by
kind (work, the flow's overhead, tools of the Claude Code app, checks) and the cache rewrites after a pause, as totals and
per PR merged in the period. Agent hours are the sum over the sessions; machine hours count sessions that ran at the same
time once. A second --since starts the second period. The first --until ends the first period, wherever it stands, and the
second one the second; a period without it ends now. DATE is YYYY-MM-DD (local midnight), an ISO time, or an age such as
90d.
Exit codes: 0 — printed, 1 — an error, 2 — an unknown option.

Examples:
  actuals period --since 2026-09-01
  actuals period --since 2026-08-01 --until 2026-09-01 --since 2026-09-01`,
  usage: `actuals usage [--since 30d] [--repo o/r | --all-repos]

Counts how often sessions and their subagents used the flow over a period. It lists the calls of the flow's commands and how
many of them were --help, the reads of its references (the md files of the skills and docs/) and the bypasses that the guard
hook knows. Commands and references that nobody used are listed as candidates for removal. Only transcripts are read, and
nothing is written.
A repository's own files don't count as references, and a bypass that the hook denied counts as a bypass.

  --all-repos   Takes the sessions of every repository the flow knows on this machine.

Exit codes: 0 — printed, 1 — an error, 2 — an unknown option.

Examples:
  actuals usage
  actuals usage --since 30d --all-repos`,
};

/** `actuals --help`: what the script is and each command in a line. */
const OVERVIEW = [
  "actuals — how much time and tokens tasks took, by the transcripts of Claude Code sessions on this machine",
  "",
  ...Object.values(HELP).map(overviewEntry),
  "",
  "actuals <command> --help — options, exit codes and examples",
].join("\n");

/** The help the arguments ask for (`--help`, `-h`): of the command they start with, otherwise the overview; none — undefined. */
function helpOf(argv: string[]): string | undefined {
  if (!argv.some((a) => a === "--help" || a === "-h")) return undefined;
  const words = `${argv.join(" ")} `;
  const cmd = Object.keys(HELP).find((c) => words.startsWith(`${c} `));
  return cmd ? HELP[cmd] : OVERVIEW;
}

function intArg(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  if (!/^-?\d+$/.test(v))
    throw new ActualsError(`${name}: expected an integer, got «${v}»`);
  return parseInt(v, 10);
}

/** The flow doesn't run in a Claude Code cloud session (#837): one line, before help and arguments. */
const CLOUD_REFUSAL =
  "the flow doesn't support Claude Code cloud sessions (CLAUDE_CODE_REMOTE=true) — run it in a local session";

export function main(argv: string[]): number {
  if (process.env.CLAUDE_CODE_REMOTE === "true")
    return (console.error(CLOUD_REFUSAL), 2);
  const cmd = argv[0];
  const rest = argv.slice(1);
  const help = helpOf(argv);
  if (help) return (console.log(help), 0);
  try {
    if (!cmd) return (console.log(OVERVIEW), 2);
    if (!Object.hasOwn(HELP, cmd))
      throw new ActualsError(
        `unknown command «${cmd}»; expected ${Object.keys(HELP).join(", ")} (actuals --help)`,
      );
    dropFormerCaches();
    if (cmd === "fact") {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          repo: { type: "string" },
          write: { type: "boolean", default: false },
          gap: { type: "string", default: "30" },
          json: { type: "boolean", default: false },
          sweep: { type: "boolean", default: false },
          since: { type: "string", default: "90d" },
          recompute: { type: "boolean", default: false },
        },
      });
      if (positionals.length > 1)
        throw new ActualsError(
          `extra arguments: ${positionals.slice(1).join(" ")}`,
        );
      return cmdFact({
        number: intArg(positionals[0], "issue number"),
        repo: values.repo,
        write: values.write,
        gap: intArg(values.gap, "--gap")!,
        json: values.json,
        sweep: values.sweep,
        since: values.since,
        recompute: values.recompute,
      });
    }
    if (cmd === "period") {
      const { values } = parseArgs({
        args: rest,
        options: {
          repo: { type: "string" },
          since: { type: "string", multiple: true },
          until: { type: "string", multiple: true },
          gap: { type: "string", default: "30" },
        },
      });
      const gap = intArg(values.gap, "--gap")!;
      if (gap < 1)
        throw new ActualsError(`--gap must be ≥ 1 minute, got ${gap}`);
      cmdPeriod({
        repo: values.repo,
        periods: parsePeriods(values.since ?? [], values.until ?? []),
        gap,
      });
      return 0;
    }
    if (cmd === "usage") {
      const { values } = parseArgs({
        args: rest,
        options: {
          repo: { type: "string" },
          "all-repos": { type: "boolean", default: false },
          since: { type: "string", default: "30d" },
        },
      });
      cmdUsage({
        repo: values.repo,
        all: values["all-repos"],
        since: values.since,
      });
      return 0;
    }
    throw new ActualsError(`command «${cmd}» has help but no handler`);
  } catch (e) {
    // gh in the sandbox (#868): one line with this very call to run outside it, not gh's TLS error
    if (e instanceof SandboxRefusal)
      return (
        console.error(sandboxLine(e, readyCommand(import.meta.path, argv))),
        2
      );
    if (e instanceof ActualsError) die(e.message);
    if (
      e &&
      typeof e === "object" &&
      (e as Any).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION"
    )
      die((e as Error).message, 2);
    throw e;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
