/**
 * Хелперы для тестов установщика Elves: песочница с HOME и проектом, запуск `bin/elves.ts`, пакет Elves с
 * правками, снимок дерева. Не спека — в документацию не попадает.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NO_LOAD_WAIT, unprivileged } from "./spawn.ts";
import { gitRepo, tmpDir, writeTree } from "./spec.ts";

export const REPO = fileURLToPath(new URL("../../", import.meta.url));
export const BIN = path.join(REPO, "bin/elves.ts");

export interface Sandbox {
  tmp: string;
  home: string;
  proj: string;
  /** каталог PATH песочницы */
  bin: string;
  env: Record<string, string>;
  cleanup: () => void;
}

/**
 * HOME и git-проект во временном каталоге. PATH — только bun прогона, git и sh: агенты на машине определяются по
 * каталогам в HOME, а не по тому, что стоит у раннера; bunx в PATH нет — его даёт тест, которому он нужен
 * (bunxServesPackages). ELVES_REPO — пустой репозиторий: установщик из пакета ищет релизы в нём, а не на GitHub, и
 * тест не зависит от сети и настоящих релизов (#145); тест с релизами даёт своё зеркало. TMPDIR — каталог песочницы:
 * временные каталоги установщика (история для списка изменений `update`) — в нём, а не в системном /tmp, куда песочница
 * агента не пускает. BUN_JSC_useJIT — из окружения прогона: дочерний bun на macOS — без JIT
 * (tests/standards/tests/spawn-no-jit). Кеш транспиляции bun выключен: bun кладёт его в HOME (`~/Library/Caches/bun`), а
 * тесты сверяют HOME песочницы снимком — это машина, где установщик пишет только своё; кеш пакетов `bun install`
 * проекта — в каталоге песочницы по той же причине. Нагрузка машины slot песочницы не держит (`NO_LOAD_WAIT`).
 */
