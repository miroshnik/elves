# Checks — the harness, the architecture model, the log of entry points

How to write a deterministic check in a project's tests:

| What to check                                                                                                  | With what                                                                                   | Where in `tests/`                                                      |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A convention for every item of a registry that comes from the code ("every mutation writes an audit record")   | `invariant`                                                                                 | `standards/<topic>/`                                                   |
| A lint rule: «not allowed», «allowed», «outside scope»                                                         | `examples`, `bunLinter`                                                                     | `standards/<topic>/`, next to the fragment with the rule               |
| The `[lint]` section of `bunfig.toml` matches the fragments of the standards                                   | `elves lint-rules --write`, `lintRules`                                                     | the fragments `eslint.ts` and `<section>.eslint.ts`                    |
| An item with its own file is out of scope or is an exception                                                   | `fileOf` in `invariant` and a mark in the file, `spec-outside(…)` or `spec-exception(…) #N` | the file of the item: a route, a script, a migration, a `package.json` |
| Exceptions with a ratchet                                                                                      | `exceptionsIn()`; in lint a disable with `-- #N reason` and `lintExceptions`                | `exceptions/<item>.json` in the folder of the decision                 |
| Boundaries of modules, their directories and packages                                                          | `boundariesConfig`, `architecture`                                                          | `architecture/model.ts`, `architecture/<topic>/`                       |
| External systems: their hosts, packages, keys and headers are used only in adapters; the network in tests; CSP | `externals` in the model, `architecture`, `networkGuard`, `cspConnectSrc`                   | `architecture/model.ts`, the setup of the tests                        |
| Containers: modules and libraries, links, deploy configs, clients of storages                                  | `containers` in the model, `architecture`, `deployUnits`                                    | `architecture/model.ts`                                                |
| Every workspace package of a monorepo is in the model or out of scope with a reason                            | `architecture` (`outside`), `workspacePackages`                                             | `architecture/model.ts`, a mark in the package's `package.json`        |
| The order of calls in a scenario, a sequence diagram                                                           | `sequence`, `trace` in the wrappers of the boundaries                                       | a capability test                                                      |
| A capability test calls every entry point                                                                      | `journal`, then `test-entry-points` after the run                                           | `standards/entry-points/`                                              |
| No code without a consumer: files, exports, dependencies, the config of knip                                   | `deadCode`                                                                                  | `standards/dead-code/`                                                 |
| Environment variables are declared and read, in a monorepo per app                                             | `envVars`, `dotenvNames`, `configGet`                                                       | `standards/env/`                                                       |

The harness registers ordinary tests and works with any runner: you pass it the
runner's `it` (`it` of bun test, `test` of Playwright). Import it from the
package: `@miroshnik/elves/spec/harness`, for the model
`@miroshnik/elves/spec/architecture`, for a fragment of lint rules
`@miroshnik/elves/spec/lint-config`. It is TypeScript source, so whatever imports it runs under Bun.

The type checker reads that source too and needs two settings:

- `allowImportingTsExtensions` together with `noEmit` in _every_ tsconfig that
  checks a file with the import: the root one, `tsconfig.spec.json`, the config of
  the e2e package. Without it `tsc` gives TS5097, because the harness imports its
  own files with the `.ts` extension. A build config that emits
  (`tsconfig.build.json` for `nest build`) doesn't accept the flag: exclude the
  tests from it, and if it extends the checking config, turn off both settings.
- `esModuleInterop` or `module: nodenext`, if the project uses
  `module: commonjs` under TypeScript 5.x. Without them `import path from "node:path"` is TS1259 in the type check, though the tests run. TypeScript 6 has it always on.

## `invariant` — registry + invariant

