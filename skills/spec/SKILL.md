---
name: spec
description: Specification from tests — the spec canon (canon.md), deterministic scripts and a checks harness. spec-doc builds docs/spec from runner reports (bun test JUnit, Playwright) and the tests/ tree; spec-diff prints removed, changed and added test names for the PR body; spec-shard splits Playwright's CI shards by the last green run's durations, spec-run finds that run; spec-claims checks entry points against the call log; spec-break proves a check can fail; harness.ts — deterministic checks (registry + invariant). When — before creating a PR; in CI on a PR; reading a project's spec; wiring spec into a project's CI; a convention must hold for every item, not an example; proving a test catches a breakage; asked what the system does or which requirements a PR removes — even if "specification" wasn't said.
allowed-tools: Bash(bun *skills/spec/scripts/spec-doc.ts *) Bash(bun *skills/spec/scripts/spec-diff.ts *) Bash(bun run spec:*) Bash(bun *skills/spec/scripts/spec-claims.ts *) Bash(bun *skills/spec/scripts/spec-break.ts *) Bash(bun *skills/spec/scripts/spec-lint.ts *) Bash(git status *) Bash(git diff *)
---

# spec — documentation from test names, spec diff in the PR

A project's spec is its `tests/` tree and the test names. Where to read:

- what a decision is, where its test goes, how it is named — `canon.md`;
- which deterministic check holds it and how to wire one — `checks.md`;
- `package.json` scripts, the workflow, shards, batches — `ci.md`;
- prose for the pages, how renames and scenarios are matched, what static
  parsing doesn't see — `reference.md`;
- flags, output and exit codes of a script — its `--help`.

## Which script when

| Moment                                                              | Action                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before a commit                                                     | `elves precommit`                                                                                                                                                                                                       |
| Before a PR                                                         | a test run with reports (section "Reports"), `spec-doc --strict` over them, then `spec-diff --scenarios <task body>` — its output goes into the PR body; new commits with tests — print it anew and replace the section |
| Read a project's spec                                               | the `tests/` tree: `<topic>.md`, `<section>.md` and the test names; as pages — `docs/spec`, which `spec-doc` builds from a run's reports (in CI — the run's `docs-spec` artifact)                                       |
| Asked for documentation, "what does the system do"                  | `spec-doc <report> --stdout`                                                                                                                                                                                            |
| Asked which requirements a PR removed                               | `spec-diff`, its first list                                                                                                                                                                                             |
| A convention for all items (mutations, routes, files)               | section "Checks"                                                                                                                                                                                                        |
| A lint rule fragment changed                                        | `spec-lint --write`                                                                                                                                                                                                     |
| Prove that a check can fail (an inherited test, a "covered" review) | `spec-break` — a breakage aimed at that check                                                                                                                                                                           |
| A PR's added tests must be red on the base                          | `spec-red`; `github pr premerge` runs it                                                                                                                                                                                |
| Entry points no test calls                                          | `spec-claims`, after all tests and shards                                                                                                                                                                               |
| CI shards                                                           | `spec-run` and `spec-shard` — only the workflow calls them                                                                                                                                                              |
| A project moves to a test spec                                      | `ci.md`, "Wiring a project"                                                                                                                                                                                             |

In a project call its own scripts — `bun run spec:doc`, `bun run spec:diff`,
the rest as `bun --no-env-file node_modules/.bin/elves <script>`: the package
version there is the one CI runs. The skill directory's
`bun --no-env-file <skill dir>/scripts/<script>.ts` is for a repository without
the package.

## Reports

| Runner                                       | Command                                                                                       |
| -------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `bun test`                                   | `bun test --reporter=junit --reporter-outfile=.spec-report.xml`                               |
| Playwright                                   | `PLAYWRIGHT_JSON_OUTPUT_NAME=.spec-playwright.json bun --bun playwright test --reporter=json` |
| Playwright before a PR — names without a run | `bun --bun playwright test --list --reporter=json > .spec-playwright.json`                    |

The last one shows every test as skipped: enough for `--strict`, not for pages
to read. A Vitest or Jest report is an unknown format.

## Checks

`checks.md` has the table "what to check — with what": `invariant` over a
registry, a lint rule (`examples` with `bunLinter`, fragments that `spec-lint`
assembles into `bunfig.toml`, `lintRules` over the result), the architecture
model, entry points, dead code, environment variables, scenarios. Before
writing a check by hand, look there.

## Where agents go wrong

- The base is stale: `git fetch origin` before `spec-diff`, in a batch —
  `--base origin/<batch branch>`.
- A test named by a variable or a template with a substitution isn't in the
  lists: a line in stderr says so — give it a literal name.
- Tests the harness generates are named only by a run: in `spec-diff` look for
  the check itself, not for its tests.
- `spec-doc` warns that `names.exceptions` isn't read — delete that directory or
  file.
- `bun test` drops the reason of a skip: keep it in the test's name or in a
  comment next to it.
