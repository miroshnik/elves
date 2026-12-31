#!/usr/bin/env bun
/**
 * ci-last-green — the newest green run of this repository with an unexpired artifact of a name, for CI shards (the
 * `spec` job's artifact — durations of the last green run): the run id goes to stdout, `gh run download` downloads the
 * artifact from it. Without waiting: a run in progress isn't green yet, the previous green one does. In Actions
 * (`GITHUB_RUN_ID`) — green by the start of the current run's first attempt: every shard of the run gets one answer
 * whenever it reaches the step, a re-run of failed shards too. None — code 0, stdout empty, the reason in stderr: the
 * shards are split by count.
 *
 *   bun ci-last-green.ts --artifact <name>
 *
 * Codes: 0 — found or none, 2 — a call error (arguments, gh; gh in the Claude Code sandbox — one line with the whole
 * command to run outside it, #868).
 * Runs under Bun, no dependencies but the github skill's command line; needs `gh` with a token (in Actions — `GH_TOKEN`,
 * `actions: read`).
 */

import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

import {
  readyCommand,
  SandboxRefusal,
  sandboxLine,
  sandboxRefusal,
} from "../../github/scripts/command.ts";

const USAGE = "ci-last-green --artifact <name>";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

Prints the id of the newest green CI run of this repository that still has an artifact of the given name.
CI shards download that artifact with gh run download to learn how long each test file took. The command doesn't wait for a
run in progress. In GitHub Actions all shards of a run get the same answer: only runs that were green when the first attempt
of the current run started are considered.
If there is no such run, stdout is empty and stderr has the reason.
Exit codes: 0 — found, or there is none, 2 — a wrong call, or gh failed.

