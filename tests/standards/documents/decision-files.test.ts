import path from "node:path";
import { describe, expect, it } from "bun:test";

import { invariant } from "../../../skills/spec/scripts/harness.ts";
import { decisionDocs, wordsOf } from "../../lib/documents.ts";

/** Файл решения: путь от корня, текст и лимит слов; строки лимита нет — null. */
interface Decision {
  file: string;
  text: string;
  limit: number | null;
}

/**
 * Лимит слов каждого файла решения — по папке темы и имени файла: достигнутый объём с небольшим запасом. Задача, которая
 * файл ужала, опускает и лимит.
 */
const LIMITS: Record<string, Record<string, number>> = {
  "capabilities/actuals": {
    actuals: 100,
    fact: 500,
    usage: 190,
  },
  "capabilities/ci-wait": {
    "ci-wait": 18,
    wait: 800,
  },
  "capabilities/elves": {
    "agent-shell": 310,
    "cloud-session": 110,
    elves: 36,
    install: 1110,
    release: 320,
    update: 1350,
  },
  "capabilities/github": {
    github: 150,
    "github-call": 250,
    "github-guard": 300,
    "github-premerge": 700,
    "github-project": 550,
    "github-queue": 1250,
    "github-release": 600,
    "github-task": 1450,
  },
  "capabilities/slot": {
    capacity: 120,
    leftovers: 420,
    load: 160,
    queue: 390,
    runs: 180,
    slot: 60,
  },
  "capabilities/spec": {
    precommit: 470,
    spec: 160,
    "spec-diff": 180,
    "spec-doc": 300,
    "spec-harness": 180,
    "test-break": 80,
    "test-entry-points": 200,
    "test-red": 300,
    "test-shard": 210,
  },
  "capabilities/task-env": {
    stacks: 1300,
    "task-env": 100,
  },
  "standards/documents": {
    "canon-rules": 210,
    "canon-size": 310,
    "decision-files": 320,
    documents: 35,
    "flow-english": 250,
    "one-home": 310,
    "one-stack": 150,
    readme: 170,
    references: 270,
    "section-refs": 180,
  },
  "standards/exports": {
    "consumer-typecheck": 160,
    exports: 20,
    "harness-load": 180,
  },
  "standards/scripts": {
    "check-run-state": 160,
    "cli-help": 210,
    "code-checks": 150,
    "config-dir": 100,
    "exception-files": 130,
    "gh-sandbox": 170,
    "markdown-fences": 130,
    "no-env-file": 240,
    "old-name": 110,
    "origin-repo": 120,
    "package-manager": 140,
    "pr-workflow-run": 180,
    "project-manifest": 100,
    scripts: 64,
    "session-pin": 100,
    "skill-command": 120,
    "skill-imports": 200,
    "spec-names": 110,
    "task-branch": 80,
    "temp-worktree": 70,
  },
  "standards/tests": {
    "fast-tests": 200,
    "parallel-workers": 160,
    "spawn-no-jit": 130,
    "spawn-timeout": 100,
    tests: 11,
  },
  "standards/workflows": {
    "artifact-hidden-files": 100,
    "ci-concurrency": 170,
    "ci-timeouts": 150,
    "setup-node": 100,
    workflows: 19,
  },
};

const limitOf = (file: string): number | null =>
  LIMITS[path.dirname(file).replace(/^tests\//, "")]?.[
    path.basename(file, ".md")
  ] ?? null;

const DECISIONS: Decision[] = decisionDocs().map((d) => ({
  ...d,
  limit: limitOf(d.file),
}));

const checkLimit = (d: Decision) => {
  if (d.limit === null)
    throw new Error(
      `${d.file}: у файла решения нет лимита слов — строка темы и файла в LIMITS (tests/standards/documents/decision-files)`,
    );
  const words = wordsOf(d.text);
  if (words > d.limit)
    throw new Error(
      `${d.file}: ${words} слов при лимите ${d.limit} — оставить решение, причину и отвергнутое, убрать историю, замеры и пересказ --help и кода (tests/standards/documents/decision-files)`,
    );
};

describe("Файл решения — решение, причина и отвергнутое, в своём лимите слов", () => {
  invariant(it, {
    registry: "файлы решений — tests/<корень>/<тема>/*.md",
    items: DECISIONS,
    key: (d) => d.file,
    name: (d) => `${d.file} — в своём лимите слов`,
    check: checkLimit,
    violator: [
      {
        name: "файл решения длиннее своего лимита слов",
        item: {
          file: "tests/capabilities/export/export.md",
          text: "слово ".repeat(101),
          limit: 100,
        },
      },
      {
        name: "новая тема решений без лимита",
        item: {
          file: "tests/capabilities/billing/billing.md",
          text: "Счета клиентов.",
          limit: limitOf("tests/capabilities/billing/billing.md"),
        },
      },
    ],
    includes: [
      "tests/capabilities/github/github-task.md",
      "tests/standards/documents/decision-files.md",
    ],
  });

  // spec-existing #1019: лимиты и счёт слов лежат в tests/, а их test-red берёт из головы — на коде базы они те же
  it("файл решения длиннее своего лимита слов — нарушение", () => {
    const decision = (words: number): Decision => ({
      file: "tests/capabilities/export/export.md",
      text: "слово ".repeat(words),
      limit: 100,
    });
    expect(() => checkLimit(decision(101))).toThrow("101 слов при лимите 100");
    expect(() => checkLimit(decision(100))).not.toThrow();
  });

  // spec-existing #1019: лимиты и счёт слов лежат в tests/, а их test-red берёт из головы — на коде базы они те же
  it("новая тема решений без лимита — нарушение", () => {
    const file = "tests/capabilities/billing/billing.md";
    expect(() =>
      checkLimit({ file, text: "Счета клиентов.", limit: limitOf(file) }),
    ).toThrow("нет лимита слов");
  });

  invariant(it, {
    registry: "лимиты файлов решений",
    rule: "строка лимита",
    items: Object.entries(LIMITS).flatMap(([topic, files]) =>
      Object.keys(files).map((name) => `tests/${topic}/${name}.md`),
    ),
    key: (file) => file,
    name: (file) => `лимит ${file} — у существующего файла`,
    check: (file) => {
      if (!DECISIONS.some((d) => d.file === file))
        throw new Error(
          `${file}: файла решения нет — убрать строку из LIMITS (tests/standards/documents/decision-files)`,
        );
    },
    violator: {
      name: "лимит удалённого файла решения",
      item: "tests/capabilities/export/pdf.md",
    },
  });
});
