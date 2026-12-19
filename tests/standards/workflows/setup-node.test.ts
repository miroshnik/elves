import { describe, expect, it } from "bun:test";

import { invariant } from "../../../skills/spec/scripts/harness.ts";
import {
  documentsOf,
  FRAGMENT_FILES,
  readFragmentFile,
} from "../../lib/yaml-fragments.ts";

interface Step {
  run?: string;
  uses?: string;
}

/** Job workflow или фрагмента: файл, шаги с `actions/setup-node` и команды `npm`; ключ — файл и путь YAML. */
interface JobItem {
  key: string;
  node: boolean;
  npm: string[];
}

const SETUP_NODE = /^actions\/setup-node@/;
/**
 * Команда npm в `run` — в начале команды: `npm publish`, `bunx --bun npm@11 publish`; `npm_config_cache=…` и «из npm» —
 * не команда.
 */
const NPM =
  /(?<=^|[\n;&|]\s*)(?:bunx\s+(?:-\S+\s+)*)?npm(?:@\S+)?\s+[^\n;&|]+/g;

/**
 * Job документа YAML; фрагмент — список шагов, без `jobs:` — одна безымянная job `steps`. Job без тела — заглушка
 * фрагмента, не job.
 */
function jobsOf(file: string, text: string): JobItem[] {
  const seen = new Map<string, number>();
  return documentsOf(file, text).flatMap((d) => {
    const doc = Bun.YAML.parse(d.text) as
      { jobs?: Record<string, { steps?: Step[] } | null> } | Step[] | null;
    const jobs: [string, Step[]][] = Array.isArray(doc)
      ? [["steps", doc]]
      : Object.entries(doc?.jobs ?? {}).flatMap(([name, j]) =>
          j ? [[`jobs.${name}`, j.steps ?? []] as [string, Step[]]] : [],
        );
    return jobs.map(([where, steps]) => {
      const n = (seen.get(where) ?? 0) + 1;
      seen.set(where, n);
      return {
        key: `${file} ${where}${n > 1 ? ` (${n})` : ""}`,
        node: steps.some(
          (s) => typeof s?.uses === "string" && SETUP_NODE.test(s.uses),
        ),
        npm: steps.flatMap((s) =>
          typeof s?.run === "string" ? (s.run.match(NPM) ?? []) : [],
        ),
      };
    });
  });
}

function violation(j: JobItem): string | null {
  if (j.node)
    return `${j.key} — ставит Node (actions/setup-node): флоу и его проекты идут под Bun, шаг oven-sh/setup-bun — весь рантайм job (tests/standards/workflows/setup-node)`;
  const npm = j.npm.find((c) => !c.startsWith("bunx --bun "));
  return npm === undefined
    ? null
    : `${j.key} — «${npm}» идёт под Node: npm — только bunx --bun npm@<версия> (tests/standards/workflows/setup-node)`;
}

const JOBS = FRAGMENT_FILES.flatMap((f) => jobsOf(f, readFragmentFile(f)));
const WITH_NODE =
  "jobs:\n  publish:\n    steps:\n      - uses: oven-sh/setup-bun@v2\n      - uses: actions/setup-node@v7\n        with: { node-version: 24 }\n      - run: npm publish\n";

describe("CI Эльфов не ставит Node: `setup-node` нет ни в `ci.yml`, ни в `npm.yml`, ни во фрагментах CI", () => {
  invariant(it, {
    registry:
      "job в .github/workflows и YAML-фрагментах skills/**/*.md и docs/*.md",
    items: JOBS,
    key: (j) => j.key,
    name: (j) => `${j.key} не ставит Node, npm — только под bunx --bun`,
    check: (j) => {
      const v = violation(j);
      if (v) throw new Error(v);
    },
    violator: {
      name: "job публикации с Node 24 ради npm publish",
      item: jobsOf("npm.yml", WITH_NODE)[0]!,
    },
    // обе job Elves: выпавшая из разбора ушла бы из реестра молча
    includes: [
      ".github/workflows/ci.yml jobs.tests",
      ".github/workflows/npm.yml jobs.publish",
    ],
  });

  // spec-existing #999: примеры на выдуманных job проверяют разбор и проверку самого стандарта — они приходят с тестом
  describe("примеры", () => {
    const steps = (run: string) =>
      jobsOf("docs/x.md", "```yaml\n- run: " + run + "\n```\n").map(violation);

    it("job с setup-node — ошибка с файлом и job, и ради `npm publish` тоже", () => {
      expect(violation(jobsOf("npm.yml", WITH_NODE)[0]!)).toStartWith(
        "npm.yml jobs.publish — ставит Node (actions/setup-node)",
      );
    });

    it("голый `npm` и `bunx npm` без `--bun` — ошибка с командой; `bunx --bun npm@11 publish` — нет", () => {
      for (const run of [
        "npm publish",
        "bunx npm@11 publish",
        "bun install && npm publish",
      ])
        expect(steps(run)).toEqual([
          expect.stringMatching(
            /^docs\/x\.md steps — «.*npm.* publish» идёт под Node/,
          ),
        ]);
      expect(steps("bunx --bun npm@11 publish")).toEqual([null]);
    });

    it("реестр npm в прозе шага и переменная `npm_config_cache` — не команда npm", () => {
      expect(steps('echo "the package comes from npm registry"')).toEqual([
        null,
      ]);
      expect(steps("npm_config_cache=.cache bun install")).toEqual([null]);
    });
  });
});
