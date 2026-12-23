#!/bin/sh
//usr/bin/env >/dev/null; exec bun --no-env-file "$0" "$@"
/**
 * elves — installs the flow: the shared rules, references and all Elves skills into a project or onto the machine;
 * checks whether an install has fallen behind the latest Elves release, updates it and cuts a release.
 *
 *   bunx @miroshnik/elves install                      — into the project: the git root (or the current directory)
 *   bunx @miroshnik/elves install -g                   — machine-wide: the canon and the Elves plugin
 *   elves <command>                                    — in the agent's Bash: the plugin's `bin/elves`, the installed Elves
 *   bun <Elves clone>/bin/elves.ts install -g --link   — from a clone: symlinks to the clone, edits show at once
 *   bunx @miroshnik/elves check [-g]                   — is the install behind: 0 — no, 1 — yes, 2 — can't tell
 *   bunx @miroshnik/elves update [-g]                  — bring the install up to date
 *   bunx github:miroshnik/elves <command>              — the fallback: the launcher from main (`toRelease`)
 *   bun <Elves clone>/bin/elves.ts release             — cut a release: a tag and the list of flow changes
 *   bun <Elves checkout>/bin/elves.ts pack <tag>       — CI on the release tag: the npm package @miroshnik/elves
 *   bun --no-env-file node_modules/.bin/elves spec-doc … — a project's package: the skills' scripts at its version
 *   elves slot --for <PID>                             — the machine queue's shim .agents/slot.sh in a project
 *   bun --no-env-file node_modules/.bin/elves precommit — the checks before a commit in one call, the spec skill
 *   bun --no-env-file node_modules/.bin/elves task-env up — a project's scripts and tests: the task's stack, task-env
 *
 * The shebang goes through `sh`: the second line — `exec bun --no-env-file` for sh, a string and a comment for TypeScript
 * — starts Bun without the project's env files however the bin is called (`elves`, `node_modules/.bin/elves`, a
 * package.json script, bunx), and `elves slot '<command>'` doesn't pass their keys on to the command; not `#!/usr/bin/env
 * -S bun --no-env-file` — `env -S` isn't everywhere (busybox) (tests/standards/scripts/no-env-file, #592).
 *
 * On the machine (`-g`, #557) the installed Elves is the Elves plugin `~/.claude/skills/elves` (PLUGIN, #860, #957) —
 * a copy of the release or, with `--link`, a symlink to the clone: the canon (AGENTS.md, claude/CLAUDE.md, docs/*.md),
 * the skills `elves:<name>`, the hooks of `hooks/hooks.json` (SessionStart, PreToolUse) and the executor agent. Claude
 * Code loads it in place as `elves@skills-dir`, and the canon — by the rules `~/.claude/rules/elves*.md`, links into it:
 * without the external-imports dialog in every project of the machine, a reference with `paths:` when the agent works
 * with a matching file (`pathRules`, #846). Elves is for Claude Code (#848): nothing is put for another agent. A
 * project is thin (#552): no copy of the flow, the repository holds only `@miroshnik/elves` in devDependencies
 * (PACKAGE: the project's version of the harness and the skills' scripts for its tests and CI), the manifest, the
 * machine queue's shim `.agents/slot.sh`, `.worktreeinclude` and, without auto, the ask rules in `.claude/settings.json` (`askRules`, #840);
 * updating the project is bumping the package version — a few lines in the branch of the current task. Claude Code
 * cloud sessions are outside the flow (#837): every command refuses there (CLOUD_REFUSAL), and the cloud session's
 * hook a previous version put into a project's `.claude/settings.json` goes (`oldCloudHook`).
 * `.agents/elves.json` — in the machine's copy the SHA and the release tag it was installed from (a `--link` clone is
 * known by the link itself, `machineInstall`);
 * in a project — only `auto`: whether the agent runs a task entirely by itself — answers to questions by
 * recommendation, commit, push, fixing CI and merging its own PR on green checks (AGENTS.md, "What I do without asking
 * and what needs a yes"), `language` — the language the agent works in in the project: dialog, tasks, prompts,
 * documents (AGENTS.md, "Language"; the flow is written in English), `env` — the task stack settings of the
 * task-env skill, and `batch` — the dispatcher's batches (epic #645). `install` in a project sets auto and language — by a question in the terminal or by
 * the flags `--auto` / `--no-auto` and `--lang <code>`; by default auto is "no", the language is `en`, without a
 * terminal and a flag — the previous value, `update` keeps it. With auto `install` suggests the Claude Code permission rule for the merge
 * (MERGE_HINT) — it doesn't change the machine's settings; nor do the machine's prompt cache TTL and transcript cleanup
 * lines of `check -g`, `install -g` and `update -g` (`cacheTtlLines`, `cleanupLines`) — they name the owner's command. The flow isn't installed into an Elves clone (the canon is
 * at its root): `install` writes a single manifest there, with `auto` and `language`, `env` and `batch` carried over as
 * in a project; `check` there compares nothing but a batch clone's CI (`batchCi`).
 * The project's flow files are committed — the ones the project's git ignores (`.agents/`) the install un-ignores with
 * exceptions in an Elves block at the end of `.gitignore`, `check` reports them as a mismatch (`gitignoreFlow`); the
 * manifest outside git (`manifestGit`) and missing next to the package — `❌` too, `update` refuses then (#681): the
 * project language is unknown, the github skill refuses to write names. A project's compose file `check` holds to the
 * task isolation rules with the task-env skill's command (`composeCheck`): a violation is a mismatch too, `update` doesn't fix it; so is a
 * project with standards or architecture without a `test:spec` script — `check` names the lines (`specScript`); a
 * `test` that runs them a second time next to `test:spec` — an `○` line with `test` without them; a project with
 * batches whose CI runs on a PR into a batch branch — a mismatch, `❌` lines (`batchCi`); a project not on Bun — the
 * `packageManager` field or a lockfile of another manager — or with Vitest or Jest in its dependencies — `❌` lines too,
 * and `install` refuses a project not on Bun before any change (`bunStack`, epic #906); so is a dependency a Bun
 * built-in replaces, by the table of the reference docs/bun.md (`bunBuiltins`); and a package with `@playwright/test` not `"type": "module"` or with a script that runs `playwright test` not under `bun --bun`
 * (`playwrightUnderNode`, #917). The project's checks — the `package.json` scripts `lint`, `typecheck`, `test`, `test:*` — the install wraps in the
 * machine queue, the slot skill (`packageScripts`); if such a script calls turbo and turbo.json doesn't pass the queue
 * variables to tasks, it warns with a ready-made line (`turboEnv`).
 *
 * A copy on the machine without `--link` and a project's package version follow Elves releases — tags vYYYY.MM.DD — not
 * main: the bunx package from main is only a launcher — it finds the latest release and restarts from it by SHA
 * (`toRelease`); the project gets the release's npm version (`ownVersion`). The npm package is a release itself — its
 * version (`npmRelease`): `install` from it installs that release without the network, `check` and `update` restart
 * from the latest release's npm package.
 * `check` is the same install as a dry run: the release package lists what it would change. A machine with `--link`
 * is different: the clone is compared with `origin/main` after `git fetch`, `update` does `git pull --ff-only` and
 * re-creates the links with the code of the updated clone.
 * `update` says what changed — the agent tells the user: a copy and a project — every release after the installed one
 * (a project — after its package version), newest first, with the list of changes its GitHub Release has (one
 * function, `changeItems`, builds both); a `--link` clone — the flow commits it pulled. It goes from UPDATE_FLOOR on:
 * an older install is refused with the `install` that puts the flow anew, and what a release newer than the floor
 * left the installer still takes away — TRANSITIONS.
 *
 * TypeScript under Bun, like the skills' scripts: bunx runs the package's bin by its shebang, and Bun strips types in
 * node_modules too — so the installer imports the skills' values (the language module, the task-env compose files and
 * proxy name) instead of holding copies. No dependencies, only node: APIs.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isatty } from "node:tty";
import { fileURLToPath } from "node:url";

import {
  readyCommand,
  sandboxLine,
  sandboxRefusal,
} from "../skills/github/scripts/command.ts";
import { packageManager, specRoots } from "../skills/github/scripts/github.ts";
import locale from "../skills/github/scripts/locale.ts";
import { exitHandlers } from "../skills/spec/scripts/exit-handlers.ts";
import {
  PACKAGE_BUNX,
  PACKAGE_RUN,
} from "../skills/spec/scripts/package-run.ts";
import { named, processes } from "../skills/slot/scripts/leftovers.ts";
import { machineCapacity } from "../skills/slot/scripts/slot.ts";
import {
  COMPOSE_FILES,
  proxyName,
} from "../skills/task-env/scripts/task-env.ts";

const SRC = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const SOURCE = "miroshnik/elves";
/**
 * The npm package: a project gets it in devDependencies — the harness and the skills' scripts at the project's version
 * (`SCRIPTS`, `exports` of package.json); its version is the release tag (`npmVersion`), CI publishes it on the tag.
 */
const PACKAGE = "@miroshnik/elves";
/**
 * The command the output names — and the canon, the shim and the `.gitignore` block with it: the
 * npm package through bunx, then the subcommand (#559). The package is a release itself (`npmRelease`), `check` and
 * `update` from it go by the latest release. `bunx github:${SOURCE}` — the launcher from main (`toRelease`) — is the
 * fallback.
 */
const RUN = `bunx ${PACKAGE}`;

/** The install's manifest: `.agents/elves.json`. */
const MANIFEST = ".agents/elves.json";
/**
 * Elves on the machine — the plugin (#860) and the canon in one directory, a copy of the release or, with `--link`, a
 * symlink to the clone: Claude Code loads a directory with `.claude-plugin/plugin.json` in `~/.claude/skills/<name>/` —
 * a symlink too — as the skills-directory plugin `elves@skills-dir`, in place: no marketplace, no copy in its cache,
 * no trust prompt, and the path stays the same from release to release (a marketplace plugin's `${CLAUDE_PLUGIN_ROOT}`
 * changes with each version and would break the owner's rules and printed commands, #849). It gives the skills
 * `elves:<name>` of `skills/`, the hooks of `hooks/hooks.json` — SessionStart: `check --hook` and the agent's Bash
 * environment; PreToolUse: the guard, one handler per bypass of `BYPASSES` with its `if` — the executor agent
 * `elves:executor` of `agents/` and `bin/` at the end of the Bash tool's PATH: its `bin/elves` is the agent's `elves`
 * command (#958) — this installer of the installed Elves, no shim on the terminal's PATH (`oldCommand`).
 */
const PLUGIN = ".claude/skills/elves";
/** Where a previous version kept the machine's copy or the link to the clone (`oldAgentsDir`). */
const OLD_CANON = ".agents/elves";
/** Claude Code's rules: symlinks to the canon's AGENTS.md and claude/CLAUDE.md; references with `paths:` — `ruleOf`. */
const RULES = {
  agents: ".claude/rules/elves.md",
  claude: ".claude/rules/elves-claude.md",
};
/** The personal configuration directory, from the home directory (tests/standards/scripts/config-dir). */
const CONFIG = ".config/elves";

/** The plugin's manifest: without it Claude Code doesn't load the directory as a plugin. */
const PLUGIN_MANIFEST = ".claude-plugin/plugin.json";
/** The plugin's directories besides `skills/`: the machine's copy holds them, `bin/` — the hooks' commands and the agent's `elves`. */
const PLUGIN_DIRS = [".claude-plugin", "hooks", "agents", "bin"];
/** What the install and a dry run say about the plugin. */
const PLUGIN_NOTE =
  "the Elves plugin: the skills elves:<name>, the SessionStart hook (the flow check and the agent's Bash environment), the PreToolUse guard and the executor agent";

/**
 * The hooks a previous version put into `~/.claude/settings.json` — the plugin runs them now, from its
 * `hooks/hooks.json`: both in place — each runs twice. Known by the command: SessionStart — the flow check through
 * bunx (`github:miroshnik/elves check --hook`), PreToolUse — the machine's github script with `hook guard`.
 */
const OLD_HOOKS: Record<string, (command: string) => boolean> = {
  SessionStart: (c) => c.includes(`${SOURCE} check --hook`),
  PreToolUse: (c) =>
    /\/skills\/github\/scripts\/github\.ts'? hook guard$/.test(c),
};
/** What the install and a dry run say about the hooks of a previous version (`oldHooks`). */
const OLD_HOOKS_NOTE =
  "the SessionStart and PreToolUse hooks of a previous version: the Elves plugin runs them from its hooks/hooks.json, otherwise they run twice";

/** Flow files in the clone: what `install` installs from it (a git pathspec) — the canon, the skills and the plugin. */
const FLOW = [
  "AGENTS.md",
  "claude/CLAUDE.md",
  ":(glob)docs/*.md",
  "skills",
  ...PLUGIN_DIRS,
];
/** What makes a release necessary: the flow, the installer with it (`bin`) — projects get its code from the release too. */
const RELEASED = FLOW;
/** Release tag: vYYYY.MM.DD, a same-day patch — vYYYY.MM.DD.N. */
const RELEASE_TAG = /^v(\d{4})\.(\d{2})\.(\d{2})(?:\.([1-9]\d*))?$/;
/** Elves releases on GitHub: a release's page is `${RELEASES}/tag/<tag>`. */
const RELEASES = `https://github.com/${SOURCE}/releases`;
/**
 * The oldest release `update` goes from — npm 2026.1105.1: no install anywhere is older, and the installer doesn't
 * know the layouts before it. An older install is refused (`belowFloor`) with the `install` that puts the flow anew.
 */
export const UPDATE_FLOOR = "v2026.11.05.1";
/**
 * The transitions — what a release before the named one left in a project or on the machine and `install`, `update`
 * and `check` still know and take away, by the name of the code that does it. A transition lives while its release is
 * newer than UPDATE_FLOOR; the floor is raised together with removing the next one — its code, its tests and its line
 * in tests/capabilities/elves/update.md, which a test holds equal to this registry.
 */
export const TRANSITIONS = {
  oldCloudHook: "v2026.11.17",
  oldSkillLinks: "v2026.11.17",
  oldHooks: "v2026.11.17",
  SLOT_STRING: "v2026.11.26",
  oldCommand: "v2026.12.19",
  oldAgentsDir: "v2026.12.19",
  oldAgentsBlock: "v2026.12.19",
};
/** Lines of the change list in `check` output — beyond that, "… and N more". */
const MAX_LINES = 20;
/** The compose file check — a command of the task-env skill, from the package `check` runs from. */
const TASK_ENV_SCRIPT = "skills/task-env/scripts/task-env.ts";
const TASK_ENV = path.join(SRC, TASK_ENV_SCRIPT);
/** bun start and `docker compose config` take a fraction of a second; the hook has 60 s for everything. */
const TASK_ENV_TIMEOUT = 30_000;

/**
 * Help — `--help` or `-h` anywhere in the arguments (tests/standards/scripts/cli-help): a command's synopsis (the first
 * paragraph), what it does and examples; `elves --help` — the synopses of all. Answered before the launcher goes to the
 * release (`toRelease`) — by the launcher's own version: no network, at the cost of lagging behind a newer release. The
 * dispatcher takes only the commands from here (their flags — `FLAGS`) and the skills' scripts (`SCRIPTS`).
 */
const HELP: Record<string, string> = {
  install: `elves install [--auto | --no-auto] [--lang <code>]
elves install -g [--link]

Puts the latest Elves release into the project or, with -g, onto the machine. What previous versions left goes; your own
settings, hooks, skills and text stay. Exit code: 0 — installed, 2 — refused, with the reason.

Into the project — files to commit with it, no copy of the flow:
  package.json            ${PACKAGE} in devDependencies at the release's exact version (bun install runs, the lockfile
                          changes); the checks lint, typecheck, test and test:* go through the machine queue
  .agents/elves.json      auto, language; the project's own env (task-env) and batch (github task queue) are kept
  .agents/slot.sh         the queue's shim those checks source
  .worktreeinclude        .env*.local — Claude Code copies them into a new worktree
  .claude/settings.json   without auto — permissions.ask for commit, push and merge
  .gitignore              exceptions for these files if git ignores them
--auto, --no-auto — whether the agent does tasks entirely by itself: answers by recommendation, commits, pushes, fixes CI,
merges on green checks. --lang — the project language of its dialog, tasks and documents, a BCP 47 code (ru, en, pt-BR).
Without a flag a terminal asks, otherwise the previous answer stays; first time — no auto, en. The merge with auto also
needs the owner's rule for Claude Code, which the install prints. In an Elves clone only the manifest is written.

-g — the Elves plugin in ~/.claude/skills/elves: skills elves:<name>, hooks, the agent elves:executor and the elves
command for the agent's Bash; links to the canon and to the references with paths: — ~/.claude/rules/elves*.md. --link,
from an Elves clone — a link to the clone instead of a copy: edits show up at once. ELVES_PRIVATE=<path> — makes
~/.config/elves, the skills' personal configuration, a link to that directory. ~/.claude/settings.json isn't edited:
a setting worth changing is printed as the owner's command.

Examples:
  elves install --auto --lang en
  elves install -g`,
  check: `elves check [-g]
elves check --hook

Compares the project or, with -g, the machine with the latest release — a --link clone with origin/main — and changes
nothing. Exit code: 0 — up to date, 1 — behind or a ❌ line, 2 — can't check.

In a project ❌ is also: not on Bun or packageManager below engines of Elves, a package Bun's built-in replaces, Playwright under Node (docs/bun.md); flow files
missing, ignored or not in git; standards or architecture without a test:spec script; process.on("exit") in tests; a compose file against the rules of
task-env check; with "batch": true — a workflow that runs on PRs into batch branches. Printed without changing the code: the
mode and the language; ○ — not checked, or a test that repeats test:spec; ! — turbo.json that hides the queue's variables.
On the machine 1 is also: Bun below the same engines, the plugin isn't loaded, or files of a previous version are left. Without changing the code:
the machine: line (slots, executors), the *.localhost proxy with its start command, processes left from removed spec-red
copies with the command that stops them, the agent's Bash environment if it isn't set up, and the owner's commands for the prompt cache TTL (docs/prompt-cache.md) and cleanupPeriodDays.
--hook — both at once for the plugin's SessionStart hook: always code 0, errors go to the output; also sets up the agent's
Bash — zsh options and timeout.

Examples:
  elves check
  elves check -g`,
  update: `elves update [-g]

Brings the project or, with -g, the machine to the latest release, as install does, keeping the mode and the language;
a --link clone — git pull --ff-only. Prints the changes of every release passed, newest first, and for a project the
git add of what to commit in the current task's branch. Exit code: 0 — updated, 1 — the clone has edits or isn't on
main, 2 — refused, with the command to run instead: an install older than ${UPDATE_FLOOR}, a project without its manifest.

Examples:
  elves update
  elves update -g`,
  release: `elves release [--dry-run]

From an Elves clone, the owner's step: a date tag (UTC) vYYYY.MM.DD[.N] on origin/main and its GitHub Release with the flow
changes since the last one; CI then publishes it to npm. --dry-run — only show them. Exit code: 0 — released, 1 — nothing
to release, 2 — not a clone, or git or gh failed.

Examples:
  elves release --dry-run`,
  pack: `elves pack <tag>

Called by CI on a release tag, before npm publish: writes the tag's version (vYYYY.MM.DD.N → YYYY.MMDD.N) into
package.json and .claude-plugin/plugin.json, and the commit into gitHead. Exit code: 0 — written, 2 — not a release tag
or not an Elves checkout, nothing changes.

Examples:
  elves pack v2026.10.15.1`,
};

/**
 * The skills' scripts a project runs at its own Elves version — the package in its devDependencies: `elves spec-doc …`
 * from `node_modules/.bin` runs the script's `main` from this package with the same arguments, in this process; the
 * project's paths (`.agents/elves.json`, `tests/`, the reports) come from the current directory and its git root, as
 * with `bun <skill>/scripts/<script>.ts`. No release launcher (`toRelease`): the version
 * is the project's. Help — the script's own `HELP` under the elves name; `--help` counts where the script reads it: a
 * spec script and task-env — before `--`, slot — only as the first argument (the rest is its command). A script module
 * runs its `main` itself only as the entry point (`import.meta.main`). task-env — so that a project's scripts and tests
 * (bringing the stack up before the dev server, the e2e wrapper, the compose isolation test) call it at the project's
 * version without a path into a skill directory, which breaks when the package isn't hoisted to the root
 * `node_modules` (#620).
 */
const SCRIPTS: Record<string, { file: string; helpFirst?: boolean }> = {
  ...Object.fromEntries(
    [
      "spec-doc",
      "spec-diff",
      "spec-run",
      "spec-shard",
      "spec-claims",
      "spec-break",
      "spec-red",
      "spec-lint",
    ].map((name) => [name, { file: `skills/spec/scripts/${name}.ts` }]),
  ),
  precommit: { file: "skills/spec/scripts/precommit.ts" },
  slot: { file: "skills/slot/scripts/slot.ts", helpFirst: true },
  "task-env": { file: "skills/task-env/scripts/task-env.ts" },
};

/**
 * A script of SCRIPTS: its help and its entry point. A script with commands (task-env) — its help is a table by
 * command and an overview of them all.
 */
interface Script {
  HELP: string | Record<string, string>;
  OVERVIEW?: string;
  main: (argv: string[]) => number | Promise<number>;
}

const loadScript = (cmd: string): Promise<Script> =>
  import(path.join(SRC, SCRIPTS[cmd]!.file));

/** A script's help the arguments ask for: the text; with commands — of the command they start with, otherwise the overview. */
function helpText(s: Script, args: string[]): string {
  if (typeof s.HELP === "string") return s.HELP;
  const table = s.HELP;
  const command = Object.keys(table).find((c) =>
    `${args.join(" ")} `.startsWith(`${c} `),
  );
  return command ? table[command]! : (s.OVERVIEW ?? "");
}

