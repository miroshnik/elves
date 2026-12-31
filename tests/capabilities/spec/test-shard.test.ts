import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import { REPO } from "../../lib/elves.ts";
import { exitOf, SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import {
  fakeGh,
  type GhArtifact,
  ghRun,
  type GhRun,
  runScript,
  tmpDir,
  writeTree,
} from "../../lib/spec.ts";
import { documentsOf, readFragmentFile } from "../../lib/yaml-fragments.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

let dir: string;
let cleanup: () => void;
beforeEach(() => ({ dir, cleanup } = tmpDir()));
afterEach(() => cleanup());

/** Файлы прогона — листинг Playwright (`playwright test --list --reporter=json`); возвращает имя файла листинга. */
function list(files: string[], name = "list.json", rootDir = ""): string {
  writeTree(dir, {
    [name]: JSON.stringify({
      config: { rootDir },
      suites: files.map((file) => ({ title: file, file, specs: [] })),
    }),
  });
  return name;
}

// пути в отчёте — абсолютные чужой машины: артефакт прошлого прогона CI
const CI = "/home/runner/work/app/app";

/** JSON Playwright прошлого прогона: файл → длительность, с. */
function lastReport(
  seconds: Record<string, number>,
  name = "report.json",
): string {
  const suites = Object.entries(seconds).map(([file, s]) => ({
    title: file,
    file,
    specs: [
      {
        title: "работает",
        tests: [{ projectName: "app", results: [{ duration: s * 1000 }] }],
      },
    ],
  }));
  writeTree(dir, {
    [name]: JSON.stringify({ config: { rootDir: CI }, suites }),
  });
  return name;
}

/** Шард k из n: код, фильтры из stdout, stderr. */
function shard(k: number, n: number, ...args: string[]) {
  const r = runScript(
    "test-shard",
    ["--shard", `${k}/${n}`, "--runner", "playwright", ...args],
    dir,
  );
  return { ...r, filters: r.stdout.split("\n").filter(Boolean) };
}
const shards = (n: number, ...args: string[]) =>
  Array.from({ length: n }, (_, i) => shard(i + 1, n, ...args));
/** Фильтр файла: регулярное выражение Playwright до конца пути. */
const pw = (file: string) => `/(^|\\/)${file.replace(/[./]/g, "\\$&")}$/`;

const HEAVY = "tests/capabilities/video";
const LIGHT = "tests/capabilities/login";

// подряд по пути: первый шард — a, b, c (60 с), второй — d и оба тяжёлых (210 с)
const SECONDS = {
  [`${HEAVY}/encode.e2e.ts`]: 100,
  [`${HEAVY}/transcode.e2e.ts`]: 90,
  [`${LIGHT}/a.e2e.ts`]: 20,
  [`${LIGHT}/b.e2e.ts`]: 20,
  [`${LIGHT}/c.e2e.ts`]: 20,
  [`${LIGHT}/d.e2e.ts`]: 20,
};

/**
 * Флаг Playwright `--shard` на время не смотрит: он делит сьют подряд по числу тестов, и тяжёлые тесты одной
 * папки достаются одному шарду. `bun test` делит файлы по временам сам (`--shard` с `--timings`). Раскладка
 * `test-shard` жадная: файлы от самого долгого — в самый лёгкий шард, по длительностям из отчётов прошлого зелёного
 * прогона.
 */
describe("Шард CI получает файлы по длительностям прошлого прогона, а не по числу тестов", () => {
  it("шард получает файлы по длительностям прошлого прогона, а не подряд по пути", () => {
    const [one, two] = shards(
      2,
      "--list",
      list(Object.keys(SECONDS)),
      "--report",
      lastReport(SECONDS),
    );
    expect(one!.filters).toEqual(
      [`${LIGHT}/b.e2e.ts`, `${LIGHT}/d.e2e.ts`, `${HEAVY}/encode.e2e.ts`].map(
        pw,
      ),
    );
    expect(two!.filters).toEqual(
      [
        `${LIGHT}/a.e2e.ts`,
        `${LIGHT}/c.e2e.ts`,
        `${HEAVY}/transcode.e2e.ts`,
      ].map(pw),
    );
    expect([one!.code, one!.stderr]).toEqual([
      0,
      "test-shard: shard 1/2 — 3 of 6 files, 140 s of 270 s by the last green run\n",
    ]);
    expect([two!.code, two!.stderr]).toEqual([
      0,
      "test-shard: shard 2/2 — 3 of 6 files, 130 s of 270 s by the last green run\n",
    ]);
  });

  it("каждый тестовый файл попадает ровно в один шард", () => {
    const files = Array.from(
      { length: 25 },
      (_, i) => `tests/capabilities/f${String(i).padStart(2, "0")}/f.e2e.ts`,
    );
    // пять файлов без замера — новые
    const seconds = Object.fromEntries(
      files.slice(5).map((f, i) => [f, ((i * 7) % 13) + 1]),
    );
    const got = shards(
      4,
      "--list",
      list(files),
      "--report",
      lastReport(seconds),
    ).flatMap((s) => s.filters);
    expect(got.sort()).toEqual(files.map(pw));
  });

  it("файл без замера получает среднюю длительность и попадает в шард", () => {
    const report = lastReport({
      [`${LIGHT}/a.e2e.ts`]: 40,
      [`${LIGHT}/b.e2e.ts`]: 20,
      [`${LIGHT}/c.e2e.ts`]: 20,
    });
    // new — новый, весит среднее ≈27 с: a (40) — в первый шард, new — во второй, b — к new, c — к a; без веса new ушёл бы к a
    const files = [
      `${LIGHT}/a.e2e.ts`,
      `${LIGHT}/b.e2e.ts`,
      `${LIGHT}/c.e2e.ts`,
      `${LIGHT}/new.e2e.ts`,
    ];
    const [one, two] = shards(2, "--list", list(files), "--report", report);
    expect(one!.filters).toEqual(
      [`${LIGHT}/a.e2e.ts`, `${LIGHT}/c.e2e.ts`].map(pw),
    );
    expect(two!.filters).toEqual(
      [`${LIGHT}/b.e2e.ts`, `${LIGHT}/new.e2e.ts`].map(pw),
    );
    expect(two!.stderr).toContain("1 without a measurement — the mean, 27 s");
  });

  it("без отчёта прошлого прогона файлы делятся поровну по числу", () => {
    const files = Array.from({ length: 7 }, (_, i) => `${LIGHT}/${i}.e2e.ts`);
    for (const report of [
      ["--report", ".test-last/.test-playwright.json"],
      [],
    ]) {
      const got = shards(3, "--list", list(files), ...report);
      expect(got.map((s) => s.filters.length)).toEqual([3, 2, 2]);
      expect(got.map((s) => s.code)).toEqual([0, 0, 0]);
      expect(got[0]!.stderr).toContain(
        "no durations of the last green run — the files are split equally by count; shard 1/3 — 3 of 7 files",
      );
      if (report.length)
        expect(got[0]!.stderr).toContain(
          "no report .test-last/.test-playwright.json — no durations from it",
        );
    }
  });

  it("длительность файла в отчёте Playwright — все результаты его тестов: проекты, повторы, вложенный describe", () => {
    const file = "tests/capabilities/checkout/checkout.e2e.ts";
    writeTree(dir, {
      // 10 + 15 + 20 + 5 с
      "playwright.json": JSON.stringify({
        config: { rootDir: `${CI}/tests` },
        suites: [
          {
            title: "capabilities/checkout/checkout.e2e.ts",
            file: "capabilities/checkout/checkout.e2e.ts",
            specs: [
              {
                title: "оплата",
                tests: [
                  {
                    projectName: "chromium",
                    results: [{ duration: 10_000 }, { duration: 15_000 }],
                  },
                  { projectName: "firefox", results: [{ duration: 20_000 }] },
                ],
              },
            ],
            suites: [
              {
                title: "корзина",
                specs: [
                  {
                    title: "пуста",
                    tests: [
                      {
                        projectName: "chromium",
                        results: [{ duration: 5_000 }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    const r = shard(
      1,
      1,
      "--list",
      list([file]),
      "--report",
      "playwright.json",
    );
    expect([r.code, r.stderr]).toEqual([
      0,
      "test-shard: shard 1/1 — 1 of 1 files, 50 s of 50 s by the last green run\n",
    ]);
  });

  // bun test делит свои шарды сам (#832), JSON Vitest и Jest — не отчёт проекта (эпик #906)
  it("отчёт не Playwright — JUnit bun test, JSON Vitest или Jest (testResults) — код 2", () => {
    const file = `${LIGHT}/a.e2e.ts`;
    writeTree(dir, {
      "vitest.json": JSON.stringify({
        testResults: [
          {
            name: `${CI}/${file}`,
            startTime: 0,
            endTime: 5_000,
            assertionResults: [{ duration: 5_000 }],
          },
        ],
      }),
      "bun.xml": `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="bun test"><testsuite name="${file}" file="${file}" tests="1" time="5"><testcase name="работает" time="5" file="${file}" /></testsuite></testsuites>\n`,
    });
    for (const [report, why] of [
      [
        "vitest.json",
        "unknown report format (expected JUnit XML from bun test or Playwright JSON)",
      ],
      [
        "bun.xml",
        "a JUnit report (expected Playwright JSON; bun test splits its shards itself — --shard with --timings)",
      ],
    ] as const) {
      const r = shard(1, 1, "--list", list([file]), "--report", report);
      expect([r.code, r.stdout, r.stderr]).toEqual([
        2,
        "",
        `test-shard: --report ${report}: ${why}\n`,
      ]);
    }
  });

  // spec-existing #1017: раздел переименован вместе с командой, а сравнение двух прогонов её имени не видит
  it("одни и те же входные данные дают одни и те же шарды", () => {
    const files = Array.from(
      { length: 12 },
      (_, i) => `tests/capabilities/c${i % 4}/f${i}.e2e.ts`,
    );
    // равные длительности — ничьи решает путь, а не порядок списка
    const report = lastReport(
      Object.fromEntries(files.map((f, i) => [f, i % 3 ? 10 : 25])),
    );
    const run = (listName: string) =>
      shards(3, "--list", listName, "--report", report).map((s) => s.stdout);
    const first = run(list(files));
    expect(run(list(files))).toEqual(first);
    expect(run(list([...files].reverse(), "reversed.json"))).toEqual(first);
  });

  it("список — листинг Playwright, его абсолютные пути — от корня; по строке на путь или другой JSON — код 2", () => {
    const r = shard(
      1,
      1,
      "--list",
      list(
        [`${LIGHT}/b.e2e.ts`, `${LIGHT}/a.e2e.ts`],
        "list.json",
        realpathSync(dir),
      ),
    );
    expect([r.code, r.filters]).toEqual([
      0,
      [`${LIGHT}/a.e2e.ts`, `${LIGHT}/b.e2e.ts`].map(pw),
    ]);
    writeTree(dir, { "lines.txt": `${LIGHT}/a.e2e.ts\n`, "other.json": "{}" });
    for (const name of ["lines.txt", "other.json"]) {
      const other = shard(1, 1, "--list", name);
      expect([other.code, other.stdout, other.stderr]).toEqual([
        2,
        "",
        `test-shard: --list ${name}: unknown format (expected playwright test --list --reporter=json)\n`,
      ]);
    }
  });

  it("шард вне 1…n, неизвестный раннер или нет списка — ошибка вызова, код 2", () => {
    const files = list([`${LIGHT}/a.e2e.ts`]);
    for (const args of [
      ["--shard", "4/3", "--runner", "playwright", "--list", files],
      ["--shard", "1/2", "--runner", "mocha", "--list", files],
      ["--shard", "1/2", "--runner", "playwright"],
    ]) {
      const r = runScript("test-shard", args, dir);
      expect([args.join(" "), r.code, r.stdout]).toEqual([
        args.join(" "),
        2,
        "",
      ]);
    }
  });

  // ветки bun в test-shard нет (#832): bun test делит файлы по временам сам; Vitest и Jest — не раннеры проекта (#906)
  it("`test-shard --runner bun` — код 2 и строка с заменой: `bun test --shard=k/n --timings=<file>… --update-timings`; vitest и jest — так же", () => {
    const files = list([`${LIGHT}/a.e2e.ts`]);
    for (const runner of ["bun", "vitest", "jest"]) {
      const r = runScript(
        "test-shard",
        ["--shard", "2/3", "--runner", runner, "--list", files],
        dir,
      );
      expect([runner, r.code, r.stdout]).toEqual([runner, 2, ""]);
      expect(r.stderr).toStartWith(
        `test-shard: --runner «${runner}»: only playwright — bun test splits its files by durations itself: bun test --shard=2/3 --timings=<file>… --update-timings\n`,
      );
    }
  });
});

// Playwright — из devDependencies Elves: во временном проекте своего node_modules нет, он — ссылка на node_modules Elves
const PLAYWRIGHT = path.join(
  path.dirname(
    createRequire(import.meta.url).resolve("@playwright/test/package.json"),
  ),
  "cli.js",
);

/**
 * Тесты проекта Playwright: вход — проект-зависимость, остальные тесты зависят от него. `e2e/a.spec.ts` — начало пути
 * `e2e/a.spec.tsx` и конец пути `e2e/sub/e2e/a.spec.ts`.
 */
const E2E = [
  "e2e/a.spec.ts",
  "e2e/a.spec.tsx",
  "e2e/sub/e2e/a.spec.ts",
  "e2e/b.spec.ts",
  "e2e/c.spec.ts",
];

function playwrightProject(): void {
  writeTree(dir, {
    "package.json": JSON.stringify({ name: "app" }),
    "playwright.config.ts":
      'export default { testDir: "e2e", projects: [{ name: "setup", testMatch: /.*\\.setup\\.ts/ }, { name: "app", testMatch: /.*\\.spec\\.ts/, dependencies: ["setup"] }] };\n',
    ...Object.fromEntries(
      ["e2e/auth.setup.ts", ...E2E].map((f) => [
        f,
        `import { test } from "@playwright/test";\n\ntest("${f}", () => {});\n`,
      ]),
    ),
  });
  symlinkSync(path.join(REPO, "node_modules"), path.join(dir, "node_modules"));
}

/** `playwright test --list --reporter=json [фильтры]` в проекте — в файл `out`: файлы по проектам. */
function playwrightList(
  out: string,
  filters: string[] = [],
): Record<string, string[]> {
  out = path.join(dir, out);
  const env = {
    ...process.env,
    PWTEST_CACHE_DIR: path.join(dir, ".playwright-cache"),
    PLAYWRIGHT_JSON_OUTPUT_NAME: out,
    CI: "1",
  };
  const r = spawnSync(
    "node",
    [PLAYWRIGHT, "test", "--list", "--reporter=json", ...filters],
    { cwd: dir, encoding: "utf8", env },
  );
  expect([exitOf(r), r.stderr]).toEqual([0, ""]);
  type Suite = { file: string; specs: { tests: { projectName: string }[] }[] };
  const report = JSON.parse(readFileSync(out, "utf8")) as { suites: Suite[] };
  const byProject: Record<string, string[]> = {};
  for (const s of report.suites)
    for (const project of new Set(
      s.specs.flatMap((spec) => spec.tests.map((t) => t.projectName)),
    ))
      (byProject[project] ??= []).push(`e2e/${s.file}`);
  return byProject;
}

/** Шарды проекта Playwright настоящим раннером: список — его, фильтры — test-shard, состав шарда — снова его список. */
function playwrightShards(n: number): Record<string, string[]>[] {
  playwrightProject();
  playwrightList(".test-files.json");
  return Array.from({ length: n }, (_, i) =>
    playwrightList(
      `shard-${i + 1}.json`,
      shard(i + 1, n, "--list", ".test-files.json").filters,
    ),
  );
}

describe("Фильтры шарда — ровно его файлы", () => {
  /**
   * Файлы шарда раннер получает фильтрами: Playwright проверяет регулярное выражение по абсолютному пути. Путь, который
   * входит в другой путь, взял бы чужой файл — тот прошёл бы в двух шардах или ни в одном.
   */
  it("фильтр шарда не захватывает файлы чужого шарда: путь, который входит в другой путь, экранирован", () => {
    // Playwright — настоящим раннером: фильтр e2e/a.spec.ts без экранирования взял бы и e2e/a.spec.tsx чужого шарда, а
    // e2e/sub/e2e/a.spec.ts он берёт и экранированным — тот идёт в его шард
    const got = playwrightShards(3).map((s) => s.app ?? []);
    expect(got.flat().sort()).toEqual([...E2E].sort());
    expect(got.find((s) => s.includes("e2e/a.spec.ts"))).toContain(
      "e2e/sub/e2e/a.spec.ts",
    );
    expect(got.find((s) => s.includes("e2e/a.spec.ts"))).not.toContain(
      "e2e/a.spec.tsx",
    );
  });

  /** Вход перед тестами — проект-зависимость: раннер добавляет его в шард без фильтров, его файл в фильтрах не нужен. */
  // spec-existing #1017: раздел переименован вместе с командой, а тест держит поведение раннера, не её имя
  it("проект-зависимость Playwright (вход перед тестами) идёт в каждом шарде", () => {
    const got = playwrightShards(3);
    expect(got.map((s) => s.setup)).toEqual([
      ["e2e/auth.setup.ts"],
      ["e2e/auth.setup.ts"],
      ["e2e/auth.setup.ts"],
    ]);
    expect(got.every((s) => (s.app ?? []).length > 0)).toBe(true);
  });
});

// id репозитория проекта; у прогона PR из форка head_repository_id — id форка
const REPO_ID = 1001;
const FORK = 2002;
/** Время дня прогонов: минута `m` после 13:00 UTC, как его пишет GitHub. */
const at = (m: number) => `2026-10-15T13:${String(m).padStart(2, "0")}:00Z`;
/** Отчёты прогона `run`, выложенные на минуте `uploaded`. */
const reports = (
  run: number,
  over: { expired?: boolean; from?: number; uploaded?: number } = {},
): GhArtifact => ({
  id: 9000 + run,
  name: "test-reports",
  expired: over.expired ?? false,
  created_at: at(over.uploaded ?? 9),
  workflow_run: {
    id: run,
    repository_id: REPO_ID,
    head_repository_id: over.from ?? REPO_ID,
  },
});
/** Попытка `n` прогона: начата на минуте `started`, обновлена последний раз (завершённая — закончена) на `updated`. */
const attempt = (
  id: number,
  status: string,
  conclusion: string | null,
  started: number,
  updated = started,
  n = 1,
) =>
  ghRun(id, status, conclusion, {
    run_attempt: n,
    run_started_at: at(started),
    updated_at: at(updated),
  });
/** Завершённый прогон: начат на минуте 5, закончен на `finished`. */
const done = (id: number, conclusion = "success", finished = 10) =>
  attempt(id, "completed", conclusion, 5, finished);

// текущий прогон, чьи шарды спрашивают источник: его первая попытка начата на минуте 20
const RUN = 50;
const STARTED = at(20);
const FIRST = { [`${RUN}/1`]: attempt(RUN, "in_progress", null, 20) };
const IN_ACTIONS = { GITHUB_RUN_ID: String(RUN), GITHUB_RUN_ATTEMPT: "1" };

type Github = {
  artifacts: GhArtifact[];
  runs?: Record<number, GhRun[]>;
  attempts?: Record<string, GhRun>;
};

/** Шаг шарда: последний зелёный прогон с отчётами по ответам `gh api`; `env` — переменные Actions (по умолчанию — шаг прогона RUN). */
function lastGreen(
  github: Github,
  env: Record<string, string> = IN_ACTIONS,
  ...args: string[]
) {
  const gh = fakeGh(path.join(dir, "bin"), { attempts: FIRST, ...github });
  // переменные Actions самого прогона тестов до скрипта не доходят: их задаёт тест
  const r = runScript(
    "ci-last-green",
    ["--artifact", "test-reports", ...args],
    dir,
    { ...gh.env, GITHUB_RUN_ID: "", GITHUB_RUN_ATTEMPT: "", ...env },
  );
  return { ...r, calls: gh.calls() };
}

const ARTIFACTS =
  "api repos/{owner}/{repo}/actions/artifacts?name=test-reports&per_page=100";
const START = `api repos/{owner}/{repo}/actions/runs/${RUN}/attempts/1`;
const runCalls = (...ids: number[]) =>
  ids.map((id) => `api repos/{owner}/{repo}/actions/runs/${id}`);

/**
 * Отчёты прошлого прогона — артефакт `test-reports` джоба `spec`: времена bun test и отчёт Playwright. Он
 * выкладывается, только когда тесты прошли, но исход прогона доказывает отдельный запрос: `ci-last-green --artifact`
 * берёт новейший прогон этого репозитория с исходом `success` и не ждёт идущий — до его исхода берётся прошлый зелёный.
 */
describe("Длительности — из отчётов последнего зелёного прогона", () => {
  it("последний зелёный прогон с отчётами — id в stdout: идущий и красный пропускаются, прогоны старше не спрашиваются", () => {
    const runs = {
      43: [attempt(43, "in_progress", null, 8)],
      42: [done(42, "failure")],
      41: [done(41)],
      40: [done(40)],
    };
    const r = lastGreen({
      artifacts: [reports(43), reports(42), reports(41), reports(40)],
      runs,
    });
    expect([r.code, r.stdout]).toEqual([0, "41\n"]);
    expect(r.calls).toEqual([START, ARTIFACTS, ...runCalls(43, 42, 41)]);
    expect(r.stderr).toBe(
      `ci-last-green: artifact test-reports: run 41 succeeded before run ${RUN} started (${STARTED}) — https://github.test/runs/41\n`,
    );
  });

  it("зелёного прогона с отчётами нет — код 0, stdout пуст, причина в stderr: шарды делятся по числу", () => {
    const why = `ci-last-green: artifact test-reports: no green run before run ${RUN} started (${STARTED}) — `;
    const none = lastGreen({ artifacts: [] });
    expect([none.code, none.stdout, none.stderr]).toEqual([
      0,
      "",
      `${why}no artifact test-reports\n`,
    ]);
    const red = lastGreen({
      artifacts: [reports(42)],
      runs: { 42: [done(42, "failure")] },
    });
    expect([red.code, red.stdout, red.stderr]).toEqual([
      0,
      "",
      `${why}42 failure https://github.test/runs/42\n`,
    ]);
    const late = lastGreen({
      artifacts: [reports(43, { uploaded: 19 })],
      runs: { 43: [attempt(43, "completed", "success", 12, 31)] },
    });
    expect([late.code, late.stdout, late.stderr]).toEqual([
      0,
      "",
      `${why}43 success (finished later) https://github.test/runs/43\n`,
    ]);
  });

  // API отдаёт артефакты по убыванию id, а id расходится со временем выкладки на десятки минут
  it("ci-last-green --artifact берёт самый новый зелёный прогон, в каком бы порядке API ни вернул артефакты", () => {
    const green = {
      43: [attempt(43, "completed", "success", 14, 18)],
      42: [attempt(42, "completed", "success", 11, 13)],
      41: [done(41)],
    };
    const shuffled = lastGreen({
      artifacts: [
        reports(41),
        reports(43, { uploaded: 17 }),
        reports(42, { uploaded: 12 }),
      ],
      runs: green,
    });
    expect([shuffled.code, shuffled.stdout, shuffled.calls]).toEqual([
      0,
      "43\n",
      [START, ARTIFACTS, ...runCalls(43)],
    ]);
    // перезапуск выложил отчёты прогона 41 заново — прогон идёт по новой выкладке, а не по первой
    const rerun = {
      42: green[42],
      41: [attempt(41, "completed", "success", 15, 19, 2)],
    };
    const again = lastGreen({
      artifacts: [
        reports(42, { uploaded: 12 }),
        reports(41),
        reports(41, { uploaded: 18 }),
      ],
      runs: rerun,
    });
    expect([again.code, again.stdout, again.calls]).toEqual([
      0,
      "41\n",
      [START, ARTIFACTS, ...runCalls(41)],
    ]);
  });

  // артефакт с любым именем может выложить и прогон PR из форка
  it("отчёты прогона из форка и истёкшие не берутся", () => {
    const r = lastGreen({
      artifacts: [reports(42, { from: FORK }), reports(41, { expired: true })],
      runs: { 41: [done(41)], 42: [done(42)] },
    });
    expect([r.code, r.stdout, r.calls]).toEqual([0, "", [START, ARTIFACTS]]);
  });

  it("вне Actions (без GITHUB_RUN_ID) — новейший прогон, зелёный на момент вызова", () => {
    const runs = {
      42: [attempt(42, "completed", "success", 45, 55)],
      41: [done(41)],
    };
    const r = lastGreen(
      { artifacts: [reports(42, { uploaded: 50 }), reports(41)], runs },
      {},
    );
    expect([r.code, r.stdout, r.calls]).toEqual([
      0,
      "42\n",
      [ARTIFACTS, ...runCalls(42)],
    ]);
    expect(r.stderr).toBe(
      "ci-last-green: artifact test-reports: run 42 succeeded — https://github.test/runs/42\n",
    );
  });

  /** Режим `--tree` искал прогон, проверивший дерево мерж-коммита, — для публикации при мерже PR; ушёл с ней (#960). */
  it("`ci-last-green` умеет одно — `--artifact`: режима `--tree` нет", () => {
    const tree = lastGreen(
      { artifacts: [] },
      IN_ACTIONS,
      "--tree",
      "7b3e9a1c5d2f4068b1a2c3d4e5f60718293a4b5c",
    );
    expect([tree.code, tree.stdout, tree.calls]).toEqual([2, "", []]);
    expect(tree.stderr).toStartWith("ci-last-green: Unknown option '--tree'");
    expect(tree.stderr).toEndWith("\nci-last-green --artifact <name>\n");
    const bare = runScript("ci-last-green", [], dir);
    expect([bare.code, bare.stdout, bare.stderr]).toEqual([
      2,
      "",
      "ci-last-green: --artifact <name> is required\nci-last-green --artifact <name>\n",
    ]);
    const help = runScript("ci-last-green", ["--help"], dir);
    expect(help.code).toBe(0);
    expect(help.stdout).toStartWith("ci-last-green --artifact <name>\n");
    expect(help.stdout).not.toMatch(/--tree|publish/);
  });
});

/**
 * «Новейший зелёный прогон» — не постоянная: между запросами шардов одного прогона может завершиться зелёным прогон
 * другого PR. Шарды тогда раскладывают файлы по разным отчётам, раскладки расходятся: одни файлы идут в двух шардах,
 * другие — ни в одном, и CI зелёный без них — в проекте с тремя шардами e2e так пропало 22 файла из 101. Поэтому в
 * Actions источник — новейший прогон, зелёный к началу первой попытки текущего (`GITHUB_RUN_ID`): ответ один, когда бы
 * шард ни дошёл до шага. Сбой запроса — красный шаг: шард, разложенный по числу рядом с шардами по длительностям,
 * терял бы файлы так же.
 */
describe("Шарды одного прогона берут длительности из одного прогона", () => {
  it("прогон, завершившийся после старта текущего, не берётся: два шарда, между запросами которых он позеленел, получают один источник", () => {
    // 44 выложил отчёты после старта; 43 — до старта, а завершился между запросами шардов
    const artifacts = [
      reports(44, { uploaded: 28 }),
      reports(43, { uploaded: 19 }),
      reports(41),
    ];
    const runs = (r43: GhRun) => ({
      44: [attempt(44, "completed", "success", 21, 29)],
      43: [r43],
      41: [done(41)],
    });
    const early = lastGreen({
      artifacts,
      runs: runs(attempt(43, "in_progress", null, 12)),
    });
    const late = lastGreen({
      artifacts,
      runs: runs(attempt(43, "completed", "success", 12, 31)),
    });
    expect([early.stdout, late.stdout]).toEqual(["41\n", "41\n"]);
    // отчёты, выложенные после старта, не спрашиваются: их прогон не мог завершиться раньше
    expect(late.calls).toEqual([START, ARTIFACTS, ...runCalls(43, 41)]);
  });

  it("повтор упавших шардов (попытка 2) берёт источник первой попытки: прошедшие шарды первой попытки не перекладываются", () => {
    const attempts = {
      [`${RUN}/1`]: attempt(RUN, "completed", "failure", 20, 40),
      [`${RUN}/2`]: attempt(RUN, "in_progress", null, 60, 60, 2),
    };
    const runs = {
      45: [attempt(45, "completed", "success", 42, 55)],
      41: [done(41)],
    };
    const r = lastGreen(
      {
        artifacts: [reports(45, { uploaded: 50 }), reports(41)],
        runs,
        attempts,
      },
      { ...IN_ACTIONS, GITHUB_RUN_ATTEMPT: "2" },
    );
    expect([r.code, r.stdout, r.calls]).toEqual([
      0,
      "41\n",
      [START, ARTIFACTS, ...runCalls(41)],
    ]);
  });

  it("перезапуск прогона-источника не меняет ответ: прогон берётся по попытке, начатой до старта текущего", () => {
    // перезапуск начат посреди раскладки — в счёт идёт первая попытка, зелёная к старту
    const rerun = { 41: [attempt(41, "in_progress", null, 32, 32, 2)] };
    const later = lastGreen({
      artifacts: [reports(41)],
      runs: rerun,
      attempts: { ...FIRST, "41/1": done(41) },
    });
    expect([later.stdout, later.calls]).toEqual([
      "41\n",
      [
        START,
        ARTIFACTS,
        ...runCalls(41),
        "api repos/{owner}/{repo}/actions/runs/41/attempts/1",
      ],
    ]);
    // перезапуск начат до старта — к старту прогон шёл, берётся прошлый зелёный
    const before = lastGreen({
      artifacts: [reports(41), reports(40)],
      runs: {
        41: [attempt(41, "in_progress", null, 15, 15, 2)],
        40: [done(40)],
      },
    });
    expect(before.stdout).toBe("40\n");
  });

  it("сбой запроса старта прогона — код 2, stdout пуст: шаг шарда падает, а не делит файлы по числу", () => {
    const r = lastGreen({
      artifacts: [reports(41)],
      runs: { 41: [done(41)] },
      attempts: {},
    });
    expect([r.code, r.stdout, r.calls]).toEqual([2, "", [START]]);
  });
});

/** Шаги джоба из шаблона CI (`ci.md`). */
function templateSteps(job: "unit" | "e2e" | "spec") {
  const [doc] = documentsOf(
    "skills/spec/ci.md",
    readFragmentFile("skills/spec/ci.md"),
  );
  const workflow = Bun.YAML.parse(doc!.text) as {
    jobs: Record<
      string,
      {
        steps: {
          run?: string;
          with?: { name?: string; path?: string };
          "continue-on-error"?: unknown;
        }[];
      }
    >;
  };
  return workflow.jobs[job]!.steps;
}

/** Шаг `run` шарда из шаблона CI (`ci.md`): джоб с матрицей шардов, шаг, который запускает раннер. */
const shardStep = (job: "unit" | "e2e", call: RegExp): string =>
  templateSteps(job)
    .map((s) => s.run ?? "")
    .find((r) => call.test(r))!;

// bun — заглушка раннера e2e: листинг Playwright (`bun --bun playwright test --list`) отдаёт готовый список, запуск
// пишет в runs аргументы, по строке на каждый; остальное — test-shard пакета (`bun --no-env-file
// node_modules/.bin/elves …`) — идёт настоящему bun
const FAKE_BUN = `#!/usr/bin/env bash
if [ "$1 $2" = "--bun playwright" ] && [[ " $* " == *" --list "* ]]; then
  [ -z "$PLAYWRIGHT_JSON_OUTPUT_NAME" ] || cp "$FAKE_BIN/list.json" "$PLAYWRIGHT_JSON_OUTPUT_NAME"
  exit 0
fi
if [ "$1 $2" = "--bun playwright" ]; then
  printf '%s\\n' "$@" > "$FAKE_BIN/runs"
  exit 0
fi
exec "${process.execPath}" "$@"
`;

/** Шаг `run` шаблона с подставленным шардом k из n в bash -e — оболочке шага GitHub Actions; `bin` — первым в PATH. */
function runStep(
  step: string,
  k: number,
  n: number,
  bin = path.dirname(process.execPath),
) {
  const script = step
    .replaceAll("${{ matrix.shard }}", String(k))
    .replaceAll("${{ strategy.job-total }}", String(n));
  const env = {
    ...process.env,
    PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
    FAKE_BIN: bin,
  };
  return spawnSync("bash", ["-e", "-c", script], {
    cwd: dir,
    encoding: "utf8",
    env,
  });
}

/**
 * Шаг шарда e2e с заглушкой bun, её листинг Playwright — `listing`, в проекте с пакетом Elves:
 * `node_modules/.bin/elves` — bin этого клона, как его кладёт `bun install`. Ответ — аргументы раннера, null — он не
 * запускался.
 */
function e2eStep(k: number, n: number, listing: unknown): string[] | null {
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeTree(bin, { bun: FAKE_BUN, "list.json": JSON.stringify(listing) });
  chmodSync(path.join(bin, "bun"), 0o755);
  const elves = path.join(dir, "node_modules/.bin/elves");
  if (!existsSync(elves)) {
    mkdirSync(path.dirname(elves), { recursive: true });
    symlinkSync(path.join(REPO, "bin/elves.ts"), elves);
  }
  const r = runStep(shardStep("e2e", /\belves test-shard\b/), k, n, bin);
  expect([exitOf(r), r.stderr.includes("test-shard: ")]).toEqual([0, true]);
  const runs = path.join(bin, "runs");
  if (!existsSync(runs)) return null;
  const args = readFileSync(runs, "utf8").split("\n").slice(0, -1);
  rmSync(runs);
  return args;
}

/** Файлы, которые прогнал шард k, — по его JUnit; шард без файлов отчёта не пишет. */
function ranIn(k: number): string[] {
  const report = path.join(dir, `.test-report-${k}.xml`);
  if (!existsSync(report)) return [];
  return [
    ...new Set(
      [
        ...readFileSync(report, "utf8").matchAll(
          /<testcase [^>]*\bfile="([^"]+)"/g,
        ),
      ].map((m) => m[1]!),
    ),
  ].sort();
}

/** Времена файлов шарда k, как их пишет `bun test --update-timings`. */
const timesOf = (file: string) =>
  Object.keys(
    (
      JSON.parse(readFileSync(path.join(dir, file), "utf8")) as {
        files: Record<string, number>;
      }
    ).files,
  ).sort();

describe("Шаблон CI делит шарды по длительностям: Playwright — фильтрами test-shard, bun test — сам", () => {
  it("шаг шарда Playwright передаёт раннеру фильтры test-shard, шард без файлов раннер не запускает", () => {
    const listing = {
      config: { rootDir: `${realpathSync(dir)}/e2e` },
      suites: [
        { file: "a.spec.ts", specs: [] },
        { file: "b.spec.ts", specs: [] },
      ],
    };
    const got = [1, 2, 3].map((k) => e2eStep(k, 3, listing));
    const run = (filter: string) => [
      "--bun",
      "playwright",
      "test",
      filter,
      "--reporter=dot,blob",
    ];
    expect(got).toEqual([
      run("/(^|\\/)e2e\\/a\\.spec\\.ts$/"),
      run("/(^|\\/)e2e\\/b\\.spec\\.ts$/"),
      null,
    ]);
  });

  /**
   * Настоящий `bun test` через скрипт `test` проекта: времена прошлого прогона — по файлу на его шард, свои шард пишет
   * в новый файл, и все шарды делят файлы по одним и тем же входным данным.
   */
  it("шаг шарда bun test делит файлы скрипта test по временам прошлого прогона: каждый файл — ровно в одном шарде, свои времена — в файле шарда", () => {
    const files = ["a b", "c", "d", "e"].map((f) => `${LIGHT}/${f}.test.ts`);
    const heavy = `${HEAVY}/encode.test.ts`;
    const times = (seconds: Record<string, number>) =>
      JSON.stringify({ version: 1, files: seconds });
    writeTree(dir, {
      "package.json": JSON.stringify({
        name: "app",
        scripts: {
          test: "bun test --path-ignore-patterns='tests/standards/**'",
        },
      }),
      ...Object.fromEntries(
        [...files, heavy, "tests/standards/naming/naming.test.ts"].map((f) => [
          f,
          'import { test } from "bun:test";\n\ntest("работает", () => {});\n',
        ]),
      ),
      // прошлый прогон делил на два шарда; e — новый файл, без замера
      ".test-last/.test-timings-1.json": times({
        [heavy]: 90_000,
        [files[0]!]: 1_000,
      }),
      ".test-last/.test-timings-2.json": times({
        [files[1]!]: 1_000,
        [files[2]!]: 1_000,
      }),
    });
    const step = shardStep("unit", /\bbun run test\b/);
    for (const k of [1, 2])
      expect([k, exitOf(runStep(step, k, 2))]).toEqual([k, 0]);
    const ran = [1, 2].map(ranIn);
    expect(ran.flat().sort()).toEqual([...files, heavy].sort());
    // тяжёлый файл не делит шард с измеренными лёгкими
    const measured = files.slice(0, 3);
    expect(
      ran.find((f) => f.includes(heavy))!.filter((f) => measured.includes(f)),
    ).toEqual([]);
    expect([1, 2].map((k) => timesOf(`.test-timings-${k}.json`))).toEqual(ran);
  });

  it("первый прогон, без времён прошлого: шаг шарда bun test зелёный, каждый файл — ровно в одном шарде", () => {
    const files = ["a", "b"].map((f) => `${LIGHT}/${f}.test.ts`);
    writeTree(dir, {
      "package.json": JSON.stringify({
        name: "app",
        scripts: { test: "bun test" },
      }),
      ...Object.fromEntries(
        files.map((f) => [
          f,
          'import { test } from "bun:test";\n\ntest("работает", () => {});\n',
        ]),
      ),
    });
    const step = shardStep("unit", /\bbun run test\b/);
    // третий шард — без файлов
    for (const k of [1, 2, 3])
      expect([k, exitOf(runStep(step, k, 3))]).toEqual([k, 0]);
    expect([1, 2, 3].flatMap(ranIn).sort()).toEqual(files);
  });

  it("времена шардов доходят до следующего прогона: артефакт шарда и test-reports берут .test-timings-*.json", () => {
    const paths = (job: "unit" | "spec", name: string) =>
      String(
        templateSteps(job).find((s) => s.with?.name?.startsWith(name))?.with
          ?.path ?? "",
      ).split("\n");
    expect(paths("unit", "test-junit-")).toContain(".test-timings-*.json");
    expect(paths("spec", "test-reports")).toEqual([
      ".test-playwright.json",
      ".test-timings-*.json",
      "",
    ]);
  });

  // шард, разложенный по числу рядом с шардами по длительностям, теряет файлы так же, как шарды с разными источниками
  it("сбой шага длительностей — красный шард: шаг без continue-on-error", () => {
    const steps = (["unit", "e2e"] as const).map((job) =>
      templateSteps(job).filter((s) =>
        s.run?.includes("elves ci-last-green --artifact"),
      ),
    );
    expect(
      steps.map((found) => found.map((s) => s["continue-on-error"] ?? "none")),
    ).toEqual([["none"], ["none"]]);
  });
});
