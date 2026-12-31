import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, setDefaultTimeout } from "bun:test";

import {
  exceptionsIn,
  invariant,
} from "../../../skills/spec/scripts/harness.ts";
import {
  clis,
  commandsOf,
  escape,
  isolated,
  launchOf,
  mapLimit,
} from "../../lib/cli.ts";
import type { Cli } from "../../lib/cli.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
/** Столько слов подряд в двух документах — повтор: короче совпадают имена команд и обороты. */
const RUN = 8;
/** Процессов справки разом. */
const PARALLEL = 4;

/** Документ флоу: файл от корня или справка — `github task new --help`. */
interface Doc {
  name: string;
  text: string;
  /**
   * Строки синтаксиса и кодов выхода в справке команды: флаги и коды у команд одного скрипта общие, и одно другому — не
   * повтор.
   */
  syntax?: Set<number>;
}

/**
 * Дома знания: вид документа → что в нём живёт. Строка таблицы «Дом» в one-home.md начинается с имени дома; у md решений
 * документов в реестре нет — они на языке проекта, и дословный счёт их не видит.
 */
const HOMES: { home: string; holds: string; is: (name: string) => boolean }[] =
  [
    {
      home: "ядро канона",
      holds: "правило",
      is: (n) => n === "AGENTS.md" || n === "claude/CLAUDE.md",
    },
    {
      home: "`--help` команды",
      holds: "как звать команду и что она делает",
      is: (n) => n.endsWith(" --help"),
    },
    {
      home: "`SKILL.md`",
      holds: "когда звать скилл и на чём агент ошибается без подсказки",
      is: (n) => n.endsWith("/SKILL.md"),
    },
    {
      home: "md решения",
      holds: "что решено и почему, отвергнутое",
      is: (n) => n.startsWith("tests/"),
    },
    {
      home: "README",
      holds: "что такое Эльфы и как их поставить",
      is: (n) => n === "README.md",
    },
    {
      home: "справка: `reference.md`, `docs/*.md`",
      holds: "только то, у чего нет другого дома",
      is: (n) =>
        /^(?:docs|skills)\/.*\.md$/.test(n) && !n.endsWith("/SKILL.md"),
    },
  ];
const homesOf = (name: string): string[] =>
  HOMES.filter((h) => h.is(name)).map((h) => h.home);

/** Слово документа — без разметки, знаков и регистра — и его строка. */
interface Word {
  word: string;
  line: number;
}

