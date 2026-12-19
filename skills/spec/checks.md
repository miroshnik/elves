# spec skill checks — the harness, the architecture model, the entry-point log

Reference for the "Checks" section in `SKILL.md`: how to wire each deterministic check into the project's tests.

Which check for what:

| What to check | With what | Where in `tests/` |
|---|---|---|
| A convention on every item of a registry from the code ("every mutation writes an audit record") | `invariant` | `standards/<name>/` |
| A lint rule: «not allowed», «allowed», «outside scope» | `examples`, `bunLinter` | `standards/<topic>/` + a rules fragment (`eslint.ts`, `<section>.eslint.ts`) |
| A lint rule in a standard's folder | `elves spec-lint --write` → `[lint]` of `bunfig.toml`, `lintRules` | the tree's `eslint.ts` and `<section>.eslint.ts` fragments, `standards/<topic>/` |
| Out of scope and an item's exception with its own file | `fileOf` in `invariant`; a mark `spec-outside(<decision>)` / `spec-exception(<decision>) #N` in the file (`marksIn`), in JSON — the value of the `"//"` key | the item's file (a route, a script, a migration, a workspace package's `package.json`) |
| Exceptions with a ratchet | `exceptionsIn()` → `exceptions` in `invariant`; a disable `-- #N reason` + `lintExceptions` | the decision folder's `exceptions/<item>.json` |
| Architecture model: module boundaries, directories, packages | `boundariesConfig`, `architecture` | `architecture/model.ts`, `architecture/<name>/` |
| External systems: hosts, packages, keys and headers — only in adapters, a perimeter without an adapter, network in tests, CSP | `externals` in the model, `architecture`, `networkGuard`, `cspConnectSrc` | `architecture/model.ts`, test setup |
| Containers: modules and libraries, links, deploy configs (compose, Supabase, Vercel, Terraform), storage clients | `containers` in the model, `architecture`, `deployUnits` | `architecture/model.ts` |
| Monorepo workspace packages — in the model's roots; dev tools outside the model — out of scope with a reason | `architecture` (`outside`), `workspacePackages` | `architecture/model.ts`, a mark in the package's `package.json` |
| Interaction order in a scenario, a sequence diagram | `trace` in boundary wrappers, `sequence` | a capability test |
| Every entry point is called by a capability test | `journal` + `spec-claims` after the run | `standards/entry-points/` |
| No code without a consumer (files, exports, dependencies, knip config; production mode) | `deadCode` from the knip report, the `knip-hints.cjs` reporter | `standards/dead-code/` |
| Environment variables are declared and read (monorepo — per app) | `envVars`, `dotenvNames`, `configGet` in `readers` | `standards/env/` |


A deterministic check is runner tests: they are in the report, and so in
`docs/spec` and in `spec-diff`. The harness doesn't depend on the runner — you
pass it the runner's `it` (bun test, Playwright `test`). Import it from
the project's package: `@miroshnik/elves/spec/harness` (the model —
`@miroshnik/elves/spec/architecture`, a lint rules fragment —
`@miroshnik/elves/spec/lint-config`); the package gives the TypeScript
source, and only Bun loads it — `bun test`, `bun lint`, Playwright under
`bun --bun`.

- The type checker reads that source, and the harness imports `speclib.ts`
  and `architecture.ts` with the `.ts` extension: `allowImportingTsExtensions`
  (together with `noEmit`) is needed in *every* tsconfig that checks the
  importing file: the root
  one, `tsconfig.spec.json`, the e2e package's config; otherwise `tsc` gives
  TS5097. A build config with emit (`tsconfig.build.json` for `nest build`)
  doesn't accept the flag: tests are excluded from it, and when it extends the
  checking config, it turns off both the flag and `noEmit`.
- A project on `module: commonjs` under TypeScript 5.x without
  `esModuleInterop` can't type-check the harness: `import path from
  "node:path"` is TS1259; `bun test` and Playwright run it without the flag
  too. Tests with the harness go under a tsconfig with `esModuleInterop` or
  `module: nodenext`;
  TypeScript 6+ always enables `esModuleInterop`.

**Standards and architecture run once — `test:spec`.** They are static checks
over the code: no app, browser or database, the same result in any job and
environment. One run per CI run is enough: the `test:spec` script in a fast job
of its own; `test` excludes them with the runner's own filter
(`bun test --path-ignore-patterns`), the e2e run doesn't take them —
Playwright's `testDir` holds the browser tests only (a standard that itself
needs a browser is one of them and runs there, once). Measured in a project
where they ran inside the unit and e2e jobs: about 14% of the unit time and
37% of e2e, the longest branch of the run. The entry-point reconciliation
isn't one of them: `spec-claims` reads the logs of all runs, after them
(below). Scripts — `SKILL.md`, "Wiring into a repository"; the workflow —
`ci.md`.

**`invariant` — registry + invariant.** A behavior convention ("every mutation
writes an audit record", "every route checks a permission") is checked on every
element of a registry taken from the code, not on a single example:

```ts
import { describe, expect, it } from "bun:test";
import { invariant } from "@miroshnik/elves/spec/harness";

const mutations = await listMutations(); // from the code: router, schema, files — not a handwritten list