export function sandbox(): Sandbox {
  const { dir: tmp, cleanup } = tmpDir();
  const home = path.join(tmp, "home");
  const proj = path.join(tmp, "proj");
  const bin = path.join(tmp, "bin");
  for (const d of [home, proj, bin]) mkdirSync(d);
  execFileSync("git", ["init", "-q"], { cwd: proj });
  const noReleases = path.join(tmp, "no-releases.git");
  execFileSync("git", ["init", "-q", "--bare", noReleases]);
  const cmds = ["git", "sh"];
  const found = execFileSync(
    "sh",
    ["-c", `for c in ${cmds.join(" ")}; do command -v "$c"; done`],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");
  cmds.forEach((cmd, i) => symlinkSync(found[i]!, path.join(bin, cmd)));
  symlinkSync(process.execPath, path.join(bin, "bun"));
  const env: Record<string, string> = {
    HOME: home,
    PATH: bin,
    TMPDIR: tmp,
    ELVES_REPO: noReleases,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    BUN_INSTALL_CACHE_DIR: path.join(tmp, "bun-cache"),
    ...NO_LOAD_WAIT,
  };
  if (process.env.BUN_JSC_useJIT)
    env.BUN_JSC_useJIT = process.env.BUN_JSC_useJIT;
  return { tmp, home, proj, bin, env, cleanup };
}

export interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * `bun <bin> …args` в песочнице; по умолчанию — установщик этого клона из каталога проекта; input — на stdin;
 * unprivileged — от непривилегированного пользователя под root (`unprivileged`), песочница — его (`unprivilegedOwns`).
 */
export function elves(
  sb: Sandbox,
  args: string[],
  opts: {
    cwd?: string;
    bin?: string;
    env?: Record<string, string>;
    input?: string;
    unprivileged?: boolean;
  } = {},
): Run {
  const argv = [opts.bin ?? BIN, ...args];
  const [cmd, rest] = opts.unprivileged
    ? unprivileged(process.execPath, argv)
    : [process.execPath, argv];
  const r = spawnSync(cmd, rest, {
    cwd: opts.cwd ?? sb.proj,
    env: { ...sb.env, ...opts.env },
    encoding: "utf8",
    input: opts.input,
  });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Пакет Elves в dir — те же файлы, что публикует package.json (`files`), из этого клона с правками (null — удалить
 * файл или каталог); git-репозиторий на main с одним коммитом.
 */
export function elvesPackage(
  dir: string,
  edits: Record<string, string | null> = {},
) {
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  const files: string[] = JSON.parse(
    readFileSync(path.join(REPO, "package.json"), "utf8"),
  ).files;
  // docs/*.md — по маске; записи, которой в клоне нет, нет и в пакете — как у npm
  for (const rel of [
    "package.json",
    ...files.filter((f) => !f.includes("*") && existsSync(path.join(REPO, f))),
  ])
    cpSync(path.join(REPO, rel), path.join(dir, rel), { recursive: true });
  for (const f of readdirSync(path.join(REPO, "docs")).filter((n) =>
    n.endsWith(".md"),
  ))
    cpSync(path.join(REPO, "docs", f), path.join(dir, "docs", f));
  for (const [rel, content] of Object.entries(edits)) {
    if (content === null)
      rmSync(path.join(dir, rel), { recursive: true, force: true });
    else writeTree(dir, { [rel]: content });
  }
  const repo = gitRepo(dir);
  const sha = repo.commit({});
  return { dir, bin: path.join(dir, "bin/elves.ts"), sha, repo };
}

export type ElvesPackage = ReturnType<typeof elvesPackage>;

/**
 * Клон Elves без файлов флоу в dir: git-репозиторий с package.json под именем пакета — установщик узнаёт по нему
 * клон. Путь клона.
 */
export function bareClone(dir: string) {
  writeTree(dir, {
    "package.json": JSON.stringify({ name: "@miroshnik/elves" }),
  });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

/** Копия пакета вместе с `.git` в dir — без процессов git: пакет собирается один раз на файл теста. */
export function copyPackage(pkg: ElvesPackage, dir: string): ElvesPackage {
  cpSync(pkg.dir, dir, { recursive: true });
  return {
    dir,
    bin: path.join(dir, "bin/elves.ts"),
    sha: pkg.sha,
    repo: gitRepo(dir, { init: false }),
  };
}

/**
 * Пакет Elves, как его кладёт bunx по `github:miroshnik/elves[#<sha>]`: файлы src без `.git` — в
 * `<dir>/node_modules/elves`, спецификатор — в `<dir>/package.json`: с SHA — пакет, поставленный по SHA (релиз),
 * без SHA (sha null) — пакет из main, пускатель. Установщик в нём — не клон. name — имя зависимости: `elves` — по
 * имени репозитория, `@miroshnik/elves` — по имени пакета, в `node_modules/@miroshnik/elves`. Возвращает его bin.
 */
export function bunxPackage(
  dir: string,
  src: string,
  sha: string | null,
  name = "elves",
): string {
  const pkg = path.join(dir, "node_modules", name);
  cpSync(src, pkg, {
    recursive: true,
    filter: (p) => path.basename(p) !== ".git",
  });
  const spec = `github:miroshnik/elves${sha ? `#${sha}` : ""}`;
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ dependencies: { [name]: spec } }, null, 2) + "\n",
  );
  return path.join(pkg, "bin/elves.ts");
}

/**
 * Пакет Elves из npm, как его кладут `npm i -g` и bunx по `@miroshnik/elves@<версия>`: файлы src без `.git` — в
 * `<dir>/node_modules/@miroshnik/elves`, в его package.json — версия релиза и коммит релиза (`gitHead`), как их пишет
 * `elves pack`; package.json над node_modules нет — так ставит `npm i -g`. Возвращает его bin.
 */
export function npmPackage(
  dir: string,
  src: string,
  version: string,
  sha: string,
): string {
  const pkg = path.join(dir, "node_modules/@miroshnik/elves");
  cpSync(src, pkg, {
    recursive: true,
    filter: (p) => path.basename(p) !== ".git",
  });
  const json = path.join(pkg, "package.json");
  writeFileSync(
    json,
    JSON.stringify(
      { ...JSON.parse(readFileSync(json, "utf8")), version, gitHead: sha },
      null,
      2,
    ) + "\n",
  );
  return path.join(pkg, "bin/elves.ts");
}

/**
 * bunx песочницы отдаёт пакеты из dir: `github:miroshnik/elves#<sha>` — `<dir>/<sha>` (bunxPackage), без `#` —
 * `<dir>/main`, `@miroshnik/elves@<версия>` из npm — `<dir>/npm@<версия>` (npmPackage); флаги bunx до пакета
 * пропускает, аргументы после пакета — установщику, под bun прогона.
 */