/** The synopses of a script for the `elves --help` overview: the first paragraph of its help, of each command's for a table. */
const synopses = (s: Script) =>
  (typeof s.HELP === "string" ? [s.HELP] : Object.values(s.HELP)).map(
    (h) => h.split("\n\n")[0]!,
  );

/**
 * A script's help under the elves name: its synopsis and example lines start with the package's script in the project
 * (`PACKAGE_RUN <command>`) — the agent copies an example as is: the form of package.json and CI and the project's
 * version, while bare `elves` in the agent's shell is the machine's plugin (`bin/elves`), at the machine's version
 * (tests/standards/scripts/no-env-file).
 */
const underElves = (cmd: string, text: string) =>
  text
    .replace(new RegExp(`^( *)${cmd}(?= |$)`, "gm"), `$1${PACKAGE_RUN} ${cmd}`)
    .trimEnd();

/** `elves <script> …`: the script's help or its `main` with the arguments; the exit code is the script's. */
async function runScript(cmd: string, args: string[]): Promise<number> {
  const options = SCRIPTS[cmd]!.helpFirst
    ? args.slice(0, 1)
    : args.includes("--")
      ? args.slice(0, args.indexOf("--"))
      : args;
  const script = await loadScript(cmd);
  if (options.some((a) => a === "--help" || a === "-h"))
    return (note(underElves(cmd, helpText(script, options))), 0);
  return script.main(args);
}

/** `elves --help`: the synopsis of each command, the scripts' too, and how to run it. */
async function overview() {
  const synopsis = (h: string) => h.split("\n\n")[0]!.replace(/^/gm, "  ");
  const scripts = await Promise.all(
    Object.keys(SCRIPTS).map(async (cmd) =>
      synopses(await loadScript(cmd)).map((h) => underElves(cmd, h)),
    ),
  );
  return [
    "elves — the rules and skills of the Elves flow: install, check, update, release, pack; skill scripts at a project's version",
    "",
    ...Object.values(HELP).map(synopsis),
    ...scripts.flat().map(synopsis),
    "",
    "elves <command> --help — the command's details and examples",
    `Run: ${RUN} <command>; in a project with ${PACKAGE} in devDependencies — ${PACKAGE_RUN} <command>`,
    "A Claude Code cloud session (CLAUDE_CODE_REMOTE=true) — every command refuses with one line, code 2: the flow runs in a local session",
  ].join("\n");
}

/** The help the arguments ask for (`--help`, `-h`): of the command they start with, otherwise the overview; none — undefined. */
async function helpOf(argv: string[]): Promise<string | undefined> {
  if (!argv.some((a) => a === "--help" || a === "-h")) return undefined;
  const words = `${argv.join(" ")} `;
  const cmd = Object.keys(HELP).find((c) => words.startsWith(`${c} `));
  return cmd ? HELP[cmd] : overview();
}

/**
 * Dry run (`check`): instead of writing to disk the install collects here what it would change, the flow files the
 * project's git ignores (`❌`, the note has the rule, manual — an exception can't un-ignore it), and warnings about
 * project settings the install doesn't touch (`!`, the note says what to fix); null — it writes.
 */
interface Change {
  op: "+" | "-" | "~" | "❌" | "!";
  path: string;
  note?: string;
  manual?: boolean;
}
let dry: Change[] | null = null;

/** The release tag the install runs from (`toRelease`); null — not a release: a clone or no releases yet. */
let release: string | null = null;

const note = (s: string) => dry || process.stdout.write(s + "\n");
const warn = (s: string) => dry || process.stderr.write("!! " + s + "\n");
/** A mismatch the install didn't fix. */
const fail = (s: string) => dry || process.stderr.write("❌ " + s + "\n");

/**
 * What the install would change: `+` will appear, `-` will be removed, `~` will change, `❌` — git ignores a flow
 * file, `!` — a warning (not falling behind: update won't fix it); a directory ends with `/`.
 */
const change = (
  op: Change["op"],
  p: string,
  extra: { note?: string; manual?: boolean } = {},
) => dry?.push({ op, path: p, ...extra });

/** Paths from the project root the install wrote or removed: `update` names them for the commit. */
const touched: string[] = [];
const touch = (rel: string) => void touched.push(rel);

function lstat(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function samePath(a: string, b: string) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** git in directory dir; an error throws. */
function git(dir: string, ...args: string[]) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** The first stderr line of a failed command. */
function reason(e: unknown) {
  const err = e as { stderr?: string | Buffer; message?: string };
  return (
    (String(err.stderr ?? "").trim() || String(err.message)).split("\n")[0] ??
    ""
  );
}

const short = (sha: string | null | undefined) =>
  sha ? sha.slice(0, 7) : null;

/**
 * The Elves SHA the install runs from: for a clone — HEAD; for the bunx package — the SHA of the spec bunx installed it
 * by, `github:miroshnik/elves#<sha>` in the package.json of the bunx directory next to node_modules (bunx unpacks the
 * package from GitHub without `.git`, its `.bun-tag` holds only 7 characters of the SHA). The package under its scope
 * (`node_modules/@miroshnik/elves`) — the spec under the full name. The package from main — no SHA in the spec — null:
 * it is only a launcher (`toRelease`). The npm package (`npmRelease`) — the commit `pack` wrote into its `gitHead`: its
 * spec is a version, `npm i -g` has no package.json above it at all.
 */
function sourceSha(src: string) {
  if (existsSync(path.join(src, ".git"))) {
    try {
      return git(src, "rev-parse", "HEAD");
    } catch {
      return null;
    }
  }
  if (npmRelease(src)) {
    const head: unknown = ownPackage(src).gitHead;
    return typeof head === "string" && /^[0-9a-f]{40}$/.test(head)
      ? head
      : null;
  }
  const scope = path.basename(path.dirname(src)).startsWith("@")
    ? path.basename(path.dirname(src))
    : null;
  const nm = scope ? path.dirname(path.dirname(src)) : path.dirname(src);
  if (path.basename(nm) !== "node_modules") return null;
  const name = scope ? `${scope}/${path.basename(src)}` : path.basename(src);
  try {
    const spec: unknown = JSON.parse(
      readFileSync(path.join(nm, "..", "package.json"), "utf8"),
    ).dependencies?.[name];
    return /#([0-9a-f]{40})$/.exec(String(spec ?? ""))?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The package's own package.json; unreadable — empty. */
function ownPackage(src: string): {
  name?: unknown;
  version?: unknown;
  gitHead?: unknown;
} {
  try {
    return (
      JSON.parse(readFileSync(path.join(src, "package.json"), "utf8")) ?? {}
    );
  } catch {
    return {};
  }
}

/**
 * The release of the npm package — `npm i -g`, `bun add -g`, a project's devDependencies: the package is a release
 * itself, its version is the release tag (`npmVersion` back, `releaseTag`). A clone, a package from GitHub (the
 * repository's version 0.0.0 — `pack` sets the release version only in CI) — null.
 */
function npmRelease(src: string): string | null {
  if (existsSync(path.join(src, ".git"))) return null;
  const { name, version } = ownPackage(src);
  return name === PACKAGE && typeof version === "string"
    ? releaseTag(version)
    : null;
}

/**
 * The release tag of an npm version — `npmVersion` back: YYYY.MMDD.N → vYYYY.MM.DD.N, .0 — without a patch; not a
 * release version — null.
 */
function releaseTag(version: string): string | null {
  const m = /^(\d{4})\.(\d{3,4})\.(\d+)$/.exec(version);
  if (!m) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  const md = Number(m[2]);
  const tag = `v${m[1]}.${pad(Math.floor(md / 100))}.${pad(md % 100)}${m[3] === "0" ? "" : `.${m[3]}`}`;
  return npmVersion(tag) === version ? tag : null;
}

/** Release tags in order: by date, then by patch number; negative — a is older. */
function compareTags(a: string, b: string) {
  const key = (tag: string) =>
    (RELEASE_TAG.exec(tag) ?? []).slice(1).map((n) => Number(n ?? 0));
  const [ka, kb] = [key(a), key(b)];
  return ka.reduce((r, n, i) => r || n - (kb[i] ?? 0), 0);
}

const lsRemote = (args: string[], cwd?: string) =>
  execFileSync("git", ["ls-remote", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });

/**
 * Elves releases in ascending order — RELEASE_TAG tags from `git ls-remote --tags remote` (by date, then by patch
 * number); for an annotated tag — the commit SHA, not the tag object's. Other tags don't count. A git error throws.
 * @param remote a URL or a remote name in cwd
 */
function releases(
  remote: string,
  cwd?: string,
): { tag: string; sha: string }[] {
  const tags = new Map<string, string>();
  for (const line of lsRemote(["--tags", remote], cwd).split("\n")) {
    const [sha, ref = ""] = line.split("\t");
    const m = /^refs\/tags\/([^^]+)(\^\{\})?$/.exec(ref);
    // `tag^{}` comes after the tag: the annotated tag's commit
    if (sha && m?.[1] && RELEASE_TAG.test(m[1]) && (m[2] || !tags.has(m[1])))
      tags.set(m[1], sha);
  }
  return [...tags]
    .map(([tag, sha]) => ({ tag, sha }))
    .sort((a, b) => compareTags(a.tag, b.tag));
}

/** The commit of the remote's HEAD — main; an empty repository — null. A git error throws. */
function mainHead(remote: string) {
  return lsRemote([remote, "HEAD"]).split("\t")[0]?.trim() || null;
}

/** The mark of a process the launcher restarted (`toRelease`). */
const LAUNCHED = "ELVES_LAUNCHED";

/** Where releases and their history come from: ELVES_REPO (a mirror, tests) or GitHub. */
const repoUrl = () =>
  process.env.ELVES_REPO || `https://github.com/${SOURCE}.git`;

/**
 * A copy follows Elves releases, not main. bunx installs a package by its spec once and then runs it from its cache
 * without the network: the package from main (`bunx github:miroshnik/elves`) stays as old as its first run. So it is
 * only a launcher: it finds the latest release and restarts from it by the full SHA — a SHA doesn't change, the cache
 * doesn't harm it; no releases yet — by the SHA of main's head. A package installed by a SHA (`sourceSha`: the restart
 * or the user's own pin) works itself; ELVES_RELEASE — the tag the launcher restarted to. A clone installs itself as
 * is. Tags come from ELVES_REPO (a mirror, tests) or GitHub.
 * The npm package is a release itself (`npmRelease`): from it `install` installs its own version — no launcher and no
 * network (`github:` would install from GitHub, not npm); `check` and `update` compare with and bring to the latest
 * release — `toLatestNpm`.
 * The plugin's SessionStart hook runs `check --hook` of the installed Elves (`${CLAUDE_PLUGIN_ROOT}/bin/elves.ts`, #860),
 * and both installs are launchers for it: the machine's copy knows no release of its own — without a
 * release or a main to restart from it refuses, a copy compared with itself is always up to date; a `--link` clone
 * restarts too — a project follows releases, and the clone's main would compare its package with no version at all.
 * LAUNCHED marks the restarted process: a clone bunx serves (tests) doesn't restart again.
 * @returns the restarted process's code; null — work here
 */
function toRelease(argv: string[]): number | null {
  const clone = existsSync(path.join(SRC, ".git"));
  if (
    clone &&
    (argv[0] !== "check" || !argv.includes("--hook") || process.env[LAUNCHED])
  )
    return null;
  if (!clone) {
    const own = npmRelease(SRC);
    if (own)
      return (
        (release = own),
        argv[0] === "install" ? null : toLatestNpm(own, argv)
      );
    if (sourceSha(SRC))
      return ((release = process.env.ELVES_RELEASE || null), null);
  }
  let to: { tag?: string; sha: string } | undefined;
  try {
    const head = (sha: string | null) => (sha ? { sha } : undefined);
    to = releases(repoUrl()).at(-1) ?? head(mainHead(repoUrl()));
  } catch (e) {
    throw new Error(`can't find out the latest Elves release — ${reason(e)}`, {
      cause: e,
    });
  }
  if (!to && !clone && samePath(SRC, path.join(os.homedir(), PLUGIN)))
    throw new Error(
      "no Elves release and no main to run from — the machine's copy only launches one",
    );
  if (!to) return null;
  const env: NodeJS.ProcessEnv = { ...process.env, [LAUNCHED]: "1" };
  delete env.ELVES_RELEASE;
  if (to.tag) env.ELVES_RELEASE = to.tag;
  const r = spawnSync(
    "bunx",
    ["--silent", `github:${SOURCE}#${to.sha}`, ...argv],
    { stdio: "inherit", env },
  );
  if (r.error)
    throw new Error(
      `can't run ${to.tag ? `release ${to.tag}` : `Elves ${short(to.sha)}`} — ${reason(r.error)}`,
    );
  return r.status ?? 2;
}

/**
 * `check` and `update` from the npm package: the latest release — by the tags, as for the launcher (a tag and an npm
 * version are one release, CI publishes on the tag); newer than this package — a restart from its npm package by the
 * exact version, not from GitHub: npm is reachable wherever the package came from. ELVES_RELEASE — the tag the
 * restart went to: the restarted package doesn't look it up a second time. This package is the latest — null.
 * @returns the restarted process's code; null — work here
 */
function toLatestNpm(own: string, argv: string[]): number | null {
  if (process.env.ELVES_RELEASE === own) return null;
  let latest: { tag: string } | undefined;
  try {
    latest = releases(repoUrl()).at(-1);
  } catch (e) {
    throw new Error(`can't find out the latest Elves release — ${reason(e)}`, {
      cause: e,
    });
  }
  if (!latest || compareTags(latest.tag, own) <= 0) return null;
  const env: NodeJS.ProcessEnv = { ...process.env, ELVES_RELEASE: latest.tag };
  const r = spawnSync(
    "bunx",
    ["--silent", `${PACKAGE}@${npmVersion(latest.tag)}`, ...argv],
    { stdio: "inherit", env },
  );
  if (r.error)
    throw new Error(`can't run release ${latest.tag} — ${reason(r.error)}`);
  return r.status ?? 2;
}

/** The symlink dst → target text, as link() writes it. */
function linkText(target: string, dst: string, root: string) {
  const inRoot = !path.relative(root, target).startsWith("..");
  return inRoot ? path.relative(path.dirname(dst), target) : target;
}

/**
 * Symlink dst → target: inside root — relative (it is committed in a project), outside — absolute (a relative one
 * breaks if the path to root goes through a symlink: macOS /var → /private/var). Replaces a symlink and an empty file;
 * someone else's file or directory — a warning. A symlink that already points there stays untouched: an agent's
 * sandbox refuses writes to `.claude/skills`, and an update without a new skill mustn't fail on it.
 */
function link(target: string, dst: string, root: string, what?: string) {
  const st = lstat(dst);
  if (st && !st.isSymbolicLink() && !(st.isFile() && st.size === 0)) {
    return (
      warn(
        `${path.relative(root, dst)} already exists and isn't a symlink — left as is`,
      ),
      false
    );
  }
  const text = linkText(target, dst, root);
  const same = Boolean(st?.isSymbolicLink()) && readlinkSync(dst) === text;
  if (dry) {
    if (!same) change(st ? "~" : "+", dst, what ? { note: what } : undefined);
    return true;
  }
  if (same) return true;
  if (st) rmSync(dst);
  mkdirSync(path.dirname(dst), { recursive: true });
  symlinkSync(text, dst);
  note(
    `${path.relative(root, dst)} → ${path.relative(root, target)}${what ? ` (${what})` : ""}`,
  );
  return true;
}

/** Removes a directory or a symlink. */
const remove = (p: string) =>
  lstat(p) && rmSync(p, { recursive: true, force: true });

/** The directory's files (and symlinks) recursively: path from dir → full path. Finder's .DS_Store doesn't count. */
function walk(dir: string, rel = "", out = new Map<string, string>()) {
  for (const e of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name === ".DS_Store") continue;
    const r = path.join(rel, e.name);
    if (e.isDirectory()) walk(dir, r, out);
    else out.set(r, path.join(dir, r));
  }
  return out;
}

function sameFile(a: string, b: string) {
  const [sa, sb] = [lstatSync(a), lstatSync(b)];
  if (sa.isSymbolicLink() || sb.isSymbolicLink())
    return (
      sa.isSymbolicLink() &&
      sb.isSymbolicLink() &&
      readlinkSync(a) === readlinkSync(b)
    );
  return readFileSync(a).equals(readFileSync(b));
}

/** Into the dry run's list: how directory dst differs from the files expected (path in dst → source). */
function diffTree(expected: Map<string, string>, dst: string) {
  const actual = walk(dst);
  for (const [rel, src] of expected) {
    const have = actual.get(rel);
    if (!have) change("+", path.join(dst, rel));
    else if (!sameFile(src, have)) change("~", path.join(dst, rel));
  }
  for (const [rel, have] of actual) if (!expected.has(rel)) change("-", have);
}

/** Elves skills: skills/<name> directories with SKILL.md. */
function sourceSkills(src: string) {
  return readdirSync(path.join(src, "skills"))
    .filter((n) => existsSync(path.join(src, "skills", n, "SKILL.md")))
    .sort();
}

/**
 * What the machine's copy holds: the canon — AGENTS.md, claude/CLAUDE.md, docs/*.md — and the plugin — its manifest,
 * hooks, agents, `bin/` for the hooks' commands and every skill. Path in the copy → the source file.
 */
function copyFiles(src: string): Map<string, string> {
  const docs = readdirSync(path.join(src, "docs")).filter(
    (f) => f.endsWith(".md") && statSync(path.join(src, "docs", f)).isFile(),
  );
  const files = new Map(
    ["AGENTS.md", "claude/CLAUDE.md", ...docs.map((f) => `docs/${f}`)].map(
      (rel) => [rel, path.join(src, rel)],
    ),
  );
  const dirs = [
    ...PLUGIN_DIRS,
    ...sourceSkills(src).map((name) => `skills/${name}`),
  ].filter((dir) => lstat(path.join(src, dir))?.isDirectory());
  for (const dir of dirs)
    for (const [rel, file] of walk(path.join(src, dir)))
      files.set(path.join(dir, rel), file);
  return files;
}

/**
 * A directory at PLUGIN the install put there: the plugin's manifest of this name or the copy's own — a cut-off or
 * damaged copy keeps one of them. Any other directory is someone else's.
 */
function ownPlugin(dir: string) {
  if (existsSync(path.join(dir, MANIFEST))) return true;
  return readSettings(path.join(dir, PLUGIN_MANIFEST))?.name === "elves";
}

/**
 * Elves on the machine — the plugin with the canon (PLUGIN): a copy of the release (`copyFiles`) with its manifest — the
 * SHA and the release tag it was installed from — or, with `--link`, a symlink to the clone. The manifest is written
 * first: a run cut off midway (an agent's sandbox refuses writes to `.claude/skills`) leaves a directory the repeat
 * knows as its own. A copy that already matches isn't rewritten, a symlink that already points there neither: an update
 * without changes mustn't fail in the sandbox. A copy installing itself (its `bin/elves.ts`) leaves its files as they
 * are. A dry run doesn't compare the SHA and the tag: the install is up to date if what it installs matches. A plugin
 * without PLUGIN_MANIFEST Claude Code doesn't load — named.
 * @returns false — someone else's directory is there: nothing is installed
 */
function installPlugin(src: string, home: string, linkMode: boolean): boolean {
  const dst = path.join(home, PLUGIN);
  const st = lstat(dst);
  const copy = Boolean(st?.isDirectory());
  if (st && !st.isSymbolicLink() && !(copy && ownPlugin(dst))) {
    const text =
      "already exists and isn't the Elves plugin — left, nothing is installed; move it away to install Elves";
    if (dry) change("~", dst, { note: text });
    else warn(`~/${PLUGIN} ${text}`);
    return false;
  }
  if (copy && !existsSync(path.join(dst, PLUGIN_MANIFEST)))
    change("~", dst, {
      note: `the Elves plugin isn't loaded: no ${PLUGIN_MANIFEST} in it`,
    });
  if (linkMode) {
    if (copy && dry) return (change("~", dst, { note: PLUGIN_NOTE }), true);
    if (copy) remove(dst);
    link(src, dst, home, PLUGIN_NOTE);
    if (dry || existsSync(path.join(dst, PLUGIN_MANIFEST))) return true;
    return (
      warn(
        `~/${PLUGIN} — the Elves plugin isn't loaded: no ${PLUGIN_MANIFEST} in ${src}`,
      ),
      true
    );
  }
  if (copy && samePath(src, dst)) return true;
  const files = copyFiles(src);
  const manifest = path.join(dst, MANIFEST);
  const diff = () => diffTree(new Map([...files, [MANIFEST, manifest]]), dst);
  if (dry)
    return (
      copy ? diff() : change(st ? "~" : "+", dst, { note: PLUGIN_NOTE }),
      true
    );
  const sha = sourceSha(src);
  const text =
    JSON.stringify(
      { ...(sha ? { sha } : {}), ...(release ? { tag: release } : {}) },
      null,
      2,
    ) + "\n";
  if (copy && !dryRun(diff).length) {
    if (readFileSync(manifest, "utf8") !== text) writeFileSync(manifest, text);
    return true;
  }
  remove(dst);
  mkdirSync(path.dirname(manifest), { recursive: true });
  writeFileSync(manifest, text);
  for (const [rel, file] of files) {
    mkdirSync(path.dirname(path.join(dst, rel)), { recursive: true });
    cpSync(file, path.join(dst, rel));
  }
  const docs = [...files.keys()].filter((rel) =>
    rel.startsWith("docs/"),
  ).length;
  note(
    `~/${PLUGIN}/ ← AGENTS.md, claude/CLAUDE.md, docs/ (${docs}), skills/ (${sourceSkills(src).length}), hooks/, agents/, bin/ (${PLUGIN_NOTE})`,
  );
  return true;
}

/**
 * The install's `.agents/elves.json`: the machine's copy — `sha`, `tag`; a project — the rest. `clone` and `skills` — the
 * machine's manifest of a previous version (`oldAgentsDir`).
 */
interface Manifest {
  sha?: string;
  tag?: string;
  clone?: string;
  skills?: string[];
  auto?: boolean;
  language?: string;
  env?: unknown;
  batch?: unknown;
}

/**
 * The install's manifest: `.agents/elves.json`; missing or broken — empty. Read by `manifestOf` of the github skill's
 * locale module — the one reader of the manifest (tests/standards/scripts/project-manifest).
 */
function readManifest(root: string): Manifest {
  return locale.manifestOf(root).fields as Manifest;
}

/**
 * What is installed on the machine: a symlink at PLUGIN — the `--link` clone it leads to; a copy — its manifest; the
 * layout of a previous version (`oldAgentsDir`) — its manifest `~/.agents/elves.json`; nothing — empty.
 */
function machineInstall(home: string): Manifest {
  const dst = path.join(home, PLUGIN);
  const st = lstat(dst);
  if (st?.isDirectory()) return readManifest(dst);
  const to = st?.isSymbolicLink()
    ? path.resolve(path.dirname(dst), readlinkSync(dst))
    : null;
  return to && to !== path.join(home, OLD_CANON)
    ? { clone: to }
    : readManifest(home);
}

/**
 * The skill links a previous version put into `~/.claude/skills` — `<name>` → `~/.agents/skills/<name>` for an Elves
 * skill (`before` — the previous version's manifest — or this release's `skills`) or one that leads nowhere — go: the plugin gives
 * this release's skill as `elves:<name>`, with the link Claude Code would have both; a skill this release doesn't have
 * the plugin doesn't give either. The agent retells these lines to the user as what changed. Someone else's link or directory stays, and so does a link of a
 * skill that isn't Elves' (`bunx skills` links its skills the same way). A transition (TRANSITIONS).
 */
function oldSkillLinks(home: string, before: string[], skills: string[]) {
  const dir = path.join(home, ".claude/skills");
  for (const name of lstat(dir)?.isDirectory() ? readdirSync(dir) : []) {
    const dst = path.join(dir, name);
    const to = path.join(home, ".agents/skills", name);
    if (
      !lstat(dst)?.isSymbolicLink() ||
      path.resolve(dir, readlinkSync(dst)) !== to ||
      !(before.includes(name) || skills.includes(name) || !existsSync(to))
    )
      continue;
    const reason = skills.includes(name)
      ? `the Elves plugin gives elves:${name}`
      : "Elves no longer has it";
    if (dry)
      change("-", dst, {
        note: `a skill link of a previous version: ${reason}`,
      });
    else {
      rmSync(dst);
      note(`.claude/skills/${name} — removed: ${reason}`);
    }
  }
}

/**
 * The machine queue's shim in a project (`slotShim`): a package.json script sources it before its command, in CI too
 * (there the command goes at once, without a queue).
 */
const SLOT_SHIM = ".agents/slot.sh";
/**
 * The shim: `elves slot --for $$` of the project's package, in `if command -v elves` — without elves on PATH (no
 * node_modules yet, a checkout without the package) the command runs as is; elves failed — the script fails with its
 * code, the command doesn't run (#552). The slot skill has no wrapper of its own: its spec runs scripts through this
 * shim (#585).
 */
const SLOT_SHIM_TEXT = [
  `# Elves: the machine queue for a package.json check (the slot skill); set by \`${RUN} install\`, don't edit by hand.`,
  `# A script sources it: ". ${SLOT_SHIM} && <command>" — slot takes a slot for the script's own shell ($$), held until`,
  "# the shell exits, and the shell exports the queue variables to the command. elves — from node_modules/.bin of the",
  "# project's package: without it on PATH the command runs as is; elves failed — the script fails with its code.",
  "if command -v elves >/dev/null 2>&1; then",
  "  ELVES_SLOT_EXPORT=$(elves slot --for $$) || exit",
  '  eval "$ELVES_SLOT_EXPORT"',
  "  unset ELVES_SLOT_EXPORT",
  "fi",
  "",
].join("\n");
/** A package.json script wrapped in slot: `. SLOT_SHIM && <command>`. */
const SLOT_WRAPPED = /^\. \.agents\/slot\.sh && ([^]*)$/;
/**
 * A wrapper of a previous install (TRANSITIONS) — the command a string argument of slot: `PACKAGE_BUNX slot` of a
 * project on Yarn 2+ (#608, until #910); tools that read package.json scripts (knip) don't see the command.
 */
const SLOT_STRING = new RegExp(
  String.raw`^${locale.escapeRe(PACKAGE_BUNX)} slot '((?:[^']|'\\'')*)'$`,
);
/** The script's own command, without the slot wrapper of any install. */
const unslot = (cmd: string) =>
  SLOT_WRAPPED.exec(cmd)?.[1] ??
  SLOT_STRING.exec(cmd)?.[1]?.replaceAll("'\\''", "'") ??
  cmd;
/**
 * Check scripts that go through the machine queue: `lint`, `typecheck`, `test`, `test:*`. Not `build` — hosting and
 * Docker run it, where the shim or the package may be missing; not watch — long-running, it would hold a slot for long.
 */
const slotted = (name: string) =>
  /^(?:lint|typecheck|test)$|^test:/.test(name) && !name.includes("watch");
/** A package.json script's command through the machine queue: `. SLOT_SHIM && <command>` — `bun run` sources the shim in its shell. */
const slotWrap = (cmd: string) => `. ${SLOT_SHIM} && ${cmd}`;

/** The shim — the same text in every project: a missing or stale one is written. */
function slotShim(root: string) {
  const file = path.join(root, SLOT_SHIM);
  const have = existsSync(file) ? readFileSync(file, "utf8") : null;
  if (have === SLOT_SHIM_TEXT) return;
  if (dry) return void change(have === null ? "+" : "~", file);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, SLOT_SHIM_TEXT);
  touch(SLOT_SHIM);
  note(
    `${SLOT_SHIM} — the machine queue's shim: the slot script of the project's package`,
  );
}

/**
 * The project's package.json scripts. Checks — through the machine queue (the slot skill): `slotted` scripts in the
 * root package.json are wrapped in `. SLOT_SHIM && <command>` — any agent and human call them. The script's shell
 * sources the shim: it holds the slot and gets the queue variables, the command stays a plain command of the script —
 * knip sees its binary, and `bun test` gives knip the test files and `preload` as entries; the command gets exactly the
 * environment it would without the wrapper, no env files of Bun. A wrapper of a previous install — the command a string
 * argument of slot (`SLOT_STRING`), hidden from knip — is rewritten. The indentation and the trailing newline stay as
 * they were.
 */
function packageScripts(root: string) {
  const file = path.join(root, "package.json");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  let pkg: { scripts?: Record<string, unknown> };
  try {
    pkg = JSON.parse(text);
  } catch {
    return warn(
      "package.json — not JSON: the project's checks aren't wrapped in the slot queue",
    );
  }
  const scripts = pkg.scripts;
  if (!scripts || typeof scripts !== "object") return;
  const outside: string[] = [];
  const previous: string[] = [];
  let hidden = false;
  for (const [name, cmd] of Object.entries(scripts)) {
    if (typeof cmd !== "string" || !slotted(name)) continue;
    const inner = unslot(cmd);
    const want = slotWrap(inner);
    if (cmd === want) continue;
    scripts[name] = want;
    if (inner === cmd) outside.push(name);
    else {
      previous.push(name);
      hidden ||= SLOT_STRING.test(cmd);
    }
  }
  if (!outside.length && !previous.length) return;
  if (dry) {
    const notes = [
      outside.length && `checks outside the slot queue: ${outside.join(", ")}`,
      previous.length &&
        `the slot wrapper of a previous install${hidden ? " — knip doesn't see the command" : ""}: ${previous.join(", ")}`,
    ];
    return void change("~", file, { note: notes.filter(Boolean).join("; ") });
  }
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? 2;
  writeFileSync(
    file,
    JSON.stringify(pkg, null, indent) + (text.endsWith("\n") ? "\n" : ""),
  );
  touch("package.json");
  note(
    `package.json — checks through the machine queue (slot): ${[...outside, ...previous].join(", ")}`,
  );
}

/**
 * Queue variables a command in a slot needs: the runner's share of cores and "already in a slot" for a nested script
 * in slot.
 */
const SLOT_ENV = ["ELVES_SLOT", "ELVES_SLOT_CPUS"];
/**
 * The command calls turbo — `turbo run test`, `turbo test`, `bunx turbo …` — but not the `--turbo` flag and not the
 * `turbo.json` path.
 */
const TURBO = /(?:^|[\s;&|(])turbo(?=\s|$)/;
/** A JSON string goes as is; outside strings — a JSONC comment, then a trailing comma. */
const JSON_STRING = String.raw`("(?:[^"\\]|\\.)*")`;
const JSONC_COMMENT = new RegExp(`${JSON_STRING}|//[^\\n]*|/\\*[^]*?\\*/`, "g");
const TRAILING_COMMA = new RegExp(`${JSON_STRING}|,(?=\\s*[}\\]])`, "g");

/** turbo.json is JSONC: comments and trailing commas go, strings stay as they were. */
const parseJsonc = (text: string) =>
  JSON.parse(
    text
      .replace(JSONC_COMMENT, (_, s) => s ?? "")
      .replace(TRAILING_COMMA, (_, s) => s ?? ""),
  );

/** A turbo variable mask: `*` — any characters, the rest — literally. */
function envMatch(mask: string, name: string) {
  const literal = mask
    .split("*")
    .map((s) => s.replace(/[.+?^$|()[\]{}\\]/g, "\\$&"));
  return new RegExp(`^${literal.join(".*")}$`).test(name);
}

/**
 * turbo 2 in strict env mode (the default) passes to tasks only the variables named in turbo.json: a script in slot
 * that calls turbo loses `ELVES_SLOT_CPUS` on the way — the runner takes the whole machine — and `ELVES_SLOT` — a
 * nested script in slot waits for its own slot. The pass-through is `globalPassThroughEnv`, not `globalEnv`: it isn't
 * part of the cache hash, and `ELVES_SLOT` is different on every run. The project owns turbo.json, and it may have
 * comments (JSONC) — we don't edit it but warn with a ready-made line; in `check` — a `!` line, not falling behind.
 * turbo.json can't be parsed — we stay silent: turbo itself will parse it.
 */
function turboEnv(root: string) {
  let scripts: unknown;
  try {
    scripts = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf8"),
    ).scripts;
  } catch {
    return;
  }
  if (!scripts || typeof scripts !== "object") return;
  const cmds = Object.entries(scripts).flatMap(([name, cmd]) =>
    slotted(name) && typeof cmd === "string" ? [unslot(cmd)] : [],
  );
  if (
    !cmds.some((cmd) => TURBO.test(cmd) && !/--env-mode[= ]loose\b/.test(cmd))
  )
    return;
  const name = ["turbo.json", "turbo.jsonc"].find((f) =>
    existsSync(path.join(root, f)),
  );
  if (!name) return;
  let cfg;
  try {
    cfg = parseJsonc(readFileSync(path.join(root, name), "utf8"));
  } catch {
    return;
  }
  if (cfg?.envMode === "loose") return;
  const list = (v: unknown) =>
    Array.isArray(v) ? v.filter((m): m is string => typeof m === "string") : [];
  const masks = [...list(cfg?.globalPassThroughEnv), ...list(cfg?.globalEnv)];
  const negated = (m: string, v: string) =>
    m.startsWith("!") && envMatch(m.slice(1), v);
  const reaches = (v: string) =>
    masks.some((m) => !m.startsWith("!") && envMatch(m, v)) &&
    !masks.some((m) => negated(m, v));
  const missing = SLOT_ENV.filter((v) => !reaches(v));
  if (!missing.length) return;
  const keep = list(cfg?.globalPassThroughEnv).filter(
    (m) => !SLOT_ENV.some((v) => negated(m, v)),
  );
  const line = `"globalPassThroughEnv": [${[...keep, ...missing.filter((v) => !keep.includes(v))].map((m) => JSON.stringify(m)).join(", ")}]`;
  const why = `${missing.join(", ")} ${missing.length > 1 ? "don't reach" : "doesn't reach"} the runner: turbo in strict env mode passes to tasks only the variables named in ${name}`;
  const text = `${why} — put at its root ${line}`;
  if (dry) change("!", path.join(root, name), { note: text });
  else warn(`${name} — ${text}`);
}

/** A command that brings a Compose stack up itself: `docker compose [opts] up`, `docker-compose up`. */
const COMPOSE_UP = /\bdocker(?:\s+|-)compose\b(?:\s+(?!up\b)[^\s;&|]+)*\s+up\b/;

/**
 * Bringing a stack up is heavy work of the machine (tests/capabilities/task-env/stacks): `task-env up` and `e2e` take a
 * place in the slot queue until the containers are healthy, a package.json script with its own `docker compose up`
 * doesn't. It isn't wrapped in the shim like the checks: the shim holds the slot while the script runs, and `docker
 * compose up` without `-d` runs until Ctrl+C. The script is named with the replacement — a warning, not falling behind;
 * a script already in the queue (wrapped by hand) — not named.
 */
function composeOutsideQueue(root: string) {
  let scripts: unknown;
  try {
    scripts = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf8"),
    ).scripts;
  } catch {
    return;
  }
  if (!scripts || typeof scripts !== "object") return;
  const names = Object.entries(scripts).flatMap(([name, cmd]) =>
    typeof cmd === "string" && unslot(cmd) === cmd && COMPOSE_UP.test(cmd)
      ? [name]
      : [],
  );
  if (!names.length) return;
  const text = `${names.join(", ")} — ${names.length > 1 ? "bring" : "brings"} a stack up with docker compose up outside the machine queue (slot): its start chokes neighbors' runs — bring it up with \`${PACKAGE_RUN} task-env up\`, it waits for the queue until the containers are healthy`;
  if (dry) change("!", path.join(root, "package.json"), { note: text });
  else warn(`package.json — ${text}`);
}

