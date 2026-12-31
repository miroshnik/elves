# github — how tasks and the board are arranged

What a command does is in its `--help`. The names here are the English ones; a
project in another language has those of `locales/<language>.json`.

## Task tracking — structure

- **Type** is the organization's Issue type, one of three. **Task** is a unit
  of work for one PR and the default, **Bug** is something that exists and
  works wrong, **Epic** is a big task with subtasks. A personal account has no
  types, only the `epic` label.
- **Decision labels** have the name of the topic: the folder
  `tests/<root>/<topic>` or a module of the model. A change of a section
  labels its topic. A capability is green, a standard blue, architecture
  orange; one name in several kinds is one label. A code task has the label of
  every decision that it introduces or changes, an epic has those of its
  subtasks, and only a task without code has none.
- **Slice labels** are the team's own way to divide tasks, for example by app;
  their description is `Slice: <slice>[ — note]`. If one has the name of a
  decision, it keeps the name, and the decision goes without a label.
- **An epic** holds the goal, the context, the agreed design, the questions and
  the definition of done. It has **no list of subtasks, order or stages**:
  GitHub shows them, and a copy goes stale. The epic's short prefix (`Billing`)
  starts its title, the titles of its subtasks (`<Prefix> · <title>`) and of its
  milestones. A subtask is a sub-issue that one PR can finish.
- **Dependencies** may cross repositories:
  `gh issue edit <N> --add-blocked-by <issue URL>`. If the blocker isn't an
  issue but a release, a client's answer or a deadline, set the label
  `external blocker` (create it if the repository lacks it) and write a comment
  that starts with `External blocker:` and gives the reason. Remove the label
  when the blocker is gone. _Relates to_, only in the UI, is for tasks that
  don't block each other.
- **No GitHub repository:** ask where to keep the tasks.

## Project (GitHub Projects)

The board is optional and made for people. Without one a task's status is read
from facts, and its actual is a comment. With one:

- The repository has exactly one project with the repository's name, and all
  its epics and tasks are in it. An area of work is an epic, not a project.
- The views are `Board` (columns by `Status`), `Table` (grouped by `Status`)
  and `Roadmap`, without filters. Nothing extra: no other fields or options.
- `Status` goes `Backlog` → `In progress` → `Done`, and the commands set it. A
  task that won't be done leaves the project, otherwise it would count in the
  epic's actual. A reopened task reopens its epic and milestone.
- `Actual, h` and `Tokens, M` are written only by `actuals`. An epic has the
  sums.
- `Priority` is the organization's own issue field, not a field of the
  project. It is `Medium` unless the owner said otherwise; an epic's is no
  lower than that of its most urgent open subtask. A personal account has none.

## Milestones — sets of tasks

A milestone is a named set of tasks with a common goal, for when the set has to
be tracked as a whole. Nothing else groups tasks: there are no sprints and no
"Stage" or "Release" fields.

- **An epic's stage** is named `<Epic> · <N> · <Stage name>`
  (`Billing · 1 · Data model`), with the description `Epic: #<number>`. Create
  it once the plan of the epic is agreed. Any other set gets a meaningful name
  and its goal in the description.
- **An issue has one milestone.** Subtasks go into the stages of their epic; a
  release or a demo takes the epic itself or plain tasks.
- **A stage that isn't broken down yet** is one subtask with a checklist,
  `<Epic> · Stage N. …`. Later its items become issues in the same milestone,
  and the stage task is dropped.
- **A due date** is only for a real deadline.

## Epic refresh on task close

A subagent with a fresh context brings the epic's open tasks in line with what
was shipped. `epic refresh` prints its prompt and does the mechanical part;
checks 1, 3 and 5 are quoted into the assignment. Five checks:

1. **Done is closed.** No open task is already part of what was shipped. A
   task that is done is closed; one that lost its point is closed as not
   planned and leaves the project. A milestone is closed with its last task.
2. **Answered questions are marked.** A question in `## Questions` that a
   comment, another task or the code has answered gets ✅ and the answer. The
   numbers don't change, because others refer to them.
3. **Descriptions don't lie.** The texts of open tasks are compared with the
   code and the specs. What no longer exists after the rollout (fields,
   tables, routes, permissions) is removed. After **a reversal of an accepted
   decision** every task that quotes it is edited.
