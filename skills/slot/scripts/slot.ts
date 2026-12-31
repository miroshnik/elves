#!/usr/bin/env bun
/**
 * slot — a queue for heavy runs on the machine (the slot skill): a command goes when one of the machine's slots is free,
 * the rest wait in arrival order and print whom they wait for. Parallel agent sessions ran the full check at once, each
 * runner on all cores, and the runs hit timeouts (tests/capabilities/slot/queue).
 *
 * A slot is a ticket file `<time>-<pid>` in `slots/` of the personal configuration directory: the name sets the order, the
 * PID tells whether the owner is alive. A dead process, even one killed without cleanup, has its ticket ignored and removed
 * by the first one to see it: there are no locks to remove by hand. The command gets ELVES_SLOT_CPUS: all slots together
 * take half of the cores. How many slots — machine.json of the personal configuration, otherwise by the cores (#779).
 *
 * An agent's sandbox doesn't let the configuration be written: the ticket goes to `elves/slots` of the temp directory
 * (Claude Code's sandbox gives all sessions of the user one TMPDIR), and the queue is read from all places at once — runs
 * inside and outside the sandbox wait for each other. No place takes the ticket — one warning line and the command runs
 * without the queue.
 *
 * The queue counts only its own runs, while parallel sessions' dev servers, builds, Docker VMs and e2e browsers load the
 * machine past it: a run at the head of the queue also waits while the machine's load average is at the limit per core,
 * at most the wait limit — then it goes and says at its start and end that the machine is overloaded, so its timeouts
 * read as load, not as a defect (#778).
 *
 * No queue in CI (the machine is given to the run) and inside a slot (ELVES_SLOT): a script that calls another script
 * through the queue would otherwise wait for itself.
 *
 * A package.json script takes its slot with `--for <shell PID>` (the project's shim `.agents/slot.sh` runs `elves slot
 * --for $$`): the ticket carries the script's shell, not this process, and the queue variables are printed for the shell
 * to export — the command runs as a plain command of the script, visible to tools that read package.json (knip).
 *
 * Every run in the queue leaves a record in the run log `runs.jsonl` next to its ticket's `slots/`: the wait, the
 * duration, the load, the free memory and the neighbors (tests/capabilities/slot/runs); `--log` sums it up, `--measure`
 * runs one command by 1…N copies at once — how many slots the machine holds.
 *
 * What the run left running when it ended — a server a test started and didn't stop — is stopped with a line about it
 * (leftovers.ts, tests/capabilities/slot/leftovers): the run's processes carry its ticket in ELVES_SLOT. A script's shell
 * does it by the EXIT trap `--for` prints, so the script ends with nothing left and the line in its output; the detached
 * process that writes the run log repeats it for a shell that was killed and ran no trap.
 *
 * Runs under Bun (`bun slot.ts`). A project runs it from its package as `elves slot` (bin/elves.ts imports `main` and
 * `HELP`): the queue starts only when this file is the entry point.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { groupOf, leftLines, stopLeft, unmarked } from "./leftovers.ts";

/**
 * `--help`, `-h` as the first argument — the rest go to the command (tests/standards/scripts/cli-help): synopsis, what, examples;
 * `elves slot` prints it under its name.
 */