/**
 * Claude Code: rules from `.claude/rules` load by themselves, whatever the CLAUDE.md — the canon at the start of every
 * session, a reference with `paths:` (`pathRules`) when the agent works with a matching file. A previous version's link
 * of a reference that is no longer a rule (its `paths:` gone, the reference removed) goes; someone else's rule stays.
 */
function claudeRules(src: string, root: string) {
  link(
    path.join(root, PLUGIN, "AGENTS.md"),
    path.join(root, RULES.agents),
    root,
  );
  link(
    path.join(root, PLUGIN, "claude/CLAUDE.md"),
    path.join(root, RULES.claude),
    root,
  );
  const rules = pathRules(src);
  for (const r of rules)
    link(
      path.join(root, PLUGIN, "docs", r.file),
      path.join(root, ruleOf(r.file)),
      root,
      `loads with ${r.paths.join(", ")}`,
    );
  const dir = path.join(root, ".claude/rules");
  const wanted = new Set(rules.map((r) => path.basename(ruleOf(r.file))));
  for (const f of lstat(dir)?.isDirectory() ? readdirSync(dir) : []) {
    const p = path.join(dir, f);
    if (wanted.has(f) || !lstat(p)?.isSymbolicLink()) continue;
    const to = path.resolve(dir, readlinkSync(p));
    if (
      ![PLUGIN, OLD_CANON].some((canon) =>
        to.startsWith(path.join(root, canon, "docs") + path.sep),
      )
    )
      continue;
    if (dry) change("-", p, { note: "the reference is no longer a rule" });
    else {
      rmSync(p);
      note(
        `${path.relative(root, p)} — removed: the reference is no longer a rule`,
      );
    }
  }
}

/** A reference's rule in Claude Code: `.claude/rules/elves-<name>.md` — a symlink to the canon's `docs/<name>.md`. */
const ruleOf = (file: string) => `.claude/rules/elves-${file}`;

/**
 * The references that are Claude Code's path-scoped rules (#846): `docs/*.md` with a `paths:` list in the frontmatter.
 * Claude Code loads such a rule when the agent reads or edits a matching file — the reference reaches the agent by
 * itself instead of «read it when needed»; one without `paths:` is a document for people (the prompt
 * cache) and isn't linked. Only the YAML list form (`  - "<glob>"`) the references use is read.
 */
export function pathRules(src: string): { file: string; paths: string[] }[] {
  const dir = path.join(src, "docs");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .flatMap((file) => {
      const paths = pathsOf(readFileSync(path.join(dir, file), "utf8"));
      return paths.length ? [{ file, paths }] : [];
    });
}

/** The globs of a rule's `paths:` frontmatter list; no frontmatter or no list — none. */
export function pathsOf(md: string): string[] {
  const fm = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(md)?.[1];
  const list = fm && /^paths:\n((?:[ \t]+-[^\n]*(?:\n|$))+)/m.exec(fm)?.[1];
  return list
    ? [...list.matchAll(/^[ \t]+-[ \t]+["']?([^"'\n]+?)["']?[ \t]*$/gm)].map(
        (m) => m[1]!,
      )
    : [];
}

/** A settings.json as an object: no file, not JSON or not an object — null. */
function readSettings(file: string): Record<string, unknown> | null {
  try {
    return asObject(JSON.parse(readFileSync(file, "utf8"))) ?? null;
  } catch {
    return null;
  }
}

/**
 * Claude Code settings without the hook handlers `ours` knows by their command, by event: the user's own settings and
 * hooks stay as they were; a group, an event or `hooks` left empty goes. None of ours — null.
 */
function withoutHooks(
  settings: Record<string, unknown>,
  ours: Record<string, (command: string) => boolean>,
): Record<string, unknown> | null {
  type Groups = { hooks?: { command?: unknown }[] }[];
  const hooks = asObject(settings.hooks) as
    Record<string, Groups | undefined> | undefined;
  if (!hooks) return null;
  const mine = (event: string) => (h: { command?: unknown }) =>
    typeof h.command === "string" && ours[event]!(h.command);
  const events = Object.keys(ours).filter(
    (e) =>
      Array.isArray(hooks[e]) &&
      hooks[e].some((g) => (g.hooks ?? []).some(mine(e))),
  );
  if (!events.length) return null;
  const out: Record<string, Groups | undefined> = { ...hooks };
  for (const e of events) {
    const rest = hooks[e]!.map((g) => ({
      ...g,
      hooks: (g.hooks ?? []).filter((h) => !mine(e)(h)),
    })).filter((g) => g.hooks.length);
    out[e] = rest.length ? rest : undefined;
  }
  return {
    ...settings,
    hooks: Object.values(out).some(Boolean) ? out : undefined,
  };
}

/**
 * The hooks of a previous version in `~/.claude/settings.json` (OLD_HOOKS) go: the plugin runs them. The user's own
 * settings and hooks stay; no file, not JSON or none of ours — nothing to do, the install writes nothing there. A
 * transition (TRANSITIONS).
 */
function oldHooks(home: string) {
  const file = path.join(home, ".claude/settings.json");
  const settings = readSettings(file);
  const out = settings && withoutHooks(settings, OLD_HOOKS);
  if (!out) return;
  if (dry) return void change("~", file, { note: OLD_HOOKS_NOTE });
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  note(`.claude/settings.json — removed ${OLD_HOOKS_NOTE}`);
}

/** What the install and a dry run say about the cloud session's hook of a previous version (`oldCloudHook`). */
const OLD_CLOUD_HOOK =
  "the cloud session's SessionStart hook of a previous version: the flow doesn't support cloud sessions";

/**
 * The cloud session's SessionStart hook a previous version put into a project's and an Elves clone's
 * `.claude/settings.json` (#610) goes: the flow doesn't support cloud sessions (#837). Known as before — by the cloud
 * guard and the flow check in its command. The user's own settings and hooks stay (`withoutHooks`); a file left `{}`
 * is removed, and an empty `.claude/` with it; the change goes into the commit with the flow. No file, not JSON or no
 * such hook — nothing to do. A transition (TRANSITIONS).
 */
function oldCloudHook(root: string) {
  const file = path.join(root, PROJECT_SETTINGS);
  const settings = readSettings(file);
  const out =
    settings &&
    withoutHooks(settings, {
      SessionStart: (c) =>
        c.includes("CLAUDE_CODE_REMOTE") && c.includes("check --hook"),
    });
  if (!out) return;
  if (dry)
    return void change(isEmpty(out) ? "-" : "~", file, {
      note: OLD_CLOUD_HOOK,
    });
  putSettings(file, out);
  touch(PROJECT_SETTINGS);
  note(`${PROJECT_SETTINGS} — removed ${OLD_CLOUD_HOOK}`);
}

/** Nothing left in a settings object: every key undefined. */
const isEmpty = (o: Record<string, unknown>) =>
  !Object.values(o).some((v) => v !== undefined);

/** A plain JSON object, not an array; anything else — undefined. */
const asObject = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * The project's `.claude/settings.json` as the install leaves it (`oldCloudHook`, `askRules`): written, or — nothing
 * left in it — removed, and an empty `.claude/` with it.
 */
function putSettings(file: string, out: Record<string, unknown>) {
  if (!isEmpty(out)) {
    mkdirSync(path.dirname(file), { recursive: true });
    return writeFileSync(file, JSON.stringify(out, null, 2) + "\n");
  }
  rmSync(file, { force: true });
  if (existsSync(path.dirname(file)) && !readdirSync(path.dirname(file)).length)
    rmSync(path.dirname(file), { recursive: true });
}

/**
 * Claude Code's permission rules that ask the owner for commit, push and merge (#840): in a project without auto they
 * are the canon's «only on an explicit yes» held by the app itself — on any subcommand of a compound command, in the
 * app's auto permission mode too, a subagent's prompt in the main session. Exactly these strings are ours.
 */
const ASK_RULES = [
  "Bash(git commit *)",
  "Bash(git push *)",
  "Bash(gh pr merge *)",
];

/** What the install and a dry run say about the ask rules (`askRules`). */
const ASK_NOTE =
  "permissions.ask: git commit, git push and gh pr merge — Claude Code asks the owner (a project without auto)";

