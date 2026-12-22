import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import { lintFragments } from "../../../skills/spec/scripts/lint-config.ts";
import {
  bunLinter,
  examples,
  lintRules,
} from "../../../skills/spec/scripts/harness.ts";
import type {
  It,
  LintMessage,
  Linter,
} from "../../../skills/spec/scripts/harness.ts";
import { exitOf, SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import { runScript, tmpDir, writeTree } from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

// `it` раннера подменяется сборщиком: харнесс только регистрирует тесты, запускать их — дело раннера
async function outcomes(
  register: (it: It) => void,
): Promise<Record<string, string>> {
  const tests: [string, () => void | Promise<unknown>][] = [];
  register((name, fn) => tests.push([name, fn]));
  const out: Record<string, string> = {};
  for (const [name, fn] of tests) {
    try {
      await fn();
      out[name] = "✓";
    } catch (e) {
      out[name] = "✗ " + (e as Error).message;
    }
  }
  return out;
}

// линтер-заглушка: правило no-console срабатывает на console.log вне tests/
const fake = (extra: (code: string) => LintMessage[] = () => []): Linter => ({
  async lint(code, filePath) {
    const own =
      /console\.log/.test(code) && !filePath.startsWith("tests/")
        ? [{ ruleId: "no-console", message: "Unexpected console statement." }]
        : [];
    return [...own, ...extra(code)];
  },
});

describe("Линт-правило проверяется примерами «нельзя», «можно», «вне охвата»", () => {
  it("«нельзя» падает, если правило не сработало; «можно» и «вне охвата» — если сработало", async () => {
    const r = await outcomes((it) =>
      examples(it, {
        linter: fake(),
        rule: "no-console",
        bad: [
          {
            name: "console.log в коде",
            path: "src/a.ts",
            code: "console.log(1);",
          },
          {
            name: "console.error в коде",
            path: "src/b.ts",
            code: "console.error(1);",
          },
        ],
        good: [
          { name: "логгер вместо console", path: "src/a.ts", code: "log(1);" },
          {
            name: "console.log в коде",
            path: "src/c.ts",
            code: "console.log(1);",
          },
        ],
        outside: [
          {
            name: "console.log в тесте",
            path: "tests/a.test.ts",
            code: "console.log(1);",
          },
        ],
      }),
    );
    expect(r["нельзя: console.log в коде"]).toBe("✓");
    expect(r["нельзя: console.error в коде"]).toStartWith(
      "✗ rule no-console didn't fire: src/b.ts",
    );
    expect(r["можно: логгер вместо console"]).toBe("✓");
    expect(r["можно: console.log в коде"]).toStartWith(
      "✗ rule no-console fired: src/c.ts — Unexpected console statement.",
    );
    expect(r["вне охвата: console.log в тесте"]).toBe("✓");
  });

  // без «нельзя» нечем доказать, что правило умеет падать — как нарушитель у реестра
  it("правило без примера «нельзя» — упавший тест", async () => {
    const r = await outcomes((it) =>
      examples(it, {
        linter: fake(),
        rule: "no-console",
        bad: [],
        good: [{ name: "чисто", path: "src/a.ts", code: "" }],
      }),
    );
    expect(r["у правила no-console есть пример «нельзя»"]).toStartWith("✗");
  });

  it("срабатывание другого правила не засчитывается ни за «нельзя», ни против «можно»", async () => {
    const other = fake(() => [
      { ruleId: "eqeqeq", message: "Expected '==='." },
    ]);
    const r = await outcomes((it) =>
      examples(it, {
        linter: other,
        rule: "no-console",
        bad: [{ name: "только eqeqeq", path: "src/a.ts", code: "a == b;" }],
        good: [{ name: "eqeqeq не мешает", path: "src/b.ts", code: "a == b;" }],
      }),
    );
    expect(r["нельзя: только eqeqeq"]).toStartWith(
      "✗ rule no-console didn't fire",
    );
    expect(r["можно: eqeqeq не мешает"]).toBe("✓");
  });

  it("пример, который не разбирается, — упавший тест, а не ложное «можно»", async () => {
    const broken = fake((code) =>
      code.includes("{{")
        ? [
            {
              ruleId: null,
              message: "Parsing error: Unexpected token",
              fatal: true,
            },
          ]
        : [],
    );
    const r = await outcomes((it) =>
      examples(it, {
        linter: broken,
        rule: "no-console",
        bad: [{ name: "x", path: "src/a.ts", code: "console.log(1);" }],
        good: [{ name: "опечатка", path: "src/b.ts", code: "{{" }],
      }),
    );
    expect(r["можно: опечатка"]).toStartWith(
      "✗ the example doesn't parse: src/b.ts — Parsing error: Unexpected token",
    );
  });

  it("пример «нельзя» с числом срабатываний падает, если правило сработало иначе", async () => {
    const each = fake((code) =>
      [...code.matchAll(/alert/g)].map(() => ({
        ruleId: "no-alert",
        message: "x",
      })),
    );
    const r = await outcomes((it) =>
      examples(it, {
        linter: each,
        rule: "no-alert",
        bad: [
          {
            name: "два вызова",
            path: "src/a.ts",
            code: "alert(1); alert(2);",
            count: 2,
          },
          { name: "ждём три", path: "src/b.ts", code: "alert(1);", count: 3 },
        ],
      }),
    );
    expect(r["нельзя: два вызова"]).toBe("✓");
    expect(r["нельзя: ждём три"]).toStartWith(
      "✗ rule no-alert fired 1 time, expected 3 — src/b.ts",
    );
  });
});

let dir: string;
let cleanup: () => void;
beforeEach(() => ({ dir, cleanup } = tmpDir()));
afterEach(() => cleanup());

const REPO = path.resolve(import.meta.dirname, "../../..");
const FRAGMENT = "tests/standards/domain-no-console/eslint.ts";
const NO_CONSOLE = `export default [{ files: ["src/domain/**/*.js"], rules: { "no-console": "error" } }];\n`;
const restricted = (id: string, selector: string): string =>
  `import { restrict } from "@miroshnik/elves/spec/lint-config";\nexport default restrict({ id: ${JSON.stringify(id)}, selectors: [${JSON.stringify(selector)}], message: "нельзя", files: ["src/**/*.js"] });\n`;

/** Проект с пакетом Elves в node_modules — плагин и фрагменты берут его по имени, как у потребителя. */
function project(
  files: Record<string, string> = { [FRAGMENT]: NO_CONSOLE },
): void {
  writeTree(dir, {
    "package.json": JSON.stringify({
      name: "app",
      type: "module",
      scripts: { lint: "echo lint проекта" },
    }),
    "src/domain/invoice.js": "console.log(1);\n",
    "src/ui/page.js": "console.log(1);\ndebugger;\n",
    ...files,
  });
  mkdirSync(path.join(dir, "node_modules/@miroshnik"), { recursive: true });
  symlinkSync(REPO, path.join(dir, "node_modules/@miroshnik/elves"));
}

const specLint = (...args: string[]) => runScript("spec-lint", args, dir);
const bunfig = (): string =>
  readFileSync(path.join(dir, "bunfig.toml"), "utf8");

/** `bun lint` проекта: файл от корня проекта → сработавшие правила. */
function lint(cwd = dir): Record<string, (string | null)[]> {
  const r = spawnSync(
    process.execPath,
    ["lint", "--no-script", "--format", "json", "src"],
    { cwd, encoding: "utf8" },
  );
  expect({ code: exitOf(r), stderr: exitOf(r) === 1 ? "" : r.stderr }).toEqual({
    code: 1,
    stderr: "",
  });
  const results = JSON.parse(r.stdout) as {
    filePath: string;
    messages: LintMessage[];
  }[];
  return Object.fromEntries(
    results.map((x) => [
      x.filePath.slice(x.filePath.indexOf("/src/") + 1),
      x.messages.map((m) => m.ruleId),
    ]),
  );
}

/**
 * Правило линта — фрагмент `eslint.ts` в папке своего стандарта: решение, его примеры и механизм в одном месте.
 * `spec-lint --write` собирает фрагменты в раздел `[lint]` файла `bunfig.toml`: рядом с `eslint.config.*` `bun lint`
 * применял бы только этот конфиг, без своих правил по умолчанию.
 */
describe("Правило линта живёт в папке своего стандарта, раздел [lint] в bunfig.toml собирается из дерева", () => {
  it("Правила фрагментов стандартов действуют в `bun lint` поверх правил Bun по умолчанию — без `eslint.config.*`", () => {
    project();
    expect(specLint("--write").code).toBe(0);
    expect(lint()).toEqual({
      "src/domain/invoice.js": ["no-console"],
      "src/ui/page.js": ["no-debugger"],
    });
  });

  it("`examples` проверяет правило тем же линтером, что `lint`, — `bun lint`: адаптер `Linter` на `bun lint` вместо `eslintLinter()`", async () => {
    project();
    const spec = {
      rule: "no-console",
      bad: [
        {
          name: "console.log в домене",
          path: "src/domain/x.js",
          code: "console.log(1);\n",
        },
      ],
      good: [
        {
          name: "без console в домене",
          path: "src/domain/y.js",
          code: "export const y = 1;\n",
        },
      ],
      outside: [
        {
          name: "console.log в UI",
          path: "src/ui/z.js",
          code: "console.log(1);\n",
        },
      ],
    };
    const off = await outcomes((it) =>
      examples(it, { linter: bunLinter({ cwd: dir }), ...spec }),
    );
    expect(off["нельзя: console.log в домене"]).toStartWith(
      "✗ rule no-console didn't fire",
    );
    specLint("--write");
    const on = await outcomes((it) =>
      examples(it, { linter: bunLinter({ cwd: dir }), ...spec }),
    );
    expect(Object.values(on)).toEqual(["✓", "✓", "✓"]);
    const broken = await outcomes((it) =>
      examples(it, {
        linter: bunLinter({ cwd: dir }),
        ...spec,
        good: [{ name: "опечатка", path: "src/a.js", code: "let {{" }],
      }),
    );
    expect(broken["можно: опечатка"]).toStartWith(
      "✗ the example doesn't parse: src/a.js — ",
    );
  });

  it("сломанный раздел [lint] — упавший пример, а не молчание правила", async () => {
    project({ "bunfig.toml": '[lint.rules]\n"no-such-rule" = "error"\n' });
    const r = await outcomes((it) =>
      examples(it, {
        linter: bunLinter({ cwd: dir }),
        rule: "no-console",
        bad: [],
        good: [{ name: "чисто", path: "src/a.js", code: "" }],
      }),
    );
    expect(r["можно: чисто"]).toMatch(
      /^✗ bun lint failed on src\/a\.js: [^]*no-such-rule/,
    );
  });

  // опции одного правила overrides не сливают: два фрагмента с no-restricted-syntax на одни файлы — действует последний
  it("запреты двух стандартов на одни файлы действуют оба — у каждого своё правило; `bun lint` из подкаталога видит их же", () => {
    project({
      "tests/standards/no-alert/eslint.ts": restricted(
        "no-alert",
        "CallExpression[callee.name='alert']",
      ),
      "tests/standards/code/no-with.eslint.ts": restricted(
        "no-label",
        "LabeledStatement",
      ),
      "src/ui/both.js": "alert(1);\na: for (;;) break a;\n",
      "src/ui/src/inner.js": "alert(1);\n",
    });
    specLint("--write");
    expect(lint()["src/ui/both.js"]).toEqual(
      expect.arrayContaining(["spec/no-alert", "spec/no-label"]),
    );
    expect(lint(path.join(dir, "src/ui"))).toEqual({
      "src/ui/src/inner.js": ["spec/no-alert"],
    });
  });

  it("`spec-lint --write` не трогает остальное в bunfig.toml, дописывает ключи в свой [lint] проекта и повторно ничего не меняет", () => {
    const own =
      '[test]\npreload = ["./a.ts"]\n\n[lint] # свой раздел\nignorePatterns = ["dist/"]\n\n[lint.rules]\neqeqeq = "error"\n';
    project({
      [FRAGMENT]: `export default { files: ["src/**/*.js"], ignores: ["src/ui/**"], settings: { a: { b: "\\"x\\"" } }, rules: { "no-console": [2, { allow: ["warn"] }] } };\n`,
      "bunfig.toml": own,
    });
    expect(specLint("--write").code).toBe(0);
    const once = bunfig();
    expect(Bun.TOML.parse(once)).toEqual({
      test: { preload: ["./a.ts"] },
      lint: {
        plugins: ["@miroshnik/elves/spec/lint-plugin"],
        reportUnusedDisableDirectives: "error",
        ignorePatterns: ["dist/"],
        rules: { eqeqeq: "error" },
        overrides: [
          {
            files: ["src/**/*.js"],
            excludeFiles: ["src/ui/**"],
            settings: { a: { b: '"x"' } },
            rules: { "no-console": ["error", { allow: ["warn"] }] },
          },
        ],
      },
    });
    expect(once).toContain("[lint] # свой раздел\n");
    specLint("--write");
    expect(bunfig()).toBe(once);
  });

  it("`bunfig.toml`, собранный `spec-lint --write` и отформатированный `bun fmt`, проходит и `spec-lint`, и `bun fmt --check`; другие опции, лишнее или пропавшее правило — по-прежнему ошибка", () => {
    const fragment = (message: string) =>
      `export default { files: ["src/**/*.js"], rules: { "no-console": "error", "no-restricted-imports": ["error", { patterns: [{ group: ["a/*"], message: "${message}" }, { group: ["b/*"], message: "ещё одна длинная причина запрета импорта" }] }] } };\n`;
    const fmt = (...args: string[]) =>
      exitOf(
        spawnSync(
          process.execPath,
          ["fmt", "--no-script", ...args, "bunfig.toml"],
          { cwd: dir, encoding: "utf8" },
        ),
      );
    project({ [FRAGMENT]: fragment("длинная причина запрета импорта") });
    specLint("--write");
    const written = bunfig();
    expect(fmt()).toBe(0);
    const formatted = bunfig();
    expect(formatted).not.toBe(written);
    expect(specLint().code).toBe(0);
    // повторная сборка формат не сбивает
    expect(specLint("--write").code).toBe(0);
    expect(bunfig()).toBe(formatted);
    expect(fmt("--check")).toBe(0);

    const rule = '"no-console" = "error"\n';
    expect(formatted).toContain(rule);
    for (const text of [
      formatted.replace("длинная причина", "другая причина"),
      formatted.replace(rule, `${rule}"no-alert" = "error"\n`),
      formatted.replace(rule, ""),
    ]) {
      writeTree(dir, { "bunfig.toml": text });
      const r = specLint();
      expect({ code: r.code, stderr: r.stderr }).toEqual({
        code: 1,
        stderr: expect.stringContaining("[lint] differs from the fragments"),
      });
    }
    writeTree(dir, {
      "bunfig.toml": formatted,
      [FRAGMENT]: fragment("новая причина"),
    });
    expect(specLint().code).toBe(1);
  });

  it("тест стандартов сверяет раздел с фрагментами: изменённый фрагмент, чужой конфиг рядом и свой список плагинов без плагина спеки — упавший тест", async () => {
    const NAME = "раздел [lint] в bunfig.toml собран из фрагментов стандартов";
    const state = async () =>
      (await outcomes((it) => lintRules(it, { root: dir })))[NAME];
    project();
    expect(await state()).toBe(
      "✗ bunfig.toml: [lint] differs from the fragments in tests/ — run elves spec-lint --write",
    );
    specLint("--write");
    expect(await state()).toBe("✓");
    writeTree(dir, {
      "tests/standards/no-alert/eslint.ts": restricted(
        "no-alert",
        "CallExpression[callee.name='alert']",
      ),
    });
    expect(await state()).toStartWith("✗ bunfig.toml: [lint] differs");
    specLint("--write");
    writeTree(dir, { "eslint.config.mjs": "export default [];\n" });
    expect(await state()).toStartWith(
      "✗ eslint.config.mjs: next to it bun lint applies that config without Bun's default rules",
    );
    expect(specLint().code).toBe(1);
    writeTree(dir, {
      "bunfig.toml": bunfig()
        .replace("@miroshnik/elves/spec/lint-plugin", "perfectionist")
        .replace('Directives = "error"', 'Directives = "warn"'),
    });
    expect(await state()).toContain(
      'plugins of [lint] lack "@miroshnik/elves/spec/lint-plugin"',
    );
    expect(await state()).toContain(
      'reportUnusedDisableDirectives of [lint] isn\'t "error"',
    );
  });

  it("фрагмент, который bunfig.toml не выразит, — ошибка с файлом: без files, со своим плагином, без export default", () => {
    project({});
    for (const [text, error] of [
      [
        'export default { rules: { eqeqeq: "error" } };',
        "files — a list of patterns",
      ],
      [
        'export default { files: ["src/**"], plugins: {}, rules: {} };',
        "plugins — a fragment has only files, ignores, rules and settings",
      ],
      ["export const rules = {};", "no export default"],
    ] as const) {
      writeTree(dir, { [FRAGMENT]: text });
      const r = specLint("--write");
      expect({ code: r.code, stderr: r.stderr }).toEqual({
        code: 2,
        stderr: expect.stringContaining(`${FRAGMENT}: ${error}`),
      });
    }
  });

  it("фрагменты темы `eslint.ts` и её разделов `<раздел>.eslint.ts` идут в раздел по порядку путей; tests/lib — хелперы, не фрагменты", () => {
    const fragment = "export default [];\n";
    writeTree(dir, {
      "tests/standards/code/eslint.ts": fragment,
      "tests/standards/code/b-section.eslint.mts": fragment,
      "tests/standards/code/a-section.eslint.ts": fragment,
      "tests/standards/code/a-section.test.ts": fragment,
      "tests/standards/code/a-section.md": "",
      "tests/capabilities/billing/invoice.eslint.js": fragment,
      "tests/lib/eslint.ts": "export const helper = 1;\n",
    });
    expect(lintFragments(dir).map((f) => path.relative(dir, f))).toEqual([
      "tests/capabilities/billing/invoice.eslint.js",
      "tests/standards/code/a-section.eslint.ts",
      "tests/standards/code/b-section.eslint.mts",
      "tests/standards/code/eslint.ts",
    ]);
  });

  it("Экспорт `./spec/eslint-config` заменён на `./spec/lint-config` и `./spec/lint-plugin`; `eslint` и `eslint-plugin-boundaries` ушли из devDependencies Эльфов", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(REPO, "package.json"), "utf8"),
    ) as {
      exports: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.exports)).toEqual(
      expect.arrayContaining(["./spec/lint-config", "./spec/lint-plugin"]),
    );
    expect(Object.keys(pkg.exports)).not.toContain("./spec/eslint-config");
    expect(
      Object.keys(pkg.devDependencies).filter((d) => d.includes("eslint")),
    ).toEqual([]);
  });

  it("`checks.md` и `SKILL.md` описывают новый путь: адаптер, сборку раздела и его сверку; прежних имён в документах скилла нет", () => {
    const read = (f: string) =>
      readFileSync(path.join(REPO, "skills/spec", f), "utf8");
    for (const name of ["bunLinter", "spec-lint", "lintRules", "bunfig.toml"])
      for (const f of ["checks.md", "SKILL.md"])
        expect({ f, name, found: read(f).includes(name) }).toEqual({
          f,
          name,
          found: true,
        });
    for (const f of ["checks.md", "SKILL.md", "canon.md", "reference.md"])
      expect({
        f,
        old: read(f).match(
          /eslintLinter|collectEslint|eslint-config\b|eslint-plugin-boundaries/g,
        ),
      }).toEqual({ f, old: null });
  });
});
