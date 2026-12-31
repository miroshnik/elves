/**
 * lint-plugin — the plugin `spec` for `bun lint`: the rules `spec/<id>` that the standards' fragments declare with
 * `restrict` (`lint-config.ts`). The project names it in `plugins` of `[lint]` in `bunfig.toml`
 * (`@miroshnik/elves/spec/lint-plugin`; `lint-rules --write` puts it there). The fragments are read from the project
 * root — the nearest directory up from cwd whose `bunfig.toml` names this plugin: `bun lint` finds that file from a
 * subdirectory too, and cwd stays the subdirectory.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { collectLint, SPEC_PLUGIN } from "./lint-config.ts";

function projectRoot(): string {
  const cwd = process.cwd();
  for (let d = cwd; ; d = path.dirname(d)) {
    const bunfig = path.join(d, "bunfig.toml");
    if (
      existsSync(bunfig) &&
      readFileSync(bunfig, "utf8").includes("lint-plugin")
    )
      return d;
    if (path.dirname(d) === d) return cwd;
  }
}

await collectLint(projectRoot());

export default SPEC_PLUGIN;
