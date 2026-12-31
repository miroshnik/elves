---
name: task-env
description: "A task's environment on the machine: its own Docker Compose stack `<project>-<N>`, an e2e stack with empty volumes, and one proxy (Traefik in Docker) that gives the containers of tasks the addresses `http://<service>.<N>.<project>.localhost` without host ports, so parallel sessions don't share cookies and don't log each other out; `task-env check` checks that a compose file allows this. When — you run the task's app, its services or e2e locally; a task needs a database, a queue or another service; Docker is out of network subnets or closed tasks' stacks hang on the machine; `check -g` or the session start says the proxy isn't running; `check` printed ❌ or ○ lines about the compose file; a task's `*.localhost` address doesn't open; you add Traefik labels or edit a compose file; two sessions fight over a port, a container or a volume; port 80 is busy; asked how task addresses work, about Secure cookies or the sandbox — even if 'proxy' or 'isolation' wasn't said."
allowed-tools: Bash(bun *skills/task-env/scripts/task-env.ts *)
---

# task-env — a task's environment: its own Compose stack and `*.localhost` addresses

Parallel sessions of one project run their apps at the same time, and on `localhost` they would share ports, databases
and cookies. So each task gets a copy of the project's compose file as its own Compose project. One proxy per machine
(Traefik) gives the apps their own hosts, without host ports and with separate cookies. The options and exit codes are
in `task-env <command> --help`. What a compose file must hold is in `docs/parallel-checkouts.md`, which loads together
with compose files. The reasons are in `tests/capabilities/task-env/stacks.md` of Elves.

```bash
bun --no-env-file <skill dir>/scripts/task-env.ts up                                 # start the task's stack
bun --no-env-file <skill dir>/scripts/task-env.ts e2e -- bun --bun playwright test   # start an e2e stack and test it
bun --no-env-file <skill dir>/scripts/task-env.ts down                               # remove both
bun --no-env-file <skill dir>/scripts/task-env.ts proxy up                           # start the machine's proxy
```

These calls need Docker (section "Docker and the sandbox"). The project's own scripts and tests call the package,
`bun --no-env-file node_modules/.bin/elves task-env up`, not a path into the skill's directory.

## What the agent does

| Moment                                                               | Action                                                                                                                                                  |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The task needs its app, a database or a queue                        | Run `up`. It prints the addresses and starts the proxy if it isn't running                                                                              |
| An e2e run                                                           | Run `e2e -- <command>`. The volumes are empty every time. After a failed run look at its stack, which stays: `docker compose -p <project>-<N>-e2e logs` |
| You edit a compose file                                              | Run `check` before the commit                                                                                                                           |
| `elves check` in the project prints `❌ <file>: …`                   | Each line names the service, the rule and the fix. The fix is a separate task of the project, not part of the current one                               |
| It prints `○ <file>: not checked — …`                                | This isn't an error: nothing is known about violations                                                                                                  |
| `elves check -g` says that the proxy isn't running                   | Run `proxy up`. Run it after an update of the skill too, then the container gets the new compose file                                                   |
| `task close` couldn't reach Docker, or old stacks are on the machine | Run `down <N>` for your own task and `prune` for the closed tasks of the project                                                                        |

Never take down the stack of someone else's task. A bare `docker compose down -v` without `-p` may delete the data of
the main checkout.

## The task's stack

| what             | value                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stack            | `<project>-<N>` by the branch's number; `<project>-<N>-e2e` for e2e; `<project>` for the main checkout                                                                                 |
| `<project>`      | the name of the `origin` repository, not of the directory                                                                                                                              |
| address          | `http://<service>.<N>.<project>.localhost`, for e2e `http://<service>.e2e.<N>.<project>.localhost`. Only the services of `env.http` have one; it has the proxy's port if that isn't 80 |
| a published port | `127.0.0.1:<host port>`, printed by `up`                                                                                                                                               |

`env` in the project's `.agents/elves.json` has `http`, the services with their HTTP port inside the container, and
`memoryMb`, the measured memory that the stack needs:

```json
{ "env": { "http": { "web": 3000, "admin": 5173 }, "memoryMb": 3000 } }
```

`up` and `e2e` give the compose file the variable `TASK_ENV_<SERVICE>_URL` for each HTTP service. The e2e command gets
these as well:

| variable                    | value                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `TASK_ENV_PROJECT`          | the Compose project: `docker compose -p "$TASK_ENV_PROJECT" exec db …`                                  |
| `TASK_ENV_<SERVICE>_<PORT>` | a published port: `TASK_ENV_DB_5432=127.0.0.1:55012`. If it isn't tcp, the name ends with `_<PORT>_UDP` |

`<SERVICE>` is the name in capitals with `_` for all other characters.

- **Inside the stack** services reach each other by name, but the short name of an `env.http` service isn't guaranteed:
  another stack on the proxy's network may answer to it. Use the container name `${COMPOSE_PROJECT_NAME}-<service>-1`.
- **A container killed with `OOMKilled: true`, code 137,** isn't necessarily its own limit. If `oom` is 0 and `oom_kill`
  is 1 in its `/sys/fs/cgroup/memory.events`, the Docker VM ran out of memory, maybe because of another stack. Take
  stacks down and leave the code and the limit alone.

### Network subnets

`all predefined address pools have been fully subnetted` means that Docker has no network left: every stack takes one,
and Docker Desktop has about 30 by default. Take down the stacks that nobody needs (`prune`; `docker compose ls` shows
the rest). Or the owner gives Docker smaller subnets in Docker Desktop → Settings → Docker Engine:

```json
{ "default-address-pools": [{ "base": "172.16.0.0/12", "size": 24 }] }
```

## The proxy

It listens only on `127.0.0.1:80` and starts again with Docker until `proxy down`. For an unknown host it answers `404`.
If port 80 is busy, set `ELVES_PROXY_PORT=8080`; the addresses then have the port, `http://web.42.shop.localhost:8080`.
`ELVES_PROXY` is the proxy's name (`elves-proxy` by default), for a second one next to it. In Chromium `Secure` and
`__Host-` cookies work over `http://*.localhost`, and so does the HMR of a dev server with the worktree mounted.

## Docker and the sandbox

Docker doesn't work inside the Claude Code sandbox (`permission denied while trying to connect to the docker API`).

- **This script** needs a separate Bash call with `dangerouslyDisableSandbox`. The e2e command is its child, so it runs
  outside too. An entry in `excludedCommands` doesn't help a script that `bun` runs.
- **Docker itself** (`docker compose -p <stack> logs`, `ps`) works by the owner's entries in `~/.claude/settings.json`.
  They must cover every command of the call, so don't use pipes or redirections. Access to Docker is access to the whole
  machine.

```json
{ "sandbox": { "excludedCommands": ["docker compose *", "docker ps *"] } }
```

### Local ports and task addresses

The sandbox denies `127.0.0.1` too. So curl or a test runner reaches a task's address only outside it, or with this
setting of the owner, which opens the loopback and nothing else. The agent's browser pane isn't in the sandbox.

```json
{ "sandbox": { "network": { "allowLocalBinding": true } } }
```
