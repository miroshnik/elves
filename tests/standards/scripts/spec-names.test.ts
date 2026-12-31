import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { markdownLines } from "../../../skills/github/scripts/markdown.ts";
import { invariant } from "../../../skills/spec/scripts/harness.ts";
import { clis } from "../../lib/cli.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** Имена со `spec` и то, что они читают или строят. */
const SPEC: Record<string, string> = {
  "spec-doc": "строит страницы спеки из отчётов раннеров и дерева `tests/`",
  "spec-diff": "сравнивает названия тестов ветки и базы",
  "spec:doc": "строит страницы спеки из отчёта прогона",
  "spec:diff": "сравнивает названия тестов ветки и базы",
};

/** Имя команды или скрипта и файл, где оно стоит. */
interface Named {
  name: string;
  file: string;
}

const pkg = JSON.parse(read("package.json")) as {
  scripts: Record<string, string>;
};
const CI_DOC = "skills/spec/ci.md";
/** Скрипты `package.json` проекта из фрагмента `ci.md`: строка кода `"<имя>": "<команда>"`. */
const projectScripts = markdownLines(read(CI_DOC)).flatMap(
  ({ kind, text }) =>
    (kind === "code" && /^\s*"([^"]+)": "/.exec(text)?.[1]) || [],
);

const NAMES: Named[] = [
  ...clis().map(({ name, file }) => ({ name, file })),
  ...Object.keys(pkg.scripts).map((name) => ({ name, file: "package.json" })),
  ...projectScripts.map((name) => ({ name, file: CI_DOC })),
];

describe("Команда или скрипт с «spec» в имени только читает или строит спеку", () => {
  invariant(it, {
    registry: "команды и скрипты со spec в имени",
    items: NAMES.filter((n) => n.name.includes("spec")),
    key: (n) => `${n.name} (${n.file})`,
    name: (n) =>
      `\`${n.name}\` в \`${n.file}\` — ${SPEC[n.name] ?? "в списке тех, что читают или строят спеку"}`,
    check: (n) => {
      if (!Object.hasOwn(SPEC, n.name))
        throw new Error(
          `${n.file}: «${n.name}» — в списке SPEC его нет: что запускает или проверяет тесты, называется test; читает или строит спеку — допиши строку`,
        );
    },
    violator: {
      name: "скрипт стандартов `test:spec`",
      item: { name: "test:spec", file: "package.json" },
    },
    includes: [
      "spec-doc (skills/spec/scripts/spec-doc.ts)",
      "spec:doc (package.json)",
      `spec:diff (${CI_DOC})`,
    ],
  });

  // spec-existing #1017: имена списка — те, что остались прежними, на базе они тоже есть
  it("строка списка — имя, которое есть: команда или скрипт убраны — убрана и строка", () => {
    const names = new Set(NAMES.map((n) => n.name));
    expect(Object.keys(SPEC).filter((name) => !names.has(name))).toEqual([]);
  });
});

/** Прежде один шаг `bun run spec:doc` гонял все тесты и строил страницы: красный тест выглядел сломанной документацией. */
it("шаг CI, который запускает тесты, называется Tests, а сборка страниц спеки — отдельный шаг", () => {
  const { jobs } = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
    jobs: { tests: { steps: { name?: string; run?: string }[] } };
  };
  // команда шага — со скриптом package.json, который он зовёт
  const steps = jobs.tests.steps.map(({ name, run = "" }) => ({
    name,
    does: run.replace(
      /\bbun run ([\w:-]+)/g,
      (call, script: string) => pkg.scripts[script] ?? call,
    ),
  }));
  const named = (what: RegExp) =>
    steps.filter((s) => what.test(s.does)).map((s) => s.name);
  expect(named(/\bbun test\b/)).toEqual(["Tests"]);
  expect(named(/\bspec-doc\.ts\b/)).toEqual(["Spec docs"]);
  expect(steps.map((s) => s.name).filter((n) => n && n !== "zsh")).toEqual([
    "Lint",
    "Format",
    "Types",
    "Restore test timings",
    "Tests",
    "Save test timings",
    "Spec docs",
    "Spec diff",
  ]);
});
