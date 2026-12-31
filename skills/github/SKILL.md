---
name: github
description: "Works with a repository's tasks, PRs and project board on GitHub, one command per step: `task next` (start here: the state and the one next step); `task new` (a task with all its fields); `task start`, `task show`, `task answer`, `task edit`, `task status`, `task drop`; `task finish` (from the push to the closed task), `epic refresh` and `task close` after a merge; `task queue` and `batch release` for a dispatcher session; `pr labels`, `pr premerge` (may the PR be merged now); `project check` and `project fix` (the setup on GitHub). When — once per session before task work; creating a task or subtask; a PR opened, green or merged; taking, reading, finishing, reopening or cancelling a task; an answer to a task's question; 'do all tasks of epic #M', 'fix all High bugs'; asked whether the project is set up, why a task isn't in Done or on the board, why GitHub won't merge a PR — even if 'project' and 'task' weren't said."
allowed-tools: Bash(bun *skills/github/scripts/github.ts *) Bash(git remote get-url *)
---

# github — tasks, PRs and the project board

`scripts/github.ts` does each step of a task in one command; the options and
exit codes are in the command's `--help`. `reference.md` next to this file
says how tasks, the board and milestones are arranged and which `gh` commands
to run by hand.

**In Claude Code each command is a separate call without a pipeline:** `| tail`
hides the exit code.

## Tasks and PRs: start with `task next`

```bash
bun --no-env-file <skill dir>/scripts/github.ts task next [<N>]
```

**Call it and do what it prints:** the state of the task in one line and one
next step, usually a command to run. The other task commands end with the same
`Next:` line; follow it, not a step from memory. The exit codes are the same
everywhere: `0` is done, `1` is a step to do or a stop, `2` is an error. A
wrong call prints the corrected one, so call first and read the help later.

`task next` doesn't name what starts outside a task:

- **Session start.** Run `project check` once; `task start` does it itself.
  After a ❌ line run `project fix`. Do its UI steps in a browser where the
  user is signed in, and never type a password. Show the confirmations to the
  user, then run `check` again.
- **A new task.** Search first (`gh issue list --search`), then run
  `task new`. If the session has a task already, it prints the question
  «queue #N?» and, for the answer "yes", the executor's prompt.
- **Several tasks or an epic.** Become a dispatcher, see below.
- **A task that won't be done,** a duplicate or a replaced one: `task drop`.
- **The app was restarted.** Run the command that the `SessionStart` hook
  names: the background wait ended together with the app.
- **An answer from the chat or a comment.** Record it with `task answer`
  before you change the code. Other edits of the description go through
  `task edit`.

Two calls with every option; take the ones you need:

```bash
bun --no-env-file <skill dir>/scripts/github.ts task new --type Bug --title "Billing · Totals are off by a cent" \
  --body-file task.md --epic 40 --blocked-by 41,42 --priority High --milestone "Billing · 1 · Design" \
  --labels billing,capability:export --repo acme/shop     # or a short --body "…"
bun --no-env-file <skill dir>/scripts/github.ts task edit 42 --replace "PDF only" "PDF, CSV" \
  --add "## Scenarios" "opens in Excel" --check "PDF export" --repo acme/shop
```

What agents get wrong:

- **`--labels`** takes a decision that exists by its name (`billing`) and a
  new one as `kind:name` (`capability:export`). Any other label must exist.
  The `questions` label is set by itself.
- **A changed answer** goes through `task edit --replace`, because
  `task answer` refuses a question that has ✅.
- **A second task in the session** is refused. If a pin was set by mistake,
  a human deletes its file.
- **The branch** is renamed by `task start --branch`. After a bare
  `git branch -m` its old section stays in the shared `.git/config`.
- **`pr premerge` says that `main` is red.** Don't fix it in this PR: wait
  for the bug that the `Next:` line names, then run premerge again.
- **The epic refresh.** Pass the two printed lines to the subagent as they
  are; it prints its assignment itself. `task close` refuses until the
  subagent's report is on the epic.
- **A task without a PR.** Close the issue as completed with a comment about
  the result, then run `task close`.

**The session's last line** is one of three, in the project language:

- `All done. The session can be closed.` Only after this one, in auto mode,
  the session stops its background tasks and archives itself.
- `All done, but there are questions: …` The owner has something to decide,
  and the questions are in the line. An observation, a deadline or a warning
  isn't a question.
- `Remaining: …` Something is left; the line says what and who has to do it.

## Dispatcher

Any session becomes a dispatcher when the user asks for an epic or a group of
tasks, or answers "yes" to «run the dispatcher on epic #M?». Run
`task queue --epic M`, or `--tasks` for the tasks that the owner chose. It
prints the ready tasks with a prompt for each executor, and the next step. Run
it again after every executor's answer.

- **Launching.** Call `Agent` with `subagent_type: "elves:executor"` and the
  prompt as it is. Run at most as many executors as the machine allows; a
  number from the owner replaces this limit. Check the limits of the plan
  first: `reference.md`, "The plan limit before a launch". Start
  `task queue --watch N` in the background next to each executor.
- **A task of another project** gets an app session in that project's folder
  (`start_session`), with the prompt from `--assignment N --session`.
- **Answers.** Pass an executor's question to the owner as text. Record the
  answer in the task and send it to the same executor with `SendMessage`. An
  executor that waits for its subagents will answer again. If it failed,
  write a comment in the task and restart it only if the owner asks. After a
  restart of the app continue the stopped executors with `SendMessage`
  instead of launching new ones.
- **Worktrees** of finished executors are removed by the queue, not by
  `git worktree remove`: `git status` doesn't show that a subagent is still
  at work there.
- **A batch project** (`"batch": true` in `.agents/elves.json`) brings its
  tasks to `main` together. Run `batch release` when the queue's `Next:` line
  names it or the owner says «release»; for «past the batch» use
  `--assignment N --main`.
- **Archiving.** In an auto project the dispatcher archives an executor
  session whose task is closed, unless it still works in the background or
  waits for the owner's answer. Outside auto the owner closes it.
- **The end.** When the queue is empty and nobody works, write the summary
  and the last line. Never stop a running executor for it.

## Git, PRs and merging — mechanics

The `elves:ci-wait` skill waits for checks and for the deploy after a merge.

- **A branch that fell behind merges as it is.** Rebase onto `origin/main` and
  run `git push --force-with-lease` only for a textual conflict, for changes
  of your own, or when someone else's rule requires an up-to-date branch.
  Never use `gh pr merge --admin`. After a rebase check what can clash without
  a conflict: migration numbers and lists.

- **The merge in auto mode** is the whole call `gh pr merge <N> --rebase`; exit
  code `0` means merged. If it is refused, don't retry it, don't try another
  form and don't widen your own permissions. Write
  `Remaining: merge — from the owner`.
- **Don't run `gh pr view` after the merge.** The next commands read the PR
  themselves, and the app may take the read for an unreviewed merge and
  refuse it. If you still need it, ask for `--json state` alone, once.
- **Merged branches are deleted without asking;** `task close` does it. To see
  that a branch is merged, look at its PR or at
  `git cherry origin/main <branch>`: a rebase merge changes the SHAs, and
  `git branch --merged` misses it.
