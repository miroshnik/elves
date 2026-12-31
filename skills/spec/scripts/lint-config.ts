/**
 * lint-config — lint rules of the spec tree in `bun lint`: a standard's rule lives as a fragment (default — an object or
 * an array in ESLint's flat config form) in its topic folder, next to the examples and the reason — the topic's
 * `eslint.ts` or a section's `<section>.eslint.ts`, so each standard of a topic keeps its own. `lint-rules --write`
 * assembles the fragments into `[[lint.overrides]]` of the project's `bunfig.toml`, on top of Bun's default rules: next
 * to an `eslint.config.*` Bun applies that config only, without its defaults (#831). A standards test (`lintRules` in the harness) holds the section to the fragments.
 *
 * `files` paths in a fragment are from the project root. Fragments go in path order: the section is the same on any
 * machine. `tests/lib` holds helpers, not fragments.
 *
 * A standard's ban is `restrict(...)`: its own rule `spec/<id>` per standard, which the plugin `lint-plugin.ts` gives to
 * `bun lint`. Overrides don't merge one rule's options: with two fragments setting `no-restricted-syntax` on the same
 * files, the last one wins and the first one's bans silently vanish.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** A fragment's object — the part of ESLint's flat config that `[[lint.overrides]]` of `bunfig.toml` can hold. */
export interface LintFragment {
  files: string[];
  ignores?: string[];
  rules: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

/** A topic's fragment `eslint.ts` or a section's `<section>.eslint.ts` (`.mts`, `.mjs`, `.js` too). */
const FRAGMENT = /^(?:[^.]+\.)?eslint\.(?:ts|mts|mjs|js)$/;
const SKIP = new Set(["node_modules", ".git"]);
// test helpers, not the spec: `spec-doc` skips them too
const SKIP_REL = new Set(["tests/lib"]);
const KEYS = new Set(["name", "files", "ignores", "rules", "settings"]);

/** Paths of the topics' `eslint.ts` and the sections' `<section>.eslint.ts` fragments in `tests/`, in order. */
export function lintFragments(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (
          !SKIP.has(e.name) &&
          !SKIP_REL.has(path.relative(root, full).split(path.sep).join("/"))
        )
          walk(full);
      } else if (FRAGMENT.test(e.name)) out.push(full);
    }
  };
  walk(path.join(root, "tests"));
  return out.sort();
}

/** The fragments' objects in order; one that `bunfig.toml` can't hold is an error with the file. */
export async function collectLint(root: string): Promise<LintFragment[]> {
  const out: LintFragment[] = [];
  for (const file of lintFragments(root)) {
    const at = path.relative(root, file);
    const mod = (await import(pathToFileURL(file).href)) as {
      default?: LintFragment | LintFragment[];
    };
    if (!mod.default)
      throw new Error(`${at}: no export default — not a lint rules fragment`);
    for (const f of [mod.default].flat()) {
      const extra = Object.keys(f).filter((k) => !KEYS.has(k));
      if (extra.length)
        throw new Error(
          `${at}: ${extra.join(", ")} — a fragment has only files, ignores, rules and settings; a plugin goes to plugins of [lint] in bunfig.toml`,
        );
      if (
        !f.files?.length ||
        [...f.files, ...(f.ignores ?? [])].some((x) => typeof x !== "string")
      )
        throw new Error(
          `${at}: files — a list of patterns from the project root; a standard's rule for all files goes to [lint.rules] in bunfig.toml`,
        );
      out.push(f);
    }
  }
  return out;
}

const BEGIN =
  "# lint-rules: rules from the fragments in tests/ — generated, don't edit: elves lint-rules --write";
const END = "# lint-rules: end";
const PLUGIN = "@miroshnik/elves/spec/lint-plugin";
const RATCHET = "reportUnusedDisableDirectives";
const SEVERITY = ["off", "warn", "error"];

/** A JSON value in TOML on one line: a JSON string is a TOML basic string; what TOML can't hold is an error. */
function toml(value: unknown): string {
  if (typeof value === "string")
    return JSON.stringify(value).replaceAll("\x7f", "\\u007f");
  if (
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  )
    return String(value);
  if (Array.isArray(value)) return `[${value.map(toml).join(", ")}]`;
  if (
    value &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return entries.length
      ? `{ ${entries.map(([k, v]) => `${toml(k)} = ${toml(v)}`).join(", ")} }`
      : "{}";
  }
  throw new Error(
    `a lint rule option that TOML can't hold: ${String(value)} — options are strings, numbers, booleans, lists and objects`,
  );
}

const severity = (s: unknown): unknown =>
  typeof s === "number" ? SEVERITY[s] : s;

/** The generated part of `bunfig.toml`: an override per fragment object, between the marker comments. */
function block(fragments: LintFragment[]): string {
  const overrides = fragments.map((f) =>
    [
      "[[lint.overrides]]",
      `files = ${toml(f.files)}`,
      ...(f.ignores?.length ? [`excludeFiles = ${toml(f.ignores)}`] : []),
      ...(f.settings ? [`settings = ${toml(f.settings)}`] : []),
      "[lint.overrides.rules]",
      ...Object.entries(f.rules).map(
        ([rule, v]) =>
          `${toml(rule)} = ${toml(Array.isArray(v) ? [severity(v[0]), ...(v as unknown[]).slice(1)] : severity(v))}`,
      ),
    ].join("\n"),
  );
  return [BEGIN, ...overrides, END].join("\n");
}

