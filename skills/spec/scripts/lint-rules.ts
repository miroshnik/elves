#!/usr/bin/env bun
/**
 * lint-rules — the standards' lint rules in `bunfig.toml`: `[lint]` is assembled from the fragments `eslint.ts` and
 * `<section>.eslint.ts` in `tests/` (`lint-config.ts`), so that `bun lint` applies them on top of Bun's
 * default rules. Without flags it only compares, by values — `bun fmt` may lay the section out its way; the same
 * comparison in the project's tests is the harness's `lintRules`.
 *
 *   bun lint-rules.ts [--write] [--root <directory>]
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { lintProblems, lintSection } from "./lint-config.ts";

const USAGE = "lint-rules [--write] [--root <directory>]";
/** `--help`, `-h` (tests/standards/scripts/cli-help): the synopsis, what it does and examples; `elves` prints it under its name. */
export const HELP = `${USAGE}

Checks that the [lint] section of bunfig.toml matches the lint rules kept next to the project's standards.
The rules are the fragments eslint.ts and <section>.eslint.ts in tests/. Values are compared, not the text, so bun fmt may
format the file.

  --write   Writes the section from the fragments and leaves the rest of the file as it is.

Exit codes: 0 — they match, 1 — they differ, or another lint config next to bunfig.toml overrides it, 2 — a wrong call.

Examples:
  lint-rules --write
  lint-rules`;

export async function main(argv: string[]): Promise<number> {
  let v;
  try {
    v = parseArgs({
      args: argv,
      options: {
        write: { type: "boolean" },
        root: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
  } catch (e) {
    console.error(`lint-rules: ${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (v.help) {
    console.log(HELP);
    return 0;
  }
  const root = path.resolve(v.root ?? ".");
  try {
    if (v.write)
      writeFileSync(path.join(root, "bunfig.toml"), await lintSection(root));
    const problems = await lintProblems(root);
    for (const p of problems) console.error(`lint-rules: ✗ ${p}`);
    if (!problems.length)
      console.error("lint-rules: [lint] of bunfig.toml matches the fragments");
    return problems.length ? 1 : 0;
  } catch (e) {
    console.error(`lint-rules: ${(e as Error).message}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
