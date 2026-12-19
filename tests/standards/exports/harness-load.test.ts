import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  readdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import { flowDocs } from "../../lib/documents.ts";
import { elves, REPO, sandbox } from "../../lib/elves.ts";
import { packageProject } from "../../lib/npm.ts";
import { exitOf, SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import { tmpDir, writeTree } from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

// Playwright — из devDependencies Elves: во временном проекте своего node_modules нет, он — ссылка на node_modules Elves
const PLAYWRIGHT = path.join(
  path.dirname(
    createRequire(import.meta.url).resolve("@playwright/test/package.json"),
  ),
  "cli.js",
);
const SKILLS = path.join(REPO, "skills");
const read = (rel: string): string =>
  readFileSync(path.join(REPO, rel), "utf8");

/** Тест проекта: импортирует харнесс и модель и разбирает исходник; `runner` — модуль раннера, `from` — откуда модули. */
const projectTest = (
  runner: "bun:test" | "@playwright/test",
  from: { harness: string; architecture: string },
): string =>
  `import { expect, test } from "${runner}";\n` +
  `import { architecture } from "${from.architecture}";\n` +
  `import { envNamesIn } from "${from.harness}";\n\n` +
  'test("харнесс разбирает исходник", () => {\n' +
  '  expect(typeof architecture).toBe("function");\n' +
  '  expect(envNamesIn("const k = process.env.API_KEY; // process.env.OLD\\n")).toEqual(["API_KEY"]);\n' +
  "});\n";

/** Файлы проекта с тестом под оба раннера: `tests/` — bun test, `e2e/` — Playwright (без браузера). */
const projectFiles = (from: {
  harness: string;
  architecture: string;
}): Record<string, string> => ({
  "playwright.config.ts": 'export default { testDir: "e2e" };\n',
  "e2e/harness.spec.ts": projectTest("@playwright/test", from),
  "tests/harness.test.ts": projectTest("bun:test", from),
});

const COPY = {
  harness: "../.agents/skills/spec/scripts/harness.ts",
  architecture: "../.agents/skills/spec/scripts/architecture.ts",
};
const PACKAGE = {
  harness: "@miroshnik/elves/spec/harness",
  architecture: "@miroshnik/elves/spec/architecture",
};

let dir: string;
let cleanup: () => void;
beforeEach(() => ({ dir, cleanup } = tmpDir()));
afterEach(() => cleanup());

/** Проект с копией скиллов (харнесс берёт названия из словаря скилла github) и тестом под оба раннера. */
function fromCopy(type: "module" | "commonjs"): string {
  writeTree(dir, {
    "package.json": JSON.stringify({ name: "app", type }),
    ...projectFiles(COPY),
  });
  for (const skill of ["spec", "github", "slot"])
    cpSync(path.join(SKILLS, skill), path.join(dir, ".agents/skills", skill), {
      recursive: true,
    });
  symlinkSync(path.join(REPO, "node_modules"), path.join(dir, "node_modules"));
  return dir;
}

/** Проект без копии флоу — с пакетом `@miroshnik/elves` в devDependencies, как его публикует CI, и тем же тестом. */
const fromPackage = (name: string): string =>
  packageProject(name, projectFiles(PACKAGE), { type: "module" });

type Outcome = { code: number | string; passed: boolean; output: string };

/** `bun test` файла проекта. */
function bunTest(cwd: string): Outcome {
  const r = spawnSync(process.execPath, ["test", "./tests/harness.test.ts"], {
    cwd,
    encoding: "utf8",
  });
  const output = (r.stdout ?? "") + (r.stderr ?? "");
  return { code: exitOf(r), passed: / 1 pass\n/.test(output), output };
}

/**
 * `playwright test` под Bun — как по правилу стека, `bun --bun playwright test` (docs/bun.md, #917): раннер и воркеры —
 * Bun; кэш трансформаций — свой, чтобы прогон не взял модуль, разобранный прошлым запуском.
 */
function playwright(cwd: string): Outcome {
  const env = {
    ...process.env,
    PWTEST_CACHE_DIR: path.join(cwd, ".playwright-cache"),
    CI: "1",
  };
  const r = spawnSync(
    process.execPath,
    ["--bun", PLAYWRIGHT, "test", "--reporter=line"],
    { cwd, encoding: "utf8", env },
  );
  const output = (r.stdout ?? "") + (r.stderr ?? "");
  return { code: exitOf(r), passed: output.includes("1 passed"), output };
}

const PASSED = { code: 0, passed: true };

/** Исходники `.ts`, на которые `exports` пакета ведут одной строкой, — пути от корня. */
const sourceExports = (): string[] =>
  Object.values(
    JSON.parse(read("package.json")).exports as Record<string, unknown>,
  ).flatMap((to) =>
    typeof to === "string" && to.endsWith(".ts")
      ? [path.posix.normalize(to)]
      : [],
  );

/** Модули и всё, что они импортируют относительным путём: цепочка, которую грузит раннер проекта. */
function importedBy(entries: string[]): string[] {
  const seen = new Set<string>();
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of read(file).matchAll(
      /^import\s[^;]*?\sfrom\s+"(\.{1,2}\/[^"]+\.ts)";/gm,
    ))
      walk(path.posix.join(path.posix.dirname(file), m[1]!));
  };
  entries.forEach(walk);
  return [...seen].sort();
}

