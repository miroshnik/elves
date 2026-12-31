import { spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import { sleepsOf } from "../../../skills/github/scripts/sleep.ts";
import {
  detailsOf,
  summaryOf,
  verdict,
} from "../../../skills/spec/scripts/precommit.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import {
  gitRepo,
  runScript,
  SCRIPTS,
  tmpDir,
  writeTree,
} from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

let dir: string;
let cleanup: () => void;
beforeEach(() => {
  ({ dir, cleanup } = tmpDir());
  gitRepo(dir);
});
afterEach(() => cleanup());

/** Сводка `bun test`, как он её печатает в конце прогона. */
const BUN_SUMMARY = (pass: number, fail: number) =>
  `printf ' ${pass} pass\\n ${fail} fail\\nRan ${pass + fail} tests across 1 file.\\n'`;

/** Проект на Bun с этими скриптами package.json. */
function project(scripts: Record<string, string>) {
  writeTree(dir, {
    "package.json": JSON.stringify({
      name: "app",
      packageManager: "bun@1.5.0",
      scripts,
    }),
  });
}

/** Ждёт файл другой проверки до 5 с: обе проверки идут разом — дождутся друг друга, по очереди — первая упадёт. */
const meet = (mine: string, other: string) =>
  `touch ${mine}; i=0; while [ ! -f ${other} ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done; [ -f ${other} ]`;