It checks a convention of behavior on every element of a registry taken from the
code, not on one example:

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
    violator: {
      name: "mutation without an audit record",
      item: fakeMutationWithoutAudit,
    },
  });
});
```

Besides a test per element it registers two more. One says that the registry
isn't empty: with a typo in a path the check would be green and check nothing.
The other says that the violator fails. Don't put counters into the names: then
`spec-diff` shows only the new elements when the registry grows. The registry is
computed before the tests are registered, an async one with a top-level `await`
in the file.

More options:

- _Several conventions over one registry in a folder:_ give each a `rule`
  ("audit", "cancel"). An exception in the shared `exceptions/` names the same
  `rule`; without it the exception applies to all of them.
- _Out of scope:_ `outside: [{ item, reason }]`, where the item is its `key`. The page shows the reason, which a filter in the test code would hide. An element
  that has a file gets a mark in it, see "Exceptions".
- _Elements that must be there:_ `includes: ["invoice", …]`. The test for an
  empty registry doesn't notice that the query lost half of it.
- _A check of several halves,_ such as client and server: `violator` is a list
  with a violator for each half.
- _A registry of source files:_ `sources(root, ["src"])`. The list of files is
  cheap, the text is read in the check of the element. The violator is
  `source("src/fake.ts", "…text…")`.

## `examples` — examples for a lint rule

The rule is tried on code where it must fire («not allowed»), where it must be
silent («allowed») and on a file that it doesn't cover («outside scope»).
`bunLinter()` runs `bun lint` with the project's `bunfig.toml`, so an example is
checked just as a file at that path would be.

```ts
import { describe, it } from "bun:test";
import { bunLinter, examples } from "@miroshnik/elves/spec/harness";

describe("the domain doesn't write to the console", () => {
  examples(it, {
    linter: bunLinter(),
    rule: "no-console",
    bad: [
      {
        name: "console.log in the domain",
        path: "src/domain/invoice.ts",
        code: "console.log(1);",
      },
    ],
    good: [
      {
        name: "logger in the domain",
        path: "src/domain/invoice.ts",
        code: "log.info(1);",
      },
    ],
    outside: [
      {
        name: "console.log in a build script",
        path: "scripts/build.ts",
        code: "console.log(1);",
      },
    ],
  });
});
```

At least one example of «not allowed» is required. Its `count` says how many
times the rule must fire, by default at least once. Other rules that fire don't
matter. For another linter write an object of the type `Linter`, which has one
method, `lint`.

### A rule lives in the folder of its standard

A fragment is the `eslint.ts` of a topic or the `<section>.eslint.ts` of a
section, next to the test. It is an object or an array in the flat config form of
ESLint with `files`, `ignores`, `rules` and `settings`. The paths start at the
project root:

```ts
export default { files: ["src/domain/**"], rules: { "no-console": "error" } };
```

`bun lint` adds the rules from `[lint]` of `bunfig.toml` to its own defaults.
That section is put together from the fragments. Do it after every change of a
fragment and commit the result:

```bash
bun --no-env-file node_modules/.bin/elves lint-rules --write
```

The command writes an override per object of a fragment between two marker
comments. It also adds the plugin `@miroshnik/elves/spec/lint-plugin`, which has
the `restrict` rules described below, and
`reportUnusedDisableDirectives = "error"`. The rest of the file stays as it is. A
test in the standards of the project checks that the section matches the
fragments:

```ts
import { it } from "bun:test";
import { lintRules } from "@miroshnik/elves/spec/harness";