describe("every mutation writes an audit record", () => {
  invariant(it, {
    registry: "mutations",
    items: mutations,
    name: (m) => `${m.name} writes an audit record`,
    check: async (m) => expect(await auditRowsAfter(m)).toHaveLength(1),
    violator: { name: "mutation without an audit record", item: fakeMutationWithoutAudit },
  });
});
```

Tests: «registry «mutations» is not empty» — a typo in a
path or a query gives an empty registry and a green check that checks nothing;
«violator does not pass: …» — the check must fail
on a known violator; one test per element, named with a statement; element
tests are ordered by name, not by registry order — the order of files and
queries depends on the machine, and `docs/spec` mustn't. No counters in names:
as the registry grows, `spec-diff` shows only the new elements. The registry is
computed before the tests are registered: an async one — with a top-level
`await` in the file.

On real code:

- *several conventions over one registry in a folder* — each has a `rule`
  ("audit", "cancel"): the service tests name it
  («registry «forms» is not empty (audit)»), an exception in the folder's shared
  `exceptions/` carries the same `rule` (without `rule` — it applies to all of
  the folder's conventions; a `rule` the folder doesn't have is red, below);
- *outside scope* — `outside: [{ item, reason }]` (by `key`): the login form, a
  section that differs on purpose — its own test «outside scope: <key>»
  with the reason on the page, not a filter in the test code; the element
  dropped out of the registry — «remove from scope»; an element
  with its own file — a mark in it (below, "Mark on the element");
- *required elements* — `includes: ["invoice", …]`: the not-empty test won't
  notice that the query lost half the registry;
- *a check made of several halves* (client and server) — `violator` as a list:
  a violator for each half;
- *a registry over source files* — `sources(root, ["src"])`: the file list is
  cheap, the text is read in the element's check, not while collecting tests;
  the violator is `source("src/fake.ts", "…text…")`.

**`examples` — examples for a lint rule.** A rule is checked on code where it
must fire («not allowed»), stay silent («allowed») and not apply
(«outside scope» — a file the rule doesn't cover). The linter goes
through an adapter: `bunLinter()` runs `bun lint` with the project's
`bunfig.toml`, and an example is checked the same way `lint` would check a
file at that path.

```ts
import { describe, it } from "bun:test";
import { bunLinter, examples } from "@miroshnik/elves/spec/harness";

describe("the domain doesn't write to the console", () => {
  examples(it, {
    linter: bunLinter(),
    rule: "no-console",
    bad: [{ name: "console.log in the domain", path: "src/domain/invoice.ts", code: "console.log(1);" }],
    good: [{ name: "logger in the domain", path: "src/domain/invoice.ts", code: "log.info(1);" }],
    outside: [{ name: "console.log in a build script", path: "scripts/build.ts", code: "console.log(1);" }],
  });
});
```

Tests — «not allowed: …», «allowed: …», «outside scope: …»; for «not allowed», `count` is how
many times the rule must fire (by default — at least once). Another rule firing
counts neither for nor against; an example that doesn't parse, or a config
`bun lint` rejects, is a failed test; no «not allowed» — a failed test
«rule … has a «not allowed» example». The core doesn't depend on the linter:
`Linter` is an interface with one method, `lint`.

**A rule lives in its standard's folder.** A fragment is the topic's
`eslint.ts` or a section's `<section>.eslint.ts` — each standard of a topic
keeps its own — next to the test: an object or an array in ESLint's flat config
form, with `files`, `ignores`, `rules` and `settings`, paths from the project
root:

```ts
export default { files: ["src/domain/**"], rules: { "no-console": "error" } };
```

`bun lint` takes the rules from `[lint]` of `bunfig.toml`, on top of its own
default ones. The section is assembled from the fragments — after every change
of a fragment, the result into the commit:

```bash
bun --no-env-file node_modules/.bin/elves spec-lint --write
```

It writes an override per fragment object between two marker comments, and into
`[lint]` — the plugin `@miroshnik/elves/spec/lint-plugin` (the `restrict` rules
below) and `reportUnusedDisableDirectives = "error"`; the rest of the file
stays. A test in the project's standards holds the section to the fragments —
«the [lint] section of bunfig.toml is assembled from the standards' fragments»:

```ts
import { it } from "bun:test";
import { lintRules } from "@miroshnik/elves/spec/harness";

