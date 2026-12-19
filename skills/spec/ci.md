# A project's CI with the spec skill — workflow fragment

The "Wiring into a repository" section of `SKILL.md`, item 4: a project on
Bun, standards and architecture in one `test-spec` job, the rest of
`bun test` in 3 shards, Playwright in 2 — a shard's files by the last green
run's durations (section "Shards by durations");
concurrency — per `docs/ci-concurrency.md`. Bun is every job's environment:
`oven-sh/setup-bun@v2`, the install — `bun install --frozen-lockfile`, the
project's scripts — `bun run <script>`, Playwright's runner — `bun --bun
playwright test` (`docs/bun.md`), its other commands — `bunx playwright`.
`test-spec` runs the `test:spec` script once per run, without shards and
browsers: standards and architecture are static checks over the code
(`checks.md`); `unit` runs `test`, which excludes them, `e2e` — only the
browser tests. The jobs call the project's scripts, not the runner directly:
the split between `test` and `test:spec` is in one place, and locally the
same scripts run what CI runs. The scripts are wrapped in `slot` (the `slot`
skill; no queue in CI). `bun test` writes a JUnit report per job, Playwright — blob reports; the
`spec` job merges Playwright's with its own tool, takes the JUnit reports as
they are, builds `docs/spec` with `--strict` — the check of the tree and the
names — and uploads it as the run's artifact `docs-spec`: the flow builds
the pages, what happens to them next — a site, a branch, nothing — is the
project's own step. The skill's scripts are the project's package
(`@miroshnik/elves` in `devDependencies`). A job with the project's
dependencies calls them `bun --no-env-file node_modules/.bin/elves <script>`
— a step doesn't see `node_modules/.bin`; `spec-diff` doesn't install the
project's dependencies — it takes the package alone at the project's version,
`bunx @miroshnik/elves@<version>`. `spec-diff` is its own light job next to
the tests: git history and Bun — the names come from the sources of the two
revisions, a test only a run names (a harness registry item) isn't in the
lists.

