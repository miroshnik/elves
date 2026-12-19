# Specification — decisions

The rule in full; the core keeps a paragraph of it. Read it before writing a
test, a check, an exception or a standard. Wiring a mechanism — `checks.md`,
CI — `ci.md`, which script when — `SKILL.md`.

A project's spec is **decisions with a deterministic check**, functional and
non-functional: what the system does, what it's made of, which rules the code
obeys and which qualities it holds. A check is how the system should work,
code is how it does work: whatever the code is, that's how the system works,
so code can't be the source of what should be. The source of what should be is
a decision and its trace (an issue, a commit with a reason); code only shows
which decision was made, and a test "from code" is written only when the trace
exists. There are no separate specifications: a decision exists only while a
mechanism checks it — a test, a lint rule, a check over the architecture
model. **No check — no decision; no decision — no code:** behavior without a
check may be changed without agreement, but removing what people use — only
by a decision in an issue; a standard without a check doesn't apply; code that
no decision claims is dead and is deleted.

- **A decision is a topic with sections, its home — the topic's folder.** A
  topic is the subject decisions are about, a section — one statement about
  it, as files in the topic folder, not a subfolder (a subfolder is a
  monorepo package, below). One anatomy for all kinds:
  ```
  tests/<root>/<topic>/
    <topic>.md                     why the subject; the first paragraph — the table of contents
    <section>.md                   why the section: the reason, rejected alternatives
    <section>.test.ts              the section's statements; also <section>.e2e.ts, <section>.<part>.test.ts
    <package>/<section>.test.ts    monorepo (below)
    exceptions/<section>/<element>.json
  ```
  - `<topic>.md` — the subject in one phrase in its first paragraph, then for
    whom and why; `<section>.md` — the section's reason and rejected
    alternatives, a file of its own, not a heading in `<topic>.md`: parallel
    tasks don't meet in one file. Test files have no JSDoc headers;
  - `<section>.test.ts` — the section's statements: its part of the page
    follows the order of the `describe`s; `<section>.e2e.ts` comes right
    after it (the units open the part), then `<section>.<part>.*`;
  - a topic of one section has the same anatomy — `<topic>.md` and a section
    with a name of its own;
  - the mechanism — in the same folder: a lint rules fragment, an ast-grep
    `rule.yml`; the project's tool configs only collect them from the tree — a
    rule has one home;
  - `exceptions/<section>/` — exceptions for elements without a file of their
    own, one file per element (below).
- **Monorepo — a package subfolder inside the topic folder:**
  `tests/<root>/<topic>/<package>/`. A package has a runner of its own (aliases,
  environment, plugins), which takes `tests/*/*/<package>/`; a test right in the
  topic folder is repository-wide, the root runner's. One topic — one page: a
  section's story starts with the root's `<section>.test.ts`, then the
  packages' by name, then the other files. `<topic>.md`, `<section>.md` and
  `exceptions/` — at the topic root. Runners are launched from the repository
  root: the harness counts paths from there.
