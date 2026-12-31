#!/usr/bin/env bun
/**
 * spec-doc — documentation from runner reports (JUnit XML from bun test, Playwright JSON): a section
 * per folder tests/capabilities/<name> ("What the system does"), tests/architecture/<name> ("What it's made of") and
 * tests/standards/<name> ("Which rules the code obeys"). A folder is a topic with sections (#685): the page starts with
 * the topic's description <topic>.md (the first paragraph goes to the index, the md headings — under the topic
 * heading), then the sections by name — the files <section>.test.ts, <section>.<part>.test.ts, <section>.e2e.ts,
 * <package>/<section>.test.ts — each with its <section>.md and its statements; the index lists the topics, their
 * sections under them. A test file named after the folder (<name>.test.ts, <name>.e2e.ts right after it, in a monorepo
 * also <name>/<package>/<name>.test.ts; rule.test.ts — a hint to rename) isn't a section: its statements are the
 * topic's own, right under its description. A describe → a heading with prose from its own JSDoc, its tests collapsed into <details> with a counter;
 * describes go in the order of the section's main file, then of the packages' main files by package name, the other
 * files follow by path. A test file's header doesn't go into the documentation — the script names the file, --strict
 * gives code 1. No source — no prose.
 * tests/lib is skipped; tests outside the tree go to the "Outside the tree" section — that's a signal. A describe or it
 * name that isn't a statement in the project language — a warning line in stderr, without an exit code.
 *
 *   bun spec-doc.ts report.xml [report2.json …] [--root DIR] [--out docs/spec | --stdout] [--strict]
 *                   [--meta .spec-meta]
 *
 * Harness run metadata (`.spec-meta/` in the root or --meta) — the example code and exception reasons under the test
 * line. The architecture model (`tests/architecture/model.ts`) — the architecture.md page: the module table and
 * the architecture rules. A scenario trace (the harness `sequence`) — a sequence diagram under its test or where
 * `<!-- spec: sequence-<id> -->` stands in `<folder>.md`.
 *
 * Output by default — docs/spec/: README.md (index), architecture.md, capabilities/<name>.md, architecture/<name>.md,
 * standards/<name>.md; it deletes its own outdated files (with the marker in any dictionary language). The
 * documentation text is in the root's project language (`language` in `.agents/elves.json`, the github skill's
 * dictionary). Runs under Bun, no dependencies.
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import locale from "../../github/scripts/locale.ts";
import type { Names, Plural } from "../../github/scripts/locale.ts";
import { markdownLines, proseLines } from "../../github/scripts/markdown.ts";
import type { Model } from "./architecture.ts";
import type { Call } from "./harness.ts";
import * as L from "./speclib.ts";
import type { Kind, Test } from "./speclib.ts";

// the project language and its names: everything that goes into docs/spec is in it; main sets it from the root
let LANG = locale.DEFAULT_LANGUAGE;
let N: Names = locale.names(LANG);

const ICON: Record<string, string> = {
  passed: "✅",
  failed: "❌",
  skipped: "⏭️",
  todo: "📝",
};
// section order — the reader's questions: what it does, what it's made of, which rules the code obeys
const KINDS: Kind[] = ["capability", "architecture", "standard"];
const SUBDIR: Record<string, string> = {
  capability: "capabilities",
  architecture: "architecture",
  standard: "standards",
};

/** A table of contents section heading — the reader's question about the tree root. */
function sectionTitle(kind: Kind): string {
  if (kind === "capability") return N.spec.doc.capabilities;
  if (kind === "architecture") return N.spec.doc.architecture;
  return N.spec.doc.standards;
}

// doc — prose paragraphs from JSDoc: for a describe from several files — in file order (the main one first), a repeat
// once
type Node = { tests: Test[]; children: Map<string, Node>; doc: string[] };
/** A topic's section — its files' tests (`<section>.test.ts`…), the description `<section>.md` and the describe tree. */
type Section = {
  name: string;
  tests: Test[];
  tree: Node;
  doc: string[];
  testDocs: Map<string, string[]>;
};
/**
 * A topic — a decision folder: the description `<topic>.md` and sections by name (#685); the topic's own statements
 * (a test file named after the folder) — the section `""`, without a heading of its own.
 */
type Group = {
  kind: Kind;
  name: string;
  tests: Test[];
  doc: string[];
  sections: Map<string, Section>;
};

/** A number and the word form in the project language: "2 tests". */
const count = (forms: Plural, n: number): string =>
  locale.count(LANG, forms, n);
const testsWord = (n: number): string => L.testsWord(LANG, n);