```yaml
on:
  pull_request:
  push:
    branches: [main]

concurrency: # main — a run gets its own group: it doesn't wait and isn't displaced
  group: ci-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  test-spec: # standards and architecture — once per run, no shards: green or red in a minute
    runs-on: ubuntu-latest
    timeout-minutes: 15 # a hung step fails the run, not at GitHub's 6 hours
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
        timeout-minutes: 10
      - run: bun run test:spec --reporter=junit --reporter-outfile=.spec-report-spec.xml
      - uses: actions/upload-artifact@v7
        with: { name: spec-junit-spec, path: .spec-report-spec.xml, retention-days: 1, include-hidden-files: true }
      - uses: actions/upload-artifact@v7 # example code and exception reasons — for spec-doc
        with: { name: spec-meta-spec, path: .spec-meta/, retention-days: 1, include-hidden-files: true }

  unit:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions: { contents: read, actions: read } # spec-run and gh run download: the last green run's reports
    strategy:
      fail-fast: false
      matrix: { shard: [1, 2, 3] }
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
        timeout-minutes: 10
      # one source for all shards: the run green by this run's start; no continue-on-error — a shard split by count
      # next to shards split by durations would lose files, a failure is a red shard to re-run
      - name: the last green run's reports — durations for the shard
        env: { GH_TOKEN: '${{ github.token }}' }
        run: |
          run=$(bun --no-env-file node_modules/.bin/elves spec-run --artifact spec-reports)
          [ -z "$run" ] || gh run download "$run" --name spec-reports --dir .spec-last
      # bun test splits the script's files itself by the last run's times; this shard's go to the first file, absent in every shard
      - run: |
          timings=(--timings=.spec-timings-${{ matrix.shard }}.json); for t in .spec-last/.spec-timings-*.json; do timings+=("--timings=$t"); done
          bun run test --shard=${{ matrix.shard }}/${{ strategy.job-total }} "${timings[@]}" --update-timings --reporter=junit --reporter-outfile=.spec-report-${{ matrix.shard }}.xml
      - uses: actions/upload-artifact@v7
        with:
          name: spec-junit-${{ matrix.shard }}
          path: |
            .spec-report-*.xml
            .spec-timings-*.json
          retention-days: 1
          include-hidden-files: true
      - uses: actions/upload-artifact@v7 # entry-point log — for spec-claims
        with: { name: 'spec-journal-unit-${{ matrix.shard }}', path: .spec-journal/, retention-days: 1, include-hidden-files: true }
      - uses: actions/upload-artifact@v7 # example code and exception reasons — for spec-doc
        with: { name: 'spec-meta-unit-${{ matrix.shard }}', path: .spec-meta/, retention-days: 1, include-hidden-files: true }

  e2e:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions: { contents: read, actions: read }
    strategy:
      fail-fast: false
      matrix: { shard: [1, 2] }
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
        timeout-minutes: 10
      - run: bunx playwright install --with-deps # browsers and apt packages
        timeout-minutes: 10
      - name: the last green run's reports — durations for the shard
        env: { GH_TOKEN: '${{ github.token }}' }
        run: |
          run=$(bun --no-env-file node_modules/.bin/elves spec-run --artifact spec-reports)
          [ -z "$run" ] || gh run download "$run" --name spec-reports --dir .spec-last
      # only the browser tests: no test or test:spec step here; the login project (dependencies) runs in every shard by itself
      - run: |
          PLAYWRIGHT_JSON_OUTPUT_NAME=.spec-files.json bun --bun playwright test --list --reporter=json
          files=$(bun --no-env-file node_modules/.bin/elves spec-shard --shard ${{ matrix.shard }}/${{ strategy.job-total }} --runner playwright --list .spec-files.json --report .spec-last/.spec-playwright.json)
          [ -n "$files" ] || { echo "shard ${{ matrix.shard }}: no files"; exit 0; }
          list=(); while IFS= read -r f; do list+=("$f"); done <<< "$files"
          bun --bun playwright test "${list[@]}" --reporter=dot,blob
      - uses: actions/upload-artifact@v7
        with: { name: 'playwright-blob-${{ matrix.shard }}', path: blob-report/, retention-days: 1 }
      - uses: actions/upload-artifact@v7
        with: { name: 'spec-journal-e2e-${{ matrix.shard }}', path: .spec-journal/, retention-days: 1, include-hidden-files: true }

  spec:
    needs: [test-spec, unit, e2e]
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
        timeout-minutes: 10
      - uses: actions/download-artifact@v8 # the bun test reports and times — into the root, as they are
        with: { pattern: spec-junit-*, merge-multiple: true }
      - uses: actions/download-artifact@v8
        with: { pattern: playwright-blob-*, path: playwright-blob, merge-multiple: true }
      - uses: actions/download-artifact@v8
        with: { pattern: spec-journal-*, path: .spec-journal, merge-multiple: true }
      - uses: actions/download-artifact@v8
        with: { pattern: spec-meta-*, path: .spec-meta, merge-multiple: true }
      - run: bun run spec:claims # every entry point is called by a capability test; the report goes to spec:doc
      - run: bunx playwright merge-reports --reporter=json playwright-blob
        env: { PLAYWRIGHT_JSON_OUTPUT_NAME: .spec-playwright.json }
      - run: bun run spec:doc
      - uses: actions/upload-artifact@v7 # the built pages: what to do with them is the project's step
        with: { name: docs-spec, path: docs/spec/, retention-days: 1 }
      - if: github.event_name == 'pull_request'
        uses: actions/upload-artifact@v7 # the next run's shard durations
        with:
          name: spec-reports
          path: |
            .spec-playwright.json
            .spec-timings-*.json
          retention-days: 1
          include-hidden-files: true

  spec-diff:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v7
        with: { fetch-depth: 0 } # merge-base with the base branch
      - uses: oven-sh/setup-bun@v2
      - run: | # the project's version of the package, without its dependencies
          elves="bunx @miroshnik/elves@$(jq -r '.devDependencies["@miroshnik/elves"]' package.json)"
          $elves spec-diff --base "origin/${{ github.base_ref }}" --full >> "$GITHUB_STEP_SUMMARY"
```

Every job has `timeout-minutes`, and a step that installs packages from the
network (`bun install`, `playwright install --with-deps` — browsers and apt
packages) has its own: without them GitHub holds a job on a hung mirror for 6
hours, and the agent's `ci-wait` waits all that time. The limits leave room
over a usual run — raise them to the project's durations, don't drop them.

The `.spec-*` reports and logs are hidden files: `upload-artifact` skips them
without `include-hidden-files: true`, and the artifact comes out empty.

No Playwright — no `e2e` job, no steps for it in `spec` and no second report
in `spec:doc`. No shards — `unit` without the matrix and the shard steps,
`bun run test --reporter=junit --reporter-outfile=.spec-report-1.xml`; `test-spec` stays a job
of its own: it doesn't wait for the long branch, and a broken standard is
visible in a minute.
Elves' own `.github/workflows/ci.yml` is on Bun too, but no model: Elves is
the package itself — it runs the scripts from its tree, not
`node_modules/.bin/elves` — and one job runs the whole suite in
`bun test --parallel` workers ordered by `--timings`, without shards
and an `e2e` job.

The `main` run is in its own group (`github.run_id`): the tests need no shared
resource, and `queue: max` doesn't combine with cancelling PR runs in one
workflow. A deploy needs merge order — a separate workflow
(`docs/ci-concurrency.md`).

## Shards by durations

`bun test --shard=k/n --timings=<file>…` splits the files between shards by
their durations itself, `--update-timings` writes the run's. Playwright's
`--shard` doesn't look at time: it cuts the suite in a row by the count of
tests, the heavy tests of one folder land in one shard, the PR waits for it —
its step lists the files (`playwright test --list`), `spec-shard` lays them
out greedily — the longest into the lightest shard — and prints the shard's
filters, the runner gets them as positional arguments.

