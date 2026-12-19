---
paths:
  - "**/*compose*.yml"
  - "**/*compose*.yaml"
  - "**/.env*"
  - "**/playwright.config.*"
---

# Compose files, env files and the Playwright config of parallel tasks

A rule Claude Code loads with these files: what they hold so that parallel
tasks don't share ports, databases and cookies. Bringing a stack up, its
names and the proxy — the `elves:task-env` skill.

## The compose file

The task's environment is this file and nothing else: an app started on the
host, a shared database container or the machine's Redis is shared by all
tasks again.

- **Every app and everything it reaches** — databases, queues, cache, mail,
  storage, emulators — is a service; apps reach them by the service name
  (`postgres://db:5432/app`): no host variables, no names per task.
- **An app's HTTP port** goes into `env.http` of `.agents/elves.json`, not
  into `ports`: only those services get an address.
- **A heavy service** (ClickHouse, Kafka) — in `profiles`: every task gets a
  copy of its own, so only the tasks that need it start it.
- **Four entries break isolation silently;** after an edit — `task-env check`:

| Not                                                          | Because                                   | Instead                                                                          |
| ------------------------------------------------------------ | ----------------------------------------- | -------------------------------------------------------------------------------- |
| `container_name`                                             | the second stack can't start              | nothing: Compose names containers by the project                                 |
| a fixed host port (`5432:5432`)                              | the second stack can't start              | `127.0.0.1::5432` — Docker picks the port — or no `ports`                        |
| `name:` or `external` on a volume or a network               | one task's `down -v` wipes another's data | nothing                                                                          |
| an absolute path (`~/…` too) to code in `volumes` or `build` | the stack runs another checkout's code    | `./src` — from the compose file; the Docker socket and `/etc/localtime` are fine |

## The app's address

The app lives at `http://web.<N>.<project>.localhost`, not at
`localhost:3000`, and everything that builds absolute links follows it.

- **The base URL** — a variable with a default for CI:

  ```yaml
  services:
    web:
      environment:
        APP_URL: ${TASK_ENV_WEB_URL:-http://localhost:3000}
  ```

  The same for `NEXTAUTH_URL` / `AUTH_URL`, `ORIGIN` and another service that
  sends links; one baked in at build time (`NEXT_PUBLIC_*_URL`, `VITE_*_URL`)
  — in `build.args`. A value written as is would be the same for every task.

- **A framework that takes the address from the request** gets the client's
  `Host` through the proxy: Auth.js — `AUTH_TRUST_HOST=true` without
  `AUTH_URL`.
- **Emails** — a mail catcher (Mailpit) as a service of the file.
- **Check** that no host port of the app is left:
  `grep -rn "localhost:3000" *compose*.y*ml .env* playwright.config.*`.

## Callbacks of external services

- **OAuth redirect URI** —
  `http://web.<N>.<project>.localhost/api/auth/callback/<provider>`: it goes
  through the user's browser, which resolves `*.localhost` itself. Providers
  match it exactly: Google takes no wildcards, and whether it takes a
  `*.localhost` subdomain its docs don't say — check in the console; GitHub
  with wildcard matching on takes the callback `http://<project>.localhost/…`
  for every task. A dev OAuth app of its own; what a provider doesn't take — a
  stub in e2e.
- **Webhooks** don't reach `*.localhost` from the internet: the forwarder is
  a service of the stack. Stripe — its CLI:

  ```yaml
  services:
    stripe:
      image: stripe/stripe-cli
      profiles: [stripe]
      command: listen --api-key ${STRIPE_SECRET_KEY:-} --forward-to http://web:3000/api/webhooks/stripe
  ```

  `stripe listen --print-secret` once gives the app's
  `STRIPE_WEBHOOK_SECRET`: it doesn't change between runs. The key — a
  test-mode one, from the environment. Every running `listen` gets every event
  of the account: the app answers `2xx` to an object it doesn't have. A tunnel
  (ngrok, cloudflared) — one per stack too.

## The Playwright config

```ts
// playwright.config.ts
import { defineConfig } from "@playwright/test";

const stack = process.env.TASK_ENV_WEB_URL; // set by `task-env e2e -- …`; not set in CI
const baseURL = stack ?? "http://localhost:3000";

export default defineConfig({
  use: { baseURL },
  webServer: stack
    ? undefined
    : {
        // the stack serves the app: the runner starts no server
        command: "bun run build && bun run start",
        url: baseURL,
        reuseExistingServer: false, // a busy port is an error, not someone else's server
      },
});
```

- **The database of factories and seeds** — `TASK_ENV_DB_5432`
  (`127.0.0.1:<port>`) when `db` publishes `127.0.0.1::5432`. **All** the
  run's connection variables (`DATABASE_URL`, `DIRECT_URL`, `PG*`) are built
  from it: one forgotten sends seeds into another database.
- **`reuseExistingServer: !process.env.CI`** of the Playwright template
  silently picks up the neighbor's server: the tests run against someone
  else's code and database.
- **A busy port outside the stack** — first its owner:
  `lsof -nP -iTCP:<port> -sTCP:LISTEN`, then the process's directory
  (`lsof -a -p <PID> -d cwd -Fn`). Someone else's I don't kill.
