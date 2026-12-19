import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import { BYPASSES } from "../../../skills/github/scripts/bypasses.ts";
import { sources } from "../../../skills/spec/scripts/harness.ts";
import { PACKAGE_BUNX } from "../../../skills/spec/scripts/package-run.ts";
import {
  bareClone,
  BIN,
  elves,
  elvesPackage,
  bunxPackage,
  bunxServesPackages,
  loadedAtStart,
  machineManifest,
  npmPackage,
  pluginHooks,
  previousHooks,
  previousMachine,
  pluginRoot,
  REPO,
  runPluginHook,
  sandbox,
  SKILLS,
  snapshot,
  type ElvesPackage,
  type PluginHook,
  type Sandbox,
} from "../../lib/elves.ts";
import { npmRegistry, type Registry } from "../../lib/registry.ts";
import { tmpDir, writeTree } from "../../lib/spec.ts";
import { SPAWN_TIMEOUT, unprivilegedOwns } from "../../lib/spawn.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

/** Версия пакета релиза, которым ставится флоу, — `2026.1015.1` у тега `v2026.10.15.1`. */
const VERSION = "2026.1015.1";

let sb: Sandbox;
let tmp: string;
let home: string;
let proj: string;
let env: Record<string, string>;

beforeEach(() => {
  sb = sandbox();
  ({ tmp, home, proj, env } = sb);
});
afterEach(() => sb.cleanup());

// пакет Elves этого клона (src), он же из npm версии VERSION (release — сам релиз, #557) и реестр npm с ней: один раз
// на файл
let packages: { dir: string; cleanup: () => void };
let src: ElvesPackage;
let release: { bin: string };
let registry: Registry;
beforeAll(async () => {
  packages = tmpDir();
  src = elvesPackage(path.join(packages.dir, "src"));
  release = {
    bin: npmPackage(path.join(packages.dir, "npm"), src.dir, VERSION, src.sha),
  };
  registry = await npmRegistry([VERSION]);
});
afterAll(() => {
  registry.stop();
  packages.cleanup();
});

function install(
  args: string[] = [],
  cwd = proj,
  extra: Record<string, string> = {},
) {
  return elves(sb, ["install", ...args], { cwd, env: extra });
}

const read = (p: string) => readFileSync(p, "utf8");
const isLink = (p: string) => lstatSync(p).isSymbolicLink();
const gone = (p: string) =>
  lstatSync(p, { throwIfNoEntry: false }) === undefined;

/**
 * Проект на bun со своей зависимостью — пакетом workspace по `file:`: lockfile есть, как у живого проекта, а реестр для
 * него не нужен.
 */
function bunProject(fields: Record<string, unknown> = {}) {
  writeTree(proj, {
    "package.json":
      JSON.stringify(
        {
          name: "app",
          private: true,
          dependencies: { "@app/util": "file:./util" },
          ...fields,
        },
        null,
        2,
      ) + "\n",
    "util/package.json":
      JSON.stringify({ name: "@app/util", version: "1.0.0" }) + "\n",
  });
  const r = spawnSync(process.execPath, ["install"], {
    cwd: proj,
    env,
    encoding: "utf8",
  });
  expect(r.status).toBe(0);
  expect(existsSync(path.join(proj, "bun.lock"))).toBe(true);
}

/**
 * Проект тонкий (#552): в репозитории — версия пакета `@miroshnik/elves` для харнесса, spec-скриптов и CI, манифест и шим
 * очереди; канон и скиллы — на машине. Обновление проекта — подъём версии, а не копия на тысячи строк.
 */
describe("В проект — тонкий флоу: версия пакета, манифест и шим slot, без копии флоу", () => {
  it("install в проект без флоу ставит devDependency пакета, .agents/elves.json и шим slot — без копии флоу", () => {
    bunProject();
    const r = elves(sb, ["install"], { bin: release.bin, env: registry.env });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      `package.json, bun.lock — @miroshnik/elves ${VERSION} (bun install)`,
    );
    const pkg = JSON.parse(read(path.join(proj, "package.json")));
    expect(pkg.devDependencies).toEqual({ "@miroshnik/elves": VERSION });
    expect(pkg.dependencies).toEqual({ "@app/util": "file:./util" });
    expect(read(path.join(proj, "bun.lock"))).toContain(
      `"@miroshnik/elves@${VERSION}"`,
    );
    expect(
      JSON.parse(
        read(path.join(proj, "node_modules/@miroshnik/elves/package.json")),
      ).version,
    ).toBe(VERSION);
    expect(JSON.parse(read(path.join(proj, ".agents/elves.json")))).toEqual({
      auto: false,
      language: "en",
    });
    expect(read(path.join(proj, ".agents/slot.sh"))).toContain(
      "elves slot --for $$",
    );
    expect(gone(path.join(proj, "AGENTS.md"))).toBe(true);
    expect(readdirSync(path.join(proj, ".agents")).sort()).toEqual([
      "elves.json",
      "slot.sh",
    ]);
  });

  /**
   * Облачные сессии флоу не поддерживает (#837, capability `elves#cloud-session`): хук SessionStart облачной сессии в
   * `.claude/settings.json` установка больше не кладёт — ни тонкому проекту, ни клону Elves, — а свои настройки проекта
   * не трогает.
   */
  it("Установка в проект не ставит облачный хук", () => {
    expect(install().code).toBe(0);
    // без auto в настройках — только правила ask (#840), хуков нет
    expect(
      Object.keys(JSON.parse(read(path.join(proj, ".claude/settings.json")))),
    ).toEqual(["permissions"]);
    const settings = JSON.stringify({
      permissions: { allow: ["Bash(ls)"] },
      hooks: {
        SessionStart: [
          { hooks: [{ type: "command", command: "echo мой хук" }] },
        ],
      },
    });
    writeTree(proj, { ".claude/settings.json": settings });
    expect(install(["--auto"]).code).toBe(0);
    expect(read(path.join(proj, ".claude/settings.json"))).toBe(settings);
    const clone = bareClone(path.join(tmp, "clone"));
    expect(install([], clone).code).toBe(0);
    expect(existsSync(path.join(clone, ".claude"))).toBe(false);
  });

  /** Lockfile проекта установка не заводит: без него `bun install` не запускается, команда — строкой. */
  it("без lockfile — только версия в package.json и команда установки зависимостей; lockfile не появляется", () => {
    writeTree(proj, {
      "package.json":
        JSON.stringify({ name: "app", private: true }, null, 2) + "\n",
    });
    const r = elves(sb, ["install"], { bin: release.bin, env: registry.env });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      `package.json — @miroshnik/elves ${VERSION}; no lockfile — install the dependencies: bun install`,
    );
    expect(
      JSON.parse(read(path.join(proj, "package.json"))).devDependencies,
    ).toEqual({ "@miroshnik/elves": VERSION });
    expect(readdirSync(proj).sort()).toEqual([
      ".agents",
      ".claude",
      ".git",
      ".worktreeinclude",
      "package.json",
    ]);
  });

  it("менеджер пакетов не поставил пакет (нет сети) — версия в package.json, предупреждение с командой, код 0", () => {
    bunProject();
    const r = elves(sb, ["install"], {
      bin: release.bin,
      env: { npm_config_registry: "http://127.0.0.1:9/" },
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(
      /^!! package\.json — @miroshnik\/elves 2026\.1015\.1, but bun\.lock isn't updated: bun install — .*; run it yourself$/m,
    );
    expect(
      JSON.parse(read(path.join(proj, "package.json"))).devDependencies,
    ).toEqual({ "@miroshnik/elves": VERSION });
  });

  /** Ни скриптов, ни тестов на JS — закреплять нечего; канон и скиллы проекту даёт машина. */
  it("проект без package.json — без devDependency: манифест и шим", () => {
    expect(elves(sb, ["install"], { bin: release.bin }).code).toBe(0);
    expect(readdirSync(proj).sort()).toEqual([
      ".agents",
      ".claude",
      ".git",
      ".worktreeinclude",
    ]);
    expect(readdirSync(path.join(proj, ".agents")).sort()).toEqual([
      "elves.json",
      "slot.sh",
    ]);
  });

  /** Клон — не релиз: версии, которую закрепить, у него нет (#558, вопрос 5). */
  it("установщик не релиз (клон) — devDependency не трогает: предупреждение с причиной", () => {
    writeTree(proj, {
      "package.json":
        JSON.stringify({ name: "app", private: true }, null, 2) + "\n",
    });
    const r = install();
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      "!! package.json — @miroshnik/elves isn't added: this installer isn't a release (a clone or no releases yet)",
    );
    expect(JSON.parse(read(path.join(proj, "package.json")))).toEqual({
      name: "app",
      private: true,
    });
  });

  /**
   * Канон Claude Code берёт из `~/.claude/rules` (#957): блок со ссылкой на него в AGENTS.md нужен был другим агентам.
   * Блок прежней версии убирает `update` (capability `elves#update`).
   */
  it("`elves install` в проекте не пишет в `AGENTS.md` блок со ссылкой на канон машины: файл проекта — как был, без него — не появляется", () => {
    expect(install().code).toBe(0);
    expect(gone(path.join(proj, "AGENTS.md"))).toBe(true);
    const text = "# Проект\n\nСвои правила.\n";
    writeFileSync(path.join(proj, "AGENTS.md"), text);
    expect(install().code).toBe(0);
    expect(read(path.join(proj, "AGENTS.md"))).toBe(text);
    expect(elves(sb, ["check"]).code).toBe(0);
  });

  /**
   * Подпись файлов установки — команда из npm (#559): пакет из npm — сам релиз, а `bunx github:miroshnik/elves` —
   * запасной путь README.
   */
  // spec-existing #957: подпись шима и .gitignore прежняя, из теста ушёл только блок AGENTS.md
  it("шим очереди и блок .gitignore подписаны командой из npm — bunx @miroshnik/elves install, а не bunx github:", () => {
    writeFileSync(path.join(proj, ".gitignore"), ".agents/\n");
    expect(install().code).toBe(0);
    for (const file of [".agents/slot.sh", ".gitignore"]) {
      const text = read(path.join(proj, file));
      expect(text).toContain("`bunx @miroshnik/elves install`");
      expect(text).not.toContain("github:");
    }
  });

  /**
   * bunx ставит пакет в node_modules своего каталога и запускает его bin по шебангу — так же, как `bun add` пакета из
   * `bun pm pack`: только файлы из `files`, TypeScript в node_modules Bun стирает сам. Кеш bun — свой, в песочнице.
   */
  it("через bunx из пакета Elves: bin из node_modules под Bun ставит тонкий флоу", () => {
    const bunEnv = {
      ...env,
      BUN_INSTALL_CACHE_DIR: path.join(tmp, "bun-cache"),
    };
    const pack = spawnSync(
      process.execPath,
      ["pm", "pack", "--destination", tmp, "--quiet"],
      { cwd: REPO, env: bunEnv, encoding: "utf8" },
    );
    expect(pack.status).toBe(0);
    const tgz = pack.stdout.trim().split("\n").pop()!;
    const bunx = path.join(tmp, "bunx");
    writeTree(bunx, { "package.json": "{}\n" });
    expect(
      spawnSync(process.execPath, ["add", "--silent", tgz], {
        cwd: bunx,
        env: bunEnv,
        encoding: "utf8",
      }).status,
    ).toBe(0);
    const r = spawnSync(
      path.join(bunx, "node_modules/.bin/elves"),
      ["install"],
      { cwd: proj, env, encoding: "utf8" },
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(JSON.parse(read(path.join(proj, ".agents/elves.json")))).toEqual({
      auto: false,
      language: "en",
    });
    expect(read(path.join(proj, ".agents/slot.sh"))).toContain(
      "elves slot --for $$",
    );
  });

  it("корень установки — корень git-репозитория, даже при запуске из подкаталога", () => {
    mkdirSync(path.join(proj, "src/app"), { recursive: true });
    expect(install([], path.join(proj, "src/app")).code).toBe(0);
    expect(existsSync(path.join(proj, ".agents/elves.json"))).toBe(true);
    expect(existsSync(path.join(proj, "src/app/.agents"))).toBe(false);
  });
});

