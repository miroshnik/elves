---
name: slot
description: "A queue for heavy runs on the machine — project checks (`lint`, `typecheck`, `test`, `test:*`) and bringing a task stack up (`task-env`) go through `slot`, and installing the flow wraps the `package.json` scripts in it; as many runs at a time as the machine has slots (`machine.json`, otherwise by the cores), together half of the cores, the rest wait in arrival order and print whom they wait for; the command gets `ELVES_SLOT_CPUS` (its slot's share) for the runner's workers; the machine's capacity also sets the dispatcher's executors. When — you run a full project check, tests, typecheck, lint, e2e; a run is silent with the line 'slot: waiting for the machine queue'; parallel sessions choke the machine and runs hit timeouts; you set up runner workers (bun test, Playwright) locally; a heavy command bypasses the project's scripts — even if the word 'queue' was never said."
allowed-tools: Bash(bun *skills/slot/scripts/slot.ts *)
---

# slot — the machine's heavy runs in a queue

Parallel sessions run the full check all at once, each runner sized for the
whole machine: runs drag on and hit timeouts. `scripts/slot.ts` next to this
file lets through as many as there are slots; the other half of the cores is
for the human, the app and the agents. Commands and their options —
`slot --help`; why it is so — `tests/capabilities/slot/` in Elves.

```bash
bun --no-env-file <skill dir>/scripts/slot.ts '<command>' [arguments…]
```

## How it is enabled

`elves install` puts the shim `.agents/slot.sh` into the project and wraps the
`package.json` scripts `lint`, `typecheck`, `test` and `test:*`:
`"test": ". .agents/slot.sh && bun test"`. The script's own shell takes the
slot and runs the command, so everyone who calls the script — the agent, a
human, `github pr premerge` — joins one queue. Without the package in
`node_modules` the command runs as is. `build` (the host and Docker run it)
and watch scripts aren't wrapped. A wrapper removed by hand — `elves check`
names the script, `update` puts it back.

`--no-env-file` in a direct call matters: without it Bun reads the project's
`.env.local` and hands its keys, often production ones, to the command. Not
`env = false` in `bunfig.toml`: that turns env files off for the project's own
`bun` too.

## What the agent does

| Moment                                                                                                    | Action                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checks before a commit, a full run, e2e                                                                   | the project's scripts: they are already queued. A long one in the background (`run_in_background`, a timeout up to 2 h): waiting in the queue doesn't eat the tool timeout |
| A targeted run (`bun test <file>`)                                                                        | past the queue — it's cheap                                                                                                                                                |
| A heavy command that isn't a project script                                                               | the call above                                                                                                                                                             |
| Bringing a task's stack up                                                                                | `task-env up` and `e2e` hold a slot until the containers are healthy; not `docker compose up` by hand                                                                      |
| `slot: waiting for the machine queue — running …`                                                         | not a hang: it names who holds the slots and for how long. Don't kill someone else's run or delete its ticket                                                              |
| `slot: waited …`                                                                                          | the time in the queue; compare run speed without it — by CI or by `user` from `time`                                                                                       |
| `slot: waiting for the machine load — …`                                                                  | the slot is free, but dev servers, builds or Docker load the machine; the run goes when the load drops or the wait limit passes                                            |
| `slot: the machine is overloaded — …` at the start, `the machine's load at the end of the run` at the end | the run went past that limit: its timeouts are the load, not a defect — rerun when the machine is idle, don't fix tests or code for them                                   |
| `slot: stopped what the run left running — …`                                                             | a test started it and didn't stop it: stop it in `afterAll`, not in `process.on("exit")`                                                                                   |
| `slot: left running, in a process group of its own — …`                                                   | it detached itself, so it isn't stopped: a daemon stays, a forgotten server goes by the printed `kill`                                                                     |
| `slot: running without the queue — …`                                                                     | no place for the ticket; the command runs anyway                                                                                                                           |

The sandbox stays on: its runs and the ones outside it see each other's
tickets. Nothing to clean up by hand — a dead process's ticket doesn't count.

## Runner workers

A runner that counts workers from all cores takes the whole machine even in a
slot: its config reads `ELVES_SLOT_CPUS`, and in CI and outside the queue it
keeps its own default.

```ts
// playwright.config.ts
workers: Number(process.env.ELVES_SLOT_CPUS) || (process.env.CI ? 2 : undefined),
// bun test — in the package.json script: bun test --parallel${ELVES_SLOT_CPUS:+=$ELVES_SLOT_CPUS}
```

**A monorepo on turbo.** turbo 2 passes to tasks only the variables named in
`turbo.json`: without these a runner takes the whole machine and a nested
script waits for a slot of its own. In its root:

```json
"globalPassThroughEnv": ["ELVES_SLOT", "ELVES_SLOT_CPUS"]
```

Not `env` or `globalEnv`: they go into the cache hash, and `ELVES_SLOT`
differs in every run.

## The machine's capacity

How many slots and how many dispatcher's executors — the machine's, not the
project's. `machine.json` of the personal configuration directory
(`$ELVES_CONFIG_DIR`, otherwise `~/.config/elves`), every field optional:

```json
{ "slots": 3, "executors": 5, "load": 1, "loadWait": 300 }
```

By default slots — one per 8 cores, never fewer than two; executors — one per
4 cores and per 8 GB of memory, the smaller. `elves check -g` prints both in
its `machine:` line with where each comes from.

The defaults are a guess — check them on the machine:

- `slot --log`, the summary of past runs: the wait grows with neighbors — too
  few slots; the duration grows with the load at the same neighbors — the
  machine is busy outside the queue; little free memory — fewer executors, not
  slots.
- `slot --measure` with the heaviest command (`bun run typecheck`, the full
  test run) while nothing else runs: it prints the `slots` to set.