Examples:
  ci-last-green --artifact test-reports`;

interface Artifact {
  name: string;
  expired: boolean;
  created_at: string;
  workflow_run: {
    id: number;
    repository_id: number;
    head_repository_id: number;
  } | null;
}

/** A run (`runs/<id>` — its latest attempt) or one attempt of it (`runs/<id>/attempts/<k>`). */
interface Run {
  id: number;
  status: string;
  conclusion: string | null;
  html_url: string;
  run_attempt?: number;
  run_started_at?: string;
  /** a completed attempt isn't updated any more: its finish */
  updated_at?: string;
}

class Fail extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

function api<T>(endpoint: string): T {
  try {
    return JSON.parse(
      execFileSync("gh", ["api", endpoint], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ) as T;
  } catch (e) {
    const stderr = (e as { stderr?: string }).stderr?.trim();
    const refusal = sandboxRefusal(stderr ?? "");
    if (refusal) throw refusal;
    throw new Fail(
      `gh api ${endpoint}: ${stderr || (e as Error).message.split("\n")[0]}`,
      2,
    );
  }
}

const time = (iso: string | undefined): number => Date.parse(iso ?? "");

/**
 * Ids of the runs with a live artifact, newest upload first. Only this repository's runs count: a PR run from a fork can
 * upload an artifact with any name too. `before` — only artifacts uploaded by then: a run finished by a moment uploaded
 * its artifact before it. The API lists artifacts by id, descending, not by upload time — the two differ by tens of
 * minutes, so they are sorted by `created_at` here. A page of 100: the id order strays from time by minutes, not by a
 * page, and newer artifacts keep coming while a run lasts — an older source stays on it.
 */
function runIds(artifact: string, before?: number): number[] {
  const { artifacts } = api<{ artifacts: Artifact[] }>(
    `repos/{owner}/{repo}/actions/artifacts?name=${encodeURIComponent(artifact)}&per_page=100`,
  );
  const own = artifacts
    .filter(
      (a) =>
        !a.expired &&
        a.workflow_run &&
        a.workflow_run.head_repository_id === a.workflow_run.repository_id &&
        !(time(a.created_at) > (before ?? Infinity)),
    )
    .sort((a, b) => time(b.created_at) - time(a.created_at));
  // a rerun uploads the artifact again under the same run id: the run counts by its newest upload
  return [...new Set(own.map((a) => a.workflow_run!.id))];
}

/** The outcome — a separate request for the run: the artifact is uploaded mid-run and doesn't prove a green outcome. */
const runOf = (id: number): Run =>
  api<Run>(`repos/{owner}/{repo}/actions/runs/${id}`);

/** The moment the shards' source is fixed at and the run it belongs to. */
interface Anchor {
  run: string;
  at: number;
  iso: string;
}

/**
 * The start of the current run's first attempt (`GITHUB_RUN_ID` in Actions). The newest green run "now" depends on when
 * a shard reaches the step: a run that finished between two shards' requests gave them different layouts, and files ran
 * in two shards or in none. By a fixed moment every shard gets one answer. The first attempt, not the current one: a
 * re-run of failed jobs keeps the passed shards of the first attempt with their layout. Outside Actions — none.
 */
function anchor(): Anchor | null {
  const run = process.env.GITHUB_RUN_ID;
  if (!run) return null;
  const first = api<Run>(`repos/{owner}/{repo}/actions/runs/${run}/attempts/1`);
  const at = time(first.run_started_at);
  if (Number.isNaN(at))
    throw new Fail(`run ${run}: attempt 1 has no run_started_at`, 2);
  return { run, at, iso: first.run_started_at! };
}

/**
 * The run as it was at `at`: its latest attempt started by then. A re-run of the run started later doesn't change the
 * answer — the previous attempts are asked; null — the run started later.
 */
function asOf(id: number, at: number): Run | null {
  let run = runOf(id);
  for (let k = (run.run_attempt ?? 1) - 1; time(run.run_started_at) > at; k--) {
    if (k < 1) return null;
    run = api<Run>(`repos/{owner}/{repo}/actions/runs/${id}/attempts/${k}`);
  }
  return run;
}

/** Green by the moment `at` (none — now): succeeded and finished by then, a later finish counts as unfinished. */
const greenBy = (run: Run, at?: number): boolean =>
  run.status === "completed" &&
  run.conclusion === "success" &&
  !(at !== undefined && time(run.updated_at) > at);

/** The run's state for the "no green run" line: its outcome, or status, and whether it finished after the moment. */
function stateOf(run: Run, at?: number): string {
  const late =
    at !== undefined && run.status === "completed" && time(run.updated_at) > at;
  return `${run.id} ${run.conclusion ?? run.status}${late ? " (finished later)" : ""} ${run.html_url}`;
}

/**
 * The newest green run with the artifact: runs are asked newest first, up to the first green one. In Actions — as of the
 * start of the current run (`anchor`).
 */
function latest(artifact: string): number {
  const by = anchor();
  const at = by?.at;
  const when = by ? ` before run ${by.run} started (${by.iso})` : "";
  const asked: string[] = [];
  for (const id of runIds(artifact, at)) {
    const run = at === undefined ? runOf(id) : asOf(id, at);
    if (!run) {
      asked.push(`${id} started later`);
      continue;
    }
    if (greenBy(run, at)) {
      console.error(
        `ci-last-green: artifact ${artifact}: run ${run.id} succeeded${when} — ${run.html_url}`,
      );
      process.stdout.write(`${run.id}\n`);
      return 0;
    }
    asked.push(stateOf(run, at));
  }
  const why = asked.length ? asked.join(", ") : `no artifact ${artifact}`;
  console.error(
    `ci-last-green: artifact ${artifact}: no green run${when} — ${why}`,
  );
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  try {
    let opts;
    try {
      opts = parseArgs({
        args: argv,
        options: {
          artifact: { type: "string" },
          help: { type: "boolean", short: "h", default: false },
        },
      });
    } catch (e) {
      throw new Fail(`${(e as Error).message}\n${USAGE}`, 2);
    }
    const v = opts.values;
    if (v.help) return (console.log(HELP), 0);
    if (!v.artifact)
      throw new Fail(`--artifact <name> is required\n${USAGE}`, 2);
    return latest(v.artifact);
  } catch (e) {
    // gh in the sandbox (#868): one line with this very call to run outside it, not gh's TLS error
    if (e instanceof SandboxRefusal)
      return (
        console.error(sandboxLine(e, readyCommand(import.meta.path, argv))),
        2
      );
    console.error(`ci-last-green: ${(e as Error).message}`);
    return e instanceof Fail ? e.code : 2;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