lintRules(it);
```

It is also red if there is an `eslint.config.*`, `.eslintrc*` or
`.oxlintrc.json` next to `bunfig.toml`, because Bun would then use that config
without its default rules. By hand write only a rule of a standard for all files,
into `[lint.rules]`, and its ESLint plugin from npm, into `plugins`.

A fragment may be `eslint.ts`, `eslint.mts`, `eslint.mjs` or `eslint.js`, that of
a section has its prefix (`<section>.eslint.mts`). The entry for knip is
`tests/**/*eslint.{ts,mts}`. A file in `tests/lib` isn't a fragment.

Overrides don't merge the options of a rule. If two fragments set the same core
rule (`no-restricted-syntax`, `no-restricted-imports`) for the same files, the
last one wins, and the restrictions of the first silently disappear. So write a
restriction with `restrict`. It creates a separate rule `spec/<id>`, and the
restrictions of all standards apply together:

```ts
import { restrict } from "@miroshnik/elves/spec/lint-config";
export default restrict({
  id: "no-alert",
  selectors: ["CallExpression[callee.name='alert']"],
  message: "alert — use notifications instead",
  files: ["src/**"],
});
```

To move from `eslint.config.*`:

1. Leave the base rules of the project behind and move only those with a decision
   in the spec. `bun lint --doctor` lists the rules of Bun.
2. In the fragments import `restrict` from `@miroshnik/elves/spec/lint-config`
   and remove `plugins` and `languageOptions`. `boundariesConfig(model)` needs
   neither a plugin nor `settings`.
3. Delete `eslint.config.*`, run `lint-rules --write` and add the test with
   `lintRules`.
4. In the tests use the adapter `bunLinter()`, without `ready()`. The rule of the
   boundaries is now `import/no-restricted-paths`, in the `eslint-disable`
   comments too.
5. Make the `lint` script `bun lint` and remove `eslint` and the plugins that Bun
   has built in from `devDependencies`.

## Exceptions

An exception has a task and must go away when it is no longer needed. There are three forms.

- _A file in `exceptions/`,_ for an element without a file of its own. The
  directory is in the folder of the topic and has one file per exception, for
  example `exceptions/importLegacy.json` with
  `{ "item": "importLegacy", "issue": 12, "reason": "…" }`; `rule` is optional.
  The file name is free, in Latin letters. In the test write
  `const exceptions = exceptionsIn();`, which reads the folder of the calling
  test, or `exceptionsIn("<folder>")`. Pass `exceptions` to `invariant` together
  with `key`, a stable identifier such as a name or a path. The element is green
  while it violates the convention. When it no longer does, it is red and names
  the file to delete. An exception is also red without a task or a reason, for an
  element that isn't in the registry, with a `rule` that the folder doesn't have,
  in a subfolder's `exceptions/`, or if it isn't `.json`.
- _A mark in the file of the element,_ such as a route, a script or a migration.
  It puts the element out of scope or makes it an exception. Pass
  `fileOf: (item) => path` to `invariant`, with the path from the directory that
  has `tests/`, wherever the runner starts. The mark is a comment in that file:

  ```ts
  // spec-outside(audit): login — there is no user yet, nothing for the audit to record
  // spec-exception(audit) #12: legacy data import — audit in #12
  ```

  It is deleted together with the element, and two PRs never edit a shared file
  for it. `audit` here is a topic or a section. The name of a topic takes the file
  out of all its sections, the name of a section only out of that section, and
  `audit/cancel` means the invariant with that `rule`. A mark must start the text
  of the comment (`//`, `/*`, `*` in a block, `#`, `--`, `<!--`); inside prose or
  a string it isn't a mark. In JSON it is the value of the top-level key `"//"`, a
  string or a list of strings:
  `"//": "spec-outside(modules): shared ESLint config — a development tool"`.
  JSONC (`tsconfig.json`) has ordinary comments. If the element has no file, such
  as a line of a schema or an entry of a router, `fileOf` returns `null`: use
  `outside` and `exceptions/` then. So does a file with two elements. An element
  has only one record. Use marks in new registries and in the one you are editing.

- _A disable of a lint rule_ in the code, right at the violation:
  `// eslint-disable-next-line no-console -- #12 reason`. A disable that silences
  nothing any more is an error in `lint`, thanks to
  `reportUnusedDisableDirectives`. A standard of the project checks the form:

  ```ts
  import { it } from "bun:test";
  import { lintExceptions } from "@miroshnik/elves/spec/harness";

  lintExceptions(it, { root: process.cwd(), dirs: ["src"] });
  ```

  Every disable names its rule and has `-- #N reason`. A blanket `eslint-disable` would silence a lint rule too, so this is a test.

## The architecture model — `architecture.ts`

A project has one model, `tests/architecture/model.ts`. It names the modules with
their path and purpose, and the modules and external packages that each depends
on.

```ts
import type { Model } from "@miroshnik/elves/spec/architecture";

export default {
  name: "Invoices", // the system
  roots: ["src"],
  aliases: { "@/": "src/" }, // an import by alias is local, not a package; in a monorepo — a list of paths
  modules: {
    domain: { path: "src/domain", purpose: "invoice rules, no I/O" },
    infra: {
      path: "src/infra",
      purpose: "database and services",
      dependsOn: ["domain"],
      packages: ["pg"],
    },
  },
} satisfies Model;
```

