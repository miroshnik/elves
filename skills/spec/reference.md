# spec — what `--help` and the output don't say

The reasons are in `tests/capabilities/spec` of Elves.

## Writing prose — `<topic>.md`, `<section>.md` and JSDoc

On a page the md files say why, the `describe` headings say what the system can
do, and the tests under them say what checks it.

| Where the prose is               | Where it goes in `docs/spec`                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `<topic>.md`, `<section>.md`     | the intro under the heading of the topic or the section, its own headings below; the first paragraph is also the line in the index |
| JSDoc right before `describe`    | a paragraph under its heading                                                                                                      |
| JSDoc right before `it` / `test` | a `>` quote under the test line                                                                                                    |

```md
<!-- tests/capabilities/billing/billing.md -->

Billing: a customer receives a monthly invoice and pays it by card or bank transfer.

The accountant doesn't issue invoices by hand: they arrive by themselves on the
first day of the month; a manual invoice is an exception for one-off services.
```

```ts
// tests/capabilities/billing/invoices.test.ts
import { describe, it } from "bun:test";

/** A partial month is charged in proportion to its days. */
describe("An invoice is issued by itself on the first day of the month", () => { … });
describe("A paid invoice is closed without the accountant", () => { … });
```

- The headings alone should say what the capability can do. The page keeps the
  order of the file: put the most important `describe` first. The same
  `describe` in several files of a section is one heading.
- A test file with the name of its topic (`billing.test.ts`) has the topic's own
  statements. They go right under `<topic>.md`, before the sections.
- JSDoc is one to three sentences that the name doesn't say, not a retelling of
  the test. `//`, `/* … */`, block tags (`@see`, `@param`) and everything after
  the first tag stay in the code: file names, issue numbers, the setup of the
  test.
- Only whitespace and comments may stand between a JSDoc and its call. A JSDoc
  before the imports is a file header and isn't taken: move it to the md.
- The JSDoc of `it.each` and `describe.each` isn't taken, because the report has
  the substituted name and the source has the placeholder.
- A marker `<!-- spec: sequence-<id> -->` in an md puts the diagram of that
  scenario into the text.

## spec-diff — how tests are matched

- **The same test** has the same place (`<folder>#<section>`), chain of
  `describe`s and name. Another file of the section isn't a change. Another
  section or folder is a removed and an added requirement.
- **A rename** («Changed») is a test of the same file with the same body, or
  with a name similar by 0.6 or more under the same `describe`. In the same
  place it is also the same name under another `describe`. Anything less alike
  is removed and added: hiding a removed requirement is worse than showing a
  rename twice.
- **A move into the tree** is a test from outside `tests/` that came in with the
  same chain and name. Moves are counted per folder, not listed. A test renamed
  on the way is added. An old file that still has tests is named under «Outside
  the tree».
- **A scenario** is found by the `it` name or by "describe › it", whatever the
  case, the outer quotes and a mark at the end, in all folders that have it. The
  scenario of a harness check is the `describe` around a new or changed call of
  `invariant`, `examples`, `deadCode` or `architecture`.
- The model and the exceptions are read by importing the file of the revision. A
  module that imports beyond its own folder isn't read, and its decisions aren't
  shown.

## test-red

- It checks the tests that `spec-diff` shows as added. A file that doesn't load
  on the base is red. The helpers in `tests/` are the PR's, the dependencies are
  those of the base's lockfile. A test that is skipped there or isn't found
  under its static name gets an `○` line.
- A mark on a `describe` covers all its tests.
- In a batch the mark means "the behavior is in `main` already". What another
  task of the batch brought needs no mark.

## What static parsing doesn't see

- A name is a literal, a template without substitutions or a concatenation of
  these. It is the first argument of `describe`, `it`, `test`, `suite`,
  `context` and their variants. For `.each`, `.for`, `.if`, `.runIf`, `.skipIf`
  and `.todoIf` it is that of the second call, with the placeholder as written.
- A test behind an unknown modifier or a wrapper function of the project isn't
  found. A file that doesn't parse gets a line in stderr with the place.
- Merge the blob reports of Playwright's shards before `spec-doc` (`ci.md`): it
  splits a file between shards, and the tests would be in the order of the
  reports.

## `docs/spec` — built, not committed, not published

A generated file starts with the line `<!-- spec-doc: … -->`. A page without it
is someone's own and is left alone. If `docs/spec` is still in git, run
`git rm -r --cached docs/spec` and add a line to `.gitignore`.
