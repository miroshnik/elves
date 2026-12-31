# Specification — decisions

Read this before you write a test, a check, an exception or a standard. Wiring
is in `checks.md`, CI in `ci.md`, which script to call when in `SKILL.md`.

A project's spec is its **decisions with a deterministic check**, functional and
non-functional: what the system does, what it is made of, which rules the code
obeys and which qualities it has. A check says how the system should work. Code
says only how it does work, so code can't be the source of what should be. That
source is a decision and its trace: an issue, or a commit with a reason. From
code you can only learn which decision was made, and a test "from code" is
written only when the trace exists.

There are no separate specifications. A decision exists only while a mechanism
checks it: a test, a lint rule, a check over the model. **No check means no
decision, and no decision means no code.** Behavior without a check may be
changed without agreement, though what people use is removed only by a decision
in an issue. A standard without a check doesn't apply. Code that no decision
claims is dead and is deleted.

- **A decision is a section of a topic, and the topic's folder is its home.** A
  topic is the subject that decisions are about. A section is one statement
  about it. A section is files in the topic's folder, not a subfolder (that is a
  monorepo package, below). All kinds have one anatomy:
  ```
  tests/<root>/<topic>/
    <topic>.md                     why the subject; the first paragraph — the table of contents
    <section>.md                   why the section: the reason, rejected alternatives
    <section>.test.ts              the section's statements; also <section>.e2e.ts, <section>.<part>.test.ts
    <package>/<section>.test.ts    monorepo (below)
    exceptions/<section>/<element>.json
  ```
  - `<topic>.md` names the subject in one phrase in its first paragraph, then
    says for whom it is and why. `<section>.md` gives the reason of the section
    and the rejected alternatives. It is a file, not a heading in `<topic>.md`,
    so that parallel tasks don't edit the same file. Test files have no JSDoc
    header.
  - `<section>.test.ts` has the statements. On the page they follow the order of
    the `describe`s: first this file, then `<section>.e2e.ts`, then
    `<section>.<part>.*`.
  - A topic with one section has the same anatomy: `<topic>.md` and a section
    with a name of its own.
  - The mechanism is in the same folder: a fragment of lint rules, an ast-grep
    `rule.yml`. The tool configs of the project only collect them from the tree,
    so a rule has one home.
  - `exceptions/<section>/` has the exceptions for elements without a file of
    their own, one file per element, see below.
- **In a monorepo a package is a subfolder of the topic:**
  `tests/<root>/<topic>/<package>/`. A package has its own runner with aliases,
  environment and plugins, and the runner takes `tests/*/*/<package>/`. A test
  directly in the topic's folder is about the whole repository and belongs to
  the root's runner. A topic is still one page: a section starts with the root's
  `<section>.test.ts`, then come the packages by name, then the other files.
  `<topic>.md`, `<section>.md` and `exceptions/` stay at the root of the topic.
  Start the runners from the repository root, because the harness counts paths
  from there.
- **`tests/` has three roots, by the question of the reader.** The kind of tool
  isn't visible in the structure:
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
  **One fact has one home.** The general rule "every mutation writes an audit
  record" is in `standards/`, the behavior of the audit log itself is in its
  capability, and the other capabilities say nothing about it.
