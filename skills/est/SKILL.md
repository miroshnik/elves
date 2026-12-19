---
name: est
description: Records the actual of GitHub tasks from local Claude Code session transcripts when a task is closed — the agent's active hours, tokens and the flow's overhead in the actual comment and the «Actual, h», «Tokens, M» fields (`github task close` runs it) — sums up all of a repo's sessions over a period and reports the flow's use. When — a task is closed or a PR is merged (actual); when asked "how many hours did it take", "how many tokens did it take", for an actuals backfill or a recomputation (the actual's definition changed); when comparing the flow before and after a change or spend over a period across all of a repo's sessions (`est period`); monthly and before a task for a new flow capability, or when asked what of the flow is used, how often --help is called, which commands or references nothing calls (`est usage`).
allowed-tools: Bash(bun *skills/est/scripts/est.ts *) Bash(gh issue view *) Bash(gh pr view *)
---

# est — the actual from transcripts

The actual of a task is measured, not estimated or reported from memory: the
flow is judged by it. `scripts/est.ts` does everything deterministic; the
agent's part is linking the work to the task (section "So the actual is
found"). Commands, flags and what each counts — `est --help` and
`est <command> --help`; why — `tests/capabilities/est/` in Elves.

```bash
bun --no-env-file <skill dir>/scripts/est.ts <command> …
```

In the repository's folder `--repo owner/repo` isn't needed. Without `--write`
`fact` only prints — look at what it found before writing. The list of
repositories for `--all-repos` and for sessions started in a neighboring
folder — `~/.config/elves/repos.json` (the format — at the top of `est.ts`).

**«Actual, h»** — the agent's active hours, subagents included: not
person-hours, not calendar time. Work outside the agent longer than half an
hour the human adds as a line «+ manually: N h» in the actual comment. Names
are in the project language.

**The project's fields are set only by the script** — «Actual, h» and
«Tokens, M», where the repository has a board; never by hand. The script found
no actual — "no data" is worth more than a number by eye.

## What to run when

| Moment                                                                                                                                              | Action                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PR merged and deployed, or the issue closed without a PR                                                                                            | `github task close <N>` — it runs `est fact <N> --write` inside                                                                                                    |
| `est fact --sweep --since 90d` prints «closed without an actual in <window>: N»                                                                     | the same with `--write`                                                                                                                                            |
| The actual's definition changed                                                                                                                     | `est fact --sweep --recompute --since <window> --write`                                                                                                            |
| The actual says «Not counted again: N h already in the actual of #M» or «Overlap with the actual of #M … — recompute #M», and #M's is the wrong one | `est fact M --write`, then this task again: a record goes to one task, and a weak link (the session's name, its first prompt) yields to an actual already recorded |
| `--write` ended with «not written: …»                                                                                                               | the command to retry it prints                                                                                                                                     |
| Compare the flow before and after a change, spend without tasks                                                                                     | `est period` with two periods, each longer than a typical task: `--since <before> --until <change> --since <change>`                                               |
| Once a month, before a task for a new flow capability                                                                                               | `est usage --all-repos` — section "The flow's use"                                                                                                                 |

`<N>` is the issue's number, not the PR's. Tasks we "won't do" and duplicates
get no actual.

## How to read the actual

- **Coverage:** `full` — all of the task's PRs are visible in transcripts;
  `partial` — part of the work went past Claude Code; `none` — no sessions,
  the comment says «actual unavailable».
- **Tokens** are mostly cache reads, and they grow quadratically with the
  turns: look at the output and the turns, not at the total.
- **A commit or a PR that closed several tasks** is split among them equally
  («shared commit … (share 1/k)»).
- **Suspiciously small** — the work was in a session with fewer than 3 prompts
  and no PR or commits (the script skips those) or on someone else's branch.

### Waits

- **Not the task's time** — a pause that ends with input: a human prompt, a
  command, a message from another session or from the dispatcher, a permission
  approved in the dialog, an answer to a question. An older transcript without
  the permission decision has that wait inside the call's time — a `○` line.
- **Counts whole** — a wait call, up to its result or its background
  notification: `wait-ci`, the checks (`lint`, `typecheck`, `test*`, `e2e`,
  the runners), a command under `slot`.
- **Any other pause** — up to `--gap`: a longer one is the machine asleep or a
  background process killed days later.

## The flow's use — what to remove

Each candidate `est usage` names gets a removal task (`github task new`) or a
«keep, because …» line in its decision's md: a command only a hook or CI calls
is never in transcripts.

## So the actual is found — linking work to the task

Without this the coverage will be `partial` or `none`:

- the session that does the task takes it (`github task start`): the pin links
  the whole session, the features below are the fallback;
- the session is named `#<number> <task title>`; its first prompt has the
  task's `#N` and no other — several numbers link it to no task;
- the branch — `<type>/<issue>-<slug>`, an area prefix is fine
  (`backend/fix/42-…`); `Closes #263` in the PR body, without a PR — in the
  commit message;
- **the assignment of every subagent of the task** names it after the word
  «Task» or at the very start (`Task #263 (epic #250). …`, `#263 …`):
  `look at #263 and #261` links to neither; a repository after the number makes
  it that repository's task;
- work in the session's own checkout, switching the branch: work on a
  "foreign" branch in a neighboring worktree doesn't count;
- don't silence `git commit`, `git push`, `git worktree add` and `gh pr create`
  with `-q`: their output links the session by the branch and the hashes. A
  listing (`git log`, `git worktree list`) links nothing; print
  `gh pr view <N> --json headRefName,mergeCommit,commits` in a separate call
  before `est fact` when the link is missing.

Transcripts are cleaned up per `cleanupPeriodDays`; the comment is the archive
of the result, they are needed only to recompute it.