/**
 * The ask rules (ASK_RULES) in the project's `.claude/settings.json`: without auto — added after the project's own
 * rules, with auto — removed; the user's other settings and rules stay, a `permissions` or a file left empty goes, and
 * an empty `.claude/` with it. Not JSON — a warning with the rules to add, the file stays as it was. A dry run names
 * only missing rules: the mode edited by hand in the manifest isn't the install falling behind (`projectManifest`), the
 * rules follow it on the next install or update.
 */
function askRules(root: string, auto: boolean) {
  const file = path.join(root, PROJECT_SETTINGS);
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      settings = JSON.parse(readFileSync(file, "utf8")) ?? {};
    } catch {
      if (auto) return;
      const text = `not JSON: add yourself to permissions.ask ${ASK_RULES.map((r) => JSON.stringify(r)).join(", ")}`;
      return void (dry
        ? change("!", file, { note: text })
        : warn(`${PROJECT_SETTINGS} — ${text}`));
    }
  }
  const permissions = asObject(settings.permissions) ?? {};
  const ask: unknown[] = Array.isArray(permissions.ask) ? permissions.ask : [];
  const want = auto
    ? ask.filter((r) => !ASK_RULES.includes(r as string))
    : [...ask, ...ASK_RULES.filter((r) => !ask.includes(r))];
  if (want.length === ask.length) return;
  const perms = { ...permissions, ask: want.length ? want : undefined };
  if (dry)
    return void (
      auto || change(existsSync(file) ? "~" : "+", file, { note: ASK_NOTE })
    );
  putSettings(file, {
    ...settings,
    permissions: isEmpty(perms) ? undefined : perms,
  });
  touch(PROJECT_SETTINGS);
  note(`${PROJECT_SETTINGS} — ${auto ? "removed " : ""}${ASK_NOTE}`);
}

/** Claude Code's list of git-ignored files it copies into every new worktree it creates — `.gitignore` syntax. */
const WORKTREE_INCLUDE = ".worktreeinclude";
/** The lines the install puts there: the local env files a fresh worktree lacks. */
const WORKTREE_LINES = [".env*.local"];

/**
 * `.worktreeinclude` (#840): the app copies the git-ignored `.env*.local` of the main checkout into each new worktree —
 * the session's, a subagent's, the desktop app's — instead of the agent copying them by the canon. A missing line goes
 * at the end; the project's own lines stay as they were.
 */
function worktreeInclude(root: string) {
  const file = path.join(root, WORKTREE_INCLUDE);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = new Set(text.split("\n").map((l) => l.trim()));
  const missing = WORKTREE_LINES.filter((l) => !lines.has(l));
  if (!missing.length) return;
  const what = `${missing.join(", ")}: Claude Code copies the git-ignored local env files into a new worktree`;
  if (dry) return void change(text ? "~" : "+", file, { note: what });
  writeFileSync(
    file,
    (text && !text.endsWith("\n") ? text + "\n" : text) +
      missing.join("\n") +
      "\n",
  );
  touch(WORKTREE_INCLUDE);
  note(`${WORKTREE_INCLUDE} — ${what}`);
}

/** A text without the Elves block between two markers: the text around it joined by `joint`; no block — as is, nothing around it — empty. */
function withoutBlock(text: string, begin: string, end: string, joint: string) {
  const b = text.indexOf(begin);
  const e = text.indexOf(end, b);
  if (b < 0 || e < 0) return text;
  const rest = [
    text.slice(0, b).replace(/\n+$/, ""),
    text.slice(e + end.length).replace(/^\n+|\n+$/g, ""),
  ]
    .filter(Boolean)
    .join(joint);
  return rest ? rest + "\n" : "";
}

/** What the install and a dry run say about the block of a previous version (`oldAgentsBlock`). */
const OLD_BLOCK_NOTE =
  "the block of a previous version linking to the canon: Claude Code loads the canon by the machine's rules";

/**
 * The block linking to the canon on the machine a previous version put into the project's AGENTS.md (until #957) goes:
 * Claude Code has the canon from `~/.claude/rules`. The project's own text stays; a file that held only the block is
 * removed. A transition (TRANSITIONS).
 */
function oldAgentsBlock(root: string) {
  const file = path.join(root, "AGENTS.md");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  const out = withoutBlock(
    text,
    "<!-- elves:begin",
    "<!-- elves:end -->",
    "\n\n",
  );
  if (out === text) return;
  if (dry) return void change(out ? "~" : "-", file, { note: OLD_BLOCK_NOTE });
  if (out) writeFileSync(file, out);
  else rmSync(file);
  touch("AGENTS.md");
  note(`AGENTS.md — removed ${OLD_BLOCK_NOTE}`);
}

const GI_BEGIN = "# elves:begin";
const GI_END = "# elves:end";
const GI_HEAD = `${GI_BEGIN} — flow files git would otherwise ignore; set by \`${RUN} install\`, don't edit by hand`;

/** The block goes at the end of `.gitignore`: an exception works only if it comes after the ignoring rule. */
function withGiBlock(base: string, lines: string[]) {
  if (!lines.length) return base;
  const block = [GI_HEAD, ...lines, GI_END].join("\n") + "\n";
  return base ? base.replace(/\n*$/, "\n\n") + block : block;
}

/** A path as a `.gitignore` pattern: special characters — literally. */
const glob = (p: string) => p.replace(/[\\*?[]/g, "\\$&");

/**
 * Order of the block's lines: the directory exception `!/a/`, then `/a/*` — the rest of its contents is ignored again,
 * then deeper exceptions.
 */
const giKey = (line: string) =>
  line.replace(/^!?\//, "").replace(/\/$/, "/\0").replace(/\/\*$/, "/\x01");

/** Directories above a path from the root: `a/b/c` → `a`, `a/b`. */
const dirsAbove = (p: string) =>
  p
    .split("/")
    .slice(0, -1)
    .map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/**
 * Which of the paths (from the project root) the project's git ignores: path → the rule `<source>:<line> «<pattern>»`.
 * Git doesn't name tracked ones — rules don't apply to them. local — a rule from the repository's `.gitignore`, not a
 * personal one (core.excludesFile, `.git/info/exclude`).
 */
function ignoredBy(root: string, paths: string[]) {
  const out = new Map<string, { rule: string; local: boolean }>();
  if (!paths.length) return out;
  const r = spawnSync(
    "git",
    ["-C", root, "check-ignore", "-v", "-z", "--stdin"],
    { input: paths.join("\0") + "\0", encoding: "utf8" },
  );
  if (r.error) throw r.error;
  if (r.status !== 0 && r.status !== 1)
    throw new Error(
      `git check-ignore — ${String(r.stderr).trim().split("\n")[0]}`,
    );
  const home = os.homedir();
  const fields = r.stdout.split("\0");
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [source = "", line = "", pattern = "", p = ""] = fields.slice(
      i,
      i + 4,
    );
    if (pattern.startsWith("!")) continue; // -v names exceptions too: the path isn't ignored
    const shown = source.startsWith(home + path.sep)
      ? `~${source.slice(home.length)}`
      : source;
    out.set(p, {
      rule: `${shown}:${line} «${pattern}»`,
      local: !path.isAbsolute(source) && path.basename(source) === ".gitignore",
    });
  }
  return out;
}

/**
 * The project's Claude Code settings: the ask rules of a project without auto (`askRules`), where a previous version put
 * the cloud session's hook (`oldCloudHook`).
 */
const PROJECT_SETTINGS = ".claude/settings.json";

/**
 * What the install puts into a project and what must go into the commit: the manifest, the shim — without it in the
 * commit a package.json check fails in CI and another checkout (#558, question 4), — `.worktreeinclude` and, without auto,
 * `.claude/settings.json` with the ask rules: another checkout asks too. With auto the file is the
 * project's own, if any: an ignored one stays ignored.
 */
function flowFiles(root: string) {
  const files = [
    MANIFEST,
    SLOT_SHIM,
    WORKTREE_INCLUDE,
    ...(autoOf(root) ? [] : [PROJECT_SETTINGS]),
  ];
  return files.filter(
    (p) => lstat(path.join(root, p))?.isDirectory() === false,
  );
}

interface Ignored {
  rule: string;
  personal?: boolean;
}

/**
 * One pass: flow files that git ignores → exception lines and what is ignored (the path — a file or the topmost
 * ignored directory). A directory above a flow file (`.claude/`) — by the chain `!/.claude/`, `/.claude/*` … down to
 * the file: the rest of it stays ignored, as before; only for a repository rule — for a personal rule `/.claude/*`
 * would hide the rest for everyone who doesn't have that rule (personal). The next pass lifts a deeper pattern.
 */
function giRound(root: string, files: string[]) {
  const ignored = ignoredBy(root, files);
  const lines: string[] = [];
  const found = new Map<string, Ignored>();
  if (!ignored.size) return { lines, found };
  const dirs = ignoredBy(root, [
    ...new Set([...ignored.keys()].flatMap(dirsAbove)),
  ]);
  for (const [file, own] of ignored) {
    const above = dirsAbove(file);
    const top = above.find((d) => dirs.has(d));
    const rule = top ? dirs.get(top) : undefined;
    if (!top || !rule) {
      lines.push(`!/${glob(file)}`);
      found.set(file, { rule: own.rule });
    } else if (!rule.local) {
      found.set(top + "/", { rule: rule.rule, personal: true });
    } else {
      for (const d of above.slice(above.indexOf(top)))
        lines.push(`!/${glob(d)}/`, `/${glob(d)}/*`);
      lines.push(`!/${glob(file)}`);
      found.set(top + "/", { rule: rule.rule });
    }
  }
  return { lines, found };
}

/** Why a path is ignored: the rule and, if an exception can't un-ignore it, what to do. */
function ignoredNote(i: Ignored, stuck: boolean) {
  if (i.personal)
    return `${i.rule}: the directory is excluded outside the project, an exception in the project's .gitignore would hide the rest of it for everyone — fix the rule`;
  return stuck
    ? `${i.rule}: an exception at the end of .gitignore doesn't un-ignore it — fix the rule`
    : i.rule;
}

/**
 * Flow files go into the commit: a file the project's git ignores is invisible to another checkout and CI — without
 * the shim a package.json check fails there. Exceptions — as an Elves block at the end
 * of the root `.gitignore` (giRound), rebuilt by every install: passes while new lines appear; not needed — removed.
 * What an exception can't un-ignore — `❌`. A dry run only names what is ignored and
 * a block to rebuild. Not git — nothing to check.
 * @returns `.gitignore` changed
 */
function gitignoreFlow(root: string) {
  try {
    git(root, "rev-parse", "--git-dir");
  } catch {
    return false;
  }
  const files = flowFiles(root);
  const file = path.join(root, ".gitignore");
  if (dry) {
    for (const [p, i] of giRound(root, files).found)
      change("❌", path.join(root, p), {
        note: ignoredNote(i, false),
        manual: Boolean(i.personal),
      });
    return false;
  }
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const put = (text: string) => {
    if (text === (existsSync(file) ? readFileSync(file, "utf8") : "")) return;
    if (text) writeFileSync(file, text);
    else rmSync(file, { force: true });
  };
  const base = withoutBlock(before, GI_BEGIN, GI_END, "\n");
  let lines: string[] = [];
  const fixed = new Map<string, Ignored>();
  let stuck: Map<string, Ignored>;
  try {
    put(base);
    for (let pass = 0; ; pass++) {
      const r = giRound(root, files);
      const fresh = r.lines.filter((l) => !lines.includes(l));
      if (!fresh.length || pass === 10) {
        stuck = r.found;
        break;
      }
      for (const [p, i] of r.found) fixed.set(p, i);
      lines = [...new Set([...lines, ...fresh])].sort((a, b) =>
        giKey(a) < giKey(b) ? -1 : 1,
      );
      put(withGiBlock(base, lines));
    }
  } catch (e) {
    put(before);
    return (warn(`.gitignore not checked — ${reason(e)}`), false);
  }
  const after = withGiBlock(base, lines);
  put(after);
  for (const p of stuck.keys()) fixed.delete(p);
  if (fixed.size)
    note(
      `.gitignore — Elves exceptions: git ignored ${[...fixed].map(([p, i]) => `${p} (${i.rule})`).join(", ")}`,
    );
  else if (after !== before && !lines.length)
    note(
      ".gitignore — the Elves exceptions block removed: git doesn't ignore flow files",
    );
  for (const [p, i] of stuck) fail(`${p} — ${ignoredNote(i, true)}`);
  if (after !== before) touch(".gitignore");
  return after !== before;
}

/** The git repository root of the current directory; null — not a repository. */
function gitRoot() {
  try {
    return (
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

/** The project root: the git root or the current directory. */
function projectRoot() {
  return gitRoot() ?? process.cwd();
}

/** An Elves clone — its package is PACKAGE: its canon is the root AGENTS.md, the flow needn't be installed into it. */
function isElvesClone(root: string) {
  try {
    return (
      JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).name ===
      PACKAGE
    );
  } catch {
    return false;
  }
}

/** Whether the agent runs a task entirely by itself — `auto` of the project manifest; no field — "no". */
const autoOf = (root: string) => readManifest(root).auto === true;

/** A BCP 47 language code: the language and optional subtags — `ru`, `en`, `pt-BR`, `zh-Hant`. */
const LANGUAGE_CODE = locale.LANGUAGE_CODE;

/**
 * The language the agent works in in the project — via the github skill's language module, the same one the skills'
 * scripts use: `language` of the manifest; no field or no manifest — `en`, the flow's language.
 */
const languageOf = (root: string) => locale.projectLanguage(root);

/** Lines with the project's mode and language in `check` output: the session start (hook) sees them. */
const modeLines = (root: string) => [
  `  tasks: ${autoOf(root) ? "entirely by itself" : "with permission"}`,
  `  language: ${languageOf(root)}`,
];

const CLONE_NOTE =
  "an Elves clone: the flow isn't installed into it — the canon is at its root";

/**
 * An Elves clone: of the install it gets only the manifest — the mode, the language and the fields the project writes
 * (`env`, `batch`), carried over by the same rule as in a project (`manifestText`); the cloud session's hook of a
 * previous version goes, as in a project (`oldCloudHook`).
 */
function installClone(root: string, auto: boolean, language: string) {
  const file = path.join(root, MANIFEST);
  const text = manifestText(root, auto, language);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  note(`${MANIFEST} — auto: ${auto}, language: ${language}; ${CLONE_NOTE}`);
  oldCloudHook(root);
}

/**
 * The npm version of this package — the release the install runs from (`toRelease`: the tag the launcher restarted to,
 * the npm package's own version); a clone and the launcher from main without releases have none (#558, question 5).
 */
const ownVersion = () => (release ? npmVersion(release) : null);

/** This package in the output: the release tag, otherwise its SHA. */
const ownLabel = () => release ?? short(sourceSha(SRC)) ?? "SHA unknown";

/** The project's PACKAGE in package.json — devDependencies or dependencies: the spec; none — undefined. */
function projectPackage(root: string): string | undefined {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf8"),
    );
    const spec: unknown =
      pkg?.devDependencies?.[PACKAGE] ?? pkg?.dependencies?.[PACKAGE];
    return typeof spec === "string" ? spec : undefined;
  } catch {
    return undefined;
  }
}

/** The project's package version for the output: the release tag of an exact version, otherwise the spec as is. */
const shownPackage = (spec: string | undefined) =>
  spec === undefined ? `without ${PACKAGE}` : (releaseTag(spec) ?? spec);

/**
 * The fields of a project's manifest the project writes itself — the task stack settings (`env`, the task-env skill)
 * and the dispatcher's batches (`batch`, the github skill's `task queue`, epic #645): the install carries them over.
 */
const CARRIED_FIELDS = ["env", "batch"] as const;

/**
 * The manifest the install writes — of a thin project and an Elves clone alike (#672): auto and language, the
 * CARRIED_FIELDS of the current manifest as they are.
 */
function manifestText(root: string, auto: boolean, language: string) {
  const m = readManifest(root);
  const carried = CARRIED_FIELDS.filter((k) => m[k] !== undefined).map((k) => [
    k,
    m[k],
  ]);
  return (
    JSON.stringify(
      { auto, language, ...Object.fromEntries(carried) },
      null,
      2,
    ) + "\n"
  );
}

/**
 * The project's manifest (`manifestText`). A dry run doesn't compare
 * the values: auto and language edited by hand don't make the install behind.
 */
function projectManifest(root: string, auto: boolean, language: string) {
  const file = path.join(root, MANIFEST);
  if (dry) {
    if (!existsSync(file)) change("+", file);
  } else {
    const text = manifestText(root, auto, language);
    if (!existsSync(file) || readFileSync(file, "utf8") !== text) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
      touch(MANIFEST);
    }
  }
}

/** How long `bun install` may install the dependencies: a big project with a cold cache — minutes. */
const PM_TIMEOUT = 600_000;

/**
 * The project's version of the package — PACKAGE of this release (`ownVersion`) in devDependencies of package.json, an
 * exact version (#558, question 1): the harness and the skills' scripts of its tests and CI. The edit keeps the
 * indentation and the key order, a new key goes to its alphabetical place; in dependencies it stays there. Then
 * `bun install` installs it and updates Bun's lockfile (`packageManager` of the github skill); without one — only
 * package.json and a line with the command: the install doesn't create a lockfile the project doesn't keep. `bun install`
 * failed (no network, an agent's sandbox) — a warning with the command: package.json is right, the
 * lockfile follows it. No package.json — nothing to pin: no scripts or tests on JS. No version (a clone, the launcher
 * from main without releases) — the dependency stays as is, a missing one is a warning (#558, question 5).
 */
function packageDependency(root: string, version: string | null) {
  const file = path.join(root, "package.json");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(text);
  } catch {
    return; // packageScripts names it
  }
  const section =
    asObject(pkg.dependencies)?.[PACKAGE] !== undefined
      ? "dependencies"
      : "devDependencies";
  const deps = asObject(pkg[section]) ?? {};
  const have = deps[PACKAGE];
  if (!version) {
    if (have === undefined)
      warn(
        `package.json — ${PACKAGE} isn't added: this installer isn't a release (a clone or no releases yet) — a release adds it: ${RUN} install`,
      );
    return;
  }
  if (have === version) return;
  const was = typeof have === "string" ? `${have} → ` : "";
  if (dry)
    return void change("~", file, {
      note: `${PACKAGE} ${was || "none → "}${version}`,
    });
  const entries = Object.entries(deps);
  const at = entries.findIndex(([name]) => name > PACKAGE);
  if (have === undefined)
    entries.splice(at < 0 ? entries.length : at, 0, [PACKAGE, version]);
  pkg[section] =
    have === undefined
      ? Object.fromEntries(entries)
      : { ...deps, [PACKAGE]: version };
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? 2;
  writeFileSync(
    file,
    JSON.stringify(pkg, null, indent) + (text.endsWith("\n") ? "\n" : ""),
  );
  touch("package.json");
  const pm = packageManager(root);
  const cmd = "bun install";
  if (!pm.lockfile)
    return note(
      `package.json — ${PACKAGE} ${was}${version}; no lockfile — install the dependencies: ${cmd}`,
    );
  const r = spawnSync("bun", ["install"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: PM_TIMEOUT,
  });
  if (r.error || r.status !== 0) {
    const why = r.error
      ? r.error.message
      : (
          `${r.stderr}\n${r.stdout}`
            .split("\n")
            .find((l) => /error/i.test(l)) ??
          `exit code ${r.status ?? r.signal}`
        ).trim();
    return warn(
      `package.json — ${PACKAGE} ${was}${version}, but ${pm.lockfile} isn't updated: ${cmd} — ${why}; run it yourself`,
    );
  }
  touch(pm.lockfile);
  note(`package.json, ${pm.lockfile} — ${PACKAGE} ${was}${version} (${cmd})`);
}

/**
 * The project's thin flow (#552): the manifest, the shim, the ask rules of a project without auto
 * and `.worktreeinclude` (#840), the package.json scripts, the package version and the `.gitignore` exceptions; the
 * cloud session's hook and the AGENTS.md block of a previous version go (`oldCloudHook`, `oldAgentsBlock`); `bun install` runs after every package.json
 * edit. auto and language — the project's mode and language; only `install` sets them (a flag or a question in the
 * terminal), `update` and `check` go with the manifest's previous value.
 */
function installProject(
  root: string,
  auto = autoOf(root),
  language = languageOf(root),
) {
  projectManifest(root, auto, language);
  slotShim(root);
  oldAgentsBlock(root);
  oldCloudHook(root);
  askRules(root, auto);
  worktreeInclude(root);
  packageScripts(root);
  turboEnv(root);
  composeOutsideQueue(root);
  packageDependency(root, ownVersion());
  gitignoreFlow(root);
}

/**
 * What a previous version kept in `~/.agents` (until #957) goes: the copy or the link to the clone `~/.agents/elves`, its
 * manifest and the skills the manifest lists in `~/.agents/skills` — links into the installed Elves, before the plugin
 * copies. A skill not in the manifest is someone else's (`bunx skills` puts its own there), and stays; `skills/` and
 * `~/.agents` go if nothing is left in them. The manifest goes last: a repeat of a run cut off midway still knows the
 * skills. A rule of `~/.claude/settings.json` that names a removed skill's path is the owner's — named with the new path,
 * the file isn't touched. A transition (TRANSITIONS).
 */