lintRules(it);
```

It is red, too, when an `eslint.config.*`, `.eslintrc*` or `.oxlintrc.json` lies
next to `bunfig.toml`: Bun then applies that config without its default rules.
A rule for all files goes to `[lint.rules]` by hand, an ESLint plugin from npm —
to `plugins`.

Moving from `eslint.config.*`:

1. `bun lint --doctor` names the rules Bun runs itself; the project's base rules
   go to `[lint.rules]`, the plugins still needed — to `plugins` of `[lint]`.
2. In the fragments, `restrict` is imported from
   `@miroshnik/elves/spec/lint-config`; `plugins` and `languageOptions` leave
   them; `boundariesConfig(model)` takes neither a plugin nor `settings`.
3. `eslint.config.*` is deleted, `spec-lint --write` run, `lintRules` added.
4. In the tests, the adapter is `bunLinter()`, without `ready()`; the boundaries
   rule is `import/no-restricted-paths` — in `eslint-disable` comments too.
5. The `lint` script is `bun lint`; `eslint` and the plugins Bun has built in
   leave `devDependencies`.

Overrides don't merge rule options: two fragments with the same core rule
(`no-restricted-syntax`, `no-restricted-imports`) on the same files — the last
one wins, and the first one's restrictions silently disappear. A standard's
restriction is `restrict`: its own rule `spec/<id>` in the shared `spec`
plugin, so the restrictions of different standards on the same files all apply:

```ts
import { restrict } from "@miroshnik/elves/spec/lint-config";
export default restrict({ id: "no-alert", selectors: ["CallExpression[callee.name='alert']"], message: "alert — use notifications instead", files: ["src/**"] });
```

A fragment is `eslint.ts`, `eslint.mts`, `eslint.mjs` or `eslint.js`, a section's — the same under its prefix
(`<section>.eslint.mts`); a knip entry for the fragments —
`tests/**/*eslint.{ts,mts}`; `tests/lib` holds helpers, not fragments.

**Exceptions are explicit, have a task, and go away when no longer needed.**

- *Registry + invariant:* an element without its own file — the `exceptions/`
  directory in the decision folder (with its own file — a mark, below), one file
  per exception — `exceptions/importLegacy.json`:
  `{ "item": "importLegacy", "issue": 12, "reason": "…" }` (`rule` is
  optional); in the test, the harness's `const exceptions = exceptionsIn();`
  (the directory of the calling test's folder — from where its file is, not
  from the runner's cwd — or `exceptionsIn("<folder>")`), in `invariant` —
  `exceptions` and `key` (a stable element identifier: a name, a path). A file
  per element rather than an array: debt-paydown subtasks each delete their own
  file in parallel and don't conflict. The file name is the element in Latin
  letters (the check doesn't require it); the same element in two files, a
  non-JSON file or one without `item` is an error with the path. An excepted
  element gets «exception: <key> (#N)» instead of the regular test:
  green while it violates the convention; once it complies — red
  «remove the exception: delete <file>» (a
  ratchet: debt only goes down; the path is from the repository root, even when
  a package's runner runs from the package's directory). An exception without a
  task, without a reason, or for an element outside the registry is red. An
  exception with a `rule` that no invariant in the folder has (a typo, the rule
  was renamed or deleted) is picked up by no invariant — a red test
  «exceptions with a rule belong to the folder's invariant rules» with the file path; the rules of the
  folder's other files (subfolders sharing `exceptions/`) are looked up as a
  string in their code. The form of `rule` isn't checked: the file name is
  normalized. One directory per decision folder: `exceptions/` in a subfolder or
  a non-`.json` file in the directory — a red test
  «exceptions are <element>.json files in the decision folder's exceptions/» with the paths
  (an exception from a subfolder isn't read).
- *Mark on the element* — outside scope and an exception for an element with its
  own file (a route, a script, a migration): in `invariant` — `fileOf: (item) =>
  path from the root` (the project root — the directory with `tests/`, without
  a correction for the runner's cwd; a path with no file — red
  «element files from fileOf exist»), the record is a comment in that file, like
  `eslint-disable` for lint:

  ```ts
  // spec-outside(audit): login — there is no user yet, nothing for the audit to record
  // spec-exception(audit) #12: legacy data import — audit in #12
  ```

  The element is deleted — the mark goes too; two PRs don't edit a shared file.
  A record in `outside` or `exceptions/` outlived the element: one PR deleted a
  route, another added it as outside scope — after both merges `main` is red
  (measurement #211, three of five breakages). `audit` is a topic or its section:
  the topic folder's name takes the file out of all its sections, a section's
  name (`<topic>/audit.test.ts`) — out of that section's invariants only; a
  name no topic or section of `tests/` has — red «a mark names a topic or its
  section» with the mark's location. A file may be an element of registries in
  different folders, and the mark names its own; `audit/cancel` is the
  invariant with that `rule`, without it — all of them. A mark starts the comment text
  (`//`, `/*`, a block's `*`, `#`, `--`, `<!--`): in JS/TS — only in comments,
  not in strings; the format in the middle of prose isn't a mark (`marksIn`).
  JSON has no comments — there the mark is the value of the top-level key `"//"`
  (a `package.json` convention), a string or a list of strings:
  `"//": "spec-outside(modules): shared ESLint config — a development
  tool"`; another key or a nested `"//"` isn't a mark, JSONC
  (`tsconfig.json`) takes a regular comment. The tests are the same:
  «outside scope: <key>» with the reason on the page, «exception: <key> (#N)» with
  the ratchet «remove the mark in <file>:<line>»; without a task or a reason — red with the mark's location; a
  `rule` that no folder invariant has — red
  «marks with a rule belong to the folder's invariant rules». `fileOf` returns `null` — the element has no
  file of its own (a schema line, a router entry): `outside` and `exceptions/`.
  A mark in a file of two elements — red «a mark belongs in one element's file» (to
  which one is unknown); a mark plus a
  record in `outside` or `exceptions/` for the same element — red
  «one record per element». Existing registries aren't
  converted all at once — only new ones and the one you are editing.
