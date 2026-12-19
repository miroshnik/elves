---
name: task-env
description: "A task's environment on the machine — its own Docker Compose stack `<project>-<N>`, the e2e stack on clean volumes, and the machine's proxy (Traefik in Docker) that gives task containers the addresses `http://<service>.<N>.<project>.localhost` without host ports — different hosts, different cookies: parallel sessions don't log each other out; `task-env check` holds the compose file to the task isolation rules. When — you run the task's app, its services or e2e locally; a task needs a database, a queue or another service; Docker is out of network subnets or closed tasks' stacks hang on the machine; `check -g` or the session start says the proxy isn't running; `check` printed ❌ or ○ lines about the compose file; a task's `*.localhost` address doesn't open; you add Traefik labels or edit a compose file; two sessions fight over a port, a container or a volume; port 80 is busy; asked how task addresses work, about Secure cookies or the sandbox — even if 'proxy' or 'isolation' wasn't said."
allowed-tools: Bash(bun *skills/task-env/scripts/task-env.ts *)
---

# task-env — a task's environment: its own Compose stack, addresses `*.localhost` through one proxy

Parallel sessions of one project run their apps at once, and on `localhost` they share ports, databases and cookies. So
each task gets a copy of the project's compose file as a Compose project of its own, and one proxy per machine (Traefik)
gives its apps hosts of their own: no host ports, separate cookies. Commands, options and exit codes —
`task-env <command> --help`; what the compose file must hold — `docs/parallel-checkouts.md`, loaded with compose files;
why — `tests/capabilities/task-env/stacks.md` in Elves.

```bash
bun --no-env-file <skill dir>/scripts/task-env.ts up                                 # the task's stack
bun --no-env-file <skill dir>/scripts/task-env.ts e2e -- bun --bun playwright test   # the e2e stack and the run on it
bun --no-env-file <skill dir>/scripts/task-env.ts down                               # both of them away
bun --no-env-file <skill dir>/scripts/task-env.ts proxy up                           # the machine's proxy
```

Outside the sandbox — section "Docker and the sandbox". The project's own scripts and tests call the package's
`bun --no-env-file node_modules/.bin/elves task-env up`, not a path into a skill directory.

## What the agent does

| Moment                                                                | Action                                                                                                                           |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| The task's app, database or queue is needed                           | `up`: it prints the addresses and starts the proxy if it isn't running                                                           |
| An e2e run                                                            | `e2e -- <command>`: clean volumes every time; a failed run is examined on its stack (`docker compose -p <project>-<N>-e2e logs`) |
| You edit a compose file                                               | `check` before the commit                                                                                                        |
| The project's `elves check` printed `❌ <file>: …`                    | each line names the service, the rule and the fix; fixing it is its own task in the project, not the current one                 |
| `○ <file>: not checked — …`                                           | nothing is known about violations, it isn't an error                                                                             |
| `elves check -g`: the proxy isn't running                             | `proxy up`; after a skill update too — it brings the container to the new compose file                                           |
| `task close` couldn't reach Docker, or old stacks hang on the machine | `down <N>` for my task, `prune` for the project's closed ones                                                                    |

Another task's stack is never taken down, and a bare `docker compose down -v` without `-p` may wipe the main checkout's.

## The task's stack

| what             | value                                                                                                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stack            | `<project>-<N>` by the number in the branch, e2e — `<project>-<N>-e2e`, the main checkout — `<project>`                                                                       |
| `<project>`      | the repository of `origin`, not the directory                                                                                                                                 |
| address          | `http://<service>.<N>.<project>.localhost`, e2e — `http://<service>.e2e.<N>.<project>.localhost`; only for the services of `env.http`, with the proxy's port when it isn't 80 |
| a published port | `127.0.0.1:<host port>`, printed by `up`                                                                                                                                      |

`env` in the project's `.agents/elves.json`: `http` — a service and its HTTP port inside the container, `memoryMb` —
what the stack needs, measured:

```json
{ "env": { "http": { "web": 3000, "admin": 5173 }, "memoryMb": 3000 } }
```

`up` and `e2e` give Compose's interpolation `TASK_ENV_<SERVICE>_URL` of each HTTP service; the e2e command also gets:

| variable                    | value                                                                         |
| --------------------------- | ----------------------------------------------------------------------------- |
| `TASK_ENV_PROJECT`          | the Compose project: `docker compose -p "$TASK_ENV_PROJECT" exec db …`        |
| `TASK_ENV_<SERVICE>_<PORT>` | a published port: `TASK_ENV_DB_5432=127.0.0.1:55012`; not tcp — `_<PORT>_UDP` |

`<SERVICE>` — in capitals, other characters `_`.

- **Inside the stack** services reach each other by name, but the short name of an `env.http` service isn't guaranteed:
  use the container name `${COMPOSE_PROJECT_NAME}-<service>-1`.
- **A container killed with `OOMKilled: true`, code 137,** isn't necessarily its own limit: `oom` 0 with `oom_kill` 1 in
  its `/sys/fs/cgroup/memory.events` — the Docker VM ran out, maybe by another stack: take stacks down, don't touch the
  code or the limit.

### Network subnets

`all predefined address pools have been fully subnetted` — every stack is a network, and Docker Desktop has about 30 by
default. Take down stacks nobody needs (`prune`; others — `docker compose ls`), or the owner gives Docker smaller
subnets in Docker Desktop → Settings → Docker Engine:

```json
{ "default-address-pools": [{ "base": "172.16.0.0/12", "size": 24 }] }
```

## The proxy

It listens on `127.0.0.1:80` only and comes back with Docker, until `proxy down`; an unknown host — `404`. Port 80 is
busy — `ELVES_PROXY_PORT=8080`, and the addresses carry it: `http://web.42.shop.localhost:8080`. `ELVES_PROXY` — its name
(default `elves-proxy`), for a second one next to it. `Secure` and `__Host-` cookies work over `http://*.localhost` in
Chromium, and so does a dev server's HMR with the worktree mounted.

## Docker and the sandbox

Docker doesn't work inside the Claude Code sandbox (`permission denied while trying to connect to the docker API`).

- **This script** — a separate Bash call with `dangerouslyDisableSandbox`; the e2e command is its child and runs
  outside too. No `excludedCommands` entry takes out a script run by `bun`.
- **Docker itself** (`docker compose -p <stack> logs`, `ps`) — by the owner's entries in `~/.claude/settings.json`;
  every command of the call must be covered, so no pipes or redirections. Access to Docker is access to the whole
  machine.

```json
{ "sandbox": { "excludedCommands": ["docker compose *", "docker ps *"] } }
```

### Local ports and task addresses

The sandbox denies `127.0.0.1` too, so curl or a test runner reaches a task's address only outside it — or with the
owner's setting, which opens the loopback and nothing else. The agent's browser pane isn't in the sandbox.

```json
{ "sandbox": { "network": { "allowLocalBinding": true } } }
```
