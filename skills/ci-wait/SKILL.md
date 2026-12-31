---
name: ci-wait
description: Waiting for all checks of a PR or commit (CI in GitHub Actions, the host's deploy, an external check) with a script that shows progress and has the outcomes PASS / FAIL / TIMEOUT / ERROR. When — after a push, before merging a PR; after a merge, before reporting "done", if the merge triggers a deploy (`merged <N>` — the script takes the merge SHA itself); whenever you need to wait for CI or a deploy, instead of `sleep` in a loop and manual polling; `run <id>` — one Actions run started by hand, on a schedule or re-run; `issue <N>` — until the red-`main` bug that `github pr premerge` names in its `Next` line is closed.
allowed-tools: Bash(bash *skills/ci-wait/scripts/ci-wait.sh *) Bash(gh pr checks *) Bash(gh pr view *) Bash(git rev-parse *)
---

# ci-wait — wait for checks, don't guess

`scripts/ci-wait.sh` next to this file waits; the agent only reads the
outcome. Options and what each mode waits for — `ci-wait.sh --help` and
`ci-wait.sh <mode> --help`; why it waits this way —
`tests/capabilities/ci-wait/wait.md` in Elves.

```bash
bash <skill dir>/scripts/ci-wait.sh pr <N>
bash <skill dir>/scripts/ci-wait.sh merged <N>
bash <skill dir>/scripts/ci-wait.sh status <sha>
bash <skill dir>/scripts/ci-wait.sh run <id>
bash <skill dir>/scripts/ci-wait.sh issue <N>
```

Run it as a background command:

- **without `| tail` or other filters** — a filter holds the state lines back
  until the end;
- from a directory that outlives the wait (the main checkout, not a worktree
  about to be removed): a removed one gives `ERROR getcwd`;
- one wait per PR at a time.

A background wait dies with the app's process: a resumed session gets the
command to restart it from the `SessionStart` hook.

## What to run when

| Moment                                                    | Command                                                                                                                                            |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pushed the PR branch, before merging                      | `pr <N>`. A PR into a dispatcher's batch branch runs no CI — no wait: `github pr premerge` decides                                                 |
| Merged, and the merge triggers a deploy or CI on `main`   | `merged <N>`, in the same turn as `github epic refresh`                                                                                            |
| My own commit without a PR                                | `status <sha>` — the full SHA: for a short or nonexistent one the API returns an empty status, and the wait ends in TIMEOUT                        |
| One check of a commit is needed (the deploy among others) | `--context <name>` with `merged` or `status`: a status context or an Actions job; the names are in the state lines of a run without it             |
| An Actions run started by hand, on a schedule or re-run   | `run <id>` — its latest attempt; `gh workflow run` prints the run's URL, the id is at its end, a scheduled one's — `gh run list --workflow <file>` |
| `github pr premerge` — `main` is red                      | `issue <N>` with the bug of its `Next:`, then `premerge` again                                                                                     |

Don't fetch the SHA of your own merge — `merged` takes it from the PR: with
parallel merges `git rev-parse origin/main` returns someone else's commit.

## How to read the result

**The result is the exit code: don't read the output file** — neither while
waiting nor after code `0`; only a non-zero code sends you to its `RESULT:`
line.

- **`0`, PASS** — before a merge `github pr premerge <N>`, after it
  `github task close`. The state lines named only the host's checks while the
  repository has CI in Actions — suspicious: `gh run list --commit <sha>`.
- **`1`, FAIL** — came on the first failed check, the others may still be
  running (`run <id>` — once the whole run has finished). Read its logs
  (`gh run view <id> --log-failed`), fix the cause; a red first build is
  re-run (`gh run rerun <id> --failed`, my own run only) and waited out, not
  merged. `workflow not parsed: <path>` — the file's YAML on this SHA;
  `workflow failed without jobs` — a reference to a nonexistent reusable
  workflow or a policy ban, the reason is on the run's page. The annotation
  "recent account payments have failed" — the owner's billing: tell the owner,
  the merge waits.
- **`2`, TIMEOUT** — neither a success nor a failure; the line names what was
  awaited: `no checks yet`; `waiting: …` — a long job or a stuck runner;
  `waiting: workflow queued: <path>` — no runner took it; `missing required` — a
  required check's workflow didn't start or was renamed;
  `no run of workflow: <path>` — Actions disabled, an incident, a fork's file
  that doesn't parse. A long job — again with a larger `--timeout`.
- **`3`, ERROR** — `conflict with base`: rebase onto `origin/<base>`,
  `git push --force-with-lease`, wait again. Otherwise access or the call: the
  repository, `gh` permissions, the number, the SHA.

## Rules around the wait

- **Merge only with all checks green,** the preview deploy among them.
  `gh pr merge --auto` doesn't replace the wait: without branch protection it
  merges at once.
- **A merge that deploys isn't the end of the task:** "done" comes after
  `merged <N>`. A failed deploy — its logs and a fix at once: it blocks the
  report and the task's close.
- **A deploy is judged by the commit's status, not by polling the site:**
  frequent requests turn on the host's bot protection. Need to see the page —
  one request after a green status.
- **A wait in a subagent:** its cache lives 5 minutes unless the owner chose
  the hour (`docs/prompt-cache.md`), and the turn after a longer wait writes
  its whole context again. So calls of at most 4 minutes (`--timeout 240`,
  TIMEOUT — call it again); with `subagentPromptCacheTtl: "1h"` — one call of
  up to 9 (`--timeout 540`).
- **An event of the app's CI monitor** (`claude/CLAUDE.md`, "Auto-fix is off")
  came anyway: handle it as ERROR or FAIL above, the base is never merged in.
  One about an executor's PR isn't the dispatcher's step.
- **`gh pr checks` by hand:** `no checks reported` with exit 1 right after a
  push means "not registered yet"; exit codes 1 (failed) and 8 (pending) are
  set only without `--json`.