/**
 * Песочница агента не пускает запись в `.claude/skills` (Seatbelt у Claude Code — EPERM): установка на машину
 * обрывается на каталоге плагина. Тест закрывает каталог правами — отказ тот же
 * по сути (EACCES); под root права не запрещают ничего — установщик идёт от непривилегированного пользователя (#598).
 */
describe("Отказ в записи посреди установки — понятная строка вместо стека, повтор доводит установку", () => {
  const skillsDir = () => path.join(home, ".claude/skills");
  const lock = () => (
    mkdirSync(skillsDir(), { recursive: true }),
    unprivilegedOwns(skillsDir()),
    chmodSync(skillsDir(), 0o555)
  );
  const install = (args: string[]) =>
    elves(sb, ["install", ...args], { unprivileged: true });
  const update = () => elves(sb, ["update", "-g"], { unprivileged: true });
  beforeEach(
    () => (
      mkdirSync(path.join(home, ".claude"), { recursive: true }),
      unprivilegedOwns(tmp)
    ),
  );
  // каталог без права записи не удалить — права возвращаются до уборки песочницы
  afterEach(() => existsSync(skillsDir()) && chmodSync(skillsDir(), 0o755));

  it("нет права писать в ~/.claude/skills — install -g: код 2, строка с путём и командой для своего терминала, без стека", () => {
    lock();
    const r = install(["-g"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("~/.claude/skills/elves");
    expect(r.stderr).toContain("bunx @miroshnik/elves install -g");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it("отказ оставляет машину прошлой раскладки рабочей: плагин, правила и ссылки скиллов — как были", () => {
    expect(install(["-g"]).code).toBe(0);
    previousMachine(home);
    unprivilegedOwns(tmp);
    chmodSync(skillsDir(), 0o555);
    const before = snapshot(home);
    expect(update().code).toBe(2);
    expect(snapshot(home)).toEqual(before);
  });

  it("обрыв посреди копии: манифест уже в каталоге плагина, файлов флоу нет — повтор признаёт каталог своим и доводит установку", () => {
    expect(install(["-g"]).code).toBe(0);
    const whole = snapshot(home);
    for (const f of readdirSync(pluginRoot(home)).filter(
      (n) => n !== ".agents",
    ))
      rmSync(path.join(pluginRoot(home), f), { recursive: true });
    expect(readdirSync(pluginRoot(home))).toEqual([".agents"]);
    const r = install(["-g"]);
    expect({
      code: r.code,
      warned: r.stderr.includes("isn't the Elves plugin"),
    }).toEqual({ code: 0, warned: false });
    expect(snapshot(home)).toEqual(whole);
  });

  it("update -g: нет права писать в ~/.claude/skills — код 2, та же строка с командой update -g", () => {
    install(["-g"]);
    rmSync(path.join(skillsDir(), "elves"), { recursive: true });
    chmodSync(skillsDir(), 0o555);
    const r = update();
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("~/.claude/skills/elves");
    expect(r.stderr).toContain("bunx @miroshnik/elves update -g");
  });

  it("копию, которая уже совпадает, установка не переписывает: ~/.claude/skills без права записи не мешает повтору без изменений", () => {
    install(["-g"]);
    chmodSync(skillsDir(), 0o555);
    expect(install(["-g"]).code).toBe(0);
    expect(update().code).toBe(0);
  });
});

/**
 * Файлы тонкого проекта коммитятся: без шима `.agents/slot.sh` в коммите скрипт package.json в CI и чужом чекауте падает
 * на `. .agents/slot.sh`, без манифеста другой чекаут не знает режима и языка (#558, вопрос 4). Исключение действует,
 * только если идёт после игнорирующего правила, — поэтому блок Elves в конце `.gitignore`.
 */
describe("Файлы флоу не игнорируются git проекта — иначе их нет в коммите, чужом чекауте и CI", () => {
  const gitignore = () => read(path.join(proj, ".gitignore"));
  // игнорируемые git файлы проекта — по одному, и внутри игнорируемых каталогов
  const ignored = () =>
    execFileSync(
      "git",
      ["ls-files", "--others", "--ignored", "--exclude-standard"],
      { cwd: proj, env, encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean)
      .sort();

  it(".agents/ в .gitignore проекта — install дописывает в конец .gitignore блок Elves: манифест и шим не игнорируются, своё в .agents — как прежде, свои строки на месте, повтор блок не дублирует", () => {
    writeTree(proj, {
      ".gitignore": "node_modules/\n.agents/\n",
      ".agents/notes.md": "мои заметки\n",
    });
    const r = install();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(".gitignore");
    expect(ignored()).toEqual([".agents/notes.md"]);
    const text = gitignore();
    expect(text).toStartWith("node_modules/\n.agents/\n");
    expect(text).toContain("\n!/.agents/elves.json\n!/.agents/slot.sh\n");
    expect(text).toMatch(/\n# elves:begin[^\n]*\n[^]*\n# elves:end\n$/);
    install();
    expect(gitignore()).toBe(text);
  });

  /**
   * Шаблоны, которые прятали файлы копии (`CLAUDE.md`, `.claude/`, `vendor/`), тонкому проекту безразличны: его файлы —
   * не там; `.claude/settings.json` с правилами ask флоу пишет только проекту без auto (#840).
   */
  it("шаблоны CLAUDE.md, .claude/ и vendor/ тонкому проекту с auto не мешают — исключений не нужно", () => {
    writeTree(proj, { ".gitignore": "CLAUDE.md\n.claude/\nvendor/\n" });
    expect(install(["--auto"]).code).toBe(0);
    expect(gitignore()).toBe("CLAUDE.md\n.claude/\nvendor/\n");
    expect(ignored()).toEqual([]);
    expect(elves(sb, ["check"]).code).toBe(0);
  });

  it("ничего не игнорируется — .gitignore не создаётся и не меняется; ставший ненужным блок убирается", () => {
    install();
    expect(existsSync(path.join(proj, ".gitignore"))).toBe(false);
    writeFileSync(path.join(proj, ".gitignore"), "dist");
    install();
    expect(gitignore()).toBe("dist");
    writeFileSync(path.join(proj, ".gitignore"), "dist\n.agents/\n");
    install();
    expect(gitignore()).toContain("# elves:begin");
    writeFileSync(
      path.join(proj, ".gitignore"),
      gitignore().replace("dist\n.agents/\n", "dist\n"),
    );
    install();
    expect(gitignore()).toBe("dist\n");
  });

  /**
   * Личные правила (core.excludesFile, `.git/info/exclude`) — не проекта. Исключение файла безвредно для всех, а
   * исключение каталога с `/<каталог>/*` спрятало бы остальное в нём у тех, у кого такого правила нет.
   */
  it("шаблон файла вне проекта (core.excludesFile) снимается исключением в .gitignore проекта; каталог, исключённый вне проекта, — ❌ с правилом, исключений на него в .gitignore проекта нет", () => {
    writeTree(home, { ".config/git/ignore": "slot.sh\n" });
    expect(install().code).toBe(0);
    expect(gitignore()).toContain("\n!/.agents/slot.sh\n");
    rmSync(path.join(proj, ".gitignore"));
    writeTree(home, { ".config/git/ignore": ".agents/\n" });
    const r = install();
    expect(r.code).toBe(0);
    expect(existsSync(path.join(proj, ".gitignore"))).toBe(false);
    expect(r.stderr).toContain("❌ .agents/ — ");
    expect(r.stderr).toContain(".config/git/ignore:1 «.agents/»");
    expect(ignored()).toEqual([".agents/elves.json", ".agents/slot.sh"]);
  });
});

/**
 * Тяжёлые проверки проекта идут очередью машины (capability `slot`). Обёртка — в самих скриптах `package.json`: их
 * зовёт любой — агент, человек в терминале, `github pr premerge`. `build` не оборачивается — его запускают хостинг и Docker, где
 * шима или пакета может не быть; watch — долгий, занял бы слот надолго.
 */
describe("Проверки проекта идут очередью машины: install оборачивает их скрипты package.json в шим slot", () => {
  const SCRIPTS = {
    build: "next build",
    dev: "next dev",
    lint: "eslint .",
    typecheck: "tsc --noEmit && tsc -p tsconfig.test.json --noEmit",
    test: "bun test",
    "test:e2e": "playwright test",
    "test:watch": "bun test --watch",
  };
  const pkgFile = () => path.join(proj, "package.json");
  const scripts = () => JSON.parse(read(pkgFile())).scripts;
  const slot = (cmd: string) => `. .agents/slot.sh && ${cmd}`;
  /** elves песочницы — bin этого клона: шим зовёт `elves slot` из PATH, как из node_modules/.bin проекта. */
  const elvesOnPath = () => symlinkSync(BIN, path.join(sb.bin, "elves"));

  it("установка оборачивает lint, typecheck, test и test:* в slot, build и watch — нет", () => {
    writeTree(proj, {
      "package.json":
        JSON.stringify({ name: "app", scripts: SCRIPTS }, null, 2) + "\n",
    });
    const r = install();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("package.json");
    expect(scripts()).toEqual({
      ...SCRIPTS,
      lint: slot("eslint ."),
      typecheck: slot(SCRIPTS.typecheck),
      test: slot("bun test"),
      "test:e2e": slot("playwright test"),
    });
  });

  /**
   * Шим зовёт `elves slot` пакета проекта, в `if command -v elves`: без elves на PATH (CI до установки
   * зависимостей, чекаут без пакета) команда идёт как есть, сбой elves роняет скрипт его кодом — проверено в #552.
   */
  it("скрипты package.json тонкого проекта идут через шим slot: с elves на PATH — в слоте машины, без elves — как есть, сбой elves роняет скрипт с его кодом", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: { test: 'echo "slot=[$ELVES_SLOT_CPUS]"' },
      }),
    });
    install();
    const run = () =>
      spawnSync("sh", ["-c", scripts().test], {
        cwd: proj,
        env,
        encoding: "utf8",
      });
    expect(run()).toMatchObject({ status: 0, stdout: "slot=[]\n" });
    elvesOnPath();
    expect(run()).toMatchObject({
      status: 0,
      stdout: expect.stringMatching(/^slot=\[[1-9]\d*\]\n$/),
    });
    rmSync(path.join(sb.bin, "elves"));
    writeFileSync(path.join(sb.bin, "elves"), "#!/bin/sh\nexit 3\n", {
      mode: 0o755,
    });
    expect(run()).toMatchObject({ status: 3, stdout: "" });
  });

  /** bun run дописывает аргументы к скрипту в конец его строки: `bun run test <файл>` — так же и с обёрткой. */
  it("обёрнутый скрипт идёт как прежде: кавычки команды на месте, аргументы — в её конце", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: { test: `printf '%s|' "it's"` },
      }),
    });
    install();
    elvesOnPath();
    const r = spawnSync("sh", ["-c", `${scripts().test} 'a b'`], {
      cwd: proj,
      env,
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("it's|a b|");
  });

  /**
   * Bun сам подгружает env-файлы рабочего каталога: прод-ключи `.env.local` не должны дойти через slot до раннера
   * тестов, который без обёртки их не видел (tests/standards/scripts/no-env-file). Окружение песочницы — без `CI`: команда идёт
   * через слот, очередь — в её домашнем каталоге.
   */
  it("команда под slot не видит ключей env-файлов рабочего каталога", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: {
          test: `echo "[$ELVES_DOTENV|$ELVES_DOTENV_LOCAL|\${ELVES_SLOT_CPUS:+slot}]"`,
        },
      }),
      ".env": "ELVES_DOTENV=dotenv\n",
      ".env.local": "ELVES_DOTENV_LOCAL=prod-key\n",
    });
    install();
    elvesOnPath();
    const r = spawnSync("sh", ["-c", scripts().test], {
      cwd: proj,
      env,
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("[||slot]\n");
  });

  it("повторная установка не оборачивает дважды, отступ и конец package.json — как были", () => {
    writeTree(proj, {
      "package.json": `{\n\t"name": "app",\n\t"scripts": {\n\t\t"test": "bun test"\n\t}\n}`,
    });
    install();
    const once = read(pkgFile());
    expect(once).toBe(
      `{\n\t"name": "app",\n\t"scripts": {\n\t\t"test": "${slot("bun test")}"\n\t}\n}`,
    );
    install();
    expect(read(pkgFile())).toBe(once);
  });

  /**
   * `bun` читает bin пакета сам, мимо шебанга: без `--no-env-file` Bun подгрузил бы env-файлы рабочего каталога, и
   * скрипт отдал бы их ключи дальше — `spec-break` проверяемой команде, `spec-run` и `spec-diff` — `gh` и `git`
   * (tests/standards/scripts/no-env-file, #596). Скрипт `package.json` идёт как у npm: `sh -c` в корне проекта,
   * `node_modules/.bin` первым в PATH.
   */
  it("скрипт spec из package.json тонкого проекта не видит ключей env-файлов рабочего каталога", () => {
    const probe = `sh -c 'echo "[$ELVES_DOTENV|$ELVES_DOTENV_LOCAL]" >> probe.txt; read x < f.txt; [ "$x" = ok ]'`;
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: {
          "spec:break": `bun --no-env-file node_modules/.bin/elves spec-break --file f.txt --find ok --replace no -- ${probe}`,
        },
      }),
      "f.txt": "ok\n",
      ".env": "ELVES_DOTENV=dotenv\n",
      ".env.local": "ELVES_DOTENV_LOCAL=prod-key\n",
    });
    expect(install().code).toBe(0);
    const bin = path.join(proj, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    symlinkSync(BIN, path.join(bin, "elves"));
    const r = spawnSync("sh", ["-c", scripts()["spec:break"]], {
      cwd: proj,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(read(path.join(proj, "probe.txt"))).toBe("[|]\n[|]\n");
  });

  /**
   * Веток Yarn 2+, npm и pnpm у установщика нет (эпик #906, #910): тесты установки в такой проект — обёртка Yarn 2+
   * строкой у slot пакета через bunx (#608), её проверка настоящим Yarn, команды установки других менеджеров — ушли вместе
   * с кодом. Проект с наследством Yarn 2+ — забытый `.yarnrc.yml` и обёртка прошлой установки (`PACKAGE_BUNX slot`) —
   * получает шим slot.sh, как любой проект на Bun; свой скрипт пакета через bunx (`spec:doc`) — проекта, его установка
   * не трогает. Проект, который объявляет Yarn в `packageManager`, — не на Bun: `install` в него отказывает (#907).
   */
  it("Тесты установки в проект на Yarn 2+ и под npm или pnpm удалены вместе с кодом, который они держали", () => {
    const specDoc = `${PACKAGE_BUNX} spec-doc .spec-report.xml`;
    const yarnSlot = `${PACKAGE_BUNX} slot 'eslint .'`;
    writeTree(proj, {
      ".yarnrc.yml": "nodeLinker: node-modules\n",
      "package.json": JSON.stringify({
        scripts: { test: "bun test", lint: yarnSlot, "spec:doc": specDoc },
      }),
    });
    install();
    expect(scripts()).toEqual({
      test: slot("bun test"),
      lint: slot("eslint ."),
      "spec:doc": specDoc,
    });
    expect(elves(sb, ["check"]).code).toBe(0);
  });

  it("check называет обёртку прошлой установки несоответствием, update переписывает её", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: { lint: "eslint .", test: "bun test" },
      }),
    });
    install();
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: {
          lint: scripts().lint,
          test: `${PACKAGE_BUNX} slot 'bun test'`,
        },
      }),
    });
    const c = elves(sb, ["check"]);
    expect(c.code).toBe(1);
    expect(c.stdout).toMatch(
      /~ package\.json — [^\n]*previous install — knip doesn't see the command[^\n]*\btest\b/,
    );
    expect(c.stdout).not.toMatch(/~ package\.json — [^\n]*\blint\b/);
    const u = elves(sb, ["update"]);
    expect(u.code).toBe(0);
    expect(scripts()).toEqual({
      lint: slot("eslint ."),
      test: slot("bun test"),
    });
    expect(elves(sb, ["check"]).code).toBe(0);
  });

  /**
   * knip разбирает скрипты package.json: по скрипту `bun test` плагин Bun берёт входами файлы тестов и `preload` из
   * bunfig.toml, по бинарнику команды зависимость считается использованной. Команду строкой-аргументом knip не видел —
   * deadCode проекта краснел от установки флоу, а не от кода. knip — настоящий, из devDependencies Elves, под node.
   */
  it("после установки флоу knip видит команды обёрнутых скриптов: тесты bun test и preload — входы, бинарник команды — использованная зависимость", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        name: "app",
        private: true,
        type: "module",
        scripts: { lint: "eslint .", test: "bun test" },
        devDependencies: { eslint: "^10.0.0", knip: "^6.41.0" },
      }),
      "bunfig.toml": '[test]\npreload = ["./tests/lib/setup.ts"]\n',
      "knip.json": JSON.stringify({
        project: ["src/**/*.ts", "tests/**/*.ts"],
      }),
      "src/index.ts":
        "export const sum = (a: number, b: number): number => a + b;\n",
      "tests/sum.test.ts":
        'import { expect, it } from "bun:test";\nimport { sum } from "../src/index.ts";\n\nit("сумма", () => expect(sum(1, 2)).toBe(3));\n',
      "tests/lib/setup.ts": 'process.env.TZ = "UTC";\n',
      "node_modules/eslint/package.json": JSON.stringify({
        name: "eslint",
        version: "10.0.0",
        bin: { eslint: "bin/eslint.js" },
      }),
      "node_modules/eslint/bin/eslint.js": "",
    });
    symlinkSync(
      path.join(REPO, "node_modules/knip"),
      path.join(proj, "node_modules/knip"),
    );
    symlinkSync(
      execFileSync("sh", ["-c", "command -v node"], {
        encoding: "utf8",
      }).trim(),
      path.join(sb.bin, "node"),
    );
    expect(install().code).toBe(0);
    expect(scripts()).toMatchObject({
      lint: slot("eslint ."),
      test: slot("bun test"),
    });
    const knip = spawnSync(
      "node",
      ["node_modules/knip/bin/knip.js", "--no-progress"],
      { cwd: proj, env, encoding: "utf8" },
    );
    expect({ code: knip.status, out: knip.stdout + knip.stderr }).toEqual({
      code: 0,
      out: "",
    });
  });

  it("check называет скрипт без slot несоответствием, update оборачивает и зовёт закоммитить package.json", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: { lint: "eslint .", test: "bun test" },
      }),
    });
    install();
    expect(elves(sb, ["check"]).code).toBe(0);
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: { lint: scripts().lint, test: "bun test" },
      }),
    });
    const c = elves(sb, ["check"]);
    expect(c.code).toBe(1);
    expect(c.stdout).toMatch(/~ package\.json — [^\n]*\btest\b/);
    expect(c.stdout).not.toMatch(/~ package\.json — [^\n]*\blint\b/);
    const u = elves(sb, ["update"]);
    expect(u.code).toBe(0);
    expect(scripts().test).toBe(slot("bun test"));
    expect(u.stdout).toMatch(
      /\n {2}git add -A -- package\.json [^\n]*&& git commit/,
    );
    expect(elves(sb, ["check"]).code).toBe(0);
  });

  /**
   * turbo 2 в strict env mode пропускает задачам только переменные, названные в turbo.json: без проброса раннер не
   * видит `ELVES_SLOT_CPUS` и берёт машину целиком, а вложенный скрипт в slot — `ELVES_SLOT` и ждёт собственный
   * слот. `globalPassThroughEnv`, а не `globalEnv`: в хэш кэша они не входят, а `ELVES_SLOT` у каждого прогона свой.
   * turbo.json правит владелец проекта (в нём бывают комментарии — JSONC), поэтому install и check только
   * предупреждают; отставанием флоу это не считается.
   */
  it("скрипт в slot зовёт turbo без проброса переменных очереди — install и check предупреждают готовой строкой для turbo.json, отставанием это не считается", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: { lint: "eslint .", test: "turbo run test --filter=web" },
      }),
      "turbo.json": `{\n  // кэш\n  "globalPassThroughEnv": ["SENTRY_*", "ELVES_SLOT_CPUS",],\n  "tasks": { "test": {} }\n}\n`,
    });
    const ready = `"globalPassThroughEnv": ["SENTRY_*", "ELVES_SLOT_CPUS", "ELVES_SLOT"]`;
    const i = install();
    expect(i.code).toBe(0);
    expect(i.stderr).toContain(
      `!! turbo.json — ELVES_SLOT doesn't reach the runner`,
    );
    expect(i.stderr).toContain(ready);
    const c = elves(sb, ["check"]);
    expect(c.code).toBe(0);
    expect(c.stdout).toMatch(
      /up to date[^\n]*\n {2}! turbo\.json — ELVES_SLOT doesn't reach the runner: turbo in strict env mode/,
    );
    expect(c.stdout).toContain(ready);
    expect(elves(sb, ["check", "--hook"]).stdout).toContain(ready);
  });

  it("предупреждения нет, если переменные очереди доходят до задач turbo — globalPassThroughEnv или globalEnv с масками, envMode loose, --env-mode=loose — или turbo зовёт скрипт вне очереди", () => {
    const warning = (
      scripts: Record<string, string>,
      turbo: string,
      file = "turbo.json",
    ) => {
      for (const f of ["turbo.json", "turbo.jsonc"])
        rmSync(path.join(proj, f), { force: true });
      writeTree(proj, {
        "package.json": JSON.stringify({ scripts }),
        [file]: turbo,
      });
      return /^!! turbo\.jsonc? — .*$/m.exec(install().stderr)?.[0] ?? null;
    };
    const test = { test: "bunx turbo test" };
    expect(warning(test, `{ "tasks": {} }`)).toContain(
      `"globalPassThroughEnv": ["ELVES_SLOT", "ELVES_SLOT_CPUS"]`,
    );
    expect(
      warning(
        test,
        `{ "globalPassThroughEnv": ["ELVES_SLOT", "ELVES_SLOT_CPUS"] }`,
      ),
    ).toBeNull();
    expect(warning(test, `{ "globalEnv": ["ELVES_*"] }`)).toBeNull();
    expect(
      warning(test, `{ "globalPassThroughEnv": ["ELVES_*", "!ELVES_SLOT"] }`),
    ).toContain(`"globalPassThroughEnv": ["ELVES_*", "ELVES_SLOT"]`);
    expect(warning(test, `{ "envMode": "loose" }`)).toBeNull();
    expect(
      warning({ test: "turbo run test --env-mode=loose" }, `{}`),
    ).toBeNull();
    expect(warning({ test: "bun test tests/turbo" }, `{}`)).toBeNull();
    expect(warning({ build: "turbo run build" }, `{}`)).toBeNull();
    expect(
      warning(test, `{ /* JSONC */ "tasks": {}, }`, "turbo.jsonc"),
    ).toMatch(/^!! turbo\.jsonc — /);
    expect(
      warning(
        test,
        `{ /* JSONC */ "globalPassThroughEnv": ["ELVES_SLOT", "ELVES_SLOT_CPUS"] }`,
        "turbo.jsonc",
      ),
    ).toBeNull();
  });

  /**
   * Подъём стека — тяжёлая работа машины (capability `task-env#stacks`): `task-env up` ждёт очередь до здоровья
   * контейнеров, а свой `docker compose up` скрипта — нет. В шим его не обернуть: шим держит слот, пока идёт скрипт, а
   * `docker compose up` без `-d` идёт до Ctrl+C. Поэтому install и check называют скрипт с заменой, отставанием это не
   * считается.
   */
  it("скрипт package.json поднимает стек docker compose up мимо task-env — install и check называют его с заменой task-env up, отставанием это не считается", () => {
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: {
          lint: "eslint .",
          "db:up": "docker compose -f compose.db.yaml up -d --wait",
          stack: "docker-compose up",
          "db:logs": "docker compose logs -f db",
          "stack:task": "elves task-env up",
        },
      }),
    });
    const line =
      "! package.json — db:up, stack — bring a stack up with docker compose up outside the machine queue (slot): its start chokes neighbors' runs — bring it up with `bun --no-env-file node_modules/.bin/elves task-env up`, it waits for the queue until the containers are healthy";
    const i = install();
    expect(i.code).toBe(0);
    expect(i.stderr).toContain(`!${line}\n`);
    const c = elves(sb, ["check"]);
    expect(c.code).toBe(0);
    expect(c.stdout).toContain(`  ${line}\n`);
    writeTree(proj, {
      "package.json": JSON.stringify({
        scripts: { lint: "eslint .", "stack:task": "elves task-env up" },
      }),
    });
    expect(elves(sb, ["check"]).stdout).not.toContain("docker compose up");
  });
});

