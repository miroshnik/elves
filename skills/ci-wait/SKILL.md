---
name: ci-wait
description: Waits for the checks of a PR or a commit (CI in GitHub Actions, the host's deploy, an external check), for one Actions run or for an issue to close; shows the progress and ends with PASS / FAIL / TIMEOUT / ERROR. When — after a push, before merging a PR; after a merge that triggers a deploy, before reporting "done" (`merged <N>` finds the merge commit itself); whenever you need to wait for CI or a deploy, instead of `sleep` in a loop and manual polling; for an Actions run that you or a schedule started (`run <id>`); until the bug that made `main` red is closed (`issue <N>`, named by `github pr premerge` in its `Next` line).
allowed-tools: Bash(bash *skills/ci-wait/scripts/ci-wait.sh *) Bash(gh pr checks *) Bash(gh pr view *) Bash(git rev-parse *)
---

# ci-wait — wait for checks, don't guess

`scripts/ci-wait.sh` next to this file does the waiting; the agent only reads
the result. The options are in `ci-wait.sh --help`, and what each command
waits for is in `ci-wait.sh <command> --help`. The reasons are in
`tests/capabilities/ci-wait/wait.md` of Elves.

```bash
bash <skill dir>/scripts/ci-wait.sh pr <N>
bash <skill dir>/scripts/ci-wait.sh merged <N>
bash <skill dir>/scripts/ci-wait.sh status <sha>
bash <skill dir>/scripts/ci-wait.sh run <id>
bash <skill dir>/scripts/ci-wait.sh issue <N>
```

Run it as a background command:

- **Without `| tail` or another filter:** a filter holds the state lines back
  until the end.
- **From a directory that outlives the wait,** such as the main checkout. In a
  worktree that is removed meanwhile the wait ends with `ERROR getcwd`.
- **One wait per PR at a time.**

A background wait ends together with the app. When the session is resumed, the
`SessionStart` hook prints the command to start it again.

## What to run when

| Moment                                                 | Command                                                                                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| The PR branch is pushed                                | `pr <N>`. A PR into a dispatcher's batch branch has no CI, so don't wait: `github pr premerge` decides                              |
| The PR is merged, and the merge starts a deploy or CI  | `merged <N>`, in the same turn as `github epic refresh`                                                                             |
| Your own commit without a PR                           | `status <sha>` with the full SHA. For a short or wrong one the API returns an empty status, and the wait ends with TIMEOUT          |
| Only one check of a commit matters, such as the deploy | `--context <name>` with `merged` or `status`. It is a status or an Actions job; the state lines of a wait without it show the names |
| An Actions run that isn't a PR's CI                    | `run <id>`. The URL that `gh workflow run` prints ends with the id; for a scheduled run use `gh run list --workflow <file>`         |
| `github pr premerge` says that `main` is red           | `issue <N>` with the bug that its `Next:` line names, then `premerge` again                                                         |

Don't look up the SHA of your own merge, `merged` takes it from the PR. When
others merge at the same time, `git rev-parse origin/main` returns their
commit.

## How to read the result

**The result is the exit code, so don't read the output file** while waiting or
after code `0`. After another code read its last line, `RESULT:`.

- **`0`, PASS.** Before a merge run `github pr premerge <N>`, after it
  `github task close`. If the repository has CI in Actions but the state lines
  named only the host's checks, something is wrong: look at
  `gh run list --commit <sha>`.
- **`1`, FAIL.** The wait ends at the first failed check, and others may still
  run. Read the log (`gh run view <id> --log-failed`) and fix the cause.
  Special cases:
  - The first build of a project is red: run your own run again
    (`gh run rerun <id> --failed`) and wait; don't merge.
  - `workflow not parsed: <path>`: the YAML of this file is wrong at this SHA.
  - `workflow failed without jobs`: a reusable workflow doesn't exist or a
    policy forbids it. The page of the run has the reason.
  - "recent account payments have failed": this is about the owner's billing.
    Tell the owner; the merge waits.
- **`2`, TIMEOUT.** It is neither a success nor a failure. The line says what
  was missing:
  - `no checks yet`, or `waiting: …` with a long job or a stuck runner. For a
    long job wait again with a larger `--timeout`.
  - `waiting: workflow queued: <path>`: no runner took it.
  - `missing required`: the workflow of a required check didn't start or was
    renamed.
  - `no run of workflow: <path>`: Actions is disabled or has an incident, or
    the file in a fork doesn't parse.
- **`3`, ERROR.** `conflict with base`: rebase onto `origin/<base>`, run
  `git push --force-with-lease` and wait again. Otherwise check the call and
  the access: the repository, the permissions of `gh`, the number, the SHA.

## Rules around the wait

- **Merge only when all checks are green,** the preview deploy too.
  `gh pr merge --auto` doesn't replace the wait: without branch protection it
  merges at once.
- **If a merge deploys, the task isn't done yet.** Say "done" after
  `merged <N>`. If the deploy failed, read its log and fix it at once; until
  then the task isn't closed.
- **Judge a deploy by the status of the commit, don't poll the site:** many
  requests turn on the host's protection from bots. To see the page, make one
  request after the status is green.
- **In a subagent** the prompt cache lives 5 minutes unless the owner chose an
  hour (`docs/prompt-cache.md`), and after a longer wait the whole context is
  written again. So make calls of at most 4 minutes (`--timeout 240`) and
  repeat them after a TIMEOUT. With `subagentPromptCacheTtl: "1h"` one call may
  take 9 minutes (`--timeout 540`).
- **If an event of the app's CI monitor comes anyway** (`claude/CLAUDE.md`,
  "Auto-fix is off"), handle it as the ERROR or FAIL above and never merge the
  base in. An event about an executor's PR isn't for the dispatcher.
- **`gh pr checks` by hand:** right after a push `no checks reported` with exit
  code 1 means that they aren't registered yet. The codes 1 (failed) and 8
  (pending) are set only without `--json`.
