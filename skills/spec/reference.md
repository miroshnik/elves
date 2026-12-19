# spec — what `--help` and the output don't say

Flags, output and exit codes — each script's `--help`; the reasons — the
decisions' md in Elves (`tests/capabilities/spec`).

## Writing prose — `<topic>.md`, `<section>.md` and JSDoc

A page answers three questions: why — the md files, what it can do — the
`describe` headings, what checks it — the tests, collapsed under them.

| Where the prose is               | Where it goes in `docs/spec`                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `<topic>.md`, `<section>.md`     | the intro under the topic's or the section's heading (md headings go under it); the first paragraph is the line in the index |
| JSDoc right before `describe`    | a paragraph under its heading                                                                                                |
| JSDoc right before `it` / `test` | a `>` quote under the test line                                                                                              |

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

- The headings alone show what the capability can do; the most important
  `describe` goes first: the page keeps the file's order. The same `describe`
  in several files of a section is one heading.
- A test file named after its topic (`billing.test.ts`) holds the topic's own
  statements: they go right under `<topic>.md`, before the sections.
- JSDoc — one to three sentences the name doesn't say, not a retelling of the
  test. `//`, `/* … */`, block tags (`@see`, `@param`) and everything after the
  first of them stay in the code: file names, issue numbers, the test's setup.
- Between a JSDoc and its call — only whitespace and comments. The file's first
  JSDoc followed by an import is a file header: it isn't taken, move it to the
  md.
- The JSDoc of `it.each` and `describe.each` isn't taken: the report has the
  substituted name, the source — the placeholder.
- A marker `<!-- spec: sequence-<id> -->` in an md puts that scenario's diagram
  into the story.

## spec-diff — how tests are matched

- **The same test** — the same place (`<folder>#<section>`), `describe` chain
  and name. Another file of the section isn't a change; another section or
  folder is a removed and an added requirement.
- **A rename** («Changed») — in the same file: the same body, or a name similar
  by 0.6 and more under the same `describe`; in the same place: the same name
  under another `describe`. Anything less alike is removed and added: hiding a
  removed requirement is worse than showing a rename twice.
- **A move into the tree** — a test that was outside `tests/` and came in with
  the same chain and name: a count per folder, not a list. Renamed on the way —
  added; the old file left with some tests — it is named under «Outside the
  tree».
- **A scenario** is found by the `it` name or "describe › it", without regard to
  case, outer quotes and a trailing mark; in several folders — all its tests. A
  scenario of a harness check — by the `describe` around a new or changed
  `invariant`, `examples`, `deadCode` or `architecture` call.
- The model and the exceptions are read by importing the revision's file: a
  module that imports beyond its own folder isn't read, its decisions aren't
  shown.

## spec-red

- Checked — `spec-diff`'s added tests; a file that doesn't load on the base (it
  imports what the PR adds) is red. The helpers in `tests/` are the PR's, the
  dependencies — by the base's lockfile. Skipped there or not found under its
  static name — an `○` line.
- The mark on a `describe` covers all its tests; without a number or a reason,
  or not right before a test — `❌`.
- In a batch the mark means "the behavior is in `main` already": what another
  task of the batch brought needs none.

## What static parsing doesn't see

- A name is a literal, a template without substitutions or their
  concatenation — the first argument of `describe`, `it`, `test`, `suite`,
  `context` and their variants; for `.each`, `.for`, `.if`, `.runIf`, `.skipIf`,
  `.todoIf` — of the second call, with the placeholder as it is written.
- A test behind an unknown modifier or a wrapper function of the project isn't a
  test for the scanner. A file that doesn't parse — a line in stderr with the
  place.
- Playwright's shard reports aren't passed to `spec-doc` one by one: it splits a
  file between shards, and the order of tests would follow the order of the
  reports — merge its blob reports first (`ci.md`).

## `docs/spec` — built, not committed, not published

Generated files carry a `<!-- spec-doc: … -->` first line; a page without it is
someone's own and is left alone. A project where `docs/spec` is
still in git: `git rm -r --cached docs/spec` and a line in `.gitignore`.
