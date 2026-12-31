<div align="center">

# Elves

_Elves at work_

**A development flow for AI agents: deterministic checks instead of prose specs.**

For Claude Code, Bun and GitHub

[![CI](https://github.com/miroshnik/elves/actions/workflows/ci.yml/badge.svg)](https://github.com/miroshnik/elves/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/miroshnik/elves?sort=date&label=release)](https://github.com/miroshnik/elves/releases)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-standard-6f42c1)](https://agentskills.io)

[The idea](#the-idea) · [Why](#why) · [Elves and OpenSpec](#elves-and-openspec) · [Installation](#installation) · [Skills](#skills) · [Layout](#repository-layout)

</div>

---

## What it is

Elves is how Claude Code carries a task from issue to production, written down once for all projects on one stack — **Claude Code, Bun and GitHub**. It isn't universal: the flow is written, tested and run on this stack only.

- **Claude Code** — the agent: the plugin's hooks, the session pinned to its task, the dispatcher's executors and the actuals from transcripts are its.
- **Bun** — the flow's runtime and the project's: the package manager, `bun test` and Bun's built-in tools instead of packages ([`docs/bun.md`](docs/bun.md)). Playwright is the tool for e2e in a browser, its runner under Bun too.
- **GitHub** — Issues and Actions; the Projects board is up to the project.

`elves check` holds the stack, and `install` refuses a project not on Bun. Elves is where the knowledge and approaches of how to build projects with AI on this stack accumulate — rules, skills, references and checks: a lesson shared by projects comes here as a task instead of staying in an agent's memory.

What Elves is made of:

- **The canon** [`AGENTS.md`](AGENTS.md) — the rules: tasks and actuals, branches and PRs, merging and CI, the specification, production; each held by a hook, a script or a setting, or in a short list of judgment.
- **Skills** following the open [Agent Skills](https://agentskills.io) standard — a prompt plus a script for everything deterministic: the GitHub project, actuals from transcripts, the spec from tests, waiting for CI.
- **The installer** — puts the canon and the Elves plugin — skills, hooks, the executor agent — onto the machine; a project keeps only the package version in `devDependencies` — CI and colleagues get it from npm — and gets the flow through releases.

## The idea

Developing any software is making decisions, of two kinds:

- **functional** — what the system does: what it stores and for how long (an order — for good, a cart — for the session), what it shows and to whom;
- **non-functional** — what it's made of and which rules it obeys: data in Postgres, every input form has a reset button, search answers in under 300 ms.

Every decision has a **deterministic check** — run by the machine, not judged by a person or an agent — that the decision holds. A decision without a check is a wish: nothing tells when the code stops following it, and a prose spec is a list of such wishes. So the code answers what the system does and how it is built now, and the checks — what it should do and how it should be built: they are its specification.

A check is written before the code and fails — the decision isn't implemented yet: that's its acceptance test. The code makes it pass, and from then on it is the regression test. A decision changes the same way: the check first, then the code. A check that can't fail holds nothing: a regression test is proven by reverting the fix and seeing red.

| Decision                            | Kind                                        | Check                                                 | Lives in                                |
| ----------------------------------- | ------------------------------------------- | ----------------------------------------------------- | --------------------------------------- |
| An order survives a restart         | functional                                  | an integration test                                   | `tests/capabilities/orders/persistence` |
| Search answers in under 300 ms      | non-functional, a quality of one capability | a load test with the budget                           | `tests/capabilities/search/latency`     |
| Every input form has a reset button | non-functional, a standard                  | "registry + invariant": a test per form from the code | `tests/standards/forms/reset-button`    |
| Data is stored in Postgres          | non-functional, architecture                | the model: a module importing another driver — red    | `tests/architecture/model.ts`           |

A decision lives in the folder of its subject (`orders`, `forms`): one statement — one section (`reset-button`), its reason in `<section>.md`, its checks in `<section>.test.ts`. How to choose the folder and wire a check — the [`spec`](skills/spec/SKILL.md) skill.

## Why

An agent writes code fast; everything around the code is what becomes slow and expensive. Each row is a section of the canon, [`AGENTS.md`](AGENTS.md).

| Without the flow                                                                         | With Elves                                                                                                                                                                                   | Canon                                                                                                                 |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Knowledge lives in the chat and the agent's memory; the next session starts from scratch | Agreed — in the issue: the goal, `## Questions` with answers, `## Scenarios` — future test names; every fact has one home; before a pause — a State comment                                  | [Task tracking](AGENTS.md#task-tracking) · [Judgment](AGENTS.md#judgment)                                             |
| Rules-as-text go stale silently; a green test may catch nothing                          | Every decision is held by a deterministic check, and every rule of the canon by a hook, a script or a setting, or it is judgment; a test failed — its root cause is fixed, not a retry added | [Specification — decisions](AGENTS.md#specification--decisions) · [Judgment](AGENTS.md#judgment)                      |
| Work isn't linked to a task                                                              | Session = task = branch = PR (`#42 …`, `feat/42-slug`, `Closes #42`); a second task — to Backlog and, on a "yes", to a background executor                                                   | [Task tracking](AGENTS.md#task-tracking)                                                                              |
| The flow's cost is a guess                                                               | A measured actual of every task: active hours, tokens and the flow's overhead from the agent's transcripts                                                                                   | [Task tracking](AGENTS.md#task-tracking)                                                                              |
| The agent merges on its own — or asks about everything                                   | Reversible — on its own, irreversible — on an explicit "yes"; `auto` runs a task by itself, up to merging its own PR on green checks                                                         | [What I do without asking](AGENTS.md#what-i-do-without-asking-and-what-needs-a-yes)                                   |
| PRs wait in a merge queue                                                                | Each PR merges on its own green checks; `main` moved after its CI — fast checks on the merge first; after a deploy — its statuses                                                            | [Git, PRs and merging](AGENTS.md#git-prs-and-merging)                                                                 |
| Each project has its own process, and the agent improvises its routine                   | One canon for all projects, a script for everything deterministic; a project pins the version, a session first checks the flow is up to date                                                 | [This file and skills](AGENTS.md#this-file-and-skills) · [First step of a session](AGENTS.md#first-step-of-a-session) |

## Elves and OpenSpec

[OpenSpec](https://github.com/Fission-AI/OpenSpec) is a popular spec-driven framework: requirements in Markdown (`SHALL`, `WHEN` / `THEN` scenarios), every change is a folder in `openspec/changes/` with `proposal.md`, `tasks.md`, `design.md` and spec deltas merged into `openspec/specs/` after rollout. Elves used to run on top of OpenSpec; now it replaces it entirely.

|                               | OpenSpec                                                                | Elves                                                                                                |
| ----------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **Where a requirement lives** | `openspec/specs/<capability>/spec.md` — prose                           | `tests/capabilities/<capability>/` — `describe` is the requirement, `it` a scenario; it runs         |
| **What keeps the spec true**  | the agent's discipline; `validate` checks structure, not truth          | CI: behavior changed without a test — red                                                            |
| **Agreement before code**     | `proposal.md`, `tasks.md`                                               | the issue: `## Questions` and `## Scenarios` — future test names                                     |
| **A change in the PR**        | ADDED / MODIFIED / REMOVED deltas — separate files written by the agent | `spec-diff` from git: added, changed and removed requirements                                        |
| **Documentation**             | the specs themselves — read them whole                                  | the `tests/` tree: a decision's prose next to its tests; pages from test names — built by `spec-doc` |

**What a live project showed.** A product project on OpenSpec — 68 specs, ≈1000 requirements, 3 MB of Markdown — with `openspec validate --strict` green: 6 of 11 requirements checked were stale, and in a measured task ≈26% of what the agent read was OpenSpec artifacts. Its 1052 requirements moved into tests in 13 PRs: only 56% had a test; check by breaking found at least 165 tests that counted as coverage but didn't catch the breakage, and 70 bugs turned up along the way. The spec format isn't the main token cost, though: subagents and what they are told to read cost more.

**When OpenSpec fits better:** you need a requirements document for people outside the code; the project has no tests and won't have them; you need a "proposal before code" gate as a separate artifact. Elves moves this gate into the issue — scenarios are visible before code — but not into a file.

## Installation

You need `git` and [Bun](https://bun.sh) ≥ 1.5; the `github` and `actuals` skills also need [`gh`](https://cli.github.com) that may write projects (`gh auth refresh -s project`), `task-env` — Docker with Compose. The flow runs in a local Claude Code session: in a cloud one (claude.ai/code) its scripts refuse.

```bash
bunx @miroshnik/elves install -g   # onto the machine: the canon and the Claude Code plugin
bunx @miroshnik/elves install      # into a project, from its git root; commit what it wrote
bunx @miroshnik/elves check -g     # is the flow behind; without -g — the project
bunx @miroshnik/elves update -g    # bring it to the latest release; without -g — the project
```

What each command writes, asks and returns — its `--help`. The terminal's command is `bunx @miroshnik/elves <command>`, or straight from GitHub, without npm, `bunx github:miroshnik/elves <command>`; the agent's Bash gets `elves` from the plugin. After that nobody has to remember updates: the `SessionStart` hook checks the machine and the project in every session, and the agent does what it says.

Two answers `install` asks of a project are worth a thought: whether the agent runs a task to the merge by itself (`auto`, off by default) and the language it works in.

**Releases.** The flow follows date tags, not `main`: `elves release` cuts one as the owner's step, and CI publishes it to npm with `elves pack <tag>`.

**In a project** its tests import the harness from the package (`@miroshnik/elves/spec/harness` and others — the [`spec`](skills/spec/SKILL.md) skill), and the skills' scripts run at the project's version, as `bun --no-env-file node_modules/.bin/elves <script>`: `elves spec-doc`, `elves spec-diff`, `elves ci-last-green`, `elves test-shard`, `elves test-entry-points`, `elves test-break`, `elves test-red`, `elves lint-rules`, `elves precommit`, `elves slot`, `elves task-env up`, `elves task-env e2e`, `elves task-env down`, `elves task-env prune`, `elves task-env check`, `elves task-env proxy up`, `elves task-env proxy down`.

**From a clone** — to work on the flow itself:

```bash
git clone https://github.com/miroshnik/elves && cd elves
bun bin/elves.ts install -g --link   # the machine runs the clone: edits show up immediately
bun bin/elves.ts release --dry-run   # what goes into the next release
```

## Skills

Installed onto the machine with the flow; the agent picks a skill up by itself from its `SKILL.md`, which has the details.

### [`github`](skills/github/SKILL.md) — project and tasks by the canon

The GitHub project and tasks, a command per step and one entry that names the next step — `task next`: a task with its fields, its questions and answers, its tail from branch to close — PR, CI, merge, deploy, epic refresh — and a dispatcher's queue of background executors. A hand-made bypass of these commands (`gh issue view` of a task, `gh run watch`) Claude Code's `PreToolUse` hook denies, naming the command.

`github project check` · `github project fix` · `github task next | new | show | answer | edit | start | status | drop | close | finish | resume | queue` · `github epic refresh` · `github batch release` · `github pr labels | premerge` · `github hook guard`

### [`actuals`](skills/actuals/SKILL.md) — the actual from transcripts

Hours and tokens a closed task took, a period's summary — the flow before and after a change — and the flow's use: which commands and references nothing calls.

`actuals fact` · `actuals period` · `actuals usage`

### [`spec`](skills/spec/SKILL.md) — specification from tests

The spec from tests: documentation from runner reports, the PR's requirement diff, CI shards, entry points called by tests, check by breaking, the PR's new tests red on the base code, the checks before a commit and the harness of deterministic checks.

`spec-doc` · `spec-diff` · `ci-last-green` · `test-shard` · `test-entry-points` · `test-break` · `test-red` · `lint-rules` · `precommit` · `harness.ts`

### [`ci-wait`](skills/ci-wait/SKILL.md) — wait for checks, don't guess

Waits for all checks of a PR or a commit — CI, deploy, an external check — or for one Actions run, with progress and PASS / FAIL / TIMEOUT / ERROR outcomes instead of `gh pr checks --watch` and `sleep` in a loop.

`ci-wait pr | status | merged | run | issue`

### [`slot`](skills/slot/SKILL.md) — the machine's heavy runs in a queue

Project checks and task stacks of parallel sessions wait for each other instead of choking the machine.

`slot '<command>' [args…]` · in `package.json`: `. .agents/slot.sh && <command>`

### [`task-env`](skills/task-env/SKILL.md) — a task's environment: its Compose stack and addresses `*.localhost`

A task's own Docker Compose stack `<project>-<N>` with addresses `http://<service>.<N>.<project>.localhost` through one Traefik proxy per machine — no host ports, separate cookies, parallel sessions don't touch each other.

`task-env up | e2e | down | prune` · `task-env proxy up | down` · `task-env check [<dir>]`

### References

A reference for the agent loads by itself with the files it is about:

- [`docs/testing.md`](docs/testing.md) — tests and runner configs: runs and their result, e2e without flakes, UI state by the DOM.
- [`docs/ci-concurrency.md`](docs/ci-concurrency.md) — workflows: parallel branches, a non-cancellable `main`, a deploy queue.
- [`docs/parallel-checkouts.md`](docs/parallel-checkouts.md) — compose and env files, the Playwright config: what they hold so that parallel tasks share nothing.
- [`docs/bun.md`](docs/bun.md) — `package.json`: the packages Bun's built-in tools replace.

For people:

- [`docs/prompt-cache.md`](docs/prompt-cache.md) — Claude Code's prompt cache TTL: 5 minutes or the hour, and when the hour pays off.

## Repository layout

```
AGENTS.md          the canon of rules
claude/CLAUDE.md   only what Claude Code has
docs/              references: Claude Code's rules with paths:, documents for people
skills/<name>/     SKILL.md + scripts/ — TypeScript under Bun, no dependencies
.claude-plugin/    the Claude Code plugin's manifest: ~/.claude/skills/elves loads as elves@skills-dir
hooks/hooks.json   the plugin's hooks: SessionStart — the flow check, PreToolUse — the guard of the flow's commands
agents/            the plugin's agents: executor — the dispatcher's executor, elves:executor
tests/             Elves' own spec: capabilities/ and standards/
bin/elves.ts       the installer — TypeScript under Bun too: bunx runs it from node_modules by its shebang
bin/elves          the plugin's command: Claude Code puts bin/ on the agent's Bash PATH — elves <command> is the installed Elves
bin/shims/         commands the SessionStart hook adds to the end of the agent's Bash PATH: timeout
```

**A skill = a prompt + scripts** following the open [Agent Skills](https://agentskills.io) standard: a `<name>/` folder with `SKILL.md` — when and what to call — and `scripts/` for the deterministic part, TypeScript under Bun (`bun script.ts`: no build, no dependencies, imports with `.ts`); reference material — the scripts' `--help` and, where the skill needs more, `reference.md`. Third-party code a script can't do without goes into `scripts/vendor/` as a file with its license, not as a dependency. Everything that depends on specific repositories goes into local configuration, not into the skill.

Elves lives by its own flow: the spec — [`tests/`](tests), tasks — in [Issues](https://github.com/miroshnik/elves/issues) and the [elves project](https://github.com/users/miroshnik/projects/6).

```bash
bun install
bun run test:standards # Elves standards — tests/standards, once: test doesn't repeat them
bun run test          # fast level: script tests without standards, Docker and live servers
bun run test --changed=origin/main   # before a commit — what the change affects; a changed script — its tests by path; in full — CI
bun run test:slow     # slow level — *.slow.test.ts: Docker, live servers; CI runs both levels
bun run test:all      # every test at once, as CI runs them, with a report in .test-report.xml
bun run lint          # bun lint with Bun's defaults; the format — bun fmt, CI runs bun fmt --check
bun run typecheck     # bun check — Bun's own type checker, the Bun of packageManager
bun run spec:doc      # docs/spec from the names in that report, --strict
```

The README is part of the flow too: a new skill, command, script subcommand or reference without a line here fails `bun test`, and so does a link to a renamed canon section ([`tests/standards/documents/readme`](tests/standards/documents/readme.md)).
