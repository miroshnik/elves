import { spawnSync } from "node:child_process";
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

import { elves, sandbox } from "../../lib/elves.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import {
  runScript,
  SCRIPTS,
  setLanguage,
  tmpDir,
  junitReport,
  writeTree,
} from "../../lib/spec.ts";
import { documentsOf, readFragmentFile } from "../../lib/yaml-fragments.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

let dir: string;
let cleanup: () => void;
// проект на ru: тесты файла ждут русский вывод, без манифеста проект — en
beforeEach(() => {
  ({ dir, cleanup } = tmpDir());
  setLanguage(dir, "ru");
});
afterEach(() => cleanup());

function doc(reportName: string, content: string, ...args: string[]) {
  writeFileSync(path.join(dir, reportName), content);
  return runScript("spec-doc", [reportName, "--root", dir, ...args], dir);
}

const read = (rel: string) => readFileSync(path.join(dir, rel), "utf8");
// главный файл папки billing — в нём рассказ capability
const MAIN = "tests/capabilities/billing/billing.test.ts";
const BODY = `describe("Счета", () => { it("выставляется за месяц", () => {}); it("черновик удаляется", () => {}); });\n`;
const billing = () =>
  junitReport(dir, {
    [MAIN]: [
      [["Счета"], "выставляется за месяц"],
      [["Счета"], "черновик удаляется"],
    ],
  });

/**
 * Зачем — описание `<папка>.md` рядом с тестами, что умеет — разделы из `describe`, чем проверено — тесты,
 * свёрнутые под разделом: доказательства не заслоняют рассказ.
 */
describe("Страница capability, правила архитектуры или стандарта — рассказ: зачем, что умеет, чем проверено", () => {
  it("описание `<папка>.md` — абзацы под заголовком, первый — описание в оглавлении", () => {
    writeTree(dir, {
      "tests/capabilities/billing/billing.md":
        "Биллинг: счета клиентам\nза месяц.\n\nВторой абзац — только на странице.\n",
      [MAIN]: `import { describe, it } from "bun:test";\n${BODY}`,
    });
    const r = doc("r.xml", billing());
    expect(r.code).toBe(0);
    expect(read("docs/spec/capabilities/billing.md")).toContain(
      "# billing\n\nБиллинг: счета клиентам\nза месяц.\n\nВторой абзац — только на странице.\n\n## Счета\n\n",
    );
    expect(read("docs/spec/README.md")).toContain(
      "- [billing](capabilities/billing.md) — Биллинг: счета клиентам за месяц.\n",
    );
  });

  it("describe — раздел с прозой из JSDoc, вложенный describe — на уровень глубже", () => {
    writeTree(dir, {
      [MAIN]: `import { describe, it } from "bun:test";
/** Счёт — документ на оплату. */
describe("Счета", () => {
  describe("за неполный месяц", () => { it("пропорционально дням", () => {}); });
});
`,
    });
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [MAIN]: [[["Счета", "за неполный месяц"], "пропорционально дням"]],
      }),
      "--stdout",
    );
    expect(r.stdout).toContain(
      "### billing\n\n#### Счета\n\nСчёт — документ на оплату.\n\n##### за неполный месяц\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ пропорционально дням\n\n</details>",
    );
  });

  it("тесты раздела свёрнуты под счётчиком, JSDoc теста — цитата под его строкой", () => {
    writeTree(dir, {
      [MAIN]: `import { describe, it } from "bun:test";
describe("Счета", () => {
  /**
   * Месяц — календарный.
   *
   * Неполный — пропорционально дням.
   */
  it("выставляется за месяц", () => {});
  it("черновик удаляется", () => {});
});
`,
    });
    const r = doc("r.xml", billing(), "--stdout");
    expect(r.stdout).toContain(
      "#### Счета\n\n<details><summary>✅ 2 теста</summary>\n\n- ✅ выставляется за месяц\n  > Месяц — календарный.\n  >\n  > Неполный — пропорционально дням.\n- ✅ черновик удаляется\n\n</details>\n",
    );
  });

  it("есть падающие или пропущенные — они в строке-заголовке, и блок раскрыт", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [MAIN]: [
          [["Счета"], "выставляется"],
          [["Счета"], "в валюте #12", "skipped"],
          [["Счета"], "с НДС", "failed"],
          [["Оплата"], "картой"],
          [["Оплата"], "потом", "todo"],
        ],
      }),
      "--stdout",
    );
    expect(r.stdout).toContain(
      "#### Счета\n\n<details open><summary>❌ 3 теста, 1 пропущен, 1 падает</summary>\n\n",
    );
    expect(r.stdout).toContain(
      "#### Оплата\n\n<details open><summary>⏭️ 2 теста, 1 пропущен</summary>\n\n",
    );
  });

  it("тест без describe — сразу под заголовком capability", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, { [MAIN]: [[[], "верхний"]] }),
      "--stdout",
    );
    expect(r.stdout).toContain(
      "### billing\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ верхний\n\n</details>",
    );
  });

  // Порядок рассказа задаёт автор главного файла; алфавит путей ставил бы первой случайную частность
  it("разделы — в порядке главного файла, остальные файлы — следом по пути", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        "tests/capabilities/billing/billing.a.test.ts": [
          [["Возврат"], "деньги возвращаются"],
          [["Оплата"], "частичная"],
        ],
        [MAIN]: [
          [["Счета"], "выставляется"],
          [["Оплата"], "полная"],
        ],
      }),
      "--stdout",
    );
    const at = (s: string) => r.stdout.indexOf(s);
    expect(at("#### Счета")).toBeLessThan(at("#### Оплата"));
    expect(at("#### Оплата")).toBeLessThan(at("#### Возврат"));
    expect(at("полная")).toBeLessThan(at("частичная"));
    expect(r.stdout.match(/#### Оплата/g)).toHaveLength(1);
  });

  // `<name>.e2e.ts` по алфавиту раньше `<name>.test.ts`: без тай-брейка e2e открывал бы страницу раньше юнитов (#191)
  it("при `<name>.e2e.ts` и `<name>.test.ts` страницу решения открывают утверждения юнит-теста", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        "tests/capabilities/billing/a.test.ts": [
          [["Возврат"], "деньги возвращаются"],
        ],
        "tests/capabilities/billing/billing.e2e.ts": [
          [["Оплата"], "картой в браузере"],
        ],
        [MAIN]: [
          [["Счета"], "выставляется"],
          [["Оплата"], "полная"],
        ],
      }),
      "--stdout",
    );
    const at = (s: string) => r.stdout.indexOf(s);
    expect(at("#### Счета")).toBeLessThan(at("#### Оплата"));
    expect(at("#### Оплата")).toBeLessThan(at("#### Возврат"));
    // e2e главного имени — следом за юнитами, раньше остальных файлов папки
    expect(at("полная")).toBeLessThan(at("картой в браузере"));
    expect(at("картой в браузере")).toBeLessThan(at("деньги возвращаются"));
  });

  it("один describe из нескольких файлов — один раздел, файлы по порядку путей", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        "tests/capabilities/billing/billing.b.test.ts": [[["Счета"], "второй"]],
        "tests/capabilities/billing/billing.a.test.ts": [[["Счета"], "первый"]],
        [MAIN]: [[[], "главный"]],
      }),
      "--stdout",
    );
    expect(r.stdout.match(/#### Счета/g)).toHaveLength(1);
    expect(r.stdout.indexOf("первый")).toBeLessThan(r.stdout.indexOf("второй"));
  });

  // Одно правило для всех видов вместо «у стандарта — rule.test.ts»: главный файл находится по имени папки (#72)
  it("у правила архитектуры и стандарта — так же: описание из `<папка>.md`, тесты главного файла `<name>.test.ts` первыми", () => {
    writeTree(dir, {
      "tests/standards/audit/audit.md": "Каждая мутация пишет аудит.\n",
      "tests/standards/audit/audit.examples.test.ts": `import { it } from "bun:test";\nit("пример", () => {});\n`,
      "tests/standards/audit/audit.test.ts": `import { it } from "bun:test";\nit("правило", () => {});\n`,
      "tests/architecture/layers/layers.md":
        "Домен не знает об инфраструктуре.\n",
      "tests/architecture/layers/layers.cases.test.ts": `import { it } from "bun:test";\nit("инфраструктура импортирует домен", () => {});\n`,
      "tests/architecture/layers/layers.test.ts": `import { it } from "bun:test";\nit("домен не импортирует инфраструктуру", () => {});\n`,
    });
    const r = doc(
      "r.xml",
      junitReport(dir, {
        "tests/standards/audit/audit.examples.test.ts": [[[], "пример"]],
        "tests/standards/audit/audit.test.ts": [[[], "правило"]],
        "tests/architecture/layers/layers.cases.test.ts": [
          [[], "инфраструктура импортирует домен"],
        ],
        "tests/architecture/layers/layers.test.ts": [
          [[], "домен не импортирует инфраструктуру"],
        ],
      }),
      "--stdout",
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "### audit\n\nКаждая мутация пишет аудит.\n\n<details><summary>✅ 2 теста</summary>\n\n- ✅ правило\n- ✅ пример\n",
    );
    expect(r.stdout).toContain(
      "### layers\n\nДомен не знает об инфраструктуре.\n\n<details><summary>✅ 2 теста</summary>\n\n- ✅ домен не импортирует инфраструктуру\n- ✅ инфраструктура импортирует домен\n",
    );
  });

  it("`rule.test.ts` больше не главный файл — spec-doc просит переименовать в `<name>.test.ts`, --strict — код 1", () => {
    writeTree(dir, {
      "tests/standards/audit/audit.md": "Каждая мутация пишет аудит.\n",
      "tests/standards/audit/rule.test.ts": `import { it } from "bun:test";\nit("правило", () => {});\n`,
    });
    const report = junitReport(dir, {
      "tests/standards/audit/rule.test.ts": [[[], "правило"]],
    });
    const r = doc("r.xml", report, "--stdout");
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      "the folder's main file is audit.test.ts, not rule.test.ts — rename: tests/standards/audit/rule.test.ts",
    );
    expect(doc("r.xml", report, "--stdout", "--strict").code).toBe(1);
  });
});