export const HELP = `slot '<command>' [arguments…]
slot --for <PID>
slot --capacity
slot --log
slot --measure '<command>' [copies]

Runs a heavy command when one of the machine's slots is free, so that parallel sessions don't overload the machine.
The command is run by sh with the arguments added at its end. While other runs hold all slots, it waits in the order of
arrival. It gets its share of the cores in ELVES_SLOT_CPUS; all slots together take half of the cores. In CI and inside a
slot the command runs at once.

  --for        Takes a slot for a script of package.json, whose shell has this PID, until that shell exits. It prints the
               variables for the shell to export. The project's shim calls it: ". .agents/slot.sh && <command>".
  --capacity   Prints as JSON how many slots, cores per slot and dispatcher's executors the machine has, and where each
               number comes from.
  --log        Sums up the last runs: the median and the 90th percentile of the wait and of the duration, by the number of
               neighbors and by the load per core. For the free memory at the start of a run it prints the median and the
               10th percentile. Memory that holds cached files counts as free. Runs recorded without the free memory are
               left out of these two numbers. The runs are kept in runs.jsonl next to the queue's slots/.
  --measure    Finds how many slots the machine holds: runs the command by 1, 2, … copies at once (up to 4 by default) and
               names the most copies at which a run takes at most 1.5 times as long as alone. Use an idle machine.

~/.config/elves/machine.json sets the numbers: {"slots": N, "executors": M}. Without it they come from the cores
and the memory. The run that is next also waits while the load average per core is at the limit, {"load": 1, "loadWait":
300} by default; after loadWait seconds it starts anyway and says that the machine is overloaded. ELVES_SLOT_LOAD replaces
the load limit.
When the run ends, processes that it left running are stopped and named; one that moved to its own process group is only
named. For a script of package.json an EXIT trap does this (slot --stop-left <ticket>).
Exit codes: the command's own; 0 — with an option, 1 — with --measure, if a copy failed, 2 — a wrong call.

Examples:
  slot 'bun test'
  slot 'bun test' tests/standards
  slot --capacity
  slot --log
  slot --measure 'bun run typecheck' 4
`;

/** The machine's capacity: heavy runs at once, runner workers per slot, the dispatcher's background executors. */
export interface Capacity {
  slots: number;
  cpus: number;
  executors: number;
  /** Where slots and executors come from: `machine.json` or the machine's cores and memory. */
  from: { slots: string; executors: string };
  /** A value of machine.json that isn't a positive integer — its default goes instead. */
  warnings: string[];
}

/**
 * The capacity by the machine's cores and memory (bytes) and machine.json's values. Slots — one per 8 cores, never fewer
 * than two: `lint` and `typecheck` are mostly single-threaded, and two runs by a quarter of the cores pass the queue
 * faster than one by half (tests/capabilities/slot/queue.md). All slots together get half of the cores, the other half
 * is for the human, the app and the agents. Executors — one per 4 cores and per 8 GB, the smaller: each brings its task
 * stack and dev server, and memory runs out before the cores do. machine.json replaces either (#779).
 */
export function capacity(
  cores: number,
  memory: number,
  config: Record<string, unknown> = {},
): Capacity {
  const warnings: string[] = [];
  const given = (key: "slots" | "executors") => {
    const v = config[key];
    if (v === undefined) return undefined;
    if (Number.isInteger(v) && (v as number) > 0) return v as number;
    warnings.push(
      `machine.json: ${key} must be a positive integer, got ${JSON.stringify(v)} — the default goes`,
    );
    return undefined;
  };
  const gb = Math.floor(memory / 2 ** 30);
  const slots = given("slots");
  const executors = given("executors");
  const s = slots ?? Math.max(2, Math.floor(cores / 8));
  return {
    slots: s,
    cpus: Math.max(1, Math.floor(cores / 2 / s)),
    executors:
      executors ??
      Math.max(1, Math.min(Math.floor(cores / 4), Math.floor(gb / 8))),
    from: {
      slots: slots ? "machine.json" : `${cores} cores`,
      executors: executors ? "machine.json" : `${cores} cores, ${gb} GB`,
    },
    warnings,
  };
}

/** machine.json of the personal configuration directory: no file — `{}`, a file that isn't a JSON object — `{}` and why. */
function machineConfig(env: Record<string, string | undefined>): {
  config: Record<string, unknown>;
  broken: string;
} {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(path.join(configDir(env), "machine.json"), "utf8"),
    );
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return { config: parsed as Record<string, unknown>, broken: "" };
    return { config: {}, broken: "not a JSON object" };
  } catch (e) {
    return {
      config: {},
      broken:
        (e as NodeJS.ErrnoException).code === "ENOENT"
          ? ""
          : (e as Error).message,
    };
  }
}

/**
 * This machine's capacity: machine.json of the personal configuration directory; no file — the defaults, a file that isn't a JSON object — a warning and the defaults.
 */
export function machineCapacity(
  env: Record<string, string | undefined> = process.env,
): Capacity {
  const { config, broken } = machineConfig(env);
  const c = capacity(os.availableParallelism(), os.totalmem(), config);
  return broken
    ? {
        ...c,
        warnings: [`machine.json: ${broken} — the defaults go`, ...c.warnings],
      }
    : c;
}

