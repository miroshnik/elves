import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { testFileIn } from "../../../skills/spec/scripts/harness.ts";
import {
  runScript,
  SCRIPTS,
  setLanguage,
  tmpDir,
  writeTree,
} from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

let dir: string;
let cleanup: () => void;
// проект на ru: тесты файла ждут русские названия, без манифеста проект — en
beforeEach(() => {
  ({ dir, cleanup } = tmpDir());
  setLanguage(dir, "ru");
});
afterEach(() => cleanup());

const line = (id: string, test: string | null) =>
  JSON.stringify({ id, test }) + "\n";
const claims = (...args: string[]) =>
  runScript("test-entry-points", ["--entries", "entries.json", ...args], dir);
const report = () =>
  readFileSync(path.join(dir, ".test-entry-points.xml"), "utf8");
const passed = (xml: string, name: string) =>
  new RegExp(`name="${name}"[^>]*/>`).test(xml);
const failed = (xml: string, name: string) =>
  new RegExp(`name="${name}"[^>]*>\\s*<failure`).test(xml);
/** Записи журналов `.test-journal/*.jsonl` проекта теста. */
const journalRecords = () =>
  readdirSync(path.join(dir, ".test-journal"))
    .filter((f) => f.endsWith(".jsonl"))
    .flatMap((f) =>
      readFileSync(path.join(dir, ".test-journal", f), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: string; test: string }),
    );