describe("Проверки перед коммитом — одним вызовом со сводкой по каждой", () => {
  it("проверки перед коммитом идут одним вызовом и печатают сводку по каждой", () => {
    project({
      lint: meet("lint.started", "typecheck.started"),
      typecheck: meet("typecheck.started", "lint.started"),
      "test:standards": BUN_SUMMARY(7, 0),
      test: `${BUN_SUMMARY(3, 0)}; echo >args.txt`,
      build: "echo build >build.txt",
    });
    const r = runScript("precommit", [], dir);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const lines = r.stdout.trim().split("\n");
    expect(
      lines
        .filter((l) => l.startsWith("✅"))
        .map((l) => l.split(" — ")[0])
        .sort(),
    ).toEqual([
      "✅ lint",
      "✅ test --changed=origin/main",
      "✅ test:standards",
      "✅ typecheck",
    ]);
    expect(r.stdout).toContain("✅ test:standards — 7 passed");
    expect(r.stdout).toContain("✅ test --changed=origin/main — 3 passed");
    expect(lines.at(-1)).toBe("precommit: all 4 green");
    // аргумент затронутого дошёл до скрипта test; build — не проверка перед коммитом
    expect(readFileSync(`${dir}/args.txt`, "utf8").trim()).toBe(
      "--changed=origin/main",
    );
    expect(() => readFileSync(`${dir}/build.txt`)).toThrow();
  });

  it("--base — база затронутых тестов: ветка пачки вместо origin/main", () => {
    project({ test: `${BUN_SUMMARY(1, 0)}; echo >args.txt` });
    const r = runScript(
      "precommit",
      ["--base", "origin/batch/2026-01-02-1"],
      dir,
    );
    expect(r.code).toBe(0);
    expect(readFileSync(`${dir}/args.txt`, "utf8").trim()).toBe(
      "--changed=origin/batch/2026-01-02-1",
    );
  });

  it("скрипта нет в package.json — строка ○, а не провал", () => {
    project({ typecheck: "true" });
    const r = runScript("precommit", [], dir);
    expect(r.code).toBe(0);
    for (const s of ["lint", "test:standards", "test"])
      expect(r.stdout).toContain(`○ ${s} — no such script in package.json`);
    expect(r.stdout).toContain("✅ typecheck — ok");
  });

  it("упавшая проверка печатает подробности только о себе", () => {
    project({
      lint: "echo 'lint: all fine, a long report'",
      typecheck: "echo 'src/a.ts(3,1): error TS2322: wrong type'; exit 2",
      "test:standards": `echo '(pass) a standard holds'; ${BUN_SUMMARY(5, 0)}`,
      test: `echo '(pass) a test that passed'; echo 'error: expect(received).toBe(expected)'; echo '(fail) the broken test'; ${BUN_SUMMARY(4, 1)}`,
    });
    const r = runScript("precommit", [], dir);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("❌ typecheck — code 2");
    expect(r.stdout).toContain(
      "❌ test --changed=origin/main — 1 failed, 4 passed",
    );
    expect(r.stdout).toContain("✅ lint — ok");
    expect(r.stdout).toContain("error TS2322: wrong type");
    expect(r.stdout).toContain("(fail) the broken test");
    // зелёных проверок и прошедших тестов в подробностях нет
    expect(r.stdout).not.toContain("a long report");
    expect(r.stdout).not.toContain("a standard holds");
    expect(r.stdout).not.toContain("a test that passed");
    expect(r.stdout.trim().split("\n").at(-1)).toBe(
      "precommit: 2 of 4 failed — typecheck, test",
    );
    // весь вывод упавшей — файлом
    const file = /the whole output: (\S+test\.log)/.exec(r.stdout)?.[1];
    expect(file).toBeDefined();
    expect(readFileSync(file!, "utf8")).toContain("a test that passed");
  });

  it("результат проверки берётся по сводке раннера, а не по коду выхода обёртки", () => {
    project({
      // обёртка потеряла код: `bun test | tail` без pipefail — 0 при упавшем тесте
      test: `${BUN_SUMMARY(2, 1)}; true`,
      // прогон оборвался до сводки, а обёртка вернула 0
      "test:standards": "echo 'tests/a.test.ts:'; exit 0",
    });
    const r = runScript("precommit", [], dir);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(
      "❌ test --changed=origin/main — 1 failed, 2 passed (code 0 — the summary decides)",
    );
    expect(r.stdout).toContain(
      "❌ test:standards — no runner summary — the run didn't finish (code 0)",
    );
  });

  // граф импортов `--changed` не видит теста, который читает файл с диска (#929): его ведёт имя файла в тексте теста
  it("Правка файла, который тест читает во время выполнения, запускает этот тест в `elves precommit`", () => {
    const repo = gitRepo(dir, { init: false });
    repo.commit({
      "package.json": JSON.stringify({
        name: "app",
        packageManager: "bun@1.5.0",
        scripts: { test: `${BUN_SUMMARY(1, 0)}; echo >>args.txt` },
      }),
      ".gitignore": "args.txt\n",
      "infra/x.tf": 'resource "a" "b" {}\n',
      "src/a.ts": "export const a = 1;\n",
      "tests/infra.test.ts":
        'const tf = () => readFileSync("infra/x.tf", "utf8");\n',
      "tests/a.test.ts": 'import { a } from "../src/a.ts";\n',
      "tests/standards/x.test.ts":
        "// x.tf — and the test script ignores this level\n",
    });
    // правка модуля — только граф импортов: второго прогона нет
    writeTree(dir, { "src/a.ts": "export const a = 2;\n" });
    let r = runScript("precommit", ["--base", "main"], dir);
    expect(r.code).toBe(0);
    expect(readFileSync(`${dir}/args.txt`, "utf8").trim().split("\n")).toEqual([
      "--changed=main",
    ]);
    // правка .tf — тесты, что называют файл, идут по пути вдобавок к --changed
    // — против базы; повтор против зелёного снимка — в своём тесте
    repo.git("checkout", "--", "src/a.ts");
    rmSync(`${dir}/.git/elves-precommit.json`);
    writeTree(dir, { "infra/x.tf": 'resource "a" "c" {}\n', "args.txt": "" });
    r = runScript("precommit", ["--base", "main"], dir);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "✅ test <2 test files naming a changed non-module file> — 1 passed",
    );
    expect(r.stdout.trim().split("\n").at(-1)).toBe("precommit: all 3 green");
    expect(
      readFileSync(`${dir}/args.txt`, "utf8").trim().split("\n").sort(),
    ).toEqual([
      "--changed=main",
      "./tests/infra.test.ts ./tests/standards/x.test.ts",
    ]);
  });

  // раннер проекта начинает прогон с чистого каталога журнала: второй прогон рядом стёр бы журнал первого (#949)
  it("правка модуля и не-модуля вместе: второй прогон `test` в `elves precommit` ждёт первого и не стирает его журнал", () => {
    const repo = gitRepo(dir, { init: false });
    repo.commit({
      "package.json": JSON.stringify({
        name: "app",
        packageManager: "bun@1.5.0",
        scripts: { test: "sh test.sh" },
      }),
      ".gitignore": "journal/\n*.started\n",
      // идут рядом — второй дождётся журнала первого и сотрёт его, пока первый ждёт второго до 1 с
      "test.sh": [
        "wait_for() { i=0; while [ ! -f $1 ] && [ $i -lt 20 ]; do sleep 0.05; i=$((i+1)); done; }",
        'case "$1" in --changed*) mine=changed;; *) mine=readers; wait_for changed.started;; esac',
        "rm -rf journal; mkdir journal; echo '{}' >journal/$$.jsonl; touch $mine.started",
        "[ $mine = readers ] || wait_for readers.started",
        `if [ -f journal/$$.jsonl ]; then ${BUN_SUMMARY(1, 0)}; else echo "ENOENT: journal/$$.jsonl"; ${BUN_SUMMARY(0, 1)}; exit 1; fi`,
        "",
      ].join("\n"),
      "src/a.ts": "export const a = 1;\n",
      "db/1.sql": "select 1;\n",
      "tests/db.test.ts": 'readFileSync("db/1.sql");\n',
    });
    writeTree(dir, {
      "src/a.ts": "export const a = 2;\n",
      "db/1.sql": "select 2;\n",
    });
    const r = runScript("precommit", ["--base", "main"], dir);
    expect(r.stdout).not.toContain("ENOENT");
    expect(
      r.stdout
        .trim()
        .split("\n")
        .map((l) => l.replace(/ \[.*\]$/, ""))
        .slice(-3),
    ).toEqual([
      "✅ test --changed=main — 1 passed",
      "✅ test <1 test file naming a changed non-module file> — 1 passed",
      "precommit: all 3 green",
    ]);
    expect(r.code).toBe(0);
  });

  it("упали оба прогона `test` в `elves precommit` — весь вывод каждого в своём файле", () => {
    const repo = gitRepo(dir, { init: false });
    repo.commit({
      "package.json": JSON.stringify({
        name: "app",
        packageManager: "bun@1.5.0",
        scripts: { test: "sh test.sh" },
      }),
      "test.sh": `case "$1" in --changed*) echo 'output of changed';; *) echo 'output of readers';; esac; ${BUN_SUMMARY(0, 1)}; exit 1\n`,
      "db/1.sql": "select 1;\n",
      "tests/db.test.ts": 'readFileSync("db/1.sql");\n',
    });
    writeTree(dir, { "db/1.sql": "select 2;\n" });
    const r = runScript("precommit", ["--base", "main"], dir);
    expect(r.code).toBe(1);
    const files = [...r.stdout.matchAll(/the whole output: (\S+)/g)].map(
      (m) => m[1]!,
    );
    // в каждом файле — вывод своего прогона и только его, в порядке подробностей
    expect(
      files.map((f) => readFileSync(f, "utf8").match(/output of \w+/g)),
    ).toEqual([["output of changed"], ["output of readers"]]);
  });

  it("тест, читающий правку, скрыт от скрипта test (уровень test:standards) — не провал: прогонять нечего", () => {
    const repo = gitRepo(dir, { init: false });
    const unmatched =
      "printf 'The following filters did not match any test files in --cwd=x:\\n ./tests/standards/x.test.ts\\n'; exit 1";
    repo.commit({
      // bun run дописывает аргументы в конец команды: ветвление по ним — в файле скрипта
      "package.json": JSON.stringify({
        name: "app",
        packageManager: "bun@1.5.0",
        scripts: { test: "sh test.sh" },
      }),
      "test.sh": `case "$1" in --changed*) ${BUN_SUMMARY(0, 0)};; *) ${unmatched};; esac\n`,
      "docs/a.md": "a\n",
      "tests/standards/x.test.ts": 'readFileSync("docs/a.md")\n',
    });
    writeTree(dir, { "docs/a.md": "b\n" });
    const r = runScript("precommit", ["--base", "main"], dir);
    expect(r.stdout).toContain(
      "✅ test <1 test file naming a changed non-module file> — none of them the test script runs",
    );
    expect(r.code).toBe(0);
  });

  it("`elves precommit` проверяет и формат — `bun fmt --check` по файлам, изменённым от базы: неотформатированный файл — красная строка с его именем", () => {
    const repo = gitRepo(dir, { init: false });
    repo.commit({
      // скрипт fmt проекта пишет файлы — проверка идёт мимо него
      "package.json": JSON.stringify({
        name: "app",
        scripts: { lint: "true", fmt: "touch written" },
      }),
      "src/old.ts": "export const old = 'долг базы'\n",
      "src/a.ts": "export const a = 1;\n",
    });
    repo.git("checkout", "-q", "-b", "feat");
    repo.commit({ "src/a.ts": "export const a = {b:1}\n" });
    const untracked = "export const b  = 2;\n";
    writeTree(dir, { "src/b.ts": untracked, "docs/c.md": "*  пункт\n" });
    let r = precommit();
    expect(r.code).toBe(1);
    expect(stripTime(r.stdout)).toContain(
      "❌ bun fmt --check — not formatted: docs/c.md, src/a.ts, src/b.ts",
    );
    expect(r.stdout).not.toContain("src/old.ts");
    expect(stripTime(r.stdout).at(-1)).toBe("precommit: 1 of 2 failed — fmt");
    // проверка, а не правка
    expect(readFileSync(`${dir}/src/b.ts`, "utf8")).toBe(untracked);
    expect(existsSync(`${dir}/written`)).toBe(false);

    writeTree(dir, {
      "src/a.ts": "export const a = { b: 1 };\n",
      "src/b.ts": "export const b = 2;\n",
      "docs/c.md": "- пункт\n",
    });
    r = precommit();
    expect(stripTime(r.stdout)).toContain("✅ bun fmt --check — ok");
    expect(r.code).toBe(0);
  });

  it("worktree внутри главного чекаута без своего `[fmt]`: `bun fmt` взял бы `[fmt]` главного и мог бы не увидеть ни файла — красная строка с его путём; свой `[fmt]`, хотя бы пустой, — обычная проверка", () => {
    const repo = gitRepo(dir, { init: false });
    repo.commit({
      "package.json": JSON.stringify({ name: "app", scripts: {} }),
      "bunfig.toml": "[test]\ntimeout = 5000\n",
    });
    const tree = path.join(dir, ".claude/worktrees/w");
    repo.git("worktree", "add", "-q", "-b", "feat", tree);
    writeTree(dir, { "bunfig.toml": '[fmt]\nignorePatterns = [".claude/"]\n' });
    writeTree(tree, { "src/a.ts": "export const a  = 1\n" });
    const run = () => runScript("precommit", ["--base", "main"], tree);
    let r = run();
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(
      /^❌ bun fmt --check — takes \[fmt\] of \S*\/bunfig\.toml, outside this checkout: add \[fmt\] to bunfig\.toml here/m,
    );
    expect(r.stdout).not.toContain(`${tree}/bunfig.toml`);

    writeTree(tree, { "bunfig.toml": "[fmt]\n" });
    r = run();
    expect(r.stdout).toContain("❌ bun fmt --check — not formatted: src/a.ts");
    writeTree(tree, { "src/a.ts": "export const a = 1;\n" });
    r = run();
    expect(r.stdout).toContain("✅ bun fmt --check — ok");
    expect(r.code).toBe(0);
  });

  it("базы нет — формат не проверен: строка ○, а не провал", () => {
    project({ lint: "true" });
    const r = runScript("precommit", [], dir);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "○ bun fmt --check — not checked: no common commit with origin/main",
    );
  });

  it("без package.json — ошибка вызова, код 2", () => {
    const r = runScript("precommit", [], dir);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("no package.json");
  });
});

