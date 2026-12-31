---
name: spec
description: "Specification from tests: the canon (canon.md), scripts and a library of deterministic checks (harness.ts). spec-doc builds readable pages from test reports; spec-diff prints which test names a PR removes, renames and adds; precommit runs all checks before a commit; test-red and test-break prove that a test can fail; test-entry-points finds entry points without a test; lint-rules checks the lint settings; test-shard and ci-last-green divide Playwright tests between CI shards. When — before a commit and before creating a PR; in CI on a PR; reading a project's spec; wiring spec into a project's CI; a convention must hold for every item, not an example; proving a test catches a breakage; asked what the system does or which requirements a PR removes — even if 'specification' wasn't said."
allowed-tools: Bash(bun *skills/spec/scripts/spec-doc.ts *) Bash(bun *skills/spec/scripts/spec-diff.ts *) Bash(bun run spec:*) Bash(bun run test:entry-points*) Bash(bun *skills/spec/scripts/test-entry-points.ts *) Bash(bun *skills/spec/scripts/test-break.ts *) Bash(bun *skills/spec/scripts/lint-rules.ts *) Bash(git status *) Bash(git diff *)
---

# spec — the specification is the tests

The specification of a project is its `tests/` tree with the names of the
tests. Where to read:

- `canon.md`: what a decision is, where its test goes and how it is named;
- `checks.md`: which deterministic check holds a decision and how to wire it;
- `ci.md`: `package.json` scripts, the workflow, shards and batches;
- `reference.md`: prose for the pages, how renames and scenarios are matched,
  what static parsing doesn't see;
- the script's `--help`: its flags, output and exit codes.

## Which script when

| Moment                                                              | Action                                                                                                                                                                                                                      |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before a commit                                                     | `elves precommit`                                                                                                                                                                                                           |
| Before a PR                                                         | A test run with reports (section "Reports"), `spec-doc --strict` over them, then `spec-diff --scenarios <task body>`. Its output goes into the PR body; after new commits with tests print it again and replace the section |
| Read a project's spec                                               | the `tests/` tree: `<topic>.md`, `<section>.md` and the test names; as pages — `docs/spec`, which `spec-doc` builds from a run's reports (in CI the run has them as the artifact `docs-spec`)                               |
| Asked for documentation or "what does the system do"                | `spec-doc <report> --stdout`                                                                                                                                                                                                |
| Asked which requirements a PR removed                               | `spec-diff`, its first list                                                                                                                                                                                                 |
| A convention for all items (mutations, routes, files)               | See the section "Checks"                                                                                                                                                                                                    |
| A lint rule fragment changed                                        | `lint-rules --write`                                                                                                                                                                                                        |
| Prove that a check can fail (an inherited test, a "covered" review) | `test-break`, with a break aimed at that check                                                                                                                                                                              |
| The tests that a PR adds must fail on the base                      | `test-red`; `github pr premerge` runs it                                                                                                                                                                                    |
| Find entry points that no test calls                                | `test-entry-points`, after all tests and shards                                                                                                                                                                             |
| CI shards                                                           | `ci-last-green` and `test-shard`; only the workflow calls them                                                                                                                                                              |
| A project moves to a specification from tests                       | `ci.md`, "Wiring a project"                                                                                                                                                                                                 |

In a project call its own scripts, `bun run spec:doc` and `bun run spec:diff`,
and the others as `bun --no-env-file node_modules/.bin/elves <script>`: this is
the version of the package that CI runs. In a repository without the package use
`bun --no-env-file <skill dir>/scripts/<script>.ts`.

## Reports

| Runner                                          | Command                                                                                       |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `bun test`                                      | `bun test --reporter=junit --reporter-outfile=.test-report.xml`                               |
| Playwright                                      | `PLAYWRIGHT_JSON_OUTPUT_NAME=.test-playwright.json bun --bun playwright test --reporter=json` |
| Playwright before a PR, the names without a run | `bun --bun playwright test --list --reporter=json > .test-playwright.json`                    |

The last one shows every test as skipped. This is enough for `--strict`, but not
for pages that people read. A report of Vitest or Jest is an unknown format.

## Checks

`checks.md` has the table "what to check — with what": `invariant` over a
registry, a lint rule (`examples` with `bunLinter`, fragments that `lint-rules`
puts together into `bunfig.toml`, `lintRules` over the result), the
architecture model, entry points, dead code, environment variables, scenarios.
Look there before you write a check by hand.

## Where agents go wrong

- The base is stale. Run `git fetch origin` before `spec-diff`; in a batch add
  `--base origin/<batch branch>`.
- A test whose name is a variable or a template with a substitution isn't in
  the lists, and a line in stderr says so. Give it a literal name.
- Tests that the harness generates get their names only in a run. In
  `spec-diff` look for the check itself, not for its tests.
- `spec-doc` warns that `names.exceptions` isn't read: delete that directory or
  file.
- `bun test` doesn't report the reason of a skip. Keep it in the name of the
  test or in a comment next to it.