export function bunxServesPackages(sb: Sandbox, dir: string) {
  rmSync(path.join(sb.bin, "bunx"), { force: true });
  const script = [
    "#!/bin/sh",
    'while [ "$#" -gt 0 ]; do case "$1" in github:*|@miroshnik/elves@*) spec="$1"; shift; break ;; *) shift ;; esac; done',
    'case "$spec" in @*) bin="npm@${spec##*@}/node_modules/@miroshnik/elves" ;; *#*) bin="${spec#*#}/node_modules/elves" ;; *) bin=main/node_modules/elves ;; esac',
    `exec "${process.execPath}" "${dir}/$bin/bin/elves.ts" "$@"`,
  ].join("\n");
  writeFileSync(path.join(sb.bin, "bunx"), script + "\n", { mode: 0o755 });
}

/**
 * Каталог плагина Elves машины `~/.claude/skills/elves` — копия релиза или, с `--link`, ссылка на клон: Claude Code
 * грузит его как `elves@skills-dir`, и его путь — `${CLAUDE_PLUGIN_ROOT}` хуков плагина.
 */
export const pluginRoot = (home: string) =>
  path.join(home, ".claude/skills/elves");

/** Манифест копии Elves на машине — в самой копии. */
export const machineManifest = (home: string) =>
  path.join(pluginRoot(home), ".agents/elves.json");

/** Скиллы Elves. */
export const SKILLS = ["ci-wait", "est", "github", "slot", "spec", "task-env"];

/**
 * Машина после `install -g` — в раскладку релизов до #957: копия (с `--link` — ссылка на клон) — `~/.agents/elves`,
 * плагин — ссылка на неё (с `--link` — на клон), правила — в неё же, ссылки скиллов — `~/.agents/skills/<имя>`, манифест —
 * `~/.agents/elves.json`.
 */