/**
 * У каждого пакета монорепо свой раннер (алиасы, окружение, плагины), а решение одно — и страница одна: тесты решения
 * лежат по подпапкам пакетов `tests/<вид>/<имя>/<пакет>/`, главный файл — в корне папки или в подпапке пакета.
 */
describe("В монорепо подпапка пакета — часть папки решения", () => {
  const EXPORT = "tests/capabilities/export";
  const at = (out: string) => (s: string) => out.indexOf(s);

  it("главный файл в подпапке пакета открывает страницу решения", () => {
    writeTree(dir, {
      [`${EXPORT}/export.md`]: "Экспорт отчётов.\n",
      [`${EXPORT}/web/export.a.test.ts`]: `import { describe, it } from "bun:test";\ndescribe("Формат", () => { it("CSV по умолчанию", () => {}); });\n`,
      [`${EXPORT}/web/export.test.ts`]: `import { describe, it } from "bun:test";\ndescribe("Кнопка", () => { it("скачивает файл", () => {}); });\n`,
    });
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [`${EXPORT}/web/export.a.test.ts`]: [[["Формат"], "CSV по умолчанию"]],
        [`${EXPORT}/web/export.test.ts`]: [[["Кнопка"], "скачивает файл"]],
      }),
      "--stdout",
      "--strict",
    );
    expect(r.stderr).not.toContain("no main file");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "### export\n\nЭкспорт отчётов.\n\n#### Кнопка\n\n",
    );
    expect(at(r.stdout)("#### Кнопка")).toBeLessThan(
      at(r.stdout)("#### Формат"),
    );
  });

  // по пути `api/export.test.ts` раньше `export.test.ts`: равный ранг главных файлов отдал бы страницу пакету
  it("главный файл в корне папки решения идёт раньше главных файлов подпапок", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [`${EXPORT}/a.test.ts`]: [[["Права"], "только владелец отчёта"]],
        [`${EXPORT}/api/export.test.ts`]: [
          [["Выгрузка"], "отдаёт файл по ссылке"],
        ],
        [`${EXPORT}/export.test.ts`]: [
          [["Отчёт"], "собирается из всех пакетов"],
        ],
      }),
      "--stdout",
    );
    const pos = at(r.stdout);
    expect(pos("#### Отчёт")).toBeLessThan(pos("#### Выгрузка"));
    expect(pos("#### Выгрузка")).toBeLessThan(pos("#### Права"));
  });

  it("главные файлы двух пакетов идут по имени пакета", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [`${EXPORT}/web/export.test.ts`]: [[["Кнопка"], "скачивает файл"]],
        [`${EXPORT}/api/a.test.ts`]: [[["Права"], "только владелец отчёта"]],
        [`${EXPORT}/api/export.e2e.ts`]: [
          [["Выгрузка"], "ссылка открывается в браузере"],
        ],
        [`${EXPORT}/api/export.test.ts`]: [
          [["Выгрузка"], "отдаёт файл по ссылке"],
        ],
      }),
      "--stdout",
    );
    const pos = at(r.stdout);
    expect(pos("#### Выгрузка")).toBeLessThan(pos("#### Кнопка"));
    expect(pos("#### Кнопка")).toBeLessThan(pos("#### Права"));
    // в пакете — как в корне папки: юниты, затем e2e
    expect(pos("отдаёт файл по ссылке")).toBeLessThan(
      pos("ссылка открывается в браузере"),
    );
  });
});

/**
 * Отчёты раннеров комментариев не несут — прозу `spec-doc` берёт из `<папка>.md` и JSDoc у `describe` и `it` тем же
 * сканером, что `spec-diff`. Причины решений и отвергнутое — в `<папка>.md`; устройство теста и ссылки на задачи —
 * `//`, для читателя кода.
 */