- _Boundaries of modules:_ `tests/architecture/boundaries/eslint.ts` has
  `export default boundariesConfig(model)`. It takes TypeScript aliases from the
  `paths` of the tsconfig; `{ ignores }` names files that the boundaries don't
  bind. An import of a module that isn't in `dependsOn` is then an error of
  `import/no-restricted-paths`, a rule built into Bun. Check the rule with
  `examples` in `boundaries.test.ts`.
- _The model against the code:_ `architecture(it, { root, model })` in
  `tests/architecture/modules/modules.test.ts` checks that every directory with
  code is in a module, that an imported package is allowed for the module and
  that an allowed package is imported. Paths may nest, `src` and `src/lib`: the
  longest one wins, in the lint rules too. Imports are parsed statically.
  Relative ones, aliases, built-in modules of Node and `import type` don't count
  as packages.
- _In a monorepo_ every package of `workspaces` with code must be in `roots`, or
  a root must be inside it (`apps/web/src`). An alias that means different
  things in different apps is a list of paths:
  `"@/": ["apps/web/src/", "apps/admin/src/"]`.
- _Exceptions_ from `exceptions/` go to the registry that has the element. If
  several have it, `rule` is the name of the registry.
- _Outside the model_ on purpose are development tools: a shared ESLint config or
  tsconfig, a local HTTPS bridge, test helpers, the directory of scripts. Write
  them into `outside: [{ item, reason }]`: this is a decision, not a debt with a
  task. A workspace package has a mark in its `package.json`:
  `"//": "spec-outside(<decision>): reason"`, where the decision is the folder of
  the test, `modules` for `tests/architecture/modules/`.
- _The documentation_ comes from the same model: `spec-doc` writes
  `architecture.md`.

## Entry points — `journal` and `test-entry-points`

An entry point is a route, a page, a job or a command. The log of calls shows
whether a capability test calls it.

- _The log._ The test build wraps the router or the handlers and calls
  `journal("POST /invoices")` from the harness. The test file is found on the
  stack, after an `await` too. In e2e the request arrives at the server and there
  is no test on the stack, so pass it: in Playwright
  `journal(id, { test: test.info().file })`. The records go to
  `.test-journal/<process>.jsonl`, or to the directory in `TEST_JOURNAL`.
- _A call counts only if a test made it._ The test is on the stack of the call, or
  its name came along with the request, as a header in the recipe for NestJS
  below. Don't use "the test that is running now" instead: it would also get the
  calls of a timer, a background job, cron or a queue that fired meanwhile, and
  the entry point would look claimed.
- _Every runner has its own directory and clears it at the start of a run._
  Otherwise a deleted test keeps "calling" its entry point.
  `resetJournal()` of the harness does this, for bun test in `preload`, for
  Playwright in `globalSetup`. It deletes the `*.jsonl` files of the directory in
  `TEST_JOURNAL` and leaves the subdirectories, which are logs of other runners.
  Under `bun test --parallel` a preload runs before every file in every worker,
  but only the first call of the run clears: it leaves a mark `.run-<id>`.

  ```toml
  # bunfig.toml
  [test]
  preload = ["./tests/setup/journal.ts"]
  ```

  ```ts
  // tests/setup/journal.ts — before the tests
  import { resetJournal } from "@miroshnik/elves/spec/harness";
  process.env.TEST_JOURNAL ??= ".test-journal/unit";
  resetJournal(); // once per run, under --parallel too

  // playwright.config.ts — before the workers: they inherit the environment
  process.env.TEST_JOURNAL ??= ".test-journal/e2e";
  export default defineConfig({ globalSetup: "./tests/setup/journal-e2e.ts" }); // its default export calls resetJournal()
  ```

- _The registry_ is the entry points taken from the code: a JSON array or a module
  of the project (`export default async () => [...]`) that reads the routes from
  the router files and the jobs from their registry. A list written by hand would
  miss a new entry point.
