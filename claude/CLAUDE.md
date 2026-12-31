# Claude Code

What only Claude Code has; `elves install -g` links it with `AGENTS.md`
into `~/.claude/rules`, and its plugin (skills `elves:<name>`, hooks) as
`~/.claude/skills/elves`.

- **The app's tools load at once.** In a session `github task start` prints
  one `ToolSearch` line for the tools the flow calls: `set_session_title` names
  the session `#<N> <task title>`; in auto mode `archive_session` with `self`
  is the last action after the "can be closed" line, once `TaskStop` stopped
  my own background tasks, and a dispatcher archives an executor session with
  its id; a refused archive is left to the owner.
- **Transcripts are the actuals.** `est` reads them in `~/.claude/projects/`,
  and Claude Code deletes them after `cleanupPeriodDays`: `elves check -g`
  names one under 365 with the owner's command — I pass it on, not run it.
- **Auto-fix is off.** Its conflict event wants the base merged in, which
  breaks the rebase merge: in a session `github task finish` stops after
  opening the PR for `set_monitor` — its url and `auto_fix: false` — and on
  a conflict I rebase onto a fresh `origin/main`.
- **CI waits are background commands.** `ci-wait` runs with
  `run_in_background`, and its completion wakes the session; the PreToolUse
  hook denies `gh run watch` and its like, and I put no
  `Monitor`, watcher loop or `ScheduleWakeup` on top — an armed wakeup keeps
  `archive_session` refused.
- **A merge in auto mode is a separate call.** As `github task finish`
  prints it, without `cd`, `|` or `;`: otherwise the owner's
  `Bash(gh pr merge *)` rule doesn't match and the classifier rejects it.
- **gh fails in the sandbox.** On TLS (`x509: OSStatus -26276`): the flow's
  scripts on `gh` then print the whole command — I run it, or a script that
  calls Docker, at once as a separate call with `dangerouslyDisableSandbox`.
- **Another task is a background executor.** On "yes" to «queue #N?» it is
  the `elves:executor` agent with the prompt `github task queue` printed, not
  a session card (`spawn_task`, `start_session`); the executor isn't stopped,
  and my last line comes after its answer.

## Judgment

- **A subagent that writes gets `isolation: worktree`.** Without it the
  agent inherits its parent's checkout, and the paths in its prompt lead into
  its worktree; one cut off by a limit leaves uncommitted work there, so `git status` comes before resuming. Temp files
  shared with subagents get a unique prefix.
