# Wiring a project: scripts, CI, shards, batches

## Wiring a project

1. `bunx @miroshnik/elves install` at the project root, the result — into a
   commit.
2. The scripts in `package.json`; of the reports — those the project has:
   ```json
   "test": "bun test --path-ignore-patterns='tests/standards/**' --path-ignore-patterns='tests/architecture/**'",
   "test:standards": "bun test tests/standards tests/architecture",
   "spec:doc": "bun --no-env-file node_modules/.bin/elves spec-doc .test-report*.xml .test-playwright.json .test-entry-points.xml --strict",
   "spec:diff": "bun --no-env-file node_modules/.bin/elves spec-diff",
   "test:entry-points": "bun --no-env-file node_modules/.bin/elves test-entry-points --entries tests/standards/entry-points/entries.ts"
   ```
   Standards and architecture run once, in `test:standards`: static checks over the
   code give the same result in any job. Playwright's `testDir` holds only the
   browser tests; a standard that itself needs a browser is one of them.
3. `.gitignore`: `docs/spec/`, `.test-*.json`, `.test-*.xml`, `.spec-meta/`,
   `.test-journal/`, `blob-report/`, `playwright-blob/`.
4. The workflow below. In a monorepo every package's report goes into one
   `spec:doc`.

## Workflow

A project on Bun with three `bun test` shards and two of Playwright. The jobs
call the project's scripts, so locally the same ones run what CI runs. The
`spec` job uploads the pages as the artifact `docs-spec`; the flow builds them,
what happens to them next — a site, a branch, nothing — is the
project's own step. A red test — `spec` doesn't run, there is nothing to
document; `spec-diff` is apart from it: it needs only git history and the
package, so its section is in the summary even then.