describe("В документацию идёт только проза для читателя спеки", () => {
  // Шапки всех файлов подряд давали лоскутное одеяло заметок разработчику вместо рассказа (#63); теперь рассказ —
  // в <папка>.md (#91), а шапка любого файла — второй источник, который никто не сверяет
  it("шапка файла теста в документацию не идёт — spec-doc просит перенести её в `<папка>.md`, --strict — код 1", () => {
    writeTree(dir, {
      "tests/capabilities/billing/billing.md": "Биллинг: счета клиентам.\n",
      "tests/capabilities/billing/billing.a.test.ts": `/** Заметка разработчику: здесь чистая функция. */\nimport { it } from "bun:test";\nit("a", () => {});\n`,
      [MAIN]: `/** Старая шапка. */\nimport { it } from "bun:test";\nit("b", () => {});\n`,
    });
    const report = junitReport(dir, {
      "tests/capabilities/billing/billing.a.test.ts": [[[], "a"]],
      [MAIN]: [[[], "b"]],
    });
    const r = doc("r.xml", report, "--stdout");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "### billing\n\nБиллинг: счета клиентам.\n\n<details>",
    );
    expect(r.stdout).not.toContain("Заметка разработчику");
    expect(r.stdout).not.toContain("Старая шапка");
    expect(r.stderr).toContain(
      "a file header doesn't go into the documentation — move it to tests/capabilities/billing/billing.md: tests/capabilities/billing/billing.a.test.ts",
    );
    expect(r.stderr).toContain(
      `move it to tests/capabilities/billing/billing.md: ${MAIN}`,
    );
    expect(doc("r.xml", report, "--stdout", "--strict").code).toBe(1);
  });

  it("нет `<папка>.md` — страница без вступления, spec-doc называет файл описания, --strict — код 1", () => {
    writeTree(dir, {
      [MAIN]: `import { describe, it } from "bun:test";\n${BODY}`,
    });
    const r = doc("r.xml", billing(), "--stdout");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("### billing\n\n#### Счета");
    expect(r.stderr).toContain(
      "no description tests/capabilities/billing/billing.md — why, the reason, the rejected options",
    );
    expect(doc("r.xml", billing(), "--stdout", "--strict").code).toBe(1);
  });

  it("заголовки в `<папка>.md` — под заголовком папки: в общем документе сдвигаются на его уровень", () => {
    writeTree(dir, {
      "tests/capabilities/billing/billing.md":
        "Биллинг.\n\n## Почему месяц\n\nТак считает бухгалтерия.\n",
      [MAIN]: `import { describe, it } from "bun:test";\n${BODY}`,
    });
    expect(doc("r.xml", billing(), "--stdout").stdout).toContain(
      "### billing\n\nБиллинг.\n\n#### Почему месяц\n\nТак считает бухгалтерия.\n\n#### Счета",
    );
    doc("r.xml", billing());
    expect(read("docs/spec/capabilities/billing.md")).toContain(
      "# billing\n\nБиллинг.\n\n## Почему месяц\n\nТак считает бухгалтерия.\n\n## Счета",
    );
  });

  it("строка ``` внутри блока ~~~~ в `<папка>.md` блок не закрывает: заголовок в блоке не сдвигается, после блока — сдвигается, и в оглавление код не попадает", () => {
    writeTree(dir, {
      "tests/capabilities/billing/billing.md":
        "~~~~markdown\n```\n\n## Пример\n\nКод.\n~~~~\n\nБиллинг.\n\n## Почему месяц\n\nТак считает бухгалтерия.\n",
      [MAIN]: `import { describe, it } from "bun:test";\n${BODY}`,
    });
    const out = doc("r.xml", billing(), "--stdout").stdout;
    expect(out).toContain("```\n\n## Пример\n\nКод.\n~~~~");
    expect(out).toContain("\n#### Почему месяц\n");
    doc("r.xml", billing());
    expect(read("docs/spec/README.md")).toContain("— Биллинг.");
  });

  it("`//`-комментарий, блочные теги JSDoc и JSDoc, отделённый от вызова кодом, в документацию не попадают", () => {
    writeTree(dir, {
      "tests/capabilities/billing/billing.md": "Биллинг.\n",
      [MAIN]: `// комментарий файла
import { describe, it } from "bun:test";
// комментарий describe
/**
 * Счёт — документ на оплату.
 *
 * @see #12
 */
describe("Счета", () => {
  /** про константу */
  const x = 1;
  it("выставляется за месяц", () => {});
  it("черновик удаляется", () => {});
});
`,
    });
    const out = doc("r.xml", billing(), "--stdout").stdout;
    expect(out).toContain(
      "### billing\n\nБиллинг.\n\n#### Счета\n\nСчёт — документ на оплату.\n\n<details><summary>✅ 2 теста</summary>\n\n- ✅ выставляется за месяц\n- ✅ черновик удаляется",
    );
    expect(out).not.toContain("комментарий");
    expect(out).not.toContain("про константу");
    expect(out).not.toContain("@see");
  });

  it("JSDoc вплотную к describe в файле без импортов — проза describe, а не capability", () => {
    writeTree(dir, { [MAIN]: `/** Счёт — документ на оплату. */\n${BODY}` });
    const r = doc("r.xml", billing(), "--stdout");
    expect(r.stdout).toContain(
      "### billing\n\n#### Счета\n\nСчёт — документ на оплату.\n\n<details>",
    );
  });

  // лексер принимал `/` после `)` за деление, и проза файла пропадала (#267); парсер не угадывает (#277)
  it("проза теста, чьё название не вычислить статически, не теряется молча: spec-doc называет место в stderr", () => {
    const REGEX = "tests/capabilities/billing/regex.test.ts";
    const DYNAMIC = "tests/capabilities/billing/dynamic.test.ts";
    writeTree(dir, {
      "tests/capabilities/billing/billing.md": "Биллинг.\n",
      [MAIN]: `import { describe, it } from "bun:test";\n${BODY}`,
      [REGEX]: `import { it } from "bun:test";\nif (ok) /\`/.test(s);\n/** Проза после регулярки. */\nit("после регулярки", () => {});\n`,
      [DYNAMIC]: `import { it } from "bun:test";\nfor (const name of ["a"]) it(name, () => {});\n/** Проза счёта. */\nit(\`счёт \${n}\`, () => {});\n`,
    });
    const report = junitReport(dir, {
      [MAIN]: [[["Счета"], "выставляется за месяц"]],
      [REGEX]: [[[], "после регулярки"]],
      [DYNAMIC]: [[[], "счёт 1"]],
    });
    const r = doc("r.xml", report, "--stdout");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "- ✅ после регулярки\n  > Проза после регулярки.",
    );
    expect(
      r.stderr
        .split("\n")
        .filter((l) => l.includes("can't be computed statically")),
    ).toEqual([
      `spec-doc: ${DYNAMIC}:4: the it name can't be computed statically (\`счёт \${n}\`) — JSDoc prose not taken`,
    ]);
  });

  it("нет исходника (отчёт с другой машины) — документация без прозы, не ошибка", () => {
    const r = doc("r.xml", billing(), "--stdout");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "### billing\n\n#### Счета\n\n<details><summary>✅ 2 теста</summary>",
    );
  });
});

