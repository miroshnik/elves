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

Claude Code loads this rule with test files and runner configs. Which check a
decision needs is in `skills/spec/canon.md`, the Playwright config of a task's
stack is in `docs/parallel-checkouts.md`.

## Run and result

- **Before a commit run `elves precommit`, not each check by hand.** It finds
  the tests of a change by the import graph and by the names of changed files
  that aren't modules. Run by path what it doesn't see:
  - a test that starts a script as a process, calls an app behind its server or
    imports dynamically. Find it by the name of the changed file
    (`grep -rl <file> tests`). Don't add its path to `--changed`: that narrows
    the set;
  - a test that builds a file's name from parts or reads a whole folder;
  - the changed specs of e2e
    (`bun --bun playwright test --only-changed=origin/main --pass-with-no-tests`).
    After a change of a fixture or a page object run the specs that import it,
    because under Bun Playwright doesn't follow the imports of a spec;
  - `test:slow`, if the change touches what it checks.

  If the runner config, its global setup or the lock file changed, run the whole
  `test`: every test depends on them, and no import shows it.

- **The project's checks are Bun's, with its defaults:** `lint` — `bun lint`,
  `typecheck` — `bun check`, the format — `bun fmt`, in CI with `--check`.
  Remove Biome, Prettier and ESLint, the packages and the configs.
- **After a small edit — `precommit` again, it is incremental; the full run is
  CI's.** For a check whose inputs didn't change it prints «already green on
  <sha>».
- **Judge a run by the runner's summary, not by the exit code.** The summary
  must be there, without failed, `did not run` or `interrupted` tests, and every
  `flaky` is investigated. A wrapper (`| tail`, `&& echo ok`) returns 0 even if
  the run was killed. A search for `Error:` finds harmless lines of the app's
  server.
- **Start a long run as a background command** with a generous timeout, by the
  project's script. It may wait in the machine queue, and a short timeout would
  kill it there.
- **If you suspect that load caused a timeout,** look for
  `slot: the machine is overloaded — …` in the output. If the line is there,
  leave the test as it is and run it again when the machine is free. Without the
  line, or if it is red again, the cause is in the test or the code. Repeat a
  flake (`--repeat-each`) by the project's script too.
- **Copy the artifacts of a failed test at once:** Playwright clears
  `test-results/` when the next run starts.

  ```bash
  cp -R test-results "$TMPDIR/e2e-<task>-$(date +%H%M%S)"
  bunx playwright show-trace "$TMPDIR"/e2e-<task>-*/<test>/trace.zip
  ```

- **Don't rebuild during a run against the build:** the chunks of open pages
  would change.
- **`playwright test` started from a `bun test`** refuses to run, because the
  worker sets `JEST_WORKER_ID`. Delete the variable in a `preload` of
  `bunfig.toml`. How many workers to start is in the `elves:slot` skill.
- **`afterAll` stops what a test started,** for the whole run the `afterAll` of
  a `preload`. Don't use `process.on("exit")`: `bun test` never calls it.
- **Slow tests,** which need Docker or a live server, have their own script
  (`test:slow`) that chooses them by file name.

## Environment