function oldAgentsDir(home: string) {
  const skills = (readManifest(home).skills ?? []).map(
    (name) => `.agents/skills/${name}`,
  );
  const found = [...skills, OLD_CANON, MANIFEST].filter((rel) =>
    lstat(path.join(home, rel)),
  );
  if (!found.length) return;
  for (const rel of found) {
    const why = `a previous version's: Elves on the machine is ~/${PLUGIN}`;
    if (dry) change("-", path.join(home, rel), { note: why });
    else {
      remove(path.join(home, rel));
      note(`~/${rel} — removed: ${why}`);
    }
  }
  if (dry) return;
  for (const dir of [".agents/skills", ".agents"].map((rel) =>
    path.join(home, rel),
  ))
    if (lstat(dir)?.isDirectory() && !readdirSync(dir).length)
      rmSync(dir, { recursive: true });
  const settings = path.join(home, ".claude/settings.json");
  const text = existsSync(settings) ? readFileSync(settings, "utf8") : "";
  if (skills.some((rel) => text.includes(`${rel}/`)))
    warn(
      `~/.claude/settings.json names ~/.agents/skills/<name> in your rules — the path is ~/${PLUGIN}/skills/<name> now: change it yourself, install doesn't`,
    );
}

/**
 * The `elves` command a previous version put on the terminal's PATH (#632, until #958) — in `~/.local/bin` or a
 * directory of PATH inside the home directory: with `--link` a symlink to the clone's `bin/elves.ts`, otherwise a shim
 * to the machine's release through bunx. The agent's `elves` is the plugin's `bin/elves` now, and Claude Code puts the
 * plugin's `bin/` at the end of the Bash tool's PATH: the old command comes before it and would run the release it was
 * written for. So it goes — only ours (`ownCommand`); someone else's `elves` — a script of the user's, a global package
 * — stays and isn't named, the install doesn't read PATH for anything else. In a terminal the command is `RUN <command>`.
 */
const COMMAND = "elves";
/** The line of the previous version's shim by which the install knows its own file. */
const COMMAND_MARK = "# Elves: the machine's elves command";
/** What the install and a dry run say about the previous version's command. */
const OLD_COMMAND_NOTE = `the elves command of a previous version: the agent's elves is the plugin's bin/elves, in a terminal — ${RUN} <command>`;

/** PATH directories: absolute, in order, without repeats. */
const pathDirs = () => [
  ...new Set(
    (process.env.PATH ?? "")
      .split(path.delimiter)
      .filter((d) => path.isAbsolute(d))
      .map((d) => path.resolve(d)),
  ),
];

/** Under dir, dir itself aside — by the path as given or by the real one (macOS /var → /private/var). */
function inside(dir: string, p: string) {
  const real = (x: string) => {
    try {
      return realpathSync(x);
    } catch {
      return x;
    }
  };
  return [
    [dir, p],
    [real(dir), real(p)],
  ].some(([d, x]) => {
    const rel = path.relative(d!, x!);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  });
}

/**
 * The previous version's own command: a symlink to a clone's `bin/elves.ts` — not into node_modules, that is a global
 * package or bunx's `.bin`; a clone gone or moved too — or a file with COMMAND_MARK.
 */
function ownCommand(file: string) {
  const st = lstat(file);
  if (st?.isSymbolicLink()) {
    const to = path.resolve(path.dirname(file), readlinkSync(file));
    return (
      /(?:^|\/)bin\/elves\.ts$/.test(to) &&
      !to.split("/").includes("node_modules")
    );
  }
  if (!st?.isFile() || st.size > 4096) return false;
  try {
    return readFileSync(file, "utf8").includes(COMMAND_MARK);
  } catch {
    return false;
  }
}

/**
 * The command of a previous version goes (see COMMAND): from `~/.local/bin` and the directories of PATH inside the home
 * directory. A transition (TRANSITIONS).
 */
function oldCommand(home: string) {
  const dirs = new Set([
    path.join(home, ".local/bin"),
    ...pathDirs().filter((d) => inside(home, d)),
  ]);
  for (const file of [...dirs]
    .map((d) => path.join(d, COMMAND))
    .filter(ownCommand)) {
    const rel = path.relative(home, file);
    if (dry) change("-", file, { note: OLD_COMMAND_NOTE });
    else {
      rmSync(file, { force: true });
      note(
        `${rel.startsWith("..") ? file : `~/${rel}`} — removed: ${OLD_COMMAND_NOTE}`,
      );
    }
  }
}

/**
 * The machine (#557): the plugin with the canon (`installPlugin`) and Claude Code's rules `~/.claude/rules/elves*.md`
 * (`claudeRules`); what a previous version put goes — the skill links of `~/.claude/skills` (`oldSkillLinks`), the hooks
 * of `~/.claude/settings.json` (`oldHooks`), its files in `~/.agents` (`oldAgentsDir`) and the `elves` command on the
 * terminal's PATH (`oldCommand`). The plugin comes before them: the sandbox refuses it — the previous layout still works.
 * @returns false — nothing is installed (`installPlugin`)
 */
function installGlobal(src: string, linkMode: boolean): boolean {
  const home = os.homedir();
  if (!installPlugin(src, home, linkMode)) return false;
  claudeRules(src, home);
  oldSkillLinks(home, readManifest(home).skills ?? [], sourceSkills(src));
  oldHooks(home);
  oldAgentsDir(home);

  // The default location of the personal configuration. ELVES_CONFIG_DIR is deliberately not read here: the
  // variable overrides the whole directory and needs no symlink — the skills' scripts look where it points
  // (tests/standards/scripts/config-dir).
  const priv = process.env.ELVES_PRIVATE;
  if (priv) {
    const dst = path.join(home, CONFIG);
    const st = lstat(dst);
    if (st && !st.isSymbolicLink())
      warn(
        `~/${CONFIG} already exists and isn't a symlink — move its contents to ${priv} and remove it`,
      );
    else if (dry) {
      if (!st || readlinkSync(dst) !== priv) change(st ? "~" : "+", dst);
    } else {
      if (st) rmSync(dst);
      mkdirSync(path.dirname(dst), { recursive: true });
      symlinkSync(priv, dst);
      note(`${CONFIG} → ${priv}`);
    }
  }
  // the last step: an agent's sandbox may refuse a directory of PATH — the plugin and the rules are in place
  oldCommand(home);
  return true;
}

/** A dry-run install: what it would change. */
function dryRun(fn: () => void) {
  dry = [];
  try {
    fn();
    return dry;
  } finally {
    dry = null;
  }
}

/** List lines, capped at MAX_LINES. */
function capped(lines: string[]) {
  return lines.length > MAX_LINES
    ? [...lines.slice(0, MAX_LINES), `  … and ${lines.length - MAX_LINES} more`]
    : lines;
}

/**
 * Dry-run changes as `  ~ path` lines; on the machine the path is from `~/`, outside the home directory (a `--link`
 * clone) — absolute.
 */
function changeLines(changes: Change[], root: string, global: boolean) {
  const shown = (p: string) => {
    const rel = path.relative(root, p);
    return !global ? rel : rel.startsWith("..") ? path.resolve(p) : `~/${rel}`;
  };
  return changes.map(
    (c) =>
      `  ${c.op} ${shown(c.path)}${c.path.endsWith("/") ? "/" : ""}${c.note ? ` — ${c.note}` : ""}`,
  );
}

/**
 * behind — falls behind: update will install something new; ignored — the project's git ignores flow files: update
 * will add exceptions; compose — the project's compose file breaks task isolation: update won't fix it; spec — the
 * project has standards or architecture without a `test:spec` script: update won't add it; run — the text names a
 * command to run; ttl — the machine's line about the prompt cache TTL with the owner's command (`cacheTtlLines`);
 * cleanup — the machine's line about the transcript cleanup with the owner's command (`cleanupLines`).
 */
interface Result {
  code: 0 | 1 | 2;
  text: string;
  absent?: boolean;
  behind?: boolean;
  ignored?: boolean;
  /**
   * The project isn't on Bun, depends on another test runner or a package a Bun built-in replaces, or runs Playwright
   * under Node (`bunStack`): update won't fix it.
   */
  stack?: boolean;
  compose?: boolean;
  spec?: boolean;
  /** Tests register exit handlers `bun test` doesn't call (`exitLines`). */
  exit?: boolean;
  /** The project manifest is missing in the checkout (#681). */
  manifest?: boolean;
  /** The project manifest isn't in git (#681). */
  untracked?: boolean;
  run?: boolean;
  ttl?: boolean;
  cleanup?: boolean;
}

/**
 * The project's compose file against the task isolation rules (the task-env skill, tests/capabilities/task-env/stacks): a `❌`
 * line per violation, `!` — a warning, `○` — not checked (no docker compose, the config doesn't parse): neither is a
 * violation, and the exit code of `check` doesn't change. No compose file — no lines, the script doesn't start. The script runs under the
 * same Bun as the installer.
 */
function composeCheck(root: string): { lines: string[]; violations: boolean } {
  const file = COMPOSE_FILES.find((f) => existsSync(path.join(root, f)));
  if (!file) return { lines: [], violations: false };
  const r = spawnSync(
    process.execPath,
    ["--no-env-file", TASK_ENV, "check", root],
    { encoding: "utf8", timeout: TASK_ENV_TIMEOUT },
  );
  const notChecked = (why: string) => ({
    lines: [`  ○ ${file}: not checked — ${why}`],
    violations: false,
  });
  if (r.error) return notChecked(`task-env: ${r.error.message}`);
  const lines = r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => `  ${l}`);
  if (r.status === 0)
    return {
      lines: lines.filter((l) => l.startsWith("  !")),
      violations: false,
    };
  if (r.status === 1 || (r.status === 2 && lines.length))
    return { lines, violations: r.status === 1 };
  return notChecked(
    `task-env: ${r.stderr.trim().split("\n")[0] || `exit code ${r.status ?? r.signal}`}`,
  );
}

/**
 * The rule the stack lines name (epic #906): Elves runs and is checked under one stack — the canon says it with this
 * check as its mechanism.
 */
const BUN_RULE =
  "Elves is for projects on Bun (the canon's stack: Claude Code, Bun, GitHub)";
/** Test runners the stack replaces with `bun test`: a package.json dependency of the project — a `❌` line. */
const FOREIGN_RUNNERS = ["vitest", "jest"];
/** The dependency sections of a package.json. */
const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
/** The reference of Bun's built-in tools: its table of replacements is the one `check` reads (`bunBuiltins`). */
const BUILTINS_DOC = "docs/bun.md";
/** The rule the built-in lines name (epic #906, design 1): the reference on the machine, where the canon is. */
const BUILTIN_RULE = `Elves projects use Bun's built-in tools, not the packages they replace (~/${PLUGIN}/${BUILTINS_DOC})`;
/** The rule the Playwright lines name (epic #906, design 2; #917): the same reference, its section on Playwright. */
const PLAYWRIGHT_RULE = `Playwright's runner runs under Bun, its specs as ES modules (~/${PLUGIN}/${BUILTINS_DOC})`;

/**
 * The Bun this Elves needs — `engines.bun` of its package.json: Bun itself doesn't apply the field (#830). The machine's
 * copy carries no package.json — null: the release the check restarts from compares.
 */
function bunRange(): string | null {
  const file = path.join(SRC, "package.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")).engines?.bun ?? null;
}

/**
 * The version when it is below the range, or null; a canary counts as its release (`1.5.1-canary.3` — 1.5.1), not a
 * version (`latest`) — nothing to compare.
 */
function bunBelow(version: string, range: string): string | null {
  const exact = /^\d+\.\d+\.\d+/.exec(version)?.[0];
  return exact && !Bun.semver.satisfies(exact, range) ? exact : null;
}

/** What an older Bun lacks — the reason in both lines of the lower bound. */
const BUN_LACKS = "an older Bun has no bun lint";

/** `check -g`: the machine's Bun — the one this check runs under — below `bunRange`: a `❌` line with the step. */
function machineBunLines(): string[] {
  const range = bunRange();
  const old = range && bunBelow(Bun.version, range);
  return old
    ? [
        `  ❌ Bun ${old} on the machine: Elves needs Bun ${range} — ${BUN_LACKS}; the owner updates it: bun upgrade`,
      ]
    : [];
}

/** The Bun of the project's `packageManager` below `bunRange`: a `❌` line with the step. */
function projectBunLines(version: string | null): string[] {
  const range = bunRange();
  if (!version || !range || !bunBelow(version, range)) return [];
  const step = bunBelow(Bun.version, range)
    ? "bun upgrade, then its version in the field and bun install"
    : `"packageManager": "bun@${Bun.version}", bun install`;
  return [
    `  ❌ package.json: "packageManager": "bun@${version}" — Elves needs Bun ${range}, ${BUN_LACKS}; ${step}`,
  ];
}

/**
 * Whether a package.json command runs `playwright test` under Node: its bin goes by the shebang, and only `bun --bun`
 * (`bunx --bun`, `bun --bun x`) puts the runner, its config and fixtures under Bun. The command is cut at the shell's
 * separators and quotes — a slot shim's `. .agents/slot.sh && <command>` and a `slot '<command>'` string alike — and a
 * piece with `playwright test` (the bin, by name or path) must have `--bun` before it; another subcommand of the bin
 * (`install`, `show-trace`, `merge-reports`) doesn't load the project's code and isn't held.
 */
function playwrightUnderNode(command: string): boolean {
  return command.split(/&&|\|\||[;|&'"`()\n]/).some((piece) => {
    const at = /(?:^|[\s/])playwright\s+test(?=\s|$)/.exec(piece)?.index;
    return (
      at !== undefined && !/(?:^|\s)--bun(?=\s|$)/.test(piece.slice(0, at))
    );
  });
}

/**
 * The table of Bun's built-in tools in the reference `docs/bun.md` of this Elves (`SRC`): a row
 * `` | `pkg`, `pkg` | built-in | [page](url) | `` — the packages, what replaces them and Bun's page on it, in the table's
 * order. One table for the check and the reference: the agent gets it as a rule with package.json, `check` reads it
 * here. A row without packages or a page — the header, the separator — isn't a replacement; no reference — none.
 */
function bunBuiltins(
  src: string,
): { packages: string[]; builtin: string; docs: string }[] {
  let md: string;
  try {
    md = readFileSync(path.join(src, BUILTINS_DOC), "utf8");
  } catch {
    return [];
  }
  return md.split("\n").flatMap((line) => {
    const cells = /^\|(.*)\|[ \t]*$/
      .exec(line)?.[1]!
      .split("|")
      .map((c) => c.trim());
    if (!cells || cells.length < 3) return [];
    const packages = [...cells[0]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    const docs = /\]\((https:\/\/[^)\s]+)\)/.exec(cells[2]!)?.[1];
    return packages.length && docs
      ? [{ packages, builtin: cells[1]!.replaceAll("`", ""), docs }]
      : [];
  });
}

/**
 * The project's package.json files: tracked and the untracked git doesn't ignore, outside `node_modules` (a workspace
 * without `.gitignore` would list every installed package); the root one first. Not git — the root one.
 */
function packageFiles(root: string): string[] {
  try {
    const out = git(
      root,
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ":(glob)**/package.json",
      ":(exclude,glob)**/node_modules/**",
    );
    return [...new Set(out.split("\0").filter(Boolean))].sort(
      (a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b),
    );
  } catch {
    return existsSync(path.join(root, "package.json")) ? ["package.json"] : [];
  }
}

/**
 * The project's stack (epic #906, design 4): Elves is for projects on Bun, and this check holds it, not the text. A
 * mismatch the project fixes in a task of its own, `update` doesn't: `❌` lines, as the compose file and `test:spec`.
 * `packageManager` of another manager — the project isn't on Bun; a lockfile of another manager — each by its file;
 * both — the answer of `packageManager` of the github skill, Bun or not Bun (the field and the lockfiles are its,
 * tests/standards/scripts/package-manager). `vitest` or `jest` in the dependencies of any package.json of the project
 * (`packageFiles`) — the runner is `bun test`. No field isn't a mismatch: `bun init` doesn't write it, the lockfiles
 * tell. No package.json — no JS stack to hold, no lines. `notBun` — the field and lockfile lines: `install` refuses
 * with them before any change; a runner doesn't stop it — the project is on Bun, its tests move in a task.
 * A package of the table of Bun's built-in tools (`bunBuiltins`) in the dependencies of any package.json — a `❌` line
 * with the package, its replacement and Bun's page (design 1), `install` goes on as with a runner, and no package is an
 * exception (#999). Playwright's runner goes under Bun too (#917), so a package.json with `@playwright/test` in its
 * dependencies is `"type": "module"` — Playwright under Bun loads a CommonJS package's `.ts` specs as JavaScript, and
 * type syntax fails — and its scripts run `playwright test` under `bun --bun` (`playwrightUnderNode`): otherwise `❌` lines, `install` goes on. So it does with a `packageManager` whose
 * Bun is below the one Elves needs (`projectBunLines`, #830).
 */
function bunStack(root: string): {
  lines: string[];
  notBun: string[];
} {
  const pm = packageManager(root);
  const step = `"packageManager": "bun@${Bun.version}", bun install`;
  const manager = pm.field
    ? [
        `  ❌ package.json: the project isn't on Bun — "packageManager": ${JSON.stringify(pm.field)}; ${BUN_RULE}; move it to Bun: ${step}`,
      ]
    : [];
  const lockfiles = pm.foreign.map(
    (f) =>
      `  ❌ ${f}: another package manager's lockfile — ${BUN_RULE}; bun install moves its versions into Bun's lockfile, then remove ${f}`,
  );
  const builtins = bunBuiltins(SRC);
  const runners: string[] = [];
  const replaced: string[] = [];
  const e2e: string[] = [];
  for (const file of packageFiles(root)) {
    let pkg: Record<string, unknown>;
    try {
      pkg =
        asObject(JSON.parse(readFileSync(path.join(root, file), "utf8"))) ?? {};
    } catch {
      continue; // gone from the checkout or not JSON — no dependencies to read
    }
    const sectionOf = (name: string) =>
      DEPENDENCY_SECTIONS.find((s) => asObject(pkg[s])?.[name] !== undefined);
    for (const name of FOREIGN_RUNNERS) {
      const section = sectionOf(name);
      if (section)
        runners.push(
          `  ❌ ${file}: ${name} in ${section} — ${BUN_RULE}; the tests run with bun test: move them to bun:test, remove ${name}`,
        );
    }
    for (const { packages, builtin, docs } of builtins) {
      for (const name of packages) {
        const section = sectionOf(name);
        if (!section) continue;
        replaced.push(
          `  ❌ ${file}: ${name} in ${section} — Bun has it built in: ${builtin} (${docs}); ${BUILTIN_RULE}; moving to it is a task of its own in the project, not an edit in this session, then remove ${name}`,
        );
      }
    }
    const playwright = sectionOf("@playwright/test");
    if (!playwright) continue;
    if (pkg.type !== "module")
      e2e.push(
        `  ❌ ${file}: @playwright/test in ${playwright} without "type": "module" — Playwright under Bun loads the package's .ts specs as JavaScript, and type syntax fails ("errors building"); ${PLAYWRIGHT_RULE}; "type": "module" in ${file}, its CommonJS files — .cjs`,
      );
    for (const [name, command] of Object.entries(asObject(pkg.scripts) ?? {})) {
      if (typeof command === "string" && playwrightUnderNode(command))
        e2e.push(
          `  ❌ ${file}: the script ${name} runs playwright test under Node, by its bin's shebang — the config, fixtures and factories don't get Bun's built-ins; ${PLAYWRIGHT_RULE}; bun --bun playwright test`,
        );
    }
  }
  const notBun = [...manager, ...lockfiles];
  return {
    lines: [
      ...notBun,
      ...projectBunLines(pm.version),
      ...runners,
      ...replaced,
      ...e2e,
    ],
    notBun,
  };
}

/**
 * `process.on("exit")` in the code `bun test` runs (exit-handlers.ts of the spec skill): the runner doesn't call it, and
 * the server or the directory it was to clean up stays after every run (tests/capabilities/slot/leftovers). `❌` lines
 * with the replacement; `update` doesn't fix the project's tests.
 */
const exitLines = (root: string): string[] =>
  exitHandlers(root).map(
    ({ file, line, event }) =>
      `  ❌ ${file}:${line}: process.on("${event}") — bun test doesn't call it, and what it cleans up stays after the run; put it into afterAll, for the whole run — afterAll of a preload in bunfig.toml`,
  );

/**
 * The project's test runner — `bun test` (epic #906: no Vitest or Jest): a package.json command that calls it, the
 * `test:spec` command over the spec roots and the filter that excludes a root from `test` (`--path-ignore-patterns`
 * repeats, it adds to the ones `test` already has).
 */
const BUN_TEST = {
  re: /^bun test\b/,
  spec: "bun test",
  exclude: (dir: string) => `--path-ignore-patterns='${dir}/**'`,
};

/**
 * The project's fast checks: with standards or architecture (`specRoots` of the github skill) the root package.json
 * needs a `test:spec` script — without it `github pr premerge` checks the merge with a moved main by typecheck alone
 * or by nothing, and a standard broken by two green PRs reaches main (#442). A mismatch that update doesn't fix — the
 * commands are the project's: a `❌` line with the ready scripts, in the slot wrapper `packageScripts` puts (its
 * `slotWrap`). `test:spec` — `bun test` over the roots the project has, whatever runner its `test` calls; next to it —
 * `test` with the same roots excluded by bun test's filter, added to the command under the wrapper (`unslot`): the roots
 * run once, in `test:spec` (the spec skill, "Wiring into a repository"). `test` doesn't run them (names them already) or
 * there is none — `test:spec` alone; `test` isn't a single `bun test` call — the exclusion in words.
 * With `test:spec` in place, a `test` that is a single `bun test` call and doesn't name a root runs it a second time — an
 * `○` line with the same ready `test` (#487): extra time, not a hole in the check, so neither the exit code nor
 * `missing`. Any other `test` (turbo, a chain) — no line: its text doesn't tell what it runs. An exclusion in the
 * runner's config isn't seen in the text either — accepted noise: the ready line puts the exclusion in the script.
 */
