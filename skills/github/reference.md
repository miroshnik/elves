# github — reference: what neither `--help` nor a command's output says

How the canon arranges tasks, the board and milestones, the five checks of an
epic refresh, the steps `project fix` can't do through the API, the
dispatcher's plan limit, squashing an oversized batch and the `gh` calls for
what has no command. What a command does — its `--help`; why it is so — the
decisions in `tests/capabilities/github` of the Elves repository. Names are
the `en` ones; a project in another language has those of
`locales/<language>.json`.

## Task tracking — structure

- **Type** — the organization's Issue type, exactly three: **Task** (the
  default, a unit of work for one PR), **Bug** (something that exists works
  wrong), **Epic** (a big task with subtasks). A personal account has no
  types: an epic there gets the `epic` label.
- **Decision labels** — the topic's name (folder `tests/<root>/<topic>` or a
  model module) without a prefix; a section's changes label its topic. The
  kind is the color: capability green, standard blue, architecture orange; one
  name across kinds is one label. A code task carries the label of every
  decision it introduces or changes, an epic — the union of its subtasks';
  only a task without code has none.
- **Slice labels** — the team's own cut of tasks (apps, teams), recognized by
  the description `Slice: <slice>[ — note]`. One with a decision's name keeps
  it: that decision goes without a label.
- **An epic** holds the goal, the context, the agreed design, questions and
  the definition of done — **no list of subtasks, order or stages**: GitHub
  shows them, and a copy goes stale with the first change. Its short prefix
  (`Billing`) starts the titles of the epic, its subtasks
  (`<Prefix> · <title>`) and its milestones. A subtask is a sub-issue that
  one PR can finish.
- **Dependencies** — another repository's issue blocks like one's own:
  `gh issue edit <N> --add-blocked-by <issue URL>`. A blocker that isn't an
  issue (a release, a client's answer, a deadline) — the label
  `external blocker` (`gh label create`, if the repository lacks it) and a
  comment that starts with `External blocker:` and gives the reason; once
  lifted, the label goes. *Relates to* — only in the UI, only when nothing is
  blocked.
- **No GitHub repository** — say so and ask where to keep tasks.

## Project (GitHub Projects)

The board is optional and made for a human. Without one a task's status is
read from facts, and the actual is est's comment. With one:

- exactly one project per repository, named as the repository, with every epic
  and task; an area is an epic, not a project of its own;
- views `Board` (columns by `Status`), `Table` (grouped by `Status`) and
  `Roadmap`, filters empty; nothing extra — no other views, fields or options;
- `Status`: `Backlog` → `In progress` → `Done`. The commands set it; a task
  closed without being done leaves the project, or it would count as Done and
  in the epic's actual. A reopened task reopens its closed epic and milestone;
- `Actual, h` and `Tokens, M` — written by `est` only, an epic's is the sum;
- `Priority` — the organization's built-in issue field, not a project field:
  `Medium` unless the owner said otherwise, an epic's no lower than its most
  urgent open subtask's. A personal account keeps none.

## Milestones — sets of tasks

A milestone is a named set of tasks with a common goal; nothing else groups
them — no sprints, no "Stage" or "Release" field. Optional: only when the set
has to be tracked as a whole.

- **An epic's stage** — `<Epic> · <N> · <Stage name>`
  (`Billing · 1 · Data model`), the description `Epic: #<number>`, created with
  the epic once the plan is agreed. Another set — a meaningful name, the goal in
  the description.
- **One milestone per issue:** subtasks go into their epic's stages, a release
  or a demo takes the epic itself or plain tasks.
- **A stage not broken down yet** — one stage task with a checklist
  (`<Epic> · Stage N. …`, a sub-issue). Later its items become issues in the
  same milestone, and the stage task is dropped.
- **A due date** — only a real deadline.

## Epic refresh on task close

A subagent with a fresh context brings the epic's open tasks in line with what
shipped: `task actualize` prints its prompt and quotes checks 1, 3 and 5 into
its assignment, the mechanics of the rest is the script's. Five checks:

1. **Done is closed.** No open tasks that are already part of what shipped
   (done — I close it; lost its point — not planned and out of the project).
   Statuses and milestones match: the set's last task is closed — I close the
   milestone.
2. **Answered questions are marked.** Every already answered question in
   `## Questions` (comments, another task, code) is marked ✅ with the answer;
   the numbering doesn't change — it is referenced.
3. **Descriptions don't lie.** The wording of open tasks is checked against
   the code and specs: what doesn't exist after the rollout (fields, tables,
   routes, permissions) is removed. After **a reversal of an accepted
   decision** I edit every task where it is quoted.
4. **Dependencies are real and only links.** Blocked by on closed tasks is
   removed, a new task is attached to the epic; a copy of the links in text —
   a list of subtasks, an order, "after #N" — is removed.