/** Skipped and failing — what's worth noticing; empty if everything is green. */
function problemsLine(tests: Test[]): string {
  const parts: string[] = [];
  const sk = tests.filter(
    (t) => t.status === "skipped" || t.status === "todo",
  ).length;
  const fl = tests.filter((t) => t.status === "failed").length;
  if (sk) parts.push(count(N.spec.doc.skippedCount, sk));
  if (fl) parts.push(count(N.spec.doc.failingCount, fl));
  return parts.join(", ");
}

function countsLine(tests: Test[]): string {
  return [testsWord(tests.length), problemsLine(tests)]
    .filter(Boolean)
    .join(", ");
}

/** A number and a word in English — for stderr messages (they aren't in the project language): "1 file", "2 files". */
const enCount = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

/** Test counters for stderr: "12 tests, 1 skipped, 1 failing". */
function enCountsLine(tests: Test[]): string {
  const sk = tests.filter(
    (t) => t.status === "skipped" || t.status === "todo",
  ).length;
  const fl = tests.filter((t) => t.status === "failed").length;
  return [
    enCount(tests.length, "test"),
    sk ? `${sk} skipped` : "",
    fl ? `${fl} failing` : "",
  ]
    .filter(Boolean)
    .join(", ");
}

function findRoot(root?: string): string {
  if (root) return path.resolve(root);
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (top) return top;
  } catch {
    /* not a git repository — the current directory */
  }
  return process.cwd();
}

const newNode = (): Node => ({ tests: [], children: new Map(), doc: [] });
const testKey = (t: Test): string => JSON.stringify([...t.describes, t.name]);

/**
 * The section's main file (`<section>.test.ts`, `<section>.e2e.ts`…) — it holds the story, the section starts with it.
 * The topic's own statements have the main file named after the folder: one rule for all kinds instead of a special
 * `rule.test.ts` for a standard. It lies in the folder root or in a monorepo
 * package subfolder (`<topic>/<package>/<section>.test.ts`: a package has its own runner, but the decision is one);
 * not deeper.
 * → the package ("" — the folder root) and whether these are unit statements (`.test.*`); not the main one — null.
 */
function mainOf(
  file: string,
  section: string,
): { pkg: string; unit: boolean } | null {
  if (L.decisionFolder(file) === null) return null;
  const inner = file.split("/").slice(3);
  const base = inner.at(-1)!.split(".");
  if (inner.length > 2 || base[0] !== section) return null;
  return { pkg: inner.length === 2 ? inner[0]! : "", unit: base[1] === "test" };
}

/**
 * A file's place in the section's story — the sort key: the main file in the folder root, then the subfolders' main
 * files by package name, then the rest; for the main one — first `<section>.test.*` (unit statements), then another
 * `<section>.*` (`.e2e.ts`): alphabetically e2e would come first. Within a place — by path.
 */
function mainRank(file: string, section: string): string {
  const m = mainOf(file, section);
  return (m ? "0" + m.pkg + "\0" + (m.unit ? "0" : "1") : "1") + "\0" + file;
}

/** The former main file of a standard, `rule.*` right in the folder: no longer the main one — it must be renamed. */
function isLegacyMain(file: string): boolean {
  const [kind, name] = L.classify(file);
  const parts = file.split("/");
  return (
    (kind === "standard" || kind === "architecture") &&
    name !== "rule" &&
    parts.length === 4 &&
    parts[3]!.split(".")[0] === "rule"
  );
}

/**
 * → groups by (kind, name) with sections, tests outside the tree by file, tests/lib files.
 */
export function build(tests: Test[]): {
  groups: Map<string, Group>;
  out: Map<string, Test[]>;
  libFiles: Set<string>;
} {
  const groups = new Map<string, Group>();
  const out = new Map<string, Test[]>();
  const libFiles = new Set<string>();
  const sectionOf = (file: string): string => L.sectionOf(file) ?? "";
  // the section's main file first — the order of its describes is the order of the story; then the packages' main
  // files, then files by path; within a file — the report order (declaration order)
  const rank = (t: Test): string =>
    mainRank(t.path, sectionOf(t.path) || (L.classify(t.path)[1] ?? ""));
  const sorted = [...tests].sort((a, b) =>
    rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0,
  );
  for (const t of sorted) {
    const [kind, name] = L.classify(t.path);
    if (kind === "lib") {
      libFiles.add(t.path);
      continue;
    }
    if (kind === "out" || name === null) {
      if (!out.has(t.path)) out.set(t.path, []);
      out.get(t.path)!.push(t);
      continue;
    }
    const gk = kind + "/" + name;
    if (!groups.has(gk))
      groups.set(gk, { kind, name, tests: [], doc: [], sections: new Map() });
    const g = groups.get(gk)!;
    g.tests.push(t);
    const sn = sectionOf(t.path);
    if (!g.sections.has(sn))
      g.sections.set(sn, {
        name: sn,
        tests: [],
        tree: newNode(),
        doc: [],
        testDocs: new Map(),
      });
    const s = g.sections.get(sn)!;
    s.tests.push(t);
    let node = s.tree;
    for (const d of t.describes) {
      if (!node.children.has(d)) node.children.set(d, newNode());
      node = node.children.get(d)!;
    }
    node.tests.push(t);
  }
  return { groups, out, libFiles };
}