- Durations — the `spec-reports` artifact of the `spec` job (the bun test
  shards' `.spec-timings-<k>.json` and the merged `.spec-playwright.json`):
  `spec-run --artifact` finds the newest green run with it, `gh run download`
  fetches it — hence `actions: read`. It is uploaded on PRs and lives a day:
  no artifact (the first run, a day without PRs) — the files split by count:
  both bun test and `spec-shard` skip a missing file.
- bun test's times — a file per shard. All `--timings` files are read
  together, `--update-timings` writes the first one and, under `--shard`,
  only this shard's files: the first is the shard's own new file, then come
  the last run's. A shard that had another shard's times among its inputs, or
  its own from before, would split differently from the others.
- One source for all shards of a run. "The newest green run" changes while
  the shards reach the step: a run that finished between two shards'
  requests gave them different layouts — files ran in two shards or in
  none, and CI stayed green without them. In Actions `spec-run` takes the
  newest run green by the start of the current run's first attempt
  (`GITHUB_RUN_ID`): one answer whenever a shard asks; a re-run of failed
  jobs gets the source of the passed shards it keeps; a re-run of the source
  itself counts by its attempt started by then. Hence no
  `continue-on-error` on the step: a shard split by count next to shards
  split by durations loses files the same way — a `gh` failure is a red
  shard, re-run it. Re-running failed jobs a day later, when the reports
  have expired, — re-run all jobs.
- The files bun test splits are the `test` script's: its
  `--path-ignore-patterns` apply before `--shard`, no list repeats them.
- An empty Playwright shard (more shards than files) doesn't start the runner:
  without filters it would run everything; an empty `bun test --shard` runs
  nothing, code 0.
- A Playwright filter — an escaped regular expression anchored at the end of
  the path. One that also takes another file (`e2e/a.spec.ts` ends
  `e2e/sub/e2e/a.spec.ts`) — both go into one shard, a stderr line says so.
- A Playwright dependency project (login before the tests) runs in every
  shard: the runner adds dependencies without the filters.
- A JUnit report per shard: `bun test --shard` doesn't split a file, so the
  `spec` job passes the shards' reports to `spec-doc` as they are
  (`spec-doc` puts files by path, a file's tests — in the report's order).
- The unit is a file: a file longer than a shard's share stays the bound —
  split the file.

## Batches — no CI on a PR into a batch branch

A dispatcher may release its tasks as one batch (#645): executors branch off
the batch branch `batch/<YYYY-MM-DD>-<k>` and open their PRs into it, the
batch reaches `main` by one release PR. CI runs once per batch, on what goes
into `main`: the release PR and `main` itself. A PR into the batch branch
starts no workflow (#676): its gate is the checks the executor runs before a
commit (`docs/testing.md`, "Run and result") and `github pr premerge` — the
fast checks on the merge with a batch branch that moved on. `on:` leaves the
batch branch out, the jobs of the full set have no condition on the base,
their steps don't change:

```yaml
on:
  pull_request:
    branches-ignore: ['batch/**'] # a PR into a batch branch — no run: the checks before a commit and pr premerge
  push:
    branches: [main] # a merge into the batch branch starts nothing either

jobs:
  test-spec: # the full set: a PR into main, the release among them, and main
    # … the steps as above
  unit:
    # …
  e2e:
    # …
```

- **Why no run**: the executor has run the checks before a commit on the
  same code, `pr premerge` — the fast ones on the merge with the batch
  branch; the same set a second time in CI catches nothing new and only holds
  the executor's slot while it waits for the run.
- **What only the release sees**: tests that reach the code not by an import
  (a script run as a process, a file read from disk, an app behind its
  server — the agent runs them by path before the commit), e2e of unchanged
  specs that open changed app code, `test:slow`. Such a red shows up on the
  release PR; the guilty task fixes it in the batch (#650).
- **`branches-ignore`, not `branches: [main]`**: any other PR — a session
  outside the dispatcher, a hotfix, a stack — gets the full set, as before.
- **Required checks — on the default branch only** (the `elves` ruleset of
  `github project fix` is on `~DEFAULT_BRANCH`): a workflow that `on:`
  filtered out reports no checks, and a ruleset with required checks on all
  branches (`~ALL`) would hold a PR into the batch branch as "Expected" — it
  never merges.
- **`concurrency` — as any PR's**: the release PR is in its group by its
  number (`docs/ci-concurrency.md`).
- **The task PR's spec diff is the agent's**: its body is `spec-diff` output
  against the batch branch; the release PR's `spec-diff` names the whole
  batch.
- **`elves check` holds a batch project to it** (`"batch": true` in
  `.agents/elves.json`, an Elves clone too): a `❌` line and exit code 1 for
  a workflow of `.github/workflows/*.y(a)ml` that runs on a PR into a batch
  branch — `on.pull_request` without a branch filter or with one that lets
  `batch/…` in; a paths filter or `types` without `synchronize` — `❌` too,
  it may run.