describe("Пропущенный и падающий тест видны — на странице и в оглавлении", () => {
  it("пропущенный, упавший и todo помечены своим статусом", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        "tests/capabilities/billing/a.test.ts": [
          [[], "пропущен #12", "skipped"],
          [[], "падает", "failed"],
          [[], "потом", "todo"],
        ],
      }),
      "--stdout",
    );
    expect(r.stdout).toContain("- ⏭️ пропущен #12 — пропущен");
    expect(r.stdout).toContain("- ❌ падает — падает");
    expect(r.stdout).toContain("- 📝 потом — todo");
  });

  it("в оглавлении у capability — только счётчики пропущенных и падающих, общего числа тестов нет", () => {
    doc(
      "r.xml",
      junitReport(dir, {
        "tests/capabilities/billing/a.test.ts": [
          [[], "ок"],
          [[], "потом", "todo"],
          [[], "сломан", "failed"],
        ],
        "tests/capabilities/login/a.test.ts": [[[], "ок"]],
      }),
    );
    const readme = read("docs/spec/README.md");
    expect(readme).toContain(
      "- [billing](capabilities/billing.md) — 1 пропущен, 1 падает\n",
    );
    expect(readme).toContain("- [login](capabilities/login.md)\n");
  });
});

describe("Отчёты bun test и Playwright — в любом сочетании", () => {
  // сверку test-entry-points локально часто не запускают, и её отчёта нет; в CI он обязан быть — иначе тесты молча
  // выпадут
  it("отчёта нет — локально предупреждение, в CI ошибка", () => {
    writeFileSync(path.join(dir, "r.xml"), billing());
    const run = (ci: string) =>
      spawnSync(
        "bun",
        [
          path.join(SCRIPTS, "spec-doc.ts"),
          "r.xml",
          ".test-entry-points.xml",
          "--root",
          dir,
          "--stdout",
        ],
        { cwd: dir, encoding: "utf8", env: { ...process.env, CI: ci } },
      );
    const local = run("");
    expect(local.status).toBe(0);
    expect(local.stderr).toContain("no report .test-entry-points.xml");
    expect(local.stdout).toContain("выставляется за месяц");
    const ci = run("true");
    expect(ci.status).toBe(2);
    expect(ci.stderr).toContain("no report .test-entry-points.xml");
  });

  // spec-existing #908: тот же разбор пути, что был у отчёта Vitest, — теперь на JUnit bun test
  it("bun test: абсолютный путь с другой машины приводится по сегменту /tests/", () => {
    const r = doc(
      "r.xml",
      junitReport("/home/runner/work/repo/repo", {
        "tests/standards/audit/audit.test.ts": [
          [["Аудит"], "каждая мутация пишет запись"],
        ],
      }),
      "--stdout",
    );
    expect(r.stdout).toContain(
      "## Каким правилам подчиняется код\n\n### audit\n\n#### Аудит\n\n",
    );
    expect(r.stdout).not.toContain("Вне дерева");
  });

  // перед PR e2e ради сверки названий не прогоняют (#191); форма отчёта — вывод `playwright test --list --reporter=json`:
  // пути от rootDir конфига, у тестов нет результатов, статус skipped
  it("Playwright `--list` без прогона: названия e2e сверяются вместе с юнитами, не-утверждение — предупреждение", () => {
    writeTree(dir, { "tests/capabilities/billing/billing.md": "Биллинг.\n" });
    writeFileSync(path.join(dir, "r.xml"), billing());
    const list = (title: string, projectName: string) => ({
      title,
      tests: [{ projectName, results: [], status: "skipped", annotations: [] }],
    });
    const e2e = {
      title: "Вход",
      file: "capabilities/billing/billing.e2e.ts",
      specs: ["chromium", "firefox"].flatMap((p) => [
        list("через форму", p),
        list("loginForm", p),
      ]),
    };
    const report = {
      config: { rootDir: path.join(dir, "tests") },
      suites: [{ title: e2e.file, file: e2e.file, specs: [], suites: [e2e] }],
    };
    const r = doc(
      ".test-playwright.json",
      JSON.stringify(report),
      "r.xml",
      "--stdout",
      "--strict",
    );
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      "warning: the name isn't a statement in the project language (ru): «loginForm» (tests/capabilities/billing/billing.e2e.ts)",
    );
    expect(r.stdout).toContain("#### Вход");
    expect(r.stdout).toContain("- ⏭️ через форму — пропущен (2 варианта)");
    expect(r.stdout.indexOf("выставляется за месяц")).toBeLessThan(
      r.stdout.indexOf("через форму"),
    );
  });

  it("Playwright: проекты сворачиваются в одну строку, причина skip — из аннотации, худший статус побеждает", () => {
    const report = JSON.stringify({
      config: { rootDir: dir },
      suites: [
        {
          title: "tests/capabilities/login/login.e2e.ts",
          file: "tests/capabilities/login/login.e2e.ts",
          specs: [],
          suites: [
            {
              title: "Вход",
              file: "tests/capabilities/login/login.e2e.ts",
              specs: [
                {
                  title: "по паролю",
                  tests: [
                    { status: "expected", annotations: [] },
                    { status: "flaky", annotations: [] },
                  ],
                },
                {
                  title: "по SSO",
                  tests: [
                    {
                      status: "skipped",
                      annotations: [
                        { type: "skip", description: "#7 нет стенда" },
                      ],
                    },
                    {
                      status: "skipped",
                      annotations: [
                        { type: "skip", description: "#7 нет стенда" },
                      ],
                    },
                  ],
                },
                {
                  title: "с капчей",
                  tests: [
                    { status: "expected", annotations: [] },
                    { status: "unexpected", annotations: [] },
                  ],
                },
              ],
              suites: [],
            },
          ],
        },
      ],
    });
    const r = doc("pw.json", report, "--stdout");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("### login");
    expect(r.stdout).toContain("- ✅ по паролю");
    expect(r.stdout).toContain("- ⏭️ по SSO — пропущен: #7 нет стенда");
    expect(r.stdout).toContain("- ❌ с капчей — падает");
    expect(r.stdout.match(/по паролю/g)).toHaveLength(1);
  });

  it("bun test: describe — вложенные testsuite JUnit, todo и skip различаются", () => {
    const file = "tests/capabilities/probe/probe.test.ts";
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="6">
  <testsuite name="${file}" file="${file}" tests="6">
    <testcase name="верхний без describe" classname="" file="${file}" line="2" />
    <testsuite name="Внешний" file="${file}" line="3" tests="5">
      <testsuite name="Внутренний" file="${file}" line="4" tests="4">
        <testcase name="глубокий" classname="Внутренний &gt; Внешний" file="${file}" line="5" />
        <testcase name="пропущенный #12" classname="Внутренний &gt; Внешний" file="${file}" line="6">
          <skipped />
        </testcase>
        <testcase name="потом" classname="Внутренний &gt; Внешний" file="${file}" line="7">
          <skipped message="TODO" />
        </testcase>
        <testcase name="test_не питон [1]" classname="Внутренний &gt; Внешний" file="${file}" line="8">
          <failure message="x">trace</failure>
        </testcase>
      </testsuite>
      <testcase name="на первом уровне" classname="Внешний" file="${file}" line="9" />
    </testsuite>
  </testsuite>
</testsuites>`;
    const r = doc("bun.xml", xml, "--stdout");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "### probe\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ верхний без describe\n\n</details>\n\n#### Внешний\n\n" +
        "<details><summary>✅ 1 тест</summary>\n\n- ✅ на первом уровне\n\n</details>\n\n##### Внутренний\n\n" +
        "<details open><summary>❌ 4 теста, 2 пропущено, 1 падает</summary>\n\n" +
        "- ✅ глубокий\n- ⏭️ пропущенный #12 — пропущен\n- 📝 потом — todo\n- ❌ test_не питон [1] — падает\n\n</details>",
    );
    expect(r.stdout).not.toContain("Вне дерева");
  });

  // хук (beforeAll, afterAll) пропущенного describe Bun 1.4 писал отдельным testcase «(unnamed)», и spec-doc требовал
  // назвать его при зелёных тестах; Bun 1.5 такой записи не пишет — отчёт здесь от настоящего bun test
  describe("bun test: хук describe — testcase «(unnamed)» без строки", () => {
    const file = "tests/capabilities/probe/probe.test.ts";
    const junit = (cases: string) => `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test">
  <testsuite name="${file}" file="${file}">
    <testsuite name="Стек в Docker" file="${file}" line="2">
${cases}
    </testsuite>
  </testsuite>
</testsuites>`;
    beforeEach(() =>
      writeTree(dir, {
        "tests/capabilities/probe/probe.md": "Проба.\n",
        [file]: `import { afterAll, beforeAll, describe, it } from "bun:test";
describe.skipIf(true)("Стек в Docker", () => {
  beforeAll(() => {});
  it("стек поднимается", () => {});
  afterAll(() => {});
});
`,
      }),
    );

    it("пропущенный хук `(unnamed)` в отчёте JUnit bun — не тест: `spec-doc --strict` его не требует назвать и в спеку не выводит", () => {
      const run = spawnSync(
        process.execPath,
        ["test", "--reporter=junit", "--reporter-outfile=bun.xml"],
        { cwd: dir, encoding: "utf8" },
      );
      expect(run.status, run.stderr).toBe(0);
      const r = runScript("spec-doc", ["bun.xml", "--stdout", "--strict"], dir);
      expect(r.stderr).not.toContain("(unnamed)");
      expect(r.stdout).not.toContain("(unnamed)");
      expect(r.stdout).toContain(
        "<summary>⏭️ 1 тест, 1 пропущен</summary>\n\n- ⏭️ стек поднимается — пропущен\n\n</details>",
      );
      expect(r.code).toBe(0);
    });

    it("тест без имени, который выполнялся, spec-doc называет предупреждением", () => {
      const r = doc(
        "bun.xml",
        junit(`      <testcase name="(unnamed)" classname="Стек в Docker" file="${file}"><failure message="нет сети">trace</failure></testcase>
      <testcase name="стек поднимается" classname="Стек в Docker" file="${file}" line="4" />`),
        "--stdout",
        "--strict",
      );
      expect(r.stdout).toContain("- ❌ (unnamed) — падает");
      expect(r.stderr).toContain(
        `warning: the name isn't a statement in the project language (ru): «(unnamed)» (${file})`,
      );
    });
  });

  it("одинаковый тест из двух отчётов — одна строка с худшим статусом", () => {
    writeFileSync(
      path.join(dir, "a.xml"),
      junitReport(dir, {
        "tests/capabilities/billing/a.test.ts": [[[], "общий"]],
      }),
    );
    writeFileSync(
      path.join(dir, "b.xml"),
      junitReport(dir, {
        "tests/capabilities/billing/a.test.ts": [[[], "общий", "failed"]],
      }),
    );
    const r = runScript(
      "spec-doc",
      ["a.xml", "b.xml", "--root", dir, "--stdout"],
      dir,
    );
    expect(r.stdout.match(/общий/g)).toHaveLength(1);
    expect(r.stdout).toContain("- ❌ общий — падает");
  });

  it("неизвестный формат — код 2 и сообщение", () => {
    const r = doc("r.json", JSON.stringify({ foo: 1 }), "--stdout");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown report format");
  });

  // тесты проекта — bun test и Playwright (эпик #906): отчёт Vitest или Jest (testResults) — неизвестный формат
  it("`spec-doc` читает отчёты `bun test` (JUnit) и Playwright; разбор отчётов Vitest и Jest удалён вместе с их тестами", () => {
    const e2e = "tests/capabilities/billing/billing.e2e.ts";
    const playwright = {
      config: { rootDir: dir },
      suites: [
        {
          title: e2e,
          file: e2e,
          specs: [
            {
              title: "счёт открывается",
              tests: [{ status: "expected", annotations: [] }],
            },
          ],
          suites: [],
        },
      ],
    };
    writeFileSync(path.join(dir, "r.xml"), billing());
    const both = doc(
      ".test-playwright.json",
      JSON.stringify(playwright),
      "r.xml",
      "--stdout",
    );
    expect(both.code).toBe(0);
    for (const name of ["выставляется за месяц", "счёт открывается"])
      expect(both.stdout).toContain(`- ✅ ${name}`);
    const vitest = {
      testResults: [
        {
          name: path.join(dir, MAIN),
          assertionResults: [
            {
              ancestorTitles: ["Счета"],
              title: "выставляется за месяц",
              status: "passed",
            },
          ],
        },
      ],
    };
    const r = doc("r.json", JSON.stringify(vitest), "--stdout");
    expect([r.code, r.stdout]).toEqual([2, ""]);
    expect(r.stderr).toContain(
      "r.json: unknown report format (expected JUnit XML from bun test or Playwright JSON)",
    );
    // оборванный отчёт — ошибка с именем файла, а не спека без части тестов
    const torn = doc(
      "torn.xml",
      billing().replace("</testsuites>", ""),
      "--stdout",
    );
    expect([torn.code, torn.stdout]).toEqual([2, ""]);
    expect(torn.stderr).toStartWith("spec-doc: torn.xml: XML Parse error");
  });

  it("без отчётов — код 2 и подсказка", () => {
    const r = runScript("spec-doc", [], dir);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("spec-doc report.xml");
  });
});