- **Each command reads its own env files** (section "Framework: three
  questions"). An env pulled from the host (`vercel env pull`) may have
  production addresses. A local production build takes it and goes to the
  production database.
- **Exported variables win over files,** and a production server may read no
  files. So export one local environment for the build, the server and e2e.
  Public variables are built in: rebuild after an address changes.

  ```bash
  set -a; . ./.env.e2e; set +a        # own file, local addresses only
  bun run build && bun run test:e2e
  ```

- **Check where the env points:**

  ```bash
  grep -H -E '^[A-Z_]*_URL=' .env* | sed -E 's#(://[^:]+:)[^@]+@#\1***@#'
  ```

- **Every run has a fresh database.** CI starts from an empty one. A test that
  is red on a local database with data depends on others' data, and that is a
  defect of the test. `task-env e2e` starts every run with clean volumes.

## e2e

- **Test a production build, not the dev server,** which compiles routes and
  bundles dependencies during the run. In the task's stack this is a profile or
  a build target of the app's service, without a stack it is
  `webServer.command`.
- **External services are stubs or emulators,** set by the environment of the
  e2e server. Check a side effect ("email sent", "payment created") by polling
  your own database or the emulator, not in a UI.
- **A setup project creates shared data once per run.** In a `beforeAll` two
  files would create it at the same time and fail on a unique key.

  ```ts
  // playwright.config.ts
  projects: [
    { name: 'setup', testMatch: /global\.setup\.ts/ },
    { name: 'e2e', dependencies: ['setup'], use: { storageState: 'tests/.auth/user.json' } },
  ],
  ```

- **Log in with a saved session:** the setup project writes `storageState`. Only
  the test of the login itself uses the login form.
- **A test's own data has a unique prefix**
  (`` `e2e-${testInfo.workerIndex}-${Date.now()}-${rnd}` ``). Create and delete
  it directly in the database, by factories in `tests/lib`, not in the UI.
- **A fixture must not get into others' lists:** give it a creation date in the
  past. A test looks for an entity by name, not for the first row of the table.
- **Start to wait for a response before the action, and by its URL.** After the
  click you miss a fast one, without the filter you catch someone else's
  request.

  ```ts
  const saved = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/orders/${id}`) && r.request().method() === "PATCH",
  );
  await page.getByRole("button", { name: "Save" }).click();
  expect((await saved).ok()).toBe(true);
  ```

- **The first action after an SSR navigation may be lost** before hydration: the
  button is in the HTML, but its handler isn't there yet. Don't add a pause. Put
  the action and the check of its result into one block that is retried. The
  action must be idempotent (open, select), and the check needs its own
  `timeout`, because the default is that of the test.

  ```ts
  await expect(async () => {
    await page.getByRole("button", { name: "Filter" }).click();
    await expect(page.getByRole("dialog")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  ```

  Go straight to the canonical URL: a redirect is one more hydration. Use
  web-first assertions (`toHaveText`, `toBeVisible`), not `textContent()`.

- **Check a framework's dev warning** (hydration, list keys) in a unit test in
  dev mode (happy-dom). A production build has no warnings, so in e2e the check
  can't fail.

## UI in the agent's browser

- **Read the state from the DOM; a screenshot only shows the look.** A hidden
  pane or a background tab is throttled, and a closed popup looks open until its
  exit animation ends. Before you call "doesn't close" or "the click didn't
  work" a bug, read the page before and after the action, by the accessibility
  tree (`read_page`, `find`) or JS:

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

  Radix and shadcn/ui have `data-state`, Base UI and Headless UI have
  `data-open`/`data-closed`. Without an element the popup is closed. It is a bug
  if the state didn't change, or if the animations ended and the closed element
  is still visible.

- **Take a screenshot of the result** when the pane is visible and the
  animations have ended, not after a pause.
- **Log in** with the same `storageState`, don't type a password.

## Unit tests

- **Mock only the external edge, and like the real thing:** the HTTP of a
  third-party API, email, the clock, with the codes, delays and errors of its
  docs. A mock of your own module hides its behavior.
- **Call an entry point with the input that it gets in production:** a form
  handler with a `Request` or `FormData`, a route with an HTTP request. With a
  ready object the test doesn't see parsing, type coercion and missing fields.

## Framework: three questions

Before a project's first e2e run look up each answer in its framework's
documentation and write it into the project's `docs/`:

1. Which env files the dev server, the build and the production server read,
   and whether an already exported environment wins over them.
2. What is baked into the build and doesn't change without a rebuild.
3. How to serve a production build locally and where its directory is.

## Test knowledge in the project

The project's `docs/` have only recipes for its environment and the answers to
the three questions. A rule about tests that can be checked is a standard,
`tests/standards/<name>`. What a helper creates and deletes is in its JSDoc in
`tests/lib`.
