/**
 * Документы YAML, которые проекты копируют: workflow Elves и YAML-фрагменты справочников и скиллов. Общий реестр
 * мест для проверок фрагментов CI (`tests/standards/workflows/ci-concurrency`, `tests/standards/workflows/artifact-hidden-files`,
 * `tests/standards/workflows/ci-timeouts`).
 * Не спека — в документацию не попадает.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { markdownLines } from "../../skills/github/scripts/markdown.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** Документ YAML: файл от корня проекта, текст и строк в файле до документа (фрагмент в Markdown). */
export interface YamlDocument {
  file: string;
  text: string;
  offset: number;
}

export const indentOf = (l: string): number => l.length - l.trimStart().length;

/** Документы YAML файла: workflow целиком, у Markdown — блоки ```yaml со строкой начала. */
export function documentsOf(file: string, text: string): YamlDocument[] {
  if (!file.endsWith(".md")) return [{ file, text, offset: 0 }];
  const out: YamlDocument[] = [];
  const lines = markdownLines(text);
  for (const [i, open] of lines.entries()) {
    if (open.kind !== "open" || !/^ya?ml\b/.test(open.info)) continue;
    const end = lines.findIndex((l, j) => j > i && l.kind !== "code");
    const body = lines
      .slice(i + 1, end < 0 ? undefined : end)
      .map((l) =>
        l.text.slice(Math.min(indentOf(open.text), indentOf(l.text))),
      );
    out.push({ file, text: body.join("\n"), offset: i + 1 });
  }
  return out;
}

/** Файлы под каталогом от корня проекта (подкаталоги — при `deep`) с подходящим именем; скрытые и зависимости — мимо. */
function filesIn(dir: string, deep: boolean, match: RegExp): string[] {
  let entries;
  try {
    entries = readdirSync(path.join(ROOT, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules")
    .flatMap((e) =>
      e.isDirectory()
        ? deep
          ? filesIn(`${dir}/${e.name}`, deep, match)
          : []
        : match.test(e.name)
          ? [`${dir}/${e.name}`]
          : [],
    )
    .sort();
}

/** Файлы реестра: `.github/workflows/*.yml`, `skills/**\/*.md`, `docs/*.md`. */
export const FRAGMENT_FILES = [
  ...filesIn(".github/workflows", false, /\.ya?ml$/),
  ...filesIn("skills", true, /\.md$/),
  ...filesIn("docs", false, /\.md$/),
];

/** Текст файла реестра от корня проекта. */
export const readFragmentFile = (file: string): string =>
  readFileSync(path.join(ROOT, file), "utf8");