/**
 * Соглашение видно, а не только проверено: метаданные прогона харнесса (`.spec-meta/`) дают странице стандарта код
 * примеров и долг — исключения с задачей и причиной.
 */
describe("Страница стандарта показывает примеры и исключения", () => {
  const STD = "tests/standards/no-console/no-console.test.ts";
  const meta = (...records: object[]) => ({
    ".spec-meta/1.jsonl":
      records.map((r) => JSON.stringify({ file: STD, ...r })).join("\n") + "\n",
  });

  it("пример «нельзя» и «можно» — путь и код под строкой теста", () => {
    writeTree(dir, {
      "tests/standards/no-console/no-console.md": "Домен не пишет в консоль.\n",
      ...meta(
        {
          test: "нельзя: console.log в домене",
          path: "src/domain/a.ts",
          code: "console.log(1);",
        },
        {
          test: "можно: логгер в домене",
          path: "src/domain/b.tsx",
          code: "log(1);\nlog(2);",
        },
      ),
    });
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [STD]: [
          [[], "нельзя: console.log в домене"],
          [[], "можно: логгер в домене"],
        ],
      }),
      "--stdout",
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "- ✅ нельзя: console.log в домене\n  `src/domain/a.ts`\n  ```ts\n  console.log(1);\n  ```\n",
    );
    expect(r.stdout).toContain(
      "- ✅ можно: логгер в домене\n  `src/domain/b.tsx`\n  ```tsx\n  log(1);\n  log(2);\n  ```\n",
    );
  });

  it("исключение — задача и причина под строкой теста; снятое исключение пропадает вместе с тестом", () => {
    writeTree(dir, {
      "tests/standards/no-console/no-console.md": "Домен не пишет в консоль.\n",
      ...meta(
        {
          test: "исключение: importLegacy (#12)",
          issue: 12,
          reason: "импорт старых данных — аудит в #12",
        },
        { test: "исключение: removed (#13)", issue: 13, reason: "снято" },
      ),
    });
    const r = doc(
      "r.xml",
      junitReport(dir, { [STD]: [[[], "исключение: importLegacy (#12)"]] }),
      "--stdout",
    );
    expect(r.stdout).toContain(
      "- ✅ исключение: importLegacy (#12)\n  > #12 — импорт старых данных — аудит в #12\n",
    );
    expect(r.stdout).not.toContain("снято");
  });

  it("элемент вне охвата — причина под строкой теста", () => {
    writeTree(dir, {
      "tests/standards/no-console/no-console.md": "Домен не пишет в консоль.\n",
      ...meta({
        test: "вне охвата: login",
        reason: "форма входа — аудит пишет сервис авторизации",
      }),
    });
    const r = doc(
      "r.xml",
      junitReport(dir, { [STD]: [[[], "вне охвата: login"]] }),
      "--stdout",
    );
    expect(r.stdout).toContain(
      "- ✅ вне охвата: login\n  > форма входа — аудит пишет сервис авторизации\n",
    );
  });

  it("без метаданных прогона — страница без кода примеров, не ошибка", () => {
    writeTree(dir, {
      "tests/standards/no-console/no-console.md": "Домен не пишет в консоль.\n",
    });
    const r = doc(
      "r.xml",
      junitReport(dir, { [STD]: [[[], "нельзя: console.log в домене"]] }),
      "--stdout",
      "--strict",
    );
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "- ✅ нельзя: console.log в домене\n\n</details>",
    );
  });
});

