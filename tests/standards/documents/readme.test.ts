import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { proseLines } from "../../../skills/github/scripts/markdown.ts";
import { invariant } from "../../../skills/spec/scripts/harness.ts";
import { clis, commandsOf, isolated, mapLimit } from "../../lib/cli.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Что ставит флоу и что README обязан назвать: ключ, название теста и признак упоминания. */
interface Part {
  key: string;
  name: string;
  mention: RegExp;
}

const skill = (name: string): Part => ({
  key: `skills/${name}`,
  name: `скилл ${name} — со ссылкой на skills/${name}/SKILL.md`,
  mention: new RegExp(`\\]\\(skills/${escape(name)}/SKILL\\.md\\)`),
});
// в README команда установщика — строкой запуска: `bunx @miroshnik/elves check -g` или `bun …/bin/elves.ts release`
const command = (name: string): Part => ({
  key: `elves ${name}`,
  name: `команда установщика ${name} названа`,
  mention: new RegExp(`elves(?:\\.ts)? ${escape(name)}\\b`),
});
const script = (skillName: string, name: string): Part => ({
  key: `skills/${skillName}/scripts/${name}`,
  name: `скрипт ${name} скилла ${skillName} назван`,
  mention: new RegExp(`\`${escape(name)}[\` .]`),
});
// подкоманда в README — в коде: отдельно (`actuals fact`) или перечнем через «|» (`github task new | status | drop`)
const subcommand = (scriptName: string, words: string[]): Part => ({
  key: `${scriptName} ${words.join(" ")}`,
  name: `подкоманда ${scriptName} ${words.join(" ")} названа`,
  mention: new RegExp(
    `\`${escape([scriptName, ...words.slice(0, -1)].join(" "))}(?: [a-z0-9-]+ \\|)* ${escape(words[words.length - 1]!)}[\` ]`,
  ),
});
const reference = (file: string): Part => ({
  key: `docs/${file}`,
  name: `справочник docs/${file} — со ссылкой`,
  mention: new RegExp(`\\]\\(docs/${escape(file)}\\)`),
});

/** Исполняемые скрипты скиллов — со строкой #!: библиотеки скилла (harness.ts, speclib.ts) README не перечисляет. */
const SKILL_CLIS = clis().filter((c) => c.file.startsWith("skills/"));
/** Обзор каждого скрипта — его `--help`: оттуда команды, как их видит агент. */
const OVERVIEWS = new Map(
  (
    await mapLimit(
      clis(),
      8,
      async (c) => [c.name, (await isolated(c, ["--help"])).stdout] as const,
    )
  ).map(([n, o]) => [n, o]),
);

/** Реестр из кода: скиллы, команды из справки установщика, исполняемые скрипты скиллов, справочники docs/. */
function parts(): Part[] {
  const skills = readdirSync(path.join(ROOT, "skills")).filter((n) =>
    existsSync(path.join(ROOT, "skills", n, "SKILL.md")),
  );
  // скрипт скилла в обзоре `elves` — не команда установщика: README называет его у скилла, а как его звать — один раз
  const own = new Set(SKILL_CLIS.map((c) => c.name));
  const commands = commandsOf("elves", OVERVIEWS.get("elves") ?? "").filter(
    (c) => !own.has(c.split(" ")[0]!),
  );
  const scripts = SKILL_CLIS.map((c) => script(c.file.split("/")[1]!, c.name));
  const references = readdirSync(path.join(ROOT, "docs")).filter((n) =>
    n.endsWith(".md"),
  );
  return [
    ...skills.map(skill),
    ...commands.map(command),
    ...scripts,
    ...references.map(reference),
  ];
}

/**
 * Подкоманды из обзора скрипта: слова после его имени до первого аргумента — `  github task close <N>` → `task close`;
 * цифра в слове — его часть (`task-env e2e`).
 */
const subcommandsOf = (scriptName: string, overview: string): Part[] =>
  commandsOf(scriptName, overview).map((words) =>
    subcommand(scriptName, words.split(" ")),
  );

/** Реестр из кода: подкоманды из обзора каждого исполняемого скрипта скилла; скрипт без подкоманд назван как скрипт. */
const subcommands = (): Part[] =>
  SKILL_CLIS.flatMap((c) => subcommandsOf(c.name, OVERVIEWS.get(c.name) ?? ""));

