---
paths:
  - "**/.github/workflows/**"
---

# CI: parallel tasks — the rule and workflow fragments

A rule Claude Code loads with GitHub Actions workflows. Every branch and PR
runs independently; a queue — only where there is a shared resource (a deploy
environment, a shared database, an external service with limits).

- **Branches and PRs** — a `concurrency` group by PR number or branch,
  `cancel-in-progress: true`: only the branch's own stale run is cancelled.
  With batches (`"batch": true`) — `branches-ignore: ['batch/**']` on
  `pull_request`.
- **`main`, tags and manual runs are never cancelled:** an interrupted deploy
  is worse than an extra run. `queue: max` instead: by default GitHub keeps one
  pending run and evicts it with the next.
- **A deploy job** — the group `deploy-<env>`, shared by all workflows of the
  repository, and `queue: max` too.
- **CI and deploy — in different workflows:** `queue: max` is incompatible
  with `cancel-in-progress: true`. It holds up to 100 pending runs and works
  on `jobs.<id>.concurrency` as well, a job with `uses:` included.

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
    tags: ['v*']
  workflow_dispatch:
concurrency:
  group: cd-${{ github.ref }}
  queue: max
jobs:
  deploy-dev:
    timeout-minutes: 30          # a hung deploy step doesn't hold the queue for 6 hours
    concurrency:
      group: deploy-dev          # environment = queue, shared by all workflows
      queue: max                 # the next deploy doesn't evict a pending one
```

If CI and deploy are in one workflow (they can't be split right now):

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

A running deploy on `main` won't be interrupted this way, but of three merges
in a row the third run evicts the pending second one — the third deploys
everything together, and the second commit is left without a CI status on
`main`.