export function previousMachine(home: string, skills = SKILLS) {
  const plugin = pluginRoot(home);
  const canon = path.join(home, ".agents/elves");
  const clone = lstatSync(plugin).isSymbolicLink()
    ? realpathSync(plugin)
    : undefined;
  mkdirSync(path.join(home, ".agents/skills"), { recursive: true });
  const fields = clone
    ? { sha: "0".repeat(40), clone }
    : JSON.parse(readFileSync(machineManifest(home), "utf8"));
  writeFileSync(
    path.join(home, ".agents/elves.json"),
    JSON.stringify({ source: "miroshnik/elves", ...fields, skills }, null, 2) +
      "\n",
  );
  if (clone) symlinkSync(clone, canon);
  else {
    rmSync(path.join(plugin, ".agents"), { recursive: true });
    cpSync(plugin, canon, { recursive: true });
    rmSync(plugin, { recursive: true });
    symlinkSync("../../.agents/elves", plugin);
  }
  for (const name of skills)
    symlinkSync(
      clone ? path.join(clone, "skills", name) : `../elves/skills/${name}`,
      path.join(home, ".agents/skills", name),
    );
  const rules = path.join(home, ".claude/rules");
  for (const f of readdirSync(rules)) {
    const rel = path
      .relative(
        clone ?? plugin,
        path.resolve(rules, readlinkSync(path.join(rules, f))),
      )
      .replace(/^.*skills\/elves\//, "");
    rmSync(path.join(rules, f));
    symlinkSync(`../../.agents/elves/${rel}`, path.join(rules, f));
  }
}

/** Обработчик хука плагина из его `hooks/hooks.json`. */
export interface PluginHook {
  type: string;
  if?: string;
  command: string;
  timeout: number;
}

/** Обработчики события из `hooks/hooks.json` плагина Elves машины — по ссылке `~/.claude/skills/elves`. */
export function pluginHooks(home: string, event: string): PluginHook[] {
  const json = JSON.parse(
    readFileSync(path.join(pluginRoot(home), "hooks/hooks.json"), "utf8"),
  );
  return (json.hooks[event] as { hooks: PluginHook[] }[]).flatMap(
    (g) => g.hooks,
  );
}

/**
 * Команда хука плагина — как её запускает Claude Code: через sh, в каталоге проекта песочницы, `CLAUDE_PLUGIN_ROOT` —
 * путь ссылки плагина (sh раскрывает `${CLAUDE_PLUGIN_ROOT}` в команде), вход хука (JSON) — на stdin.
 */
export function runPluginHook(
  sb: Sandbox,
  command: string,
  opts: { cwd?: string; env?: Record<string, string>; input?: string } = {},
): Run {
  const env = {
    ...sb.env,
    CLAUDE_PLUGIN_ROOT: pluginRoot(sb.home),
    ...opts.env,
  };
  const r = spawnSync("sh", ["-c", command], {
    cwd: opts.cwd ?? sb.proj,
    env,
    encoding: "utf8",
    input: opts.input,
  });
  if (r.error) throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Хуки, которые прошлая версия `install -g` писала в `~/.claude/settings.json` до плагина (#860): `SessionStart` —
 * проверка флоу через bunx, `PreToolUse` — обработчик скрипта github машины на каждое правило списка обходов.
 */
export function previousHooks(home: string, rules: string[]) {
  const guard = `bun --no-env-file '${path.join(home, ".agents/skills/github/scripts/github.ts")}' hook guard`;
  return {
    SessionStart: {
      matcher: "startup|resume|clear",
      hooks: [
        {
          type: "command",
          command:
            'bunx --silent github:miroshnik/elves check --hook 2>&1 || echo "elves check unavailable (exit $?): work by the current flow and say so"',
          timeout: 60,
        },
      ],
    },
    PreToolUse: {
      matcher: "Bash",
      hooks: rules.map((rule) => ({
        type: "command",
        if: rule,
        command: guard,
        timeout: 10,
      })),
    },
  };
}

/**
 * Репозиторий с одним коммитом и тегом релиза tag в dir — для ELVES_REPO: пускатель находит в нём последний релиз и
 * перезапускается по его SHA (bunx песочницы отдаёт свой пакет, SHA ему безразличен).
 */
export function releaseMirror(dir: string, tag: string) {
  mkdirSync(dir, { recursive: true });
  const repo = gitRepo(dir);
  repo.commit({ "README.md": "зеркало релизов\n" });
  repo.git("tag", tag);
  return dir;
}

/**
 * Что Claude Code грузит в контекст на старте сессии в корне проекта dir (code.claude.com/docs, memory): CLAUDE.md,
 * .claude/CLAUDE.md и CLAUDE.local.md в dir и выше (до top), а без них — AGENTS.md в dir; правила
 * `.claude/rules/*.md` проекта и `~/.claude/rules/*.md` пользователя без `paths:`. Пути — настоящие, через симлинки: один файл
 * дважды — канон в контексте дважды; симлинк в никуда не грузится.
 */
export function loadedAtStart(
  home: string,
  dir: string,
  top: string,
): string[] {
  // the file's real path, if it loads: [] — no file or a dangling symlink
  const real = (p: string): string[] => {
    try {
      return statSync(p).isFile() ? [realpathSync(p)] : [];
    } catch {
      return [];
    }
  };
  const memory: string[] = [];
  for (let d = dir; ; d = path.dirname(d)) {
    for (const f of ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"])
      memory.push(...real(path.join(d, f)));
    if (d === top || d === path.dirname(d)) break;
  }
  if (!memory.length) memory.push(...real(path.join(dir, "AGENTS.md")));
  // правило с `paths:` во frontmatter грузится по требованию, с подходящим файлом, — не на старте
  const onDemand = (p: string) =>
    /^---\n(?:[^\n]*\n)*?paths:/.test(readFileSync(p, "utf8"));
  const rules = (root: string) => {
    const at = path.join(root, ".claude/rules");
    return (lstatSync(at, { throwIfNoEntry: false }) ? readdirSync(at) : [])
      .filter((f) => f.endsWith(".md"))
      .flatMap((f) => real(path.join(at, f)))
      .filter((p) => !onDemand(p));
  };
  return [...memory, ...rules(home), ...rules(dir)];
}

/** Дерево каталога: путь → содержимое файла или «-> цель» симлинка; в `.git` не заходит. */
export function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = path.join(dir, e.name);
      const rel = path.relative(root, p);
      if (e.isSymbolicLink()) out[rel] = `-> ${readlinkSync(p)}`;
      else if (e.isDirectory()) {
        out[`${rel}/`] = "";
        walk(p);
      } else out[rel] = readFileSync(p, "utf8");
    }
  };
  walk(root);
  return out;
}
