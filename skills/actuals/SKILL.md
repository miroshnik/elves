---
name: actuals
description: Records the actual of GitHub tasks from local Claude Code session transcripts when a task is closed — the agent's active hours, tokens and the flow's overhead in the actual comment and the «Actual, h», «Tokens, M» fields (`github task close` runs it) — sums up all of a repo's sessions over a period and reports the flow's use. When — a task is closed or a PR is merged (actual); when asked "how many hours did it take", "how many tokens did it take", for an actuals backfill or a recomputation (the actual's definition changed); when comparing the flow before and after a change or spend over a period across all of a repo's sessions (`actuals period`); monthly and before a task for a new flow capability, or when asked what of the flow is used, how often --help is called, which commands or references nothing calls (`actuals usage`).
allowed-tools: Bash(bun *skills/actuals/scripts/actuals.ts *) Bash(gh issue view *) Bash(gh pr view *)
---

# actuals — the actual from transcripts

The actual of a task is measured, not estimated or reported from memory: the
flow is judged by it. `scripts/actuals.ts` does everything deterministic; the
agent's part is linking the work to the task (section "So the actual is
found"). Commands, flags and what each counts — `actuals --help` and
`actuals <command> --help`; why — `tests/capabilities/actuals/` in Elves.

```bash
bun --no-env-file <skill dir>/scripts/actuals.ts <command> …
```

In the repository's folder `--repo owner/repo` isn't needed. Without `--write`
`fact` only prints — look at what it found before writing. The list of
repositories for `--all-repos` and for sessions started in a neighboring
folder — `~/.config/elves/repos.json` (the format — at the top of `actuals.ts`).

**«Actual, h»** — the agent's active hours, subagents included: not
person-hours, not calendar time. Work outside the agent longer than half an
hour the human adds as a line «+ manually: N h» in the actual comment. Names
are in the project language.

**The project's fields are set only by the script** — «Actual, h» and
«Tokens, M», where the repository has a board; never by hand. The script found
no actual — "no data" is worth more than a number by eye.

## What to run when

| Moment                                                                              | Action                                                                                                                   |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| PR merged and deployed, or the issue closed without a PR                            | `github task close <N>` — it runs `actuals fact <N> --write` inside                                                      |
| `actuals fact --sweep --since 90d` prints «closed without an actual in <window>: N» | the same with `--write`                                                                                                  |
| The actual's definition changed                                                     | `actuals fact --sweep --recompute --since <window> --write`                                                              |
| `--write` ended with «not written: …»                                               | the command to retry it prints                                                                                           |
| Compare the flow before and after a change, spend without tasks                     | `actuals period` with two periods, each longer than a typical task: `--since <before> --until <change> --since <change>` |
| Once a month, before a task for a new flow capability                               | `actuals usage --all-repos` — section "The flow's use"                                                                   |

`<N>` is the issue's number, not the PR's. Tasks we "won't do" and duplicates
get no actual.

## How to read the actual

- **Coverage:** `full` — the task has sessions; `none` — none is pinned to it
  and no assignment names it, the comment says «actual unavailable»;
  `partial` — an epic with a subtask without an actual.
- **Tokens** are mostly cache reads, and they grow quadratically with the
  turns: look at the output and the turns, not at the total.

### Waits

- **Not the task's time** — a pause that ends with input: a human prompt, a
  command, a message from another session or from the dispatcher, a permission
  approved in the dialog, an answer to a question. An older transcript without
  the permission decision has that wait inside the call's time — a `○` line.
- **Counts whole** — a wait call, up to its result or its background
  notification: `ci-wait`, the checks (`lint`, `typecheck`, `test*`, `e2e`,
  the runners), a command under `slot`.
- **Any other pause** — up to `--gap`: a longer one is the machine asleep or a
  background process killed days later.

## The flow's use — what to remove

Each candidate `actuals usage` names gets a removal task (`github task new`) or a
«keep, because …» line in its decision's md: a command only a hook or CI calls
is never in transcripts.

## So the actual is found — linking work to the task

Two things link the work, nothing else does — not the branch, the PR, a commit
or the session's name:

- **the pin:** the session that does the task takes it by `github task start`
  before the work, and all of it, the subagents' included, goes to that task;
- **the assignment of every subagent of the task** names it after the word
  «Task» or at the very start (`Task #263 (epic #250). …`, `#263 …`):
  `look at #263 and #261` names neither, and the subagent's work goes to the
  session's task. A repository after the number (`Task #263 in owner/repo`)
  makes it that repository's task — of a session in any folder.

A task done without either has no actual, and a dispatcher's own turns — merges,
the release — are in no task's: `actuals period` counts them. Transcripts are
cleaned up per `cleanupPeriodDays`; the comment is the archive of the result,
they are needed only to recompute it, and a recorded actual stays when its
sessions aren't found («kept: …»).