/**
 * В тонком проекте копии канона нет (#557): агент получает его с машины. Claude Code грузит `~/.claude/rules` без
 * диалога внешних импортов и во всех проектах машины.
 */
describe("На машину (-g) — канон, скиллы и хук: тонкий проект берёт канон с машины", () => {
  const canon = () =>
    realpathSync(path.join(home, ".claude/skills/elves/AGENTS.md"));

  it("скилл, которого больше нет в Elves, при переустановке удаляется; свой скилл на машине не трогается", () => {
    install(["-g"]);
    writeTree(home, {
      ".claude/skills/elves/skills/old/SKILL.md": "old",
      ".claude/skills/mine/SKILL.md": "mine",
      ".agents/skills/mine/SKILL.md": "mine",
    });
    install(["-g"]);
    expect(existsSync(path.join(home, ".claude/skills/elves/skills/old"))).toBe(
      false,
    );
    expect(read(path.join(home, ".claude/skills/mine/SKILL.md"))).toBe("mine");
    expect(read(path.join(home, ".agents/skills/mine/SKILL.md"))).toBe("mine");
  });

  it("чужой каталог на месте плагина не перезаписывается — отказ с причиной, код 2, ничего не поставлено; check -g его называет", () => {
    writeTree(home, { ".claude/skills/elves/SKILL.md": "свой elves" });
    const before = snapshot(home);
    const r = install(["-g"]);
    expect(r).toMatchObject({
      code: 2,
      stderr:
        "!! ~/.claude/skills/elves already exists and isn't the Elves plugin — left, nothing is installed; move it away to install Elves\n",
    });
    expect(elves(sb, ["check", "-g"])).toMatchObject({
      code: 1,
      stdout: expect.stringContaining(
        "  ~ ~/.claude/skills/elves — already exists and isn't the Elves plugin",
      ),
    });
    expect(elves(sb, ["update", "-g"]).code).toBe(2);
    expect(snapshot(home)).toEqual(before);
  });

  it("в манифесте копии — SHA Elves, из которого поставлено: у клона — его HEAD", () => {
    install(["-g"]);
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: REPO,
      encoding: "utf8",
    }).trim();
    expect(JSON.parse(read(machineManifest(home))).sha).toBe(head);
  });

  /** Поля проекта (`env`, `batch`, `auto`, `language`) живут в `.agents/elves.json` проекта, у машины их не бывает. */
  it("install -g пишет в манифест машины только поля установки — sha и tag: поля проекта из прежнего манифеста не переносит", () => {
    install(["-g"]);
    const manifest = machineManifest(home);
    const own = read(manifest);
    writeFileSync(
      manifest,
      JSON.stringify({
        ...JSON.parse(own),
        env: { services: { web: 3000 } },
        batch: true,
        auto: true,
        language: "ru",
      }),
    );
    install(["-g"]);
    expect(read(manifest)).toBe(own);
    expect(
      Object.keys(JSON.parse(own)).filter((k) => !["sha", "tag"].includes(k)),
    ).toEqual([]);
  });

  /**
   * bunx ставит пакет из GitHub архивом, без `.git`, и в `.bun-tag` оставляет лишь 7 знаков SHA: полный коммит виден
   * только в спецификаторе, по которому поставлено, — `package.json` каталога bunx рядом с node_modules.
   */
  it("из пакета bunx — SHA из спецификатора в package.json каталога bunx", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const bin = bunxPackage(path.join(tmp, "bunx"), src.dir, sha);
    expect(elves(sb, ["install", "-g"], { bin }).code).toBe(0);
    expect(JSON.parse(read(machineManifest(home))).sha).toBe(sha);
  });

  /**
   * Пакет называется `@miroshnik/elves` (#556): bun кладёт зависимость по имени пакета — в `node_modules/@miroshnik/elves`,
   * спецификатор — под полным именем. Не узнай установщик SHA, пакет релиза счёл бы себя пускателем из main и
   * перезапускался бы снова и снова.
   */
  it("из пакета под scope @miroshnik — SHA из спецификатора под полным именем пакета", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    const bin = bunxPackage(
      path.join(tmp, "bunx"),
      src.dir,
      sha,
      "@miroshnik/elves",
    );
    expect(elves(sb, ["install", "-g"], { bin }).code).toBe(0);
    expect(JSON.parse(read(machineManifest(home))).sha).toBe(sha);
  });

  /**
   * Один каталог на машине (#957): прежде копия лежала в `~/.agents/elves`, плагин был ссылкой на неё, а
   * `~/.agents/skills/<имя>` — ссылками для других агентов.
   */
  it("`elves install -g` ставит на машину канон (`~/.claude/rules/elves*.md`) и плагин (`~/.claude/skills/elves`); ссылок `~/.agents/skills/<name>` и каталога `~/.agents/elves` не создаёт", () => {
    expect(install(["-g"]).code).toBe(0);
    const plugin = path.join(home, ".claude/skills/elves");
    for (const rel of [
      "AGENTS.md",
      "claude/CLAUDE.md",
      "docs/ci-concurrency.md",
      "skills/spec/SKILL.md",
    ])
      expect({
        rel,
        same: read(path.join(plugin, rel)) === read(path.join(REPO, rel)),
      }).toEqual({ rel, same: true });
    expect(isLink(plugin)).toBe(false);
    expect(readlinkSync(path.join(home, ".claude/rules/elves.md"))).toBe(
      "../skills/elves/AGENTS.md",
    );
    expect(readlinkSync(path.join(home, ".claude/rules/elves-claude.md"))).toBe(
      "../skills/elves/claude/CLAUDE.md",
    );
    expect(readdirSync(path.join(home, ".claude/skills"))).toEqual(["elves"]);
    // на машине — только каталог Claude Code: ни ~/.agents, ни каталогов других агентов
    expect(readdirSync(home)).toEqual([".claude"]);
    expect(existsSync(path.join(proj, ".agents"))).toBe(false);
  });

  /**
   * Справка, которую агент «читает по необходимости», за 1–16 ноября прочитана 12 раз на 69 сессий (#846): правило
   * Claude Code с `paths:` грузится само, когда агент читает или правит подходящий файл.
   */
  it("Справка с `paths:` ставится в правила машины и называет файлы, при которых грузится", () => {
    mkdirSync(path.join(home, ".claude"));
    const r = install(["-g"]);
    expect(r.code).toBe(0);
    const rule = path.join(home, ".claude/rules/elves-testing.md");
    expect(readlinkSync(rule)).toBe("../skills/elves/docs/testing.md");
    expect(read(rule)).toStartWith('---\npaths:\n  - "**/*.test.*"\n');
    expect(r.stdout).toContain(
      ".claude/rules/elves-testing.md → .claude/skills/elves/docs/testing.md (loads with **/*.test.*, **/*.spec.*",
    );
    expect(
      readlinkSync(path.join(home, ".claude/rules/elves-ci-concurrency.md")),
    ).toBe("../skills/elves/docs/ci-concurrency.md");
    // документ для человека — не правило: без paths: в правила машины не ставится
    expect(gone(path.join(home, ".claude/rules/elves-prompt-cache.md"))).toBe(
      true,
    );
    // check -g называет недостающее правило справки отставанием, install -g ставит его снова
    rmSync(rule);
    const check = elves(sb, ["check", "-g"]);
    expect(check.code).toBe(1);
    expect(check.stdout).toContain(
      `+ ~/.claude/rules/elves-testing.md — loads with **/*.test.*`,
    );
    expect(install(["-g"]).code).toBe(0);
    expect(isLink(rule)).toBe(true);
  });

  it("правило справки, которая больше не правило, обновление машины убирает; своё правило пользователя остаётся", () => {
    mkdirSync(path.join(home, ".claude"));
    install(["-g"]);
    symlinkSync(
      "../skills/elves/docs/judgment.md",
      path.join(home, ".claude/rules/elves-judgment.md"),
    );
    writeTree(home, { "rules/mine.md": "мои правила\n" });
    symlinkSync(
      path.join(home, "rules/mine.md"),
      path.join(home, ".claude/rules/elves-mine.md"),
    );
    expect(elves(sb, ["check", "-g"]).stdout).toContain(
      "- ~/.claude/rules/elves-judgment.md — the reference is no longer a rule",
    );
    expect(install(["-g"]).code).toBe(0);
    expect(gone(path.join(home, ".claude/rules/elves-judgment.md"))).toBe(true);
    expect(read(path.join(home, ".claude/rules/elves-mine.md"))).toBe(
      "мои правила\n",
    );
  });

  // клон — копия пакета в песочнице, настоящий не трогаем
  it("--link из клона — плагин машины — ссылка на клон, правка в клоне видна сразу; манифеста машины нет, клон — как был", () => {
    mkdirSync(path.join(home, ".claude"));
    const clone = elvesPackage(path.join(tmp, "clone"));
    expect(
      elves(sb, ["install", "-g", "--link"], { bin: clone.bin }).code,
    ).toBe(0);
    expect(realpathSync(path.join(home, ".claude/rules/elves.md"))).toBe(
      realpathSync(path.join(clone.dir, "AGENTS.md")),
    );
    expect(realpathSync(path.join(home, ".claude/rules/elves-claude.md"))).toBe(
      realpathSync(path.join(clone.dir, "claude/CLAUDE.md")),
    );
    expect(realpathSync(path.join(home, ".claude/skills/elves"))).toBe(
      realpathSync(clone.dir),
    );
    expect(readdirSync(path.join(home, ".claude/skills"))).toEqual(["elves"]);
    expect(isLink(path.join(home, ".claude/skills/elves"))).toBe(true);
    expect(readdirSync(home)).toEqual([".claude"]);
    expect(clone.repo.git("status", "--porcelain")).toBe("");
    writeFileSync(path.join(clone.dir, "AGENTS.md"), "правка в клоне\n");
    expect(read(path.join(home, ".claude/rules/elves.md"))).toBe(
      "правка в клоне\n",
    );
    // копия вместо ссылки и обратно: клон не тронут
    expect(install(["-g"]).code).toBe(0);
    expect(isLink(path.join(home, ".claude/skills/elves"))).toBe(false);
    expect(read(path.join(clone.dir, "AGENTS.md"))).toBe("правка в клоне\n");
    expect(
      elves(sb, ["install", "-g", "--link"], { bin: clone.bin }).code,
    ).toBe(0);
    expect(realpathSync(path.join(home, ".claude/skills/elves"))).toBe(
      realpathSync(clone.dir),
    );
  });

  /**
   * Канон клона Elves — его корень: Claude Code сам читает корневой AGENTS.md, если CLAUDE.md нет, а правила машины с
   * `--link` ведут в тот же клон. Клон поэтому не грузит канон сам — ни симлинком в `.claude/rules`, ни корневым
   * AGENTS.md: `.claude/CLAUDE.md` клона выключает чтение AGENTS.md. Клон песочницы получает файлы `.claude/`, которые
   * закоммичены в Elves.
   */
  it("в клоне elves с --link канон не грузится дважды", () => {
    mkdirSync(path.join(home, ".claude"));
    const clone = elvesPackage(path.join(tmp, "clone"));
    for (const rel of execFileSync("git", ["ls-files", "-z", ".claude"], {
      cwd: REPO,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean)) {
      mkdirSync(path.dirname(path.join(clone.dir, rel)), { recursive: true });
      cpSync(path.join(REPO, rel), path.join(clone.dir, rel), {
        verbatimSymlinks: true,
      });
    }
    expect(
      elves(sb, ["install", "-g", "--link"], { bin: clone.bin }).code,
    ).toBe(0);
    const loaded = loadedAtStart(home, clone.dir, tmp);
    const once = (rel: string) =>
      loaded.filter((p) => p === realpathSync(path.join(clone.dir, rel)));
    expect(once("AGENTS.md")).toHaveLength(1);
    expect(once("claude/CLAUDE.md")).toHaveLength(1);
    expect(new Set(loaded).size).toBe(loaded.length);
  });

  /**
   * Плагин Elves (#860): каталог с `.claude-plugin/plugin.json` в `~/.claude/skills/<имя>/` — и симлинк тоже — Claude
   * Code грузит как `elves@skills-dir` на месте, без маркетплейса и копии в свой кеш. Один каталог вместо ссылки на каждый
   * скилл: скиллы `elves:<имя>`, хуки — из `hooks/hooks.json` плагина, а не из `~/.claude/settings.json`, где их надо
   * было сливать с хуками пользователя и сверять; агент исполнителя — тоже его.
   */
  it("Установка на машину ставит один каталог плагина и не пишет хуки в настройки Claude Code", () => {
    const mine = { hooks: [{ type: "command", command: "echo мой хук" }] };
    const settings = JSON.stringify({
      model: "opus",
      hooks: { SessionStart: [mine], Stop: [mine] },
    });
    writeTree(home, { ".claude/settings.json": settings });
    expect(install(["-g"]).code).toBe(0);
    expect(install(["-g"]).code).toBe(0);
    expect(read(path.join(home, ".claude/settings.json"))).toBe(settings);
    expect(readdirSync(path.join(home, ".claude/skills"))).toEqual(["elves"]);
    const plugin = path.join(home, ".claude/skills/elves");
    expect(
      JSON.parse(read(path.join(plugin, ".claude-plugin/plugin.json"))).name,
    ).toBe("elves");
    for (const rel of [
      "hooks/hooks.json",
      "agents/executor.md",
      "bin/elves.ts",
      "bin/shims/timeout",
      ...SKILLS.map((s) => `skills/${s}/SKILL.md`),
    ]) {
      expect({
        rel,
        same: read(path.join(plugin, rel)) === read(path.join(REPO, rel)),
      }).toEqual({ rel, same: true });
    }
    // машина без своих настроек Claude Code их и не получает
    rmSync(path.join(home, ".claude/settings.json"));
    expect(install(["-g"]).code).toBe(0);
    expect(gone(path.join(home, ".claude/settings.json"))).toBe(true);
  });

  /**
   * Хуки плагина — `hooks/hooks.json` (#860): `SessionStart` — `check --hook` установленного Elves по
   * `${CLAUDE_PLUGIN_ROOT}`, с запасным echo, если bun не запустился; `PreToolUse` (#839, capability
   * `github#github-guard`) — обработчик на каждое правило списка обходов с его `if`: Claude Code берёт в `if` одно
   * правило, и вызов без подходящей подкоманды процесса не стоит. Команду guard запускаем, как Claude Code: через shell,
   * `CLAUDE_PLUGIN_ROOT` — путь ссылки плагина, вход хука — на stdin.
   */
  it("Хуки плагина перечисляют те же обходы, что список флоу", () => {
    const json = JSON.parse(read(path.join(REPO, "hooks/hooks.json"))).hooks;
    expect(Object.keys(json)).toEqual(["SessionStart", "PreToolUse"]);
    const [start] = json.SessionStart;
    expect(start.matcher).toBe("startup|resume|clear");
    expect(start.hooks).toEqual([
      {
        type: "command",
        command:
          'bun --no-env-file "${CLAUDE_PLUGIN_ROOT}/bin/elves.ts" check --hook 2>&1 || echo "elves check unavailable (exit $?): work by the current flow and say so"',
        timeout: 60,
      },
    ]);
    expect(json.PreToolUse).toHaveLength(1);
    const [guard] = json.PreToolUse;
    expect(guard.matcher).toBe("Bash");
    expect(guard.hooks.map((h: PluginHook) => h.if)).toEqual(
      BYPASSES.map((b) => b.rule),
    );
    for (const h of guard.hooks)
      expect(h).toEqual({
        type: "command",
        if: h.if,
        command:
          'bun --no-env-file "${CLAUDE_PLUGIN_ROOT}/skills/github/scripts/github.ts" hook guard',
        timeout: 10,
      });

    // команда хука плагина машины запрещает `gh issue view` задачи репозитория сессии и называет task show скрипта машины
    mkdirSync(path.join(home, ".claude"));
    expect(install(["-g"]).code).toBe(0);
    execFileSync(
      "git",
      ["remote", "add", "origin", "git@github.com:acme/shop.git"],
      { cwd: proj },
    );
    const input = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git status && gh issue view 7" },
      cwd: proj,
    });
    const r = runPluginHook(sb, pluginHooks(home, "PreToolUse")[0]!.command, {
      input,
    });
    expect(r.code).toBe(0);
    const decision = JSON.parse(r.stdout).hookSpecificOutput;
    expect(decision).toMatchObject({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
    });
    expect(decision.permissionDecisionReason).toEndWith(
      `Run instead: bun --no-env-file ${realpathSync(path.join(home, ".claude/skills/elves/skills/github/scripts/github.ts"))} task show 7`,
    );
  });

  /**
   * Плагин не загружен — нет каталога или `plugin.json` в нём — нет и хуков, и скиллов `elves:<имя>`; ссылки скиллов и
   * хуки прошлой версии, оставшиеся рядом с плагином, сработали бы дважды. `check -g` называет и то и другое
   * отставанием, а `update -g` доводит (capability `elves#update`).
   */
  it("Проверка машины называет незагруженный плагин и оставшиеся прежние хуки", () => {
    mkdirSync(path.join(home, ".claude"));
    expect(install(["-g"]).code).toBe(0);
    const old = previousHooks(
      home,
      BYPASSES.map((b) => b.rule),
    );
    writeTree(home, {
      ".claude/settings.json": JSON.stringify({
        hooks: {
          SessionStart: [old.SessionStart],
          PreToolUse: [old.PreToolUse],
        },
      }),
    });
    symlinkSync(
      "../../.agents/skills/spec",
      path.join(home, ".claude/skills/spec"),
    );
    rmSync(path.join(home, ".claude/skills/elves"), { recursive: true });
    const before = snapshot(home);
    const r = elves(sb, ["check", "-g"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(
      "  + ~/.claude/skills/elves — the Elves plugin: the skills elves:<name>, the SessionStart hook (the flow check and the agent's Bash environment), the PreToolUse guard and the executor agent\n",
    );
    expect(r.stdout).toContain(
      "  - ~/.claude/skills/spec — a skill link of a previous version: the Elves plugin gives elves:spec\n",
    );
    expect(r.stdout).toContain(
      "  ~ ~/.claude/settings.json — the SessionStart and PreToolUse hooks of a previous version: the Elves plugin runs them from its hooks/hooks.json, otherwise they run twice\n",
    );
    expect(r.stdout).toContain("Update: bunx @miroshnik/elves update -g");
    expect(snapshot(home)).toEqual(before);
    // каталог на месте, а манифеста плагина в нём нет — Claude Code его не грузит
    expect(install(["-g"]).code).toBe(0);
    rmSync(path.join(home, ".claude/skills/elves/.claude-plugin/plugin.json"));
    const unloaded = elves(sb, ["check", "-g"]);
    expect(unloaded.code).toBe(1);
    expect(unloaded.stdout).toContain(
      `  ~ ~/.claude/skills/elves — the Elves plugin isn't loaded: no .claude-plugin/plugin.json in it\n`,
    );
    expect(unloaded.stdout).toContain(
      "  + ~/.claude/skills/elves/.claude-plugin/plugin.json\n",
    );
    expect(install(["-g"]).code).toBe(0);
    expect(elves(sb, ["check", "-g"]).code).toBe(0);
  });

  it("ELVES_PRIVATE — ~/.config/elves становится симлинком на личную конфигурацию", () => {
    const priv = path.join(tmp, "private");
    mkdirSync(priv);
    install(["-g"], proj, { ELVES_PRIVATE: priv });
    expect(readlinkSync(path.join(home, ".config/elves"))).toBe(priv);
  });
});