/** Проверка, которая пишет свои аргументы строкой в `<имя>.calls` (в .gitignore) и печатает зелёную сводку. */
const recorded = (name: string) =>
  `${BUN_SUMMARY(1, 0)}; echo "run" >>${name}.calls`;
/** Вызовы проверки с прошлого чтения: аргументы каждого. */
const callsOf = (name: string): string[] => {
  const file = `${dir}/${name}.calls`;
  if (!existsSync(file)) return [];
  const calls = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((l) => l.replace(/^run ?/, ""));
  rmSync(file);
  return calls;
};
/** Что запускалось с прошлого чтения. */
const ran = () =>
  Object.fromEntries(
    ["lint", "typecheck", "spec", "test"].map((n) => [n, callsOf(n)]),
  );
const stripTime = (stdout: string) =>
  stdout
    .trim()
    .split("\n")
    .map((l) => l.replace(/ \[[\d.]+ s\]$/, ""));

/** Ветка с базой main и одной правкой — для повторов precommit. */
function branch() {
  const repo = gitRepo(dir, { init: false });
  repo.commit({
    "package.json": JSON.stringify({
      name: "app",
      packageManager: "bun@1.5.0",
      scripts: {
        lint: recorded("lint"),
        typecheck: recorded("typecheck"),
        "test:standards": recorded("spec"),
        test: recorded("test"),
      },
    }),
    ".gitignore": "*.calls\n",
    "README.md": "app\n",
    "src/a.ts": "export const a = 1;\n",
    "src/b.ts": "export const b = 1;\n",
    "infra/x.tf": "a\n",
    "tests/infra.test.ts": 'readFileSync("infra/x.tf");\n',
  });
  repo.git("checkout", "-q", "-b", "feat");
  writeTree(dir, { "src/a.ts": "export const a = 2;\n" });
  return repo;
}
const precommit = () => runScript("precommit", ["--base", "main"], dir);