describe("Каждая точка входа вызывается хотя бы одним тестом capability — по журналу, а не по покрытию", () => {
  it("вызов из теста записывается в журнал вместе с файлом теста, из которого он пришёл", () => {
    writeTree(dir, {
      "tests/capabilities/billing/billing.test.ts": `import { it } from "bun:test";
import { journal } from ${JSON.stringify(path.join(SCRIPTS, "harness.ts"))};
const createInvoice = () => { journal("POST /invoices"); return 1; };
it("счёт создаётся", () => { createInvoice(); });
`,
    });
    const r = spawnSync("bun", ["test"], { cwd: dir, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(journalRecords()).toEqual([
      {
        id: "POST /invoices",
        test: "tests/capabilities/billing/billing.test.ts",
      },
    ]);
  });

  // Покрытие говорит «строка выполнилась», а не «её вызвал тест capability»: вызов из теста стандарта или из
  // хелпера вне тестов заявленным поведением не считается
  // V8 (Node, Playwright) пишет анонимную async-функцию теста после await кадром `at async <путь>` — без имени и скобок
  // spec-existing #1017: раздел переименован вместе с командой, а разбор кадра стека в харнессе прежний
  it("вызов после await в анонимной async-функции теста — файл теста из кадра «at async»", () => {
    const stack = [
      "Error",
      "    at journal (/repo/.agents/skills/spec/scripts/harness.ts:470:5)",
      "    at createInvoice (/repo/src/helpers/api.ts:12:3)",
      "    at async /repo/tests/capabilities/billing/billing.test.ts:8:5",
    ].join("\n");
    expect(testFileIn(stack, "/repo")).toBe(
      "tests/capabilities/billing/billing.test.ts",
    );
    expect(
      testFileIn(
        stack.replace("at async /repo", "at async file:///repo"),
        "/repo",
      ),
    ).toBe("tests/capabilities/billing/billing.test.ts");
  });

  it("точка входа без вызова из теста capability — упавший тест сверки и код 1; вызов из теста стандарта не засчитан", () => {
    writeTree(dir, {
      "entries.json": JSON.stringify([
        "POST /invoices",
        "GET /reports",
        "job:cleanup",
      ]),
      ".test-journal/1.jsonl":
        line("POST /invoices", "tests/capabilities/billing/billing.test.ts") +
        line("GET /reports", "tests/standards/audit/audit.test.ts"),
    });
    const r = claims();
    expect(r.code).toBe(1);
    const xml = report();
    expect(passed(xml, "POST /invoices вызывается тестом capability")).toBe(
      true,
    );
    expect(failed(xml, "GET /reports вызывается тестом capability")).toBe(true);
    expect(failed(xml, "job:cleanup вызывается тестом capability")).toBe(true);
    expect(r.stderr).toContain("not called by capability tests: 2");
  });

  it("журналы шардов складываются: вызов в любом шарде засчитан", () => {
    writeTree(dir, {
      "entries.json": JSON.stringify(["POST /invoices", "GET /reports"]),
      ".test-journal/shard-1.jsonl": line(
        "POST /invoices",
        "tests/capabilities/billing/billing.test.ts",
      ),
      ".test-journal/shard-2.jsonl": line(
        "GET /reports",
        "tests/capabilities/reports/reports.e2e.ts",
      ),
    });
    expect(claims().code).toBe(0);
  });

  it("реестр — модуль проекта: default — массив или функция, которая его возвращает", () => {
    writeTree(dir, {
      "entries.ts": 'export default async () => ["POST /invoices"];\n',
      ".test-journal/1.jsonl": line(
        "POST /invoices",
        "tests/capabilities/billing/billing.test.ts",
      ),
    });
    const r = runScript("test-entry-points", ["--entries", "entries.ts"], dir);
    expect(r.code).toBe(0);
  });

  it("пустой реестр — упавший тест: выборка точек входа ошибочна", () => {
    writeTree(dir, { "entries.json": "[]", ".test-journal/1.jsonl": "" });
    expect(claims().code).toBe(1);
    expect(failed(report(), "реестр «точки входа» не пуст")).toBe(true);
  });

  // два обработчика с одним id склеились бы в одну точку: вызов покрытого засчитался бы и непокрытому
  it("id, повторённый в реестре, — упавший тест: непокрытая точка не прячется за покрытой с тем же id", () => {
    writeTree(dir, {
      "entries.json": JSON.stringify([
        "GET /items",
        "POST /invoices",
        "GET /items",
      ]),
      ".test-journal/1.jsonl":
        line("GET /items", "tests/capabilities/items/items.test.ts") +
        line("POST /invoices", "tests/capabilities/billing/billing.test.ts"),
    });
    const r = claims();
    expect(r.code).toBe(1);
    const xml = report();
    expect(failed(xml, "id точек входа в реестре не повторяются")).toBe(true);
    expect(xml).toContain("an id repeats in the registry: GET /items ×2");
  });

  // разошедшийся формат («GET /reports/42» против «GET /reports/:id») иначе виден только косвенно — «не вызывается»
  it("id из журнала, которого нет в реестре, — упавший тест: формат id журнала разошёлся с реестром или реестр неполон", () => {
    writeTree(dir, {
      "entries.json": JSON.stringify(["POST /invoices", "GET /reports/:id"]),
      ".test-journal/1.jsonl":
        line("POST /invoices", "tests/capabilities/billing/billing.test.ts") +
        line("GET /reports/42", "tests/capabilities/reports/reports.test.ts"),
    });
    const r = claims();
    expect(r.code).toBe(1);
    const xml = report();
    expect(failed(xml, "id из журнала есть в реестре")).toBe(true);
    expect(xml).toContain(
      "ids from the log are not in the registry: GET /reports/42 (calls: tests/capabilities/reports/reports.test.ts)",
    );
    expect(failed(xml, "GET /reports/:id вызывается тестом capability")).toBe(
      true,
    );
  });
});

describe("Журнал — только текущего прогона: прежние прогоны не засчитываются", () => {
  // локально журналы копятся от прогона к прогону: удалённый тест продолжал бы «вызывать» точку входа
  it("resetJournal в начале прогона стирает журналы своего каталога; журнал другого раннера в соседнем подкаталоге цел, test-entry-points складывает подкаталоги", () => {
    writeTree(dir, {
      "bunfig.toml": '[test]\npreload = ["./tests/setup.ts"]\n',
      "tests/setup.ts": `import { resetJournal } from ${JSON.stringify(path.join(SCRIPTS, "harness.ts"))};\nresetJournal();\n`,
      "tests/capabilities/billing/billing.test.ts": `import { it } from "bun:test";
import { journal } from ${JSON.stringify(path.join(SCRIPTS, "harness.ts"))};
it("счёт создаётся", () => { journal("POST /invoices"); });
`,
      "entries.json": JSON.stringify(["POST /invoices", "GET /reports"]),
      ".test-journal/unit/old.jsonl": line(
        "GET /removed",
        "tests/capabilities/old/old.test.ts",
      ),
      ".test-journal/e2e/1.jsonl": line(
        "GET /reports",
        "tests/capabilities/reports/reports.e2e.ts",
      ),
    });
    const r = spawnSync("bun", ["test"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, TEST_JOURNAL: ".test-journal/unit" },
    });
    expect(r.status).toBe(0);
    expect(readdirSync(path.join(dir, ".test-journal/unit"))).not.toContain(
      "old.jsonl",
    );
    expect(readdirSync(path.join(dir, ".test-journal/e2e"))).toEqual([
      "1.jsonl",
    ]);
    const c = claims();
    expect(c.stderr).not.toContain("GET /removed");
    expect(c.code).toBe(0);
  });

  // под --parallel preload идёт перед каждым файлом в каждом воркере: сброс на каждом стёр бы журналы файлов до него
  it("`resetJournal()` в preload под `bun test --parallel` стирает журнал один раз за прогон: записи всех файлов прогона — в `.test-journal/`, записи прошлого прогона — нет", () => {
    const harness = JSON.stringify(path.join(SCRIPTS, "harness.ts"));
    const files: Record<string, string> = {
      "bunfig.toml": '[test]\npreload = ["./tests/setup.ts"]\n',
      "tests/setup.ts": `import { resetJournal } from ${harness};\nresetJournal();\n`,
      ".test-journal/old.jsonl": line(
        "GET /removed",
        "tests/capabilities/old/old.test.ts",
      ),
    };
    for (let i = 1; i <= 6; i++) {
      files[`tests/capabilities/f${i}/f${i}.test.ts`] =
        `import { it } from "bun:test";
import { journal } from ${harness};
it("точка вызвана", () => { journal("GET /f${i}"); });
`;
    }
    writeTree(dir, files);
    const run = () => {
      const r = spawnSync("bun", ["test", "--parallel=2"], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(r.status).toBe(0);
      return journalRecords()
        .map((rec) => rec.id)
        .sort();
    };
    expect(run()).toEqual([
      "GET /f1",
      "GET /f2",
      "GET /f3",
      "GET /f4",
      "GET /f5",
      "GET /f6",
    ]);
    rmSync(path.join(dir, "tests/capabilities/f6"), { recursive: true });
    expect(run()).toEqual([
      "GET /f1",
      "GET /f2",
      "GET /f3",
      "GET /f4",
      "GET /f5",
    ]);
  });
});

describe("Точка входа без теста — исключение с задачей, пока тест не появился", () => {
  it("исключение на точку без теста — зелёное; точка, у которой тест появился, — «remove the exception»", () => {
    const EXC = "tests/standards/entry-points/exceptions";
    writeTree(dir, {
      "entries.json": JSON.stringify([
        "POST /invoices",
        "job:cleanup",
        "GET /reports",
      ]),
      [`${EXC}/job-cleanup.json`]: JSON.stringify({
        item: "job:cleanup",
        issue: 12,
        reason: "тест очистки — в #12",
      }),
      [`${EXC}/POST-invoices.json`]: JSON.stringify({
        item: "POST /invoices",
        issue: 13,
        reason: "было",
      }),
      ".test-journal/1.jsonl":
        line("POST /invoices", "tests/capabilities/billing/billing.test.ts") +
        line("GET /reports", "tests/capabilities/reports/reports.test.ts"),
    });
    const r = claims("--exceptions", EXC);
    expect(r.code).toBe(1);
    const xml = report();
    expect(passed(xml, "исключение: job:cleanup \\(#12\\)")).toBe(true);
    expect(failed(xml, "исключение: POST /invoices \\(#13\\)")).toBe(true);
    expect(xml).toContain(
      `POST /invoices is already called by a capability test — remove the exception: delete ${EXC}/POST-invoices.json (#13)`,
    );
  });
});

describe("Сверка попадает в спеку как стандарт", () => {
  it("отчёт — JUnit в папке стандарта tests/standards/entry-points: spec-doc показывает его с описанием entry-points.md", () => {
    writeTree(dir, {
      "entries.json": JSON.stringify(["POST /invoices"]),
      ".test-journal/1.jsonl": line(
        "POST /invoices",
        "tests/capabilities/billing/billing.test.ts",
      ),
      "tests/standards/entry-points/entry-points.md":
        "Каждая точка входа вызывается тестом capability.\n",
    });
    expect(claims().code).toBe(0);
    const doc = runScript(
      "spec-doc",
      [".test-entry-points.xml", "--root", dir, "--stdout"],
      dir,
    );
    expect(doc.code).toBe(0);
    expect(doc.stdout).toContain(
      "### entry-points\n\nКаждая точка входа вызывается тестом capability.\n\n#### Каждая точка входа вызывается хотя бы одним тестом capability",
    );
    expect(doc.stdout).toContain(
      "- ✅ POST /invoices вызывается тестом capability",
    );
  });

  // тема с разделами (#685): сверка — раздел темы, её описание — `<раздел>.md`, а не `<папка>.md`
  it("с --section отчёт — раздел темы: spec-doc показывает его под темой с описанием `<раздел>.md`", () => {
    writeTree(dir, {
      "entries.json": JSON.stringify(["POST /invoices"]),
      ".test-journal/1.jsonl": line(
        "POST /invoices",
        "tests/capabilities/billing/billing.test.ts",
      ),
      "tests/standards/routes/routes.md": "Маршруты.\n",
      "tests/standards/routes/entry-points.md":
        "Каждый маршрут вызывается тестом capability.\n",
    });
    expect(
      claims(
        "--standard",
        "tests/standards/routes",
        "--section",
        "entry-points",
      ).code,
    ).toBe(0);
    expect(report()).toContain(
      'file="tests/standards/routes/entry-points.test.ts"',
    );
    const doc = runScript(
      "spec-doc",
      [".test-entry-points.xml", "--root", dir, "--stdout"],
      dir,
    );
    expect(doc.stdout).toContain(
      "### routes\n\nМаршруты.\n\n#### entry-points\n\nКаждый маршрут вызывается тестом capability.\n\n##### Каждая точка входа",
    );
  });

  // после перегруппировки (#751) проект переносит реестр в тему, а прежний путь по умолчанию зашит в скрипте:
  // spec-doc --strict краснел бы на «no description tests/standards/entry-points/entry-points.md»
  it("test-entry-points с --entries tests/standards/<тема>/<раздел>.entries.ts пишет отчёт под tests/standards/<тема>/<раздел>.test.ts", () => {
    writeTree(dir, {
      "tests/standards/routes/entry-points.entries.ts":
        'export default ["POST /invoices"];\n',
      ".test-journal/1.jsonl": line(
        "POST /invoices",
        "tests/capabilities/billing/billing.test.ts",
      ),
    });
    expect(
      runScript(
        "test-entry-points",
        ["--entries", "tests/standards/routes/entry-points.entries.ts"],
        dir,
      ).code,
    ).toBe(0);
    expect(report()).toContain(
      'file="tests/standards/routes/entry-points.test.ts"',
    );
    expect(
      runScript(
        "test-entry-points",
        [
          "--entries",
          path.join(dir, "tests/standards/routes/entry-points.entries.ts"),
        ],
        dir,
      ).code,
    ).toBe(0);
    expect(report()).toContain(
      'file="tests/standards/routes/entry-points.test.ts"',
    );
    // явные флаги сильнее пути реестра
    expect(
      runScript(
        "test-entry-points",
        [
          "--entries",
          "tests/standards/routes/entry-points.entries.ts",
          "--standard",
          "tests/standards/api",
          "--section",
          "calls",
        ],
        dir,
      ).code,
    ).toBe(0);
    expect(report()).toContain('file="tests/standards/api/calls.test.ts"');
  });

  // названия сверки попадают в спеку проекта, как названия харнесса: язык — проекта, а не Elves
  it("названия тестов сверки — на языке проекта: в проекте на en — по-английски", () => {
    setLanguage(dir, "en");
    const EXC = "tests/standards/entry-points/exceptions";
    writeTree(dir, {
      "entries.json": JSON.stringify(["POST /invoices", "job:cleanup"]),
      [`${EXC}/job-cleanup.json`]: JSON.stringify({
        item: "job:cleanup",
        issue: 12,
        reason: "cleanup test in #12",
      }),
      ".test-journal/1.jsonl": line(
        "POST /invoices",
        "tests/capabilities/billing/billing.test.ts",
      ),
    });
    expect(claims("--exceptions", EXC).code).toBe(0);
    const xml = report();
    expect(xml).toContain(
      '<testsuite name="Every entry point is called by at least one capability test"',
    );
    for (const name of [
      "registry «entry points» is not empty",
      "entry-point ids do not repeat in the registry",
      "POST /invoices is called by a capability test",
      "ids from the log are in the registry",
      "exception: job:cleanup \\(#12\\)",
    ]) {
      expect(passed(xml, name)).toBe(true);
    }
  });

  it("нет журнала — код 2 и подсказка, откуда он берётся", () => {
    writeFileSync(path.join(dir, "entries.json"), "[]");
    const r = claims();
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("journal");
  });
});
