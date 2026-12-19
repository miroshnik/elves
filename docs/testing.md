---
paths:
  - "**/*.test.*"
  - "**/*.spec.*"
  - "**/*.e2e.*"
  - "**/tests/**"
  - "**/e2e/**"
  - "**/playwright.config.*"
  - "**/bunfig.toml"
---

# How to test: runs, environment, e2e, UI in a browser

A rule Claude Code loads with test files and runner configs. Which check a
decision needs and how it can fail — `skills/spec/canon.md`; the Playwright
config of a task's stack — `docs/parallel-checkouts.md`.

## Run and result

- **Before a commit — `elves precommit`, not each check by hand;** what it
  runs — its `--help`. It finds the tests of a change by the import graph and
  by the names of changed non-module files. What it doesn't see I run by
  path:
  - a test that starts a script as a process, calls an app behind its server
    or imports dynamically — the files that name the changed one
    (`grep -rl <file> tests`); a path next to `--changed` narrows the set, not
    widens it;
  - a test that builds a file's name from parts or reads a whole folder;
  - e2e — the changed specs
    (`bun --bun playwright test --only-changed=origin/main --pass-with-no-tests`)
    and, after a change of a fixture or a page object, the specs that import it:
    under Bun Playwright doesn't follow a spec's imports;
  - `test:slow` — when the change touches what it checks.

  The runner config, its global setup or the lock file changed — `test` in
  full: every test depends on them, and no import shows it.

- **The project's checks are Bun's, with its defaults:** `lint` — `bun lint`,
  `typecheck` — `bun check`, the format — `bun fmt`, in CI with `--check`.
  Biome, Prettier and ESLint go, packages and configs.
- **After a small edit — `precommit` again, it is incremental; the full run
  is CI's.** A check with unchanged inputs is the line «already green on
  <sha>».
- **The result — by the runner's summary, not the exit code.** There is a
  summary with no failed, `did not run` or `interrupted` tests, and every
  `flaky` is investigated. A wrapper (`| tail`, `&& echo ok`) returns 0 for a
  run killed in the middle, and filtering the output by `Error:` finds the app
  server's harmless lines.
- **A long run — as a background command** with a generous timeout, by the
  project's script: it waits in the machine queue, and the tool's timeout
  kills it there.
- **A timeout suspected of load** — the run's output has
  `slot: the machine is overloaded — …`: the same run on an idle machine, no fix
  in the test. No such line, or red again — the cause is in the test or the
  code. A flake is repeated (`--repeat-each`) by the project's script too.
- **A failed test's artifacts — set aside at once:** Playwright clears
  `test-results/` at the start of the next run.

  ```bash
  cp -R test-results "$TMPDIR/e2e-<task>-$(date +%H%M%S)"
  bunx playwright show-trace "$TMPDIR"/e2e-<task>-*/<test>/trace.zip
  ```

- **A build and a run against it — not in parallel:** rebuilding under a
  running server swaps the chunks of open pages.
- **A child `playwright test` of a `bun test`** refuses to run under
  `JEST_WORKER_ID` of its worker: a `preload` in `bunfig.toml` deletes the
  variable. Runner workers in the machine queue — the `elves:slot` skill.
- **A slow level** — tests that need Docker or a live server — is a script of
  its own (`test:slow`), chosen by file name.

## Environment