- _The comparison_ runs after all tests and shards; in CI the logs of the shards
  are put into one directory as artifacts:

  ```bash
  bun --no-env-file node_modules/.bin/elves test-entry-points --entries tests/standards/entry-points/entries.ts [--exceptions tests/standards/entry-points/exceptions]
  ```

  A call from a standard or a helper doesn't count. An id that is twice in the
  registry is red, because it would hide an entry point that isn't covered. An id
  that is in the log and not in the registry is red too: the formats are
  different, the registry is incomplete or the log is from an earlier run.
  `--exceptions` is a directory with one file per exception. Pass the report
  `.test-entry-points.xml` to `spec-doc` with the reports of the runners. It
  belongs to the folder `tests/standards/entry-points`, where `entry-points.md`
  is; if it is a section of a topic, keep the registry in
  `tests/standards/<topic>/<section>.entries.ts`.

- _Before a push_ `elves precommit` runs the project's `test:entry-points` for the
  entry points that the branch adds, with its own directory of the log. That is
  why the setup above takes `TEST_JOURNAL` from the environment with `??=`. An e2e
  spec that you ran by hand counts through the local `.test-journal`.

### The log in NestJS

The entry points are methods with metadata of Nest: handlers of controllers
(`@Get()`…), resolvers of GraphQL (`@Query()`, `@Mutation()`), jobs of
`@nestjs/schedule` (`@Cron()`, `@Interval()`).

- Wrap the method itself, not an interceptor: tests call a resolver directly as
  well as over HTTP, and an interceptor sees only HTTP. The setup of the tests
  (`preload` in `bunfig.toml`, before the modules are imported) replaces
  `Reflect.decorate`. After the decorators have run, a method with such metadata
  is replaced with a wrapper that calls `journal`. SWC, tsc and Bun call
  `Reflect.decorate`, esbuild doesn't. Bun does it only with
  `experimentalDecorators` in the tsconfig of its cwd. It doesn't read a tsconfig
  that is only next to the file, and compiles a standard decorator then (measured
  on Bun 1.4.5).

  ```ts
  const decorate = Reflect.decorate.bind(Reflect) as (
    ...a: unknown[]
  ) => PropertyDescriptor | undefined;
  (Reflect as any).decorate = (
    decorators: unknown,
    target: any,
    key?: string | symbol,
    desc?: PropertyDescriptor,
  ) => {
    const result = decorate(decorators, target, key, desc);
    const original = result?.value;
    if (
      key === undefined ||
      typeof original !== "function" ||
      !entryId(target.constructor, key, original)
    )
      return result;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      // id at call time: the controller path is class metadata, and the class decorator runs after the methods'
      journal(entryId(target.constructor, key, original)!, {
        test: requestTest.getStore(),
      }); // no request — the stack
      return original.apply(this, args);
    };
    // Nest metadata lives on the method function: without copying it the route and the resolver are lost
    for (const k of Reflect.getOwnMetadataKeys(original))
      Reflect.defineMetadata(k, Reflect.getOwnMetadata(k, original), wrapped);
    return { ...result, value: wrapped };
  };
  ```

- `entryId(class, method, function)` is yours to write. It makes an id from the
  metadata: the path and the method of HTTP (`PATH_METADATA`, `METHOD_METADATA`
  from `@nestjs/common/constants`), the type and the name of the resolver
  (`@nestjs/graphql`), the name of the job (`@nestjs/schedule`). For a method that
  isn't an entry point it returns `null`.
- Over HTTP there is no test on the stack. The request helper of the tests, which
  a test calls, sends a header with
  `testFileIn(new Error().stack ?? "", process.cwd())` from the harness. The
  middleware of the test app keeps it in `AsyncLocalStorage` (`requestTest`)
  during the request. A timer or a cron that no request started has neither, so
  it doesn't count.
- Build the registry with the same `entryId`, or the ids will differ. After the
  import of the app module the test build goes through the wrapped methods and
  writes JSON for `test-entry-points --entries`: the script itself can't load the
  decorators of Nest.

### The log of an SPA with a client-side router

The server doesn't see a navigation by link, so the entry point is the route in the page, not a request.

- A fixture of e2e listens to the router in the page and records the template of
  the route (`/invoices/$id`), not the URL (`/invoices/42`). The registry comes
  from the route tree and has the same ids.
