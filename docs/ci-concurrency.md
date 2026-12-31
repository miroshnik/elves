---
paths:
  - "**/.github/workflows/**"
---

# CI: parallel tasks — the rule and workflow fragments

Claude Code loads this rule with GitHub Actions workflows. Branches and PRs run
independently. A queue is only for a shared resource: a deploy environment, a
shared database, an external service with limits.

- **Branches and PRs** have a `concurrency` group by PR number or branch with
  `cancel-in-progress: true`, so a push cancels only the branch's own old run.
  With batches (`"batch": true`) add `branches-ignore: ['batch/**']` to
  `pull_request`.
- **Runs on `main`, tags and manual runs are never cancelled,** because an
  interrupted deploy is worse than an extra run. Give them `queue: max`: by
  default GitHub keeps only one waiting run and drops it for the next.
- **A deploy job** has the group `deploy-<env>`, shared by all workflows of the
  repository, and `queue: max`.
- **CI and deploy are different workflows,** because `queue: max` can't be used
  with `cancel-in-progress: true`. It holds up to 100 waiting runs and works in
  `jobs.<id>.concurrency` too, also for a job with `uses:`.

```yaml
# ci.yml — branches and PRs in parallel; a branch's stale run is cancelled
on:
  pull_request:
concurrency:
  group: ci-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true
```

```yaml
# cd.yml — main, tags, manual runs: nothing is cancelled, runs wait in a queue
on:
  push:
    branches: [main]
    tags: ["v*"]
  workflow_dispatch:
concurrency:
  group: cd-${{ github.ref }}
  queue: max
jobs:
  deploy-dev:
    timeout-minutes: 30 # a hung deploy step doesn't hold the queue for 6 hours
    concurrency:
      group: deploy-dev # environment = queue, shared by all workflows
      queue: max # the next deploy doesn't evict a pending one
```

If you can't split CI and deploy now:

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

This doesn't interrupt a running deploy on `main`. But of three merges in a row
the third run drops the second one, which is still waiting: the third deploys
both, and the second commit has no CI status on `main`.