describe("Повтор после зелёного прогона стоит столько, сколько правка", () => {
  it("precommit после зелёного прогона той же ветки повторяет только проверки, чьи входы изменились с тех пор, и называет пропущенные строкой «уже зелёные на <sha>»", () => {
    const repo = branch();
    expect(precommit().code).toBe(0);
    expect(ran()).toEqual({
      lint: [""],
      typecheck: [""],
      spec: [""],
      test: ["--changed=main"],
    });

    // коммит того же дерева — входы те же: не запускается ничего
    const sha = repo.commit({}, "the same tree");
    let r = precommit();
    expect(r.code).toBe(0);
    expect(ran()).toEqual({ lint: [], typecheck: [], spec: [], test: [] });
    const on = /^✅ lint — already green on ([0-9a-f]{7})$/m.exec(
      r.stdout,
    )?.[1];
    expect(on).toBeDefined();
    expect(repo.git("diff", "--name-only", on!, sha)).toBe("");
    expect(stripTime(r.stdout)).toEqual([
      ...[
        "lint",
        "bun fmt --check",
        "typecheck",
        "test:standards",
        "test --changed=main",
      ].map((n) => `✅ ${n} — already green on ${on}`),
      "precommit: all 5 green",
    ]);

    // правка документа — не вход проверки типов; test — от зелёного снимка, а не от базы
    writeTree(dir, { "README.md": "the app\n" });
    r = precommit();
    expect(r.stdout).toContain(`✅ typecheck — already green on ${on}`);
    expect(ran()).toEqual({
      lint: [""],
      typecheck: [],
      spec: [""],
      test: [`--changed=${repo.git("rev-parse", on!)}`],
    });
  });

  it("правка не-модуля после зелёного прогона ведёт тесты, что его читают, и только их", () => {
    const repo = branch();
    precommit();
    ran();
    writeTree(dir, { "src/b.ts": "export const b = 2;\n" });
    precommit();
    expect(ran()["test"]).toHaveLength(1);
    writeTree(dir, { "infra/x.tf": "b\n" });
    expect(precommit().code).toBe(0);
    const calls = ran()["test"]!;
    expect(calls).toHaveLength(2);
    // снимок второго прогона: правка b.ts в нём уже есть
    expect(
      repo.git("diff", "--name-only", calls[0]!.replace("--changed=", "")),
    ).toBe("infra/x.tf");
    expect(calls[1]).toBe("./tests/infra.test.ts");
  });

  it("упавшая проверка пометки не получает: повтор запускает её снова, зелёные соседи — нет", () => {
    const repo = branch();
    writeTree(dir, {
      "package.json": `${JSON.stringify(
        {
          name: "app",
          scripts: {
            lint: recorded("lint"),
            typecheck: `${recorded("typecheck")}; exit 1`,
          },
        },
        null,
        2,
      )}\n`,
    });
    repo.commit({}, "red typecheck");
    expect(precommit().code).toBe(1);
    ran();
    const r = precommit();
    expect(r.code).toBe(1);
    expect(ran()).toEqual({ lint: [], typecheck: [""], spec: [], test: [] });
    expect(stripTime(r.stdout).at(-1)).toBe(
      "precommit: 1 of 3 failed — typecheck",
    );
  });

  it("сменилась база ветки или lock-файл — затронутые тесты снова по всей ветке", () => {
    const repo = branch();
    repo.commit({}, "a");
    precommit();
    ran();
    // обычная правка — от снимка: ниже сужение снимает именно lock-файл и база
    writeTree(dir, { "src/b.ts": "export const b = 2;\n" });
    precommit();
    expect(ran()["test"]![0]).toMatch(/^--changed=[0-9a-f]{40}$/);
    writeTree(dir, { "bun.lock": "{}\n" });
    precommit();
    expect(ran()["test"]![0]).toBe("--changed=main");
    repo.commit({}, "lock");
    repo.git("branch", "-f", "main", "HEAD~1");
    precommit();
    expect(ran()["test"]![0]).toBe("--changed=main");
  });

  it("в канон (`docs/testing.md`) добавлено правило: после мелкой правки — инкрементальный precommit, полный прогон — дело CI", () => {
    const canon = readFileSync(
      path.join(SCRIPTS, "../../../docs/testing.md"),
      "utf8",
    ).replace(/\s+/g, " ");
    expect(canon).toContain(
      "**After a small edit — `precommit` again, it is incremental; the full run is CI's.**",
    );
    // строка, которую обещает канон, — та, что печатает команда
    branch();
    precommit();
    expect(canon).toContain("«already green on <sha>»");
    expect(precommit().stdout).toContain("already green on ");
  });

  it("снимок дерева берёт и новые файлы, а индекс и рабочую копию не трогает", () => {
    const repo = branch();
    writeTree(dir, { "src/new.ts": "export {};\n" });
    repo.git("add", "src/a.ts");
    const before = repo.git("status", "--porcelain");
    precommit();
    expect(repo.git("status", "--porcelain")).toBe(before);
    const on = /already green on ([0-9a-f]{7})/.exec(precommit().stdout)?.[1];
    expect(
      repo.git("diff", "--name-only", "HEAD", on ?? "HEAD").split("\n"),
    ).toEqual(["src/a.ts", "src/new.ts"]);
  });
});