const addOnce = (list: string[], text: string): void => {
  if (text && !list.includes(text)) list.push(text);
};

/** describe and it names that aren't statements — per file, without repeats. */
function badNames(groups: Map<string, Group>): [string, string][] {
  const seen = new Set<string>();
  const out: [string, string][] = [];
  for (const g of groups.values()) {
    for (const t of g.tests) {
      for (const n of [...t.describes, t.name]) {
        const k = t.path + "\0" + n;
        if (seen.has(k) || L.isStatement(n, LANG)) continue;
        seen.add(k);
        out.push([n, t.path]);
      }
    }
  }
  return out;
}

/**
 * The description — `<topic>.md` next to the folder's tests, the path from the root; a section's — `<section>.md`
 * there (a file, not a heading in `<topic>.md`: parallel tasks don't conflict in one file).
 */
export const descriptionPath = (
  g: { kind: Kind; name: string },
  section?: string,
): string => `${L.TESTS}/${SUBDIR[g.kind]}/${g.name}/${section ?? g.name}.md`;

/** The sections of a topic with their own heading and description — all but the topic's own statements, by name. */
const ownSections = (g: Group): Section[] =>
  [...g.sections.values()]
    .filter((s) => s.name)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** The description file's text into `doc`; no file — false. */
function readDescription(root: string, rel: string, doc: string[]): boolean {
  try {
    const text = readFileSync(path.join(root, rel), "utf8").trim();
    if (text) doc.push(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The group's prose: the intro — `<topic>.md` (why, the reason, what was rejected), a section's — `<section>.md`,
 * describe and it — their JSDoc from the sources (reports don't carry comments). A describe without tests in the report
 * (a name from it.each with substitution) loses its prose. Returns files missing on disk (they're without prose),
 * topics and sections without a description, test files with a header — the story is written in one place, a file
 * header doesn't go into the documentation — former main `rule.*` files that must be renamed, and those whose prose
 * can't be taken: the parser didn't parse the file, or a test with JSDoc has a name that can't be computed statically.
 */
export function attachDocs(
  groups: Map<string, Group>,
  root: string,
): {
  missing: string[];
  headers: [string, string][];
  legacy: string[];
  undescribed: string[];
  unread: string[];
} {
  const missing: string[] = [];
  const unread: string[] = [];
  const headers: [string, string][] = [];
  const legacy: string[] = [];
  const undescribed: string[] = [];
  for (const g of groups.values()) {
    if (!readDescription(root, descriptionPath(g), g.doc))
      undescribed.push(descriptionPath(g));
    for (const s of ownSections(g))
      if (!readDescription(root, descriptionPath(g, s.name), s.doc))
        undescribed.push(descriptionPath(g, s.name));
    // file order — as in build: the main one first
    for (const s of g.sections.values())
      for (const file of [...new Set(s.tests.map((t) => t.path))]) {
        if (isLegacyMain(file)) legacy.push(file);
        let source: string;
        try {
          source = readFileSync(path.join(root, file), "utf8");
        } catch {
          missing.push(file);
          continue;
        }
        let scan: ReturnType<typeof L.scanJs>;
        try {
          scan = L.scanJs(file, source);
        } catch (e) {
          unread.push(
            `${file}: ${(e as Error).message} — JSDoc prose not taken`,
          );
          continue;
        }
        const { docs } = scan;
        for (const u of scan.unnamed)
          if (u.doc)
            unread.push(
              `${file}:${u.line}: the ${u.kind} name can't be computed statically (${u.name}) — JSDoc prose not taken`,
            );
        if (docs.file)
          headers.push([file, descriptionPath(g, s.name || undefined)]);
        for (const [key, text] of docs.describes) {
          let node: Node | undefined = s.tree;
          for (const d of JSON.parse(key) as string[])
            node = node?.children.get(d);
          if (node) addOnce(node.doc, text);
        }
        for (const [key, text] of docs.tests) {
          if (!s.testDocs.has(key)) s.testDocs.set(key, []);
          addOnce(s.testDocs.get(key)!, text);
        }
      }
  }
  return { missing, headers, legacy, undescribed, unread };
}

/** Harness run metadata: test file + name → what isn't in the name (example code, exception reason). */
type Meta = {
  path?: string;
  code?: string;
  issue?: number;
  reason?: string;
  disables?: { line: number; rules: string[]; description: string }[];
  id?: string;
  sequence?: Call[];
};
let META = new Map<string, Meta>();
// tests whose diagram stands as a mark in the folder description: we don't repeat it under the test
const PLACED = new Set<string>();

/**
 * A Mermaid sequence diagram from a trace: participants — in order of appearance; a name that isn't an identifier —
 * via `as`.
 */
export function sequenceLines(calls: Call[]): string[] {
  const ids = new Map<string, string>();
  for (const c of calls)
    for (const n of [c.from, c.to])
      if (!ids.has(n)) ids.set(n, n.replace(/[^A-Za-z0-9_]/g, "_"));
  return [
    "```mermaid",
    "sequenceDiagram",
    ...[...ids].map(
      ([n, id]) => `  participant ${id}${id === n ? "" : ` as ${n}`}`,
    ),
    // Mermaid reads ";" and "#" as a separator and a character code
    ...calls.map(
      (c) =>
        `  ${ids.get(c.from)}->>${ids.get(c.to)}: ${c.message.replace(/[;#]/g, ",")}`,
    ),
    "```",
  ];
}

export function loadMeta(dir: string): Map<string, Meta> {
  const out = new Map<string, Meta>();
  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort();
  } catch {
    return out;
  }
  for (const f of files) {
    for (const line of readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const { file, test, ...rest } = JSON.parse(line) as Meta & {
        file: string;
        test: string;
      };
      out.set(file + "\0" + test, rest);
    }
  }
  return out;
}

// the language of the example's code block by its file's extension
const FENCE_LANG: Record<string, string> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
};

/**
 * The lint disables file — from the name of the harness `lintExceptions` test in any dictionary language:
 * "exceptions in <file>: …".
 */
const LINT_FILE = new RegExp(
  `^(?:${locale
    .every((n) => n.spec.harness.lintExceptions)
    .map((t) => locale.escapeRe(t.split("{file}")[0]!))
    .join("|")})(.+?): `,
);

/** Under the test line: the example's path and code, the exception's task and reason, rule disables in the file. */
function metaLines(t: Test): string[] {
  const m = META.get(t.path + "\0" + t.name);
  if (!m) return [];
  const out: string[] = [];
  if (m.code !== undefined) {
    if (m.path) out.push(`  \`${m.path}\``);
    out.push(
      "  ```" + (FENCE_LANG[(m.path ?? "").split(".").pop() ?? ""] ?? ""),
      ...m.code.split("\n").map((l) => (l ? "  " + l : "")),
      "  ```",
    );
  }
  if (m.issue !== undefined) out.push(`  > #${m.issue} — ${m.reason ?? ""}`);
  else if (m.reason) out.push(`  > ${m.reason}`); // out of scope — a reason without a task: it's a decision, not a debt
  const codeFile = LINT_FILE.exec(t.name)?.[1] ?? "";
  for (const d of m.disables ?? [])
    out.push(
      `  > \`${codeFile}:${d.line}\` ${d.rules.join(", ") || N.spec.lint.allRules} — ${d.description || N.spec.lint.noReason}`,
    );
  if (m.sequence?.length && !PLACED.has(t.path + "\0" + t.name))
    out.push(...sequenceLines(m.sequence).map((l) => "  " + l));
  return out;
}

function testLine(t: Test): string {
  let line = `- ${ICON[t.status] ?? "❔"} ${L.mdText(t.name)}`;
  if (t.status === "skipped")
    line +=
      ` — ${N.spec.doc.skipped}` + (t.reason ? `: ${L.mdText(t.reason)}` : "");
  else if (t.status === "failed") line += ` — ${N.spec.doc.failing}`;
  else if (t.status === "todo") line += ` — ${N.spec.doc.todo}`;
  if (t.variants > 1) line += ` (${count(N.spec.doc.variants, t.variants)})`;
  return line;
}

const heading = (level: number, text: string) =>
  "#".repeat(Math.min(level, 6)) + " " + text;

/** Prose paragraphs under a heading; empty — nothing. */
function pushDoc(lines: string[], doc: string[]): void {
  if (doc.length) lines.push(doc.join("\n\n"), "");
}

/**
 * The section's tests — a collapsed block with a counter: the story is read through headings and prose, a check is
 * opened by a click. There are skipped or failing ones — they're in the summary line, the block is open.
 * A test's prose — a quote inside the list item: the list stays dense, the test line stays one line.
 */
function renderTests(s: Section, tests: Test[], lines: string[]): void {
  if (!tests.length) return;
  const problems = problemsLine(tests);
  const icon = tests.some((t) => t.status === "failed")
    ? ICON.failed
    : problems
      ? ICON.skipped
      : ICON.passed;
  lines.push(
    `<details${problems ? " open" : ""}><summary>${icon} ${countsLine(tests)}</summary>`,
    "",
  );
  for (const t of tests) {
    lines.push(testLine(t));
    const doc = s.testDocs.get(testKey(t));
    if (doc?.length)
      lines.push(
        ...doc
          .join("\n\n")
          .split("\n")
          .map((l) => (l ? "  > " + l : "  >")),
      );
    lines.push(...metaLines(t));
  }
  lines.push("", "</details>", "");
}

function renderNode(
  s: Section,
  node: Node,
  level: number,
  lines: string[],
): void {
  renderTests(s, node.tests, lines);
  for (const [name, child] of node.children) {
    lines.push(heading(level, L.mdText(name)), "");
    pushDoc(lines, child.doc);
    renderNode(s, child, level + 1, lines);
  }
}

/**
 * The description's markdown under a folder heading of level `level`: its headings shift by level − 1 (except code
 * blocks).
 */
function shiftHeadings(text: string, level: number): string {
  return markdownLines(text)
    .map(({ text: l, kind }) =>
      kind === "prose" && /^#{1,6}\s/.test(l) ? "#".repeat(level - 1) + l : l,
    )
    .join("\n");
}

/**
 * The topic heading at level `level`, its description under it, the topic's own describes (a file named after the
 * folder), then the sections by name — each with its heading, its description and its describes deeper. There's no "section · path · counter" line: the section and the path follow from the
 * convention, the status is visible at each test.
 */
function renderGroup(g: Group, level: number): string {
  const lines = [heading(level, g.name), ""];
  pushDoc(
    lines,
    g.doc.map((d) => shiftHeadings(d, level)),
  );
  const own = g.sections.get("");
  if (own) renderNode(own, own.tree, level + 1, lines);
  for (const s of ownSections(g)) {
    lines.push(heading(level + 1, s.name), "");
    pushDoc(
      lines,
      s.doc.map((d) => shiftHeadings(d, level + 1)),
    );
    renderNode(s, s.tree, level + 2, lines);
  }
  return lines.join("\n").trimEnd() + "\n";
}

/**
 * The first paragraph of a description (not a heading, a code block or a table) as one line — the description in the
 * index.
 */
function summaryOf(doc: string[]): string {
  const first =
    proseLines(doc[0] ?? "")
      .join("\n")
      .split("\n\n")
      .find((p) => p.trim() && !/^(#{1,6}\s|\|)/.test(p.trim())) ?? "";
  return first
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ");
}

/** The description and the skipped and failing counters for an index line: " — text (1 skipped)". */
function indexText(doc: string[], tests: Test[]): string {
  const summary = summaryOf(doc);
  const problems = problemsLine(tests);
  const text =
    summary && problems ? `${summary} (${problems})` : summary || problems;
  return text ? ` — ${text}` : "";
}

/** A heading's anchor on GitHub: lowercase, punctuation dropped, spaces — hyphens. */
const anchor = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

/** The topic in the index with the first paragraph of its description, its sections under it — each with its own. */
function indexLines(g: Group): string[] {
  const page = `${SUBDIR[g.kind]}/${g.name}.md`;
  return [
    `- [${g.name}](${page})` + indexText(g.doc, g.tests),
    ...ownSections(g).map(
      (s) =>
        `  - [${s.name}](${page}#${anchor(s.name)})` +
        indexText(s.doc, s.tests),
    ),
  ];
}

function groupNames(groups: Map<string, Group>, kind: Kind): string[] {
  return [...groups.values()]
    .filter((g) => g.kind === kind)
    .map((g) => g.name)
    .sort();
}

function outSection(out: Map<string, Test[]>): string[] {
  if (!out.size) return [];
  const homes = KINDS.map((k) => `\`${L.TESTS}/${SUBDIR[k]}/<name>\``);
  const intro = locale.fill(N.spec.doc.outsideIntro, {
    homes: homes.slice(0, -1).join(", "),
    last: homes.at(-1)!,
  });
  const lines = ["", `## ${N.spec.doc.outside}`, "", intro, ""];
  for (const file of [...out.keys()].sort())
    lines.push(`- \`${file}\` — ${testsWord(out.get(file)!.length)}`);
  return lines;
}

/** The architecture page — next to README, the first line of the "What it's made of" section. */
const ARCH_PAGE = "architecture.md";

/** Module table: purpose, directory, public API, which modules it depends on, which packages it imports. */
function modulesTable(m: Model): string[] {
  const cell = (s: string) => L.mdText(s).replace(/\|/g, "\\|");
  const code = (xs: string[]) => xs.map((x) => "`" + x + "`").join(", ") || "—";
  return [
    N.spec.model.table,
    "|---|---|---|---|---|---|",
    ...Object.entries(m.modules).map(([n, x]) => {
      const dirs = [x.path].flat().map((p) => p.replace(/\/+$/, ""));
      return `| ${cell(n)} | ${cell(x.purpose)} | ${code(dirs)} | ${code(x.api ? [x.api] : [])} | ${(x.dependsOn ?? []).map(cell).join(", ") || "—"} | ${code(x.packages ?? [])} |`;
    }),
  ];
}

/** The architecture from the model under a heading of level `level`: where it comes from and the module table. */
const modelLines = (m: Model, level: number): string[] => [
  heading(level, N.spec.model.title),
  "",
  N.spec.model.intro,
  "",
  ...modulesTable(m),
  "",
];

/** The index line of the architecture page: how many modules, containers and external systems the model has. */
function modelSummary(m: Model): string {
  const containers = Object.keys(m.containers ?? {}).length;
  const externals = Object.keys(m.externals ?? {}).length;
  const parts = [
    count(N.spec.model.moduleCount, Object.keys(m.modules).length),
  ];
  if (containers) parts.push(count(N.spec.model.containerCount, containers));
  if (externals) parts.push(count(N.spec.model.externalCount, externals));
  return locale.fill(N.spec.model.summary, { parts: parts.join(", ") });
}

function renderIndex(
  groups: Map<string, Group>,
  out: Map<string, Test[]>,
  model: Model | null,
): string {
  const lines = [
    N.spec.doc.mark,
    `# ${N.spec.doc.title}`,
    "",
    N.spec.doc.intro,
  ];
  for (const kind of KINDS) {
    const names = groupNames(groups, kind);
    const page = kind === "architecture" && model;
    // a project may have neither a model nor architecture rules at all — then there's no section, not "— none."
    if (!names.length && !page && kind === "architecture") continue;
    lines.push("", `## ${sectionTitle(kind)}`, "");
    if (page)
      lines.push(
        `- [${N.spec.model.title}](${ARCH_PAGE}) — ${modelSummary(model)}`,
      );
    if (!names.length && !page) lines.push(N.spec.doc.none);
    for (const n of names)
      lines.push(...indexLines(groups.get(kind + "/" + n)!));
  }
  lines.push(...outSection(out));
  return lines.join("\n") + "\n";
}

/** The architecture page: the module table from the model, then the rules checking the model against the code. */
function renderArchitecture(groups: Map<string, Group>, model: Model): string {
  const lines = [
    N.spec.doc.mark,
    ...modelLines(model, 1),
    `## ${N.spec.doc.rules}`,
    "",
  ];
  const names = groupNames(groups, "architecture");
  if (!names.length) lines.push(N.spec.doc.none);
  for (const n of names)
    lines.push(...indexLines(groups.get("architecture/" + n)!));
  return lines.join("\n") + "\n";
}

function renderStdout(
  groups: Map<string, Group>,
  out: Map<string, Test[]>,
  model: Model | null,
): string {
  const lines = [
    N.spec.doc.mark,
    `# ${N.spec.doc.title}`,
    "",
    N.spec.doc.intro,
  ];
  for (const kind of KINDS) {
    const names = groupNames(groups, kind);
    const page = kind === "architecture" && model;
    if (!names.length && !page && kind === "architecture") continue;
    lines.push("", `## ${sectionTitle(kind)}`, "");
    if (page) lines.push(...modelLines(model, 3));
    if (!names.length && !page) lines.push(N.spec.doc.none);
    for (const n of names)
      lines.push(renderGroup(groups.get(kind + "/" + n)!, 3).trimEnd(), "");
  }
  lines.push(...outSection(out));
  return lines.join("\n").trimEnd() + "\n";
}

/**
 * Its own generated file (the marker in the first line) can be deleted; someone else's can't. The marker is in any
 * dictionary language: the project changed its language — the files of the former language are its own too.
 */
const isOwn = (file: string): boolean =>
  locale
    .every((n) => n.spec.doc.mark)
    .includes(readFileSync(file, "utf8").split("\n", 1)[0]!);

function writeFiles(
  groups: Map<string, Group>,
  out: Map<string, Test[]>,
  outDir: string,
  model: Model | null,
): { generated: Set<string>; removed: string[] } {
  const generated = new Set<string>();
  const removed: string[] = [];
  mkdirSync(outDir, { recursive: true });
  const arch = path.join(outDir, ARCH_PAGE);
  if (model) {
    writeFileSync(arch, renderArchitecture(groups, model));
    generated.add(ARCH_PAGE);
  } else if (existsSync(arch) && isOwn(arch)) {
    // the model was removed — its page is outdated
    unlinkSync(arch);
    removed.push(ARCH_PAGE);
  }
  for (const g of groups.values()) {
    const rel = path.join(SUBDIR[g.kind]!, g.name + ".md");
    const full = path.join(outDir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, N.spec.doc.mark + "\n" + renderGroup(g, 1));
    generated.add(rel);
  }
  writeFileSync(
    path.join(outDir, "README.md"),
    renderIndex(groups, out, model),
  );
  for (const sub of Object.values(SUBDIR)) {
    const d = path.join(outDir, sub);
    if (!existsSync(d)) continue;
    for (const fn of readdirSync(d).sort()) {
      const rel = path.join(sub, fn);
      if (!fn.endsWith(".md") || generated.has(rel)) continue;
      if (isOwn(path.join(d, fn))) {
        // its own outdated file; someone else's we don't touch
        unlinkSync(path.join(d, fn));
        removed.push(rel);
      }
    }
  }
  return { generated, removed };
}

/** The project's architecture model — one, at this place. */
const MODEL = `${L.TESTS}/architecture/model.ts`;

/**
 * The model from `tests/architecture/model.ts` (export default); no file — null, doesn't load — an error with the
 * reason.
 */
async function loadModel(root: string): Promise<Model | null> {
  const file = path.join(root, MODEL);
  if (!existsSync(file)) return null;
  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (e) {
    throw new Error(`model ${MODEL} doesn't load: ${(e as Error).message}`, {
      cause: e,
    });
  }
  const m = mod.default as Model | undefined;
  if (
    !m ||
    typeof m !== "object" ||
    !m.modules ||
    typeof m.modules !== "object"
  )
    throw new Error(`model ${MODEL} has no export default with modules`);
  return m;
}

/** A `<!-- spec: <name> -->` mark on its own line of a description. */
const MARK_LINE = /^[ \t]*<!--\s*spec:\s*([\w-]+)\s*-->[ \t]*$/gm;

/**
 * `<!-- spec: sequence-<id> -->` marks in group descriptions → the scenario's diagram from its test's trace; an
 * unrecognized mark stays (an HTML comment isn't visible on the page) and is returned with its file.
 */
function embedMarks(groups: Map<string, Group>): string[] {
  const problems: string[] = [];
  for (const g of groups.values()) {
    const files = new Set(g.tests.map((t) => t.path));
    const embed = (doc: string[], at: string) =>
      doc.map((d) =>
        d.replace(MARK_LINE, (line, name: string) => {
          const id = /^sequence-(.+)$/.exec(name)?.[1];
          if (id === undefined) {
            problems.push(
              `unknown mark <!-- spec: ${name} --> in ${at} — available: sequence-<id>`,
            );
            return line;
          }
          // a scenario — by id among this folder's tests: the diagram is in the story, it's no longer under the test
          const hit = [...META].find(
            ([k, m]) =>
              m.id === id && m.sequence && files.has(k.split("\0")[0]!),
          );
          if (!hit) {
            problems.push(
              `mark <!-- spec: sequence-${id} --> in ${at}: no scenario ${id} in the folder's tests`,
            );
            return line;
          }
          PLACED.add(hit[0]);
          return sequenceLines(hit[1].sequence!).join("\n");
        }),
      );
    g.doc = embed(g.doc, descriptionPath(g));
    for (const s of ownSections(g))
      s.doc = embed(s.doc, descriptionPath(g, s.name));
  }
  return problems;
}

// the former name exceptions — a directory of the decision folder and its old array file: names aren't exceptions any
// more (#447), nobody reads them
const NAMES_LEFTOVER = /^names\.exceptions(?:\.(?:ts|mts|js|mjs|json))?$/;

/** Leftover name exceptions under tests/ — the directory or the file, as a path from the root. */
function leftoverNames(root: string, rel = L.TESTS): string[] {
  let entries;
  try {
    entries = readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.name !== "node_modules")
    .flatMap((e) =>
      NAMES_LEFTOVER.test(e.name)
        ? [`${rel}/${e.name}`]
        : e.isDirectory()
          ? leftoverNames(root, `${rel}/${e.name}`)
          : [],
    )
    .sort();
}

const USAGE =
  "spec-doc report.xml [report2.json …] [--root DIR] [--out docs/spec | --stdout] [--strict] [--meta .spec-meta]";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

Builds the pages of docs/spec, the readable specification, from the reports of a test run.
It takes JUnit XML of bun test and JSON of Playwright, several files at once. README.md is the index, architecture.md has
the modules of tests/architecture/model.ts, and each topic of tests/ gets a page: the text of its <topic>.md and
<section>.md with the names of the tests under their describe headings. Old pages of its own are deleted, other files in the
directory stay.

  --stdout   Prints one document instead of writing files.
  --meta     The harness's data about the run: example code, reasons of exceptions, diagrams of scenarios.
  --strict   Fails on what is otherwise a warning: a test outside the three folders of tests/, a topic or a section without
             its md, a JSDoc header of a test file, a file named rule.*, a <!-- spec: … --> marker without its scenario.

Exit codes: 0 — built, 1 — a problem under --strict, 2 — a wrong call, or a report or the model can't be read. A missing
report is an error in CI and a warning on a developer's machine.

Examples:
  spec-doc .test-report.xml --strict
  spec-doc .test-report.xml .test-playwright.json --stdout`;

export async function main(argv: string[]): Promise<number> {
  let opts;
  try {
    opts = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: "string" },
        out: { type: "string", default: path.join("docs", "spec") },
        stdout: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        meta: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    console.error(`spec-doc: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = opts;
  if (values.help) return (console.log(HELP), 0);
  if (!positionals.length) return (console.error(USAGE), 2);
  const root = findRoot(values.root);
  LANG = locale.projectLanguage(root);
  N = locale.names(LANG);
  let tests: Test[] = [];
  // CI is set — the report must exist: otherwise a run that didn't write it silently drops its tests from the spec
  const inCi = !!process.env.CI && !["0", "false"].includes(process.env.CI);
  for (const r of positionals) {
    if (!existsSync(r)) {
      console.error(
        `spec-doc: no report ${r} — its tests didn't get into the spec${inCi ? "" : " (locally a warning, in CI an error)"}`,
      );
      if (inCi) return 2;
      continue;
    }
    try {
      tests.push(...L.loadReport(r, root));
    } catch (e) {
      console.error(`spec-doc: ${(e as Error).message}`);
      return 2;
    }
  }
  tests = L.mergeTests(tests);
  let model: Model | null;
  try {
    model = await loadModel(root);
  } catch (e) {
    console.error(`spec-doc: ${(e as Error).message}`);
    return 2;
  }
  META = loadMeta(path.resolve(root, values.meta ?? ".spec-meta"));
  const { groups, out, libFiles } = build(tests);
  const { missing, headers, legacy, undescribed, unread } = attachDocs(
    groups,
    root,
  );
  // a name that isn't a statement — a warning: the rule stays, the PR isn't red because of it (#447)
  const names = badNames(groups);
  const leftovers = leftoverNames(root);
  const marks = embedMarks(groups);

  if (values.stdout) {
    process.stdout.write(renderStdout(groups, out, model));
  } else {
    const outDir = path.isAbsolute(values.out)
      ? values.out
      : path.join(root, values.out);
    const { generated, removed } = writeFiles(groups, out, outDir, model);
    for (const rel of removed)
      console.error(`spec-doc: deleted stale ${path.join(values.out, rel)}`);
    console.error(
      `spec-doc: ${values.out}: README.md + ${enCount(generated.size, "file")}`,
    );
  }

  const nCap = groupNames(groups, "capability").length;
  const nArch = groupNames(groups, "architecture").length;
  const nStd = groupNames(groups, "standard").length;
  const inTree = [...groups.values()].flatMap((g) => g.tests);
  const outN = [...out.values()].reduce((s, v) => s + v.length, 0);
  console.error(
    `spec-doc: capabilities ${nCap}, architecture ${nArch}, standards ${nStd}, ${enCountsLine(inTree)}; ${L.TESTS}/lib files skipped: ${libFiles.size}; outside the tree: ${outN} in ${enCount(out.size, "file")}`,
  );
  for (const file of [...out.keys()].sort())
    console.error(
      `spec-doc: outside the tree: ${file} (${enCount(out.get(file)!.length, "test")})`,
    );
  if (missing.length)
    console.error(
      `spec-doc: no sources (${missing.length}) — JSDoc prose not taken: ${missing.join(", ")}`,
    );
  for (const m of unread) console.error(`spec-doc: ${m}`);
  for (const file of undescribed)
    console.error(
      `spec-doc: no description ${file} — why, the reason, the rejected options`,
    );
  for (const [name, file] of names)
    console.error(
      `spec-doc: warning: the name isn't a statement in the project language (${LANG}): «${name}» (${file})`,
    );
  for (const at of leftovers)
    console.error(
      `spec-doc: warning: ${at} isn't read — names aren't exceptions any more, delete it`,
    );
  for (const [file, to] of headers)
    console.error(
      `spec-doc: a file header doesn't go into the documentation — move it to ${to}: ${file}`,
    );
  for (const file of legacy) {
    const base = path.posix.basename(file);
    console.error(
      `spec-doc: the folder's main file is ${L.classify(file)[1]}${base.slice("rule".length)}, not ${base} — rename: ${file}`,
    );
  }
  for (const m of marks) console.error(`spec-doc: ${m}`);
  return (out.size ||
    headers.length ||
    legacy.length ||
    undescribed.length ||
    marks.length) &&
    values.strict
    ? 1
    : 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
