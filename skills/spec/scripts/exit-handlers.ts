/**
 * exit-handlers — `process.on("exit")` in the code `bun test` runs (tests/capabilities/slot/leftovers): the runner calls
 * neither `exit` nor `beforeExit` handlers — green, red or interrupted — so a server such a handler stops, or a directory
 * it removes, stays after every run. `elves check` prints the findings.
 *
 * Only what runs in the runner's process: the files of `tests/` that import `bun:test`, the preloads of `bunfig.toml`
 * and what they import there. A server's script a test starts as a process, and Playwright's code, do get the event.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { commentsOf, stringSpans, TESTS } from "./speclib.ts";

/** A handler `bun test` never calls. */
export interface ExitHandler {
  file: string;
  line: number;
  event: string;
}

const CODE = /\.[cm]?[jt]sx?$/;
const HANDLER =
  /\bprocess\s*\.\s*(?:on|once|addListener|prependListener|prependOnceListener)\s*\(\s*["'`](exit|beforeExit)["'`]/g;
const IMPORT =
  /\bfrom\s*["']([^"']+)["']|\bimport\s*\(?\s*["']([^"']+)["']|\brequire\s*\(\s*["']([^"']+)["']/g;

/** A module's path without the extension and `/index`: how an import names it. */
const stem = (file: string) => file.replace(CODE, "").replace(/\/index$/, "");

/** The files of `files` an import of `from` may mean: relative — by its path, an alias — by the path's end. */
function targets(spec: string, from: string, files: string[]): string[] {
  if (spec.startsWith(".")) {
    const to = stem(path.posix.join(path.posix.dirname(from), spec));
    return files.filter((f) => stem(f) === to);
  }
  const tail = stem(spec.slice(spec.indexOf("/") + 1));
  return spec.includes("/") && !spec.startsWith("node:")
    ? files.filter((f) => stem(f) === tail || stem(f).endsWith(`/${tail}`))
    : [];
}

/** The `[test].preload` files of the project's bunfig.toml. */
function preloads(root: string): string[] {
  try {
    const bunfig = Bun.TOML.parse(
      readFileSync(path.join(root, "bunfig.toml"), "utf8"),
    ) as { test?: { preload?: string | string[] } };
    return [bunfig.test?.preload ?? []]
      .flat()
      .map((f) => path.posix.normalize(f));
  } catch {
    return []; // no bunfig.toml, or Bun itself will say it's broken
  }
}

/** The exit handlers in the code of `tests/` that `bun test` runs, by file and line. */
export function exitHandlers(root: string): ExitHandler[] {
  let files: string[];
  try {
    files = readdirSync(path.join(root, TESTS), {
      recursive: true,
      encoding: "utf8",
    })
      .map((f) => `${TESTS}/${f.split(path.sep).join("/")}`)
      .filter((f) => CODE.test(f) && !f.includes("/node_modules/"))
      .sort();
  } catch {
    return []; // no tests
  }
  const texts = new Map<string, string>();
  const textOf = (f: string) => {
    let text = texts.get(f);
    if (text === undefined)
      texts.set(f, (text = readFileSync(path.join(root, f), "utf8")));
    return text;
  };
  const found = files.flatMap((file) => {
    const text = textOf(file);
    const hits = [...text.matchAll(HANDLER)];
    if (!hits.length) return [];
    // a comment or a fixture in a string isn't a handler; a file that can't be parsed doesn't run either
    let prose: [number, number][];
    try {
      prose = [
        ...stringSpans(text, file),
        ...commentsOf(text, file).map(([at, c]): [number, number] => [
          at,
          at + c.length,
        ]),
      ];
    } catch {
      return [];
    }
    return hits
      .filter((m) => !prose.some(([a, b]) => a <= m.index && m.index < b))
      .map((m) => ({
        file,
        line: text.slice(0, m.index).split("\n").length,
        event: m[1]!,
      }));
  });
  if (!found.length) return [];
  // what the runner loads: from the files with bun:test and the preloads along the imports
  const loaded = new Set([
    ...files.filter((f) => /["']bun:test["']/.test(textOf(f))),
    ...preloads(root).filter((f) => files.includes(f)),
  ]);
  for (const f of loaded)
    for (const m of textOf(f).matchAll(IMPORT))
      for (const t of targets((m[1] ?? m[2] ?? m[3])!, f, files)) loaded.add(t);
  return found.filter((h) => loaded.has(h.file));
}
