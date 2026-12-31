import { readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, setDefaultTimeout } from "bun:test";

import { invariant, source } from "../../../skills/spec/scripts/harness.ts";
import type { SourceFile } from "../../../skills/spec/scripts/harness.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import { committedFiles, gitRepo, tmpDir, writeTree } from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

/** Старое имя флоу: `ai-dev` в путях, именах и прозе, `AI_DEV_*` в переменных — в любом регистре. */
const OLD = /(?<![\p{L}\d])ai[-_]dev/giu;
const hasOld = (s: string) => s.search(OLD) >= 0;

/**
 * Файлы флоу — то, что ставит install в проект и на машину (канон, справочники, скиллы), установщик, README и
 * package.json. Тесты — вне охвата: старое имя в них — данные.
 */
const FLOW = [
  "AGENTS.md",
  "claude",
  "docs",
  "skills",
  "bin",
  "README.md",
  "package.json",
];

/**
 * Файлы флоу от корня, по порядку, — те, что попадают в коммит: страницы `docs/spec` после локального `spec:doc`
 * называют старое имя в названиях тестов, а в CI их ещё нет (#579).
 */
const flowFiles = (root = ROOT, roots = FLOW): string[] =>
  committedFiles(root, roots);

/** Часть флоу — файл или каталог из FLOW со своими файлами. */
interface Area {
  root: string;
  files: SourceFile[];
}

const area = (root: string, files: SourceFile[]): Area => ({ root, files });

/** Старое имя в файле — `файл:строка — строка`, в пути — `файл (путь файла)`. */
function found(f: SourceFile): string[] {
  const out = hasOld(f.file) ? [`${f.file} (путь файла)`] : [];
  f.text.split("\n").forEach((line, i) => {
    if (hasOld(line)) out.push(`${f.file}:${i + 1} — ${line.trim()}`);
  });
  return out;
}

const AREAS: Area[] = FLOW.map((root) =>
  area(
    root,
    flowFiles(ROOT, [root]).map((file) => ({ file, text: read(file) })),
  ),
);

describe("Старого имени ai-dev в файлах флоу нет", () => {
  invariant(it, {
    registry: "части флоу — bin, skills, канон, docs, README.md, package.json",
    items: AREAS,
    key: (a) => a.root,
    name: (a) => `в ${a.root} старого имени нет`,
    check: (a) => {
      // часть без файлов — путь в FLOW неверен: её никто не читал
      if (!a.files.length)
        throw new Error(`в ${a.root} нет файлов — путь части флоу неверен`);
      const out = a.files.flatMap(found);
      if (out.length)
        throw new Error(
          `старое имя — новое имя (Elves, elves, ELVES_*):\n${out.join("\n")}`,
        );
    },
    violator: [
      {
        name: "скрипт читает прежний манифест",
        item: area("skills", [
          source(
            "skills/github/scripts/locale.ts",
            'const auto = () => read(".agents/ai-dev.json").auto;\n',
          ),
        ]),
      },
      {
        name: "справочник называет прежний каталог",
        item: area("README.md", [
          source("README.md", "Registry — `~/.config/ai-dev/repos.json`.\n"),
        ]),
      },
      {
        name: "файл скилла под прежним именем",
        item: area("skills", [
          source("skills/x/scripts/ai-dev.ts", "export {};\n"),
        ]),
      },
      {
        name: "установщик называет симлинки переименования",
        item: area("bin", [
          source(
            "bin/elves.ts",
            'const RENAME_LINKS = [".config/ai-dev", ".claude/actuals"];\n',
          ),
        ]),
      },
      { name: "часть флоу без файлов", item: area("skill", []) },
    ],
  });
});

describe("примеры", () => {
  it("old-name не читает файлы, которые git игнорирует: сгенерированный docs/spec не делает стандарт красным", () => {
    const { dir, cleanup } = tmpDir();
    try {
      gitRepo(dir).commit({
        ".gitignore": "docs/spec/\n",
        "AGENTS.md": "# Elves\n",
        "docs/gone.md": "ai-dev\n",
      });
      rmSync(path.join(dir, "docs/gone.md"));
      writeTree(dir, {
        "docs/guide.md": "The settings — `.agents/ai-dev.json`.\n",
        "docs/spec/README.md": "# ai-dev\n",
        "docs/spec/capabilities/install.md":
          "update переносит .agents/ai-dev.json\n",
        "tests/x.test.ts": 'const MANIFEST = ".agents/ai-dev.json";\n',
      });
      expect(flowFiles(dir)).toEqual(["AGENTS.md", "docs/guide.md"]);
    } finally {
      cleanup();
    }
  });
});
