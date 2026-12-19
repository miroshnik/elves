import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import {
  runScript,
  SCRIPTS,
  setLanguage,
  tmpDir,
  junitReport,
  writeTree,
} from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

let dir: string;
let cleanup: () => void;
// проект на ru: тесты файла ждут русский вывод, без манифеста проект — en
beforeEach(() => {
  ({ dir, cleanup } = tmpDir());
  setLanguage(dir, "ru");
});
afterEach(() => cleanup());

const MODEL = "tests/architecture/model.ts";
const read = (rel: string) => readFileSync(path.join(dir, rel), "utf8");

/** Модель как в проекте: тип из скилла — только `import type`, значение — `satisfies Model`. */
const model = (body: string) =>
  `import type { Model } from ${JSON.stringify(path.join(SCRIPTS, "architecture.ts"))};\n\nexport default ${body} satisfies Model;\n`;

const FULL = `{
  name: "Счета",
  modules: {
    web: { path: "src/web", purpose: "страницы", dependsOn: ["domain"] },
    domain: { path: "src/domain", purpose: "правила счетов", api: "src/domain/index.ts" },
    repo: { path: "src/repo", purpose: "запросы к базе", dependsOn: ["domain"], packages: ["pg"] },
    payments: { path: ["src/payments", "src/webhooks"], purpose: "платежи", packages: ["stripe"] },
  },
  externals: {
    stripe: { purpose: "платёжный провайдер", adapter: "payments", hosts: ["api.stripe.com"] },
  },
  containers: {
    app: { purpose: "веб-приложение", modules: ["web", "domain", "repo", "payments"], deploy: ["compose:app"], uses: ["db"] },
    db: { purpose: "база", deploy: ["compose:db"], clients: ["pg"] },
  },
}`;

const MODULES_ONLY = `{
  modules: {
    domain: { path: "src/domain", purpose: "правила счетов" },
    infra: { path: ["src/infra", "src/jobs"], purpose: "база и задачи", dependsOn: ["domain"] },
  },
}`;

// правило архитектуры проекта — сверка модели с кодом; её страница — в списке правил
const RULE = "tests/architecture/modules/modules.test.ts";
const rules = () =>
  junitReport(dir, { [RULE]: [[[], "каталог src/web — модуль web"]] });

function doc(content: string, ...args: string[]) {
  writeFileSync(path.join(dir, "r.xml"), content);
  return runScript("spec-doc", ["r.xml", "--root", dir, ...args], dir);
}

const block = (...lines: string[]) => lines.join("\n");

/**
 * Модель — источник архитектуры: таблица модулей строится из неё при каждой сборке, рукописной страницы, которая
 * отстанет от кода, нет. Правила из `tests/architecture/<name>` сверяют ту же модель с кодом.
 */