- **Three roots of `tests/` — by the reader's question;** the tool kind isn't
  encoded in the structure:
  ```
  tests/
    capabilities/<topic>/  what the system does: behavior — unit, integration, e2e
    architecture/          what it's made of: model.ts — external systems (adapters,
                           hosts, environment keys, headers), containers (links,
                           deploy configs), modules and libraries (directory,
                           purpose, API, what it depends on, packages); <topic>/ —
                           checks over the model
    standards/<topic>/     which rules all code obeys: form conventions,
                           cross-cutting invariants and qualities
    lib/                   factories, database, helpers — not the spec, not in the docs
  ```
  **One fact — one home:** a general rule ("every mutation writes an audit
  record") goes in `standards/`, the behavior of the audit log itself — in its
  own capability; the other capabilities say nothing about it.
- **The topic rule — one for every project:** the agent picks a topic by the
  question the reader looks for it with; a project's topics are this rule
  applied, not a list.
  - `capabilities/` — "what can the system do in this area?": a topic is an
    area of the product in the user's words, what they open or call as one whole —
    an interface section, an API resource, a CLI program or skill, a
    background job; a hint is the common prefix of the entry points
    (`/invoices/*`; the subcommands of one CLI command). A section — a
    scenario in the area: an operation, a screen, a command.
  - `standards/` — "which rules does what I'm writing now obey?": a topic is
    the kind of code element the rule applies to — forms, routes, migrations,
    CI workflows, scripts, tests, documents; deterministically — the registry its
    check walks ("registry + invariant"). A section — one rule for that kind.
  - `architecture/` — the same for the model: a topic is the kind of model
    element its check walks (modules, containers, external systems).

  A new decision is a section of an existing topic whose subject covers it; a
  new topic — only when no topic has that subject. The label comes with a new
  topic, a section has none (the "Task tracking" section in `AGENTS.md`). A
  topic is whole: the first paragraph of `<topic>.md` names its subject in one
  phrase, and a section outside it belongs to another topic. A rule over
  several kinds of elements — in the topic of the registry its check walks. A
  quality (security, speed, accessibility) isn't a topic: "every route checks
  permissions" is a section of the routes topic, the quality is a word in its
  story. Names — in English, in the reader's words: a topic of a kind of
  element — the plural (`forms`, `routes`, `workflows`), of a product area —
  its user's name; a section — a short name of its statement, its own, not the
  topic's; a section moved from a former decision keeps that decision's name.

- **Decisions are functional and non-functional — both have a check.** What the
  system does is a capability; what it is made of — the architecture model;
  which rules the code obeys — a standard. A quality — performance, security,
  accessibility, reliability — is the same kind of decision, not a wish in
  prose: a cross-cutting one ("every page passes axe") is a standard, a section
  of the topic of the elements it walks; the budget of a single capability
  ("search responds in under 300 ms") — in its capability, next to the
  behavior.
- **A check is the decision's acceptance test and its regression test — that
  is TDD, for every decision.** Written before the code, it is red: the
  decision isn't implemented yet; the code turns it green, and the check stays.
  Not only behavior: "fast" is held by a load test, "data in Postgres" — by the
  model, "every form has a reset button" — by an invariant over the forms. **A
  decision changes through its check:** first the check, red on today's code,
  then the code. Code changed the other way round, against a check, turns it
  red — that's the check doing its job, not an obstacle to remove.
- **The mechanism — by what we pin down,** always inside a runner test: the
  report, the pages and the PR's spec diff see every kind the same way:
  - behavior — a test: an algorithm — a unit test, a subsystem — an
    integration test, interaction of subsystems — e2e; the level isn't encoded
    in the name, the `.e2e.ts` suffix is only for the runner;
  - a budget (latency, throughput, size) — a test that measures and asserts
    it: "fast" is a load test against the budget, in the capability's folder;
  - a form convention ("no `console` in the domain") — a lint rule with
    examples: "not allowed" gives a rule error, "allowed" and a file outside
    scope — don't;
  - a behavioral convention — "registry + invariant": a registry from the code
    (router, schema, files), a test per element, a "registry isn't empty" test
    and a violator on which the check fails;
  - **a registry that parallel PRs edit element by element — one file per
    element:** adding and deleting your own file overlaps with nothing, while in
    a shared array neighboring lines conflict; sorting doesn't save it, and
    `merge=union` brings deleted lines back. **A record about an element with
    its own file — a mark in that file:** the element is deleted — the record
    goes too;
  - boundaries, dependencies and the stack (a database, a framework) — the
    architecture model: "data in Postgres" is a storage container with its
    `pg` client, a framework is a package allowed for its modules; the whole
    graph (cycles, orphans) — dependency-cruiser, only when it's needed;
  - the order of interaction, when it is itself a decision ("reserve first,
    then charge"), — `sequence` with `order` over a `trace` at the model's
    boundaries.
- **A check can fail and doesn't flake** (the "Judgment" section in
  `AGENTS.md`): a test is written before the code and is red first, a lint
  rule proves "not allowed" with an example, an invariant — with a violator,
  an exception — with a ratchet. `.only`, `skip` without a reason and an issue
  number, retries, mocks of your own modules (only external edges may be
  substituted) — a lint error.
- **"Red first" is a check, not the agent's word:** `spec-red` runs before the
  merge (`github pr premerge`). A test of behavior the base already has — a
  migrated spec, a test by a decision's trace — carries a `spec-existing` mark
  with the task and the reason (`spec-red --help`). Tests that already exist
  are proven by a breakage — `spec-break`.
- **Claimedness — code holds on to decisions at attachment points,** not line
  by line:
  - every entry point (route, page, job, command) has a capability test that
    calls it — by the call log, not by coverage: coverage says "executed", not
    "claimed";
  - every code directory is in a model module, every package is allowed for a
    module and imported;
  - every file and export is reachable from an entry point;
  - every environment variable is declared and read.

  Existing unclaimed code — exceptions with an issue, not deletion.

- **A test is for a decision, not for every line,** inside an entry point too.
  A test is needed when all three hold: it's a decision (it could have been
  otherwise), a breakage would go unnoticed (types don't catch it, eyes don't
  see it), a mistake is costly (shared code, data, money, external systems). I
  don't test compiler and library guarantees, styles and layout, label texts —
  except a regression after a real bug. A thin spec page is no reason to test
  trifles: a test of a trifle fails on any edit, it gets fixed mechanically,
  and it stops being spec.
