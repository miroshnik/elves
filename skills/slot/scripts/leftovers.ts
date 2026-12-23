/**
 * leftovers — what a run left behind (tests/capabilities/slot/leftovers): a server a test started and didn't stop lives
 * on with parent 1, keeps its memory and its port. `slot`, `precommit`, `spec-red` and `spec-break` call `stopLeft` at
 * the end of their run, however it ended: SIGTERM, then SIGKILL to whoever stayed.
 *
 * Whose a process is, its environment tells: a run gives its command a mark — a variable with a value of this run only
 * (`ELVES_SLOT=<ticket>`, `ELVES_RUN=<id>`), every process below inherits it, and a dead parent doesn't take it away.
 * Neither the parent (1 by then) nor the process group tells it: a package.json script shares its group with its
 * neighbors — `precommit` runs four at once. So a process of another run, or one that lived before this one, can't be
 * taken for the run's.
 *
 * Only a process that stayed in the run's process group is stopped. One that left it by itself (`detached`, setsid) may be a
 * daemon others already use — an ssh master, gpg-agent, a build daemon: it is named with the command that stops it.
 *
 * The process table: Linux — /proc; macOS — libproc by bun:ffi: an agent's sandbox refuses `ps` (setuid) and allows
 * this. bun:ffi needs the JIT — without it, `ps`. macOS hides the environment of the system's own binaries (/bin/sh,
 * /bin/sleep): such a process counts as the run's while its parent is.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

/** A process of this user, zombies aside. */
export interface Proc {
  pid: number;
  ppid: number;
  /** Its process group. */
  pgid: number;
  /** When it started, in the units of its source: with the pid — the process itself, not the next one with its pid. */
  start: string;
  /** Its arguments, for a human. */
  command: string;
  /** Its working directory, a removed one too; not known — empty. */
  cwd: string;
  /** `NAME=value` is in its environment as it was at the start. A question, not the environment itself: that holds secrets. */
  has: (variable: string) => boolean;
}

/** What a run left: the processes that were stopped and the ones that run on in process groups of their own. */
export interface Left {
  stopped: Proc[];
  away: Proc[];
  /** Why the processes couldn't be read: nothing is checked then. */
  unread?: string;
}

/** The variable of the runs that take no slot; `slot` marks its run by the ticket in ELVES_SLOT. */
const RUN = "ELVES_RUN";
/** A process that is exiting on its own — a server its test has just stopped — gets this long before it counts as left, ms. */
const SETTLE = 1000;
/** From SIGTERM to SIGKILL, ms. */
const GRACE = 3000;
/** How long a killed process may take to go, ms: past it the kernel holds it, not us. */
const GONE = 1000;
/** How often the table is read while waiting, ms. */
const STEP = 50;
/** Processes named in a line; the rest are counted. */
const SHOWN = 5;

const among = (list: string, separator: string) => (variable: string) =>
  list.includes(`${separator}${variable}${separator}`);
const spaced = (s: string) => s.replace(/[\0\s]+/g, " ").trim();

function linux(): Proc[] {
  const out: Proc[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const read = (file: string) =>
      readFileSync(`/proc/${name}/${file}`, "utf8");
    try {
      // `pid (comm) state ppid pgrp …`: comm may hold spaces and parentheses, the 22nd field is the start time
      const stat = read("stat");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") continue;
      const args = read("cmdline");
      let cwd = "";
      try {
        cwd = readlinkSync(`/proc/${name}/cwd`).replace(/ \(deleted\)$/, "");
      } catch {
        /* no right to see it */
      }
      out.push({
        pid: Number(name),
        ppid: Number(fields[1]),
        pgid: Number(fields[2]),
        start: fields[19]!,
        command: spaced(args),
        cwd,
        has: among(`\0${read("environ")}`, "\0"),
      });
    } catch {
      /* gone meanwhile, or another user's */
    }
  }
  return out;
}

const { i32, u32, u64 } = FFIType;
const pointer = FFIType.ptr;
/** libproc and sysctl of macOS: the numbers are of <sys/proc_info.h> and <sys/sysctl.h>. */
const PROC_PIDTBSDINFO = 3;
const BSDINFO_SIZE = 136;
const PROC_PIDVNODEPATHINFO = 9;
const VNODEPATHINFO_SIZE = 2352;
const [CTL_KERN, KERN_PROCARGS2, SZOMB] = [1, 49, 5];
const ARG_MAX = 1 << 20;