/**
 * Структура спеки — правило для всех проектов, поэтому её проверяет сама сборка документации: `--strict` в CI
 * валит PR, а без него то же видно в stderr.
 */
describe("Нарушение структуры спеки видно при сборке, --strict — код 1", () => {
  it("раздел без `<раздел>.md` — spec-doc называет файл описания, --strict — код 1", () => {
    writeTree(dir, {
      "tests/capabilities/billing/billing.md": "Биллинг.\n",
      "tests/capabilities/billing/vat.test.ts": `import { it } from "bun:test";\nit("НДС считается", () => {});\n`,
    });
    const report = junitReport(dir, {
      "tests/capabilities/billing/vat.test.ts": [[[], "НДС считается"]],
    });
    const r = doc("r.xml", report, "--stdout");
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      "no description tests/capabilities/billing/vat.md — why, the reason, the rejected options",
    );
    expect(doc("r.xml", report, "--stdout", "--strict").code).toBe(1);
    writeTree(dir, { "tests/capabilities/billing/vat.md": "НДС.\n" });
    expect(doc("r.xml", report, "--stdout", "--strict").code).toBe(0);
  });
});

/**
 * Решение — тема с разделами (эпик #685): папка `tests/<корень>/<тема>/` — тема, файлы в ней — разделы. Страница темы
 * — её описание `<тема>.md`, затем разделы по имени: у каждого заголовок, своё описание `<раздел>.md` и утверждения его
 * файлов.
 */
describe("Тема с разделами — страница на тему, разделы по имени", () => {
  const ROUTES = "tests/standards/routes";
  const topic = () => {
    writeTree(dir, {
      [`${ROUTES}/routes.md`]: "Маршруты HTTP API.\n\nВторой абзац темы.\n",
      [`${ROUTES}/permissions.md`]: "Права: каждый маршрут их проверяет.\n",
      [`${ROUTES}/naming.md`]: "Имена маршрутов.\n",
      [`${ROUTES}/permissions.test.ts`]: `import { describe, it } from "bun:test";\ndescribe("Права", () => { it("гость видит 403", () => {}); });\n`,
      [`${ROUTES}/naming.test.ts`]: `import { it } from "bun:test";\nit("имя — существительное", () => {});\n`,
    });
    return junitReport(dir, {
      [`${ROUTES}/permissions.test.ts`]: [[["Права"], "гость видит 403"]],
      [`${ROUTES}/naming.test.ts`]: [[[], "имя — существительное"]],
    });
  };

  it("страница темы начинается с её описания, затем разделы по имени — у каждого своё описание и утверждения", () => {
    const r = doc("r.xml", topic(), "--strict");
    expect(r.code).toBe(0);
    expect(read("docs/spec/standards/routes.md")).toContain(
      "# routes\n\nМаршруты HTTP API.\n\nВторой абзац темы.\n\n## naming\n\nИмена маршрутов.\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ имя — существительное\n\n</details>\n\n## permissions\n\nПрава: каждый маршрут их проверяет.\n\n### Права\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ гость видит 403\n",
    );
  });

  it("оглавление — темы с первым абзацем описания, разделы под каждой", () => {
    doc("r.xml", topic());
    expect(read("docs/spec/README.md")).toContain(
      "- [routes](standards/routes.md) — Маршруты HTTP API.\n  - [naming](standards/routes.md#naming) — Имена маршрутов.\n  - [permissions](standards/routes.md#permissions) — Права: каждый маршрут их проверяет.\n",
    );
  });
});

/**
 * `tests/lib` — фабрики и хелперы, не спека. Тест вне `capabilities/<name>`, `architecture/<name>` и
 * `standards/<name>` — без дома: это сигнал перенести, а не ошибка разбора.
 */