```yaml
on:
  pull_request:
  push:
    branches: [main]

concurrency: # main — a run gets its own group: it doesn't wait and isn't displaced
  group: ci-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  standards: # standards and architecture — once per run, no shards: green or red in a minute
    runs-on: ubuntu-latest
    timeout-minutes: 15 # a hung step fails the run, not at GitHub's 6 hours
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
        timeout-minutes: 10
      - run: bun run test:standards --reporter=junit --reporter-outfile=.test-report-standards.xml
      - uses: actions/upload-artifact@v7
        with:
          {
            name: test-junit-standards,
            path: .test-report-standards.xml,
            retention-days: 1,
            include-hidden-files: true,
          }
      - uses: actions/upload-artifact@v7 # example code and exception reasons — for spec-doc
        with:
          {
            name: spec-meta-standards,
            path: .spec-meta/,
            retention-days: 1,
            include-hidden-files: true,
          }

  unit:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions: { contents: read, actions: read } # ci-last-green and gh run download: the last green run's reports
    strategy:
      fail-fast: false
      matrix: { shard: [1, 2, 3] }
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
        timeout-minutes: 10
      # no continue-on-error: "Shards by durations" below
      - name: the last green run's reports — durations for the shard
        env: { GH_TOKEN: "${{ github.token }}" }
        run: |
          run=$(bun --no-env-file node_modules/.bin/elves ci-last-green --artifact test-reports)
          [ -z "$run" ] || gh run download "$run" --name test-reports --dir .test-last
      # bun test splits the script's files itself by the last run's times; this shard's go to the first file, absent in every shard
      - run: |
          timings=(--timings=.test-timings-${{ matrix.shard }}.json); for t in .test-last/.test-timings-*.json; do timings+=("--timings=$t"); done
          bun run test --shard=${{ matrix.shard }}/${{ strategy.job-total }} "${timings[@]}" --update-timings --reporter=junit --reporter-outfile=.test-report-${{ matrix.shard }}.xml
      - uses: actions/upload-artifact@v7
        with:
          name: test-junit-${{ matrix.shard }}
          path: |
            .test-report-*.xml
            .test-timings-*.json
          retention-days: 1
          include-hidden-files: true
      - uses: actions/upload-artifact@v7 # entry-point log — for test-entry-points
        with:
          {
            name: "test-journal-unit-${{ matrix.shard }}",
            path: .test-journal/,
            retention-days: 1,
            include-hidden-files: true,
          }
      - uses: actions/upload-artifact@v7 # example code and exception reasons — for spec-doc
        with:
          {
            name: "spec-meta-unit-${{ matrix.shard }}",
            path: .spec-meta/,
            retention-days: 1,
            include-hidden-files: true,
          }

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
        env: { GH_TOKEN: "${{ github.token }}" }
        run: |
          run=$(bun --no-env-file node_modules/.bin/elves ci-last-green --artifact test-reports)
          [ -z "$run" ] || gh run download "$run" --name test-reports --dir .test-last
      # only the browser tests: no test or test:standards step here; the login project (dependencies) runs in every shard by itself
      - run: |
          PLAYWRIGHT_JSON_OUTPUT_NAME=.test-files.json bun --bun playwright test --list --reporter=json
          files=$(bun --no-env-file node_modules/.bin/elves test-shard --shard ${{ matrix.shard }}/${{ strategy.job-total }} --runner playwright --list .test-files.json --report .test-last/.test-playwright.json)
          [ -n "$files" ] || { echo "shard ${{ matrix.shard }}: no files"; exit 0; }
          list=(); while IFS= read -r f; do list+=("$f"); done <<< "$files"
          bun --bun playwright test "${list[@]}" --reporter=dot,blob
      - uses: actions/upload-artifact@v7
        with:
          {
            name: "playwright-blob-${{ matrix.shard }}",
            path: blob-report/,
            retention-days: 1,
          }
      - uses: actions/upload-artifact@v7
        with:
          {
            name: "test-journal-e2e-${{ matrix.shard }}",
            path: .test-journal/,
            retention-days: 1,
            include-hidden-files: true,
          }

  spec:
    needs: [standards, unit, e2e]
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
        timeout-minutes: 10
      - uses: actions/download-artifact@v8 # the bun test reports and times — into the root, as they are
        with: { pattern: test-junit-*, merge-multiple: true }
      - uses: actions/download-artifact@v8
        with:
          {
            pattern: playwright-blob-*,
            path: playwright-blob,
            merge-multiple: true,
          }
      - uses: actions/download-artifact@v8
        with:
          { pattern: test-journal-*, path: .test-journal, merge-multiple: true }
      - uses: actions/download-artifact@v8
        with: { pattern: spec-meta-*, path: .spec-meta, merge-multiple: true }
      - run: bun run test:entry-points # its report goes to spec:doc
      - run: bunx playwright merge-reports --reporter=json playwright-blob
        env: { PLAYWRIGHT_JSON_OUTPUT_NAME: .test-playwright.json }
      - run: bun run spec:doc
      - uses: actions/upload-artifact@v7 # the built pages: what to do with them is the project's step
        with: { name: docs-spec, path: docs/spec/, retention-days: 1 }
      - if: github.event_name == 'pull_request'
        uses: actions/upload-artifact@v7 # the next run's shard durations
        with:
          name: test-reports
          path: |
            .test-playwright.json
            .test-timings-*.json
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

The time limits leave room over a usual run — raise them to the project's
durations, don't drop them: GitHub holds a job on a hung mirror for 6 hours.
`upload-artifact` skips hidden files, the `.test-*` ones, without
`include-hidden-files: true`.

No Playwright — no `e2e` job, no steps for it in `spec` and no second report
in `spec:doc`. No shards — `unit` without the matrix and the shard steps,
`bun run test --reporter=junit --reporter-outfile=.test-report-1.xml`;
`standards` stays a job of its own: a broken standard is visible in a minute.

The `main` run is in its own group (`github.run_id`): the tests need no shared
resource. A deploy needs merge order — a separate workflow
(`docs/ci-concurrency.md`).

## Shards by durations

`bun test` splits its files by the times it is given; Playwright's own flag
goes by the number of tests, so `test-shard` gives it the files.

- The durations are the `test-reports` artifact of the newest green run. It is
  uploaded on PRs and lives a day; without it both split by count.
- bun test reads all `--timings` files together and writes the first one, under
  `--shard` — only this shard's files. So the first is the shard's own new file,
  then the last run's, the same in every shard.
- One source for all shards of a run, or files run twice or nowhere while CI
  stays green. `ci-last-green` gives every shard the same answer; its failure must
  fail the step — hence no `continue-on-error`. Re-running failed jobs a day
  later, with the reports expired, — re-run all jobs.
- An empty Playwright shard must not start the runner: without a filter it runs
  everything. An empty `bun test --shard` runs nothing, code 0.
- A dependency project of Playwright (a login before the tests) runs in every
  shard.
- A file longer than a shard's share stays the bound — split the file.

## Batches — no CI on a PR into a batch branch

A dispatcher may release its tasks as one batch: executors open their PRs into
`batch/<YYYY-MM-DD>-<k>`, one release PR brings it to `main`. CI runs once per
batch, on the release PR and on `main`; a task's PR starts no workflow — the
executor has run `elves precommit` and `github pr premerge` on the same code.
Only `on:` differs, the jobs have no condition on the base:

```yaml
on:
  pull_request:
    branches-ignore: ["batch/**"] # its gate is local
  push:
    branches: [main] # a merge into the batch branch starts nothing either

jobs:
  standards: # the full set: a PR into main, the release among them, and main
    # … the steps as above
  unit:
    # …
  e2e:
    # …
```

- **`branches-ignore`, not `branches: [main]`**: any other PR — a session
  outside the dispatcher, a hotfix, a stack — gets the full set.
- **Only the release sees** tests the import graph doesn't lead to, e2e of
  unchanged specs and `test:slow`; the guilty task fixes such a red in the
  batch.
- **Required checks — on the default branch only** (the `elves` ruleset of
  `github project fix`): a filtered-out workflow reports no checks, and a ruleset
  on all branches would hold a PR into the batch branch as "Expected" forever.
- `elves check` holds a project with `"batch": true` to this.