/**
 * Скилл `dashboard` убран (#834): его вкладку «Сессии» повторяют боковая панель и уведомления приложения, «Оценку и
 * факт» — `est period`. Машина прошлой версии держит его каталог и ссылку Claude Code — обновление убирает их, как любой
 * скилл, которого в Elves больше нет; скрипты флоу его не зовут и не упоминают.
 */
describe("Скилла dashboard во флоу нет: установка его не ставит, обновление машины убирает", () => {
  const dashboard = () => [
    path.join(home, ".agents/skills/dashboard"),
    path.join(home, ".claude/skills/elves/skills/dashboard"),
    path.join(home, ".claude/skills/dashboard"),
  ];

  it("Установка на машину не ставит скилл `dashboard`", () => {
    mkdirSync(path.join(home, ".claude"));
    expect(install(["-g"]).code).toBe(0);
    expect(dashboard().filter((p) => !gone(p))).toEqual([]);
  });

  it("Обновление машины убирает скилл `dashboard`, поставленный прошлой версией", () => {
    mkdirSync(path.join(home, ".claude"));
    const prev = elvesPackage(path.join(tmp, "prev"), {
      "skills/dashboard/SKILL.md":
        "---\nname: dashboard\ndescription: страница сессий\n---\n",
      "skills/dashboard/scripts/dashboard.ts": "export {};\n",
    });
    expect(elves(sb, ["install", "-g"], { bin: prev.bin }).code).toBe(0);
    previousMachine(home, [...SKILLS, "dashboard"]);
    // ссылка Claude Code прошлой версии — до плагина каждый скилл ставился своей ссылкой
    symlinkSync(
      "../../.agents/skills/dashboard",
      path.join(home, ".claude/skills/dashboard"),
    );
    expect(readlinkSync(path.join(home, ".agents/skills/dashboard"))).toBe(
      "../elves/skills/dashboard",
    );
    expect(elves(sb, ["update", "-g"]).code).toBe(0);
    expect(dashboard().filter((p) => !gone(p))).toEqual([]);
    const check = elves(sb, ["check", "-g"]);
    expect(check.code).toBe(0);
    expect(check.stdout + check.stderr).not.toContain("dashboard");
  });

  it("Ни один скрипт флоу не импортирует и не называет `dashboard`", () => {
    expect(
      sources(REPO, ["bin", "skills"])
        .filter((f) => /\bdashboard\b/i.test(f.text))
        .map((f) => f.file),
    ).toEqual([]);
  });
});