describe("Архитектура — страница из модели `tests/architecture/model.ts`: таблица модулей и правила", () => {
  it("на странице — таблица модулей (назначение, каталог, API, зависимости, пакеты) и за ней правила, схем нет", () => {
    writeTree(dir, {
      [MODEL]: model(FULL),
      "tests/architecture/modules/modules.md":
        "Модель не расходится с кодом.\n",
    });
    expect(doc(rules()).code).toBe(0);
    const page = read("docs/spec/architecture.md");
    expect(page).toStartWith("<!-- spec-doc:");
    expect(page.slice(page.indexOf("\n") + 1)).toBe(
      block(
        "# Архитектура",
        "",
        "Сгенерировано из модели `tests/architecture/model.ts` (скилл `spec`, `spec-doc`): таблица модулей. Правка — в модели; с кодом её сверяют правила архитектуры.",
        "",
        "| Модуль | Назначение | Каталог | API | Зависит от | Пакеты |",
        "|---|---|---|---|---|---|",
        "| web | страницы | `src/web` | — | domain | — |",
        "| domain | правила счетов | `src/domain` | `src/domain/index.ts` | — | — |",
        "| repo | запросы к базе | `src/repo` | — | domain | `pg` |",
        "| payments | платежи | `src/payments`, `src/webhooks` | — | — | `stripe` |",
        "",
        "## Правила",
        "",
        "- [modules](architecture/modules.md) — Модель не расходится с кодом.",
        "",
      ),
    );
  });

  it("страница архитектуры — первой строкой «Из чего состоит» в оглавлении, на ней — правила из `tests/architecture/<name>`", () => {
    writeTree(dir, {
      [MODEL]: model(FULL),
      "tests/architecture/modules/modules.md":
        "Модель не расходится с кодом.\n",
    });
    expect(doc(rules()).code).toBe(0);
    expect(read("docs/spec/README.md")).toContain(
      block(
        "## Из чего состоит",
        "",
        "- [Архитектура](architecture.md) — модель: 4 модуля, 2 контейнера, 1 внешняя система",
        "- [modules](architecture/modules.md) — Модель не расходится с кодом.",
      ),
    );
    expect(read("docs/spec/architecture.md")).toContain(
      "## Правила\n\n- [modules](architecture/modules.md) — Модель не расходится с кодом.\n",
    );

    // в общем документе — под тем же разделом, уровнями ниже
    const out = doc(rules(), "--stdout").stdout;
    expect(out).toContain("## Из чего состоит\n\n### Архитектура\n");
  });

  it("модель изменилась — страница тоже; модель убрали — устаревшая страница удаляется", () => {
    writeTree(dir, { [MODEL]: model(MODULES_ONLY) });
    expect(doc(rules()).code).toBe(0);
    expect(read("docs/spec/architecture.md")).not.toContain("mailer");

    writeTree(dir, {
      [MODEL]: model(
        MODULES_ONLY.replace(
          "modules: {",
          'modules: {\n    mailer: { path: "src/mailer", purpose: "письма" },',
        ),
      ),
    });
    expect(doc(rules()).code).toBe(0);
    expect(read("docs/spec/architecture.md")).toContain(
      "| mailer | письма | `src/mailer` | — | — | — |",
    );

    rmSync(path.join(dir, MODEL));
    const r = doc(rules());
    expect(r.code).toBe(0);
    expect(existsSync(path.join(dir, "docs/spec/architecture.md"))).toBe(false);
    expect(r.stderr).toContain("deleted stale docs/spec/architecture.md");
    expect(read("docs/spec/README.md")).not.toContain("architecture.md)");
  });

  it("модель не загружается — код 2 и сообщение", () => {
    writeTree(dir, { [MODEL]: "export default {\n" });
    const broken = doc(rules());
    expect(broken.code).toBe(2);
    expect(broken.stderr).toContain(`spec-doc: model ${MODEL} doesn't load`);

    writeTree(dir, { [MODEL]: 'export default { name: "Счета" };\n' });
    const empty = doc(rules());
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain(
      `spec-doc: model ${MODEL} has no export default with modules`,
    );
  });

  it("в проекте на en вступление, таблица модулей и строка оглавления — по-английски", () => {
    setLanguage(dir, "en");
    writeTree(dir, {
      [MODEL]: model(`{
  modules: {
    web: { path: "src/web", purpose: "pages", dependsOn: ["ui"] },
    ui: { path: "src/ui", purpose: "components", library: true },
    payments: { path: "src/payments", purpose: "payments", packages: ["stripe"] },
  },
  externals: {
    stripe: { purpose: "payment provider", adapter: "payments", hosts: ["api.stripe.com"] },
    telegram: { purpose: "messenger", adapter: ["web", "payments"], hosts: ["api.telegram.org"] },
    cdn: { purpose: "CDN in front of the site" },
  },
  containers: {
    app: { purpose: "web app", modules: ["web", "payments"], uses: ["db"] },
    db: { purpose: "database", clients: ["pg"] },
  },
}`),
    });
    expect(doc(rules()).code).toBe(0);
    expect(read("docs/spec/README.md")).toContain(
      "## What it's made of\n\n- [Architecture](architecture.md) — model: 3 modules, 2 containers, 3 external systems\n- [modules](architecture/modules.md)\n",
    );
    const page = read("docs/spec/architecture.md");
    expect(page).toContain(
      "# Architecture\n\nGenerated from the model `tests/architecture/model.ts` (the `spec` skill, `spec-doc`): a table of modules. " +
        "Edit the model; the architecture rules check it against the code.\n",
    );
    expect(page).toContain(
      "| Module | Purpose | Directory | API | Depends on | Packages |\n",
    );
    expect(page).toContain(
      "## Rules\n\n- [modules](architecture/modules.md)\n",
    );
  });
});

// главный файл capability billing и его описание — место для метки
const BILLING = "tests/capabilities/billing/billing.test.ts";
const billing = () =>
  junitReport(dir, { [BILLING]: [[["Счета"], "выставляется за месяц"]] });
const DESCRIBED = "tests/capabilities/billing/billing.md";

/** Место в рассказе получает только схема сценария; метка, которую никто не заменит, иначе осталась бы незамеченной. */
describe("Неизвестная метка в `<папка>.md` не остаётся незамеченной", () => {
  it("меток `<!-- spec: c4-… -->` нет: spec-doc называет файл и метку как неизвестную, --strict — код 1", () => {
    for (const mark of [
      "c4-context",
      "c4-container",
      "c4-component",
      "c4-modules",
    ]) {
      writeTree(dir, {
        [MODEL]: model(FULL),
        [DESCRIBED]: `Счета.\n\n<!-- spec: ${mark} -->\n`,
      });
      const strict = doc(billing(), "--strict");
      expect(strict.code).toBe(1);
      expect(strict.stderr).toContain(
        `spec-doc: unknown mark <!-- spec: ${mark} --> in ${DESCRIBED} — available: sequence-<id>\n`,
      );
      expect(doc(billing()).code).toBe(0);
    }
  });
});