- **How to choose a topic is the same in every project:** take the question with
  which a reader would look for it. The topics of a project are this rule
  applied, not a list.
  - `capabilities/` answers "what can the system do in this area?" A topic is an
    area of the product in the user's words, something they open or call as a
    whole: a part of the interface, an API resource, a CLI program or skill, a
    background job. A hint is the common prefix of the entry points
    (`/invoices/*`, the subcommands of one CLI command). A section is a scenario
    in the area: an operation, a screen, a command.
  - `standards/` answers "which rules does what I'm writing now obey?" A topic
    is the kind of code element that the rule is about: forms, routes,
    migrations, CI workflows, scripts, tests, documents. It is the registry that
    the check walks ("registry + invariant"). A section is one rule for that
    kind.
  - `architecture/` does the same for the model: a topic is the kind of element
    that the check walks (modules, containers, external systems).

  A new decision is a section of the existing topic whose subject covers it.
  Create a topic only when none has that subject. Its label comes with it, a
  section has none (the "Task tracking" section in `AGENTS.md`). A section that
  doesn't fit the subject named in `<topic>.md` belongs to another topic. A rule
  about several kinds of elements goes to the topic of the registry that its
  check walks. A quality such as security, speed or accessibility isn't a topic:
  "every route checks permissions" is a section of the topic about routes. Names
  are English, in the reader's words. A topic of a kind of element is a plural
  (`forms`, `routes`, `workflows`), a topic of a product area has the name that
  its users say. A section has a short name of its statement, not the topic's
  name; one moved from a former decision keeps that decision's name.

- **Functional and non-functional decisions both have a check.** What the system
  does is a capability, what it is made of is the architecture model, which
  rules the code obeys is a standard. A quality (performance, security,
  accessibility, reliability) is the same kind of decision, not a wish in prose.
  If it is about everything ("every page passes axe"), it is a standard: a
  section of the topic of the elements that it walks. The budget of one
  capability ("search responds in under 300 ms") is in that capability, next to
  the behavior.
- **A check is the decision's acceptance test and then its regression test. This
  is TDD for every decision.** It is written before the code and is red, because
  the decision isn't implemented yet. The code turns it green, and the check
  stays. This isn't only for behavior: a load test holds "fast", the model holds
  "data in Postgres", an invariant over the forms holds "every form has a reset
  button". **A decision changes through its check:** first the check, red on
  today's code, then the code. If code is changed first, against a check, the
  check turns red. That is its job, not an obstacle to remove.
- **What you want to hold decides the mechanism.** It always runs inside a test
  of the runner, so that the report, the pages and the spec diff of a PR see all
  kinds in the same way:
  - Behavior is held by a test: an algorithm by a unit test, a subsystem by an
    integration test, several subsystems by e2e. The level isn't in the name;
    the suffix `.e2e.ts` is only for the runner.
  - A budget (latency, throughput, size) is held by a test in the capability's
    folder that measures and compares.
  - A convention of form ("no `console` in the domain") is held by a lint rule
    with examples: "not allowed" gives an error of the rule, "allowed" and a
    file outside its scope don't.
  - A convention of behavior is held by "registry + invariant": a registry from
    the code (router, schema, files), a test per element, a test that the
    registry isn't empty, and a violator on which the check fails.
  - **A registry that parallel PRs edit has one file per element.** Adding or
    deleting your own file touches nothing else, while neighboring lines of a
    shared array conflict. Sorting doesn't help, and `merge=union` brings
    deleted lines back. **If the element has a file of its own, the record is a
    mark in that file** and is deleted together with it.
  - Boundaries, dependencies and the stack (a database, a framework) are held by
    the architecture model. "Data in Postgres" is a storage container with its
    client `pg`; a framework is a package that its modules may use. For the
    whole graph (cycles, orphans) add dependency-cruiser, only when you need it.
  - The order of calls, when it is itself a decision ("reserve first, then
    charge"), is held by `sequence` with `order` over a `trace` at the
    boundaries of the model.
- **A check can fail and doesn't flake** (the "Judgment" section in
  `AGENTS.md`). A test is red before the code exists, a lint rule proves "not
  allowed" with an example, an invariant with a violator, an exception with a
  ratchet. `.only`, `skip` without a reason and an issue number, retries and
  mocks of your own modules are lint errors; only the external edges may be
  replaced.
- **"Red first" is checked, not believed:** `test-red` runs before the merge
  (`github pr premerge`). A test of behavior that the base already has, such as
  a migrated spec or a test written by a decision's trace, carries a
  `spec-existing` mark with the task and the reason (`test-red --help`). Tests
  that exist already are proven by a break, `test-break`.
