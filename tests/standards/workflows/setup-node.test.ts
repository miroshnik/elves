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
/** Команда npm в `run`: слово в начале команды — `npm publish`; `npm_config_cache=…` и «из npm» — не команда. */
const NPM = /(?:^|[\n;&|]\s*)npm\s+\S+/;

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
          typeof s?.run === "string" && NPM.test(s.run) ? [s.run.trim()] : [],
        ),
      };
    });
  });
}

function violation(j: JobItem): string | null {
  if (!j.node || j.npm.length) return null;
  return `${j.key} — ставит Node (actions/setup-node) без команды npm: флоу и его проекты идут под Bun, шаг oven-sh/setup-bun — весь рантайм job (tests/standards/workflows/setup-node)`;
}

const JOBS = FRAGMENT_FILES.flatMap((f) => jobsOf(f, readFragmentFile(f)));
const WITH_NODE =
  "jobs:\n  tests:\n    steps:\n      - uses: oven-sh/setup-bun@v2\n      - uses: actions/setup-node@v7\n        with: { node-version: 24 }\n      - run: bun run spec:doc\n";

describe("CI Эльфов не ставит Node: в `ci.yml` нет `setup-node`; в `npm.yml` он остаётся — для `npm publish`", () => {
  invariant(it, {
    registry:
      "job в .github/workflows и YAML-фрагментах skills/**/*.md и docs/*.md",
    items: JOBS,
    key: (j) => j.key,
    name: (j) => `${j.key} ставит Node только ради команды npm`,
    check: (j) => {
      const v = violation(j);
      if (v) throw new Error(v);
    },
    violator: {
      name: "job тестов с Node 24 под раннеры проекта на Node",
      item: jobsOf("ci.yml", WITH_NODE)[0]!,
    },
    // обе job Elves: выпавшая из разбора ушла бы из реестра молча
    includes: [
      ".github/workflows/ci.yml jobs.tests",
      ".github/workflows/npm.yml jobs.publish",
    ],
  });

  // spec-existing #954: примеры на выдуманных job проверяют разбор и проверку самого стандарта — они приходят с тестом
  describe("примеры", () => {
    it("job с setup-node без команды npm — ошибка с файлом и job; с `npm publish` — нет", () => {
      expect(violation(jobsOf("ci.yml", WITH_NODE)[0]!)).toStartWith(
        "ci.yml jobs.tests — ставит Node (actions/setup-node) без команды npm",
      );
      const publish =
        'jobs:\n  publish:\n    steps:\n      - uses: actions/setup-node@v7\n      - run: bun --no-env-file bin/elves.ts pack "$GITHUB_REF_NAME"\n      - run: npm publish\n';
      expect(jobsOf("npm.yml", publish)).toEqual([
        { key: "npm.yml jobs.publish", node: true, npm: ["npm publish"] },
      ]);
      expect(jobsOf("npm.yml", publish).map(violation)).toEqual([null]);
    });

    it("реестр npm в прозе шага и переменная `npm_config_cache` — не команда npm", () => {
      const steps =
        '- uses: actions/setup-node@v7\n- run: echo "the package comes from npm registry"\n- run: npm_config_cache=.cache bun install\n';
      expect(
        jobsOf("docs/x.md", "```yaml\n" + steps + "```\n").map(violation),
      ).toEqual([expect.stringContaining("docs/x.md steps — ставит Node")]);
    });
  });
});