/** Упоминание сборки модулей пакета для Node — в тексте без переносов строк. */
const NODE_BUILD =
  /\bbuil[dt]s? for Node\b|\bpackage's build\b|сборк\S*(?: \S+)? для Node/gi;

describe("Модули пакета @miroshnik/elves грузит только Bun: пакет отдаёт исходники", () => {
  it("`exports` пакета ведут каждый модуль на исходник `.ts` одной строкой, без условий `bun` и `default`; `./spec/knip-hints` остаётся файлом `.cjs` — его грузит сам knip", () => {
    const {
      "./spec/knip-hints": hints,
      "./package.json": manifest,
      ...modules
    } = JSON.parse(read("package.json")).exports as Record<string, unknown>;
    expect(manifest).toBe("./package.json");
    expect(hints).toBe("./skills/spec/scripts/knip-hints.cjs");
    expect(Object.keys(modules)).toEqual(
      expect.arrayContaining([
        "./spec/harness",
        "./spec/architecture",
        "./spec/lint-config",
        "./spec/lint-plugin",
        "./github",
      ]),
    );
    const notSource = Object.entries(modules).filter(
      ([, to]) =>
        typeof to !== "string" ||
        !to.endsWith(".ts") ||
        !existsSync(path.join(REPO, to)),
    );
    expect(notSource).toEqual([]);
  });

  // spec-existing #954: bun test и Playwright под Bun грузили харнесс и модель из копии и из пакета и до задачи — тест держит раннеры, которые остались
  it("Стандарт `harness-load` держит одно: тест проекта импортирует харнесс и модель в `bun test` и в Playwright под `bun --bun` — из копии скиллов и из пакета; тесты загрузки под Node (CommonJS, ESM, свой загрузчик Node, `deadCode` под Node) удалены", () => {
    const copy = fromCopy("module");
    expect(bunTest(copy)).toMatchObject(PASSED);
    expect(playwright(copy)).toMatchObject(PASSED);
    const pkg = fromPackage("harness-load");
    expect(existsSync(path.join(pkg, ".agents"))).toBe(false);
    expect(bunTest(pkg)).toMatchObject(PASSED);
    expect(playwright(pkg)).toMatchObject(PASSED);
  });

  /**
   * Запрет держали оговорки о загрузке CommonJS в каждом модуле, который импортирует тест проекта, и путь к соседнему
   * скрипту функцией без аргументов: `import.meta.dir` есть только у Bun, и значение при загрузке роняло бы модуль под
   * Node.
   */
  it("Харнесс, модель архитектуры и `speclib` — обычные модули Bun: запрет `import.meta` и `await` на верхнем уровне снят, модуль `github` не вычисляет пути «на случай Node»", () => {
    const chain = importedBy(sourceExports());
    for (const file of [
      "skills/spec/scripts/harness.ts",
      "skills/spec/scripts/architecture.ts",
      "skills/spec/scripts/speclib.ts",
      "skills/github/scripts/locale.ts",
      "skills/github/scripts/markdown.ts",
    ])
      expect(chain).toContain(file);
    expect(chain.filter((file) => /commonjs/i.test(read(file)))).toEqual([]);
    const scripts = readdirSync(SKILLS).flatMap((skill) => {
      const at = path.join(SKILLS, skill, "scripts");
      return existsSync(at)
        ? readdirSync(at)
            .filter((f) => f.endsWith(".ts"))
            .map((f) => `skills/${skill}/scripts/${f}`)
        : [];
    });
    const lazyPath =
      /=\s*\(\)\s*(?::\s*string\s*)?=>\s*path\.(?:resolve|join)\(import\.meta\.dir\b/;
    expect(scripts).toContain("skills/github/scripts/github.ts");
    expect(scripts.filter((file) => lazyPath.test(read(file)))).toEqual([]);
  });

  /**
   * Свой `"type": "module"` скиллам нужен был загрузчику Node: в проекте CommonJS он счёл бы ESM-модули копии CommonJS.
   * Bun формат модуля берёт из самого файла.
   */
  it('`scripts/package.json` скиллов, заведённые ради загрузчика Node, удалены, если Bun грузит модули без них в проекте с `"type": "commonjs"`; иначе остаются со строкой причины в `harness-load.md`', () => {
    expect(
      readdirSync(SKILLS).filter((skill) =>
        existsSync(path.join(SKILLS, skill, "scripts/package.json")),
      ),
    ).toEqual([]);
    const copy = fromCopy("commonjs");
    expect(bunTest(copy)).toMatchObject(PASSED);
    // и скрипт копии — точка входа: slot, чей package.json был третьим
    const slot = spawnSync(
      process.execPath,
      ["--no-env-file", ".agents/skills/slot/scripts/slot.ts", "--help"],
      { cwd: copy, encoding: "utf8" },
    );
    expect({
      code: exitOf(slot),
      help: slot.stdout.split("\n")[0],
      stderr: slot.stderr,
    }).toEqual({ code: 0, help: "slot '<command>' [arguments…]", stderr: "" });
  });

  /**
   * Типы Node — зависимость `bun-types`: с `types: ["bun"]` тайпчек знает `node:fs` и `NodeJS.*` без своей строки в
   * devDependencies. Тайпчек — тот же `bun check`, что у скрипта `typecheck`, без очереди slot.
   */
  it("В devDependencies нет `@types/node`: типы Node приходят с `@types/bun`, `bun run typecheck` зелёный", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.devDependencies)).not.toContain("@types/node");
    expect(Object.keys(pkg.devDependencies)).toContain("@types/bun");
    expect(JSON.parse(read("tsconfig.json")).compilerOptions.types).toEqual([
      "bun",
    ]);
    expect(pkg.scripts["typecheck"]).toEndWith("'bun check'");
    const r = spawnSync(process.execPath, ["check", "--no-pretty"], {
      cwd: REPO,
      encoding: "utf8",
    });
    const output = (r.stdout ?? "") + (r.stderr ?? "");
    expect(output.split("\n").filter((l) => /error TS\d+/.test(l))).toEqual([]);
    expect({ code: exitOf(r), output }).toMatchObject({ code: 0 });
  });

  /**
   * Своей проверки рантайма у модулей нет: Node не снимает типы в `node_modules` и говорит об этом сам (до 22.18 —
   * не знает расширения `.ts`). Что проект не на Bun, раньше импорта называет `elves check` — его строки держит
   * `tests/capabilities/elves/update`.
   */
  it("Проект, который импортирует модуль пакета под Node, получает ошибку самого Node о типах в `node_modules`; `elves check` по-прежнему даёт ❌ проекту вне Bun и Playwright под Node", () => {
    const pkg = fromPackage("harness-load-node");
    for (const module of [
      "spec/harness",
      "spec/architecture",
      "spec/lint-config",
      "github",
    ]) {
      const r = spawnSync(
        "node",
        [
          "--input-type=module",
          "-e",
          `await import("@miroshnik/elves/${module}");`,
        ],
        { cwd: pkg, encoding: "utf8" },
      );
      expect({
        module,
        code: exitOf(r),
        error:
          /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|ERR_UNKNOWN_FILE_EXTENSION/.exec(
            r.stderr,
          )?.[0] ?? r.stderr,
      }).toEqual({
        module,
        code: 1,
        error: expect.stringMatching(/^ERR_/),
      });
    }
    const sb = sandbox();
    try {
      // флоу ставится в проект на Bun; не на Bun проект становится после
      expect(elves(sb, ["install"]).code).toBe(0);
      writeTree(sb.proj, {
        "package.json": JSON.stringify({
          name: "x",
          private: true,
          type: "module",
          packageManager: "pnpm@10.1.0",
          scripts: { e2e: "playwright test" },
          devDependencies: { "@playwright/test": "^1.63.0" },
        }),
      });
      const check = elves(sb, ["check"]);
      expect(check.code).toBe(1);
      expect(check.stdout).toContain(
        '❌ package.json: the project isn\'t on Bun — "packageManager": "pnpm@10.1.0"',
      );
      expect(check.stdout).toContain(
        "❌ package.json: the script e2e runs playwright test under Node",
      );
    } finally {
      sb.cleanup();
    }
  });

  it("`harness-load.md`, `checks.md`, `reference.md` скилла `spec` и README не упоминают сборку для Node", () => {
    const docs = [
      {
        file: "tests/standards/exports/harness-load.md",
        text: read("tests/standards/exports/harness-load.md"),
      },
      ...flowDocs(),
    ];
    for (const file of [
      "skills/spec/checks.md",
      "skills/spec/reference.md",
      "README.md",
    ])
      expect(docs.map((d) => d.file)).toContain(file);
    expect(
      docs.flatMap((d) =>
        (d.text.replace(/\s+/g, " ").match(NODE_BUILD) ?? []).map(
          (found) => `${d.file}: ${found}`,
        ),
      ),
    ).toEqual([]);
  });
});