/** When the machine counts as overloaded for a heavy run and how long a run waits for its load to drop. */
export interface LoadLimit {
  /** The load average (1 min) per core at which the machine is overloaded. */
  perCore: number;
  /** How long a run at the head of the queue waits for the load to drop, ms; past it the run goes anyway. */
  wait: number;
  /** A value that isn't a non-negative number — its default goes instead. */
  warnings: string[];
}

/**
 * The load limit by machine.json's `load` and `loadWait` and the ELVES_SLOT_LOAD variable, which replaces `load` for a
 * run. A load of 1 per core — every core has a runnable process: the queue's own slots take half of the cores, so at
 * the limit the other half is taken from outside the queue. 300 s — longer than a project's full check usually goes,
 * shorter than an agent's tool timeout (10 min), which would cut off a run that never started (#778).
 */
export function loadLimit(
  config: Record<string, unknown> = {},
  env: Record<string, string | undefined> = {},
): LoadLimit {
  const warnings: string[] = [];
  const given = (from: string, v: unknown, integer: boolean) => {
    if (v === undefined || v === "") return undefined;
    const n = typeof v === "string" ? Number(v) : v;
    if (
      typeof n === "number" &&
      Number.isFinite(n) &&
      n >= 0 &&
      (!integer || Number.isInteger(n))
    )
      return n;
    warnings.push(
      `${from} must be a non-negative ${integer ? "integer" : "number"}, got ${JSON.stringify(v)} — the default goes`,
    );
    return undefined;
  };
  const perCore =
    given("ELVES_SLOT_LOAD", env.ELVES_SLOT_LOAD, false) ??
    given("machine.json: load", config.load, false) ??
    1;
  const wait = given("machine.json: loadWait", config.loadWait, true) ?? 300;
  return { perCore, wait: wait * 1000, warnings };
}

/** This machine's load limit, machine.json read anew: the owner may raise the limit while a run waits. */
const machineLoadLimit = () =>
  loadLimit(machineConfig(process.env).config, process.env);

/** The machine's load now against the limit: the load average for a minute (Windows has none — 0) and the cores. */
function machineLoad(limit: LoadLimit) {
  const cores = os.availableParallelism();
  const load = os.loadavg()[0]!;
  return {
    over: load >= limit.perCore * cores,
    text: `load ${load.toFixed(1)} on ${cores} cores, the limit ${+(limit.perCore * cores).toFixed(1)} (${limit.perCore} per core)`,
  };
}

/** The line of the end of a run admitted on an overloaded machine: the machine's load then. */
const endLine = () =>
  `slot: the machine's load at the end of the run — ${machineLoad(machineLoadLimit()).text}\n`;
/** How often a waiting process looks at the queue, ms: a directory of a few files is read in microseconds. */
const POLL = 250;
/**
 * Pause before confirming "I am among the first SLOTS", ms: the ticket time is taken before the file is written, and a
 * ticket with an earlier time may not have reached the disk yet when the queue was read.
 */
const SETTLE = 50;
/** A waiting process reminds whom it waits for once per this many ms, even if the queue hasn't moved. */
const REMIND = 60_000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

interface Ticket {
  name: string;
  cwd?: string;
  cmd?: string;
  since?: number;
}

/** An argument for sh: a plain word as is, anything else in single quotes. */
const quote = (s: string) =>
  /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;

/** Whether the process is alive: signal 0 only checks; EPERM — alive, but someone else's. */
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The personal configuration directory — the same expression in all scripts (tests/standards/scripts/config-dir). */
const configDir = (env: Record<string, string | undefined>) =>
  env.ELVES_CONFIG_DIR || path.join(os.homedir(), ".config", "elves");

/**
 * Where tickets live, in the order a ticket is written: the personal configuration, then the temp directory — an agent's
 * sandbox doesn't let the configuration be written, while its TMPDIR is shared by the sandbox's sessions; Claude Code
 * passes its sandbox's temp directory as CLAUDE_TMPDIR outside the sandbox too, so runs outside wait for runs inside.
 */
function places() {
  const config = configDir(process.env);
  const temps = [os.tmpdir(), process.env.CLAUDE_TMPDIR].filter(
    (d): d is string => !!d,
  );
  return [
    ...new Set(
      [config, ...temps.map((d) => path.join(d, "elves"))].map((d) =>
        path.join(path.resolve(d), "slots"),
      ),
    ),
  ];
}