/** Якоря заголовков, как их строит GitHub: текст без разметки и пунктуации, пробел — дефис, повтор — `-1`, `-2`. */
function anchors(md: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const line of proseLines(md)) {
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
    if (!h) continue;
    const text = h
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, "");
    const base = text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
      .replace(/ /g, "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

/** Битые ссылки README: файл не существует или в нём нет раздела с таким якорем. Внешние ссылки — вне правила. */
function brokenLinks(
  md: string,
  file: (rel: string) => string | null,
): string[] {
  const links = proseLines(md).flatMap((line) =>
    [
      ...line.matchAll(
        /\]\(([^)\s]+)(?:\s+"[^"]*")?\)|(?:href|src)="([^"]+)"/g,
      ),
    ].map((m) => (m[1] ?? m[2])!),
  );
  const out: string[] = [];
  for (const link of links) {
    if (/^[a-z][a-z+.-]*:/i.test(link)) continue;
    const [target = "", hash] = link.split("#");
    const text = target ? file(target.replace(/\/$/, "")) : md;
    if (text === null) {
      out.push(`${link}: нет файла ${target}`);
      continue;
    }
    if (hash === undefined || !(target.endsWith(".md") || !target)) continue;
    const anchor = decodeURIComponent(hash);
    if (!anchors(text).has(anchor))
      out.push(`${link}: нет раздела #${anchor} в ${target || "README.md"}`);
  }
  return out;
}

/** Файл или каталог репозитория: текст файла, "" для каталога, null — нет такого. */
function repoFile(rel: string): string | null {
  const full = path.join(ROOT, rel);
  if (!existsSync(full)) return null;
  try {
    return readFileSync(full, "utf8");
  } catch {
    return "";
  }
}

/** Раздел `## <title>` вне блоков кода — его строки до следующего `## `; нет раздела — "". */
function sectionOf(md: string, title: string): string {
  const lines = proseLines(md);
  const start = lines.findIndex((l) => l.trim() === `## ${title}`);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n");
}

const README = read("README.md");

describe("README представляет флоу по имени", () => {
  it("README начинается с заголовка Elves и слогана Elves at work", () => {
    const lines = proseLines(README)
      .map((l) => l.trim())
      .filter((l) => l && !/^<[^>]*>$/.test(l));
    expect(lines[0]).toBe("# Elves");
    expect(lines[1]?.replace(/^[*_]+|[*_]+$/g, "")).toBe("Elves at work");
  });

  it("README называет стек флоу — Claude Code, Bun и GitHub — в строке под слоганом и в «What it is», с Playwright для e2e и проверкой elves check", () => {
    expect(README).toMatch(/^For Claude Code, Bun and GitHub$/m);
    const what = sectionOf(README, "What it is");
    for (const part of [
      "**Claude Code, Bun and GitHub**",
      "**Claude Code**",
      "**Bun**",
      "**GitHub**",
      "Playwright",
      "`elves check`",
    ])
      expect(what).toContain(part);
  });
});

describe("README называет всё, что ставит флоу, и не ссылается на то, чего нет", () => {
  invariant(it, {
    registry: "скиллы, команды установщика и скиллов, справочники docs/",
    items: parts(),
    key: (p) => p.key,
    name: (p) => `README: ${p.name}`,
    check: (p) => {
      if (!p.mention.test(README))
        throw new Error(
          `README не называет ${p.key} — допиши его в README (tests/standards/documents/readme)`,
        );
    },
    violator: {
      name: "скилл, которого README не называет",
      item: skill("billing"),
    },
    includes: [
      "skills/spec",
      "elves install",
      "elves release",
      "skills/spec/scripts/test-break",
      "skills/ci-wait/scripts/ci-wait",
      "docs/testing.md",
    ],
  });

  invariant(it, {
    registry: "подкоманды скриптов скиллов",
    items: subcommands(),
    key: (p) => p.key,
    name: (p) => `README: ${p.name}`,
    check: (p) => {
      if (!p.mention.test(README))
        throw new Error(
          `README не называет подкоманду ${p.key} — допиши её в строку команд скилла в README (tests/standards/documents/readme)`,
        );
    },
    violator: {
      name: "подкоманда, которой README не называет",
      item: subcommand("github", ["task", "archive"]),
    },
    includes: ["github task close", "actuals period"],
  });

  it("Как поставить и обновить Эльфов, сказано один раз — в README: `docs/installation.md` удалён, подробности команд — в их `--help`", () => {
    expect(existsSync(path.join(ROOT, "docs/installation.md"))).toBe(false);
    const section = /^## Installation\n([\s\S]*?)^## /m.exec(README)![1]!;
    for (const part of [
      "@miroshnik/elves install -g ",
      "@miroshnik/elves install ",
      "@miroshnik/elves check -g",
      "@miroshnik/elves update -g",
      "`--help`",
      "install -g --link",
    ])
      expect(section).toContain(part);
  });

  it("`elves install --help`, `check --help` и `update --help` называют коды выхода и не пересказывают историю — причины в md решений", async () => {
    const elves = clis().find((c) => c.name === "elves")!;
    for (const command of ["install", "check", "update"]) {
      const text = (await isolated(elves, [command, "--help"])).stdout;
      expect({ command, codes: text.includes("Exit codes: 0 — ") }).toEqual({
        command,
        codes: true,
      });
      expect({
        command,
        history: text.match(
          /#\d+|a previous version put|someone\s+else's elves|~\/\.agents/g,
        ),
      }).toEqual({ command, history: null });
    }
  });

  it("относительные ссылки и якоря README ведут на существующие файлы и разделы", () => {
    expect(brokenLinks(README, repoFile)).toEqual([]);
  });

  describe("примеры", () => {
    const files: Record<string, string> = {
      "AGENTS.md":
        "# Правила\n\n## Тесты и код\n\n## Спецификация — решения\n\n## Git, PR и мерж\n",
      "skills/actuals/SKILL.md": "# actuals\n",
    };
    const file = (rel: string) => files[rel] ?? null;

    it("ссылка на удалённый скилл — нарушение", () => {
      expect(
        brokenLinks("Скилл [`openspec`](skills/openspec/SKILL.md).", file),
      ).toEqual([
        "skills/openspec/SKILL.md: нет файла skills/openspec/SKILL.md",
      ]);
    });

    it("якорь на переименованный раздел AGENTS.md — нарушение", () => {
      expect(
        brokenLinks("[спека](AGENTS.md#спецификация--тесты)", file),
      ).toEqual([
        "AGENTS.md#спецификация--тесты: нет раздела #спецификация--тесты в AGENTS.md",
      ]);
    });

    it("якоря — как у GitHub: тире и пунктуация выпадают, пробел — дефис, повтор — с номером", () => {
      expect(
        brokenLinks(
          "[a](AGENTS.md#спецификация--решения) [b](AGENTS.md#git-pr-и-мерж) [c](skills/actuals/SKILL.md)",
          file,
        ),
      ).toEqual([]);
      expect([
        ...anchors(
          "## Оценка и факт — скилл `actuals`\n## Итог\n## Итог\n```\n## не заголовок\n```\n",
        ),
      ]).toEqual(["оценка-и-факт--скилл-actuals", "итог", "итог-1"]);
    });

    it("подкоманды — слова справки после имени скрипта до первого аргумента, без повторов", () => {
      const usage =
        "actuals — оценка\n\n  actuals fact <N> [--write]\n  actuals fact --sweep\n  actuals period --since DATE\n  chart [--repo o/r]\n";
      expect(subcommandsOf("actuals", usage).map((p) => p.key)).toEqual([
        "actuals fact",
        "actuals period",
      ]);
      expect(subcommandsOf("chart", usage)).toEqual([]);
    });

    it("подкоманда названа отдельно или в перечне через «|»; перечень без неё и слово вне кода — нарушение", () => {
      const close = subcommand("github", ["task", "close"]).mention;
      expect(close.test("`github task close`")).toBe(true);
      expect(
        close.test(
          "`github task new | status | drop | close` · `github pr labels`",
        ),
      ).toBe(true);
      expect(
        close.test("`github task new | status | drop` · `github pr labels`"),
      ).toBe(false);
      expect(close.test("github task close закрывает задачу")).toBe(false);
    });

    it("цифра в слове подкоманды — его часть: `e2e` из справки — подкоманда `e2e`, названная в перечне", () => {
      const parts = subcommandsOf(
        "task-env",
        "  task-env up             …\n  task-env e2e            …\n  task-env down [<N>]     …\n",
      );
      expect(parts.map((p) => p.key)).toEqual([
        "task-env up",
        "task-env e2e",
        "task-env down",
      ]);
      expect(
        parts[1]!.mention.test(
          "`task-env up | e2e | down` · `task-env check [<dir>]`",
        ),
      ).toBe(true);
      expect(parts[1]!.mention.test("`task-env up | down`")).toBe(false);
    });

    it("внешняя ссылка и ссылка в блоке кода — вне правила", () => {
      expect(
        brokenLinks(
          "[docs](https://agentskills.io/#x)\n```\n[нет](nowhere.md)\n```\n",
          file,
        ),
      ).toEqual([]);
    });
  });
});