const openLibproc = () =>
  dlopen("/usr/lib/libSystem.B.dylib", {
    proc_listallpids: { args: [pointer, i32], returns: i32 },
    proc_pidinfo: { args: [i32, i32, u64, pointer, i32], returns: i32 },
    sysctl: {
      args: [pointer, u32, pointer, pointer, pointer, u64],
      returns: i32,
    },
  }).symbols;
let libproc: ReturnType<typeof openLibproc> | undefined;

function darwin(): Proc[] {
  const lib = (libproc ??= openLibproc());
  const pids = new Int32Array(1 << 15);
  const count = lib.proc_listallpids(ptr(pids), pids.byteLength);
  if (count <= 0) throw new Error("proc_listallpids gave no processes");
  const bsd = Buffer.alloc(BSDINFO_SIZE);
  const vnode = Buffer.alloc(VNODEPATHINFO_SIZE);
  const args = Buffer.alloc(ARG_MAX);
  const size = new BigUint64Array(1);
  const out: Proc[] = [];
  for (const pid of pids.subarray(0, count)) {
    // another user's process gives nothing
    if (
      lib.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ptr(bsd), BSDINFO_SIZE) !==
        BSDINFO_SIZE ||
      bsd.readUInt32LE(4) === SZOMB
    )
      continue;
    size[0] = BigInt(ARG_MAX);
    const mib = new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]);
    if (lib.sysctl(ptr(mib), 3, ptr(args), ptr(size), null, 0) !== 0) continue;
    // argc, the executable's path, NULs, then the arguments and the environment
    const raw = args.toString("utf8", 4, Number(size[0]));
    const text = `${raw.slice(raw.indexOf("\0")).replace(/^\0+/, "\0")}\0`;
    const argc = args.readInt32LE(0);
    const has =
      lib.proc_pidinfo(
        pid,
        PROC_PIDVNODEPATHINFO,
        0,
        ptr(vnode),
        VNODEPATHINFO_SIZE,
      ) === VNODEPATHINFO_SIZE;
    out.push({
      pid,
      ppid: bsd.readUInt32LE(16),
      pgid: bsd.readUInt32LE(100),
      start: `${bsd.readBigUInt64LE(120)}.${bsd.readBigUInt64LE(128)}`,
      command: spaced(text.slice(1).split("\0").slice(0, argc).join(" ")),
      cwd: has ? vnode.toString("utf8", 152, vnode.indexOf(0, 152)) : "",
      has: among(text, "\0"),
    });
  }
  return out;
}

/** macOS without the JIT: `ps`, with the environment after the arguments in one line. */
function ps(): Proc[] {
  const r = spawnSync(
    "/bin/ps",
    ["-xE", "-ww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="],
    // without the run's environment: `ps` with its mark would find itself among what the run left
    {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: { LC_ALL: "C" },
    },
  );
  if (r.error || r.status !== 0)
    throw new Error(
      `ps: ${r.error?.message ?? (r.stderr.trim() || `code ${r.status}`)}`,
    );
  return r.stdout.split("\n").flatMap((line) => {
    const m =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+((?:\S+\s+){4}\S+)\s(.*)$/.exec(
        line,
      );
    if (!m || m[4]!.startsWith("Z")) return [];
    const text = m[6]!;
    return [
      {
        pid: Number(m[1]),
        ppid: Number(m[2]),
        pgid: Number(m[3]),
        start: m[5]!,
        command: spaced(text.replace(/\s[A-Za-z_]\w*=.*$/, "")),
        cwd: "",
        has: among(` ${text} `, " "),
      },
    ];
  });
}

/** This user's processes; the table can't be read — an error with the reason. Windows has no such table — none. */
export function processes(): Proc[] {
  if (process.platform === "linux") return linux();
  if (process.platform !== "darwin") return [];
  try {
    return darwin();
  } catch (e) {
    try {
      return ps();
    } catch (second) {
      throw new Error(`${(e as Error).message}; ${(second as Error).message}`, {
        cause: e,
      });
    }
  }
}

let runs = 0;
/** A mark of a run that takes no slot: `NAME=value` for `stopLeft` and the variable for the command's environment. */
export function runMark(): { mark: string; env: Record<string, string> } {
  const id = `${Date.now()}-${process.pid}-${++runs}`;
  return { mark: `${RUN}=${id}`, env: { [RUN]: id } };
}

