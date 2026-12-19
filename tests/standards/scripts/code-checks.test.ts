import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { invariant } from "../../../skills/spec/scripts/harness.ts";
import { flowDocs } from "../../lib/documents.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** Пакет или конфиг линтера и форматтера, которые заменил Bun. */
const REPLACED = /biome|prettier|eslint|oxlint|oxfmt/i;

describe("Код Эльфов проверяют `bun lint` и `bun fmt` с настройками Bun по умолчанию", () => {
  it("`bun run lint` в Эльфах — `bun lint` через `slot`, без `[lint]` и `[fmt]` в `bunfig.toml`, без Biome, Prettier и ESLint", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts.lint).toMatch(
      /^bun --no-env-file skills\/slot\/scripts\/slot\.ts 'bun lint \. [^']*'$/,
    );
    // флаги меняли бы правила: в команде — только пути
    expect(pkg.scripts.lint!.split("'")[1]).not.toMatch(/\s-/);
    const bunfig = Bun.TOML.parse(read("bunfig.toml")) as object;
    expect(Object.keys(bunfig)).not.toContain("lint");
    expect(Object.keys(bunfig)).not.toContain("fmt");
    const packages = Object.keys(pkg.devDependencies);
    expect(
      [...packages, ...readdirSync(ROOT)].filter((n) => REPLACED.test(n)),
    ).toEqual([]);
  });

  it("CI Эльфов: `bun run lint` и `bun fmt --check` — неотформатированный файл или ошибка линтера красят PR", () => {
    const ci = Bun.YAML.parse(read(".github/workflows/ci.yml")) as {
      jobs: {
        tests: { steps: { run?: string; "continue-on-error"?: boolean }[] };
      };
    };
    const strict = ci.jobs.tests.steps
      .filter((s) => !s["continue-on-error"])
      .map((s) => s.run);
    expect(strict).toContain("bun run lint");
    expect(strict).toContain("bun fmt --check");
  });

  it("`docs/testing.md` называет проверки проекта: `lint` — `bun lint`, `typecheck` — `bun check`, формат — `bun fmt`, с настройками Bun по умолчанию; Biome, Prettier и ESLint удаляются", () => {
    const rule = read("docs/testing.md")
      .replace(/\s+/g, " ")
      .split(" - **")
      .find((r) => r.startsWith("The project's checks are Bun's"));
    for (const part of [
      "`lint` — `bun lint`",
      "`typecheck` — `bun check`",
      "`bun fmt`",
      "defaults",
      "Biome, Prettier and ESLint",
    ])
      expect(rule).toContain(part);
  });
});

const IGNORE_REVS = ".git-blame-ignore-revs";
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });

describe("`git blame` показывает авторов кода, а не переформатирование", () => {
  it("`.git-blame-ignore-revs` называет полные SHA коммитов `style:`, которые лежат в `main`, — с ним `git blame` отдаёт строки прежним коммитам", () => {
    const revs = read(IGNORE_REVS)
      .split("\n")
      .filter((l) => l.trim() && !l.startsWith("#"));
    expect(revs).not.toEqual([]);
    for (const sha of revs) {
      expect(sha).toMatch(/^[0-9a-f]{40}$/);
      // SHA ветки или пачки до rebase-мержа в main не лежит: git merge-base выходит с кодом 1, и вызов бросает
      git("merge-base", "--is-ancestor", sha, "origin/main");
      expect(git("log", "-1", "--format=%s", sha)).toStartWith("style: ");

      // blame на самом коммите: его история больше не меняется
      const file = "skills/spec/scripts/precommit.ts";
      const own = (...flags: string[]) =>
        git("blame", "--porcelain", ...flags, sha, "--", file)
          .split("\n")
          .filter((l) => l.startsWith(`${sha} `)).length;
      const before = own();
      expect(before).toBeGreaterThan(0);
      expect(own("--ignore-revs-file", IGNORE_REVS)).toBeLessThan(before / 10);
    }
  });
});

interface Doc {
  file: string;
  text: string;
}

/** Описания тем и разделов спеки: `bun fmt` форматирует и их. */
const decisionDocs = (): Doc[] =>
  readdirSync(path.join(ROOT, "tests"), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".md"))
    .map((f) => `tests/${f}`)
    .filter((file) => existsSync(path.join(ROOT, file)))
    .map((file) => ({ file, text: read(file) }));

const FENCE = /^\s*(?:```|~~~)/;
const ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
/** Inline-код: открывающие кавычки, тело и столько же закрывающих. */
const CODE = /(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g;

/** Inline-код, разорванный переносом строки внутри пункта списка, — «строка пункта: код». */
function tornCode(text: string): string[] {
  const out: string[] = [];
  let item: { line: number; lines: string[] } | null = null;
  let fence = false;
  const close = () => {
    for (const m of item?.lines.join("\n").matchAll(CODE) ?? [])
      if (m[2]!.includes("\n"))
        out.push(`${item!.line}: ${m[0].replace(/\n\s*/g, "⏎")}`);
    item = null;
  };
  for (const [i, line] of text.split("\n").entries()) {
    const mark = FENCE.test(line);
    if (mark) fence = !fence;
    if (mark || fence || !line.trim()) close();
    else if (ITEM.test(line)) {
      close();
      item = { line: i + 1, lines: [line] };
    } else if (item) item.lines.push(line);
    // второй абзац пункта — с отступом
    else if (/^\s/.test(line)) item = { line: i + 1, lines: [line] };
  }
  close();
  return out;
}

describe("Markdown после `bun fmt` читается как прежде", () => {
  invariant(it, {
    registry: "документы флоу и описания решений — *.md",
    items: [...flowDocs(), ...decisionDocs()],
    key: (d) => d.file,
    name: (d) =>
      `в ${d.file} inline-код внутри пункта списка не разорван переносом строки`,
    check: (d) => {
      const torn = tornCode(d.text);
      if (torn.length)
        throw new Error(
          `${d.file}: inline-код в пункте списка разорван переносом строки — bun fmt снимет отступ у продолжения; перенести код целиком (tests/standards/scripts/code-checks):\n${torn.join("\n")}`,
        );
    },
    violator: {
      name: "команда, разорванная внутри пункта",
      item: {
        file: "docs/x.md",
        text: "- The stack goes down by `github\n  task close` itself.\n",
      },
    },
    includes: [
      "AGENTS.md",
      "docs/testing.md",
      "tests/capabilities/github/github-task.md",
    ],
  });

  // spec-existing #830: примеры на выдуманном Markdown проверяют разбор самого стандарта — он приходит с тестом
  it("продолжение без отступа и второй абзац пункта — тоже разрыв; абзац вне списка и блок кода — нет", () => {
    expect(tornCode("- a `b\nc` d\n")).toEqual(["1: `b⏎c`"]);
    expect(tornCode("- a\n\n  b `c\n  d`\n")).toEqual(["3: `c⏎d`"]);
    expect(tornCode("a `b\nc` d\n")).toEqual([]);
    expect(tornCode("- a\n  ```sh\n  `b\n  c`\n  ```\n")).toEqual([]);
  });
});