type Lint = {
  plugins?: (string | { specifier?: string })[];
  [RATCHET]?: unknown;
};

/** The plugin of the standards' bans in a `plugins` entry: the package's export or a path to `lint-plugin.ts`. */
const isPlugin = (p: string | { specifier?: string }): boolean =>
  /(?:^|\/)lint-plugin(?:\.ts)?$/.test(
    typeof p === "string" ? p : (p.specifier ?? ""),
  );

const lintOf = (text: string): Lint | undefined =>
  (Bun.TOML.parse(text) as { lint?: Lint }).lint;

const bunfigOf = (root: string): string => {
  const file = path.join(root, "bunfig.toml");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};

/**
 * `bunfig.toml` with the `[lint]` section the fragments need: the plugin, the exceptions ratchet (a disable in code that
 * no longer silences anything is an error — the debt only shrinks) and the generated overrides. The rest of the file
 * stays as it is, and so does the whole file when its values are already these: `bun fmt` breaks a long rule into lines.
 */
export async function lintSection(root: string): Promise<string> {
  const current = bunfigOf(root);
  const text = assembled(current, block(await collectLint(root)));
  return Bun.deepEquals(Bun.TOML.parse(text), Bun.TOML.parse(current), true)
    ? current
    : text;
}

/** `bunfig.toml` with the generated part `want` and the keys of `[lint]` it lacks. */
function assembled(current: string, want: string): string {
  const from = current.indexOf(BEGIN);
  const to = current.indexOf(END, from);
  if (from >= 0 && to < 0)
    throw new Error(
      `bunfig.toml: «${BEGIN}» without «${END}» — remove the generated part and run lint-rules --write`,
    );
  const text =
    from >= 0
      ? current.slice(0, from) + want + current.slice(to + END.length)
      : `${current.trimEnd()}${current.trim() ? "\n\n" : ""}${want}\n`;
  const lint = lintOf(text);
  const missing = [
    ...(lint?.plugins ? [] : [`plugins = ["${PLUGIN}"]`]),
    ...(lint?.[RATCHET] === undefined ? [`${RATCHET} = "error"`] : []),
  ].join("\n");
  if (!missing) return text;
  const header = /^[ \t]*\[[ \t]*lint[ \t]*\][^\n]*$/m;
  return header.test(text)
    ? text.replace(header, (h) => `${h}\n${missing}`)
    : text.replace(BEGIN, () => `[lint]\n${missing}\n\n${BEGIN}`);
}

/** What in the project keeps the fragments' rules from acting in `bun lint`: a line per problem, empty — all is well. */
export async function lintProblems(root: string): Promise<string[]> {
  const out = readdirSync(root)
    .filter((f) =>
      /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\..+)?|\.oxlintrc\.jsonc?)$/.test(
        f,
      ),
    )
    .sort()
    .map(
      (f) =>
        `${f}: next to it bun lint applies that config without Bun's default rules — move only the standards' rules to [lint] in bunfig.toml and delete it`,
    );
  const text = bunfigOf(root);
  const lint = lintOf(text);
  if (lint?.plugins && !lint.plugins.some(isPlugin))
    out.push(`bunfig.toml: plugins of [lint] lack "${PLUGIN}" — add it`);
  if (lint?.[RATCHET] !== undefined && lint[RATCHET] !== "error")
    out.push(
      `bunfig.toml: ${RATCHET} of [lint] isn't "error" — a disable that silences nothing would stay`,
    );
  if ((await lintSection(root)) !== text)
    out.push(
      "bunfig.toml: [lint] differs from the fragments in tests/ — run elves lint-rules --write",
    );
  return out;
}

type RuleContext = { report(d: { node: unknown; message: string }): void };

/** The shared plugin of standards' bans: `restrict` fills it, `lint-plugin.ts` gives it to `bun lint`. */
export const SPEC_PLUGIN: {
  meta: { name: string };
  rules: Record<string, object>;
} = { meta: { name: "spec" }, rules: {} };

/**
 * A standard's ban by AST selectors (as in `no-restricted-syntax`) — as its own rule `spec/<id>` in the shared `spec`
 * plugin: bans of different standards on the same files all apply. A standard's fragment (`eslint.ts`, `<section>.eslint.ts`):
 *
 *   export default restrict({ id: "no-alert", selectors: ["CallExpression[callee.name='alert']"], message: "…", files: ["src/**"] });
 */
export function restrict(o: {
  id: string;
  selectors: string[];
  message: string;
  files: string[];
  ignores?: string[];
}): LintFragment[] {
  SPEC_PLUGIN.rules[o.id] = {
    meta: { type: "problem", schema: [], docs: { description: o.message } },
    create(context: RuleContext) {
      return Object.fromEntries(
        o.selectors.map((sel) => [
          sel,
          (node: unknown) => context.report({ node, message: o.message }),
        ]),
      );
    },
  };
  return [
    {
      files: o.files,
      ...(o.ignores ? { ignores: o.ignores } : {}),
      rules: { [`spec/${o.id}`]: "error" },
    },
  ];
}