- TanStack Router is `self.__TSR_ROUTER__`. It appears after the app loads, so the
  init script waits for it. Subscribe with `router.subscribe("onResolved", …)` and
  with `"onRendered"`, because the first navigation may end before you subscribe.
  The id is the `routeId` of the last of `router.state.matches`.
- For React Router the test build puts the router of `createBrowserRouter` on
  `window`. Subscribe with `router.subscribe(state => …)`. The template is the
  paths of `state.matches`, joined in order.
- Bind to the context, not to the page: `context.exposeBinding` for the call from
  the page to `journal(id, { test: testInfo.file })`, and
  `context.addInitScript`. Otherwise a popup or a new tab (`target="_blank"`,
  `window.open`) isn't logged.

## Scenarios — `sequence` and `trace`

A sequence diagram is made from the trace of a capability test, not drawn.

- _The trace._ The test build wraps the boundaries of the model: the entry point,
  next to `journal`, the adapter of an external system, the client of a storage, a
  call to another container. The wrappers call `trace(from, to, message)` with the
  names of the model's elements. Nothing is recorded outside a scenario or inside
  one element (`from === to`), so moving code inside a module doesn't change the
  diagram.
- _The scenario_ is a test:
  `sequence(it, "the order gets paid", async () => { … }, { id: "payment", order: ["app → db: reserve", "app → stripe: charge"], model })`.
  Give `order` if the order is itself a decision: the test is red unless these
  steps come in this order, with anything between them. Without `order` the
  diagram is only documentation. With `model` all participants must be from the
  model. The scenarios of a file run one after another, because
  `test.concurrent` would mix their traces.
- _The diagram:_ `spec-doc` draws a `sequenceDiagram` under the test. A marker
  `<!-- spec: sequence-payment -->` in `<topic>.md` puts it into the text there
  instead. A marker without such a scenario in the folder is a finding:
  `--strict` returns 1.

## Code without a consumer — `deadCode`

A file, an export or a dependency that no entry point reaches is dead code. knip
finds it by the graph of imports, starting from the entries in its config.

```ts
import { describe, it } from "bun:test";
import { deadCode, exceptionsIn } from "@miroshnik/elves/spec/harness";

const exceptions = exceptionsIn(); // the folder's exceptions/<finding>.json: { "item": "export:src/math.ts#factorial", … }
describe("no code without a consumer", () =>
  deadCode(it, { root: process.cwd(), exceptions }));
// code that only tests reach: knip --production, tests tagged " (production)"
describe("product code is needed by the product", () =>
  deadCode(it, { root: process.cwd(), exceptions, production: true }));
// knip arguments: deadCode(it, { root, args: ["--tsConfig", "tsconfig.test.json"] }) — tests outside the main tsconfig
```

There is a test per kind of finding with the list of findings. A kind that the
harness doesn't know, because it is new in knip or comes with `--cycles`, is red
too. A utility of the machine in scripts and CI steps, such as `jq`, isn't an
unlisted binary, but a command of a package is.

**The key of a finding** is `<kind>:<file>#<name>`, for a file only
`file:src/legacy.ts`. The file is the one that knip reports:

- for an export or an enum member, its source: `export:src/math.ts#factorial`,
  `enumMember:src/color.ts#Color.Blue`;
- for a dependency or a binary in scripts, the `package.json` of the workspace:
  `dependency:packages/a/package.json#lodash`, so an exception in one workspace
  doesn't hide the same package in another;
- for an unlisted package, the file with the import:
  `unlisted:packages/a/src/x.ts#zod`;
- for a catalog, its file and name: `catalog:package.json#default.vue`,
  `catalogReference:packages/a/package.json#react18.react`.

An exception is a key with a task. It is green while knip finds it and then says
«remove the exception». Old keys without a file (`dependency:lodash`) fail with a
list of the keys to put instead.

**Hints about the configuration** have the test «no knip configuration hints»: an
`ignore*` that isn't needed, an `entry` or a `project` that matches nothing, a
workspace that isn't needed. A hint is `<workspace>#<type>:<what>`
(`packages/a#ignoreDependencies:lodash`, `.#entry-empty:src/main.ts`), its
exception is `hint:<string>`. The JSON report of knip doesn't have them, so
`knip-hints.ts`, a reporter of this skill, prints them as the second line of
output. `hints: false` turns the check off.