/** Слова документа: буквы и цифры, внутри слова — дефис, точка, подчёркивание, косая черта и апостроф (`no-env-file`, `isn't`). */
const wordsOf = (text: string): Word[] =>
  text
    .split("\n")
    .flatMap((l, i) =>
      [
        ...l
          .toLowerCase()
          .matchAll(/[\p{L}\p{N}]+(?:[-._/'’]+[\p{L}\p{N}]+)*/gu),
      ].map((m) => ({ word: m[0], line: i + 1 })),
    );

/** Где последовательность из RUN слов стоит в каждом документе: документ → строка; место вне синтаксиса важнее. */
interface Place {
  line: number;
  syntax: boolean;
}
type Index = Map<string, Map<string, Place>>;
const sequence = (words: Word[], at: number) =>
  words
    .slice(at, at + RUN)
    .map((w) => w.word)
    .join(" ");

function indexOf(docs: Doc[]): Index {
  const index: Index = new Map();
  for (const d of docs) {
    const words = wordsOf(d.text);
    for (let i = 0; i + RUN <= words.length; i++) {
      const key = sequence(words, i);
      const at = index.get(key) ?? new Map<string, Place>();
      if (at.get(d.name)?.syntax ?? true)
        at.set(d.name, { line: words[i]!.line, syntax: isSyntax(d, words, i) });
      index.set(key, at);
    }
  }
  return index;
}

/** Последовательность слов начинается или кончается в синтаксисе или в кодах выхода. */
const isSyntax = (d: Doc, words: Word[], at: number) =>
  [words[at]!, words[at + RUN - 1]!].some((w) => d.syntax?.has(w.line));

/** Повтор: строка документа, второе место и первые слова. */
interface Repeat {
  line: number;
  other: string;
  otherLine: number;
  words: string;
}

/** Повторы документа в других: соседние последовательности одного второго документа — один повтор. */
function repeatsOf(doc: Doc, index: Index): Repeat[] {
  const words = wordsOf(doc.text);
  const out: Repeat[] = [];
  let before = new Set<string>();
  for (let i = 0; i + RUN <= words.length; i++) {
    const key = sequence(words, i);
    const here = new Set<string>();
    const line = words[i]!.line;
    for (const [other, place] of index.get(key) ?? []) {
      if (other === doc.name || (place.syntax && isSyntax(doc, words, i)))
        continue;
      here.add(other);
      if (!before.has(other))
        out.push({ line, other, otherLine: place.line, words: key });
    }
    before = here;
  }
  return out;
}

/** Обзор скрипта без строк синтаксиса команд, с их продолжениями: оглавление называет команду, её дом — её `--help`. */
function withoutSynopses(overview: string, launches: string[]): string {
  let inside = false;
  return overview
    .split("\n")
    .map((l) => {
      inside =
        launches.some((launch) =>
          new RegExp(`^ {2}${escape(launch)}(?= |$)`).test(l),
        ) ||
        (inside && /^ {3,}\S/.test(l));
      return inside ? "" : l;
    })
    .join("\n");
}

/** md канона, README, docs/ и скиллов. */
function files(): Doc[] {
  const docs = readdirSync(path.join(ROOT, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`);
  const skills = readdirSync(path.join(ROOT, "skills"))
    .filter((s) => existsSync(path.join(ROOT, "skills", s, "SKILL.md")))
    .flatMap((s) =>
      readdirSync(path.join(ROOT, "skills", s))
        .filter((f) => f.endsWith(".md"))
        .map((f) => `skills/${s}/${f}`),
    );
  return ["AGENTS.md", "claude/CLAUDE.md", "README.md", ...docs, ...skills].map(
    (name) => ({ name, text: read(name) }),
  );
}

/** Справка одной команды; справка не напечаталась — ошибка, а не документ без повторов. */
async function helpOf(cli: Cli, command: string): Promise<string> {
  const r = await isolated(cli, [
    ...command.split(" ").filter(Boolean),
    "--help",
  ]);
  if (r.code !== 0 || !r.stdout.trim())
    throw new Error(
      `${cli.name} ${command} --help: код ${r.code}, справки нет: ${r.stderr.slice(-300)}`,
    );
  return r.stdout;
}

/**
 * Тексты `--help`: обзор скрипта и справка каждой его команды — отдельные документы. `elves spec-doc --help` — справка
 * самого `spec-doc`, а не второй документ.
 */
async function helps(): Promise<Doc[]> {
  const all = clis();
  const own = new Set(all.map((c) => c.name));
  const scripts = await mapLimit(all, PARALLEL, async (cli) => ({
    cli,
    overview: await helpOf(cli, ""),
  }));
  const overviews = scripts.map(({ cli, overview }) => {
    const launches = commandsOf(cli.name, overview).map((c) =>
      launchOf(cli.name, c, overview),
    );
    return launches.length
      ? {
          name: `${cli.name} --help`,
          text: withoutSynopses(overview, launches),
        }
      : command(cli.name, overview);
  });
  const commands = scripts.flatMap(({ cli, overview }) =>
    commandsOf(cli.name, overview)
      .filter((c) => cli.name !== "elves" || !own.has(c.split(" ")[0]!))
      .map((c) => ({ cli, c })),
  );
  return [
    ...overviews,
    ...(await mapLimit(commands, PARALLEL, async ({ cli, c }) =>
      command(`${cli.name} ${c}`, await helpOf(cli, c)),
    )),
  ];
}
/** Справка команды: первый абзац — синтаксис, «Exit codes: …» до пустой строки — коды выхода (стандарт cli-help). */
function command(name: string, text: string): Doc {
  let inside = true;
  const syntax = text.split("\n").flatMap((l, i) => {
    inside = l.startsWith("Exit codes: ") || (inside && l !== "");
    return inside ? [i + 1] : [];
  });
  return { name: `${name} --help`, text, syntax: new Set(syntax) };
}

const DOCS: Doc[] = [...files(), ...(await helps())];
const INDEX = indexOf(DOCS);

const check = (doc: Doc) => {
  const found = repeatsOf(doc, INDEX);
  if (!found.length) return;
  const places = found.map(
    (r) =>
      `  ${doc.name}:${r.line} ⇄ ${r.other}:${r.otherLine} — «${r.words}…»`,
  );
  throw new Error(
    [
      `${doc.name}: текст есть и в другом документе — оставить в одном доме, из второго убрать (tests/standards/documents/one-home)`,
      ...places,
    ].join("\n"),
  );
};

/** Восемь слов правила канона — в чужом документе. */
const stolen = read("AGENTS.md")
  .split("\n")
  .find((l) => wordsOf(l).length >= RUN)!;

describe("У каждого факта один дом: текст одного документа флоу не повторён в другом", () => {
  invariant(it, {
    registry:
      "документы флоу — md канона, README, docs/ и скиллов, тексты --help",
    items: DOCS,
    key: (d) => d.name,
    name: (d) => `${d.name} не повторяет другие документы`,
    check,
    exceptions: exceptionsIn(),
    violator: {
      name: "справка с фразой канона",
      item: { name: "docs/x.md", text: `# X\n\n${stolen}\n` },
    },
    includes: [
      "AGENTS.md",
      "claude/CLAUDE.md",
      "README.md",
      "docs/testing.md",
      "skills/github/SKILL.md",
      "skills/github/reference.md",
      "skills/spec/canon.md",
      "github --help",
      "github task new --help",
      "spec-doc --help",
      "elves install --help",
      "ci-wait merged --help",
    ],
  });

  invariant(it, {
    registry:
      "документы флоу — md канона, README, docs/ и скиллов, тексты --help",
    rule: "дом",
    items: DOCS,
    key: (d) => d.name,
    name: (d) => `${d.name} — ${homesOf(d.name).join(", ") || "дом не назван"}`,
    check: (d) => {
      const homes = homesOf(d.name);
      if (homes.length !== 1)
        throw new Error(
          `${d.name}: домов — ${homes.length} (${homes.join(", ")}), а нужен один — строка в HOMES и в таблице one-home.md (tests/standards/documents/one-home)`,
        );
    },
    violator: {
      name: "документ вне домов",
      item: { name: "guides/x.md", text: "" },
    },
  });

  // spec-existing #963: предмет и разбор стандарта лежат в tests/, их test-red берёт из головы — на коде базы они те же
  describe("правило и примеры", () => {
    const docs = (...texts: string[]): Doc[] =>
      texts.map((text, i) => ({ name: `docs/${"abc"[i]}.md`, text }));
    const repeats = (all: Doc[]) => repeatsOf(all[0]!, indexOf(all));

    it("one-home.md называет дом каждого вида знания", () => {
      const rows = read("tests/standards/documents/one-home.md")
        .split("\n")
        .filter((l) => l.startsWith("|"))
        .map((l) => l.replace(/ +/g, " "));
      expect(
        HOMES.filter((h) => !rows.includes(`| ${h.holds} | ${h.home} |`)).map(
          (h) => h.home,
        ),
      ).toEqual([]);
    });

    it("восемь слов подряд в двух документах — повтор с обоими местами, семь — нет; разметка, знаки, регистр и переносы не в счёт", () => {
      const other = "# B\n\none, two three four five six seven eight";
      expect(
        repeats(
          docs("x\n**One** two `three`\nfour — five; SIX seven eight", other),
        ),
      ).toEqual([
        {
          line: 2,
          other: "docs/b.md",
          otherLine: 3,
          words: "one two three four five six seven eight",
        },
      ]);
      expect(repeats(docs("one two three four five six seven", other))).toEqual(
        [],
      );
    });

    it("длинный повтор — один, а не по числу последовательностей; повтор в двух документах — два", () => {
      const text = "one two three four five six seven eight nine ten";
      expect(repeats(docs(text, text, text)).map((r) => r.other)).toEqual([
        "docs/b.md",
        "docs/c.md",
      ]);
    });

    it("повтор внутри одного документа — не нарушение", () => {
      expect(
        repeats(
          docs(
            "one two three four five six seven eight\none two three four five six seven eight",
          ),
        ),
      ).toEqual([]);
    });

    it("строка синтаксиса команды в оглавлении `--help`, с продолжением, — не повтор; проза оглавления — в счёт", () => {
      const overview =
        "x — tools\n\n  x run <N> [--force]\n      [--dry-run]\n  y is prose\n\nx <command> --help";
      expect(withoutSynopses(overview, ["x run"])).toBe(
        "x — tools\n\n\n\n  y is prose\n\nx <command> --help",
      );
    });

    it("общие коды выхода в справках двух команд — не повтор, они же в SKILL.md — повтор", () => {
      const codes = "Exit codes: 0 — done, 1 — an error, 2 — a wrong call.";
      const all = [
        command("x a", `x a\n\nRuns a.\n${codes}\n\nExamples:\n  x a\n`),
        command("x b", `x b\n\nRuns b.\n${codes}\n\nExamples:\n  x b\n`),
      ];
      expect(repeats(all)).toEqual([]);
      expect(
        repeats([...all, { name: "skills/x/SKILL.md", text: codes }]).map(
          (r) => r.other,
        ),
      ).toEqual(["skills/x/SKILL.md"]);
    });

    it("общие флаги в синтаксисе двух команд — не повтор, тот же синтаксис в SKILL.md — повтор", () => {
      const synopsis =
        "[--repo r] [--context name] [--interval 20] [--timeout 1200]";
      const all = [
        command("x a", `x a ${synopsis}\n\nA.\n`),
        command("x b", `x b ${synopsis}\n\nB.\n`),
      ];
      expect(repeats(all)).toEqual([]);
      expect(
        repeats([...all, { name: "skills/x/SKILL.md", text: synopsis }]).map(
          (r) => r.other,
        ),
      ).toEqual(["skills/x/SKILL.md"]);
    });
  });
});
