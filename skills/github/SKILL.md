---
name: github
description: "GitHub project and tasks by the AGENTS.md canon in one command — `task next` (the entry: the state and one next step); `project check` and `project fix` (the project, the default-branch rule, rebase-only merge); `task new` (a task with all its fields); `task start`, `task show`, `task answer` and `task edit`; `task status`, `task drop`; `task finish` (the tail: PR to close), `task actualize` and `task close` after a merge; `task queue` and `batch release` for a dispatcher session; `pr labels`, `pr premerge` (a red PR or a red base). When — once per session before task work; creating a task or subtask; a PR opened, green or merged; taking, reading, finishing, reopening or cancelling a task; an answer to a task's question; 'do all tasks of epic #M', 'fix all High bugs'; asked whether the project is set up, why a task isn't in Done or on the board, why GitHub won't merge a PR — even if 'project' and 'task' weren't said."
allowed-tools: Bash(bun *skills/github/scripts/github.ts *) Bash(git remote get-url *)
---

# github — project and tasks by the canon, not from memory

`scripts/github.ts` checks the project, fixes what the API can and does each
task step in one command. What a command does, its options and codes — its
`--help`; how tasks, the board and milestones are arranged, and manual `gh`
commands — `reference.md` next to this file.

**In Claude Code — at once a separate unsandboxed call**
(`dangerouslyDisableSandbox`), no pipeline: in the sandbox `gh` fails on TLS
and `task close` can't reach Docker, and `| tail` hides the exit code.

## Tasks and PRs — one entry: `task next`

```bash
bun --no-env-file <skill dir>/scripts/github.ts task next [<N>]
```

**Call it and do what it prints:** the state in one line and one next step, a
ready command. The other task commands end with the same `Next:` — do that, not
a step from memory. Codes of every command: `0` — done, `1` — a step or a
stop, `2` — an error; a wrong call prints the corrected command, so try the
call before reading its help.

What starts outside a task's path, so `task next` doesn't name it:

- **Session start** — `project check`, once (`task start` runs it itself); ❌ —
  `project fix`: go through its UI steps in a browser where the user is
  signed in, never typing a password, show the confirmations to the user, then
  `check` again.
- **A new task** — search first (`gh issue list --search`), then `task new`.
  In a session that has a task it prints the question «queue #N?» and, for the
  "yes", the executor's prompt.
- **Several tasks, an epic** — a dispatcher, below.
- **Won't do, a duplicate, replaced** — `task drop`.
- **The session resumed after the app restarted** — run the command that the
  line of the `SessionStart` hook names: the background wait died with the
  process.
- **An answer from chat or a comment** — `task answer` before the code it
  changes; any other description edit — `task edit`.

The calls agents looked up most, with every option — take the ones needed:

```bash
bun --no-env-file <skill dir>/scripts/github.ts task new --type Bug --title "Billing · Totals are off by a cent" \
  --body-file task.md --epic 40 --blocked-by 41,42 --priority High --milestone "Billing · 1 · Design" \
  --labels billing,capability:export --repo acme/shop     # a short text — --body "…" in place of the file
bun --no-env-file <skill dir>/scripts/github.ts task edit 42 --replace "PDF only" "PDF, CSV" \
  --add "## Scenarios" "opens in Excel" --check "PDF export" --repo acme/shop
```

What the agent gets wrong:

- **`--labels`** — an existing decision by name (`billing`), a new one as
  `kind:name` (`capability:export`), any other label must exist. The
  `questions` label sets itself.
- **A changed answer** — `task edit --replace`: `task answer` refuses a
  question that has ✅.
- **A second task in the session** is refused. A pin set by mistake — a human
  deletes its file.
- **The branch name** — `task start --branch`, not a bare `git branch -m`: it
  leaves the branch's section in the shared `.git/config` behind.
- **`pr premerge` says `main` is red** — not this PR's fault, so not fixed in
  it: wait for the one bug its `Next:` names, then premerge again.
- **The epic refresh** — pass the two printed lines as they are: the subagent
  prints its assignment itself. `task close` refuses until its report is on
  the epic.
- **A task without a PR** — close the issue as completed with a result
  comment, then `task close`.

**The session's last line** is one of three, in the project language: `All
done. The session can be closed.`; the owner has something to decide — `All
done, but there are questions: …` with the questions in it; something is left —
`Remaining: …`, what and from whom. An observation, a deadline or a warning
isn't a question. Only after the first, in auto mode, the session archives
itself, its own background tasks stopped before.

## Dispatcher

"Do all tasks of epic #M", "fix all High bugs", a "yes" to «run the dispatcher
on epic #M?» — any session, its own task stays pinned: `task queue --epic M`,
the owner's chosen tasks — `--tasks`. It prints the ready tasks with their
executors' prompts and the step; after each executor's answer — `task queue`
again.

- **A launch** — `Agent` with `subagent_type: "elves:executor"`, the prompt as
  is; at most the machine's executors at once, the owner's number replaces it.
  First the plan's limit — `reference.md`, "The plan limit before a launch".
  Next to each — `task queue --watch N` in the background.
- **Another project** — another project's task — an app session in its folder
  (`start_session`), its prompt from `--assignment N --session`.
- **The answers.** A question — to the owner in text; the answer — ✅ in the
  task and to the same executor with `SendMessage`. Waits for subagents — it
  answers again. Failed — a comment in the task, no restart unless the owner
  asks. After the app restarts the stopped executors are continued with
  `SendMessage`, not replaced.
- **Worktrees** of finished executors only the queue removes, not
  `git worktree remove`: a subagent still at work there isn't visible in
  `git status`.
- **A batch project** (`"batch": true` in `.agents/elves.json`) — the tasks
  reach `main` together: `batch release` when the queue's `Next:` names it or
  on the owner's word «release»; «past the batch» — `--assignment N --main`.
- **Archiving** — an executor session whose task closed — the dispatcher
  archives it in an auto project, not one still working in the background or
  awaiting the owner's answer; outside auto the owner closes it.
- **The end** — the queue is empty and nobody works: the summary, then the
  last line. A running executor isn't stopped for it.

## Git, PRs and merging — mechanics

Waiting for checks and for a merge that deploys — the `elves:ci-wait` skill.

- **A branch that fell behind merges as is.** Rebase onto `origin/main` and
  `git push --force-with-lease` — only on a textual conflict, my own changes
  or someone else's strict rule, never `gh pr merge --admin`; after it recheck
  what is shared without a conflict: migration numbers, lists.
- **Tests go in the commit of their code:** each commit lands in `main` as is,
  and a red one breaks `git bisect`.
- **Before a push** — `git branch --show-current`: my own branch, not the
  local `main`.
- **The merge in auto mode** — the whole call is `gh pr merge <N> --rebase`;
  exit code `0` — merged. Refused — I neither retry it nor push it through in
  another form, and don't widen my own permissions:
  `Remaining: merge — from the owner`.
- **No `gh pr view` after the merge:** the next commands read the PR
  themselves, and the app may refuse the read as an unreviewed merge. Still
  needed — `--json state` alone, not repeated once refused.
- **What was merged I delete without asking** — `task close` does. Merged is
  what the PR or `git cherry origin/main <branch>` says, not
  `git branch --merged`: a rebase merge changes the SHAs.
- **`--delete-branch` from a worktree** leaves the local branch and may report
  an error — the merge itself went through.
