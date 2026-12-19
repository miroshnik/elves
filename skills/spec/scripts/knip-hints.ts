/**
 * knip-hints — a knip reporter for the harness's `deadCode`: configuration hints (a redundant `ignore`, an `entry`
 * without matches, a redundant workspace) as a JSON line
 * `{ "configurationHints": [{ type, identifier, workspace, file? }] }`. knip's `json` reporter doesn't print them,
 * and `--treat-config-hints-as-errors` gives only an exit code — the hints themselves aren't visible.
 *
 *   bun --bun knip --reporter json --reporter node_modules/@miroshnik/elves/skills/spec/scripts/knip-hints.ts
 *
 * The second output line is its own: `deadCode` joins both. knip loads the reporter itself, so knip runs under Bun: Node
 * doesn't strip types in `node_modules` (tests/standards/exports/harness-load). The harness and a project's code take
 * the file path from the reporter (`file`) — a project's by the package's export `@miroshnik/elves/spec/knip-hints`
 * (#620).
 */
import path from "node:path";

/** A configuration hint as knip collected it. */
interface Hint {
  type: string;
  identifier: string | RegExp;
  workspaceName?: string;
  filePath?: string;
}

/**
 * Hints as knip collected them (`ReporterOptions.configurationHints`): an identifier may be a regex (an `ignore`
 * pattern), a file path is absolute; `--no-config-hints` — the project itself opted out of hints.
 */
function report(options: {
  cwd: string;
  configurationHints: Hint[];
  isDisableConfigHints?: boolean;
}): void {
  const hints = options.isDisableConfigHints
    ? []
    : options.configurationHints.map((h) => ({
        type: h.type,
        identifier:
          h.identifier instanceof RegExp
            ? h.identifier.source.replaceAll("\\/", "/")
            : h.identifier,
        workspace: h.workspaceName ?? ".",
        ...(h.filePath
          ? {
              file: path
                .relative(options.cwd, path.resolve(options.cwd, h.filePath))
                .split(path.sep)
                .join("/"),
            }
          : {}),
      }));
  process.stdout.write(JSON.stringify({ configurationHints: hints }) + "\n");
}

/** Path of the reporter file — for `knip --reporter`. */
report.file = import.meta.path;
export default report;