/**
 * Эльфы — для Claude Code (#848): за два месяца на машине нет сессий других агентов, кроме четырёх сессий Codex, а хуки,
 * пин сессии к задаче, факт из транскриптов, диспетчер и архивация сессии есть только у Claude Code. Установка ничего для
 * других агентов не пишет и не убирает, а документы работу с ними не обещают (#957): инструкцию `docs/other-agents.md` за
 * 60 дней не открывали ни разу.
 */
describe("Эльфы — для Claude Code: другим агентам установка ничего не ставит, документы ничего не обещают", () => {
  const AGENT_DIRS = [
    ".codex",
    ".gemini",
    ".copilot",
    ".config/opencode",
    ".config/amp",
    ".cursor",
  ];

  it("Установка на машину не пишет файлы правил других агентов", () => {
    for (const dir of AGENT_DIRS)
      mkdirSync(path.join(home, dir), { recursive: true });
    const r = install(["-g"]);
    expect(r.code).toBe(0);
    for (const dir of AGENT_DIRS)
      expect(readdirSync(path.join(home, dir))).toEqual([]);
    expect(r.stdout + r.stderr).not.toMatch(
      /Codex|Gemini|Copilot|OpenCode|\bAmp\b|Cursor/,
    );
  });

  /** Переход #848 снят решением владельца (эпик #953): файл — пользователя, чей бы он ни был. */
  it("Чистка файлов правил других агентов, записанных прошлой версией (`~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`), удалена: `check -g` их не называет, `update -g` не трогает", () => {
    expect(install(["-g"]).code).toBe(0);
    const files = [".codex/AGENTS.md", ".gemini/GEMINI.md"];
    for (const rel of files) {
      mkdirSync(path.join(home, path.dirname(rel)));
      symlinkSync("../.agents/elves/AGENTS.md", path.join(home, rel));
    }
    expect(elves(sb, ["check", "-g"]).code).toBe(0);
    expect(elves(sb, ["update", "-g"]).code).toBe(0);
    for (const rel of files)
      expect(readlinkSync(path.join(home, rel))).toBe(
        "../.agents/elves/AGENTS.md",
      );
  });

  // spec-existing #966: поведение прежнее, из названия ушёл удалённый `docs/installation.md`
  it("`docs/other-agents.md` удалён; README, `AGENTS.md` и описание плагина не обещают работу с другим агентом", () => {
    expect(existsSync(path.join(REPO, "docs/other-agents.md"))).toBe(false);
    const promise =
      /other[- ]agents?\b|another agent\b(?!'s)|(?:all|any|every) agents?\b|\b(?:Codex|Gemini|Cursor|Copilot|OpenCode|Amp)\b/gi;
    for (const rel of [
      "README.md",
      "AGENTS.md",
      ".claude-plugin/plugin.json",
      "package.json",
    ])
      expect({
        rel,
        promises: read(path.join(REPO, rel)).match(promise),
      }).toEqual({ rel, promises: null });
    expect(read(path.join(REPO, "README.md"))).toContain("For Claude Code");
  });

  // spec-existing #957: строка живёт в tests/, а прогон на базе берёт tests/ из PR — красным там он быть не может
  it("Строка «Оставить, потому что (#934 …)» о `docs/other-agents.md` удалена", () => {
    const keep = read(path.join(REPO, "tests/capabilities/elves/install.md"))
      .split("\n\n")
      .filter((p) => p.startsWith("Оставить, потому что (#934"));
    expect(keep.filter((p) => p.includes("other-agents"))).toEqual([]);
  });
});

/**
 * Команда `elves` агенту — из `bin/` плагина (#958, эпик #953): Claude Code сам дописывает `bin/` плагина в конец `PATH`
 * Bash-инструмента, и `elves <команда>` там — установленный Elves: копия машины, с `--link` — клон. Команду в терминале
 * (#632: шим или ссылка в `~/.local/bin`) установка больше не ставит и `PATH` не разбирает: в терминале —
 * `bunx @miroshnik/elves <команда>`. PATH Bash-вызова агента в тестах — PATH песочницы и `bin/` плагина в конце.
 */
describe("Команда elves — из bin плагина: шима в ~/.local/bin и диагностики PATH нет", () => {
  const local = () => path.join(home, ".local/bin");
  const withLocal = () => ({ PATH: `${local()}:${sb.bin}` });
  /** PATH Bash-вызова агента: `bin/` плагина машины — в конце, как его дописывает Claude Code. */
  const agentPath = () => ({
    PATH: `${env.PATH}:${path.join(home, ".claude/skills/elves/bin")}`,
  });
  /** Bash-вызов агента: `sh -c` в каталоге проекта. */
  const agentBash = (command: string) =>
    spawnSync("sh", ["-c", command], {
      cwd: proj,
      env: { ...env, ...agentPath() },
      encoding: "utf8",
    });
  /** Пакет Elves со своей первой строкой справки — по ней видно, чей код отвечает на `elves --help`. */
  const marked = (dir: string, mark: string) =>
    elvesPackage(dir, {
      "bin/elves.ts": read(BIN).replace(
        "elves — the rules and skills",
        `elves ${mark} — the rules and skills`,
      ),
    });
  /** Шим, как его писала прошлая версия `install -g`: строка-метка и bunx релиза машины. */
  const OLD_SHIM =
    '#!/bin/sh\n# Elves: the machine\'s elves command — release v2026.10.05; set by `bunx @miroshnik/elves install -g`, update -g rewrites it\nexec bunx --silent @miroshnik/elves@2026.1005.0 "$@"\n';
  const NO_COMMAND_LINES =
    /elves command|someone else's elves|comes first on PATH|\.local\/bin/;

  it("В `bin/` плагина есть исполняемый `elves`: агент зовёт `elves <команда>` без пути, версия — та же, что у плагина; у клона с `--link` — код клона", () => {
    mkdirSync(path.join(home, ".claude"));
    const copy = marked(path.join(tmp, "copy"), "копии");
    expect(elves(sb, ["install", "-g"], { bin: copy.bin }).code).toBe(0);
    const fromCopy = agentBash("elves --help");
    expect(fromCopy.stderr).toBe("");
    expect(fromCopy.stdout).toStartWith(
      "elves копии — the rules and skills of the Elves flow",
    );
    // скрипт скилла — той же копии: без пути и без bunx
    expect(agentBash("elves slot --help").stdout).toStartWith(
      "bun --no-env-file node_modules/.bin/elves slot ",
    );
    // с --link плагин — клон: его код, правка видна сразу
    const clone = marked(path.join(tmp, "clone"), "клона");
    expect(
      elves(sb, ["install", "-g", "--link"], { bin: clone.bin }).code,
    ).toBe(0);
    expect(agentBash("elves --help").stdout).toStartWith(
      "elves клона — the rules and skills of the Elves flow",
    );
    writeFileSync(
      clone.bin,
      read(clone.bin).replace("elves клона —", "elves клона с правкой —"),
    );
    expect(agentBash("elves --help").stdout).toStartWith(
      "elves клона с правкой — the rules and skills of the Elves flow",
    );
    // установка из Bash агента видит `bin/` плагина в PATH: его `elves` — не команда прошлой версии, остаётся
    const again = elves(sb, ["install", "-g", "--link"], {
      bin: clone.bin,
      env: agentPath(),
    });
    expect({
      code: again.code,
      removed: again.stdout.includes("removed"),
    }).toEqual({ code: 0, removed: false });
    expect(agentBash("elves --help").stdout).toStartWith(
      "elves клона с правкой — the rules and skills of the Elves flow",
    );
  });

  /** Bun сам подгружает env-файлы рабочего каталога — команда плагина идёт с `--no-env-file` (стандарт `no-env-file`). */
  it("команда `elves` плагина не отдаёт своей команде ключи env-файлов рабочего каталога", () => {
    mkdirSync(path.join(home, ".claude"));
    expect(install(["-g"]).code).toBe(0);
    writeTree(proj, {
      ".env": "ELVES_DOTENV=dotenv\n",
      ".env.local": "ELVES_DOTENV_LOCAL=prod-key\n",
    });
    const r = agentBash(
      `elves slot 'echo "[$ELVES_DOTENV|$ELVES_DOTENV_LOCAL]"'`,
    );
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("[|]\n");
  });

  it("`elves install -g` не создаёт шим и ссылку в `~/.local/bin`", () => {
    mkdirSync(local(), { recursive: true });
    const copy = elves(sb, ["install", "-g"], {
      bin: release.bin,
      env: withLocal(),
    });
    expect(copy.code).toBe(0);
    const clone = elvesPackage(path.join(tmp, "clone"));
    const linked = elves(sb, ["install", "-g", "--link"], {
      bin: clone.bin,
      env: withLocal(),
    });
    expect(linked.code).toBe(0);
    expect(readdirSync(local())).toEqual([]);
    expect(readdirSync(sb.bin)).not.toContain("elves");
    expect(
      copy.stdout + copy.stderr + linked.stdout + linked.stderr,
    ).not.toMatch(NO_COMMAND_LINES);
    // каталога нет — установка его не заводит
    rmSync(path.join(home, ".local"), { recursive: true });
    expect(
      elves(sb, ["install", "-g"], { bin: release.bin, env: withLocal() }).code,
    ).toBe(0);
    expect(gone(path.join(home, ".local"))).toBe(true);
  });

  /**
   * Шим прошлой версии стоит в `PATH` раньше `bin/` плагина и звал бы релиз, для которого написан: `check -g` называет
   * его отставанием, `update -g` убирает. Своим установка считает то же, что писала: шим со строкой-меткой и ссылку на
   * `bin/elves.ts` вне `node_modules`; скрипт пользователя и ссылка глобального пакета — чужие.
   */
  it("шим и ссылку `elves` прошлой установки убирает `update -g`, чужой `elves` не трогает", () => {
    mkdirSync(path.join(home, ".claude"));
    const other = path.join(home, "bin");
    const command = path.join(local(), "elves");
    const path2 = { PATH: `${other}:${local()}:${sb.bin}` };
    expect(install(["-g"], proj, path2).code).toBe(0);
    // чужие: скрипт пользователя и ссылка глобального пакета Bun
    const mine = "#!/bin/sh\necho мой elves\n";
    const global = path.join(
      home,
      ".bun/install/global/node_modules/@miroshnik/elves/bin/elves.ts",
    );
    writeTree(home, {
      "bin/elves": mine,
      [path.relative(home, global)]: "// глобальный пакет\n",
      ".local/bin/elves": OLD_SHIM,
    });
    chmodSync(command, 0o755);
    const before = snapshot(home);
    const behind = elves(sb, ["check", "-g"], { env: path2 });
    expect(behind.code).toBe(1);
    expect(behind.stdout).toContain(
      "  - ~/.local/bin/elves — the elves command of a previous version: the agent's elves is the plugin's bin/elves, in a terminal — bunx @miroshnik/elves <command>\n",
    );
    expect(behind.stdout).toContain("Update: bunx @miroshnik/elves update -g");
    expect(behind.stdout).not.toContain("~/bin/elves");
    expect(snapshot(home)).toEqual(before);
    const u = elves(sb, ["update", "-g"], { env: path2 });
    expect(u.code).toBe(0);
    expect(u.stdout).toContain(
      "~/.local/bin/elves — removed: the elves command of a previous version: the agent's elves is the plugin's bin/elves, in a terminal — bunx @miroshnik/elves <command>\n",
    );
    expect(gone(command)).toBe(true);
    expect(read(path.join(other, "elves"))).toBe(mine);
    expect(elves(sb, ["check", "-g"], { env: path2 }).code).toBe(0);
    // ссылка прошлой установки с --link — на bin/elves.ts клона; ссылка глобального пакета — чужая
    const clone = elvesPackage(path.join(tmp, "clone"));
    symlinkSync(clone.bin, command);
    rmSync(path.join(other, "elves"));
    symlinkSync(global, path.join(other, "elves"));
    expect(
      elves(sb, ["install", "-g", "--link"], { bin: clone.bin, env: path2 })
        .code,
    ).toBe(0);
    expect(gone(command)).toBe(true);
    expect(readlinkSync(path.join(other, "elves"))).toBe(global);
    expect(existsSync(clone.bin)).toBe(true);
  });

  it("`elves check -g` не печатает строк о команде в `PATH`: ни «нет команды», ни «чужой elves», ни «нет каталога»", () => {
    mkdirSync(path.join(home, ".claude"));
    // нет каталога: в PATH нет ни одного каталога внутри домашнего; команды нет
    expect(install(["-g"], proj, { SHELL: "/bin/zsh" }).code).toBe(0);
    const bare = elves(sb, ["check", "-g"], { env: { SHELL: "/bin/zsh" } });
    expect({
      code: bare.code,
      lines: NO_COMMAND_LINES.test(bare.stdout + bare.stderr),
    }).toEqual({ code: 0, lines: false });
    // каталог в PATH есть, команды в нём нет
    mkdirSync(local(), { recursive: true });
    const missing = elves(sb, ["check", "-g"], { env: withLocal() });
    expect({
      code: missing.code,
      lines: NO_COMMAND_LINES.test(missing.stdout + missing.stderr),
    }).toEqual({ code: 0, lines: false });
    // чужой elves — на её прежнем месте и раньше по PATH
    const other = path.join(tmp, "other");
    for (const dir of [local(), other])
      (writeTree(dir, { elves: "#!/bin/sh\necho чужой elves\n" }),
        chmodSync(path.join(dir, "elves"), 0o755));
    const foreign = { PATH: `${other}:${local()}:${sb.bin}` };
    const i = install(["-g"], proj, foreign);
    const c = elves(sb, ["check", "-g"], { env: foreign });
    expect({
      code: c.code,
      lines: NO_COMMAND_LINES.test(i.stdout + i.stderr + c.stdout + c.stderr),
    }).toEqual({ code: 0, lines: false });
    expect(read(path.join(local(), "elves"))).toBe(
      "#!/bin/sh\necho чужой elves\n",
    );
  });

  // spec-existing #966: поведение прежнее, из названия ушёл удалённый `docs/installation.md`
  it("README называет одну команду для терминала — `bunx @miroshnik/elves <команда>`", () => {
    const text = read(path.join(REPO, "README.md"));
    expect(text).toContain("`bunx @miroshnik/elves <command>`");
    // ни глобального пакета, ни команды `elves` в PATH терминала, ни её каталога
    expect(
      text.match(
        /bun add -g|npm i(?:nstall)? -g|\.local\/bin|`elves` command on|(?<!@miroshnik\/)\belves install -g/g,
      ),
    ).toBeNull();
  });
});

/**
 * Commit, push и мерж необратимы, поэтому по умолчанию они — по «да» владельца. Проект может разрешить агенту вести
 * задачу целиком самому: ответ хранится в манифесте проекта, а не на машине — его видят другой чекаут и любой
 * агент. Сам вопрос в терминале тестом не покрыт: псевдотерминала без зависимостей у Node нет.
 */
describe("Задача целиком без спроса — настройка проекта, по умолчанию «нет»", () => {
  const manifest = (root: string) =>
    JSON.parse(read(path.join(root, ".agents/elves.json")));

  it("без терминала и без флага вопроса нет — у новой установки в .agents/elves.json auto: false", () => {
    const r = install();
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("Let the agent do tasks");
    expect(manifest(proj).auto).toBe(false);
  });

  it("--auto пишет auto: true, повторный install без флага его сохраняет, --no-auto возвращает false", () => {
    expect(install(["--auto"]).code).toBe(0);
    expect(manifest(proj).auto).toBe(true);
    expect(install().code).toBe(0);
    expect(manifest(proj).auto).toBe(true);
    expect(install(["--no-auto"]).code).toBe(0);
    expect(manifest(proj).auto).toBe(false);
  });

  it("install -g настройку не спрашивает и не хранит — в манифесте машины поля auto нет", () => {
    const r = install(["-g"]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("Let the agent do tasks");
    expect(manifest(pluginRoot(home))).not.toHaveProperty("auto");
    expect(existsSync(path.join(proj, ".agents"))).toBe(false);
  });

  /** Клон Elves — сам канон: правила в его корне, копия флоу в нём — лишняя. Режим у него свой, как у проекта. */
  it("в клоне Elves install флоу не ставит — пишет в .agents/elves.json auto и language: с флагом — его значение, без флага и терминала — прежнее", () => {
    const clone = bareClone(path.join(tmp, "clone"));
    expect(install(["--auto"], clone).code).toBe(0);
    expect(manifest(clone)).toEqual({ auto: true, language: "en" });
    expect(install([], clone).code).toBe(0);
    expect(manifest(clone)).toEqual({ auto: true, language: "en" });
    expect(install(["--no-auto", "--lang", "ru"], clone).code).toBe(0);
    expect(manifest(clone)).toEqual({ auto: false, language: "ru" });
    expect(readdirSync(clone).sort()).toEqual([
      ".agents",
      ".git",
      "package.json",
    ]);
    expect(readdirSync(path.join(clone, ".agents"))).toEqual(["elves.json"]);
  });

  /**
   * Поля проекта — `env` (стек задачи) и `batch` (пачки диспетчера, эпик #645) — пишет сам проект, и клон Elves тоже: с
   * `"batch": true` Elves ведёт задачи пачками (#661). Установщик переносит их одним правилом для клона и тонкого
   * проекта — иначе смена режима или языка в клоне молча выключала бы пачки (#672).
   */
  it("install в клоне Elves с batch сохраняет batch в .agents/elves.json, как в тонком проекте", () => {
    const clone = bareClone(path.join(tmp, "clone"));
    const env = { http: { web: 3000 } };
    for (const root of [proj, clone]) {
      expect(install(["--auto"], root).code).toBe(0);
      writeFileSync(
        path.join(root, ".agents/elves.json"),
        JSON.stringify({ ...manifest(root), env, batch: true }, null, 2) + "\n",
      );
      expect(install(["--no-auto", "--lang", "ru"], root).code).toBe(0);
      expect(manifest(root)).toEqual({
        auto: false,
        language: "ru",
        env,
        batch: true,
      });
    }
  });
});

/**
 * Два правила канона Claude Code держит своей настройкой (#840): «commit, push и мерж — по „да“» в проекте без `auto` —
 * правила `permissions.ask` в `.claude/settings.json` проекта, их спрашивает само приложение, и в режиме разрешений
 * `auto` тоже; «свежему worktree скопировать `.env*.local`» — `.worktreeinclude`, по нему приложение копирует
 * игнорируемые git файлы в каждый новый worktree. Своими установка считает ровно свои строки: чужие правила и строки
 * проекта остаются.
 */
describe("Родные настройки Claude Code вместо правил канона: permissions.ask в проекте без auto и .worktreeinclude", () => {
  const ASK = ["Bash(git commit *)", "Bash(git push *)", "Bash(gh pr merge *)"];
  const settingsFile = () => path.join(proj, ".claude/settings.json");
  const settings = () => JSON.parse(read(settingsFile()));
  const include = () => read(path.join(proj, ".worktreeinclude"));

  it("Установка в проект без `auto` пишет правила `ask` на commit, push и мерж", () => {
    const r = install();
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      ".claude/settings.json — permissions.ask: git commit, git push and gh pr merge — Claude Code asks the owner",
    );
    expect(settings()).toEqual({ permissions: { ask: ASK } });
    install();
    expect(settings()).toEqual({ permissions: { ask: ASK } });
    // свои настройки и правила проекта — на месте, правила флоу — после его правил
    const own = {
      model: "opus",
      permissions: { allow: ["Bash(ls)"], ask: ["Bash(rm *)", ASK[1]] },
    };
    writeTree(proj, { ".claude/settings.json": JSON.stringify(own) });
    install();
    expect(settings()).toEqual({
      model: "opus",
      permissions: {
        allow: ["Bash(ls)"],
        ask: ["Bash(rm *)", ASK[1], ASK[0], ASK[2]],
      },
    });
    // правила — в коммите: другой чекаут спрашивает так же; .claude/ в .gitignore проекта снимается ровно с файла
    writeTree(proj, {
      ".gitignore": ".claude/\n",
      ".claude/settings.local.json": "{}\n",
    });
    install();
    const ignored = (p: string) =>
      spawnSync("git", ["check-ignore", "-q", p], { cwd: proj, env }).status ===
      0;
    expect(ignored(".claude/settings.json")).toBe(false);
    expect(ignored(".claude/settings.local.json")).toBe(true);
  });

  it("Установка в проект с `auto` правил `ask` не пишет", () => {
    expect(install(["--auto"]).code).toBe(0);
    expect(existsSync(path.join(proj, ".claude"))).toBe(false);
    const own = JSON.stringify({ permissions: { ask: ["Bash(rm *)"] } });
    writeTree(proj, {
      ".claude/settings.json": own,
      ".gitignore": ".claude/\n",
    });
    expect(install().code).toBe(0);
    expect(read(settingsFile())).toBe(own);
    // с auto файл настроек — проекта, не флоу: игнорируемый остаётся игнорируемым
    expect(read(path.join(proj, ".gitignore"))).toBe(".claude/\n");
  });

  it("Смена режима на `auto` убирает правила `ask` флоу и оставляет чужие", () => {
    install();
    const s = settings();
    writeTree(proj, {
      ".claude/settings.json": JSON.stringify({
        ...s,
        permissions: {
          allow: ["Bash(ls)"],
          ask: ["Bash(rm *)", ...s.permissions.ask],
        },
      }),
    });
    const r = install(["--auto"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      ".claude/settings.json — removed permissions.ask",
    );
    expect(settings()).toEqual({
      permissions: { allow: ["Bash(ls)"], ask: ["Bash(rm *)"] },
    });
    // файл только с правилами флоу уходит целиком, пустой .claude/ — с ним
    rmSync(path.join(proj, ".claude"), { recursive: true });
    install(["--no-auto"]);
    expect(settings()).toEqual({ permissions: { ask: ASK } });
    install(["--auto"]);
    expect(existsSync(path.join(proj, ".claude"))).toBe(false);
  });

  it("Установка пишет `.worktreeinclude` с `.env*.local`, не трогая строки проекта", () => {
    expect(install(["--auto"]).code).toBe(0);
    expect(include()).toBe(".env*.local\n");
    writeTree(proj, {
      ".worktreeinclude": "# свои файлы\n.env\nconfig/secrets.json",
    });
    const r = install(["--auto"]);
    expect(r.stdout).toContain(
      ".worktreeinclude — .env*.local: Claude Code copies the git-ignored local env files into a new worktree",
    );
    expect(include()).toBe(
      "# свои файлы\n.env\nconfig/secrets.json\n.env*.local\n",
    );
    install();
    expect(include()).toBe(
      "# свои файлы\n.env\nconfig/secrets.json\n.env*.local\n",
    );
  });

  it("Проверка проекта называет отсутствующие правила `ask` и `.worktreeinclude`", () => {
    install();
    expect(elves(sb, ["check"]).code).toBe(0);
    rmSync(path.join(proj, ".claude"), { recursive: true });
    rmSync(path.join(proj, ".worktreeinclude"));
    const before = snapshot(proj);
    const c = elves(sb, ["check"]);
    expect(c.code).toBe(1);
    expect(c.stdout).toContain(
      "  + .claude/settings.json — permissions.ask: git commit, git push and gh pr merge",
    );
    expect(c.stdout).toContain("  + .worktreeinclude — .env*.local");
    expect(snapshot(proj)).toEqual(before);
    expect(elves(sb, ["update"]).code).toBe(0);
    expect(elves(sb, ["check"]).code).toBe(0);
    // режим, правленный в манифесте руками, — не отставание (capability `elves#update`): лишние правила check не зовёт,
    // update приводит их к режиму
    const file = path.join(proj, ".agents/elves.json");
    writeFileSync(
      file,
      JSON.stringify({ ...JSON.parse(read(file)), auto: true }),
    );
    expect(elves(sb, ["check"]).code).toBe(0);
    expect(elves(sb, ["update"]).code).toBe(0);
    expect(existsSync(path.join(proj, ".claude"))).toBe(false);
  });
});

/**
 * Флоу написан по-английски, а агент работает с человеком на языке проекта: диалог, задачи, промпты, документы. Язык —
 * настройка проекта, как auto: хранится в манифесте, его видят другой чекаут и любой агент.
 */
describe("Язык работы агента — настройка проекта: по умолчанию en", () => {
  const manifest = (root: string) =>
    JSON.parse(read(path.join(root, ".agents/elves.json")));

  it("без терминала и без флага вопроса нет — у новой установки в .agents/elves.json language: en", () => {
    const r = install();
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("Project language the agent works in");
    expect(manifest(proj).language).toBe("en");
  });

  it("--lang ru пишет language: ru, повторный install без флага его сохраняет, --lang=pt-BR меняет", () => {
    expect(install(["--lang", "ru"]).code).toBe(0);
    expect(manifest(proj).language).toBe("ru");
    expect(install().code).toBe(0);
    expect(manifest(proj).language).toBe("ru");
    expect(install(["--lang=pt-BR"]).code).toBe(0);
    expect(manifest(proj).language).toBe("pt-BR");
  });

  it("не код языка, --lang без значения и --lang с -g — отказ с кодом 2, ничего не ставится", () => {
    for (const args of [
      ["--lang", "русский"],
      ["--lang"],
      ["--lang=ru_RU"],
      ["-g", "--lang", "ru"],
    ]) {
      const r = install(args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--lang <code>");
    }
    expect(existsSync(path.join(proj, ".agents"))).toBe(false);
    expect(existsSync(path.join(home, ".claude"))).toBe(false);
  });

  it("--lang — флаг только install: у update и check он неизвестен", () => {
    install();
    expect(elves(sb, ["update", "--lang", "ru"]).code).toBe(2);
    expect(elves(sb, ["check", "--lang=ru"]).stderr).toContain(
      "unknown flag: --lang=ru",
    );
  });

  it("install -g язык не спрашивает и не хранит — в манифесте машины поля language нет", () => {
    const r = install(["-g"]);
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("Project language the agent works in");
    expect(manifest(pluginRoot(home))).not.toHaveProperty("language");
  });
});

/**
 * `auto` — настройка проекта, а мерж без ревью человека в Claude Code решают настройки разрешений машины: правило
 * `Bash(gh pr merge *)` действует на все её репозитории. Разрешение шире проекта владелец ставит своей рукой —
 * `install` его называет, а не пишет: иначе владелец узнаёт о правиле из отказа в конце первой задачи.
 */
describe("Мерж своего PR в Claude Code — правило разрешений владельца: install с auto подсказывает, а не ставит", () => {
  const RULE = "Bash(gh pr merge *)";

  it("install с auto называет правило разрешений на мерж и того, кто его ставит", () => {
    const r = install(["--auto"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Claude Code");
    expect(r.stdout).toContain(`"${RULE}"`);
    expect(r.stdout).toContain("permissions.allow");
    expect(r.stdout).toContain("~/.claude/settings.json");
    expect(r.stdout).toContain("the owner adds it");
    // режим остался с прошлой установки — подсказка та же: о правиле узнают не из отказа
    expect(install().stdout).toContain(RULE);
  });

  /** Последняя строка сессии — на языке проекта, из словаря скилла github; остальной текст подсказки — по-английски. */
  it("подсказка цитирует последнюю строку сессии на языке проекта: en — «Remaining: …», ru — «Осталось: …»", () => {
    expect(install(["--auto"]).stdout).toContain(
      "the session ends with «Remaining: …»",
    );
    const ru = install(["--auto", "--lang", "ru"]).stdout;
    expect(ru).toContain("the session ends with «Осталось: …»");
    expect(ru.replace("«Осталось: …»", "")).not.toMatch(/\p{Script=Cyrillic}/u);
  });

  it("install без auto о правиле разрешений молчит", () => {
    for (const args of [[], ["--no-auto"], ["-g"]]) {
      const r = install(args);
      expect(r.code).toBe(0);
      // правило ask на мерж (#840) — не подсказка: она — о permissions.allow машины
      expect(r.stdout + r.stderr).not.toContain("permissions.allow");
    }
    install(["--auto"]);
    // update и check идут с режимом манифеста — подсказка только у install
    for (const cmd of ["update", "check"])
      expect(elves(sb, [cmd]).stdout).not.toContain("gh pr merge");
  });

  it("подсказка не меняет настройки машины", () => {
    const settings = JSON.stringify({
      permissions: { allow: ["Bash(git status)"] },
    });
    writeTree(home, { ".claude/settings.json": settings });
    const before = snapshot(home);
    expect(install(["--auto"]).stdout).toContain(RULE);
    expect(snapshot(home)).toEqual(before);
    expect(read(path.join(home, ".claude/settings.json"))).toBe(settings);
  });
});

describe("Неверный вызов — код 2 с объяснением", () => {
  it("--link без -g — код 2: проект держит версию пакета, а не ссылку на локальный клон", () => {
    const r = install(["--link"]);
    expect(r.code).toBe(2);
    expect(existsSync(path.join(proj, ".agents"))).toBe(false);
  });

  it("--auto с -g или вместе с --no-auto — код 2: настройка одна и она у проекта", () => {
    for (const args of [
      ["-g", "--auto"],
      ["-g", "--no-auto"],
      ["--auto", "--no-auto"],
    ]) {
      const r = install(args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("project setting");
      expect(r.stderr).not.toContain("unknown flag");
    }
    expect(existsSync(path.join(proj, ".agents"))).toBe(false);
    expect(existsSync(path.join(home, ".claude"))).toBe(false);
  });

  it("неизвестная команда — код 2 и справка", () => {
    const r = elves(sb, ["instal"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("install");
  });
});