**knip runs while the tests are registered,** because on a monorepo it takes
longer than the timeout of a test. By default the harness starts the project's
`node_modules/.bin/knip` under Bun with both reporters and `args`. Or pass the
output of the same command as `report` (`bun --bun knip --reporter json
--reporter node_modules/@miroshnik/elves/skills/spec/scripts/knip-hints.ts >
.knip.json`); without `--bun` knip runs under Node and can't load the reporter.
Code that needs the path of the reporter imports it:
`import knipHints from "@miroshnik/elves/spec/knip-hints"`, then
`knipHints.file`.

**Several runs in a folder,** such as the production mode or workspaces through
`args`, each need a `rule`; with `production: true` it is `production`. An
exception with a `rule` belongs only to that run. Without one it silences the
finding in all runs, and only the run without a `rule` says when to remove it: in
production knip doesn't look at devDependencies and tests and would say so
falsely.

## Environment variables — `envVars`

A variable that the code reads must be declared in the schema of the environment,
and a declared one must be read. `envVars` sees these ways to read, not in
comments:

- `process.env.X` and `import.meta.env.X`, also as `?.X`, `["X"]` and `?.["X"]`;
- destructuring: `const { X, Y = "d", Z: z } = process.env`;
- an alias: `(env: Env = process.env) => env.X`, `const e = process.env; e["X"]`;
- `loadEnv` of Vite: `const env = loadEnv(mode, root); env.VITE_X`.

`declared` is the keys of the schema (zod, t3-env) or `dotenvNames(text)` of
`.env.example`. There `X=`, `export X=` and a commented-out `# X=` are
declarations, the last one of an optional variable with a default in the code;
prose in a comment isn't.

```ts
envVars(it, {
  root: process.cwd(),
  dirs: ["src"],
  declared: Object.keys(envSchema.shape),
});
envVars(it, {
  root: process.cwd(),
  dirs: ["src", "vite.config.ts"],
  declared: dotenvNames(readFileSync(".env.example", "utf8")),
});
```

`dirs` are directories with code and single files, such as a config at the root of
a package; `codeFiles` and `sources` take the same. `node_modules`, `dist`,
`build`, `coverage` and `.next` inside them are skipped, as in the architecture
model.

`readers` adds the ways of your project: a regexp, where the name is the group
`name` or the first group, or a function `(code, file) => names` over the code
without comments. `configGet` is a ready one for a config accessor such as
`ConfigService` of NestJS (`config.get('X')`, `getOrThrow<string>('X')` on an
object with any name). You add it yourself, because a Map and a cache also have
`.get('X')`:

```ts
envVars(it, {
  root: process.cwd(),
  declared,
  readers: [configGet, /\bsecret\(\s*"(?<name>[A-Z_]+)"/],
});
```

**In a monorepo pass `apps` instead of `declared`.** A workspace package reads the
environment of the app that it is built into, so its variables belong to every app
that has it in `dependencies`, directly or through other packages;
`devDependencies` don't get into a build. The packages come from `workspaces` of
the root `package.json`, matched by `Bun.Glob` as in `bun install`: `!` excludes,
and `{a,b}`, `[ab]`, `{1..3}`, `*(a)`, `!(a)` are patterns. `dirs` are counted
from the directory of each package, and an app may have its own. An element is
`<app>/<VAR>` in the name of the test («api/DATABASE_URL is declared»), in
exceptions and in `outside`:

```ts
envVars(it, {
  root: process.cwd(),
  dirs: ["src", "vite.config.ts"],
  readers: [configGet],
  apps: {
    api: {
      dir: "apps/api",
      declared: dotenvNames(readFileSync("apps/api/.env.example", "utf8")),
    },
    web: { dir: "apps/web", declared: Object.keys(webEnv.shape) },
  },
});
```

Service variables (`NODE_ENV`, `CI`, `PORT` and others in `ENV_SERVICE`) aren't
checked, and `outside: [{ item, reason }]` names those that you leave out on
purpose. For your own registry on `invariant` take the parts:
`envNamesInCode(codeOnly(text, file), { file, readers })`, `codeFiles`,
`ENV_SERVICE`.