function specScript(root: string): { lines: string[]; missing: boolean } {
  const roots = specRoots(root);
  let pkg: { scripts?: Record<string, unknown> } = {};
  try {
    pkg =
      JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) ?? {};
  } catch {
    // no package.json or not JSON — no scripts
  }
  if (!roots.length) return { lines: [], missing: false };
  const test =
    typeof pkg.scripts?.test === "string"
      ? unslot(pkg.scripts.test)
      : undefined;
  const byTest = test !== undefined && BUN_TEST.re.test(test);
  // the roots test runs too — they would run twice, in test and in test:spec
  const twice =
    test === undefined ? [] : roots.filter((dir) => !test.includes(dir));
  // a filter goes to a single runner call only: after `&&` or a pipe it would reach another command
  const filtered =
    test !== undefined && byTest && twice.length && !/[;&|<>`$()]/.test(test)
      ? `"test": ${JSON.stringify(slotWrap([test, ...twice.map(BUN_TEST.exclude)].join(" ")))}`
      : undefined;
  if (pkg.scripts?.["test:spec"])
    return {
      lines: filtered
        ? [
            `  ○ package.json: test repeats test:spec — runs ${twice.join(", ")} a second time; put in "scripts": ${filtered}`,
          ]
        : [],
      missing: false,
    };
  const spec = `"test:spec": ${JSON.stringify(slotWrap([BUN_TEST.spec, ...roots].join(" ")))}`;
  const lead = `  ❌ package.json: no test:spec script — pr premerge doesn't run ${roots.join(", ")} on the merge with a moved main`;
  if (!twice.length)
    return { lines: [`${lead}; add to "scripts": ${spec}`], missing: true };
  if (!filtered)
    return {
      lines: [
        `${lead}; add to "scripts": ${spec}; exclude ${twice.join(", ")} from test with the runner's filter — they don't run twice`,
      ],
      missing: true,
    };
  return {
    lines: [
      `${lead}; put in "scripts" — test without them, they don't run twice: ${spec}, ${filtered}`,
    ],
    missing: true,
  };
}

/** Where a batch project's CI is described: the spec skill on the machine (`install -g`). */
const BATCHES_DOC = `~/${PLUGIN}/skills/spec/ci.md, «Batches»`;
/** A batch branch for a workflow's `on.pull_request` filter — the name `task queue` gives (the github skill). */
const BATCH_SAMPLE = "batch/2026-01-01-1";

/**
 * Whether a workflow gets a run on a PR into `base`, by its `on:` (tests/standards/scripts/pr-workflow-run): `yes`, `no` or
 * `unknown` — not decidable without the PR's diff and event. `pull_request` as a string, in an array, a key with
 * filters or null; `pull_request_target` runs in the base, not on the PR's head — `no`. The branch filter goes first: a
 * base it filters out gets no run whatever the diff. Its patterns — GitHub's filter pattern cheat sheet: in order, `!`
 * at the start drops what the earlier ones took, a later pattern takes it back; `*` — anything but `/`, `**` — anything,
 * `?`, `+` and `[…]` — as in a regex; a pattern that isn't one takes nothing. Then a paths filter and `types` without
 * `synchronize` — `unknown`. What follows from the answer is the reader's: `batchCi` — a `❌` line on `yes` and on
 * `unknown` into a batch branch (a PR into it starts no workflow). A copy — PR_RUN in skills/ci-wait/scripts/wait-ci.sh
 * (`ci-wait pr` waits on `yes`): ci-wait and the installer don't import each other (tests/standards/scripts/skill-imports),
 * both answer by one table.
 */
export function prRun(on: unknown, base: string): "yes" | "no" | "unknown" {
  const list = (v: unknown) => [v].flat();
  const takes = (patterns: unknown[]) => {
    let taken = false;
    for (const p of patterns) {
      if (typeof p !== "string") continue;
      const negated = p.startsWith("!");
      let re: RegExp;
      try {
        re = new RegExp(
          `^${(negated ? p.slice(1) : p).replace(/[.^$(){}|\\]/g, "\\$&").replace(/\*\*?/g, (m) => (m === "**" ? ".*" : "[^/]*"))}$`,
        );
      } catch {
        continue;
      }
      if (re.test(base)) taken = !negated;
    }
    return taken;
  };
  let filter: unknown;
  if (typeof on === "string" || Array.isArray(on)) {
    if (!list(on).includes("pull_request")) return "no";
    filter = {};
  } else if (
    on &&
    typeof on === "object" &&
    Object.hasOwn(on, "pull_request")
  ) {
    filter = (on as Record<string, unknown>).pull_request ?? {};
  } else return "no";
  if (!filter || typeof filter !== "object" || Array.isArray(filter))
    return "unknown";
  const f = filter as Record<string, unknown>;
  if (
    Object.hasOwn(f, "branches")
      ? !takes(list(f.branches))
      : Object.hasOwn(f, "branches-ignore") && takes(list(f["branches-ignore"]))
  )
    return "no";
  if (Object.hasOwn(f, "paths") || Object.hasOwn(f, "paths-ignore"))
    return "unknown";
  if (Object.hasOwn(f, "types") && !list(f.types).includes("synchronize"))
    return "unknown";
  return "yes";
}

/** A workflow's triggers (`Bun.YAML`); not YAML — null: GitHub doesn't run it. */
function workflowOf(text: string): { on?: unknown } | null {
  try {
    const wf: unknown = Bun.YAML.parse(text);
    return wf && typeof wf === "object" ? wf : null;
  } catch {
    return null;
  }
}

/**
 * A batch project's CI (`"batch": true` in the manifest, epic #645; `batchProject` of the locale module — the same
 * answer as `task queue`'s), a thin project's and an Elves clone's alike (#672): a PR into the batch branch starts no
 * workflow (#676) — its gate is the checks the executor
 * runs before a commit and `pr premerge`, the full CI is the release PR's and `main`'s (`BATCHES_DOC`); a run on every
 * task PR repeats what the executor ran and holds its slot. A mismatch update doesn't fix, as the compose file and
 * `test:spec`: a `❌` line per workflow of `.github/workflows/*.y(a)ml` that by `prRun` runs on a PR into a batch
 * branch — `yes`, or `unknown` (a paths filter, `types` without `synchronize`): it may run, the line says so. `no` —
 * no line: a branch filter that leaves the batch branch out, push only, `pull_request_target`. A workflow that doesn't
 * parse runs nothing on GitHub either. Not a batch project — CI isn't read.
 */
function batchCi(root: string): { lines: string[]; missing: boolean } {
  if (!locale.batchProject(root)) return { lines: [], missing: false };
  const dir = ".github/workflows";
  let files: string[] = [];
  try {
    files = readdirSync(path.join(root, dir))
      .filter((f) => /\.ya?ml$/.test(f))
      .sort();
  } catch {
    // no workflows — nothing runs on a PR into a batch branch
  }
  const lines: string[] = [];
  for (const f of files) {
    const run = prRun(
      workflowOf(readFileSync(path.join(root, dir, f), "utf8"))?.on,
      BATCH_SAMPLE,
    );
    if (run === "no") continue;
    const how = run === "yes" ? "runs" : "may run (by the PR's diff or event)";
    lines.push(
      `  ❌ ${dir}/${f}: on.pull_request ${how} on a PR into a batch branch — its gate is the checks before a commit and pr premerge, the full CI is the release's; add branches-ignore: ['batch/**'] (${BATCHES_DOC})`,
    );
  }
  return { lines, missing: lines.length > 0 };
}

/**
 * The project manifest outside git (#681): another checkout and a fresh worktree don't get it — the
 * github skill refuses to write names there, the project language unknown. `update` puts it into its commit line with
 * the flow files git doesn't track (`committable`). A repository without commits has no other checkout yet — no line;
 * an ignored manifest is a ❌ of `gitignoreFlow`; a staged one goes into the commit; not git — nothing to check.
 */
function manifestGit(root: string): { lines: string[]; missing: boolean } {
  try {
    git(root, "rev-parse", "--verify", "--quiet", "HEAD");
    if (
      !git(root, "ls-files", "--others", "--exclude-standard", "--", MANIFEST)
    )
      return { lines: [], missing: false };
  } catch {
    return { lines: [], missing: false };
  }
  const why =
    "another checkout and a fresh worktree don't see it, the github skill refuses to write names there";
  return {
    lines: [
      `  ❌ ${MANIFEST} — not in git: ${why}; ${RUN} update puts it into the commit`,
    ],
    missing: true,
  };
}

/** The check failed: what and why. */
const unavailable = (global: boolean, e: unknown): Result => ({
  code: 2,
  text: `Elves ${global ? "on the machine" : "in the project"}: check unavailable — ${reason(e)}`,
});

/** The install on the machine (global) or in the project: the root and whether the flow is there. */
function target(global: boolean) {
  const home = os.homedir();
  const root = global ? home : projectRoot();
  // the machine — by the plugin, the canon's rule left without it or the manifest of a previous version; a project — by its manifest: the home directory is the machine's install,
  // not a project, and an Elves clone is the canon itself — its manifest keeps only the mode
  const installed = global
    ? [PLUGIN, RULES.agents, MANIFEST].some((p) => lstat(path.join(root, p)))
    : Boolean(lstat(path.join(root, MANIFEST))) &&
      !samePath(root, home) &&
      !isElvesClone(root);
  return { home, root, installed };
}

/** a < b for versions `1.4.2`: numeric parts, a pre-release suffix aside. */
function olderVersion(a: string, b: string) {
  const [x, y] = [a, b].map((v) =>
    (/^\d+(?:\.\d+)*/.exec(v)?.[0] ?? "").split(".").map(Number),
  );
  for (let i = 0; i < Math.max(x!.length, y!.length); i++)
    if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) < (y![i] ?? 0);
  return false;
}

/**
 * Whether the install on the machine (global) or in the project is behind. This package (SRC, the release —
 * `toRelease`) checks a copy on the machine and a project with a dry-run install, a `--link` clone — against
 * `origin/main`. A project behind — update in the session's task: a few lines.
 */
function check(global: boolean): Result {
  const { home, root, installed } = target(global);
  const where = global ? "on the machine" : "in the project";
  // an Elves clone has nothing to compare against, but the session mode is needed in it — as in a project, and so is
  // the CI of its batches (#672)
  if (!installed && !global && isElvesClone(root)) {
    const batch = batchCi(root);
    const exit = exitLines(root);
    return {
      code: batch.missing || exit.length ? 1 : 0,
      text: [
        `Elves ${where}: not installed — an Elves clone, the canon is at its root`,
        ...batch.lines,
        ...exit,
        ...modeLines(root),
      ].join("\n"),
    };
  }
  // the package is there, the manifest isn't (#681): a fresh worktree or a clone of a project that keeps the manifest
  // out of git — not "not installed": the project language is unknown, the github skill refuses to write names here;
  // without the mode and language lines — the language would be a guess
  const missing =
    !installed && !global && projectPackage(root) !== undefined
      ? locale.missingManifest(root)
      : null;
  if (missing)
    return {
      code: 1,
      manifest: true,
      text: `Elves ${where}: ❌ ${missing} — ${PACKAGE} is in package.json, the github skill refuses to write names without it`,
    };
  if (!installed)
    return { code: 0, text: `Elves ${where}: not installed`, absent: true };
  const machine = global ? machineInstall(home) : {};
  if (machine.clone) return checkLink(home, machine.clone);
  const changes = dryRun(
    () => void (global ? installGlobal(SRC, false) : installProject(root)),
  );
  const fresh = ownLabel();
  // mode and language are project settings: the last lines, the session start (hook) sees them too
  const mode = global ? [] : modeLines(root);
  // warnings — project settings that update doesn't fix: `!` lines, they don't change the exit code
  const warnings = changeLines(
    changes.filter((c) => c.op === "!"),
    root,
    global,
  );
  // the compose file breaks task isolation — a mismatch (code 1) that update doesn't fix either; `○` — not checked
  const compose = global
    ? { lines: [], violations: false }
    : composeCheck(root);
  // standards without test:spec — a mismatch update doesn't add either
  const spec = global ? { lines: [], missing: false } : specScript(root);
  // a batch project's CI that runs on a PR into a batch branch — a mismatch update doesn't fix either
  const batch = global ? { lines: [], missing: false } : batchCi(root);
  // the manifest outside git — a mismatch update's commit line fixes
  const untracked = global ? { lines: [], missing: false } : manifestGit(root);
  // a project not on Bun, with another test runner, a package Bun's built-in replaces or Playwright under Node — a
  // mismatch update doesn't fix either
  const stack = global ? { lines: [], notBun: [] } : bunStack(root);
  // exit handlers bun test doesn't call — the project's tests, a mismatch update doesn't fix either
  const exit = global ? [] : exitLines(root);
  const project = [
    ...stack.lines,
    ...warnings,
    ...compose.lines,
    ...spec.lines,
    ...exit,
    ...batch.lines,
    ...untracked.lines,
    ...mode,
  ];
  const stale = changes.filter((c) => c.op !== "❌" && c.op !== "!");
  const ignored = changes.filter((c) => c.op === "❌");
  if (!stale.length && !ignored.length) {
    const code =
      stack.lines.length ||
      compose.violations ||
      spec.missing ||
      exit.length ||
      batch.missing ||
      untracked.missing
        ? 1
        : 0;
    return {
      code,
      stack: stack.lines.length > 0,
      compose: compose.violations,
      spec: spec.missing,
      exit: exit.length > 0,
      untracked: untracked.missing,
      run: untracked.missing,
      text: [`Elves ${where}: up to date (${fresh})`, ...project].join("\n"),
    };
  }
  const fixable = ignored.some((c) => !c.manual);
  const lost =
    "ignores flow files — they are missing from the commit and other checkouts:";
  const exceptions = fixable ? " — adds exceptions to .gitignore" : "";
  const installedAs = global
    ? (machine.tag ?? short(machine.sha) ?? "without SHA")
    : shownPackage(projectPackage(root));
  const head = stale.length
    ? `Elves ${where}: behind — installed ${installedAs}, latest ${fresh}`
    : `Elves ${where}: up to date (${fresh}), but git ${lost}`;
  // update won't fix a personal rule — what to do is said in the ❌ line; a project's few lines — in the session's task
  const action = global
    ? `${stale.length ? "Update" : "Fix"}: ${RUN} update -g${exceptions}`
    : `${stale.length ? `Update in this session's task — ${PACKAGE} in package.json and the lockfile, a few lines` : "Fix in this session's task"}: ${RUN} update${exceptions}`;
  return {
    code: 1,
    behind: stale.length > 0,
    ignored: ignored.length > 0,
    stack: stack.lines.length > 0,
    compose: compose.violations,
    spec: spec.missing,
    exit: exit.length > 0,
    untracked: untracked.missing,
    run: stale.length > 0 || fixable || untracked.missing,
    text: [
      head,
      ...capped(changeLines(stale, root, global)),
      ...(stale.length && ignored.length ? [`Git ${lost}`] : []),
      ...capped(changeLines(ignored, root, global)),
      ...(stale.length || fixable ? [action] : []),
      ...project,
    ].join("\n"),
  };
}

/**
 * A machine with `--link`: the clone against `origin/main` after `git fetch` — flow files the clone doesn't have yet
 * (the canon of the machine is the clone's: rules, references, skills, the plugin), and missing links (the rules, the plugin). Commits without flow files aren't falling behind.
 */
function checkLink(home: string, clone: string): Result {
  const where = `on the machine (clone ${clone})`;
  let head, main, behind, files;
  try {
    git(clone, "fetch", "--quiet", "origin", "main");
    head = git(clone, "rev-parse", "HEAD");
    main = git(clone, "rev-parse", "origin/main");
    behind = Number(git(clone, "rev-list", "--count", "HEAD..origin/main"));
    files = git(
      clone,
      "diff",
      "--no-renames",
      "--name-status",
      "HEAD...origin/main",
      "--",
      ...FLOW,
    )
      .split("\n")
      .filter(Boolean);
  } catch (e) {
    return {
      code: 2,
      text: `Elves ${where}: check unavailable — ${reason(e)}`,
    };
  }
  const all = dryRun(() => void installGlobal(clone, true));
  // warnings — what update doesn't fix: `!` lines, not falling behind
  const links = all.filter((c) => c.op !== "!");
  const warnings = changeLines(
    all.filter((c) => c.op === "!"),
    home,
    true,
  );
  if (!files.length && !links.length) {
    const ahead = behind
      ? `; origin/main ${short(main)} is ahead by ${behind}, the flow isn't affected`
      : "";
    return {
      code: 0,
      text: [
        `Elves ${where}: up to date (${short(head)}${ahead})`,
        ...warnings,
        ...unreleased(clone),
      ].join("\n"),
    };
  }
  const op = (status: string) =>
    status === "A" ? "+" : status === "D" ? "-" : "~";
  return {
    code: 1,
    behind: true,
    text: [
      `Elves ${where}: behind — clone ${short(head)}, origin/main ${short(main)}`,
      ...capped([
        ...files.map(
          (l) => `  ${op(l.split("\t")[0] ?? "")} ${l.split("\t")[1]}`,
        ),
        ...changeLines(links, home, true),
      ]),
      `Update: ${RUN} update -g`,
      ...warnings,
      ...unreleased(clone),
    ].join("\n"),
  };
}

/**
 * A reminder to the owner on a machine with a `--link` clone: origin/main has flow changes that aren't in the latest
 * release — projects won't get them until it's cut. Only in an Elves clone's session: a release is the owner's step
 * there, in a project's session the line is noise at every start. Not falling behind: it doesn't change the check's
 * code. Can't tell — no line.
 */
function unreleased(clone: string): string[] {
  if (!isElvesClone(projectRoot())) return [];
  const cmd = `release it: bun --no-env-file ${path.join(clone, "bin/elves.ts")} release`;
  try {
    const last = releases("origin", clone).at(-1);
    if (!last) return [`  not in a release: no releases yet — ${cmd}`];
    const n = Number(
      git(
        clone,
        "rev-list",
        "--count",
        "--first-parent",
        `${last.sha}..origin/main`,
        "--",
        ...RELEASED,
      ),
    );
    return n
      ? [`  not in a release: flow commits after ${last.tag} — ${n}; ${cmd}`]
      : [];
  } catch {
    return [];
  }
}

/**
 * The machine's proxy for task addresses (the task-env skill): one Traefik per machine gives containers of task stacks
 * the addresses `<service>.<N>.<project>.localhost` by their labels. Its Compose project is the skill's `proxyName`
 * (`$ELVES_PROXY`, by default `elves-proxy`). A line for `check -g` and the hook: running, not running — with the
 * start command, Docker unavailable — with the reason. No task-env skill or no docker on the machine — no line: without
 * Docker there are no task stacks, and a line in every session would be noise. Asks docker itself — the skill's
 * `proxyRunning` folds "docker not found" into its reason. Doesn't change the check's code — the proxy isn't the flow
 * falling behind.
 */
function proxyLines(home: string): string[] {
  if (!existsSync(path.join(home, PLUGIN, TASK_ENV_SCRIPT))) return [];
  const name = proxyName();
  const r = spawnSync(
    "docker",
    [
      "ps",
      "--all",
      "--filter",
      `label=com.docker.compose.project=${name}`,
      "--filter",
      "label=com.docker.compose.service=traefik",
      "--format",
      "{{.State}}",
    ],
    { encoding: "utf8", timeout: 10_000 },
  );
  const err = r.error as NodeJS.ErrnoException | undefined;
  if (err?.code === "ENOENT") return [];
  if (err || r.status !== 0)
    return [
      `  proxy *.localhost: Docker unavailable — ${err ? (err.code === "ETIMEDOUT" ? "docker didn't answer in 10 s" : err.message) : String(r.stderr).trim().split("\n")[0]}`,
    ];
  if (r.stdout.split("\n").includes("running"))
    return [`  proxy *.localhost: running (${name})`];
  return [
    `  proxy *.localhost: not running — start: bun --no-env-file ~/${PLUGIN}/${TASK_ENV_SCRIPT} proxy up`,
  ];
}

/**
 * Claude Code's prompt cache TTL (#665, docs/prompt-cache.md): subagents write their cache for 5 minutes, and so does the
 * main session on usage credits; after a longer pause — a CI wait of up to 9 minutes, a long test run, the human
 * thinking — the next turn writes the whole context again, at 1.25× input. The hour lifts it at 2× input per write, and
 * by the measurement it pays off. The choice and its price are the owner's: `check -g` and the hook name a TTL not
 * chosen with the owner's command (`ttlCommand`), `install -g` and `update -g` print the same, and none of them touches
 * `~/.claude/settings.json` — as MERGE_HINT. A bucket is chosen when its setting or variable — in the environment or
 * the settings' `env` block — has a value Claude Code accepts (an explicit `5m` is a choice too), or a variable for both
 * buckets is on. `claude` on PATH older than CACHE_TTL_SINCE has no such controls — no line; no `claude` on PATH (the
 * desktop app alone) — the line: the keys are harmless to an older one. A settings file that isn't JSON — no line:
 * Claude Code reports it itself.
 */
const CACHE_TTL = [
  { key: "promptCacheTtl", env: "CLAUDE_CODE_PROMPT_CACHE_TTL" },
  {
    key: "subagentPromptCacheTtl",
    env: "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL",
  },
];
/** The values Claude Code accepts — it ignores any other. */
const CACHE_TTL_VALUES = ["5m", "1h"];
/** Variables `=1` that choose the TTL of both buckets: the hour and forced 5 minutes. */
const CACHE_TTL_BOTH = ["ENABLE_PROMPT_CACHING_1H", "FORCE_PROMPT_CACHING_5M"];
/** The Claude Code version with the TTL settings and variables. */
const CACHE_TTL_SINCE = "2.1.242";

