# Wiring a project: scripts, CI, shards, batches

## Wiring a project

1. Run `bunx @miroshnik/elves install` at the project root and commit the
   result.
2. Add the scripts to `package.json`, with the reports that the project has:
   ```json
   "test": "bun test --path-ignore-patterns='tests/standards/**' --path-ignore-patterns='tests/architecture/**'",
   "test:standards": "bun test tests/standards tests/architecture",
   "spec:doc": "bun --no-env-file node_modules/.bin/elves spec-doc .test-report*.xml .test-playwright.json .test-entry-points.xml --strict",
   "spec:diff": "bun --no-env-file node_modules/.bin/elves spec-diff",
   "test:entry-points": "bun --no-env-file node_modules/.bin/elves test-entry-points --entries tests/standards/entry-points/entries.ts"
   ```
   Standards and architecture run once, in `test:standards`, because static
   checks over the code give the same result in any job. Playwright's `testDir`
   has only the browser tests, with the standards that need a browser.
3. Add to `.gitignore`: `docs/spec/`, `.test-*.json`, `.test-*.xml`,
   `.spec-meta/`, `.test-journal/`, `blob-report/`, `playwright-blob/`.
4. Add the workflow below. In a monorepo the reports of all packages go into one
   `spec:doc`.

## Workflow

An example with three shards of `bun test` and two of Playwright. The jobs call
the project's scripts, so the same scripts give the same checks locally. The
`spec` job uploads the pages as the artifact `docs-spec`. The flow builds them,
what happens to them next — a site, a branch, nothing — is the project's own
step. If a test is red, `spec` doesn't run. `spec-diff` needs only git history
and the package, so its section is in the summary even then.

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

The time limits are longer than a usual run. Raise them if needed, but don't remove them: GitHub keeps a job that hangs for 6 hours. Without
`include-hidden-files: true` `upload-artifact` skips the `.test-*` files.

Without Playwright remove the `e2e` job, its steps in `spec` and its report in
`spec:doc`. Without shards remove the matrix and the shard steps from `unit` and
run `bun run test --reporter=junit --reporter-outfile=.test-report-1.xml`.
`standards` stays a separate job.

A run on `main` has its own group (`github.run_id`), because the tests share no
resource. A deploy follows the order of merges in a separate workflow
(`docs/ci-concurrency.md`).

## Shards by durations

`bun test` divides its files by the times that it is given. Playwright's own
flag goes by the number of tests, so `test-shard` chooses the files for it.

- The durations are in the artifact `test-reports` of the newest green run. PRs
  upload it, and it lives a day. Without it both divide by count.
- bun test reads all `--timings` files together and writes the first one; with
  `--shard` it writes only the files of this shard. So the first is a new file
  of the shard, and after it come those of the last run, the same in every
  shard.
- All shards of a run need one source of durations. Otherwise a file runs twice
  or nowhere, while CI stays green. `ci-last-green` gives every shard the same
  answer. If it fails, the step must fail, so there is no `continue-on-error`. A
  day later the reports have expired: re-run all jobs then, not only the failed.
- Don't start Playwright for an empty shard: without a filter it runs
  everything. `bun test` with an empty `--shard` runs nothing and returns 0.
- A dependency project of Playwright, such as a login before the tests, runs in
  every shard.
- A file that is longer than a shard's share can't be divided: split it.

## Batches — no CI on a PR into a batch branch

A dispatcher may release its tasks as one batch. The executors open their PRs
into `batch/<YYYY-MM-DD>-<k>`, and one release PR brings the batch to `main`. CI
runs on the release PR and on `main`. The PR of a task starts no workflow,
because the executor has run `elves precommit` and `github pr premerge` on the
same code. Only `on:` is different:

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

- **Use `branches-ignore`, not `branches: [main]`,** so that any other PR gets
  the full set: from a session outside the dispatcher, a hotfix, a stack.
- **Some failures only the release sees:** tests that the import graph doesn't
  lead to, e2e of unchanged specs and `test:slow`. The guilty task fixes them in
  the batch.
- **Require checks only on the default branch** (the `elves` ruleset of
  `github project fix`). A workflow that is filtered out reports no checks, and
  with a ruleset on all branches a PR into the batch would wait forever.
- `elves check` checks this in a project with `"batch": true`.
