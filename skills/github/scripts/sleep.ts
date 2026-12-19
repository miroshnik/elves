/**
 * The machine's sleep during a check (#930): a test that ran across a sleep looks like a defect of the code — Bun counts
 * a test's time by clocks that go on in sleep, and its timer fires when the process runs again: `(fail) … [91451ms]`
 * with «timed out after 20000ms». `elves precommit` and `github pr premerge` ask here when a check failed: macOS keeps
 * the sleeps in `pmset -g log`, and the line names the sleep and its length — the failed tests are the sleep, the next
 * step is the same run. The gate is `sysctl -n kern.waketime` (the last wake, instant): no wake since the check
 * started — no sleep, and the long `pmset -g log` (≈ 1.5 s) isn't read. Another system — neither command answers, no
 * line. Only node: APIs: the spec skill imports it too.
 */
import { spawnSync } from "node:child_process";

/** A subprocess: the command and its arguments → its code and stdout; an external edge, replaced in tests. */
export type SleepRun = (
  cmd: string,
  args: string[],
) => { status: number | null; stdout: string };

const spawnRun: SleepRun = (cmd, args) => {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "" };
};

/** A sleep of the machine: from the `Sleep` event to the next `Wake` or `DarkWake`, ms; the log's times and the reason. */
export interface Sleep {
  from: number;
  to: number;
  since: string;
  until: string;
  reason: string;
}

/** The kinds of `pmset -g log` that end a sleep; `Wake Requests`, `WakeDetails`, `WakeTime` — not these. */
const WAKES = new Set(["Wake", "DarkWake", "Dark Wake"]);

/**
 * The sleeps in `pmset -g log`: a line «2026-12-11 21:34:13 +0100 Sleep<pad>\tEntering Sleep state due to 'Low Power
 * Sleep'…», its kind padded before the tab.
 */
export function sleepsOf(log: string): Sleep[] {
  const out: Sleep[] = [];
  let asleep: { from: number; since: string; reason: string } | null = null;
  for (const line of log.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const m =
      /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d) +(\S.*?)\s*$/.exec(
        line.slice(0, tab),
      );
    if (!m) continue;
    const at = Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`);
    const kind = m[5]!;
    if (kind === "Sleep" && !asleep)
      asleep = {
        from: at,
        since: `${m[1]} ${m[2]}`,
        reason: /due to '([^']+)'/.exec(line)?.[1] ?? "Sleep",
      };
    else if (WAKES.has(kind) && asleep) {
      out.push({ ...asleep, to: at, until: m[2]! });
      asleep = null;
    }
  }
  return out;
}

/** The log's times are to the second: a sleep that began in the check's first second is in its window. */
const SECOND = 1000;

/** The sleeps that overlap the window from `start` to `end`, ms. */
export const sleepsDuring = (start: number, end: number, log: string) =>
  sleepsOf(log).filter((s) => s.from < end && s.to > start - SECOND);

/** `kern.waketime` — «{ sec = 1797235866, usec = 124050 } Mon Dec 14 09:11:06 2026»: the last wake, ms; unread — null. */
function lastWake(run: SleepRun): number | null {
  const r = run("sysctl", ["-n", "kern.waketime"]);
  const sec = r.status === 0 ? /sec = (\d+)/.exec(r.stdout)?.[1] : undefined;
  return sec ? Number(sec) * 1000 : null;
}

/**
 * The line about the machine's sleep during a failed check that ran from `start` to `end` (ms), or null — it didn't
 * sleep, or the system keeps no `pmset -g log`.
 */
export function sleepLine(
  start: number,
  end: number,
  run: SleepRun = spawnRun,
): string | null {
  const wake = lastWake(run);
  if (wake === null || wake < start - SECOND) return null;
  const log = run("pmset", ["-g", "log"]);
  if (log.status !== 0) return null;
  const sleeps = sleepsDuring(start, end, log.stdout);
  if (!sleeps.length) return null;
  const total = Math.round(
    sleeps.reduce((n, s) => n + s.to - s.from, 0) / 1000,
  );
  const each = sleeps
    .map((s) => `${s.since}–${s.until} ${s.reason}`)
    .join(", ");
  return `the machine slept ${total} s during the run (pmset -g log: ${each}) — the tests failed by timeout are the sleep, not a defect of the code: run the same check again`;
}
