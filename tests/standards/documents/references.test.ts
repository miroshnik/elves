import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "bun:test";

import { pathRules, pathsOf } from "../../../bin/elves.ts";
import { invariant } from "../../../skills/spec/scripts/harness.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** Справки флоу — `docs/*.md`: их копирует на машину установщик. */
const DOCS = readdirSync(path.join(ROOT, "docs"))
  .filter((f) => f.endsWith(".md"))
  .sort();
/** Справки, которые установщик ставит правилами Claude Code: с `paths:` во frontmatter. */
const RULED = new Set(pathRules(ROOT).map((r) => r.file));

describe("Справка docs/ для агента — правило Claude Code с paths:, а не чтение по необходимости", () => {
  invariant(it, {
    registry: "справки docs/",
    items: DOCS,
    key: (f) => `docs/${f}`,
    name: (f) =>
      `docs/${f} — правило с paths:, установщик ставит его в правила машины`,
    check: (f) => {
      if (!RULED.has(f))
        throw new Error(
          `docs/${f}: нет paths: во frontmatter — агент её не получит; файлы, с которыми она нужна, — в paths:, иначе удалить (tests/standards/documents/references)`,
        );
    },
    violator: { name: "справка без paths:", item: "judgment.md" },
    outside: [
      {
        item: "docs/prompt-cache.md",
        reason:
          "шаг владельца: команду печатает check -g, документ объясняет человеку цену выбора",
      },
    ],
    includes: [
      "docs/testing.md",
      "docs/ci-concurrency.md",
      "docs/parallel-checkouts.md",
      "docs/bun.md",
    ],
  });

  it("`docs/testing.md` задаёт три вопроса к фреймворку и не отвечает ни за один — ответы в документации фреймворка", () => {
    const md = readFileSync(path.join(ROOT, "docs/testing.md"), "utf8");
    const section = md
      .split(/^## /m)
      .find((s) => s.startsWith("Framework: three questions"))!;
    expect(section.match(/^\d\. /gm)).toHaveLength(3); // вопросы, без ответов
    expect(section.replace(/\s+/g, " ")).toContain(
      "look up each answer in its framework's documentation",
    );
    expect(md).not.toMatch(/Next\.js|NEXT_PUBLIC|SvelteKit|Nuxt/);
  });

  it("paths: — список шаблонов во frontmatter; без frontmatter или списка шаблонов нет", () => {
    expect(
      pathsOf(
        '---\npaths:\n  - "**/*.test.*"\n  - tests/**\n---\n\n# Testing\n',
      ),
    ).toEqual(["**/*.test.*", "tests/**"]);
    expect(pathsOf("# Testing\n\npaths:\n  - x\n")).toEqual([]);
    expect(pathsOf("---\ntitle: x\n---\n")).toEqual([]);
  });
});

describe("Справки, которую агент не открывает, у скилла нет", () => {
  const skills = path.join(ROOT, "skills");

  it("У скиллов `ci-wait`, `actuals` и `task-env` нет `reference.md`: нужное агенту — в `SKILL.md`, описание команд — в `--help`", () => {
    const md = (skill: string) =>
      readdirSync(path.join(skills, skill)).filter((f) => f.endsWith(".md"));
    expect({
      "ci-wait": md("ci-wait"),
      actuals: md("actuals"),
      "task-env": md("task-env"),
    }).toEqual({
      "ci-wait": ["SKILL.md"],
      actuals: ["SKILL.md"],
      "task-env": ["SKILL.md"],
    });
    // то, без чего агент ошибается, переехало, а не пропало
    const text = (skill: string) =>
      readFileSync(path.join(skills, skill, "SKILL.md"), "utf8").replace(
        /\s+/g,
        " ",
      );
    expect(text("ci-wait")).toContain(
      "calls of at most 4 minutes (`--timeout 240`",
    );
    expect(text("actuals")).toContain(
      "**Not the task's time** — a pause that ends with input",
    );
    expect(text("task-env")).toContain("isn't necessarily its own limit");
  });

  it("справки о переносе старой спеки у скилла `spec` нет", () => {
    expect(existsSync(path.join(skills, "spec/migration.md"))).toBe(false);
  });

  // spec-existing #961: строки лежат в tests/, а их test-red берёт из головы — на коде базы они уже исправлены
  it("Строки «Оставить, потому что (#934 …)» называют только существующие md скилла", () => {
    const keep = [...new Bun.Glob("tests/capabilities/*/*.md").scanSync(ROOT)]
      .sort()
      .flatMap((file) =>
        readFileSync(path.join(ROOT, file), "utf8")
          .split("\n\n")
          .filter((p) => p.startsWith("Оставить, потому что (#934"))
          .flatMap((p) =>
            [...p.matchAll(/`([\w-]+\.md)`/g)].map(
              (m) => `${file.split("/")[2]}/${m[1]}`,
            ),
          ),
      );
    expect(keep).toContain("spec/canon.md");
    expect(keep.filter((f) => !existsSync(path.join(skills, f)))).toEqual([]);
  });
});