- **Exceptions — with a ratchet, a task and a reason** (the form — `checks.md`):
  one that no longer violates fails the check until it is removed. Disabling
  lint in code — only with a rule and `-- #N reason`; a blanket disable is
  forbidden. Exceptions are visible on the topic's page — it's debt, not a
  secret. A task to sort out a violator is a Task, not a Bug: a bug is wrong
  behavior for the user, while a violation of a standard in force is debt. A
  new check on existing code enters green right away: current violations — as
  exceptions with a task to sort them out, not a disabled check or a postponed
  rollout.
- **What can't be checked isn't called spec.** Where the look or UX is a
  decision, the check is targeted: a screenshot test, a job test;
  accessibility and budgets — like any quality (above); the rest (look, texts,
  impression) — a product document or acceptance in the issue.
- **Names are statements in the project language** (`language` in
  `.agents/elves.json`). `describe` — a capability in the user's terms ("only
  someone with access to the entity itself sees its history"), `it` — a
  concrete example; not a function, component or file name: the scripts warn
  about those, without an exit code. Tests of one capability from units and e2e
  — under the same `describe`. Rewrite an unclear name rather than explain it.
- **Intent comes in through an issue:** we discuss the implementation and make
  decisions in the task (the questions section, comments). A code task gets at
  creation the labels of its topics (the "Task tracking" section in `AGENTS.md`)
  and the scenarios section: future `it` names (or "describe › it") as a list,
  optionally with the topic or the section in front, as `spec-diff` prints a test
  (`` `billing` · a draft is deleted ``, `` `routes#permissions` · … ``):
  from them the user sees the requirements before the code and can stop it.
  For a "registry + invariant" standard the scenario is the name of the
  `describe` around the check: its tests per element are generated. The agent
  first writes the checks and runs them locally — the new ones are red; then
  the code — green. Push and PR — only when green: a red CI run proves nothing,
  it's noise.
- **The diff of checks in a PR is the diff of the spec,** the diff of code is
  the implementation: the PR body is `spec-diff` output. A removed test is a
  withdrawn requirement; that must be visible.
- **Documentation is generated,** not written by hand: pages per topic, the
  architecture page from the model, sequence diagrams from scenario traces.
  `docs/spec` isn't committed: the spec is read in the `tests/` tree, the
  pages are built from a run's reports; review goes by `spec-diff`. Product documents
  (vision, business decisions, research) aren't spec and live separately.
- **A recurring decision is a standard:** on task close (the "Epic refresh
  on task close" section of `skills/github/reference.md`) a repetition found becomes a
  "Standard · …" issue; the result is a rule in `tests/standards/` and a
  refactoring.
- **What's not here:** state markers and todos as a plan (the plan is in the
  issue), ADRs (the reason is in the section's `<section>.md`), capability
  registries, handwritten documentation of behavior and hand-drawn diagrams,
  Gherkin, mutation testing (noise from equivalent mutants, pressure towards
  tests of trifles), approval points other than the issue.