/** The version of `claude` on PATH — `claude --version` prints `2.1.242 (Claude Code)`; unknown — null. */
function claudeVersion(): string | null {
  const r = spawnSync("claude", ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return !r.error && r.status === 0
    ? (/\d+\.\d+\.\d+/.exec(r.stdout)?.[0] ?? null)
    : null;
}

/**
 * The owner's command that sets `keys` in `~/.claude/settings.json` to `value` (Bun — the flow's runtime, no other
 * tool): a key whose value `ok` accepts stays — a repeat writes nothing and prints "<what> already set"; the file
 * before the edit is copied to `.bak`, that taken — `.bak2`, `.bak3`…; the other keys keep their values; prints the
 * copy and what it set. `ok` — a JavaScript function of the key's value, put into the script as is. In single quotes
 * for sh: the script has no `'`.
 */
function settingsCommand(
  what: string,
  keys: string[],
  ok: string,
  value: string | number,
) {
  const v = JSON.stringify(value);
  const js = [
    `const fs=require("node:fs"),f=require("node:os").homedir()+"/.claude/settings.json",keys=${JSON.stringify(keys)},ok=${ok}`,
    'const s=fs.existsSync(f)?JSON.parse(fs.readFileSync(f,"utf8")):{}',
    "const add=keys.filter(k=>!ok(s[k]))",
    `if(!add.length)console.log(${JSON.stringify(`${what} already set:`)},JSON.stringify(Object.fromEntries(keys.map(k=>[k,s[k]]))))`,
    'else{if(fs.existsSync(f)){let b=f+".bak",n=1;while(fs.existsSync(b))b=f+".bak"+(++n);fs.copyFileSync(f,b);console.log("copy:",b)}',
    `for(const k of add)s[k]=${v}`,
    'fs.mkdirSync(require("node:path").dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(s,null,2)+"\\n")',
    `console.log(f+":",JSON.stringify(Object.fromEntries(add.map(k=>[k,${v}]))))}`,
  ].join(";");
  return `bun --no-env-file -e '${js}'`;
}

/**
 * The user's settings of Claude Code on the machine (`~/.claude/settings.json`): no file — `{}`; not JSON — null:
 * Claude Code reports it itself, and the lines about its keys say nothing.
 */
function claudeSettings(home: string): Record<string, unknown> | null {
  const file = path.join(home, ".claude/settings.json");
  try {
    return existsSync(file)
      ? (JSON.parse(readFileSync(file, "utf8")) ?? {})
      : {};
  } catch {
    return null;
  }
}

/** The line about the TTL not chosen on the machine (see CACHE_TTL) for `check -g` and the hook; nothing to say — none. */
function cacheTtlLines(home: string): string[] {
  const version = claudeVersion();
  if (version && olderVersion(version, CACHE_TTL_SINCE)) return [];
  const settings = claudeSettings(home);
  if (!settings) return [];
  const env = (name: string) =>
    process.env[name] ??
    (settings.env as Record<string, unknown> | undefined)?.[name];
  if (CACHE_TTL_BOTH.some((v) => env(v) === "1")) return [];
  const unset = CACHE_TTL.filter(
    (c) =>
      ![settings[c.key], env(c.env)].some((v) =>
        CACHE_TTL_VALUES.includes(String(v)),
      ),
  ).map((c) => c.key);
  if (!unset.length) return [];
  const what = `${unset.join(" and ")} ${unset.length > 1 ? "aren't" : "isn't"} set in ~/.claude/settings.json`;
  const why =
    "subagents, and the session on usage credits, keep the cache 5 minutes: after a longer pause (a CI wait, a long test run) the next turn writes the whole context again";
  const price = `the hour costs 2× input per cache write instead of 1.25× (Claude Code ${CACHE_TTL_SINCE}+, ~/${PLUGIN}/docs/prompt-cache.md)`;
  const command = settingsCommand(
    "prompt cache TTL",
    unset,
    `v=>${JSON.stringify(CACHE_TTL_VALUES)}.includes(v)`,
    "1h",
  );
  return [
    `  prompt cache TTL: ${what} — ${why}; ${price}. The owner's choice — the hour: ${command}; 5 minutes — "5m" in the same keys`,
  ];
}

/**
 * Claude Code's transcript cleanup (#865): `est` takes a task's actual from the session transcripts in
 * `~/.claude/projects/`, and Claude Code deletes those older than `cleanupPeriodDays` — 30 days by default — while a
 * task with its batch and `task close` can take longer. The key in `~/.claude/settings.json` that isn't a whole number
 * of at least CLEANUP_DAYS — a line for `check -g` and the hook with the owner's command that sets CLEANUP_DAYS;
 * `install -g` and `update -g` print the same, and none of them touches the file: the machine's settings are the
 * owner's, as MERGE_HINT. Only the user's file: the flow's machines have neither managed nor project values of it. A
 * settings file that isn't JSON — no line, as with the TTL. The check's code stays: it's the
 * owner's setting, not the flow falling behind.
 */
const CLEANUP_DAYS = 365;

function cleanupLines(home: string): string[] {
  const settings = claudeSettings(home);
  if (!settings) return [];
  const days = settings.cleanupPeriodDays;
  if (
    typeof days === "number" &&
    Number.isInteger(days) &&
    days >= CLEANUP_DAYS
  )
    return [];
  const what =
    days === undefined
      ? "cleanupPeriodDays isn't set in ~/.claude/settings.json (Claude Code's default — 30 days)"
      : `cleanupPeriodDays in ~/.claude/settings.json is ${JSON.stringify(days)}, under ${CLEANUP_DAYS}`;
  const why =
    "est takes a task's actual from the session transcripts, and Claude Code deletes older ones before a long task closes";
  const command = settingsCommand(
    "cleanupPeriodDays",
    ["cleanupPeriodDays"],
    `v=>Number.isInteger(v)&&v>=${CLEANUP_DAYS}`,
    CLEANUP_DAYS,
  );
  return [
    `  transcript cleanup: ${what} — ${why}. The owner's step — ${CLEANUP_DAYS} days: ${command}`,
  ];
}

/** The owner's lines of the machine (TTL, transcript cleanup) for `install -g` and `update -g`: the same as `check -g` prints. */
const ownerNotes = () =>
  [...cacheTtlLines(os.homedir()), ...cleanupLines(os.homedir())].forEach((l) =>
    note(l.trimStart()),
  );

/**
 * The agent's Bash environment (tests/capabilities/elves/agent-shell). Claude Code's Bash tool — the user's zsh on macOS —
 * puts the text of the files SessionStart hooks write to `$CLAUDE_ENV_FILE` into every call, after the user's shell
 * snapshot and before the command's `eval` (checked on Claude Code 2.1.295): shell options and PATH from there hold
 * in the command itself, in subagents too. zsh breaks commands written for bash: a glob without matches is an error
 * (`no matches found: --include=*.ts`, and grep in a pipe reads it as "nothing found"), a word starting with `=` is a
 * command's path (`echo ====`, `[ a == b ]`), and macOS has no `timeout`. So: NO_NOMATCH and NO_EQUALS in zsh, this
 * package's `bin/shims` (`timeout`) at the end of PATH — a real `timeout` wins — and the AGENT_SHELL mark `check -g`
 * recognises the environment by.
 */
const AGENT_SHELL = "ELVES_AGENT_SHELL";

/** A word for sh: in single quotes. */
const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

function agentShellScript() {
  return [
    `# Elves: the agent's Bash environment, written by the SessionStart hook (${RUN} check --hook)`,
    `export ${AGENT_SHELL}=1`,
    'if [ -n "${ZSH_VERSION-}" ]; then setopt NO_NOMATCH NO_EQUALS; fi',
    `export PATH="\${PATH:+$PATH:}"${shQuote(path.join(SRC, "bin/shims"))}`,
    "",
  ].join("\n");
}

/** Without the environment the zsh pitfalls are back: what the agent does by hand meanwhile. */
const SHELL_FALLBACK =
  "meanwhile in zsh quote globs ('*.ts') and words starting with = ('===='), use the Bash tool's timeout instead of timeout";

/**
 * The SessionStart hook: the agent's Bash environment into `$CLAUDE_ENV_FILE` — the file Claude Code gives this hook
 * (`~/.claude/session-env/<session>/sessionstart-hook-<N>.sh`); rewritten on every start, resume and clear, a repeat
 * doesn't add a second copy. Written — no line: the hook's output is read in every session.
 */
function writeAgentShell(): string[] {
  const file = process.env.CLAUDE_ENV_FILE;
  if (!file)
    return [
      `  agent Bash: not set up — Claude Code gave the hook no CLAUDE_ENV_FILE; ${SHELL_FALLBACK}`,
    ];
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, agentShellScript());
    return [];
  } catch (e) {
    return [
      `  agent Bash: not set up — can't write CLAUDE_ENV_FILE ${file}: ${reason(e)}; ${SHELL_FALLBACK}`,
    ];
  }
}

/**
 * `check -g` from the agent's Bash (Claude Code sets CLAUDECODE=1 in it): no AGENT_SHELL mark — the session didn't get
 * the environment. From a terminal the agent's shell can't be seen — no line.
 */
function agentShellLines(): string[] {
  if (process.env.CLAUDECODE !== "1" || process.env[AGENT_SHELL]) return [];
  return [
    `  agent Bash: not set up — this session got no environment from the Elves SessionStart hook (its output at the session start says why); ${SHELL_FALLBACK}`,
  ];
}

/**
 * The machine's capacity (the slot skill, #779): heavy runs at once and the dispatcher's executors, and where they come
 * from — machine.json of the personal configuration or the cores and memory; a value machine.json gets wrong — its line.
 * Information, not the flow falling behind: it doesn't change the check's code.
 */
function capacityLines(): string[] {
  const c = machineCapacity();
  const set =
    c.from.slots === "machine.json" || c.from.executors === "machine.json";
  return [
    `  machine: slots ${c.slots} (${c.from.slots}), executors ${c.executors} (${c.from.executors})${set ? "" : " — ~/.config/elves/machine.json replaces them"}`,
    ...c.warnings.map((w) => `  ${w}`),
  ];
}

/** A temporary copy of `spec-red` a path leads into: `elves-red-<pid>-…` (PREFIX of spec-red.ts). */
const RED_COPY = /^.*?\/elves-red-\d+-[^/]+/;

/**
 * Servers of `spec-red` runs whose temporary copy is gone (tests/capabilities/slot/leftovers): a run stops what it started
 * since #1006, but one killed without a chance to, or one of an earlier version, left its servers with their memory and
 * ports. Told by the working directory: the copy is removed — nobody works in it. A line with the command, not a stop: `check` changes nothing. The
 * process table can't be read — no line: it isn't what the check is for.
 */
function redCopyLines(): string[] {
  let left;
  try {
    left = processes().filter((p) => {
      const copy = RED_COPY.exec(p.cwd)?.[0];
      return copy !== undefined && !existsSync(copy);
    });
  } catch {
    return [];
  }
  return left.length
    ? [
        `  left by spec-red, its copy is already removed: ${named(left)} — stop: kill ${left.map((p) => p.pid).join(" ")}`,
      ]
    : [];
}

/**
 * The check's result plus the machine's lines, installed or not, behind or not: the capacity (`capacityLines`), the
 * proxy (`proxyLines`), servers of removed spec-red copies (`redCopyLines`), the agent's Bash environment — the hook passes what writing it gave, `check -g` asks
 * `agentShellLines` — and Claude Code's prompt cache TTL (`cacheTtlLines`) and transcript cleanup (`cleanupLines`).
 * The machine's Bun below the one Elves needs (`machineBunLines`) — the only one that changes the code: 1.
 */
function withMachine(
  global: boolean,
  r: Result,
  shell = agentShellLines(),
): Result {
  if (!global || r.absent) return r;
  const ttl = cacheTtlLines(os.homedir());
  const cleanup = cleanupLines(os.homedir());
  const bun = machineBunLines();
  const lines = [
    ...bun,
    ...capacityLines(),
    ...proxyLines(os.homedir()),
    ...redCopyLines(),
    ...shell,
    ...ttl,
    ...cleanup,
  ];
  return lines.length
    ? {
        ...r,
        code: bun.length ? r.code || 1 : r.code,
        text: [r.text, ...lines].join("\n"),
        ...(ttl.length ? { ttl: true } : {}),
        ...(cleanup.length ? { cleanup: true } : {}),
      }
    : r;
}

/**
 * The hook runs outside the Bash sandbox and doesn't see it, but the agent runs the commands it names inside: bunx
 * there can't write its cache `~/.bun/install/cache` ("unable to write files to tempdir: EPERM"), the install —
 * `.claude/skills` (`denied`).
 */
const SANDBOX_HINT = `In the Claude Code sandbox bunx can't write its cache ~/.bun/install/cache — prefix the command with BUN_INSTALL_CACHE_DIR="$TMPDIR/bun"; the sandbox refuses writes to .claude/ too — then the owner runs the command in their terminal.`;

/** One request or two of the github skill to GitHub; the hook has 60 s for everything. */
const RESUME_TIMEOUT = 20_000;

/**
 * The session id from the hook's input: Claude Code passes JSON on stdin (`session_id`, `source` — startup, resume,
 * clear); a run by hand in a terminal has no input — then `CLAUDE_CODE_SESSION_ID`, as the agent's Bash has it.
 */
function hookSession(): string | null {
  let id: unknown;
  if (!isatty(0)) {
    try {
      id = JSON.parse(readFileSync(0, "utf8")).session_id;
    } catch {
      /* no input or not JSON */
    }
  }
  return (
    (typeof id === "string" && id) || process.env.CLAUDE_CODE_SESSION_ID || null
  );
}

/**
 * The github skill script the agent runs: the machine's, otherwise this package's. The commands it prints name its own
 * paths.
 */
function githubScript(): string {
  const rel = "skills/github/scripts/github.ts";
  const machine = path.join(os.homedir(), PLUGIN, rel);
  return existsSync(machine) ? machine : path.join(SRC, rel);
}

/**
 * A background wait (ci-wait) dies with the app's process, and the session resumed after a restart doesn't know it has
 * to restart it (#433). The task pinned to the session and its PR are known to the github skill: `task resume` names
 * the wait; no pin — it prints nothing. Not filtered by `source`: the pin itself is the sign of a resumed session — a
 * new session and /clear have a new id. A failure — its lines and a `!` line: the hook's code stays 0.
 */
function resumeLines(): string[] {
  const id = hookSession();
  if (!id) return [];
  const r = spawnSync(
    process.execPath,
    ["--no-env-file", githubScript(), "task", "resume"],
    {
      encoding: "utf8",
      timeout: RESUME_TIMEOUT,
      env: { ...process.env, CLAUDE_CODE_SESSION_ID: id },
    },
  );
  const lines = (r.stdout ?? "").split("\n").filter((l) => l.trim());
  if (!r.error && r.status === 0) return lines;
  const why = r.error
    ? r.error.message
    : String(r.stderr).trim().split("\n").filter(Boolean).pop() ||
      `exit code ${r.status ?? r.signal}`;
  return [...lines, `! the session's task — github task resume: ${why}`];
}

/**
 * The SessionStart hook: the agent's Bash environment, then the machine and the project in one output to the session
 * context, then the wait a resumed session restarts; the code is always 0, errors
 * go to stdout. failed — the latest release couldn't be found: what's installed is "check unavailable", the environment
 * is written all the same.
 */
function hook(failed?: unknown) {
  const shell = writeAgentShell();
  const results: Result[] = [];
  for (const global of [true, false]) {
    try {
      results.push(
        withMachine(
          global,
          failed && target(global).installed
            ? unavailable(global, failed)
            : check(global),
          shell,
        ),
      );
    } catch (e) {
      results.push(withMachine(global, unavailable(global, e), shell));
    }
  }
  const [machine, project] = results;
  const shown = results.filter((r) => !r.absent);
  // a git repository without the flow — how to install it (an Elves clone is the canon itself, it isn't absent)
  if (project?.absent && gitRoot())
    shown.push({
      code: 0,
      run: true,
      text: `Elves in the project: not installed — install it: ${RUN} install --lang <project language>`,
    });
  const resume = resumeLines();
  if (!shown.length && !resume.length) return 0;
  const tail = [];
  // the machine's update touches only ~/.claude — the session does it; a project's — a few lines in the
  // branch of the session's task
  if (machine?.behind)
    tail.push(
      "The machine is behind — update -g, tell the user what changed (update lists it), re-read what was updated.",
    );
  if (project?.behind)
    tail.push(
      "The project's flow is behind — update in the session's task: it bumps the package version in package.json and the lockfile; tell the user what changed, commit it with the task.",
    );
  if (shown.some((r) => r.ignored))
    tail.push(
      "Git ignores flow files — update adds exceptions to .gitignore, committed with the update; a rule outside the project — fix it yourself.",
    );
  if (shown.some((r) => r.manifest))
    tail.push(
      "No project manifest in this checkout — copy it from the main checkout before the task, as the ❌ line says: the github skill refuses to write names without it.",
    );
  if (shown.some((r) => r.untracked))
    tail.push(
      "The project manifest isn't in git — update names it in its commit line, committed with the session's task.",
    );
  // the session has no task yet at its start, and one session is one task: the fix goes into a task of its own
  if (shown.some((r) => r.stack))
    tail.push(
      "The project's stack isn't Bun's — each ❌ line names the file and the step; moving it to Bun is a task of its own in the project.",
    );
  if (shown.some((r) => r.compose))
    tail.push(
      "The compose file breaks task isolation — each ❌ line names the rule and the service (the task-env skill); fixing it is a task of its own in the project.",
    );
  if (shown.some((r) => r.spec))
    tail.push(
      "No test:spec script — pr premerge doesn't run standards and architecture on the merge; the ❌ line names the package.json scripts; adding them is a task of its own in the project.",
    );
  if (shown.some((r) => r.exit))
    tail.push(
      "Tests rely on an exit handler bun test doesn't call — each ❌ line names the place and the replacement; moving it is a task of its own in the project.",
    );
  // the machine's settings are the owner's: the agent names the command, as with the merge rule (MERGE_HINT)
  if (machine?.ttl)
    tail.push(
      "The prompt cache TTL line is the owner's choice and price — name its command to the user, don't run it yourself.",
    );
  if (machine?.cleanup)
    tail.push(
      "The transcript cleanup line is the owner's machine setting — name its command to the user, don't run it yourself.",
    );
  if (shown.some((r) => r.code === 2))
    tail.push("Check unavailable — work by the current flow and say so.");
  if (shown.some((r) => r.run)) tail.push(SANDBOX_HINT);
  note(
    [
      "Elves flow (AGENTS.md, «First step of a session»):",
      ...shown.map((r) => r.text),
      ...resume,
      ...tail,
    ].join("\n"),
  );
  return 0;
}

/**
 * The update commit's subject — in the project language, the `updateCommit` key of this package's github skill
 * dictionary: "Elves flow <tag>" in English, the same phrase translated in other languages.
 */
const commitSubject = (root: string, version: string | null | undefined) =>
  locale
    .fill(locale.names(languageOf(root)).updateCommit, {
      version: version ?? "",
    })
    .trim();

/**
 * Where a thin project's update starts: the release of its package version and the release's SHA from the tags
 * (`releases`); `why` — the reason the SHA is unknown, for `whatChanged`.
 */
function packageFrom(root: string): {
  from: { sha?: string; tag?: string };
  why: string;
} {
  const spec = projectPackage(root);
  const tag = spec === undefined ? null : releaseTag(spec);
  if (!tag)
    return {
      from: { tag: shownPackage(spec) },
      why:
        spec === undefined
          ? `the project had no ${PACKAGE}`
          : `${PACKAGE} ${spec} isn't a release version`,
    };
  try {
    const sha = releases(repoUrl()).find((r) => r.tag === tag)?.sha;
    return {
      from: { tag, ...(sha ? { sha } : {}) },
      why: `no release ${tag} among the tags`,
    };
  } catch (e) {
    return { from: { tag }, why: reason(e) };
  }
}

/** A path for sh: as is, or in single quotes. */
const shWord = (s: string) => (/^[\w./@:+-]+$/.test(s) ? s : shQuote(s));

/**
 * What goes into the commit of an update: what the install changed and the flow files git doesn't track yet (ignored
 * before the update added exceptions) — of them what exists now or what git tracks: `git add` of a removed path git
 * never tracked fails on the pathspec, and the commit with it.
 */
function committable(root: string, changed: string[]) {
  const tracked = (rel: string) => {
    try {
      return git(root, "ls-files", "--", rel) !== "";
    } catch {
      return false;
    }
  };
  const flow = flowFiles(root).filter((rel) => !tracked(rel));
  return [...new Set([...changed, ...flow])].filter(
    (rel) => lstat(path.join(root, rel)) || tracked(rel),
  );
}

/**
 * The install stands on a release older than UPDATE_FLOOR — the line `update` refuses with: that release, the one the
 * update goes from and the `install` that puts the flow anew. A release unknown (no package or not a release's
 * version, a manifest without a tag) isn't older.
 */
function belowFloor(
  tag: string | null | undefined,
  install: string,
): string | null {
  if (!tag || !RELEASE_TAG.test(tag) || compareTags(tag, UPDATE_FLOOR) >= 0)
    return null;
  return `update: Elves ${tag} is older than ${UPDATE_FLOOR}, the release update goes from — install the flow anew: ${RUN} ${install}`;
}

/**
 * Bring the install up to date. A machine with `--link` — `updateLink`; the machine's copy — `install` by this
 * package; a project — `installProject` with what changed and the commit of what it wrote, in the session's task. An
 * install older than UPDATE_FLOOR — a refusal before any change (`belowFloor`).
 */
function update(global: boolean) {
  if (global) {
    const home = os.homedir();
    const from = machineInstall(home);
    if (from.clone) return updateLink(from.clone);
    const old = belowFloor(from.tag, "install -g");
    if (old) return (warn(old), 2);
    if (!installGlobal(SRC, false)) return 2;
    note(whatChanged(from).join("\n"));
    ownerNotes();
    return 0;
  }
  const root = projectRoot();
  if (isElvesClone(root)) return (note(CLONE_NOTE), 0);
  // the package is there, the manifest isn't (#681): the install would write the `en` default into a project of
  // another language — check's ❌ and its way out
  const missing =
    projectPackage(root) !== undefined ? locale.missingManifest(root) : null;
  if (missing)
    return (
      warn(
        `update: ${missing}; a project the flow never installed — ${RUN} install --lang <project language>`,
      ),
      2
    );
  const spec = projectPackage(root);
  const old = belowFloor(
    spec === undefined ? null : releaseTag(spec),
    "install",
  );
  if (old) return (warn(old), 2);
  const { from, why } = packageFrom(root);
  installProject(root);
  const version = ownLabel();
  const add = committable(root, touched);
  note(
    [
      ...whatChanged(from, why),
      ...(add.length
        ? [
            "Commit it with the session's task:",
            `  git add -A -- ${add.map(shWord).join(" ")} && git commit -m "chore(agents): ${commitSubject(root, version)}"`,
          ]
        : []),
    ].join("\n"),
  );
  return 0;
}