- *Lint rule:* an exception is a disable in the code, right where the violation
  is: `// eslint-disable-next-line no-console -- #12 reason`.
  `reportUnusedDisableDirectives = "error"` in `[lint]` (`spec-lint --write`) —
  a disable that no longer silences anything is a `lint` error. The format is checked by the project's
  standard:

  ```ts
  import { it } from "bun:test";
  import { lintExceptions } from "@miroshnik/elves/spec/harness";

  lintExceptions(it, { root: process.cwd(), dirs: ["src"] });
  ```

  One test per file with disables («exceptions in <file>: <rules> (#N)» —
  the disables' tasks are in the name, the spec shows
  them): each disable names its rule and has `-- #N reason`; a blanket
  `eslint-disable` without rules is forbidden — it silences both the rules and
  the check inside the linter, so the format is checked by a test, not by a
  lint rule. The file tests are the list of exceptions in the spec.

**Architecture model — `architecture.ts`.** One per project,
`tests/architecture/model.ts`: modules (path, purpose), which modules and
external packages each one depends on.

```ts
import type { Model } from "@miroshnik/elves/spec/architecture";

export default {
  name: "Invoices", // the system
  roots: ["src"],
  aliases: { "@/": "src/" }, // an import by alias is local, not a package; in a monorepo — a list of paths
  modules: {
    domain: { path: "src/domain", purpose: "invoice rules, no I/O" },
    infra: { path: "src/infra", purpose: "database and services", dependsOn: ["domain"], packages: ["pg"] },
  },
} satisfies Model;
```

- *Module boundaries* — `tests/architecture/boundaries/eslint.ts`:
  `export default boundariesConfig(model)` (TypeScript aliases — by `paths` of
  the tsconfig; `{ ignores }` — files the boundaries don't bind). Importing a
  module not in `dependsOn` is an error of Bun's built-in
  `import/no-restricted-paths` in `lint`; in
  `boundaries.test.ts` — `examples` for that rule.
- *Model against code* — `architecture(it, { root, model })` in
  `tests/architecture/modules/modules.test.ts`:
  «directory <dir> is in module <module>» for every
  code directory (outside modules — red; module paths nest — `src` and
  `src/lib`: a directory belongs to the module with the longest path, in the lint
  rules too), «<module> imports <package>» (a
  package not allowed for the module — red),
  «<module> uses allowed package <package>» (not imported — red: the model
  diverged from the code). In a monorepo —
  «workspace package <path> is in the code roots» for every package from `workspaces` (`package.json`) that has
  code: `roots` are written by hand, and a new
  package outside them would escape the check entirely (a root inside a package
  — `apps/web/src` — covers the package). An alias specific to each app is a
  list of paths: `"@/": ["apps/web/src/", "apps/admin/src/"]`; the prefix
  decides whether an import is local. Exceptions from `exceptions/` go to the
  registry that has their element (a host — to the hosts registry, not the
  directories one); `rule` is the registry name when the element is in several.
  Intentionally outside the model — development tools (the shared ESLint config
  and tsconfig, a local HTTPS bridge, test helpers, the scripts directory) —
  `outside: [{ item, reason }]`, routed the same way: it's a decision, not debt,
  and an exception with a task would outlive the task's closing. On the page —
  «outside scope: <element>» with the reason; the element is gone — red
  «remove from scope». A workspace package is an element with its own file: the
  mark `"//": "spec-outside(<decision>): reason"` in its `package.json`
  (`<decision>` is the test's folder: `modules` for
  `tests/architecture/modules/`). Imports are parsed statically: relative ones,
  aliases, Node built-in modules and `import type` aren't packages. Packages are
  checked by parsing: `import/no-restricted-paths` is about the project's files.
- *Documentation* — from the same model: `spec-doc` writes `architecture.md`
  with a module table (purpose, directory, API, dependencies, packages) and the
  architecture rules: there is no handwritten page to fall behind.

**Entry points — `journal` and `spec-claims`.** Every entry point (a route, a
page, a job, a command) is called by at least one capability test — by the call
log, not by coverage (coverage says "it executed", not "it was called by
claimed behavior").

- *Log:* the test build wraps the router or the handlers —
  `journal("POST /invoices")` from `harness.ts`. The test file is determined from
  the stack (including the `at async <path>` frame after `await`); where there is
  no test on the stack (e2e: the request arrives at the server) — explicitly:
  `journal(id, { test: test.info().file })` in Playwright. Records go to
  `.spec-journal/<process>.jsonl` (`SPEC_JOURNAL` sets another directory; it's
  in `.gitignore`).
- *A call counts if the test made it:* the test is on the call's stack or is
  passed along the causal chain (an e2e fixture that sends the request; a
  request header — the NestJS recipe below). The test running *now* in a
  wrapper is no substitute for the stack: it also gets credited with calls
  from a timer, a background job, cron or a queue that fired during the test —
  the entry point comes out "called" without claimed behavior.
- *A directory per runner, reset at the start of a run:* logs pile up from run
  to run, and a deleted test keeps "calling" the entry point. A runner writes to
  its own directory and wipes it before the tests — the harness's
  `resetJournal()` (bun test — in `preload`, Playwright — in `globalSetup`): it
  wipes the `*.jsonl` files of the `SPEC_JOURNAL` directory and leaves
  subdirectories — other runners' logs — alone; `spec-claims` reads the
  directory with its subdirectories. It wipes once per run: under `bun test
  --parallel` a preload runs before every file in every worker, and only the
  first call of the run wipes — the rest find its mark `.run-<id>`.

  ```toml
  # bunfig.toml
  [test]
  preload = ["./tests/setup/journal.ts"]
  ```

  ```ts
  // tests/setup/journal.ts — before the tests
  import { resetJournal } from "@miroshnik/elves/spec/harness";
  process.env.SPEC_JOURNAL ??= ".spec-journal/unit";
  resetJournal(); // once per run, under --parallel too

  // playwright.config.ts — before the workers: they inherit the environment
  process.env.SPEC_JOURNAL ??= ".spec-journal/e2e";
  export default defineConfig({ globalSetup: "./tests/setup/journal-e2e.ts" }); // its default export calls resetJournal()
  ```
- *Log in Next.js:* the entry points are `page.tsx` exports, `route.ts` methods
  and the exports of `"use server"` modules.
  - bun test — a Bun plugin (`Bun.plugin` with `onLoad`) in `preload` wraps
    them with a `journal` call (a page — by file path, a route — `<method>
    <path>`, an action — `<file>#<export>`).
  - e2e — a Playwright fixture records the browser's requests: navigating to a
    page and an RSC request (`RSC: 1`) — a page, a prefetch
    (`Next-Router-Prefetch`) — not, `/api/…` — a route by method, a POST with the
    `Next-Action` header — an action via
    `.next/server/server-reference-manifest.json` (`filename` +
    `exportedName`); e2e tests import `test` only from this fixture — a
    `no-restricted-imports` rule on `@playwright/test`, otherwise the call won't
    get into the log.
- *Log in NestJS:* the entry points are methods with Nest metadata: controller
  handlers (`@Get()`…), GraphQL resolvers (`@Query()`, `@Mutation()`),
  `@nestjs/schedule` jobs (`@Cron()`, `@Interval()`).
  - The wrapper is on the method itself, not an interceptor: tests call a
    resolver both directly and over HTTP, and an interceptor sees only the
    latter. The test setup (`preload` in `bunfig.toml`, before the modules are
    imported) replaces `Reflect.decorate`: after the decorators, a method with
    entry-point metadata is replaced with a wrapper that calls `journal`.
    `Reflect.decorate` is called by an SWC or tsc build and by Bun (`bun test`,
    `bun run`; no plugin, `emitDecoratorMetadata` included) with
    `experimentalDecorators` in the tsconfig of its cwd: a tsconfig only next to
    the file isn't read, and the decorator compiles as a standard one, without
    `Reflect.decorate` (measured on Bun 1.4.5); esbuild doesn't call it.

    ```ts
    const decorate = Reflect.decorate.bind(Reflect) as (...a: unknown[]) => PropertyDescriptor | undefined;
    (Reflect as any).decorate = (decorators: unknown, target: any, key?: string | symbol, desc?: PropertyDescriptor) => {
      const result = decorate(decorators, target, key, desc);
      const original = result?.value;
      if (key === undefined || typeof original !== "function" || !entryId(target.constructor, key, original)) return result;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        // id at call time: the controller path is class metadata, and the class decorator runs after the methods'
        journal(entryId(target.constructor, key, original)!, { test: requestTest.getStore() }); // no request — the stack
        return original.apply(this, args);
      };
      // Nest metadata lives on the method function: without copying it the route and the resolver are lost
      for (const k of Reflect.getOwnMetadataKeys(original)) Reflect.defineMetadata(k, Reflect.getOwnMetadata(k, original), wrapped);
      return { ...result, value: wrapped };
    };
    ```

  - `entryId(class, method, function)` — an id from the metadata: the HTTP path
    and method (`PATH_METADATA`, `METHOD_METADATA` from
    `@nestjs/common/constants`), the resolver's type and name
    (`@nestjs/graphql`), the job name (`@nestjs/schedule`); not an entry point —
    `null`.
  - Over HTTP there is no test on the stack: the request helper in the tests sets
    a header with the harness's `testFileIn(new Error().stack ?? "",
    process.cwd())` (the helper is called from the test — the test is on its
    stack), and the test app's middleware puts it into `AsyncLocalStorage`
    (`requestTest`) for the duration of the request. A timer and cron that a
    request didn't start get no context and, without a test on the stack, don't
    count.
  - The registry uses the same metadata through the same `entryId`, otherwise the
    format diverges: the test build, after importing the app module, walks
    the wrapped methods and writes JSON, which `spec-claims --entries` reads —
    Node without a build won't load Nest decorators.
- *Log of an SPA with a client-side router* (TanStack Router, React Router on
  Vite): the server doesn't see link navigation — the entry point is the
  router's route in the page, not a request.
  - An e2e fixture listens to the router in the page and records the route
    template (`/invoices/$id`), not the URL (`/invoices/42`): the registry comes
    from the route tree, with the same id.
  - TanStack Router: the router is `self.__TSR_ROUTER__` (it appears after the
    app loads — the init script waits for it), subscribe with
    `router.subscribe("onResolved", …)` and `"onRendered"` (the first navigation
    may finish before subscribing), the id is the `routeId` of the last of
    `router.state.matches`. React Router: the test build puts the
    `createBrowserRouter` router on `window`, subscribe with
    `router.subscribe(state => …)`, the template is the paths of
    `state.matches` joined in order.
  - Bind to the context, not the page: `context.exposeBinding` (a call from the
    page → `journal(id, { test: testInfo.file })`) and `context.addInitScript` —
    otherwise a popup and a new tab (`target="_blank"`, `window.open`) go
    unlogged.
- *The reconciliation report for `spec-doc`:* reconciliation isn't always run
  locally — with no report file (`.spec-claims.xml`), `spec-doc` warns and
  builds the spec without it; in CI (`CI` is set) a missing report is exit code
  2: the run's tests would silently drop out.
- *Registry:* entry points from the code — a JSON array or a project module
  (`export default async () => [...]`: routes from the router files, jobs from a
  registry). A handwritten list won't do: a new entry point would slip through.
- *Reconciliation — after all tests and shards have run* (shard logs go into one
  directory as artifacts):

  ```bash
  bun --no-env-file node_modules/.bin/elves spec-claims --entries tests/standards/entry-points/entries.ts [--exceptions tests/standards/entry-points/exceptions]
  ```

  Tests «<entry> is called by a capability test»
  — a call from `tests/capabilities/` (one from a standard or a helper doesn't
  count); «registry «entry points» is not empty»;
  «entry-point ids do not repeat in the registry» (a repeat would hide an
  uncovered entry point behind a covered one); «ids from the log are in the
  registry» (otherwise the log's id format diverged from the registry, the
  registry is incomplete, or the log is left over from a previous run);
  «exception: <entry> (#N)» — green while there is no test, once there is one —
  «remove the exception». `--exceptions` is a directory, one
  file per exception (no directory — no exceptions; a file instead of a
  directory — exit code 2 with a migration hint). Exit code 1 on unclaimed
  entry points. The report is `.spec-claims.xml` (JUnit) in the standard's
  folder `tests/standards/entry-points` (`--standard`): pass it to `spec-doc`
  together with the runners' reports — the reconciliation gets into the spec
  with the standard's `entry-points.md` description. A section of a topic — the
  registry `tests/standards/<topic>/<section>.entries.ts`: the report goes to
  `<topic>/<section>.test.ts` by that path (explicit `--standard`, `--section`
  win), the description — `<section>.md`.

- *Before the push — the entry points the branch adds:* `elves precommit` runs
  the project's `spec:claims` with `--since <merge-base>` after green affected
  tests: an entry point that isn't in the merge-base's registry and that no
  capability test calls is a ❌ with its name. The calls — this run's, the
  branch's earlier green runs' and the local `.spec-journal` (an e2e spec run
  by hand), so the setup takes `SPEC_JOURNAL` from the environment (`??=`, as
  above). No registry at the merge-base to compare with — an ○ line; the
  whole registry is CI's.

**Scenarios — `sequence` and `trace`.** How the parts of the system interact in
a scenario is a sequence diagram from a capability test's trace, not a drawing.

- *Trace:* the test build wraps the model's boundaries — the entry point (next to
  `journal`), an external system's adapter, a storage client, a call to another
  container — and calls `trace(from, to, message)` with the names of model
  elements. Outside a scenario and inside a participant (`from === to`) the call
  isn't recorded: rearranging things inside a module doesn't change the
  diagram.
- *Scenario:* `sequence(it, "the order gets paid", async () => { … }, { id:
  "payment", order: ["app → db: reserve", "app → stripe: charge"], model })`
  — a test whose trace goes into the run metadata (`.spec-meta`). `order` — when
  the order is itself a decision: the steps must come in this sequence (anything
  in between), otherwise the test is red; `model` — participants only from the
  model. Without `order` the diagram is documentation. A file's scenarios run
  one at a time (`test.concurrent` would mix the traces).
- *Diagram:* `spec-doc` draws a `sequenceDiagram` under the scenario's test; the
  marker `<!-- spec: sequence-payment -->` in `<folder>.md` puts it into the
  story (then it isn't under the test); a marker without a scenario among the
  folder's tests — `--strict` exit code 1.

**Code without a consumer — `deadCode` (knip).** A file, export or dependency
that no entry point reaches is dead code: knip finds it by the import graph
(knip's entry points come from its config in the project).

```ts
import { describe, it } from "bun:test";
import { deadCode, exceptionsIn } from "@miroshnik/elves/spec/harness";

const exceptions = exceptionsIn(); // the folder's exceptions/<finding>.json: { "item": "export:src/math.ts#factorial", … }
describe("no code without a consumer", () => deadCode(it, { root: process.cwd(), exceptions }));
// code that only tests reach: knip --production, tests tagged " (production)"
describe("product code is needed by the product", () => deadCode(it, { root: process.cwd(), exceptions, production: true }));
// knip arguments: deadCode(it, { root, args: ["--tsConfig", "tsconfig.test.json"] }) — tests outside the main tsconfig
```

Tests by kind — «no files without a consumer», «no exports without a consumer»,
«no types without a consumer», «no dependencies without an import»,
«no imports of unlisted packages», «no unresolved imports» and the knip 6 kinds —
«no enum members without a consumer»,
«no namespace members without a consumer», «no duplicate exports»,
«no calls to unlisted binaries» (`jq` isn't one: the package's command in
scripts and CI steps calls it, a utility of the machine and the GitHub runner),
«no unused catalog entries»,
«no references to missing catalog entries» — failing with the
list of findings. «all knip findings are of known kinds» fails on a kind the harness doesn't know (new in knip, `cycles`
with `--cycles`): a finding doesn't disappear silently.

**Finding key** — `<kind>:<file>#<name>`, the file comes from knip's report:
`export:src/math.ts#factorial`, `enumMember:src/color.ts#Color.Blue`; for a
dependency and a binary from scripts — the workspace's `package.json`
(`dependency:packages/a/package.json#lodash`), for an unlisted package — the
file with the import (`unlisted:packages/a/src/x.ts#zod`), for a catalog — its
file and the catalog name (`catalog:package.json#default.vue`,
`catalogReference:packages/a/package.json#react18.react`); for a file —
`file:src/legacy.ts`. An exception in one workspace doesn't hide the same
package in another. An exception is a key with a task: green while knip finds
it; once it stops — «remove the exception»; an old key without a file
(`dependency:lodash`) — a failed test listing the keys to replace.

**Configuration hints** — the test «no knip configuration hints»: a redundant `ignore*`, an `entry` or `project` with no
matches, a redundant workspace — as a string `<workspace>#<type>:<what>`
(`packages/a#ignoreDependencies:lodash`, `.#entry-empty:src/main.ts`), an
exception is `hint:<string>`. knip doesn't put them into the JSON report — the
skill's reporter `knip-hints.cjs` prints them as the second line of output;
`hints: false` — no check.

**Running knip** — when the tests are registered, not in the first test: on a
monorepo knip takes longer than a test timeout (5 s in bun test). Without
`report`, the project's
`node_modules/.bin/knip --reporter json --reporter <skill>/knip-hints.cjs` is
run (plus `args`); `report` is ready output of the same command (`knip --reporter
json --reporter node_modules/@miroshnik/elves/skills/spec/scripts/knip-hints.cjs > .knip.json`);
without the hints line — a failed test with that command. A project's code that
needs the reporter's path takes it from the reporter itself, not as a string into
`node_modules`: `import knipHints from "@miroshnik/elves/spec/knip-hints"` —
`knipHints.file`, under Bun and Node. An exit code other
than 0/1 or output that isn't JSON — all the kind tests fail with the reason: a
knip crash isn't "no dead code".

**Several runs** in a folder (production mode, workspaces via `args`) — each has
a `rule` (with `production: true` — `production`): the ` (<rule>)` tag in the
test names. An exception with a `rule` belongs only to its own run; without
`rule` it silences the finding in all runs, and the ratchet belongs to the run
without `rule`: in production knip doesn't look at devDependencies and tests,
and "remove it" there would be false. A `rule` that no run has — a failed
reconciliation test, as with `invariant`.

**Environment variables — `envVars`.** A variable the code reads
(`process.env.X`, `import.meta.env.X`, `?.X`, `["X"]`, `?.["X"]`,
destructuring — `const { X, Y = "d", Z: z } = process.env` and from
`import.meta.env`, reading through an alias — `(env: Env = process.env) =>
env.X`, `const e = process.env; e["X"]`, the result of Vite's `loadEnv` —
`const env = loadEnv(mode, root); env.VITE_X`) is declared in the environment
schema; a declared one is read. Comments aren't read. `declared` comes from the
project's schema (zod schema keys, t3-env) or `.env.example` —
`dotenvNames(text)`: `X=`, `export X=` and a commented-out `# X=` — an optional
variable with a default in the code; prose in a comment isn't a declaration:

```ts
envVars(it, { root: process.cwd(), dirs: ["src"], declared: Object.keys(envSchema.shape) });
envVars(it, { root: process.cwd(), dirs: ["src", "vite.config.ts"], declared: dotenvNames(readFileSync(".env.example", "utf8")) });
```

`dirs` — code directories and individual files (a config at the package root);
`codeFiles` and `sources` take them the same way.

Custom ways of reading — `readers`: a regexp (the name is the `name` group or
the first one, no `g` flag needed) or a function `(code, file) => names` over
the code without comments. A config accessor (NestJS `ConfigService`:
`config.get('X')`, `getOrThrow<string>('X')` on an object under any name) is the
ready-made `configGet`; it isn't built in — `.get('X')` also exists on a Map and
a cache:

```ts
envVars(it, { root: process.cwd(), declared, readers: [configGet, /\bsecret\(\s*"(?<name>[A-Z_]+)"/] });
```

**Monorepo — `apps` instead of `declared`.** A workspace package reads the
environment of the app whose build it ends up in: its reads belong to every app
that has it in `dependencies`, transitively (`devDependencies` don't get into
the build). Packages — `workspaces` of the root `package.json` (`!` —
exclude), matched by `Bun.Glob` as in `bun install`: `{a,b}`, `[ab]`, `{1..3}`,
`*(a)` and `!(a)` are patterns, not literal names; `dirs` — from each package's directory,
an app has its own `dirs`. An element is `<app>/<VAR>`: tests
«api/DATABASE_URL is declared», exception keys and `outside` are
the same:

```ts
envVars(it, {
  root: process.cwd(),
  dirs: ["src", "vite.config.ts"],
  readers: [configGet],
  apps: {
    api: { dir: "apps/api", declared: dotenvNames(readFileSync("apps/api/.env.example", "utf8")) },
    web: { dir: "apps/web", declared: Object.keys(webEnv.shape) },
  },
});
```

Tests «<VAR> is declared» and «<VAR> is read in the code»; service ones (`NODE_ENV`, `CI`, `PORT`… — `ENV_SERVICE`) are outside
the check. A project with its own registries on `invariant` takes the same
parts: `envNamesInCode(codeOnly(text, file), { file, readers })`, `codeFiles`,
`ENV_SERVICE`. Intentionally outside the check — `outside: [{ item, reason }]`:
the test «outside scope: <VAR>» with the reason on the page; the variable is in
neither the code nor the schema — «remove from scope»; `ignore` (without a
reason) — a failed test «move it to outside». An exception
and outside scope belong to the check whose registry has the variable: read
without being declared — to «is declared», declared without being read — to
«is read».

**Example code and exception reasons — in the spec.** While registering the
tests, the harness writes run metadata — `.spec-meta/<process>.jsonl`
(`SPEC_META` sets another directory): for an `examples` example — the path and
the code, for an exception (`invariant`, `deadCode`, `lintExceptions`) — the
task and the reason. `spec-doc` takes them from `.spec-meta` at the root (or
`--meta`) and shows them under the test's line: the convention is visible as
code, the debt as tasks. CI collects the shards' metadata into one directory,
like the entry-point log (`ci.md`).

**External systems — `externals` in the model.** The model names every
external system and its adapter module:

```ts
externals: {
  payments: { purpose: "card payments", adapter: "stripe", hosts: ["api.stripe.com"], packages: ["stripe"], env: ["STRIPE_KEY"] },
  telegram: { purpose: "messenger", adapter: ["bot", "notify"], hosts: ["api.telegram.org"] },
  cloudflare: { purpose: "CDN in front of the site", adapter: "geo", headers: ["CF-IPCountry"] },
  waf: { purpose: "WAF in front of the site" }, // perimeter: no adapter
},
```

`architecture` then adds: «host <h> is only in adapter <a>» (a URL literal outside the adapter or a host outside the model —
red; not hosts: comments, `xmlns` and W3C namespace URIs, the example domains
`example.com` and `.example`, `.invalid` per RFC 2606, navigation links — the
`href` value of a link and of an object, except `<link href>`: a link is opened
by the visitor's browser, while `location.href =` is navigation by code, a
host), «package <p> of external system <x> is only with adapter <a>» (the model
has no contradictions),
«key <K> of external system <x> is read only by adapter <a>» (reading — as in
`envVars`, custom ways — the same
`readers`: `architecture(it, { root, model, readers: [configGet] })`),
«header <H> … is read only by adapter <a>» (a string with the header name, case-insensitive — integration through perimeter
headers). An IP in a URL literal is a host of an external system too; not
hosts — only loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`) and
`0.0.0.0`. Several adapters — `adapter` as a list: the host, package, key and
header may be in any of them. No adapter — a perimeter (CDN, WAF in front of the
system): no module talks to it, so its host, key or header in the code and its
package in a module are red.

Network in tests — `networkGuard`, in the test setup **before the mocks**:

```ts
const guard = networkGuard(model, globalThis.fetch);
globalThis.fetch = guard;
afterEach(() => guard.check());
```

The guard is the network under the mocks (`spyOn` from `bun:test`, a `mock()`
assigned to `globalThis.fetch`, MSW `server.listen()` are installed on top and
answer first): only what isn't mocked
reaches it. It lets out to the network only loopback and the `allow` hosts
(`networkGuard(model, fetch, { allow: ["db"] })` — a CI service, an integration
test's sandbox); a request to a declared external system fails with the host and
system name — a forgotten mock doesn't go out to the network; to a host outside
the model (and to `.test`, a public IP) — «declare the external system». The code under test may catch the `fetch` exception —
`check()` after the test fails on every rejected request. The browser's CSP
header is `cspConnectSrc(model)`: the project's test compares its `connect-src`
with it, and a new host not in the model won't get into the browser.

**Containers — `containers` in the model.** Deployable units and the links
between them:

```ts
containers: {
  app: { purpose: "web application", modules: ["web", "domain", "repo"], deploy: ["compose:app"], uses: ["db"] },
  mail: { purpose: "sending email", modules: ["mailer"], deploy: ["supabase-function:send-email"] },
  db: { purpose: "database", deploy: ["compose:db"], clients: ["pg"] },
},
```

`architecture` then adds: «module <m> is in container <c>» (in none or in
several — red),
«dependency <a> → <b> is within a container» (the target is in every container
of the source; between containers —
only a `uses` link), «deployable unit <id> is container <c>» (a unit from the
configs without the model and a
model container without a config are red),
«client <pkg> of storage <s> is in container <c>» (without `uses` to the
storage — red).

A monorepo's shared package, bundled into several apps, is a module with
`library: true`: its containers are the containers of the modules that depend on
it (transitively) and those where it's named in `modules`; there's no need to
list it in every container. The test is
«library <m> is in containers <c1, c2>» (in
none — red: no module of the containers depends on it); its dependency is within
each of its containers, its storage client — with a `uses` link from each.

Deployable units (`deployUnits`) — services in `docker-compose.yml` /
`compose.yml`, `supabase/functions/<name>`, crons in `vercel.json`, Terraform
compute resources in `*.tf` — `terraform:<type>.<name>` (`aws_ecs_service`,
`aws_lambda_function`, `aws_apprunner_service`, Cloud Run and Cloud Functions,
`azurerm_container_app`, `kubernetes_deployment`…; hidden directories,
including `.terraform`, aren't read); a resource in a Terraform module counts
once per module, however many instances of the module create it. Other formats
will be added when a project needs them. These checks don't catch production
drift from the configs.