4. **Dependencies are real and only links.** Links to closed blockers are
   removed, a new task is attached to the epic. A copy of the links in the
   text, such as a list of subtasks, an order or "after #N", is removed.
5. **Repetition is a standard.** If what was shipped repeats an existing
   decision in two or more places, it needs an issue `Standard · …`: a rule in
   `tests/standards/` and a refactoring. A repeat in the files that a task
   changes anyway is fixed in its PR, without an issue. First look for an open
   task of the epic about the same helper, module or standard. If it is in
   Backlog, add the finding to its «What to do», with a scenario if needed. If
   it is In progress or has an open PR, file a new task. Then search the open
   `Standard · …` issues: don't file one that exists, and extend a
   neighboring one by a comment. Say where the finding went: «appended to #N»
   or «filed #M». The priority of a standard follows the weight of the mistake
   it prevents. Something put off becomes an issue or is dropped explicitly.

What was fixed goes into one comment on the epic, even if it is only «the
block is current»: `task close` waits for it.

## UI steps of project fix

The API can't turn a workflow on, read its target, or set sorting and
grouping. A wrong target shows when a closed task is outside `Done`.

- **A workflow.** Open the step's link, or `<project>/workflows` and the menu
  on the left. Edit → configure → **Save and turn on workflow** → `On` at the
  top right. If Set value says `A value is required`, its `Status` option was
  deleted: choose it again.
  - "Item added to project": `Status: Backlog`. "Item closed" and "Pull
    request merged": `Status: Done`. "Auto-close issue": on `Status: Done`.
    "Auto-add sub-issues to project": nothing to set.
  - "Auto-add to project": this repository, filter `is:issue is:open`, Enter.
    Without `is:open` a closed task comes back after an update. Only `fix`
    adds the issues that exist already.
  - "Auto-archive items": `is:issue is:closed updated:<@today-2w`, Enter.
- **Sorting, columns, grouping.** In the view open `View` on the right, choose
  `Sort by: Priority`, `Column by: Status` or `Group by: Status`, then
  `Save view` and `Save` in the dialog. After Escape the change stays only in
  the URL; `project check` sees that.
- **No `Priority` in the organization.** Add it in the settings by the step's
  link, then run `fix` again.

## The plan limit before a launch

Before each launch call `get_usage` and look at `plan.windows`.

- **A window is at 85% or more:** start no new executors and let the running
  ones finish. The last line is
  `Remaining: N tasks, the limit: <its label> <percent>%, extra usage <percent>% of <monthly limit>`,
  or `extra usage off`. The window of a model that the executors don't run on
  (`Weekly · <model>`) doesn't count. They run on the dispatcher's model unless
  the launch names another.
- **Extra usage doesn't lift the stop,** because money past the plan is the
  owner's decision. After the owner's «yes» launch until
  `plan.extraUsage.percentUsed` is at 85%, then write
  `Remaining: N tasks, the limit: extra usage <percent>%`.
- **`not_applicable`** (an API key, Bedrock, Vertex, a gateway) means that the
  plan has no limits; the machine's capacity sets the number of executors.
- **`unavailable`:** ask again if its note says that this helps. Otherwise
  start no new executors, let the running ones finish and write
  `Remaining: N tasks, limits unavailable`.

## A task that needs a connector

An executor has no connectors, only the built-in browser (`tools` in
`agents/executor.md`). A task that needs the host, a live database or mail goes
to an ordinary session, not into the queue.

## A batch past the rebase-merge limit

GitHub merges at most 100 commits by rebase, and no other way to merge is
allowed. The dispatcher squashes neighboring commits of one task (the same
`Refs #N`) in the batch branch, from its checkout:

1. Run `git switch --detach origin/<batch>` and rebase onto the merge-base with
   `origin/<base>`, with those commits marked `squash`, until at most 100 are
   left. `GIT_SEQUENCE_EDITOR` is a script; with `GIT_EDITOR=true` the joined
   message keeps each `Refs #N`.
2. Check that `git rev-parse <old>^{tree}` and `git rev-parse HEAD^{tree}` are
   equal.
3. Run
   `git push --force-with-lease=refs/heads/<batch>:<old> origin HEAD:refs/heads/<batch>`
   and `batch release` again. The full CI run of an open release starts over.

If one task alone is past the limit, the owner decides whether to release in
parts. Never push or fast-forward the default branch directly.

## Manual commands

For an existing task, where no command of the skill does the job.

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