## External systems — `externals` in the model

The model names every external system and the module that is its adapter:

```ts
externals: {
  payments: { purpose: "card payments", adapter: "stripe", hosts: ["api.stripe.com"], packages: ["stripe"], env: ["STRIPE_KEY"] },
  telegram: { purpose: "messenger", adapter: ["bot", "notify"], hosts: ["api.telegram.org"] },
  cloudflare: { purpose: "CDN in front of the site", adapter: "geo", headers: ["CF-IPCountry"] },
  waf: { purpose: "WAF in front of the site" }, // perimeter: no adapter
},
```

`architecture` then checks that the hosts, packages, keys and headers of the
system are used only in the adapter. `adapter` may be a list. A system without one
is a perimeter, such as a CDN or a WAF in front of the project: no module talks to
it, so anything of it in the code is red.

- _A host_ is a literal with a URL, an IP in it too. These aren't hosts: comments,
  `xmlns` and namespaces of W3C, `example.com`, `.example` and `.invalid`,
  loopback and `0.0.0.0`, and the `href` of a link or an object, because the
  visitor's browser opens it. `<link href>` and `location.href =` are hosts.
- _A key_ is read in the same ways as in `envVars`, with the same `readers`:
  `architecture(it, { root, model, readers: [configGet] })`.
- _A header_ is a string with its name in any case.

**In tests `networkGuard` guards the network.** Install it in the setup of the
tests **before the mocks**:

```ts
const guard = networkGuard(model, globalThis.fetch);
globalThis.fetch = guard;
afterEach(() => guard.check());
```

Mocks (`spyOn` from `bun:test`, a `mock()` in `globalThis.fetch`,
`server.listen()` of MSW) are installed over it and answer first, so the guard
gets only what nobody mocked. It lets through loopback and the hosts of `allow`:
`networkGuard(model, fetch, { allow: ["db"] })` for a service in CI or the sandbox
of an integration test. A request to a declared system fails with the names of the
host and the system. A request to any other host, `.test` and a public IP too,
fails with «declare the external system». The code under test may catch that
exception, so `check()` after the test fails for every request that was refused.

**The CSP header:** a test of the project compares its `connect-src` with
`cspConnectSrc(model)`, so the browser can't talk to a host that isn't in the
model.

## Containers — `containers` in the model

A container is something that you deploy, with its links to others:

```ts
containers: {
  app: { purpose: "web application", modules: ["web", "domain", "repo"], deploy: ["compose:app"], uses: ["db"] },
  mail: { purpose: "sending email", modules: ["mailer"], deploy: ["supabase-function:send-email"] },
  db: { purpose: "database", deploy: ["compose:db"], clients: ["pg"] },
},
```

`architecture` then checks four things. A module is in exactly one container. What
it depends on is in the same container or behind a `uses` link. Every unit in the
deploy configs is a container of the model, and the other way round. The client of
a storage is used only with `uses` to that storage.

A shared package of a monorepo that is bundled into several apps is a module with
`library: true`. It belongs to the containers of all modules that depend on it and
to those that name it in `modules`. What it depends on and its storage clients are
checked in each of them.

`deployUnits` finds the units in these configs:

- services in `docker-compose.yml` and `compose.yml`;
- `supabase/functions/<name>` and the crons in `vercel.json`;
- compute resources of Terraform in `*.tf`, as `terraform:<type>.<name>`:
  `aws_ecs_service`, `aws_lambda_function`, `aws_apprunner_service`, Cloud Run and
  Cloud Functions, `azurerm_container_app`, `kubernetes_deployment` and others. A
  resource in a module of Terraform counts once, however many instances create it.
  Hidden directories such as `.terraform` aren't read.

## Metadata of a run

While the tests are registered, the harness writes `.spec-meta/<process>.jsonl`,
or into the directory in `SPEC_META`: the code of `examples`, the traces of
scenarios, the task and the reason of every exception. `spec-doc` shows them under
the line of the test. In CI put the files of all shards into one directory, like
the log of entry points (`ci.md`).