/**
 * What the update brought, for the agent to tell the user: every release after the installed one up to this package's,
 * newest first — the tag, its page and the list its GitHub Release has (`changeItems`); no releases yet or an installer
 * from a clone — also the flow commits after the last release up to this package's SHA. Can't tell (an install without
 * SHA, no network, the SHA isn't in the history) — a line with the reason: the flow is already installed, the update
 * doesn't fail over it.
 * @param from the manifest before the update; a thin project — the release of its package version (`packageFrom`)
 * @param why why `from` has no SHA
 */
function whatChanged(
  from: { sha?: unknown; tag?: unknown },
  why = "installed without SHA",
): string[] {
  const to = sourceSha(SRC);
  const sha = typeof from.sha === "string" ? from.sha : null;
  const was =
    (typeof from.tag === "string" && from.tag) || short(sha) || "without SHA";
  const now = ownLabel();
  if (sha && sha === to)
    return [`Elves ${now} was already installed — nothing changed`];
  const unavailable = (why: string) => [
    `Elves ${was} → ${now}: changes unavailable — ${why}; releases: ${RELEASES}`,
  ];
  if (!sha) return unavailable(why);
  if (!to) return unavailable("the SHA of this package is unknown");
  let groups;
  try {
    groups = releaseGroups(sha, to);
  } catch (e) {
    return unavailable(reason(e));
  }
  const tags = groups.filter((g) => g.tag).length;
  return [
    `Elves ${was} → ${now}${tags ? `, new releases: ${tags}` : ""} — tell the user what changed:`,
    // commits after the last release (an installer from a clone) are named only next to releases
    ...groups.flatMap((g) => [
      ...(g.tag
        ? [`${g.tag} — ${RELEASES}/tag/${g.tag}`]
        : tags
          ? [`${short(to)} — not in a release`]
          : []),
      ...g.items.map((i) => `  ${i}`),
    ]),
  ];
}

/**
 * The releases between two SHAs of Elves, newest first, each with its list of changes; commits after the last of them
 * (no releases yet, an installer from a clone) — a group without a tag. The history comes from where the releases do,
 * fetched without file contents into a temporary repository: the bunx package has no `.git`. A release's list starts
 * from the previous release, the first one's — from `from`: with an install from a release that is exactly its GitHub
 * Release's list.
 */
function releaseGroups(
  from: string,
  to: string,
): { tag?: string; items: string[] }[] {
  const remote = repoUrl();
  const tmp = mkdtempSync(path.join(os.tmpdir(), "elves-history-"));
  try {
    git(tmp, "init", "--quiet", "--bare");
    git(tmp, "fetch", "--quiet", "--no-tags", "--filter=blob:none", remote, to);
    const range = new Set(git(tmp, "rev-list", `${from}..${to}`).split("\n"));
    const tags = releases(remote).filter((r) => range.has(r.sha));
    const groups: { tag?: string; items: string[] }[] = [];
    let prev = from;
    for (const r of tags)
      groups.push({
        tag: r.tag,
        items: changeItems(tmp, `${prev}..${(prev = r.sha)}`),
      });
    if (prev !== to) groups.push({ items: changeItems(tmp, `${prev}..${to}`) });
    return groups.reverse();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The flow changes in a range of first-parent commits, a `- …` line each — the list of a GitHub Release and of
 * `update`: commits that touched the flow or the installer; a PR merged with a merge commit — by its title and number,
 * one merged by rebase — by its own commits with the task number from `Refs #N`.
 */
function changeItems(repo: string, range: string): string[] {
  return git(
    repo,
    "log",
    "--first-parent",
    "--format=%s%x1f%b%x1e",
    range,
    "--",
    ...RELEASED,
  )
    .split("\x1e")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject = "", body = ""] = entry.split("\x1f");
      const pr = /^Merge pull request #(\d+) /.exec(subject);
      const title = body.trim().split("\n")[0];
      if (pr && title) return `- ${title} (#${pr[1]})`;
      const refs = [
        ...new Set([...body.matchAll(/^Refs #(\d+)/gm)].map((m) => `#${m[1]}`)),
      ];
      return refs.length ? `- ${subject} (${refs.join(", ")})` : `- ${subject}`;
    });
}

/**
 * A `--link` clone: only main and without changes in tracked files — otherwise a refusal (code 1), the clone is left
 * alone: that's the user's work. Then `git pull --ff-only` and `install -g --link` with the code of the updated clone:
 * this process may have loaded its old version, and new references need rules too.
 */
function updateLink(clone: string) {
  let branch = "";
  try {
    branch = git(clone, "symbolic-ref", "--quiet", "--short", "HEAD");
  } catch {
    /* HEAD is detached */
  }
  if (branch !== "main")
    return (
      warn(
        `update: clone ${clone} is not on main (${branch ? `branch ${branch}` : "HEAD detached"}) — switch it yourself and retry`,
      ),
      1
    );
  const dirty = execFileSync(
    "git",
    ["-C", clone, "status", "--porcelain", "--untracked-files=no"],
    { encoding: "utf8" },
  ).trimEnd();
  if (dirty)
    return (
      warn(
        `update: clone ${clone} has changes in tracked files — commit or remove them yourself and retry:\n${dirty}`,
      ),
      1
    );
  const before = git(clone, "rev-parse", "HEAD");
  try {
    git(clone, "pull", "--ff-only", "--quiet", "origin", "main");
  } catch (e) {
    return (
      warn(`update: git pull --ff-only in clone ${clone} — ${reason(e)}`),
      2
    );
  }
  const after = git(clone, "rev-parse", "HEAD");
  const items = changeItems(clone, `${before}..${after}`);
  const head = `clone ${clone}: ${short(before)} → ${short(after)}`;
  note(
    (items.length
      ? [`${head} — tell the user what changed:`, ...items.map((i) => `  ${i}`)]
      : [`${head}, the flow hasn't changed`]
    ).join("\n"),
  );
  return (
    spawnSync(
      process.execPath,
      [
        "--no-env-file",
        path.join(clone, "bin/elves.ts"),
        "install",
        "-g",
        "--link",
      ],
      { stdio: "inherit" },
    ).status ?? 2
  );
}

/**
 * A release is the owner's step, from a clone: the tag vYYYY.MM.DD (the date in UTC; a second one the same day — .1,
 * .2…) on origin/main and a GitHub Release with the list of changes since the previous release (`changeItems` — `update`
 * prints the same list). Nothing to release — a refusal (code 1): projects mustn't update for nothing.
 * @param preview `--dry-run`: show the tag and the list, create nothing
 */
function releaseCmd(preview: boolean) {
  if (!existsSync(path.join(SRC, ".git")))
    return (
      warn(
        "release — only from an Elves clone: bun <clone>/bin/elves.ts release",
      ),
      2
    );
  let head, tags, items;
  try {
    git(SRC, "fetch", "--quiet", "origin", "main");
    head = git(SRC, "rev-parse", "origin/main");
    tags = releases("origin", SRC);
    const last = tags.at(-1);
    items = last ? changeItems(SRC, `${last.sha}..${head}`) : [];
  } catch (e) {
    return (warn(`release: ${reason(e)}`), 2);
  }
  const last = tags.at(-1);
  if (last?.sha === head)
    return (
      warn(
        `release: origin/main ${short(head)} is already in release ${last.tag}`,
      ),
      1
    );
  if (last && !items.length)
    return (
      warn(
        `release: the flow hasn't changed since ${last.tag} — no release needed`,
      ),
      1
    );
  const notes = last
    ? [`Flow changes since ${last.tag}:`, "", ...items].join("\n")
    : "First release: projects install and update the flow by Elves releases, not by main.";
  const day = `v${new Date().toISOString().slice(0, 10).replaceAll("-", ".")}`;
  const names = new Set(tags.map((t) => t.tag));
  let tag = day;
  for (let n = 1; names.has(tag); n++) tag = `${day}.${n}`;
  note(`${tag} → ${short(head)}\n\n${notes}`);
  if (preview) return 0;
  try {
    execFileSync(
      "gh",
      [
        "release",
        "create",
        tag,
        "--repo",
        SOURCE,
        "--target",
        head,
        "--title",
        tag,
        "--notes",
        notes,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (e) {
    // gh in the sandbox (#868): one line with the command to run outside it, not gh's TLS error
    const refusal = sandboxRefusal(
      String((e as { stderr?: string | Buffer }).stderr ?? ""),
    );
    if (refusal)
      return (
        warn(sandboxLine(refusal, readyCommand(import.meta.path, ["release"]))),
        2
      );
    return (warn(`release: gh release create — ${reason(e)}`), 2);
  }
  note(`\nRelease ${tag}: ${RELEASES}/tag/${tag}`);
  return 0;
}

/**
 * The npm version of a release tag: vYYYY.MM.DD.N → YYYY.MMDD.N, without a patch — .0. Semver has no leading zeros, and
 * a same-day patch needs a number of its own: a prerelease (`-1`) sorts below the release itself, build metadata (`+1`)
 * npm doesn't tell apart. MMDD as a number grows with the date — versions sort as tags. Not a release tag — null.
 */
function npmVersion(tag: string): string | null {
  const m = RELEASE_TAG.exec(tag);
  return m
    ? `${Number(m[1])}.${Number(m[2]) * 100 + Number(m[3])}.${Number(m[4] ?? 0)}`
    : null;
}

/**
 * `pack`, CI on a release tag: the npm package of the release — the version from the tag into package.json and the
 * release commit into its `gitHead` (the package knows its SHA without the network: the manifest of an install from it
 * and what `update` lists — `sourceSha`). Nothing is built: the package is the sources, `exports` lead to the `.ts`
 * files, and only Bun loads them (tests/standards/exports/harness-load). `npm publish` is the workflow's next step.
 */
function pack(tag: string | undefined): number {
  const version = tag === undefined ? null : npmVersion(tag);
  if (!version)
    return (
      warn(
        `pack: a release tag is needed — vYYYY.MM.DD or vYYYY.MM.DD.N, not «${tag ?? ""}»`,
      ),
      2
    );
  if (!existsSync(path.join(SRC, ".git")))
    return (
      warn(
        "pack — only from an Elves checkout: bun <checkout>/bin/elves.ts pack <tag>",
      ),
      2
    );
  const file = path.join(SRC, "package.json");
  writeFileSync(
    file,
    JSON.stringify(
      {
        ...JSON.parse(readFileSync(file, "utf8")),
        version,
        gitHead: git(SRC, "rev-parse", "HEAD"),
      },
      null,
      2,
    ) + "\n",
  );
  // the plugin is the release too: its version in Claude Code (`/plugin`) — the release's, the machine's copy takes it
  const plugin = path.join(SRC, PLUGIN_MANIFEST);
  writeFileSync(
    plugin,
    JSON.stringify(
      { ...JSON.parse(readFileSync(plugin, "utf8")), version },
      null,
      2,
    ) + "\n",
  );
  note(
    `${PACKAGE}@${version} — release ${tag}: the version in package.json and ${PLUGIN_MANIFEST}; next: npm publish`,
  );
  return 0;
}

/**
 * The `install` question in a project about the `auto` setting: "yes" allows the agent everything listed without a
 * "yes" for each action.
 */
const AUTO_QUESTION =
  "Let the agent do tasks entirely by itself — answers by recommendation, commit, push, fixing CI, merge on green checks?";

/**
 * The `install` question in a project about the language: in it the agent talks to the human and writes tasks,
 * prompts and documents.
 */
const LANGUAGE_QUESTION =
  "Project language the agent works in — dialog, tasks, prompts, documents (code: ru, en, …)?";

/**
 * The answer to a question in the terminal: the line trimmed of spaces; input closed or unreadable — null.
 * Synchronous and without dependencies — `readSync(0)`: `main` is synchronous.
 */
function readAnswer(prompt: string) {
  const buf = Buffer.alloc(1024);
  process.stdout.write(prompt);
  try {
    const n = readSync(0, buf, 0, buf.length, null);
    return n ? buf.toString("utf8", 0, n).trim() : null;
  } catch {
    return null;
  }
}

/**
 * A yes/no question in the terminal: Enter — the default value (shown in upper case), an unclear answer — the
 * question again. Input closed or unreadable — the default value.
 */
function ask(question: string, def: boolean) {
  for (;;) {
    const answer = readAnswer(
      `${question} [${def ? "Y/n" : "y/N"}] `,
    )?.toLowerCase();
    if (!answer) return def;
    if (["y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
  }
}

/**
 * A language question in the terminal: Enter — the default value, not a language code — the question again; input
 * closed — the default.
 */
function askLanguage(def: string) {
  for (;;) {
    const answer = readAnswer(`${LANGUAGE_QUESTION} [${def}] `);
    if (!answer) return def;
    if (LANGUAGE_CODE.test(answer)) return answer;
  }
}

/**
 * `--lang <code>` or `--lang=<code>` among the flags: the code and the other flags; a flag without a value — code "",
 * the code check will reject it.
 */
function takeLang(flags: string[]): {
  lang: string | undefined;
  rest: string[];
} {
  let lang: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i] ?? "";
    if (f === "--lang") lang = flags[++i] ?? "";
    else if (f.startsWith("--lang=")) lang = f.slice("--lang=".length);
    else rest.push(f);
  }
  return { lang, rest };
}

/**
 * The `install` hint with auto. The Claude Code app rejects a merge without human review even in auto mode: the
 * machine's permission rule decides it, and that rule applies to all the machine's repositories — wider than the
 * project. So `install` names the rule instead of setting it: otherwise the owner learns about it from a refusal at
 * the end of the first task.
 */
const MERGE_HINT = (language: string) =>
  [
    "Claude Code: for the session to merge its own PR, the machine needs a permission rule — the owner adds it, install doesn't change the settings:",
    '  ~/.claude/settings.json → permissions.allow: "Bash(gh pr merge *)"',
    `  without the rule the app rejects a merge without human review — the session ends with «${locale.names(language).lastLine.remaining} …», the merge is left to the owner`,
  ].join("\n");

/**
 * No permission to write — usually an agent's sandbox: Claude Code's refuses writes to `.claude/skills`.
 * Instead of a stack — what was refused and the same command for the owner's terminal: the install order
 * (`installPlugin`) lets a repeat run finish it. Not a permission error — false, the caller handles it.
 * @returns the error was reported
 */
function denied(e: unknown, argv: string[], global: boolean) {
  const err = e as { code?: unknown; path?: unknown; dest?: unknown };
  if (err?.code !== "EPERM" && err?.code !== "EACCES") return false;
  const file = String(err.dest ?? err.path ?? "");
  const home = os.homedir();
  const shown =
    global && file.startsWith(home + path.sep)
      ? `~${file.slice(home.length)}`
      : path.relative(projectRoot(), file);
  warn(
    `${argv[0]}: no permission to write ${shown} (${err.code}) — an agent's sandbox? Run the same command in your own terminal, a repeat run finishes it: ${RUN} ${argv.join(" ")}`,
  );
  return true;
}

const FLAGS: Record<string, string[]> = {
  install: ["-g", "--global", "--link", "--auto", "--no-auto"],
  check: ["-g", "--global", "--hook"],
  update: ["-g", "--global"],
  release: ["--dry-run"],
  pack: [],
};

/** `pack <tag>`: the tag — the first argument that isn't a flag; the other arguments. */
function takeTag(args: string[]): { tag: string | undefined; rest: string[] } {
  const i = args.findIndex((a) => !a.startsWith("-"));
  return i < 0
    ? { tag: undefined, rest: args }
    : { tag: args[i], rest: args.filter((_, j) => j !== i) };
}

/**
 * The refusal in a Claude Code cloud session (claude.ai/code: its sessions and its environment's setup script have
 * `CLAUDE_CODE_REMOTE=true`): the flow doesn't support it (#837) — the GitHub project, the transcripts, the machine's
 * hook and the branch aren't there, and a script that goes on without them works by half. The same line and code in
 * the github and est skills' scripts.
 */
const CLOUD_REFUSAL =
  "the flow doesn't support Claude Code cloud sessions (CLAUDE_CODE_REMOTE=true) — run it in a local session";

/**
 * The command line. It runs only as the entry point (`import.meta.main`, as the skills' scripts): a test imports the
 * installer for `prRun` (tests/standards/scripts/pr-workflow-run). A cloud session — CLOUD_REFUSAL before anything
 * else, the help and the skills' scripts too.
 */
export async function main(argv: string[]): Promise<number> {
  if (process.env.CLAUDE_CODE_REMOTE === "true")
    return (process.stderr.write(CLOUD_REFUSAL + "\n"), 2);
  const [cmd = "", ...args] = argv;
  // a skill's script — at this package's version, the project's: no launcher, the help is the script's
  if (Object.hasOwn(SCRIPTS, cmd)) return runScript(cmd, args);
  const help =
    (await helpOf(argv)) ?? (cmd === "help" ? await overview() : undefined);
  if (help) return (note(help), 0);
  const global = args.includes("-g") || args.includes("--global");
  const hookMode = cmd === "check" && args.includes("--hook");
  // the launcher restarts before it checks the command and flags (`toRelease`): bunx keeps it as old as its first run,
  // and it mustn't reject what the release knows. "Not installed" needs no release: the hook in someone else's project
  // doesn't go to the network for nothing; release — only from a clone, pack — from a checkout
  if (
    cmd !== "release" &&
    cmd !== "pack" &&
    (cmd !== "check" ||
      (hookMode
        ? [true, false].some((g) => target(g).installed)
        : target(global).installed))
  ) {
    try {
      const code = toRelease(argv);
      if (code !== null) return code;
    } catch (e) {
      if (hookMode) return hook(e);
      if (cmd === "check")
        return (process.stderr.write(unavailable(global, e).text + "\n"), 2);
      return (warn(`${cmd}: ${reason(e)}`), 2);
    }
  }
  // --lang with a value — only for install, the tag — only for pack: for the other commands it's an unknown flag
  const { lang, rest } =
    cmd === "install" ? takeLang(args) : { lang: undefined, rest: args };
  const { tag, rest: flags } =
    cmd === "pack" ? takeTag(rest) : { tag: undefined, rest };
  const allowed = Object.hasOwn(HELP, cmd) ? FLAGS[cmd] : undefined;
  const unknown = allowed ? flags.filter((f) => !allowed.includes(f)) : [];
  if (!allowed || unknown.length) {
    process.stderr.write(
      (!allowed && cmd
        ? `unknown command: ${cmd}\n\n`
        : unknown.length
          ? `unknown flag: ${unknown[0]}\n\n`
          : "") +
        (await overview()) +
        "\n",
    );
    return 2;
  }
  if (lang !== undefined && (global || !LANGUAGE_CODE.test(lang))) {
    warn(
      `--lang <code> — the project language the agent works in: without -g, a BCP 47 code — ru, en, pt-BR${global ? "" : `; «${lang}» is not a language code`}`,
    );
    return 2;
  }
  if (cmd === "release") return releaseCmd(flags.includes("--dry-run"));
  if (cmd === "pack") return pack(tag);
  if (cmd === "check") {
    if (hookMode) return hook();
    let r: Result;
    try {
      r = check(global);
    } catch (e) {
      r = unavailable(global, e);
    }
    r = withMachine(global, r);
    (r.code === 2 ? process.stderr : process.stdout).write(r.text + "\n");
    return r.code;
  }
  if (cmd === "update") {
    try {
      return update(global);
    } catch (e) {
      return (denied(e, argv, global) || warn(`update: ${reason(e)}`), 2);
    }
  }
  const linkMode = flags.includes("--link");
  if (linkMode && (!global || !existsSync(path.join(SRC, ".git")))) {
    warn(
      "--link — only with -g and only from an Elves clone: a project keeps the package version, not a link to a local clone",
    );
    return 2;
  }
  const [on, off] = [flags.includes("--auto"), flags.includes("--no-auto")];
  if ((on || off) && (global || (on && off))) {
    warn(
      "--auto and --no-auto — the project setting «a task entirely without asking»: without -g and only one of the two",
    );
    return 2;
  }
  try {
    // the TTL and transcript cleanup lines — after the install: the machine's settings are the owner's, as the merge
    // rule (MERGE_HINT)
    if (global) return installGlobal(SRC, linkMode) ? (ownerNotes(), 0) : 2;
    const root = projectRoot();
    // a project not on Bun — refused before the questions and any change (epic #906), with check's lines
    const notBun = isElvesClone(root) ? [] : bunStack(root).notBun;
    if (notBun.length)
      return (
        warn(
          `install: the project isn't on Bun — nothing is installed; moving it to Bun is a task of its own in the project:\n${notBun.join("\n")}`,
        ),
        2
      );
    // questions — only here and only in a terminal: `update` and `check` (the hook at session start) go through
    // installProject without them
    const tty = isatty(0) && isatty(1);
    const language =
      lang ?? (tty ? askLanguage(languageOf(root)) : languageOf(root));
    const before = autoOf(root);
    const auto = on
      ? true
      : off
        ? false
        : tty
          ? ask(AUTO_QUESTION, before)
          : before;
    if (isElvesClone(root)) installClone(root, auto, language);
    else installProject(root, auto, language);
    if (auto) note(MERGE_HINT(language));
    return 0;
  } catch (e) {
    if (denied(e, argv, global)) return 2;
    throw e;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
