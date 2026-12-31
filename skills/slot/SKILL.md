---
name: slot
description: "A queue for heavy runs on the machine: as many run at a time as the machine has slots (`machine.json`, otherwise by the cores), together on half of the cores, and the rest wait and print whom they wait for. Project checks (`lint`, `typecheck`, `test`, `test:*`) and the start of a task's stack (`task-env`) go through it, installing the flow wraps the `package.json` scripts; a runner takes its number of workers from `ELVES_SLOT_CPUS`; the machine's capacity also sets the dispatcher's executors. When — you run a full project check, tests, typecheck, lint, e2e; a run is silent with the line 'slot: waiting for the machine queue'; parallel sessions choke the machine and runs hit timeouts; you set up runner workers (bun test, Playwright) locally; a heavy command bypasses the project's scripts — even if the word 'queue' was never said."
allowed-tools: Bash(bun *skills/slot/scripts/slot.ts *)
---

# slot — the machine's heavy runs in a queue

When parallel sessions run the full checks at the same time, each runner takes
the whole machine, and the runs drag on and hit timeouts. `scripts/slot.ts` next
to this file lets through as many runs as the machine has slots. They share
half of the cores; the other half is for the person, the app and the agents.
The options are in `slot --help`, the reasons in `tests/capabilities/slot/` of
Elves.

```bash
bun --no-env-file <skill dir>/scripts/slot.ts '<command>' [arguments…]
```

## How it is enabled

`elves install` puts the shim `.agents/slot.sh` into the project and adds it to
the `package.json` scripts `lint`, `typecheck`, `test` and `test:*`:
`"test": ". .agents/slot.sh && bun test"`. The shell of the script takes the
slot and then runs the command. So everyone who calls the script waits in one
queue: the agent, a person, `github pr premerge`. If the package isn't in
`node_modules`, the command runs at once. `build` isn't wrapped, because the
host and Docker run it, and neither are watch scripts. If someone removed the
shim from a script, `elves check` names the script and `elves update` puts the
shim back.

Keep `--no-env-file` in a direct call. Without it Bun reads the project's
`.env.local` and gives its keys, often production ones, to the command.
`env = false` in `bunfig.toml` isn't a replacement: it turns env files off for
the project's own `bun` too.

## What the agent does

| Moment                                                | Action                                                                                                                                                                                  |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checks before a commit, a full run, e2e               | Call the project's scripts, they use the queue already. Run a long one in the background (`run_in_background`, a timeout up to 2 h), so that the wait doesn't use up the tool's timeout |
| A run of one test file (`bun test <file>`)            | Call it directly, it is cheap                                                                                                                                                           |
| A heavy command that isn't a script of the project    | Use the call above                                                                                                                                                                      |
| Starting the stack of a task                          | Use `task-env up` or `e2e`, which hold a slot until the containers are healthy, not `docker compose up`                                                                                 |
| `slot: waiting for the machine queue — running …`     | It isn't a hang: the line says who holds the slots and for how long. Don't kill someone else's run or delete its ticket                                                                 |
| `slot: waited …`                                      | This is the time in the queue. To compare the speed of runs, use CI or `user` of `time`                                                                                                 |
| `slot: waiting for the machine load — …`              | There is a free slot, but dev servers, builds or Docker load the machine. The run starts when the load drops or the longest wait has passed                                             |
| `slot: the machine is overloaded — …`                 | The run started after the longest wait. Its timeouts come from the load and aren't defects: run it again on an idle machine, and don't change the tests or the code for them            |
| `slot: stopped what the run left running — …`         | A test started this process and didn't stop it. Stop it in `afterAll`, not in `process.on("exit")`                                                                                      |
| `slot: left running, in a process group of its own …` | This process detached itself and wasn't stopped. A daemon may stay; stop a forgotten server with the printed `kill`                                                                     |
| `slot: running without the queue — …`                 | There is no place for the ticket. The command runs anyway                                                                                                                               |

Stay in the sandbox: runs inside and outside it see each other in the queue.
There is nothing to clean up by hand, because the ticket of a dead process
doesn't count.

## Runner workers

A runner that starts as many workers as there are cores takes the whole machine
even inside a slot. So its config reads `ELVES_SLOT_CPUS`; in CI and outside the
queue it keeps its own default.

```ts
// playwright.config.ts
workers: Number(process.env.ELVES_SLOT_CPUS) || (process.env.CI ? 2 : undefined),
// bun test — in the package.json script: bun test --parallel${ELVES_SLOT_CPUS:+=$ELVES_SLOT_CPUS}
```

**A monorepo on turbo.** turbo 2 gives tasks only the variables that
`turbo.json` names. Without these two a runner takes the whole machine, and a
nested script waits for a slot of its own. Put into the `turbo.json` of the
root:

```json
"globalPassThroughEnv": ["ELVES_SLOT", "ELVES_SLOT_CPUS"]
```

Don't use `env` or `globalEnv`: they are part of the cache key, and
`ELVES_SLOT` is different in every run.

## The machine's capacity

The number of slots and of the dispatcher's executors belongs to the machine,
not to the project. It is set in `machine.json` in the directory of the personal
configuration (`$ELVES_CONFIG_DIR`, otherwise `~/.config/elves`). Every field is
optional:

```json
{ "slots": 3, "executors": 5, "load": 1, "loadWait": 300 }
```

By default there is one slot per 8 cores, but at least two, and one executor
per 4 cores or per 8 GB of memory, whichever gives fewer. `elves check -g`
prints both numbers and where they come from in its `machine:` line.

The defaults are a guess, so check them on the machine:

- `slot --log` sums up the past runs. If the wait grows with the number of
  neighbors, there are too few slots. If the duration grows with the load while
  the neighbors are the same, the machine is busy outside the queue. If
  `free mem p10` falls to a few percent, reduce the executors, not the slots.
- `slot --measure` with the heaviest command (`bun run typecheck` or the full
  test run) prints the `slots` to set. Nothing else should run meanwhile.
