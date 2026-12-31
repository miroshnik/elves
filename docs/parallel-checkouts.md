---
paths:
  - "**/*compose*.yml"
  - "**/*compose*.yaml"
  - "**/.env*"
  - "**/playwright.config.*"
---

# Compose files, env files and the Playwright config of parallel tasks

Claude Code loads this rule with these files. It keeps parallel tasks from
sharing ports, databases and cookies. Stacks and the proxy are in the
`elves:task-env` skill.

## The compose file

The environment of a task is this file and nothing else. An app started on the
host, a common database container or the machine's Redis would be shared by all
tasks.

- **Every app and everything it uses is a service:** databases, queues, cache,
  mail, storage, emulators. Apps reach them by the service name
  (`postgres://db:5432/app`), without variables for the host or names per task.
- **An app's HTTP port** goes into `env.http` of `.agents/elves.json`, not into
  `ports`. Only the services named there get an address.
- **A heavy service** (ClickHouse, Kafka) has `profiles`. Every task gets its
  own copy, so only the tasks that need it should start it.
- **Four entries break the isolation silently.** Run `task-env check` after an
  edit:

| Not                                                          | Because                                   | Instead                                                                         |
| ------------------------------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------- |
| `container_name`                                             | the second stack can't start              | nothing: Compose names containers by the project                                |
| a fixed host port (`5432:5432`)                              | the second stack can't start              | `127.0.0.1::5432`, Docker picks the port; or no `ports`                         |
| `name:` or `external` on a volume or a network               | one task's `down -v` wipes another's data | nothing                                                                         |
| an absolute path (`~/…` too) to code in `volumes` or `build` | the stack runs another checkout's code    | `./src`, from the compose file; the Docker socket and `/etc/localtime` are fine |

## The app's address

The address of the app is `http://web.<N>.<project>.localhost`, not
`localhost:3000`. Everything that builds absolute links must use it.

- **The base URL** comes from a variable with a default for CI:

  ```yaml
  services:
    web:
      environment:
        APP_URL: ${TASK_ENV_WEB_URL:-http://localhost:3000}
  ```

  So do `NEXTAUTH_URL` / `AUTH_URL`, `ORIGIN` and those of other services that
  send links. An address that is built in (`VITE_*_URL`) goes into `build.args`.
  A fixed value would be the same for every task.

- **A framework that takes the address from the request** gets the client's
  `Host` through the proxy. Auth.js needs `AUTH_TRUST_HOST=true` and no
  `AUTH_URL`.
- **Emails** go to a mail catcher (Mailpit), a service of the file.
- **Check** that no host port of the app is left:
  `grep -rn "localhost:3000" *compose*.y*ml .env* playwright.config.*`.

## Callbacks of external services

- **The OAuth redirect URI** is
  `http://web.<N>.<project>.localhost/api/auth/callback/<provider>`. It works
  because the user's browser resolves `*.localhost` itself. Providers compare it
  exactly. GitHub with wildcard matching takes the callback
  `http://<project>.localhost/…` for all tasks. Google has no wildcards, and its
  docs don't say whether it takes a `*.localhost` subdomain: check in the
  console. Use a separate OAuth app for development, and a stub in e2e for what
  a provider doesn't take.
- **Webhooks** can't reach `*.localhost` from the internet, so the stack has a
  service that forwards them. For Stripe it is its CLI:

  ```yaml
  services:
    stripe:
      image: stripe/stripe-cli
      profiles: [stripe]
      command: listen --api-key ${STRIPE_SECRET_KEY:-} --forward-to http://web:3000/api/webhooks/stripe
  ```

  Run `stripe listen --print-secret` once to get `STRIPE_WEBHOOK_SECRET`; it
  stays the same between runs. Use a test-mode key from the environment. Every
  running `listen` gets all events of the account, so the app must answer `2xx`
  for an object that it doesn't have. A tunnel (ngrok, cloudflared) is one per
  stack too.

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

- **Factories and seeds** connect to `TASK_ENV_DB_5432` (`127.0.0.1:<port>`), if
  `db` publishes `127.0.0.1::5432`. Build **all** connection variables of the
  run from it (`DATABASE_URL`, `DIRECT_URL`, `PG*`): one forgotten variable
  sends the seeds to another database.
- **`reuseExistingServer: !process.env.CI`** from the Playwright template
  silently takes a neighbor's server, with someone else's code and database.
- **If a port outside the stack is busy,** find its owner first,
  `lsof -nP -iTCP:<port> -sTCP:LISTEN`, then the directory of the process,
  `lsof -a -p <PID> -d cwd -Fn`. Don't kill someone else's process.