- **Code is claimed by decisions at fixed points,** not line by line:
  - Every entry point (route, page, job, command) has a capability test that
    calls it. The log of calls shows this, not coverage: coverage says
    "executed", not "claimed".
  - Every code directory belongs to a module of the model, and every package is
    allowed for a module and imported.
  - Every file and export can be reached from an entry point.
  - Every environment variable is declared and read.

  Existing code that isn't claimed gets exceptions with an issue, it isn't
  deleted.

- **A test is for a decision, not for every line,** inside an entry point too.
  Write one when all three are true: it is a decision that could have been
  different; a breakage would go unnoticed by types and by eye; a mistake is
  costly (shared code, data, money, external systems). Don't test the guarantees
  of the compiler and libraries, styles, layout and label texts, except after a
  real bug. A thin page is no reason to test trifles: such a test fails on any
  edit and is fixed without thinking.
- **An exception has a ratchet, a task and a reason** (its form is in
  `checks.md`). When it no longer violates the rule, the check fails until the
  exception is removed. Disable lint in code only with the rule's name and
  `-- #N reason`, never for everything. Exceptions are shown on the topic's page
  as debt. Its task is a Task, not a Bug: a bug is wrong behavior for the user.
  A new check on existing code is green at once: the current violations become
  exceptions with a task. Don't disable the check or put it off.
- **What can't be checked isn't called spec.** If the look or the UX is a
  decision, the check is a narrow one: a screenshot test or a test of the user's
  job. Everything else about look, texts and impression belongs to a product
  document or to acceptance in the issue.
- **Names are statements in the project language** (`language` in
  `.agents/elves.json`). `describe` is a capability in the user's words ("only
  someone with access to the entity itself sees its history"), `it` is a
  concrete example. Neither is the name of a function, a component or a file;
  the scripts warn about those. Unit and e2e tests of one capability are under
  the same `describe`. Rewrite an unclear name instead of explaining it.
- **Intent comes in through an issue.** The implementation is discussed and
  decided there, in the questions section and the comments. A code task gets the
  labels of its topics when it is created (the "Task tracking" section in
  `AGENTS.md`) and a scenarios section: a list of the future `it` names, or
  "describe › it". The topic or the section may stand in front, as `spec-diff`
  prints it (`` `billing` · a draft is deleted ``, or with `routes#permissions`
  in front). From the list the user sees the requirements before the code and
  can stop it. For "registry + invariant" the scenario is the name of the
  `describe` around the check, because its tests are generated. The agent first
  writes the checks and runs them locally, and the new ones are red. Then it
  writes the code, and they are green. Push and open the PR only then: a red CI
  run proves nothing.
- **The diff of checks in a PR is the diff of the spec,** and the diff of code
  is the implementation. So the PR body is the output of `spec-diff`. A removed
  test is a requirement withdrawn, and this must be visible.
- **Documentation is generated,** not written by hand: a page per topic, the
  architecture page from the model, sequence diagrams from scenario traces.
  `docs/spec` isn't committed: the spec is read in the `tests/` tree, the
  pages are built from a run's reports, and a review goes by `spec-diff`.
  Product documents (vision, business decisions, research) aren't spec and live
  elsewhere.
- **A decision that repeats is a standard.** A repetition found when a task is
  closed (the "Epic refresh on task close" section of
  `skills/github/reference.md`) becomes a "Standard · …" issue. Its result is a
  rule in `tests/standards/` and a refactoring.
- **What isn't used here:** state markers and todos as a plan (the plan is in
  the issue), ADRs (the reason is in `<section>.md`), registries of
  capabilities, documentation of behavior and diagrams made by hand, Gherkin,
  mutation testing (equivalent mutants make noise and push towards tests of
  trifles), approval anywhere but in the issue.