describe("Оглавление: что делает система, из чего состоит, каким правилам подчиняется код и что без дома", () => {
  const report = () =>
    junitReport(dir, {
      "tests/capabilities/billing/a.test.ts": [[[], "в дереве"]],
      "tests/lib/factories.test.ts": [[[], "фабрика"]],
      "src/utils/sum.test.ts": [[["sum"], "складывает"]],
      "tests/capabilities/stray.test.ts": [[[], "без папки"]],
      "tests/architecture/overview.test.ts": [[[], "без папки"]],
    });

  it("capability — в «Что делает система», правило архитектуры — в «Из чего состоит», стандарт — в «Каким правилам подчиняется код»", () => {
    doc(
      "r.xml",
      junitReport(dir, {
        [MAIN]: [[[], "x"]],
        "tests/architecture/layers/layers.test.ts": [[[], "z"]],
        "tests/standards/audit/audit.test.ts": [[[], "y"]],
      }),
    );
    expect(read("docs/spec/README.md")).toContain(
      "## Что делает система\n\n- [billing](capabilities/billing.md)\n\n## Из чего состоит\n\n- [layers](architecture/layers.md)\n\n## Каким правилам подчиняется код\n\n- [audit](standards/audit.md)\n",
    );
  });

  it("tests/lib пропускается, тесты вне дерева — в раздел «Вне дерева»", () => {
    const r = doc("r.xml", report(), "--stdout");
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("фабрика");
    expect(r.stdout).toContain("## Вне дерева");
    expect(r.stdout).toContain("- `src/utils/sum.test.ts` — 1 тест");
    expect(r.stdout).toContain("- `tests/capabilities/stray.test.ts` — 1 тест");
    expect(r.stdout).toContain(
      "- `tests/architecture/overview.test.ts` — 1 тест",
    );
    expect(r.stderr).toContain("outside the tree: 3 in 3 files");
  });

  it("--strict возвращает 1 при тестах вне дерева, без него — 0", () => {
    expect(doc("r.xml", report(), "--stdout").code).toBe(0);
    expect(doc("r.xml", report(), "--stdout", "--strict").code).toBe(1);
  });

  it("без тестов вне дерева раздела нет", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        "tests/capabilities/billing/a.test.ts": [[[], "в дереве"]],
      }),
      "--stdout",
    );
    expect(r.stdout).not.toContain("Вне дерева");
  });
});

/**
 * Маркер в первой строке отличает сгенерированный файл от рукописного: свои устаревшие файлы скрипт удаляет,
 * чужие не трогает.
 */
describe("docs/spec обновляется сам и не трогает рукописное", () => {
  it("пишет README.md и страницу на папку — capabilities/, architecture/, standards/ — с маркером", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [MAIN]: [[["Счета"], "выставляется"]],
        "tests/architecture/layers/layers.test.ts": [
          [[], "домен не импортирует инфраструктуру"],
        ],
        "tests/standards/audit/audit.test.ts": [
          [[], "каждая мутация пишет аудит"],
        ],
        "src/x.test.ts": [[[], "вне"]],
      }),
    );
    expect(r.code).toBe(0);
    const readme = read("docs/spec/README.md");
    expect(readme.startsWith("<!-- spec-doc:")).toBe(true);
    expect(readme).toContain("## Вне дерева\n\n");
    expect(readme).toContain("- `src/x.test.ts` — 1 тест");
    expect(read("docs/spec/capabilities/billing.md")).toStartWith(
      "<!-- spec-doc:",
    );
    expect(read("docs/spec/capabilities/billing.md")).toContain(
      "# billing\n\n## Счета\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ выставляется",
    );
    expect(read("docs/spec/architecture/layers.md")).toStartWith(
      "<!-- spec-doc:",
    );
    expect(read("docs/spec/architecture/layers.md")).toContain(
      "# layers\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ домен не импортирует инфраструктуру",
    );
    expect(read("docs/spec/standards/audit.md")).toContain(
      "# audit\n\n<details><summary>✅ 1 тест</summary>\n\n- ✅ каждая мутация пишет аудит",
    );
  });

  it("удаляет свой устаревший файл и не трогает чужой", () => {
    writeTree(dir, {
      "docs/spec/capabilities/old.md":
        "<!-- spec-doc: сгенерировано из названий тестов, руками не править -->\n# old\n",
      "docs/spec/capabilities/manual.md": "# рукописный\n",
    });
    const r = doc(
      "r.xml",
      junitReport(dir, { "tests/capabilities/billing/a.test.ts": [[[], "x"]] }),
    );
    expect(r.code).toBe(0);
    expect(existsSync(path.join(dir, "docs/spec/capabilities/old.md"))).toBe(
      false,
    );
    expect(existsSync(path.join(dir, "docs/spec/capabilities/manual.md"))).toBe(
      true,
    );
    expect(r.stderr).toContain("deleted stale");
  });

  it("--out задаёт каталог", () => {
    doc(
      "r.xml",
      junitReport(dir, { "tests/capabilities/billing/a.test.ts": [[[], "x"]] }),
      "--out",
      "spec-out",
    );
    expect(existsSync(path.join(dir, "spec-out/README.md"))).toBe(true);
  });
});

/** Название теста — текст, а не разметка: его куски не должны пропадать при показе на GitHub. */
describe("Названия — текст, а не разметка", () => {
  it("`<` вне code span экранируется — `<type>` и `<!-- … -->` не пропадают как HTML, в code span — как есть", () => {
    const r = doc(
      "r.xml",
      junitReport(dir, {
        "tests/capabilities/actuals/a.test.ts": [
          [
            ["<type>/N-slug"],
            "маркер <!-- est {…} --> читается, `<x>` — как есть",
          ],
        ],
      }),
      "--stdout",
    );
    expect(r.stdout).toContain("#### \\<type>/N-slug\n");
    expect(r.stdout).toContain(
      "- ✅ маркер \\<!-- est {…} --> читается, `<x>` — как есть\n",
    );
  });
});

/**
 * Документацию читают люди проекта — она на его языке (`language` в `.agents/elves.json`): заголовки, разделы,
 * счётчики и пометки тестов.
 */