- **Each command reads its own env files** (section "Framework: three
  questions"), and an env pulled from the host (`vercel env pull`) may carry
  production addresses: a local production build takes it and goes to the
  production database.
- **Exports win over files,** and a production server may read no files: a
  local build, server and e2e run only with an explicitly exported local
  environment, the same for all three — public variables are baked in at build
  time, so a changed address means a rebuild.

  ```bash
  set -a; . ./.env.e2e; set +a        # own file, local addresses only
  bun run build && bun run test:e2e
  ```

- **Where the env points — check with a command:**

  ```bash
  grep -H -E '^[A-Z_]*_URL=' .env* | sed -E 's#(://[^:]+:)[^@]+@#\1***@#'
  ```

- **A fresh database per run.** CI starts from an empty one; a test that is
  red on a populated local database depends on others' data — a defect of the
  test. `task-env e2e` gives clean volumes every run.

## e2e

- **Against a production build, not the dev server,** which compiles routes
  and re-bundles dependencies under a run: in the task's stack — a profile or
  a build target of the app's service, without it — `webServer.command`.
- **External services — stubs or emulators** by the environment of the e2e
  server. A side effect ("email sent", "payment created") — by polling your
  own database or the emulator, not via a UI.
- **Shared data — a setup project, once per run,** not a file's `beforeAll`:
  otherwise two files at once see "missing — creating" and fail on a unique
  key.

  ```ts
  // playwright.config.ts
  projects: [
    { name: 'setup', testMatch: /global\.setup\.ts/ },
    { name: 'e2e', dependencies: ['setup'], use: { storageState: 'tests/.auth/user.json' } },
  ],
  ```

- **Log in with a saved session:** the setup project writes `storageState`;
  the login form is checked by one test of the login itself.
- **Your own data — under a unique prefix**
  (`` `e2e-${testInfo.workerIndex}-${Date.now()}-${rnd}` ``), created and
  cleaned up directly in the database (factories in `tests/lib`), not via the
  UI.
- **A fixture doesn't surface in others' lists:** its creation date is in the
  past, and a test looks for a known entity by name, not for the table's first
  row.
- **Wait for the response — before the action and by its own URL:**
  registered after the click it misses a fast one, without the filter it
  catches someone else's request.

  ```ts
  const saved = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/orders/${id}`) && r.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save" }).click();
  expect((await saved).ok()).toBe(true);
  ```

- **The first action after an SSR navigation may be lost** before hydration:
  the button is in the HTML, its handler isn't there yet. The action and the
  check of its result go into one retried block, not a pause — only an
  idempotent action (open, select), and with its own `timeout`: the default
  retries until the test's.

  ```ts
  await expect(async () => {
    await page.getByRole("button", { name: "Filter" }).click();
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  ```

  Navigate straight to the canonical URL: a redirect is one more hydration.
  Assertions are web-first (`toHaveText`, `toBeVisible`), not
  `textContent()`.

- **A guard for a framework's dev warning** (hydration, list keys) — a unit
  test in dev mode (happy-dom): the production build strips the warnings, and
  in e2e the guard can't fail.

## UI in the agent's browser

- **State — from the DOM, a screenshot — only for the look.** A hidden pane or
  a background tab is throttled: a closed popup stays mounted and looks open
  until its exit animation ends. So "doesn't close", "the click didn't work"
  is a bug only after reading the page before the action and after it — the
  accessibility tree (`read_page`, `find`) or JS:

  ```js
  ((el) =>
    el && {
      state:
        el.dataset.state ??
        (el.hasAttribute("data-closed") ? "closed" : "open"),
      anims: el.getAnimations({ subtree: true }).map((a) => a.playState),
    })(
    document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]'),
  );
  ```

  `data-state` — Radix, shadcn/ui; `data-open`/`data-closed` — Base UI,
  Headless UI; no element — the popup is closed. A bug — the state didn't
  change, or the animations ended and the closed element is still visible.

- **A screenshot of the result** — with the pane visible and after the
  animations end, not after a pause.
- **Login** — the same `storageState`, without typing a password.

## Unit tests

- **A mock goes at the external edge and behaves like the real thing:** a
  third-party API's HTTP, email, the clock — with the codes, delays and error
  format of its docs. A mock of your own module hides its behavior.
- **An entry point — through the same input as in production:** a form handler
  gets a `Request` or `FormData`, a route — an HTTP request, not a ready-made
  object: otherwise the test doesn't see parsing, type coercion and missing
  fields.

## Framework: three questions

Before a project's first e2e run — answer from its framework's documentation
and write the answer into the project's `docs/` (an environment recipe):

1. Which env files the dev server, the build and the production server read,
   and whether an already exported environment wins over them.
2. What is baked into the build and doesn't change without a rebuild.
3. How to serve a production build locally and where its directory is.

Next.js:

1. `dev` — `.env.development*`, `build` and `start` — `.env.production*`,
   `.env.local` and `.env` — both; under `NODE_ENV=test` `.env.local` isn't
   read; an exported variable wins.
2. `NEXT_PUBLIC_*`.
3. `next build && next start`, the directory — `.next`.

## Test knowledge in the project

The project's `docs/` hold only recipes for its environment and the answers to
the three questions. A checkable rule about tests is a standard
`tests/standards/<name>`; what a helper creates and cleans up — its JSDoc in
`tests/lib`.
