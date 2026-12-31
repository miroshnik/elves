/**
 * old-names — the names Elves changed and what each became: those with `spec` of what runs or checks tests (#1017) —
 * `spec` names only what reads or builds the spec (tests/standards/scripts/spec-names) — and the commands that weren't
 * called as their skill or did another thing than they said (#1018, tests/standards/scripts/skill-command). The
 * transition `oldNames` of the installer (TRANSITIONS in bin/elves.ts) — the whole module goes with it: `elves update`
 * rewrites a project's package.json, `.gitignore` and bunfig.toml by `renamed`, `elves check` names the other lines by
 * `oldIn`, and `github pr premerge` and `elves precommit`, newer than a project not updated yet, find its script by
 * `scriptIn`. The spec skill and the installer import it.
 */

/** package.json scripts: by the canon's names, any project has them. */
const SCRIPTS: Record<string, string> = {
  "test:spec": "test:standards",
  "spec:claims": "test:entry-points",
};
/** The package's commands: `elves <command>`, their files in `skills/spec/scripts/`, the marks in bunfig.toml. */
const COMMANDS: Record<string, string> = {
  "spec-red": "test-red",
  "spec-break": "test-break",
  "spec-shard": "test-shard",
  "spec-claims": "test-entry-points",
  "spec-run": "ci-last-green",
  "spec-lint": "lint-rules",
};
/** The reports, times and logs of the tests: a name's beginning (`.spec-report-1.xml`). */
const FILES: Record<string, string> = {
  ".spec-report": ".test-report",
  ".spec-timings": ".test-timings",
  ".spec-journal": ".test-journal",
  ".spec-claims": ".test-entry-points",
};
/** The variable with the entry-point log's directory. */
const ENV: Record<string, string> = { SPEC_JOURNAL: "TEST_JOURNAL" };
/** The skills' commands (#1018): with the words around them — `est` alone is a part of a word, a French word, a time zone. */
const SKILL_COMMANDS: Record<string, string> = {
  "wait-ci": "ci-wait",
  "est fact": "actuals fact",
  "est period": "actuals period",
  "est usage": "actuals usage",
  "elves:est": "elves:actuals",
  "skills/est/scripts/est": "skills/actuals/scripts/actuals",
  "task actualize": "epic refresh",
};
const ALL = { ...SCRIPTS, ...COMMANDS, ...FILES, ...ENV, ...SKILL_COMMANDS };

const any = (names: Record<string, string>) =>
  Object.keys(names).join("|").replaceAll(".", "\\.");
/**
 * An old name where it is Elves': a command — after `elves`, in the script's path or as a mark of bunfig.toml, not a
 * project's own `spec-run.ts`; a script — the whole name, not `test:spec:watch`; a file — not `.spec-reports/`;
 * `wait-ci` — in the skill's path, as a script without a path, with a mode or quoted in a document, not a project's own
 * CI job or `scripts/wait-ci.sh`.
 */
const OLD = new RegExp(
  [
    `(?<=\\belves[\\s\\\\]+|\\bspec/scripts/|^# )(?:${any(COMMANDS)})(?![\\w-])`,
    `(?<![\\w:./@-])(?:${any(SCRIPTS)})(?![\\w:-])`,
    `(?<![\\w-])(?:${any(FILES)})(?![a-z])`,
    `\\b(?:${any(ENV)})\\b`,
    "(?<=\\bci-wait/scripts/)wait-ci(?=\\.sh\\b)",
    "(?<![\\w./@-])wait-ci(?=\\.sh\\b|`|\\s+(?:pr|status|merged|run|issue)\\b)",
    "(?<![\\w:./@-])(?:est (?:fact|period|usage)|elves:est|task actualize)(?![\\w-])",
    "\\bskills/est/scripts/est(?=\\.ts\\b)",
  ].join("|"),
  "gm",
);
/** What a file with an old name has, for `git grep -E`: wider than OLD, which decides. */
export const OLD_PREFILTER = `(${any(ALL)})`;

/** An old name in a text: its line, from 1, and what it became. */
export interface OldName {
  line: number;
  from: string;
  to: string;
}

/** The old names in a text, in order. */
export const oldIn = (text: string): OldName[] =>
  [...text.matchAll(OLD)].map((m) => ({
    line: text.slice(0, m.index).split("\n").length,
    from: m[0],
    to: ALL[m[0]]!,
  }));

/** Is it a package.json script's old name — a common word in comments, unlike a file or a command. */
export const isScript = (name: string): boolean => name in SCRIPTS;

/** Is it a skill's command — the agent runs it by the project's documents too, unlike a test script or a report. */
export const isSkillCommand = (name: string): boolean => name in SKILL_COMMANDS;

/** The text with the new names; `keep` — the names that stay. */
export const renamed = (text: string, keep: readonly string[] = []): string =>
  text.replace(OLD, (name) => (keep.includes(name) ? name : ALL[name]!));

/** The old script names whose new name package.json has too: both stay, a rename would lose one of them. */
export const scriptClashes = (scripts: Record<string, unknown>): string[] =>
  Object.keys(SCRIPTS).filter(
    (name) => name in scripts && SCRIPTS[name]! in scripts,
  );

/**
 * The package.json script of a check by its new name: the project has it, or has the old one — not updated yet. By the
 * old name — the same: premerge asks bare main about the script its merge ran. None — undefined.
 */
export function scriptIn(
  scripts: Record<string, unknown>,
  name: string,
): string | undefined {
  const pair = Object.entries(SCRIPTS).find((p) => p.includes(name));
  return [name, ...(pair ?? [])].find((n) => scripts[n]);
}