/** The environment of a process that outlives the run on purpose: without the marks of the runs around it. */
export function unmarked(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { [RUN]: _, ...rest } = env;
  return rest;
}

/** The processes with one of the marks and everything below them, without this process and its ancestors. */
function marked(all: Proc[], marks: string[]): Proc[] {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const own = new Set<number>();
  for (
    let p = byPid.get(process.pid);
    p && !own.has(p.pid);
    p = byPid.get(p.ppid)
  )
    own.add(p.pid);
  const found = new Set(all.filter((p) => marks.some(p.has)).map((p) => p.pid));
  for (let grown = true; grown;) {
    grown = false;
    for (const p of all)
      if (!found.has(p.pid) && found.has(p.ppid) && !own.has(p.ppid)) {
        found.add(p.pid);
        grown = true;
      }
  }
  return all.filter((p) => found.has(p.pid) && !own.has(p.pid));
}

/** The process group of a process — by default of this one; no such process — undefined. */
export const groupOf = (pid: number = process.pid): number | undefined =>
  processes().find((p) => p.pid === pid)?.pgid;

/**
 * Stops what the runs with these marks left in the process group `group` (by default — this process's): waits SETTLE
 * for the ones that are exiting, SIGTERM, past GRACE — SIGKILL; one that appears meanwhile is stopped too. Synchronous:
 * a signal handler calls it right before the exit. Nothing left — one reading of the table.
 */
export function stopLeft(marks: string[], group?: number): Left {
  const stopped = new Map<string, Proc>();
  const t0 = Date.now();
  for (;;) {
    let all: Proc[];
    try {
      all = processes();
    } catch (e) {
      return {
        stopped: [...stopped.values()],
        away: [],
        unread: (e as Error).message,
      };
    }
    group ??= all.find((p) => p.pid === process.pid)?.pgid;
    const left = marked(all, marks);
    const stayed = left.filter((p) => p.pgid === group);
    const age = Date.now() - t0;
    if (
      !left.length ||
      (!stayed.length && age >= SETTLE) ||
      age >= SETTLE + GRACE + GONE
    )
      return {
        stopped: [...stopped.values()],
        away: left.filter((p) => p.pgid !== group),
      };
    if (age >= SETTLE)
      for (const p of stayed) {
        const id = `${p.pid} ${p.start}`;
        const kill = age >= SETTLE + GRACE;
        if (stopped.has(id) && !kill) continue;
        stopped.set(id, p);
        try {
          process.kill(p.pid, kill ? "SIGKILL" : "SIGTERM");
        } catch {
          /* exited meanwhile */
        }
      }
    Bun.sleepSync(STEP);
  }
}

const cut = (s: string) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);
/** `123 next start; 124 …; and 3 more` */
export const named = (list: Proc[]) =>
  [
    ...list.slice(0, SHOWN).map((p) => `${p.pid} ${cut(p.command)}`),
    ...(list.length > SHOWN ? [`and ${list.length - SHOWN} more`] : []),
  ].join("; ");

/** What the lines of `leftLines` begin with after the command's name: `leftLinesIn` finds them in a run's output. */
const STOPPED = "stopped what the run left running";
const AWAY = "left running, in a process group of its own";

/** The lines about what a run left, for its command's output: nothing left — none; not checked — why, not silence. */
export const leftLines = (
  by: string,
  { stopped, away, unread }: Left,
): string[] => [
  ...(stopped.length
    ? [
        `${by}: ${STOPPED} — ${named(stopped)}. A test stops what it started in afterAll: bun test doesn't call process.on("exit")`,
      ]
    : []),
  ...(away.length
    ? [
        `${by}: ${AWAY} — ${named(away)}. Not needed — kill ${away.map((p) => p.pid).join(" ")}`,
      ]
    : []),
  ...(unread
    ? [`${by}: what the run left running isn't checked — ${unread}`]
    : []),
];

/** The lines of `leftLines` in a run's output, whichever command printed them. */
export const leftLinesIn = (output: string): string[] =>
  output
    .split("\n")
    .filter(
      (l) =>
        /^[\w-]+: /.test(l) &&
        [STOPPED, AWAY].some((s) => l.includes(`: ${s} — `)),
    );