/** Live tickets of all places in arrival order; tickets of dead processes are removed where the directory can be written. */
function queue(dirs: string[]): Ticket[] {
  const out: Ticket[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue; // no one has queued here yet
    }
    for (const name of names) {
      const pid = Number(/^\d+-(\d+)$/.exec(name)?.[1]);
      if (!pid) continue;
      if (!alive(pid)) {
        try {
          rmSync(path.join(dir, name), { force: true });
        } catch {
          /* a sandbox can't write here: the ticket just doesn't count, a run outside the sandbox removes it */
        }
        continue;
      }
      let info = {};
      try {
        info = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
      } catch {
        /* the ticket was just created and is still empty */
      }
      out.push({ ...info, name });
    }
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

const duration = (ms: number) =>
  ms < 60_000
    ? `${Math.round(ms / 1000)} s`
    : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;

/** A path under the home directory — from `~`. */
function tilde(p: string) {
  const home = os.homedir();
  return p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

/** Who holds the slot: the directory, the command and how long it has been running. */
function holder(t: Ticket) {
  const cwd = t.cwd ? tilde(t.cwd) : "?";
  const cmd = (t.cmd ?? "?").replace(/\s+/g, " ");
  return `${cwd}: ${cmd.length > 80 ? cmd.slice(0, 79) + "…" : cmd}${t.since ? ` (${duration(Date.now() - t.since)})` : ""}`;
}

/**
 * The command of the package.json script that sourced the shim, for whoever waits for its slot: bun run gives the
 * script's text in npm_lifecycle_script — without the shim's prefix (`. .agents/slot.sh &&`, a copy's slot.sh of an
 * earlier install) it is the command; otherwise the script's name.
 */
function scriptCommand() {
  const text = process.env.npm_lifecycle_script;
  return text
    ? text.replace(/^\.\s+\S*slot\.sh\s*&&\s*/, "")
    : process.env.npm_lifecycle_event;
}

/** Stops what a run left: its processes carry its ticket in their environment; the lines about it. */
const leftOf = (ticket: string, group?: number) =>
  leftLines("slot", stopLeft([`ELVES_SLOT=${ticket}`], group));

/** The command through sh with the environment on top of our own; signals go to it. Exit code — its code, killed by a signal — 128 + number. */
function run(command: string, env: Record<string, string>) {
  return new Promise<number>((resolve) => {
    const child = spawn(command, {
      shell: true,
      stdio: "inherit",
      env: { ...process.env, ...env },
    });
    for (const s of SIGNALS) process.on(s, () => child.kill(s));
    child.on("error", (e) => {
      process.stderr.write(`slot: ${e.message}\n`);
      resolve(127);
    });
    child.on("exit", (code, signal) =>
      resolve(code ?? 128 + (signal ? os.constants.signals[signal] : 0)),
    );
  });
}

/** A run of the log: what the queue and the machine were like when it got its slot, and how long it went. */
export interface RunRecord {
  /** When it got its slot, ms since the epoch. */
  at: number;
  /** In the queue, ms. */
  wait: number;
  /** In its slot, ms: the command — or the script's shell, held with --for. */
  ms: number;
  /** Other runs in slots when it got its own. */
  neighbors: number;
  /** Runs waiting in the queue when it got its slot. */
  queued: number;
  slots: number;
  cores: number;
  /** Load average over a minute at the start and at the end. */
  load: [number, number];
  /** Memory available at the start, a share of all; the system didn't tell — none. */
  available?: number;
  cmd: string;
  cwd: string;
  /** The command's exit code; a script's shell (--for) runs the command itself — none. */
  code?: number;
}

/** The run log keeps the newest runs: past this size the older half goes — a few thousand runs remain. */
const LOG_LIMIT = 1 << 20;
/** The run log of a place — next to its `slots/`. */
const logOf = (slots: string) => path.join(path.dirname(slots), "runs.jsonl");
const load1 = () => Math.round((os.loadavg()[0] ?? 0) * 100) / 100;

/** The page size and the pages macOS gives to a new process: the empty ones, the file cache and the purgeable ones. */
const macPages = () =>
  execFileSync(
    "/usr/sbin/sysctl",
    [
      "-n",
      "hw.pagesize",
      "vm.page_free_count",
      "vm.page_pageable_external_count",
      "vm.page_purgeable_count",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );

/**
 * The memory a new process can take, a share of all. `os.freemem()` is that on Linux (MemAvailable), but on macOS it
 * counts only the empty pages: the system fills them with the file cache, so a few percent are left on a machine with
 * plenty of memory. The system didn't tell — undefined.
 */
export function availableMemory(
  platform: string = process.platform,
  pages: () => string = macPages,
): number | undefined {
  if (platform !== "darwin") return os.freemem() / os.totalmem();
  try {
    const [size, free, files, purgeable] = pages()
      .trim()
      .split("\n")
      .map(Number);
    const share = (size! * (free! + files! + purgeable!)) / os.totalmem();
    return Number.isFinite(share) ? share : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Appends a run to the log; past `limit` bytes the older half of the runs goes. Two runs trimming at once may lose a
 * record — the log is a trace for a summary, not an account; a place that refuses doesn't fail the command.
 */
export function record(file: string, run: RunRecord, limit = LOG_LIMIT) {
  try {
    appendFileSync(file, `${JSON.stringify(run)}\n`);
    if (statSync(file).size <= limit) return;
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    writeFileSync(
      file,
      `${lines.slice(Math.floor(lines.length / 2)).join("\n")}\n`,
    );
  } catch {
    /* no log is no reason not to run */
  }
}

/**
 * The end of a script's run (--for): the script's shell runs the command itself, and `slot` exits with the slot taken —
 * a detached process waits for the shell to exit and writes the run; a run admitted on an overloaded machine also gets
 * its end line, on the script's stderr.
 */
export async function finish(
  shell: number,
  file: string,
  start: Omit<RunRecord, "ms" | "load"> & { load: number },
  overloaded: boolean,
  ticket: string,
) {
  // the shell's process group, while there is a shell to ask
  let group: number | undefined;
  try {
    group = groupOf(shell);
  } catch {
    /* the sweep says why */
  }
  while (alive(shell)) await new Promise((r) => setTimeout(r, POLL));
  record(file, {
    ...start,
    ms: Date.now() - start.at,
    load: [start.load, load1()],
  });
  // a killed shell ran no trap: what it left is stopped here
  const left = leftOf(ticket, group ?? shell);
  if (overloaded) process.stderr.write([...left, endLine()].join("\n"));
}

/** Runs of all places' logs, oldest first; a broken line is skipped. */
function readRuns(dirs: string[]): RunRecord[] {
  const runs: RunRecord[] = [];
  for (const dir of dirs) {
    let text: string;
    try {
      text = readFileSync(logOf(dir), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      try {
        const r = JSON.parse(line);
        if (typeof r?.wait === "number" && typeof r?.ms === "number")
          runs.push(r);
      } catch {
        /* an empty or cut line */
      }
    }
  }
  return runs.sort((a, b) => a.at - b.at);
}

/** The p-th percentile by the nearest rank. */
const percentile = (xs: number[], p: number) =>
  [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(p * xs.length) - 1)] ?? 0;
/** A time for a table: tenths of a second under 10 s. */
const seconds = (ms: number) =>
  ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : duration(ms);
const percent = (share: number) => `${Math.round(share * 100)}%`;
/** Load per core at the start — bands of a quarter: where the duration breaks. */
const BANDS = ["< 0.25", "0.25–0.5", "0.5–0.75", "0.75–1", "≥ 1"];
const band = (r: RunRecord) =>
  BANDS[Math.min(4, Math.floor((r.load[0] / r.cores) * 4))] ?? "≥ 1";

/**
 * The log's summary: the median and the 90th percentile of the wait and the duration by the number of neighbors and by
 * the load per core at the start — where the wait or the duration breaks, there the machine's limit is. The memory
 * available at the start — the median and the 10th percentile: little of it is the bad end; a run recorded without it
 * isn't counted there.
 */
export function summarize(runs: RunRecord[]): string {
  if (!runs.length)
    return "slot: the run log is empty — no runs through the queue yet\n";
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const head = [
    "runs",
    "wait p50",
    "wait p90",
    "run p50",
    "run p90",
    "free mem p50",
    "free mem p10",
  ];
  const table = (title: string, groups: [string, RunRecord[]][]) => {
    const rows = [
      [title, ...head],
      ...groups.map(([k, g]) => {
        const wait = g.map((r) => r.wait);
        const ms = g.map((r) => r.ms);
        const memory = g
          .map((r) => r.available)
          .filter((a) => typeof a === "number");
        const free = (p: number) =>
          memory.length ? percent(percentile(memory, p)) : "—";
        return [
          k,
          String(g.length),
          seconds(percentile(wait, 0.5)),
          seconds(percentile(wait, 0.9)),
          seconds(percentile(ms, 0.5)),
          seconds(percentile(ms, 0.9)),
          free(0.5),
          free(0.1),
        ];
      }),
    ];
    const width = head.map((_, i) =>
      Math.max(...rows.map((r) => (r[i + 1] ?? "").length)),
    );
    const first = Math.max(...rows.map((r) => (r[0] ?? "").length));
    return rows
      .map((r) =>
        [
          (r[0] ?? "").padEnd(first),
          ...r.slice(1).map((c, i) => c.padStart(width[i] ?? 0)),
        ].join("  "),
      )
      .join("\n");
  };
  const by = <K>(key: (r: RunRecord) => K) => {
    const m = new Map<K, RunRecord[]>();
    for (const r of runs) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
    return m;
  };
  const neighbors = [...by((r) => r.neighbors)]
    .sort(([a], [b]) => a - b)
    .map(([k, g]) => [String(k), g] as [string, RunRecord[]]);
  const loads = by(band);
  const last = runs.at(-1)!;
  return [
    `slot: ${runs.length} runs ${day(runs[0]!.at)} — ${day(last.at)}; now ${last.slots} slots, ${last.cores} cores`,
    "",
    table("neighbors", neighbors),
    "",
    table(
      "load/core",
      BANDS.filter((b) => loads.has(b)).map((b) => [b, loads.get(b)!]),
    ),
    "",
  ].join("\n");
}

/** One run's time grows by more than this share over a run alone — the machine is past its slots. */
const GROWTH = 1.5;

/** Slots by the measurement: `times[k - 1]` — one run's time with k copies at once; the most copies before it grows by half. */
export function recommend(times: number[]): number {
  let k = 1;
  const [alone = 0] = times;
  while (k < times.length && (times[k] ?? Infinity) <= alone * GROWTH) k++;
  return k;
}

/** The command once, its output kept for a failure; the time, ms. */
function timed(command: string, env: Record<string, string>) {
  return new Promise<{ code: number; ms: number; out: string }>((resolve) => {
    const t0 = Date.now();
    let out = "";
    const child = spawn(command, {
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    const keep = (d: Buffer) => (out = (out + d).slice(-2000));
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (e) =>
      resolve({ code: 127, ms: Date.now() - t0, out: e.message }),
    );
    child.on("close", (code) =>
      resolve({ code: code ?? 1, ms: Date.now() - t0, out }),
    );
  });
}

/** --measure: the command by 1…copies at once, each with its share of half of the cores — as in that many slots. */
async function measure(command: string, copies: number): Promise<number> {
  const cores = os.availableParallelism();
  const busy = queue(places()).length;
  if (busy)
    process.stderr.write(
      `slot: ${busy} runs in the queue now — the measurement counts them as the machine's load\n`,
    );
  const times: number[] = [];
  for (let k = 1; k <= copies; k++) {
    const cpus = Math.max(1, Math.floor(cores / 2 / k));
    const before = load1();
    const runs = await Promise.all(
      Array.from({ length: k }, () =>
        timed(command, {
          ELVES_SLOT: "measure",
          ELVES_SLOT_CPUS: String(cpus),
        }),
      ),
    );
    const failed = runs.find((r) => r.code !== 0);
    if (failed)
      return (
        process.stderr.write(
          `slot: a copy failed with code ${failed.code} — nothing to measure:\n${failed.out}\n`,
        ),
        1
      );
    const mean = runs.reduce((s, r) => s + r.ms, 0) / k;
    times.push(mean);
    process.stdout.write(
      `${k} at once: ${seconds(mean)} per run, ${cpus} cores each, load ${before} → ${load1()}\n`,
    );
  }
  const k = recommend(times);
  process.stdout.write(
    `slots: ${k} — the most copies before one run's time grows by half; machine.json: {"slots": ${k}}\n`,
  );
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [first, ...rest] = argv;
  if (first === "-h" || first === "--help")
    return (process.stdout.write(HELP), 0);
  if (!first) return (process.stderr.write(HELP), 2);
  if (first === "--capacity")
    return (process.stdout.write(`${JSON.stringify(machineCapacity())}\n`), 0);
  if (first === "--log") {
    if (rest.length)
      return (
        process.stderr.write(
          `slot: --log takes no arguments, got ${rest.join(" ")}\n${HELP}`,
        ),
        2
      );
    return (process.stdout.write(summarize(readRuns(places()))), 0);
  }
  if (first === "--measure") {
    const copies = rest[1] === undefined ? 4 : Number(rest[1]);
    if (
      !rest[0] ||
      rest.length > 2 ||
      !Number.isInteger(copies) ||
      copies < 1
    ) {
      return (
        process.stderr.write(
          `slot: --measure takes a command and the number of copies, got ${rest.join(" ") || "nothing"}\n${HELP}`,
        ),
        2
      );
    }
    return measure(rest[0], copies);
  }
  // --for: the slot is the shell's — it holds the ticket, gets the variables and runs the command itself
  const shell = first === "--for" ? Number(rest[0]) : 0;
  if (
    first === "--for" &&
    !(rest.length === 1 && Number.isInteger(shell) && shell > 0 && alive(shell))
  ) {
    return (
      process.stderr.write(
        `slot: --for takes the PID of a running shell, got ${rest.join(" ") || "nothing"}\n${HELP}`,
      ),
      2
    );
  }
  // the script's EXIT trap: this process is in the shell's process group
  if (first === "--stop-left") {
    if (rest.length !== 1)
      return (
        process.stderr.write(
          `slot: --stop-left takes the run's ticket, got ${rest.join(" ") || "nothing"}\n${HELP}`,
        ),
        2
      );
    for (const l of leftOf(rest[0]!)) process.stderr.write(`${l}\n`);
    return 0;
  }
  const command = [first, ...rest.map(quote)].join(" ");
  // without the queue the command goes at once; a script's shell has nothing to export
  const free = () => (shell ? 0 : run(command, {}));
  const ci = process.env.CI && !/^(0|false)$/i.test(process.env.CI);
  if (ci || process.env.ELVES_SLOT) return free();

  const { slots: SLOTS, cpus: CPUS, warnings } = machineCapacity();
  const cmd = shell ? (scriptCommand() ?? "?") : command;
  for (const w of warnings) process.stderr.write(`slot: ${w}\n`);
  const dirs = places();
  const name = `${String(Date.now()).padStart(15, "0")}-${shell || process.pid}`;
  let file = "";
  const enqueue = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ cwd: process.cwd(), cmd, since: Date.now() }),
    );
  };
  const refused: string[] = [];
  for (const dir of dirs) {
    file = path.join(dir, name);
    try {
      enqueue();
      break;
    } catch (e) {
      refused.push(
        `${tilde(dir)} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`,
      );
      file = "";
    }
  }
  if (!file) {
    process.stderr.write(
      `slot: running without the queue — no place takes the ticket: ${refused.join(", ")}\n`,
    );
    return free();
  }
  // the shell's ticket stays when we exit with its slot: the queue removes it when the shell is gone
  let held = false;
  const drop = () => {
    if (!held) rmSync(file, { force: true });
  };
  process.on("exit", drop);
  // while waiting, a signal removes the ticket and exits; in a slot, signals go to the command (run)
  const quit = (s: NodeJS.Signals) => (
    drop(),
    process.exit(128 + os.constants.signals[s])
  );
  for (const s of SIGNALS) process.on(s, quit);

  const t0 = Date.now();
  let confirmed = false;
  let told = "";
  let toldAt = 0;
  let neighbors: number;
  let queued: number;
  /** Since when the run stands at a free slot on an overloaded machine; the start line of a run admitted past the wait limit. */
  let loadSince = 0;
  let overloaded = "";
  const warned = new Set<string>();
  for (;;) {
    // the shell is gone while waiting (killed) — its ticket would be put back forever
    if (shell && !alive(shell)) return 1;
    let q = queue(dirs);
    let i = q.findIndex((t) => t.name === name);
    if (i < 0) {
      enqueue(); // the ticket was removed from outside (the directory cleaned by hand) — the same place in the queue
      q = queue(dirs);
      i = q.findIndex((t) => t.name === name);
    }
    if (i >= 0 && i < SLOTS) {
      [neighbors, queued] = [
        Math.min(q.length, SLOTS) - 1,
        Math.max(0, q.length - SLOTS),
      ];
      if (!confirmed) {
        confirmed = true;
        await new Promise((r) => setTimeout(r, SETTLE));
        continue;
      }
      // a free slot — and the machine's load from outside the queue
      const limit = machineLoadLimit();
      for (const w of limit.warnings)
        if (!warned.has(w)) {
          warned.add(w);
          process.stderr.write(`slot: ${w}\n`);
        }
      const load = machineLoad(limit);
      if (!load.over) break;
      loadSince ||= Date.now();
      const waited = Date.now() - loadSince;
      if (waited >= limit.wait) {
        overloaded = `slot: the machine is overloaded — ${load.text}; the run goes after ${duration(waited)} of waiting for the load: its timeouts are the machine's load, not a defect of the tests or the code\n`;
        break;
      }
      if (told !== "load" || Date.now() - toldAt >= REMIND) {
        process.stderr.write(
          `slot: waiting for the machine load — ${load.text}; the run goes when it drops, at most in ${duration(limit.wait - waited)}\n`,
        );
        [told, toldAt] = ["load", Date.now()];
      }
      await new Promise((r) => setTimeout(r, POLL));
      continue;
    }
    confirmed = false;
    const holders = q.slice(0, SLOTS);
    const who = holders.map((t) => t.name).join(" ");
    if (who !== told || Date.now() - toldAt >= REMIND) {
      const ahead = i - SLOTS;
      process.stderr.write(
        `slot: waiting for the machine queue — running ${holders.map(holder).join("; ")}${ahead ? `; ${ahead} more ahead` : ""}\n`,
      );
      [told, toldAt] = [who, Date.now()];
    }
    await new Promise((r) => setTimeout(r, POLL));
  }
  for (const s of SIGNALS) process.off(s, quit);
  if (told) process.stderr.write(`slot: waited ${duration(Date.now() - t0)}\n`);
  if (overloaded) process.stderr.write(overloaded);
  const env = { ELVES_SLOT: name, ELVES_SLOT_CPUS: String(CPUS) };
  const at = Date.now();
  const available = availableMemory();
  const start = {
    at,
    wait: at - t0,
    neighbors,
    queued,
    slots: SLOTS,
    cores: os.availableParallelism(),
    load: load1(),
    ...(available !== undefined && {
      available: Math.round(available * 100) / 100,
    }),
    cmd,
    cwd: process.cwd(),
  };
  const log = logOf(path.dirname(file));
  if (shell) {
    held = true;
    // an overloaded run's end line goes to the script's stderr; its stdout the shim reads to its end — never held
    const self = fileURLToPath(import.meta.url);
    const end = `import(${JSON.stringify(self)}).then((m) => m.finish(${shell}, ${JSON.stringify(log)}, ${JSON.stringify(start)}, ${!!overloaded}, ${JSON.stringify(name)}))`;
    spawn(process.execPath, ["--no-env-file", "-e", end], {
      detached: true,
      stdio: ["ignore", "ignore", overloaded ? "inherit" : "ignore"],
      env: unmarked(process.env),
    }).unref();
    const trap = [process.execPath, "--no-env-file", self, "--stop-left", name]
      .map(quote)
      .join(" ");
    process.stdout.write(
      `export ${Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")}\ntrap ${quote(trap)} EXIT\n`,
    );
    return 0;
  }
  const code = await run(command, env);
  drop();
  record(log, {
    ...start,
    ms: Date.now() - at,
    load: [start.load, load1()],
    code,
  });
  for (const l of leftOf(name)) process.stderr.write(`${l}\n`);
  if (overloaded) process.stderr.write(endLine());
  return code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