describe("Документация — на языке проекта", () => {
  it("проект без манифеста — на en: оглавление, разделы, счётчики и пометки тестов по-английски", () => {
    rmSync(path.join(dir, ".agents"), { recursive: true });
    const r = doc(
      "r.xml",
      junitReport(dir, {
        [MAIN]: [
          [["Invoices"], "an invoice is issued for a month"],
          [["Invoices"], "an invoice in a foreign currency", "skipped"],
          [["Invoices"], "an invoice with VAT", "failed"],
          [["Invoices"], "a draft is deleted", "todo"],
        ],
        "src/sum.test.ts": [[[], "adds numbers"]],
      }),
    );
    expect(r.code).toBe(0);
    expect(read("docs/spec/README.md")).toBe(
      [
        "<!-- spec-doc: generated from test names, don't edit by hand -->",
        "# Specification",
        "",
        "Generated from the `tests/` tree, test names and their JSDoc (the `spec` skill, `spec-doc`). Don't edit by hand: edit the tests.",
        "",
        "## What the system does",
        "",
        "- [billing](capabilities/billing.md) — 2 skipped, 1 failing",
        "",
        "## Which rules the code obeys",
        "",
        "— none.",
        "",
        "## Outside the tree",
        "",
        "Tests without a home in `tests/capabilities/<name>`, `tests/architecture/<name>` and `tests/standards/<name>` — move them:",
        "",
        "- `src/sum.test.ts` — 1 test",
        "",
      ].join("\n"),
    );
    expect(read("docs/spec/capabilities/billing.md")).toContain(
      "## Invoices\n\n<details open><summary>❌ 4 tests, 2 skipped, 1 failing</summary>\n\n" +
        "- ✅ an invoice is issued for a month\n- ⏭️ an invoice in a foreign currency — skipped\n- ❌ an invoice with VAT — failing\n- 📝 a draft is deleted — todo\n",
    );
  });

  it("свой файл прошлого языка spec-doc узнаёт по шапке и удаляет, чужой не трогает", () => {
    rmSync(path.join(dir, ".agents"), { recursive: true });
    writeTree(dir, {
      "docs/spec/capabilities/old.md":
        "<!-- spec-doc: сгенерировано из названий тестов, руками не править -->\n# old\n",
      "docs/spec/capabilities/manual.md": "# handwritten\n",
    });
    const r = doc("r.xml", billing());
    expect(r.code).toBe(0);
    expect(existsSync(path.join(dir, "docs/spec/capabilities/old.md"))).toBe(
      false,
    );
    expect(existsSync(path.join(dir, "docs/spec/capabilities/manual.md"))).toBe(
      true,
    );
    expect(read("docs/spec/capabilities/billing.md")).toStartWith(
      "<!-- spec-doc: generated from test names, don't edit by hand -->\n# billing\n",
    );
  });
});

/**
 * Страницы флоу собирает, но никуда не выкладывает (#960): ветку `spec` читали раз в полмесяца, а держали её скрипт
 * с повторами пуша, job с токеном записи и второй вариант CI для проекта без прогона `main`. `docs/spec` — артефакт
 * прогона; сайт, ветка или ничего — шаг проекта после него.
 */
describe("Страницы собираются и отдаются артефактом прогона — публикации во флоу нет", () => {
  it("Скрипта `spec-publish` нет — ни в `skills/spec/scripts`, ни в командах `elves`; `spec-doc` собирает `docs/spec` как раньше", () => {
    expect(existsSync(path.join(SCRIPTS, "spec-publish.ts"))).toBe(false);
    const sb = sandbox();
    try {
      const gone = elves(sb, ["spec-publish", "--check"]);
      expect([gone.code, gone.stdout]).toEqual([2, ""]);
      expect(gone.stderr).toStartWith("unknown command: spec-publish\n");
      expect(gone.stderr.split("\n").slice(1).join("\n")).not.toContain(
        "spec-publish",
      );
      // сборка — та же команда пакета, что зовут `spec:doc` проекта и job `spec`
      writeFileSync(path.join(dir, "r.xml"), billing());
      const built = elves(
        sb,
        ["spec-doc", "r.xml", "--root", dir, "--strict"],
        { cwd: dir },
      );
      expect(built.code).toBe(1); // у темы нет описания — проверка дерева работает
      expect(built.stderr).toContain("billing");
    } finally {
      sb.cleanup();
    }
    expect(read("docs/spec/README.md")).toStartWith("<!-- spec-doc:");
    expect(read("docs/spec/capabilities/billing.md")).toContain(
      "# billing\n\n## Счета\n\n<details><summary>✅ 2 теста</summary>\n\n- ✅ выставляется за месяц\n- ✅ черновик удаляется\n",
    );
  });

  it("`ci.md` не описывает публикацию: основной фрагмент — проверки PR и `docs/spec` артефактом прогона; что с ним делать дальше, решает проект", () => {
    const FILE = "skills/spec/ci.md";
    const text = readFragmentFile(FILE);
    type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
    type Job = { permissions?: Record<string, string>; steps?: Step[] } | null;
    type Workflow = {
      permissions?: Record<string, string>;
      jobs?: Record<string, Job>;
    };
    const workflows = documentsOf(FILE, text)
      .map((d) => Bun.YAML.parse(d.text) as Workflow | null)
      .filter(
        (w): w is Workflow =>
          !!w && typeof w === "object" && !Array.isArray(w) && "jobs" in w,
      );
    // основной фрагмент — первый workflow справочника: проверки и сборка страниц; job публикации нет ни в одном
    const main = workflows[0]!;
    expect(Object.keys(main.jobs!)).toEqual([
      "standards",
      "unit",
      "e2e",
      "spec",
      "spec-diff",
    ]);
    expect(workflows.flatMap((w) => Object.keys(w.jobs!))).not.toContain(
      "spec-publish",
    );
    const steps = main.jobs!.spec!.steps!;
    const build = steps.findIndex((s) => s.run === "bun run spec:doc");
    expect(steps[build + 1]).toEqual({
      uses: "actions/upload-artifact@v7",
      with: { name: "docs-spec", path: "docs/spec/", "retention-days": 1 },
    });
    // писать в репозиторий не может ни одна job ни одного фрагмента: токен записи был только у публикации
    const granted = workflows
      .flatMap((w) => [
        w.permissions,
        ...Object.values(w.jobs!).map((j) => j?.permissions),
      ])
      .flatMap((p) => Object.values(p ?? {}));
    expect([...new Set(granted)]).toEqual(["read"]);
    const everyYaml = documentsOf(FILE, text)
      .map((d) => d.text)
      .join("\n");
    expect(everyYaml).not.toMatch(
      /contents:\s*write|git push|spec-publish|ci-last-green --tree/,
    );
    // справочник называет следующий шаг делом проекта и не называет ни ветки, ни скрипта публикации
    expect(text.replace(/\s+/g, " ")).toContain(
      "what happens to them next — a site, a branch, nothing — is the project's own step",
    );
    expect(text).not.toMatch(
      /spec-publish|`spec` branch|origin\/spec|Publishing the documentation/,
    );
  });

  it("`SKILL.md`, `reference.md` и `canon.md` скилла `spec` называют источником спеки дерево `tests/` и собранный `docs/spec`, без ветки `spec`", () => {
    const skill = (name: string) => readFragmentFile(`skills/spec/${name}`);
    expect(skill("SKILL.md").replace(/ +/g, " ")).toContain(
      "| Read a project's spec | the `tests/` tree: `<topic>.md`, `<section>.md` and the test names; as pages — `docs/spec`, which `spec-doc` builds from a run's reports",
    );
    expect(skill("canon.md").replace(/\s+/g, " ")).toContain(
      "`docs/spec` isn't committed: the spec is read in the `tests/` tree, the pages are built from a run's reports",
    );
    expect(skill("reference.md")).toContain(
      "## `docs/spec` — built, not committed, not published\n",
    );
    const stale =
      /spec-publish|`spec` branch|origin\/spec|tests\.json|--spec-branch|ci-last-green --tree/;
    expect(
      ["SKILL.md", "reference.md", "canon.md", "checks.md", "ci.md"].filter(
        (name) => stale.test(skill(name)),
      ),
    ).toEqual([]);
  });
});