5. **Repetition is a standard.** A decision that, in what shipped, repeats an
   existing one in two or more places — a `Standard · …` issue
   (a rule in `tests/standards/` and a refactoring); a repeat in the files a
   task changes anyway is fixed in its PR by its executor, without a task.
   First — an open task of the epic of the same kind (the same helper, module
   or standard) in Backlog: the finding is an item in its «What to do» (and a
   scenario, if needed), not a new task; one In progress or with an open PR is
   already going — a new task (the assignment names each one's status). Then
   a search among the open `Standard · …`: one exists — don't file another; an
   extension of a neighboring one — a comment in it. The result names where
   the finding went: «appended to #N» or «filed #M». A standard's priority —
   by the weight of the mistake it prevents; standards of one area — as an epic.
   Something deferred as "not in this PR" — an issue or dropped explicitly, not
   forgotten.

What was fixed goes into one comment on the epic, always — «the block is
current» too: `task close` waits for it.

## UI steps of project fix

The API can neither turn a workflow on nor read its target, nor set sorting
and grouping. An unconfigured workflow isn't in its list at all; a closed task
outside `Done` is how a wrong target shows.

- **A workflow** — the step's link, or `<project>/workflows` and the left
  menu: Edit → configure → **Save and turn on workflow** → `On` at the top
  right. `A value is required` in Set value — its `Status` option was deleted,
  pick it again.
  - "Item added to project" — `Status: Backlog`; "Item closed" and "Pull
    request merged" — `Status: Done`; "Auto-close issue" — on `Status: Done`;
    "Auto-add sub-issues to project" — nothing to set.
  - "Auto-add to project" — this repository, filter `is:issue is:open`, Enter:
    without `is:open` an updated closed task comes back. It doesn't add the
    existing ones — `fix` does.
  - "Auto-archive items" — `is:issue is:closed updated:<@today-2w`, Enter.
- **Sorting, columns, grouping** — the view → `View` on the right →
  `Sort by: Priority`, `Column by: Status` or `Group by: Status` →
  `Save view` → `Save` in the dialog. Escape there leaves the change only in
  the URL; `project check` tells whether it was saved.
- **No `Priority` in the organization** — its settings by the step's link,
  then `fix` again.

## The plan limit before a launch

Before each launch — `get_usage`: a window of `plan.windows` at 85% and
more — any but the window of a model the executors don't run on (`Weekly ·
<model>`; theirs — the dispatcher's own unless the launch names another) — no
new executors, the running ones finish, then `Remaining: N tasks, the limit:
<its label> <percent>%, extra usage <percent>% of <monthly limit>` (or `extra
usage off`). Extra usage doesn't lift the stop: money past the plan is the
owner's decision; after the owner's «yes» to it — launches until
`plan.extraUsage.percentUsed` is at 85%, then `Remaining: N tasks, the limit:
extra usage <percent>%`. `not_applicable` (an API key, Bedrock, Vertex, a
gateway) — no plan limits: executors by the machine's capacity; `unavailable`
— asked again if its note says that helps, otherwise no new executors, the
running ones finish, `Remaining: N tasks, limits unavailable`.

## A batch past the rebase-merge limit

GitHub rebase-merges at most 100 commits, and the canon has no other merge
method. The dispatcher squashes adjacent commits of one task (the same
`Refs #N`) in the batch branch, from its checkout:

1. `git switch --detach origin/<batch>`, then a rebase onto the merge-base
   with `origin/<base>`, those commits marked `squash`
   (`GIT_SEQUENCE_EDITOR` — a script, `GIT_EDITOR=true`: the joined message
   keeps each `Refs #N`), till at most 100 are left.
2. `git rev-parse <old>^{tree}` and `git rev-parse HEAD^{tree}` are equal.
3. `git push --force-with-lease=refs/heads/<batch>:<old> origin HEAD:refs/heads/<batch>`,
   then `batch release` again: the full run of an open release starts over.

One task's own commits past the limit — the owner decides on a release in
parts. Never a direct push or a fast-forward of the default branch.

## Manual commands

For an existing task, where no command of the skill does it.

### Type and Priority (organization)

```bash
gh api -X PATCH repos/{owner}/{repo}/issues/<N> -f type=Bug     # change the type
gh issue list --json number,issueType --jq '.[]|select(.issueType.name=="Epic")'
# Priority: ids of the field and its options, then set it; issueId — the issue's node_id
gh api graphql -f query='{organization(login:"<org>"){issueFields(first:10){nodes{... on IssueFieldSingleSelect{id name options{id name}}}}}}'
gh api graphql -f query='mutation{setIssueFieldValue(input:{issueId:"<node_id>",issueFields:[{fieldId:"<field id>",singleSelectOptionId:"<option id>"}]}){issue{number}}}'
```

### Subtasks and dependencies

```bash
SUB_ID=$(gh api repos/{owner}/{repo}/issues/<subtask> --jq .id)     # id, not the number!
gh api repos/{owner}/{repo}/issues/<epic>/sub_issues -X POST -F sub_issue_id=$SUB_ID
gh api repos/{owner}/{repo}/issues/<epic>/sub_issues                # list of subtasks
BY_ID=$(gh api repos/{owner}/{repo}/issues/<blocker> --jq .id)      # id, not the number!
gh api repos/{owner}/{repo}/issues/<N>/dependencies/blocked_by -X POST -F issue_id=$BY_ID
gh api repos/{owner}/{repo}/issues/<N>/dependencies/blocked_by      # who blocks N
gh api repos/{owner}/{repo}/issues/<N>/dependencies/blocking        # whom N blocks
gh api -X DELETE repos/{owner}/{repo}/issues/<N>/dependencies/blocked_by/$BY_ID
```

### Milestones

```bash
gh api -X GET repos/{owner}/{repo}/milestones -f state=all           # list
gh api repos/{owner}/{repo}/milestones -f title="Billing · 1 · Design" -f description="Epic: #42"
gh issue edit <N> --milestone "Billing · 1 · Design"
gh api -X PATCH repos/{owner}/{repo}/milestones/<number> -f state=closed
```
