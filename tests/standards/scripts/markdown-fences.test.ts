import path from "node:path";
import { describe, expect, it } from "bun:test";

import {
  markdownLines,
  proseLines,
} from "../../../skills/github/scripts/markdown.ts";
import {
  codeOnly,
  invariant,
  source,
  sources,
} from "../../../skills/spec/scripts/harness.ts";
import type { SourceFile } from "../../../skills/spec/scripts/harness.ts";
import { stringSpans } from "../../../skills/spec/scripts/speclib.ts";

const ROOT = path.resolve(import.meta.dir, "../../..");
const OWNER = "skills/github/scripts/markdown.ts";
/** Сам стандарт: его выражение ищет ограждения в коде, а не в Markdown. */
const SELF = "tests/standards/scripts/markdown-fences.test.ts";

/** Ограждение в тексте кода: три кавычки или тильды подряд — сами или с `\` — либо счётом: `{3,}`. */
const FENCE = /(?:\\?`){3}|~{3}|[`~]\]?\)?\{[3-9]/;
/** Строка с ограждением, по которой отбирают: аргумент поиска в строке или `RegExp`, сравнение. */
const PICKS =
  /(?:\b(?:startsWith|endsWith|includes|indexOf|lastIndexOf|search|match|matchAll|split|RegExp)\(\s*(?:String\.raw\s*)?|[=!]==?\s*)$/;

/** Строки кода, где файл сам узнаёт ограждение: регулярное выражение или строка-образец; вывод и пример — не разбор. */
function ownFences(f: SourceFile): number[] {
  const code = codeOnly(f.text, f.file);
  const spans = stringSpans(code, f.file);
  const at: number[] = [];
  // вне строк и комментариев ограждение бывает только в регулярном выражении
  let rest = "";
  let end = 0;
  for (const [from, to] of spans) {
    rest += code.slice(end, from) + code.slice(from, to).replace(/[^\n]/g, " ");
    end = to;
    if (
      FENCE.test(code.slice(from + 1, to - 1)) &&
      PICKS.test(code.slice(0, from))
    )
      at.push(from);
  }
  rest += code.slice(end);
  for (const m of rest.matchAll(new RegExp(FENCE, "g"))) at.push(m.index);
  const lines = at.map((i) => code.slice(0, i).split("\n").length);
  return [...new Set(lines)].sort((a, b) => a - b);
}

function check(f: SourceFile): void {
  const own = ownFences(f);
  if (own.length)
    throw new Error(
      `${f.file}:${own.join(",")}: свой разбор ограждений Markdown — возьми строки у markdownLines или proseLines (${OWNER}; tests/standards/scripts/markdown-fences)`,
    );
}

describe("Блоки кода Markdown пропускает один помощник", () => {
  invariant(it, {
    registry: "скрипты флоу и стандарты, в коде которых есть ограждение",
    items: sources(ROOT, [
      "bin",
      "skills",
      "tests/standards",
      "tests/lib",
    ]).filter(
      (f) =>
        f.file !== OWNER &&
        f.file !== SELF &&
        !f.file.includes("/vendor/") &&
        FENCE.test(f.text),
    ),
    key: (f) => f.file,
    name: (f) => `${f.file}: своего разбора ограждений нет`,
    check,
    violator: [
      {
        name: "стандарт с переключателем «внутри блока»",
        item: source(
          "tests/standards/documents/x.test.ts",
          "let fenced = false;\nfor (const line of md.split('\\n'))\n  if (/^\\s*(```|~~~)/.test(line)) fenced = !fenced;\n",
        ),
      },
      {
        name: "скрипт с длиной ограждения в выражении",
        item: source(
          "skills/x/scripts/x.ts",
          "const fence = (l: string) => /^\\s*(`{3,}|~{3,})/.exec(l)?.[1];\n",
        ),
      },
      {
        name: "скрипт, который узнаёт ограждение по началу строки",
        item: source(
          "skills/x/scripts/x.ts",
          'const fence = (l: string) => l.trim().startsWith("```");\n',
        ),
      },
    ],
    includes: [
      "skills/github/scripts/github.ts",
      "skills/spec/scripts/spec-doc.ts",
    ],
  });

  it("свой разбор назван файлом и строкой; блок в выводе скрипта, в примере теста и в комментарии — не разбор", () => {
    expect(() =>
      check(source("bin/x.ts", "const a = 1;\nconst F = /^~~~/;\n")),
    ).toThrow("bin/x.ts:2: свой разбор ограждений Markdown");
    const text = [
      "// блок ``` в комментарии",
      'lines.push("```mermaid", diagram, "```");',
      "const body = `~~~~markdown\\n${text}\\n~~~~`;",
      'expect(out).toContain("~~~~json");',
      "",
    ].join("\n");
    expect(ownFences(source("bin/x.ts", text))).toEqual([]);
  });

  it("строка ``` внутри блока ~~~~ блок не закрывает: заголовок и ссылка после неё внутри блока — код, после конца блока — проза", () => {
    const md = [
      "# Документ",
      "~~~~markdown",
      "```",
      "## Пример",
      "[нет](nowhere.md)",
      "~~~~",
      "## Раздел",
      "[есть](README.md)",
    ].join("\n");
    expect(proseLines(md)).toEqual([
      "# Документ",
      "## Раздел",
      "[есть](README.md)",
    ]);
    expect(markdownLines(md).map((l) => l.kind)).toEqual([
      "prose",
      "open",
      "code",
      "code",
      "code",
      "close",
      "prose",
      "prose",
    ]);
  });

  it("блок закрывает ограждение того же вида, не короче открывающего и без текста после него; незакрытый блок идёт до конца", () => {
    expect(proseLines("````\n```\nкод\n`````\nпроза")).toEqual(["проза"]);
    expect(proseLines("```\n```ts\nкод\n```\nпроза")).toEqual(["проза"]);
    expect(proseLines("проза\n  ```yaml\n  код")).toEqual(["проза"]);
    expect(markdownLines("- a\n  ```yaml x\n  ```")[1]!.info).toBe("yaml x");
    // три кавычки с обеих сторон — inline-код, а не начало блока
    expect(proseLines("```код``` в строке\nпроза")).toHaveLength(2);
  });
});
