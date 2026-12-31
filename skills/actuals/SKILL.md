---
name: actuals
description: Counts the hours and tokens of GitHub tasks from local Claude Code session transcripts and records them when a task is closed, in a comment and in the fields «Actual, h» and «Tokens, M» (`github task close` runs it); sums up all sessions of a repo over a period; reports which parts of the flow are used. When — a task is closed or a PR is merged; asked "how many hours did it take", "how many tokens did it take"; actuals are missing or must be counted again because their definition changed; comparing the flow before and after a change, or the spend over a period across all of a repo's sessions (`actuals period`); monthly and before a task for a new flow capability, or asked what of the flow is used, how often --help is called, which commands or references nothing calls (`actuals usage`).
allowed-tools: Bash(bun *skills/actuals/scripts/actuals.ts *) Bash(gh issue view *) Bash(gh pr view *)
---

# actuals — the actual from transcripts

The actual of a task is measured. It isn't estimated or reported from memory,
because the flow is judged by it. `scripts/actuals.ts` counts everything; the
agent's part is to link the work to the task (section "So the actual is found").
The options and what each command counts are in `actuals --help` and
`actuals <command> --help`, the reasons in `tests/capabilities/actuals/` of
Elves.

```bash
bun --no-env-file <skill dir>/scripts/actuals.ts <command> …
```

In the repository's folder you don't need `--repo owner/repo`. Without
`--write` the command `fact` only prints: look at what it found before you
write. `~/.config/elves/repos.json` lists the repositories for `--all-repos`
and for sessions that were started in a neighboring folder; its format is
described at the top of `actuals.ts`.

**«Actual, h»** is the active hours of the agent with its subagents. It isn't
a person's hours or calendar time. If a person worked on the task longer than
half an hour outside the agent, they add the line «+ manually: N h» to the
comment. The names are in the project language.

**Only the script sets the board's fields** «Actual, h» and «Tokens, M», never
set them by hand. If it found no actual, "no data" is better than a guess.

## What to run when

| Moment                                                                              | Action                                                                                                                 |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| The PR is merged and deployed, or the issue is closed without a PR                  | `github task close <N>`, which runs `actuals fact <N> --write`                                                         |
| `actuals fact --sweep --since 90d` prints «closed without an actual in <window>: N» | the same call with `--write`                                                                                           |
| The definition of the actual has changed                                            | `actuals fact --sweep --recompute --since <window> --write`                                                            |
| `--write` ended with «not written: …»                                               | the command it prints for another try                                                                                  |
| Compare the flow before and after a change, or see what was spent without tasks     | `actuals period` with two periods, each longer than a usual task: `--since <before> --until <change> --since <change>` |
| Once a month, and before a task for a new capability of the flow                    | `actuals usage --all-repos`, section "The flow's use"                                                                  |

`<N>` is the number of the issue, not of the PR. A task that won't be done and
a duplicate get no actual.

## How to read the actual

- **Coverage** is `full` if the task has sessions. It is `none` if no session
  is pinned to it and no assignment names it; the comment then says «actual
  unavailable». It is `partial` for an epic with a subtask without an actual.
- **Tokens** are mostly reads of the cache, and they grow with the square of
  the turns. Look at the output and the turns, not at the total.

### Waits

- **Not the task's time** — a pause that ends with input: a human prompt, a
  command, a message from another session or the dispatcher, a permission
  given in the dialog, an answer to a question. Old transcripts don't record
  the permission, so that wait stays in the time of the call; a `○` line says
  so.
- **Counted in full** is the wait of a command that waits, until its result or
  its background notification: `ci-wait`, the checks (`lint`, `typecheck`,
  `test*`, `e2e`, the runners) and anything under `slot`.
- **Any other pause** counts if it isn't longer than `--gap`. A longer one means
  that the machine was asleep or that a background process was killed days
  later.

## The flow's use — what to remove

Every candidate that `actuals usage` names gets a task to remove it
(`github task new`) or a line «keep, because …» in the md of its decision. A
command that only a hook or CI calls never appears in transcripts.

## So the actual is found — linking work to the task

Only two things link work to a task. The branch, the PR, a commit and the
session's name don't.

- **The pin.** The session that does the task runs `github task start` before
  the work. Then all of its work, with that of its subagents, belongs to the
  task.
- **The assignment of every subagent** names the task after the word «Task» or
  at the very start: `Task #263 (epic #250). …`, `#263 …`. The text
  `look at #263 and #261` names neither, so that subagent's work belongs to
  the session's task. With a repository after the number
  (`Task #263 in owner/repo`) it is a task of that repository, whatever folder
  the session is in.

A task done without either has no actual. The dispatcher's own turns, such as
merges and the release, belong to no task; `actuals period` counts them.
Claude Code deletes transcripts after `cleanupPeriodDays`. The comment keeps
the result, and the transcripts are needed only to count it again; a recorded
actual whose sessions aren't found stays («kept: …»).