describe("Оборванный прогон виден сразу", () => {
  /** precommit процессом: сигнал ему — после готовности проверок, `ready` — их метки. */
  async function interrupt(signal: NodeJS.Signals, ready: string[]) {
    const p = spawn(
      process.execPath,
      [path.join(SCRIPTS, "precommit.ts"), "--base", "main"],
      { cwd: dir, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    const up = Promise.withResolvers<void>();
    p.stdout.on("data", (d) => {
      stdout += d;
      if (ready.every((l) => stdout.includes(l))) up.resolve();
    });
    const closed = new Promise<number | null>((resolve) =>
      p.on("close", resolve),
    );
    await Promise.race([up.promise, closed]);
    while (!existsSync(`${dir}/started`)) await Bun.sleep(20);
    p.kill(signal);
    return { code: await closed, stdout };
  }

  it("precommit, прерванный сигналом или таймаутом, печатает, какие проверки не дошли до итога, и выходит с ненулевым кодом", async () => {
    const hang = "sh hang.sh";
    const repo = gitRepo(dir, { init: false });
    repo.commit({
      "package.json": JSON.stringify({
        name: "app",
        scripts: { lint: recorded("lint"), typecheck: "sleep 30", test: hang },
      }),
      ".gitignore": "*.calls\nstarted\nstopped\n",
      "hang.sh":
        "trap 'touch stopped; exit 1' TERM INT HUP\ntouch started\nwhile :; do sleep 0.05; done\n",
    });
    for (const [signal, code] of [
      ["SIGTERM", 143],
      ["SIGINT", 130],
      ["SIGHUP", 129],
    ] as const) {
      rmSync(`${dir}/.git/elves-precommit.json`, { force: true });
      const r = await interrupt(signal, ["✅ lint", "✅ bun fmt --check"]);
      expect({
        signal,
        code: r.code,
        last: r.stdout.trim().split("\n").at(-1),
      }).toEqual({
        signal,
        code,
        last: `precommit: interrupted by ${signal} — no result: typecheck, test --changed=main`,
      });
      // дочерний прогон остановлен, а не осиротел
      for (let i = 0; i < 250 && !existsSync(`${dir}/stopped`); i++)
        await Bun.sleep(20);
      expect(existsSync(`${dir}/stopped`)).toBe(true);
      for (const f of ["started", "stopped"]) rmSync(`${dir}/${f}`);
    }
    // зелёное до обрыва — помечено: повтор его не гоняет
    expect(readFileSync(`${dir}/.git/elves-precommit.json`, "utf8")).toContain(
      '"lint"',
    );
  });

  it("первая строка называет проверки прогона и то, чем он кончается: kill -9 последней строки не оставит", () => {
    project({ lint: "true", test: BUN_SUMMARY(1, 0) });
    expect(runScript("precommit", [], dir).stdout).toMatch(
      /^precommit: running lint, test — the last line is «precommit: …» with the result; none — the run didn't finish$/m,
    );
  });
});

describe("Новая точка входа без теста capability — до пуша", () => {
  /** Проект с настоящими bun test, журналом и реестром: действие `src/actions/<имя>.ts` пишет вызов в журнал. */
  const HARNESS = JSON.stringify(path.join(SCRIPTS, "harness.ts"));
  const action = (name: string) =>
    `import { journal } from ${HARNESS};\nexport const ${name} = () => {\n  journal("${name}");\n  return 1;\n};\n`;
  const testSource = (name: string, mock = false) =>
    [
      `import { expect, it${mock ? ", mock" : ""} } from "bun:test";`,
      ...(mock
        ? [
            `mock.module("../../../src/actions/${name}.ts", () => ({ ${name}: () => 1 }));`,
          ]
        : []),
      `const { ${name} } = await import("../../../src/actions/${name}.ts");`,
      `it("${name}", () => {`,
      `  expect(${name}()).toBe(1);`,
      "});",
      "",
    ].join("\n");
  const ENTRIES =
    'import { readdirSync } from "node:fs";\nexport default () =>\n  readdirSync("src/actions").map((f) => f.replace(".ts", ""));\n';
  function app(files: Record<string, string> = {}) {
    const repo = gitRepo(dir, { init: false });
    repo.commit({
      "package.json": JSON.stringify({
        name: "app",
        type: "module",
        scripts: {
          test: "bun test",
          "test:entry-points": `bun --no-env-file ${path.join(SCRIPTS, "test-entry-points.ts")} --entries tests/standards/entry-points/entries.ts`,
        },
      }),
      "bunfig.toml": '[test]\npreload = ["./tests/setup.ts"]\n',
      "tests/setup.ts": `import { resetJournal } from ${HARNESS};\nprocess.env.TEST_JOURNAL ??= ".test-journal/unit";\nresetJournal();\n`,
      ".gitignore": ".test-journal\n.test-entry-points.xml\n",
      "tests/standards/entry-points/entries.ts": ENTRIES,
      "src/actions/pay.ts": action("pay"),
      // точка базы без теста — долг всего реестра, его сверяет CI
      "src/actions/old.ts": action("old"),
      "tests/capabilities/billing/pay.test.ts": testSource("pay"),
      ...files,
    });
    repo.git("checkout", "-q", "-b", "feat");
    return repo;
  }

  it("новая точка входа в диффе ветки без теста capability, который зовёт её не через мок, даёт ❌ в precommit с именем точки входа", () => {
    const repo = app();
    writeTree(dir, {
      "src/actions/refund.ts": action("refund"),
      "tests/capabilities/billing/refund.test.ts": testSource("refund", true),
    });
    let r = precommit();
    expect(r.code).toBe(1);
    expect(
      stripTime(r.stdout).find((l) => l.includes("test:entry-points — new")),
    ).toMatch(
      /^❌ test:entry-points — new entry points since [0-9a-f]{7}: 1, not called by capability tests: 1 — refund$/,
    );
    expect(r.stdout).not.toContain("old is not called");
    expect(stripTime(r.stdout).at(-1)).toBe(
      "precommit: 1 of 3 failed — test:entry-points",
    );
    // временного worktree базы не осталось, отчёта о части реестра — тоже
    expect(repo.git("worktree", "list").split("\n")).toHaveLength(1);
    expect(existsSync(`${dir}/.test-entry-points.xml`)).toBe(false);

    // тест, который зовёт её по-настоящему, — зелёная
    writeTree(dir, {
      "tests/capabilities/billing/refund.test.ts": testSource("refund"),
    });
    r = precommit();
    expect({ code: r.code, out: r.stdout }).toEqual({
      code: 0,
      out: expect.stringContaining("1, not called by capability tests: 0"),
    });

    // следующая правка тест не запускает — вызов прошлого зелёного прогона в счёте
    repo.commit({}, "refund");
    writeTree(dir, { "README.md": "app\n" });
    r = precommit();
    expect({ code: r.code, out: r.stdout }).toEqual({
      code: 0,
      out: expect.stringContaining("1, not called by capability tests: 0"),
    });

    // тест снова через мок — вызов прошлого прогона не спасает
    writeTree(dir, {
      "tests/capabilities/billing/refund.test.ts": testSource("refund", true),
    });
    expect(precommit().stdout).toContain(
      "✗ refund is not called by any capability test",
    );
  });

  it("точку входа зовёт только e2e — считается локальный журнал, если он новее теста", () => {
    app();
    writeTree(dir, {
      "src/actions/page.ts": action("page"),
      "tests/capabilities/billing/page.e2e.ts": "// e2e\n",
    });
    expect(precommit().stdout).toContain(
      "✗ page is not called by any capability test",
    );
    writeTree(dir, {
      ".test-journal/e2e/1.jsonl":
        JSON.stringify({
          id: "page",
          test: "tests/capabilities/billing/page.e2e.ts",
        }) + "\n",
    });
    expect(precommit().code).toBe(0);
  });

  /** Команда машины новее проекта, пока он не обновил флоу (#1017): его харнесс читает `SPEC_JOURNAL`, скрипты — старые. */
  it("проект прежнего релиза — со скриптами test:spec и spec:claims и журналом .spec-journal — проверяется так же", () => {
    const repo = app();
    const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as {
      scripts: Record<string, string>;
    };
    const { test, "test:entry-points": entryPoints } = pkg.scripts;
    repo.commit(
      {
        "package.json": JSON.stringify({
          ...pkg,
          scripts: {
            test,
            "test:spec": BUN_SUMMARY(4, 0),
            "spec:claims": entryPoints,
          },
        }),
        // харнесс прежнего пакета: каталог журнала — в старой переменной
        "tests/setup.ts": `import { resetJournal } from ${HARNESS};\nprocess.env.TEST_JOURNAL = process.env.SPEC_JOURNAL ?? ".spec-journal/unit";\nresetJournal();\n`,
      },
      "old names",
    );
    repo.git("branch", "-f", "main", "HEAD");
    writeTree(dir, {
      "src/actions/refund.ts": action("refund"),
      "tests/capabilities/billing/refund.test.ts": testSource("refund"),
      "src/actions/page.ts": action("page"),
      "tests/capabilities/billing/page.e2e.ts": "// e2e\n",
    });
    let r = precommit();
    expect(r.stdout).toContain("✅ test:spec — 4 passed");
    expect(
      stripTime(r.stdout).find((l) => l.includes("spec:claims — new")),
    ).toMatch(
      /^❌ spec:claims — new entry points since [0-9a-f]{7}: 2, not called by capability tests: 1 — page$/,
    );
    writeTree(dir, {
      ".spec-journal/e2e/1.jsonl":
        JSON.stringify({
          id: "page",
          test: "tests/capabilities/billing/page.e2e.ts",
        }) + "\n",
    });
    r = precommit();
    expect({ code: r.code, out: r.stdout }).toEqual({
      code: 0,
      out: expect.stringContaining("2, not called by capability tests: 0"),
    });
  });

  it("реестра на базе нет — строка ○, а не провал: весь реестр сверит CI", () => {
    const repo = app();
    repo.git("checkout", "-q", "main");
    repo.commit(
      { "tests/standards/entry-points/entries.ts": null },
      "no registry",
    );
    repo.git("checkout", "-q", "-B", "feat");
    writeTree(dir, { "tests/standards/entry-points/entries.ts": ENTRIES });
    const r = precommit();
    expect(r.stdout).toMatch(
      /^○ test:entry-points — no registry tests\/standards\/entry-points\/entries\.ts on [0-9a-f]{7}/m,
    );
    expect(stripTime(r.stdout).at(-1)).toBe("precommit: all 2 green");
    expect(r.code).toBe(0);
  });
});

describe("Сводка раннера — по его строкам итога", () => {
  it("сводка — по строкам итога bun test и Playwright, ошибки вне тестов и неначатые — в упавших", () => {
    const cases: [string, string, { passed: number; bad: number }][] = [
      [
        "bun test",
        " 12 pass\n 1 fail\n 30 expect() calls\nRan 13 tests across 2 files. [1.2s]\n",
        { passed: 12, bad: 1 },
      ],
      [
        "bun test без затронутых",
        "--changed: no changed files, nothing to run\n\n 0 pass\n 0 fail\nRan 0 tests across 0 files.\n",
        { passed: 0, bad: 0 },
      ],
      [
        "bun test, ошибка вне тестов",
        " 3 pass\n 0 fail\n 1 error\nRan 3 tests across 1 file.\n",
        { passed: 3, bad: 1 },
      ],
      [
        "bun test двумя прогонами одного скрипта",
        " 2 pass\n 0 fail\n 1 pass\n 1 fail\n",
        { passed: 3, bad: 1 },
      ],
      [
        "Playwright",
        "  1 failed\n  1 flaky\n  2 did not run\n  6 passed (12.3s)\n",
        { passed: 6, bad: 4 },
      ],
      [
        "Playwright, прерван",
        "  1 interrupted\n  3 passed (2s)\n",
        { passed: 3, bad: 1 },
      ],
    ];
    for (const [runner, output, summary] of cases)
      expect({ runner, summary: summaryOf(output) }).toEqual({
        runner,
        summary,
      });
  });

  // тесты проекта — bun test и Playwright (эпик #906): итог Vitest и Jest — не сводка, проверка с ним не зелёная
  it("`test-red` и `precommit` запускают тесты проекта без веток Vitest и Jest (`--changed` у `bun test`; e2e Playwright они не гоняют)", () => {
    for (const output of [
      " Test Files  2 passed (2)\n      Tests  9 passed (9)\n   Duration  1.2s\n",
      "No test files found, exiting with code 0\n",
      "Test Suites: 2 passed, 2 total\nTests:       7 passed, 7 total\n",
    ])
      expect({
        output,
        summary: summaryOf(output),
        verdict: verdict(true, 0, output).ok,
      }).toEqual({ output, summary: null, verdict: false });
    // test проекта на Vitest: precommit зовёт его с --changed, а итог Vitest — не сводка: проверка красная
    project({ test: "printf '      Tests  9 passed (9)\\n'; echo >args.txt" });
    const r = runScript("precommit", [], dir);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(
      "❌ test --changed=origin/main — no runner summary — the run didn't finish (code 0)",
    );
    expect(readFileSync(`${dir}/args.txt`, "utf8").trim()).toBe(
      "--changed=origin/main",
    );
  });

  it("цвета ANSI в выводе не мешают найти сводку", () => {
    expect(
      summaryOf("\x1b[32m 4 pass\x1b[0m\n\x1b[31m 0 fail\x1b[0m\n"),
    ).toEqual({ passed: 4, bad: 0 });
  });

  it("вывода без сводки — нет и сводки: прогон не кончился", () => {
    expect(summaryOf("bun test v1.4.4\n\ntests/a.test.ts:\n")).toBeNull();
    expect(verdict(true, "killed by SIGKILL", "tests/a.test.ts:\n")).toEqual({
      ok: false,
      text: "no runner summary — the run didn't finish (killed by SIGKILL)",
    });
  });

  it("зелёная сводка с кодом не 0 — провал: ошибка вне тестов", () => {
    expect(verdict(true, 1, " 3 pass\n 0 fail\n")).toEqual({
      ok: false,
      text: "3 passed, but code 1 — an error outside the tests",
    });
  });

  it("подробности — конец вывода без прошедших тестов", () => {
    const output = [
      ...Array.from({ length: 200 }, (_, i) => `(pass) test ${i}`),
      ...Array.from({ length: 100 }, (_, i) => `line ${i}`),
      "",
    ].join("\n");
    const details = detailsOf(output);
    expect(details[0]).toBe("… 20 lines above — in the file");
    expect(details.at(-1)).toBe("line 99");
    expect(details.some((l) => l.startsWith("(pass)"))).toBe(false);
  });
});

/** Время, как его пишет `pmset -g log`: «2026-12-11 21:34:13 +0100». */
const STAMP = "date '+%Y-%m-%d %H:%M:%S %z'";

/**
 * Машина macOS — внешний край, подменённый в PATH: `sysctl -n kern.waketime` — последнее пробуждение сейчас,
 * `pmset -g log` — сон из файлов sleep.at и wake.at, которые пишет проверка; вызовы pmset — в pmset.calls.
 */
function machine(woke: "now" | "long ago") {
  const bin = `${dir}/bin`;
  writeTree(dir, {
    "bin/sysctl": `#!/usr/bin/env bash\necho "{ sec = ${woke === "now" ? "$(date +%s)" : "1000000000"}, usec = 0 } Mon Dec 14 09:11:06 2026"\n`,
    "bin/pmset": [
      "#!/usr/bin/env bash",
      `echo "$*" >> ${dir}/pmset.calls`,
      `printf '%s Sleep               \\tEntering Sleep state due to \\047Low Power Sleep\\047:TCPKeepAlive=inactive Using Batt (Charge:1%%) 93 secs\\n' "$(cat ${dir}/sleep.at)"`,
      `printf '%s Wake Requests       \\t[process=powerd request=UserWake]\\n' "$(cat ${dir}/sleep.at)"`,
      `printf '%s Wake                \\tWake from Deep Idle [CDNVA] : due to AC attach Using AC (Charge:1%%)\\n' "$(cat ${dir}/wake.at)"`,
      "",
    ].join("\n"),
  });
  for (const f of ["sysctl", "pmset"]) chmodSync(`${bin}/${f}`, 0o755);
  return { PATH: `${bin}:${process.env.PATH}` };
}

describe("Сон машины во время проверки", () => {
  it("Проверка, упавшая во время сна машины, называет сон", () => {
    // тест упал по таймауту, пока машина спала: сон — между sleep.at и wake.at, внутри прогона проверки
    project({
      test: `${STAMP} >sleep.at; sleep 1.2; ${STAMP} >wake.at; echo '(fail) a slow test [91451.24ms]'; ${BUN_SUMMARY(3, 1)}; exit 1`,
    });
    const r = runScript("precommit", [], dir, machine("now"));
    expect(r.code).toBe(1);
    const last = r.stdout.trim().split("\n").at(-1)!;
    expect(last).toMatch(
      /^precommit: 1 of 1 failed — test; the machine slept \d+ s during the run \(pmset -g log: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d–\d\d:\d\d:\d\d Low Power Sleep\)/,
    );
    expect(last).toContain(
      "the tests failed by timeout are the sleep, not a defect of the code: run the same check again",
    );
  });

  it("машина не просыпалась с начала проверки — итог без сна, pmset -g log не читается", () => {
    project({
      test: `${STAMP} >sleep.at; ${STAMP} >wake.at; ${BUN_SUMMARY(3, 1)}`,
    });
    const r = runScript("precommit", [], dir, machine("long ago"));
    expect(r.code).toBe(1);
    expect(r.stdout.trim().split("\n").at(-1)).toBe(
      "precommit: 1 of 1 failed — test",
    );
    expect(existsSync(`${dir}/pmset.calls`)).toBe(false);
  });

  it("сон в pmset -g log — от Sleep до ближайшего Wake или DarkWake, Wake Requests и WakeDetails — не пробуждение", () => {
    const log = [
      "2026-12-11 21:34:13 +0100 Sleep               \tEntering Sleep state due to 'Low Power Sleep':TCPKeepAlive=inactive Using Batt (Charge:1%) 93 secs",
      "2026-12-11 21:34:20 +0100 Wake Requests       \t[process=powerd request=UserWake]",
      "2026-12-11 21:35:46 +0100 Wake                \tWake from Deep Idle [CDNVA] : due to AC attach",
      "2026-12-11 21:35:46 +0100 WakeDetails         \tDriverReason:acattach",
      "2026-12-12 08:00:00 +0100 Sleep               \tEntering Sleep state due to 'Idle Sleep'",
      "2026-12-12 08:10:00 +0100 DarkWake            \tDarkWake from Deep Idle [CDNP]",
      "2026-12-12 08:10:00 +0100 PreventUserIdleSystemSleep\tnot a sleep",
    ].join("\n");
    expect(
      sleepsOf(log).map(({ since, until, reason, from, to }) => ({
        since,
        until,
        reason,
        s: (to - from) / 1000,
      })),
    ).toEqual([
      {
        since: "2026-12-11 21:34:13",
        until: "21:35:46",
        reason: "Low Power Sleep",
        s: 93,
      },
      {
        since: "2026-12-12 08:00:00",
        until: "08:10:00",
        reason: "Idle Sleep",
        s: 600,
      },
    ]);
  });
});
