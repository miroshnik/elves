<div align="center">

# Elves

_Elves at work_

**A development flow for an AI agent: a task goes from an issue to production, and checks hold every decision.**

For Claude Code, Bun and GitHub

[![CI](https://github.com/miroshnik/elves/actions/workflows/ci.yml/badge.svg)](https://github.com/miroshnik/elves/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/miroshnik/elves?sort=date&label=release)](https://github.com/miroshnik/elves/releases)
[![Agent Skills](https://img.shields.io/badge/Agent%20Skills-standard-6f42c1)](https://agentskills.io)

</div>

---

## What it is

Elves is a set of rules, skills and commands for Claude Code. You describe a task in a GitHub issue and answer its questions. The agent writes the tests and the code, opens a PR, waits for CI, merges, follows the deploy and closes the task.

An agent writes code fast, but the work around the code stays slow. Elves takes that over:

- **Agreements don't stay in a chat.** The issue keeps the answers to the questions and the scenarios, the names of the future tests.
- **Requirements don't go stale.** They are tests, and CI runs them.
- **Parallel sessions don't collide.** Each task has its own branch, worktree and containers, and heavy runs wait for each other.
- **The price is known.** The hours and tokens of every task are counted from the transcripts of its sessions.

Elves works on one stack, **Claude Code, Bun and GitHub**, and isn't meant for others:

- **Claude Code** is the agent. The flow relies on its plugins, hooks, background agents and transcripts.
- **Bun** runs both the flow and your project: it is the package manager, the test runner and the linter ([`docs/bun.md`](docs/bun.md)). Browser tests use Playwright.
- **GitHub** keeps the tasks in Issues and runs CI in Actions. A Projects board is optional.

`elves check` tells you when a project leaves this stack.

## The idea

Software is a series of decisions: an order is never lost, every form has a reset button, data is stored in Postgres. A decision that is only written down is a wish, because nothing tells you when the code stops following it.

So every decision gets a deterministic check: a machine runs it, and no person or model has to judge. The check is written before the code and fails. The code makes it pass, and from then on the check guards the decision. Together the checks are the specification: they say how the system should work, and the code says how it works now.

| Decision                      | Its check                                             | Where it lives                          |
| ----------------------------- | ----------------------------------------------------- | --------------------------------------- |
| An order survives a restart   | an integration test                                   | `tests/capabilities/orders/persistence` |
| Every form has a reset button | a test for each form that the code has                | `tests/standards/forms/reset-button`    |
| Data is stored in Postgres    | a model of the modules: another database driver fails | `tests/architecture/model.ts`           |

The reason for a decision is written next to its check. The agent's own rules, [`AGENTS.md`](AGENTS.md), work the same way: a hook, a script or a setting holds each rule, and only a short list is left to the agent's judgment.

## Installation

You need `git`, [Bun](https://bun.sh) 1.5 or newer and [`gh`](https://cli.github.com). For a Projects board run `gh auth refresh -s project`; the containers of tasks need Docker with Compose. Elves works in local Claude Code sessions, not in cloud ones.

```bash
bunx @miroshnik/elves install -g   # the machine: the rules and the Claude Code plugin
bunx @miroshnik/elves install      # a project, from its root; commit the files it writes
bunx @miroshnik/elves check -g     # is the machine up to date; without -g, the project
bunx @miroshnik/elves update -g    # update the machine; without -g, the project
```

In a project `install` asks two questions: whether the agent takes a task to the merge without asking (no by default), and which language it speaks and writes in. Then tell Claude Code in the project what you need: "set up the project on GitHub", "create a task: export invoices to PDF", "do task #42". The agent calls the commands and asks you a task's questions in the chat.

A hook looks for updates when a session starts, and the agent installs them. Every `bunx @miroshnik/elves <command>` has a `--help`. `elves release` and `elves pack <tag>` are for the maintainer and CI.

To change Elves itself, install it from a clone:

```bash
git clone https://github.com/miroshnik/elves && cd elves
bun bin/elves.ts install -g --link   # the machine uses the clone, so an edit works at once
```

## What is inside

The agent chooses a skill by itself and runs its scripts. To run one yourself, use `bun --no-env-file node_modules/.bin/elves <script>` for `spec`, `slot` and `task-env`, for the others the file in `skills/<name>/scripts/`.

**[`github`](skills/github/SKILL.md)** does the work with tasks, PRs and the board, one command for each step. `github task next` shows where a task is and what to do next. `github task queue` makes a session a dispatcher, which hands tasks out to background agents, and `github batch release` brings a batch of their work to `main` in one PR. A hook stops the agent from bypassing these commands.

`github task new | show | answer | edit | start | next | finish | status | close | drop | resume | queue` · `github epic refresh` · `github batch release` · `github pr labels | premerge` · `github project check | fix` · `github hook guard`

**[`spec`](skills/spec/SKILL.md)** makes the specification out of tests. `precommit` runs the checks before a commit. `spec-doc` builds readable pages, and `spec-diff` lists the requirements that a PR changes. `test-red` runs the new tests on the old code, where they must fail, and `test-break` breaks the code to see whether a test notices. `test-entry-points` finds routes and commands that no test calls. `lint-rules` keeps the lint settings in step, `test-shard` and `ci-last-green` divide browser tests between CI machines. `harness.ts` is the library for checks like "every form has a reset button".

**[`ci-wait`](skills/ci-wait/SKILL.md)** waits for CI, a deploy or a closed issue, and reports the result.

`ci-wait pr | status | merged | run | issue`

**[`actuals`](skills/actuals/SKILL.md)** counts the hours and tokens of a task or of a period, and shows which commands of the flow nobody uses.

`actuals fact | period | usage`

**[`slot`](skills/slot/SKILL.md)** is a queue for heavy runs, so that the tests of parallel sessions don't overload the machine.

`slot '<command>'`

**[`task-env`](skills/task-env/SKILL.md)** gives a task its own Docker Compose stack with addresses like `http://web.42.shop.localhost`, without fixed ports.

`task-env up | e2e | down | prune | check` · `task-env proxy up | down`

Claude Code loads these references by itself when the agent opens a file they are about:

- [`docs/testing.md`](docs/testing.md): tests, how to run them and how to read the result.
- [`docs/ci-concurrency.md`](docs/ci-concurrency.md): GitHub workflows, parallel runs and the deploy queue.
- [`docs/parallel-checkouts.md`](docs/parallel-checkouts.md): compose and env files that let parallel tasks share nothing.
- [`docs/bun.md`](docs/bun.md): the packages that Bun's own tools replace.

[`docs/prompt-cache.md`](docs/prompt-cache.md) is for people: when a longer prompt cache in Claude Code pays off.

## Repository layout

```
AGENTS.md          the rules for the agent
claude/CLAUDE.md   the rules that only Claude Code needs
skills/<name>/     a skill: SKILL.md, references and scripts/
docs/              the references above
hooks/, agents/, .claude-plugin/   the Claude Code plugin
bin/elves.ts       the installer
bin/elves          the elves command for the agent's shell
tests/             the specification of Elves itself
```

A skill follows the open [Agent Skills](https://agentskills.io) standard. `SKILL.md` says when to call what, and the scripts do everything deterministic: TypeScript under Bun, without a build and without dependencies. Third-party code goes into `scripts/vendor/` with its license.

Elves is developed by its own flow, with tasks in [Issues](https://github.com/miroshnik/elves/issues).

```bash
bun install
bun run precommit        # all checks before a commit
bun run test             # the fast tests; test:standards, test:slow and test:all run the others
bun run lint             # bun lint; bun fmt formats the files
bun run typecheck        # bun check
```

A new skill, command or reference that this README doesn't name fails [a test](tests/standards/documents/readme.md).
