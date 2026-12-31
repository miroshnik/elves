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
 * Лимит слов каждого файла решения — по папке темы и имени файла. Тема, переписанная по формату decision-files.md, держит
 * достигнутое; у остальных — число по факту на 2026-12-31: расти им нельзя, а задача, которая тему ужала, опускает его.
 */
const LIMITS: Record<string, Record<string, number>> = {
  "capabilities/actuals": {
    actuals: 164,
    fact: 1321,
    usage: 424,
  },
  "capabilities/ci-wait": {
    "ci-wait": 18,
    wait: 2160,
  },
  "capabilities/elves": {
    "agent-shell": 613,
    "cloud-session": 217,
    elves: 36,
    install: 2558,
    release: 540,
    update: 3739,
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
    capacity: 287,
    leftovers: 763,
    load: 337,
    queue: 824,
    runs: 433,
    slot: 70,
  },
  "capabilities/spec": {
    precommit: 1134,
    spec: 194,
    "spec-diff": 281,
    "spec-doc": 520,
    "spec-harness": 354,
    "test-break": 107,
    "test-entry-points": 350,
    "test-red": 590,
    "test-shard": 508,
  },
  "capabilities/task-env": {
    stacks: 3475,
    "task-env": 96,
  },
  "standards/documents": {
    "canon-rules": 379,
    "canon-size": 597,
    "decision-files": 350,
    documents: 35,
    "flow-english": 468,
    "one-home": 585,
    "one-stack": 264,
    readme: 280,
    references: 464,
    "section-refs": 394,
  },
  "standards/exports": {
    "consumer-typecheck": 280,
    exports: 20,
    "harness-load": 313,
  },
  "standards/scripts": {
    "check-run-state": 449,
    "cli-help": 476,
    "code-checks": 240,
    "config-dir": 272,
    "exception-files": 302,
    "gh-sandbox": 285,
    "markdown-fences": 228,
    "no-env-file": 632,
    "old-name": 212,
    "origin-repo": 263,
    "package-manager": 458,
    "pr-workflow-run": 541,
    "project-manifest": 273,
    scripts: 64,
    "session-pin": 251,
    "skill-command": 213,
    "skill-imports": 530,
    "spec-names": 184,
    "task-branch": 218,
    "temp-worktree": 373,
  },
  "standards/tests": {
    "fast-tests": 425,
    "parallel-workers": 335,
    "spawn-no-jit": 210,
    "spawn-timeout": 147,
    tests: 11,
  },
  "standards/workflows": {
    "artifact-hidden-files": 177,
    "ci-concurrency": 297,
    "ci-timeouts": 481,
    "setup-node": 168,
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
