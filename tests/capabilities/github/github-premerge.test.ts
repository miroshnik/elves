import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import {
  main,
  projectCommands,
  realRun,
} from "../../../skills/github/scripts/github.ts";
import type { Io, RunResult } from "../../../skills/github/scripts/github.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import { githubOrigin, gitRepo, tmpDir } from "../../lib/spec.ts";

// git и test:standards — настоящие процессы во временном репозитории
setDefaultTimeout(SPAWN_TIMEOUT);

const SLUG = "miroshnik/elves";
const PR = 7;
const CI = "2026-10-02T10:00:00Z";

const temp: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of temp.splice(0)) cleanup();
});
function scratch(): string {
  const { dir, cleanup } = tmpDir();
  temp.push(cleanup);
  return dir;
}

// Проект: реестр items.txt и проверка «реестр + инвариант» — каждая ссылка из uses*.txt есть в реестре, как у
// стандартов проекта, тест на ссылку; test:standards — она. Lockfile bun — зависимости ставятся `bun install`.
const CHECK = `fail=0
for u in $(cat uses*.txt 2>/dev/null); do
  grep -qx "$u" items.txt || { echo "(fail) реестр > ссылка $u есть в реестре [0.0$u ms]" >&2; fail=1; }
done
echo "(pass) реестр"
exit $fail
`;
const PKG = (
  scripts: Record<string, string> = { "test:standards": "sh check.sh" },
) => JSON.stringify({ name: "x", private: true, scripts }, null, 2) + "\n";
// typecheck проекта — как tsc без TTY: каждый вызов из calls.txt объявлен в exports.txt, иначе ошибка компилятора с
// позицией вызова; стандарты (test:standards) о вызовах не знают
const TSC = `n=0; fail=0
while read c; do
  n=$((n+1))
  grep -qx "$c" exports.txt || { echo "src/calls.ts($n,1): error TS2304: Cannot find name '$c'."; fail=1; }
done < calls.txt
exit $fail
`;
const TYPED = {
  "package.json": PKG({
    typecheck: "sh tc.sh",
    "test:standards": "sh check.sh",
  }),
  "tc.sh": TSC,
  "exports.txt": "commentsIn\nother\n",
  "calls.txt": "other\n",
};
// тот же typecheck — `bun check` под агентом (CLAUDECODE=1): ошибка XML-блоком, текст на следующей строке
const BUN_CHECK = `n=0; fail=0
while read c; do
  n=$((n+1))
  grep -qx "$c" exports.txt || { printf '<error file="src/calls.ts" line="%s" column="1" code="TS2304">\\nCannot find name '"'%s'"'.\\n<source>\\n%s | %s()\\n</source>\\n</error>\\n' "$n" "$c" "$n" "$c"; fail=1; }
done < calls.txt
exit $fail
`;

/**
 * Чекаут сессии на ветке PR и origin — bare-репозиторий с путём вида …/miroshnik/elves.git. Голова PR лежит на
 * origin в `headRef` — по умолчанию `refs/pull/<N>/head`, как на GitHub; null — её на origin нет; `mainAfter` —
 * коммит, влитый в базу PR после CI PR (или после ветки PR — у PR в ветку пачки CI нет); `base` — база PR: main или
 * ветка пачки, она на origin — с того же коммита, что main.
 */
// проект на русском, как Elves, чей проект GitHub записан: названия — из ru.json (язык — .agents/elves.json чекаута)
const RU = { ".agents/elves.json": '{ "language": "ru" }\n' };

function project({
  pr,
  mainAfter,
  files = {},
  headRef = `refs/pull/${PR}/head`,
  base = "main",
}: {
  pr: Record<string, string | null>;
  mainAfter?: Record<string, string | null>;
  files?: Record<string, string | null>;
  headRef?: string | null;
  base?: string;
}) {
  const dir = scratch();
  const origin = path.join(dir, `${SLUG}.git`);
  mkdirSync(path.dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const work = path.join(dir, "work");
  mkdirSync(work);
  const repo = gitRepo(work);
  repo.commit(
    {
      ...RU,
      "package.json": PKG(),
      "bun.lock": "{}\n",
      "check.sh": CHECK,
      "items.txt": "a\nb\n",
      ...files,
    },
    "init",
  );
  repo.git("remote", "add", "origin", origin);
  repo.git(
    "push",
    "-q",
    "origin",
    "main",
    ...(base === "main" ? [] : [`main:refs/heads/${base}`]),
  );
  repo.git("switch", "-q", "-c", "feat/7-x");
  const head = repo.commit(pr, "pr");
  if (headRef) repo.git("push", "-q", "origin", `HEAD:${headRef}`);
  if (mainAfter) {
    repo.git(
      "switch",
      "-q",
      ...(base === "main" ? ["main"] : ["-c", base, "main"]),
    );
    repo.commit(mainAfter, "main after CI");
    repo.git("push", "-q", "origin", `HEAD:refs/heads/${base}`);
    repo.git("switch", "-q", "feat/7-x");
  }
  return { work, origin, head, git: repo.git };
}

/**
 * Другой чекаут того же origin — только main, без головы PR (`--no-local`: локальный клон берёт объекты origin
 * целиком, голову тоже): голову premerge может взять только с origin.
 */
function checkoutWithoutHead(origin: string, head: string): string {
  const dir = path.join(scratch(), "other");
  execFileSync("git", [
    "clone",
    "-q",
    "--no-local",
    "--single-branch",
    "-b",
    "main",
    origin,
    dir,
  ]);
  expect(() =>
    execFileSync("git", ["cat-file", "-e", `${head}^{commit}`], {
      cwd: dir,
      stdio: "ignore",
    }),
  ).toThrow();
  return dir;
}

const MAIN_SHA = "c0ffee1" + "0".repeat(33);

interface MainChecks {
  /** `steps` — шаги job'а GitHub Actions (`app` 15368): `actions/jobs/<id>`. */
  runs?: {
    id?: number;
    name: string;
    status?: string;
    conclusion: string | null;
    app?: { id: number };
    steps?: { name: string; conclusion: string }[];
    /** Check suite прогона (по умолчанию — 50, прогон самого main) и время джоба. */
    suite?: number;
    started?: string;
    completed?: string;
  }[];
  /** Прогоны на SHA последнего коммита main сверх его собственного (suite 50): прогон другой ветки на том же SHA. */
  suites?: { id: number; head_branch: string }[];
  statuses?: { context: string; state: string }[];
  /**
   * Пуш, покрасивший main (последний коммит MAIN_SHA): `before` его check suite, коммиты `before...MAIN_SHA` с
   * сообщениями и PR, влитые ими (`commits/<sha>/pulls`, тело с «Closes #N»).
   */
  push?: {
    before?: string;
    commits: { sha: string; message: string }[];
    pulls?: { number: number; body: string }[];
  };
}

/**
 * `gh` — внешний край: PR, check suites его головы, последнее событие основной ветки, чеки последнего коммита main и
 * поиск открытого бага «main красный» (REST).
 */
function fakeGh(
  head: string,
  {
    suites = [CI],
    moved = "2026-10-02T09:30:00Z",
    state = "open",
    activity,
    main = {},
    bugs = [],
    body = "",
    owner = "User",
    base = "main",
    releases = [],
    intoBatch = [],
    ref = "feat/7-x",
    files = [],
    onHead = {},
    headStatuses = [],
    workflows = [],
    rebase = {},
  }: {
    suites?: string[];
    moved?: string | null;
    state?: string;
    activity?: string;
    main?: MainChecks;
    bugs?: { number: number; title: string }[];
    body?: string;
    owner?: string;
    /** База PR — main или ветка пачки (`batch/<день>-<k>`). */
    base?: string;
    /**
     * PR с базой PR головой — выпуск пачки (`?head=владелец:ветка`): номер, открыт ли, влит ли, тело с «Closes #N» его
     * задач, чеки его головы (`rsha<номер>`): имя → вывод check-run, и время открытия.
     */
    releases?: {
      number: number;
      state: "open" | "closed";
      merged?: boolean;
      body?: string;
      checks?: Record<string, string>;
      opened?: string;
    }[];
    /** PR, влитые в базу PR — ветку пачки (`?state=closed&base=…`): ветка задачи, тело и время мержа. */
    intoBatch?: {
      number: number;
      ref: string;
      body?: string;
      merged: string;
    }[];
    /** Ветка PR — ветка задачи. */
    ref?: string;
    /** Файлы PR (PrChange): по ним premerge решает, добавляет ли PR тесты (#844) и чинит ли красный main (#893). */
    files?: { path: string; changeType: string }[];
    /** Чеки головы PR (check-runs GitHub Actions): имя → вывод; `in_progress` — ещё идёт. */
    onHead?: Record<string, string>;
    /** Статусы коммита головы PR (хостинг). */
    headStatuses?: { context: string; state: string }[];
    /** Воркфлоу прогонов последнего коммита main: check suite прогона, путь файла и его текст на этом коммите. */
    workflows?: { suite: number; path: string; text: string }[];
    /** Что REST отдаёт о rebase-мерже PR (#928): `rebaseable`, `mergeable` и число коммитов; по умолчанию — не посчитано. */
    rebase?: {
      rebaseable?: boolean | null;
      mergeable?: boolean | null;
      commits?: number;
    };
  } = {},
) {
  const calls: string[] = [];
  const gh = (args: string[], stdin?: string) => {
    const url = args[1] ?? "";
    calls.push(url);
    if (args[0] !== "api")
      throw new Error(`fake gh: неожиданный вызов gh ${args.join(" ")}`);
    // нынешнее имя репозитория (RepoName): репозиторий проекта — SLUG, другого нет
    if (url === "graphql") {
      const { query, variables: v } = JSON.parse(stdin ?? "{}");
      const full = `${v?.owner}/${v?.name}`;
      // файлы PR (PrChange) — для меток решений (#733) и красного на базе (#844): решений PR здесь не меняет, метки — в
      // тестах задач
      if (String(query).startsWith("query PrChange")) {
        const nodes = files.map((f) => ({ ...f, additions: 1, deletions: 0 }));
        const pullRequest = {
          number: PR,
          headRefOid: head,
          headRefName: ref,
          baseRefName: base,
          body,
          closingIssuesReferences: { nodes: [] },
          files: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
        };
        return JSON.stringify({
          data: {
            repository: { defaultBranchRef: { name: "main" }, pullRequest },
          },
        });
      }
      // метки репозитория: решение из файлов PR есть, а задачи у ветки нет — меток premerge не ждёт
      if (String(query).startsWith("query RepoLabels"))
        return JSON.stringify({
          data: {
            repository: {
              labels: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [],
              },
            },
          },
        });
      return JSON.stringify(
        full === SLUG
          ? { data: { repository: { nameWithOwner: SLUG } } }
          : {
              data: { repository: null },
              errors: [
                {
                  type: "NOT_FOUND",
                  message: `Could not resolve to a Repository with the name '${full}'.`,
                },
              ],
            },
      );
    }
    if (url === `repos/${SLUG}/pulls/${PR}`) {
      return JSON.stringify({
        id: 1,
        number: PR,
        state,
        merged: state !== "open",
        body,
        head: { sha: head, ref },
        base: {
          ref: base,
          repo: { default_branch: "main", owner: { type: owner } },
        },
        rebaseable: null,
        mergeable: null,
        ...rebase,
      });
    }
    if (url.startsWith(`repos/${SLUG}/pulls?`)) {
      const query = new URLSearchParams(url.split("?")[1]);
      const want = query.get("head");
      if (query.get("base") === base && query.get("state") === "closed") {
        return JSON.stringify(
          intoBatch.map((p) => ({
            number: p.number,
            state: "closed",
            merged_at: p.merged,
            body: p.body ?? "",
            head: { ref: p.ref, sha: `isha${p.number}` },
            base: { ref: base },
          })),
        );
      }
      const row = (r: (typeof releases)[number]) => ({
        number: r.number,
        state: r.state,
        created_at: r.opened ?? "2026-10-02T10:30:00Z",
        merged_at: r.merged ? "2026-10-02T11:00:00Z" : null,
        body: r.body ?? "",
        head: { ref: base, sha: `rsha${r.number}` },
        base: { ref: "main" },
      });
      return JSON.stringify(
        want === `miroshnik:${base}` ? releases.map(row) : [],
      );
    }
    const release = releases.find((r) =>
      url.startsWith(`repos/${SLUG}/commits/rsha${r.number}/`),
    );
    if (release && url.includes("/check-runs")) {
      const runs = Object.entries(release.checks ?? {}).map(
        ([name, conclusion], i) => ({
          id: 900 + i,
          name,
          status: conclusion === "in_progress" ? "in_progress" : "completed",
          conclusion: conclusion === "in_progress" ? null : conclusion,
          app: { id: 15368 },
        }),
      );
      return JSON.stringify({ total_count: runs.length, check_runs: runs });
    }
    if (release)
      return JSON.stringify({
        sha: `rsha${release.number}`,
        state: "pending",
        statuses: [],
      });
    if (
      url.startsWith(
        `repos/${SLUG}/commits/${encodeURIComponent(base)}/check-runs`,
      )
    ) {
      const runs = (main.runs ?? []).map((r, i) => ({
        id: r.id ?? i + 1,
        name: r.name,
        status: r.status ?? "completed",
        conclusion: r.conclusion,
        app: r.app,
        check_suite: { id: r.suite ?? 50 },
        started_at: r.started ?? null,
        completed_at: r.completed ?? null,
      }));
      return JSON.stringify({ total_count: runs.length, check_runs: runs });
    }
    const job = /^repos\/[^/]+\/[^/]+\/actions\/jobs\/(\d+)$/.exec(url);
    if (job) {
      const run = (main.runs ?? []).find(
        (r, i) => (r.id ?? i + 1) === Number(job[1]),
      );
      return JSON.stringify(
        run
          ? { id: Number(job[1]), steps: run.steps ?? [] }
          : { message: "Not Found", status: "404" },
      );
    }
    // пуш последнего коммита main: его check suite, коммиты от before и влитые ими PR
    const push = main.push ?? { commits: [] };
    if (url.startsWith(`repos/${SLUG}/commits/${MAIN_SHA}/check-suites`))
      return JSON.stringify({
        total_count: 1,
        check_suites: [
          {
            id: 50,
            head_branch: "main",
            before: push.before ?? null,
            after: MAIN_SHA,
          },
          ...(main.suites ?? []).map((x) => ({
            ...x,
            before: null,
            after: MAIN_SHA,
          })),
        ],
      });
    if (url === `repos/${SLUG}/compare/${push.before}...${MAIN_SHA}`)
      return JSON.stringify({
        commits: push.commits.map((c) => ({
          sha: c.sha,
          commit: { message: c.message },
        })),
      });
    if (url === `repos/${SLUG}/commits/${MAIN_SHA}/pulls`)
      return JSON.stringify(push.pulls ?? []);
    if (url === `repos/${SLUG}/commits/${MAIN_SHA}`)
      return JSON.stringify({
        sha: MAIN_SHA,
        commit: { message: push.commits.at(-1)?.message ?? "" },
      });
    if (url === `repos/${SLUG}/commits/${encodeURIComponent(base)}/status`)
      return JSON.stringify({
        sha: MAIN_SHA,
        state: "pending",
        statuses: main.statuses ?? [],
      });
    if (url.startsWith("search/issues?")) {
      // поиск по заголовку — фраза в кавычках `in:title "…"`
      const phrase =
        /in:title "([^"]*)"/.exec(
          decodeURIComponent(
            url.slice("search/issues?q=".length).split("&")[0]!,
          ),
        )?.[1] ?? "";
      const items = bugs
        .filter((b) => b.title.includes(phrase))
        .map((b) => ({ ...b, state: "open" }));
      return JSON.stringify({ total_count: items.length, items });
    }
    if (url.startsWith(`repos/${SLUG}/commits/${head}/check-suites`))
      return JSON.stringify({
        total_count: suites.length,
        check_suites: suites.map((t, i) => ({ id: i + 1, created_at: t })),
      });
    // чеки и статусы головы PR, воркфлоу прогона main по его check suite и файл воркфлоу на последнем коммите main
    if (url.startsWith(`repos/${SLUG}/commits/${head}/check-runs`)) {
      const runs = Object.entries(onHead).map(([name, conclusion], i) => ({
        id: 700 + i,
        name,
        status: conclusion === "in_progress" ? "in_progress" : "completed",
        conclusion: conclusion === "in_progress" ? null : conclusion,
        app: { id: 15368 },
      }));
      return JSON.stringify({ total_count: runs.length, check_runs: runs });
    }
    if (url === `repos/${SLUG}/commits/${head}/status`)
      return JSON.stringify({
        sha: head,
        state: "pending",
        statuses: headStatuses,
      });
    const bySuite =
      /^repos\/[^/]+\/[^/]+\/actions\/runs\?check_suite_id=(\d+)(?:&|$)/.exec(
        url,
      );
    if (bySuite) {
      const runs = workflows
        .filter((w) => w.suite === Number(bySuite[1]))
        .map((w) => ({
          id: 3000 + w.suite,
          path: w.path,
          event: "schedule",
          check_suite_id: w.suite,
        }));
      return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
    }
    const content = new RegExp(
      `^repos/${SLUG}/contents/(.+)\\?ref=${MAIN_SHA}$`,
    ).exec(url);
    if (content) {
      const w = workflows.find(
        (x) =>
          x.path === content[1]!.split("/").map(decodeURIComponent).join("/"),
      );
      return JSON.stringify(
        w
          ? {
              path: w.path,
              encoding: "base64",
              content: Buffer.from(w.text).toString("base64"),
            }
          : { message: "Not Found", status: "404" },
      );
    }
    if (url.startsWith(`repos/${SLUG}/activity?`)) {
      if (activity) return JSON.stringify({ message: activity, status: "404" });
      return JSON.stringify(
        moved
          ? [
              {
                id: 1,
                ref: "refs/heads/main",
                timestamp: moved,
                activity_type: "pr_merge",
              },
            ]
          : [],
      );
    }
    throw new Error(`fake gh: неожиданный вызов gh ${args.join(" ")}`);
  };
  return { gh, calls };
}

/** Процессы: git и test:standards — настоящие, установка зависимостей — подменена; на test:standards снимок дерева слияния. */
function processes() {
  const calls: {
    cmd: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
  }[] = [];
  const seen: Record<string, string | null>[] = [];
  const run = (
    cmd: string,
    args: string[],
    cwd?: string,
    env?: Record<string, string>,
  ): RunResult => {
    calls.push({ cmd, args, cwd, ...(env ? { env } : {}) });
    if (cmd === "bun" && args[0] === "install")
      return { status: 0, stdout: "", stderr: "" };
    if (cmd === "bun" && args[0] === "run")
      seen.push(
        Object.fromEntries(
          ["items.txt", "uses.txt"].map((f) => [
            f,
            existsSync(path.join(cwd!, f))
              ? readFileSync(path.join(cwd!, f), "utf8")
              : null,
          ]),
        ),
      );
    return realRun(cmd, args, cwd, env);
  };
  // origin чекаута — bare-репозиторий …/miroshnik/elves.git: для скрипта он — репозиторий GitHub
  return { run: githubOrigin(run), calls, seen };
}

/**
 * Вызов `pr premerge`: `next` — его последняя строка, шаг автомата (#842) — мерж, правка в PR или ожидание бага красного
 * main; `out` и `last` — вывод до неё, вердикт. Каталог конфигурации — временный: метка пройденного premerge пишется в
 * него, а не в ~/.config/elves.
 */
function premerge(
  gh: (args: string[], stdin?: string) => string,
  cwd: string,
  run = processes().run,
  config = scratch(),
) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    gh,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: { ELVES_CONFIG_DIR: config },
    run,
    cwd,
  };
  const code = main(["pr", "premerge", String(PR), "--repo", SLUG], io);
  const next = out.at(-1)?.startsWith("Next: ") ? out.pop()! : null;
  return {
    code,
    out: out.join("\n"),
    err: err.join("\n"),
    last: out[out.length - 1] ?? "",
    next,
    config,
  };
}
/** Шаг красного main: не вливать, ждать закрытия его бага, затем снова premerge — код 1, а не отдельный код (#842). */
const MAIN_RED_NEXT =
  "Next: the close of the bug on the red base — its wait above (ci-wait.sh issue <N>, a background command), then ";

const worktrees = (work: string) =>
  execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: work,
    encoding: "utf8",
  })
    .split("\n")
    .filter((l) => l.startsWith("worktree "));

describe("pr premerge: main не ушёл после зелёного CI — CI проверил это слияние", () => {
  it("main не ушёл после зелёного CI — слияние не собирается, вливать можно", () => {
    const p = project({ pr: { "uses.txt": "b\n" } });
    const proc = processes();
    const r = premerge(fakeGh(p.head).gh, p.work, proc.run);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      `✅ merge: main hasn't moved since the CI of PR #${PR} (CI since ${CI}, last movement of main — 2026-10-02T09:30:00Z) — CI checked this merge`,
    ]);
    expect(proc.calls).toEqual([]);
  });

  // #842: последняя строка — шаг автомата; пройденный premerge помечен головой PR — по метке task next называет мерж
  it("pr premerge с кодом 0 последней строкой называет мерж и помечает голову PR для task next", () => {
    const p = project({ pr: { "uses.txt": "b\n" } });
    const r = premerge(fakeGh(p.head).gh, p.work);
    expect(r.code).toBe(0);
    expect(r.next).toStartWith(
      `Next: waits for the owner — the «yes» to the merge of PR #${PR} (the project is without auto), then gh pr merge ${PR} --rebase — a separate call`,
    );
    expect(
      JSON.parse(
        readFileSync(
          path.join(r.config, "premerges", `miroshnik__elves__${PR}.json`),
          "utf8",
        ),
      ).head,
    ).toBe(p.head);
    // не прошёл — метка ❌, а не пройденного (#884: по ней красен выпуск пачки): мерж task next по ней не называет
    const red = project({
      pr: { "uses.txt": "b\n" },
      mainAfter: { "items.txt": "a\n" },
    });
    const failed = premerge(
      fakeGh(red.head, { moved: "2026-10-02T10:20:00Z" }).gh,
      red.work,
    );
    expect(failed.code).toBe(1);
    expect(failed.next).toStartWith(
      "Next: what the ❌ line above names, then ",
    );
    const mark = JSON.parse(
      readFileSync(
        path.join(failed.config, "premerges", `miroshnik__elves__${PR}.json`),
        "utf8",
      ),
    );
    // строки падения test:standards файла не называют — файлов нет
    expect({ head: mark.head, red: mark.red }).toEqual({
      head: red.head,
      red: [],
    });
  });

  /** Merge-ref GitHub строит до события, по которому создаётся check suite: мерж в main в эту минуту мог в него не попасть. */
  it("движение main за минуту до CI считается уходом: merge-ref строится раньше check suite", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const r = premerge(
      fakeGh(p.head, { moved: "2026-10-02T09:59:30Z" }).gh,
      p.work,
    );
    expect(r.out).toContain(
      `main moved after the CI of PR #${PR} (CI since ${CI}, main — 2026-10-02T09:59:30Z) — checking the merge with origin/main`,
    );
    expect(r.out).toContain("test:standards");
  });

  it("чеков у головы PR нет — слияние проверяется: что проверил CI, неизвестно", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const r = premerge(fakeGh(p.head, { suites: [] }).gh, p.work);
    expect(r.out).toContain(
      `the head of PR #${PR} has no checks — what CI checked is unknown: checking the merge with origin/main`,
    );
    expect(r.code).toBe(0);
    expect(r.last).toBe(
      "✅ merge: test:standards is green on the merge with origin/main",
    );
  });

  it("движение main не прочитано — слияние проверяется", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const r = premerge(fakeGh(p.head, { activity: "Not Found" }).gh, p.work);
    expect(r.out).toContain("○ movement of main not read");
    expect(r.out).toContain("checking the merge with origin/main");
    expect(r.code).toBe(0);
  });

  it("CI считается с самого раннего check suite головы PR", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const r = premerge(
      fakeGh(p.head, {
        suites: ["2026-10-02T10:30:00Z", CI],
        moved: "2026-10-02T10:10:00Z",
      }).gh,
      p.work,
    );
    expect(r.out).toContain(
      `main moved after the CI of PR #${PR} (CI since ${CI}, main — 2026-10-02T10:10:00Z)`,
    );
  });
});

describe("pr premerge: main ушёл — быстрые проверки на слиянии со свежим main", () => {
  const AFTER = "2026-10-02T10:20:00Z";

  it("main ушёл — test:standards идёт на слиянии головы PR со свежим main во временном worktree, worktree убран", () => {
    // после CI PR в main влит новый элемент реестра; PR ссылается на старый
    const p = project({
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.code).toBe(0);
    expect(proc.seen).toEqual([
      { "items.txt": "a\nb\nc\n", "uses.txt": "a\n" },
    ]);
    const spec = proc.calls.find(
      (c) => c.cmd === "bun" && c.args[0] === "run",
    )!;
    expect(spec.args).toEqual(["run", "test:standards"]);
    expect(spec.cwd).not.toBe(p.work);
    expect(existsSync(spec.cwd!)).toBe(false);
    expect(worktrees(p.work)).toHaveLength(1);
    expect(p.git("branch", "--show-current")).toBe("feat/7-x");
    expect(r.out).toContain(
      `+ merge of ${p.head.slice(0, 7)} with origin/main ${p.git("rev-parse", "--short=7", "origin/main")} — no conflicts`,
    );
    expect(r.last).toBe(
      "✅ merge: test:standards is green on the merge with origin/main",
    );
  });

  /**
   * GitHub создаёт `refs/pull/<N>/head` с задержкой — на одном PR через 15 минут после создания, когда CI уже прошёл
   * (#505); достижимый коммит — от ветки головы или `refs/pull/<N>/merge` — он отдаёт по SHA.
   */
  it("premerge проверяет слияние, когда ссылки refs/pull/<N>/head на origin ещё нет, а коммит головы достижим", () => {
    // голова — только на ветке PR в том же репозитории
    const p = project({
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
      headRef: "refs/heads/feat/7-x",
    });
    const proc = processes();
    const r = premerge(
      fakeGh(p.head, { moved: AFTER }).gh,
      checkoutWithoutHead(p.origin, p.head),
      proc.run,
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(proc.seen).toEqual([
      { "items.txt": "a\nb\nc\n", "uses.txt": "a\n" },
    ]);
    expect(r.out).toContain(
      `+ merge of ${p.head.slice(0, 7)} with origin/main`,
    );
    expect(r.last).toBe(
      "✅ merge: test:standards is green on the merge with origin/main",
    );
  });

  it("зависимости ставятся по lockfile слияния до test:standards", () => {
    const p = project({
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    const steps = proc.calls
      .filter((c) => c.cmd !== "git")
      .map((c) => [c.cmd, ...c.args].join(" "));
    expect(steps).toEqual([
      "bun install --frozen-lockfile",
      "bun run test:standards",
    ]);
    expect(
      new Set(proc.calls.filter((c) => c.cmd !== "git").map((c) => c.cwd)).size,
    ).toBe(1);
    expect(r.out).toContain("+ dependencies: bun install --frozen-lockfile");
  });

  /** Поломка из замера #211: PR зелёный против старого main ссылается на элемент, который main убрал после его CI. */
  it("красный test:standards на слиянии — не вливать (код 1), вывод называет упавший тест", () => {
    const p = project({
      pr: { "uses.txt": "b\n" },
      mainAfter: { "items.txt": "a\n" },
    });
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.out).toContain("  (fail) реестр > ссылка b есть в реестре");
    expect(r.last).toBe(
      "❌ don't merge: test:standards is red on the merge with origin/main — fix the root cause in the PR: rebase onto origin/main, edit, push --force-with-lease, ci-wait again",
    );
    expect(worktrees(p.work)).toHaveLength(1);
  });

  it("красный test:standards на слиянии, пока машина спала, — «не смог проверить» (код 2) со сном и тот же прогон, а не «PR ломает»", () => {
    const p = project({
      pr: { "uses.txt": "b\n" },
      mainAfter: { "items.txt": "a\n" },
    });
    const proc = processes();
    // машина macOS — внешний край: последнее пробуждение — сейчас, в pmset -g log — сон в окне проверки
    const stamp = (ms: number) =>
      `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} +0000`;
    const run = (
      cmd: string,
      args: string[],
      cwd?: string,
      env?: Record<string, string>,
    ): RunResult => {
      const now = Date.now();
      if (cmd === "sysctl")
        return {
          status: 0,
          stdout: `{ sec = ${Math.floor(now / 1000)}, usec = 0 } Mon Dec 14 09:11:06 2026\n`,
          stderr: "",
        };
      if (cmd === "pmset")
        return {
          status: 0,
          stdout: `${stamp(now - 1000)} Sleep               \tEntering Sleep state due to 'Low Power Sleep':TCPKeepAlive=inactive\n${stamp(now)} Wake                \tWake from Deep Idle [CDNVA]\n`,
          stderr: "",
        };
      return proc.run(cmd, args, cwd, env);
    };
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, run);
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(
      /❌ couldn't check: test:standards on the merge — the machine slept \d+ s during the run \(pmset -g log: .+ Low Power Sleep\)/,
    );
    expect(r.last).toBe(
      `the red test:standards isn't counted against main or the PR: pr premerge ${PR} again`,
    );
    expect(r.out).not.toContain("checking bare origin/main");
    expect(worktrees(p.work)).toHaveLength(1);
  });

  it("слияние с текстовым конфликтом — не вливать (код 1), конфликтные файлы и подсказка rebase", () => {
    const p = project({
      pr: { "items.txt": "a\nb\nd\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.code).toBe(1);
    expect(r.last).toBe(
      "❌ don't merge: a merge conflict with origin/main — items.txt; rebase onto origin/main, push --force-with-lease, ci-wait again",
    );
    expect(proc.calls.filter((c) => c.cmd !== "git")).toEqual([]);
    expect(worktrees(p.work)).toHaveLength(1);
  });

  it("скриптов typecheck и test:standards нет — строка ○, вливать можно", () => {
    const p = project({
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
      files: { "package.json": PKG({ test: "sh check.sh" }) },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "○ no fast checks: the merge's package.json has no typecheck or test:standards scripts — step skipped",
    );
    expect(r.last).toBe(
      "✅ merge: the merge with origin/main has no conflicts",
    );
    expect(proc.calls.filter((c) => c.cmd !== "git")).toEqual([]);
  });

  /**
   * Без `test:standards` проект со стандартами проверяется на слиянии одним typecheck или ничем: в одном проекте 89
   * запусков premerge не проверили ничего, в другом стандарт покраснел на main сразу после мержа, который premerge
   * пропустил (#442). Мерж это не останавливает: нехватку скрипта держит check проекта, premerge называет её и отсылает
   * к нему.
   */
  it("premerge в проекте со стандартами без test:standards называет, что стандарты на слиянии не проверены", () => {
    const unchecked = (roots: string) =>
      `○ ${roots} aren't checked on the merge: the merge's package.json has no test:standards script — the project's check names the line to add (bunx github:miroshnik/elves check)`;
    const standards = { "tests/standards/registry/registry.test.ts": "" };
    const typed = project({
      files: {
        ...TYPED,
        ...standards,
        "package.json": PKG({ typecheck: "sh tc.sh" }),
      },
      pr: { "calls.txt": "other\ncommentsIn\n" },
      mainAfter: { "uses.txt": "a\n" },
    });
    const r = premerge(fakeGh(typed.head, { moved: AFTER }).gh, typed.work);
    expect(r.code).toBe(0);
    expect(r.out).toContain(unchecked("tests/standards"));
    expect(r.last).toBe(
      "✅ merge: typecheck is green on the merge with origin/main",
    );

    const bare = project({
      files: {
        "package.json": PKG({}),
        "tests/architecture/layers.test.ts": "",
        ...standards,
      },
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const none = premerge(fakeGh(bare.head, { moved: AFTER }).gh, bare.work);
    expect(none.code).toBe(0);
    expect(none.out).toContain(
      unchecked("tests/standards, tests/architecture"),
    );
    expect(none.last).toBe(
      "✅ merge: the merge with origin/main has no conflicts",
    );

    // test:standards есть — стандарты проверены, строки нет
    const spec = project({
      files: standards,
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const checked = premerge(fakeGh(spec.head, { moved: AFTER }).gh, spec.work);
    expect(checked.last).toBe(
      "✅ merge: test:standards is green on the merge with origin/main",
    );
    expect(checked.out).not.toContain("aren't checked");
  });

  it("команды слияния — Bun: зависимости — bun install --frozen-lockfile по lockfile Bun, скрипты — bun run; lockfile Bun нет — без установки", () => {
    const cases: [Record<string, string>, string | null, string][] = [
      [
        { "bun.lock": "{}" },
        "bun install --frozen-lockfile",
        "bun run test:standards",
      ],
      [
        { "bun.lockb": "" },
        "bun install --frozen-lockfile",
        "bun run test:standards",
      ],
      // проект не на Bun — строки check; веток npm, pnpm и Yarn у premerge нет (#910)
      [
        {
          "package.json": JSON.stringify({ packageManager: "pnpm@10.1.0" }),
          "bun.lock": "{}",
          "pnpm-lock.yaml": "",
        },
        "bun install --frozen-lockfile",
        "bun run test:standards",
      ],
      [{ "package-lock.json": "{}" }, null, "bun run test:standards"],
      [{}, null, "bun run test:standards"],
    ];
    for (const [files, install, run] of cases) {
      const dir = scratch();
      writeFileSync(path.join(dir, "package.json"), "{}");
      for (const [f, c] of Object.entries(files))
        writeFileSync(path.join(dir, f), c);
      const cmds = projectCommands(dir);
      expect([
        cmds.install?.join(" ") ?? null,
        cmds.run("test:standards").join(" "),
      ]).toEqual([install, run]);
    }
  });
});

/**
 * Семантический конфликт двух PR, влитых почти одновременно, ловит typecheck за секунды, а стандарты — нет (#292):
 * PR убрал функцию, а влитый после его CI коммит `main` её позвал — `test:standards` на слиянии зелёный, `main` упал на
 * typecheck. Поэтому на слиянии — быстрые проверки по порядку CI: `typecheck`, затем `test:standards`, какие есть в
 * `package.json`; до первой красной.
 */
describe("pr premerge: typecheck на слиянии со свежим main — до test:standards, как в CI", () => {
  const AFTER = "2026-10-02T10:20:00Z";
  // шаги проверок: git и вопрос машине о сне после красной (#930, sysctl и pmset) — не они
  const steps = (proc: ReturnType<typeof processes>) =>
    proc.calls
      .filter((c) => !["git", "sysctl", "pmset"].includes(c.cmd))
      .map((c) => [c.cmd, ...c.args].join(" "));

  it("слияние с красным typecheck premerge не вливает и называет ошибку компилятора", () => {
    // PR убрал commentsIn, main после CI PR его позвал; test:standards слияния зелёный — реестр не тронут
    const p = project({
      files: TYPED,
      pr: { "exports.txt": "other\n" },
      mainAfter: { "calls.txt": "other\ncommentsIn\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "bun run typecheck failed:\n  src/calls.ts(2,1): error TS2304: Cannot find name 'commentsIn'.",
    );
    expect(r.last).toBe(
      "❌ don't merge: typecheck is red on the merge with origin/main — fix the root cause in the PR: rebase onto origin/main, edit, push --force-with-lease, ci-wait again",
    );
    // test:standards после красного typecheck не идёт, голый main проверяется тем, что упало
    expect(steps(proc)).toEqual([
      "bun install --frozen-lockfile",
      "bun run typecheck",
      "bun install --frozen-lockfile",
      "bun run typecheck",
    ]);
    expect(worktrees(p.work)).toHaveLength(1);
  });

  it("ошибку bun check под агентом — XML-блок — premerge называет строкой tsc", () => {
    const p = project({
      files: { ...TYPED, "tc.sh": BUN_CHECK },
      pr: { "exports.txt": "other\n" },
      mainAfter: { "calls.txt": "other\ncommentsIn\n" },
    });
    const r = premerge(
      fakeGh(p.head, { moved: AFTER }).gh,
      p.work,
      processes().run,
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "bun run typecheck failed:\n  src/calls.ts(2,1): error TS2304: Cannot find name 'commentsIn'.\n",
    );
    expect(r.out).not.toContain("<error");
  });

  it("typecheck идёт на слиянии до test:standards, оба зелёные — вливать можно", () => {
    const p = project({
      files: TYPED,
      pr: { "calls.txt": "other\ncommentsIn\n" },
      mainAfter: { "uses.txt": "a\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.code).toBe(0);
    expect(steps(proc)).toEqual([
      "bun install --frozen-lockfile",
      "bun run typecheck",
      "bun run test:standards",
    ]);
    expect(r.last).toBe(
      "✅ merge: typecheck and test:standards are green on the merge with origin/main",
    );
  });

  it("без скрипта typecheck в package.json premerge проверяет одним test:standards", () => {
    const p = project({
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.code).toBe(0);
    expect(steps(proc)).toEqual([
      "bun install --frozen-lockfile",
      "bun run test:standards",
    ]);
    expect(r.last).toBe(
      "✅ merge: test:standards is green on the merge with origin/main",
    );
  });
});

/**
 * Скрипт стандартов назывался `test:spec` (#1017). Скилл машины новее проекта, пока проект не обновил флоу, а PR с
 * обновлением переименовывает скрипт сам: у слияния и у голого main имена разные.
 */
describe("pr premerge: скрипт стандартов проекта — под новым именем или под прежним", () => {
  const OLD = PKG({ "test:spec": "sh check.sh" });
  const NEW = PKG({ "test:standards": "sh check.sh" });
  const spec = (proc: ReturnType<typeof processes>) =>
    proc.calls
      .filter((c) => c.cmd === "bun" && c.args[0] === "run")
      .map((c) => c.args[1]);

  it("pr premerge запускает стандарты проекта со скриптом test:spec и проекта со скриптом test:standards", () => {
    for (const [pkg, script] of [
      [OLD, "test:spec"],
      [NEW, "test:standards"],
    ] as const) {
      const p = project({
        files: { "package.json": pkg, "tests/standards/x.test.ts": "" },
        pr: { "uses.txt": "a\n" },
        mainAfter: { "items.txt": "a\nb\nc\n" },
      });
      const proc = processes();
      const r = premerge(
        fakeGh(p.head, { moved: "2026-10-02T10:20:00Z" }).gh,
        p.work,
        proc.run,
      );
      expect(spec(proc)).toEqual([script]);
      expect(r.out).not.toContain("aren't checked on the merge");
      expect({ code: r.code, last: r.last }).toEqual({
        code: 0,
        last: `✅ merge: ${script} is green on the merge with origin/main`,
      });
    }
  });

  it("PR переименовал скрипт стандартов, а main красный сам — голый main проверяется прежним именем, и PR не виноват", () => {
    const p = project({
      files: { "package.json": OLD },
      pr: { "package.json": NEW },
      mainAfter: { "uses-main.txt": "нет\n" },
    });
    const proc = processes();
    const r = premerge(
      fakeGh(p.head, { moved: "2026-10-02T10:20:00Z" }).gh,
      p.work,
      proc.run,
    );
    expect(spec(proc)).toEqual(["test:standards", "test:spec"]);
    expect(r.out).toContain("main is red by itself: test:standards is red");
    expect(r.out).not.toContain("❌ don't merge");
  });
});

const WAIT = path.resolve(
  import.meta.dir,
  "../../../skills/ci-wait/scripts/ci-wait.sh",
);
const GITHUB = path.resolve(
  import.meta.dir,
  "../../../skills/github/scripts/github.ts",
);
const MAIN_RED =
  "⛔ don't merge: main is red, not this PR — don't fix it in your PR";

/**
 * Красный `main` видели только следующие PR: каждая сессия чинила его в своём PR или ждала вслепую, а владелец
 * рассылал «не пушить» (#282). `premerge` отличает «мой PR ломает» от «`main` уже красный»: слияние красное —
 * упавшая проверка ещё и на голом `main`; красная там тем же — отдельный исход, код 3. Красный чек последнего коммита
 * `main` (деплой, смоук) — тот же исход. Сессия не вливает и в своём PR не чинит: один баг «main красный…» на всех,
 * `premerge` называет открытый или команду завести, остальные ждут его закрытия. PR, который этот баг закрывает, — починка:
 * красный `main` его не останавливает.
 */
describe("pr premerge: main красный — не этот PR: не вливать и не чинить в своём PR", () => {
  const AFTER = "2026-10-02T10:20:00Z";

  it("красный test:standards и на слиянии PR, и на голом main — premerge выходит отдельным кодом «main красный», а не «PR ломает»", () => {
    // после CI PR main сам сломал реестр; PR его не трогает
    const p = project({
      pr: { "other.txt": "x\n" },
      mainAfter: { "uses.txt": "z\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(proc.seen).toEqual([
      { "items.txt": "a\nb\n", "uses.txt": "z\n" },
      { "items.txt": "a\nb\n", "uses.txt": "z\n" },
    ]);
    expect(r.out).toContain(
      "main is red by itself: test:standards is red on bare origin/main too, with the same failures",
    );
    expect(r.last).toBe(MAIN_RED);
    expect(worktrees(p.work)).toHaveLength(1);
  });

  it("красный typecheck и на слиянии, и на голом main тем же — код 3; ошибки компилятора сверяются без позиции", () => {
    // после CI PR main сам позвал необъявленное; PR дописал вызов выше — на слиянии та же ошибка строкой ниже
    const p = project({
      files: { ...TYPED, "calls.txt": "other\nother\nother\n" },
      pr: { "calls.txt": "commentsIn\nother\nother\nother\n" },
      mainAfter: { "calls.txt": "other\nother\nother\nmissing\n" },
    });
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work);
    expect(r.out).toContain(
      "  src/calls.ts(5,1): error TS2304: Cannot find name 'missing'.",
    );
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "main is red by itself: typecheck is red on bare origin/main too, with the same failures",
    );
    expect(r.out).toContain(`--title "main красный: typecheck"`);
    expect(r.last).toBe(MAIN_RED);
  });

  it("main красный на typecheck, а PR ломает ещё своё — код 1, вывод называет ошибки компилятора PR", () => {
    const p = project({
      files: { ...TYPED, "calls.txt": "other\nother\nother\n" },
      pr: { "calls.txt": "gone\nother\nother\nother\n" },
      mainAfter: { "calls.txt": "other\nother\nother\nmissing\n" },
    });
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "main is red by itself, the PR breaks beyond it:\n  src/calls.ts(1,1): error TS2304: Cannot find name 'gone'.\n❌ don't merge: typecheck is red",
    );
  });

  it("main красный, а PR ломает ещё своё — код 1, вывод называет тесты, которые ломает PR", () => {
    const p = project({
      pr: { "uses-pr.txt": "q\n" },
      mainAfter: { "uses.txt": "z\n" },
    });
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "main is red by itself, the PR breaks beyond it:\n  (fail) реестр > ссылка q есть в реестре",
    );
    expect(r.out).not.toContain("beyond it:\n  (fail) реестр > ссылка z");
    expect(r.last).toStartWith(
      "❌ don't merge: test:standards is red on the merge with origin/main",
    );
  });

  it("красный чек последнего коммита main — premerge не вливает и называет чек", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const proc = processes();
    const main: MainChecks = {
      runs: [
        { id: 1, name: "deploy", conclusion: "failure" },
        { id: 2, name: "tests", conclusion: "failure" },
        { id: 3, name: "tests", conclusion: "success" }, // перезапуск позеленел — чек не красный
        { id: 4, name: "smoke", status: "in_progress", conclusion: null },
      ],
      statuses: [
        { context: "preview", state: "error" },
        { context: "lint", state: "success" },
      ],
    };
    const r = premerge(fakeGh(p.head, { main }).gh, p.work, proc.run);
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "main is red: checks deploy, preview of the last commit of main (c0ffee1)",
    );
    expect(r.last).toBe(MAIN_RED);
    expect(proc.calls).toEqual([]);
  });

  /**
   * Исключения для job публикации спеки (#443) больше нет (#960): флоу публикацию не делает, и job с таким именем —
   * job проекта, как любая другая.
   */
  it("`github pr premerge` не знает джобы `spec-publish`: её красный — как у любой другой джобы", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const proc = processes();
    const main: MainChecks = {
      runs: [
        { name: "spec-publish", conclusion: "failure" },
        { name: "ci / spec-publish", conclusion: "failure" }, // тот же job в реюзабельном workflow
        { name: "tests", conclusion: "success" },
      ],
    };
    const r = premerge(fakeGh(p.head, { main }).gh, p.work, proc.run);
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "main is red: checks ci / spec-publish, spec-publish of the last commit of main (c0ffee1)",
    );
    expect(r.out).not.toContain("not counted");
    expect(r.last).toBe(MAIN_RED);
    expect(proc.calls).toEqual([]);
  });

  it("открытый баг «main красный…» — premerge называет его и команду ожидания; бага нет — команду завести", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      runs: [{ name: "deploy", conclusion: "timed_out" }],
    };
    const found = premerge(
      fakeGh(p.head, {
        main,
        bugs: [{ number: 41, title: "main красный: чек deploy" }],
      }).gh,
      p.work,
    );
    expect(found.out).toContain(
      `bug on red main — #41 «main красный: чек deploy»: wait for it to close — bash ${WAIT} issue 41 as a background command, then pr premerge ${PR} again`,
    );
    const none = fakeGh(p.head, { main, owner: "Organization" });
    const r = premerge(none.gh, p.work);
    expect(none.calls.find((c) => c.startsWith("search/issues?"))).toBe(
      `search/issues?q=${encodeURIComponent(`repo:${SLUG} is:issue is:open in:title "main красный"`)}&per_page=20`,
    );
    expect(r.out).toContain(
      `no bug on red main about check deploy — find an open one on the failed test or file one (label — the failed test's decision) and ask the owner whether to queue it: bun --no-env-file ${GITHUB} task new --type Баг --priority Urgent --title "main красный: чек deploy"; wait for it to close — bash ${WAIT} issue <N> as a background command, then pr premerge ${PR} again`,
    );
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
  });

  /**
   * Круг #886: выпуск пачки ждёт закрытия бага на красный main, а мерж бага в ту же пачку ждал бы выпуска. `pr premerge`
   * выпуска называл только заведение бага и его ожидание — диспетчер выдавал баг в пачку, и выпуск ждал вечно.
   */
  it("`pr premerge` выпуска пачки на красном main называет выдачу бага мимо пачки", () => {
    const BATCH = "batch/2026-11-21-1";
    const p = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      runs: [{ name: "deps", conclusion: "failure" }],
    };
    const release = (bugs: { number: number; title: string }[]) =>
      premerge(
        fakeGh(p.head, {
          main,
          bugs,
          ref: BATCH,
          body: "Выпуск пачки.\n\nCloses #47\n",
        }).gh,
        p.work,
      );
    const PAST =
      `○ PR #${PR} is the release of ${BATCH}: the bug on red main goes past the batch — the dispatcher's task queue (the bug in its group) hands it out with --main, ` +
      `its PR into main with the full CI: into ${BATCH} its merge would wait for this release`;
    const found = release([{ number: 41, title: "main красный: чек deps" }]);
    expect(found.code).toBe(1);
    expect(found.out).toContain(
      `bug on red main — #41 «main красный: чек deps»: wait for it to close — bash ${WAIT} issue 41 as a background command, then pr premerge ${PR} again`,
    );
    expect(found.out).toContain(PAST);
    expect(found.last).toBe(MAIN_RED);
    expect(found.next).toBe(
      `Next: the bug's executor past the batch — task queue with the bug in its group prints its prompt with --main (into ${BATCH} its merge would wait for this release); ` +
        `then the close of the bug on the red base — its wait above (ci-wait.sh issue <N>, a background command), then bun --no-env-file ${GITHUB} pr premerge ${PR}`,
    );
    // бага нет — его заведение, вопрос владельцу и та же выдача мимо пачки
    const none = release([]);
    expect(none.out).toContain(
      `task new --type Баг --title "main красный: чек deps"`,
    );
    expect(none.out).toContain(PAST);
    // PR задачи на красном main — как прежде: ожидание бага, без выдачи мимо пачки
    const task = premerge(fakeGh(p.head, { main, bugs: [] }).gh, p.work);
    expect(task.out).not.toContain("past the batch");
    expect(task.next).toStartWith(MAIN_RED_NEXT);
  });

  it("pr premerge в проекте на en находит баг «main is red: …» и подсказывает его заголовок", () => {
    const p = project({
      pr: { "uses.txt": "a\n" },
      files: { ".agents/elves.json": '{ "language": "en" }\n' },
    });
    const main: MainChecks = {
      runs: [{ name: "deploy", conclusion: "timed_out" }],
    };
    const found = premerge(
      fakeGh(p.head, {
        main,
        bugs: [{ number: 41, title: "main is red: check deploy" }],
      }).gh,
      p.work,
    );
    expect(found.out).toContain(
      `bug on red main — #41 «main is red: check deploy»: wait for it to close — bash ${WAIT} issue 41 as a background command`,
    );
    const none = fakeGh(p.head, { main });
    const r = premerge(none.gh, p.work);
    const query = (title: string) =>
      `search/issues?q=${encodeURIComponent(`repo:${SLUG} is:issue is:open in:title "${title}"`)}&per_page=20`;
    // ищется заголовок на каждом языке словаря, язык проекта первым
    expect(none.calls.filter((c) => c.startsWith("search/issues?"))).toEqual([
      query("main is red"),
      query("main красный"),
    ]);
    expect(r.out).toContain(
      `task new --type Bug --title "main is red: check deploy"`,
    );
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
  });

  it("баг на красную ветку на другом языке словаря тоже найден: проект на en, баг «main красный: чек deploy»", () => {
    const p = project({
      pr: { "uses.txt": "a\n" },
      files: { ".agents/elves.json": '{ "language": "en" }\n' },
    });
    const main: MainChecks = {
      runs: [{ name: "deploy", conclusion: "failure" }],
    };
    const r = premerge(
      fakeGh(p.head, {
        main,
        bugs: [{ number: 41, title: "main красный: чек deploy" }],
      }).gh,
      p.work,
    );
    expect(r.out).toContain(
      "bug on red main — #41 «main красный: чек deploy»: wait for it to close",
    );
    expect(r.out).not.toContain("task new --type");
  });

  /**
   * Открытый баг «main красный…» мог остаться от другой поломки (#338): ждать его — ждать того, что main зелёным не
   * сделает. Ждать — бага, чей заголовок называет упавший чек; остальные идут строкой «про другой чек».
   */
  it("premerge при красном main ждёт бага, чей заголовок называет упавший чек", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      runs: [{ name: "ci / job", conclusion: "failure" }],
    };
    const bugs = [
      { number: 40, title: "main красный: чек smoke" },
      { number: 41, title: "main красный: чек ci / job" },
    ];
    const r = premerge(fakeGh(p.head, { main, bugs }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "○ #40 «main красный: чек smoke» — about another check: don't wait",
    );
    expect(r.out).toContain(
      `bug on red main — #41 «main красный: чек ci / job»: wait for it to close — bash ${WAIT} issue 41 as a background command`,
    );
    expect(r.out).not.toContain("issue 40");
    expect(r.out).not.toContain("no bug on red");
    expect(r.last).toBe(MAIN_RED);
  });

  it("premerge при красном main и открытом баге про другой чек просит завести баг на упавший", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      runs: [{ name: "test", conclusion: "failure" }],
    };
    // «test» в «test:standards» — часть другого имени, не упавший чек
    const bugs = [
      { number: 40, title: "main красный: чек smoke" },
      { number: 42, title: "main красный: test:standards" },
    ];
    const r = premerge(fakeGh(p.head, { main, bugs }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "○ #40 «main красный: чек smoke» — about another check: don't wait\n○ #42 «main красный: test:standards» — about another check: don't wait",
    );
    expect(r.out).not.toContain("bug on red main —");
    expect(r.out).toContain(
      `no bug on red main about check test — find an open one on the failed test or file one (label — the failed test's decision) and ask the owner whether to queue it: bun --no-env-file ${GITHUB} task new --type Баг --title "main красный: чек test"; wait for it to close — bash ${WAIT} issue <N> as a background command, then pr premerge ${PR} again`,
    );
    expect(r.last).toBe(MAIN_RED);
  });

  it("красных чеков несколько, открытый баг называет часть — premerge ждёт его и просит завести баг на остальные", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      runs: [
        { name: "deploy", conclusion: "failure" },
        { name: "smoke", conclusion: "failure" },
        { name: "e2e", conclusion: "failure" },
      ],
    };
    const r = premerge(
      fakeGh(p.head, {
        main,
        bugs: [{ number: 41, title: "main красный: чеки deploy, e2e" }],
      }).gh,
      p.work,
    );
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "bug on red main — #41 «main красный: чеки deploy, e2e»: wait for it to close",
    );
    expect(r.out).toContain(
      `no bug on red main about check smoke — find an open one on the failed test or file one (label — the failed test's decision) and ask the owner whether to queue it: bun --no-env-file ${GITHUB} task new --type Баг --title "main красный: чек smoke"`,
    );
  });

  it("красный test:standards и на голом main — premerge ждёт бага, чей заголовок называет test:standards", () => {
    const p = project({
      pr: { "other.txt": "x\n" },
      mainAfter: { "uses.txt": "z\n" },
    });
    const bugs = [
      { number: 40, title: "main красный: typecheck" },
      { number: 43, title: "main красный: test:standards — реестр > ссылка z" },
    ];
    const r = premerge(fakeGh(p.head, { moved: AFTER, bugs }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "○ #40 «main красный: typecheck» — about another check: don't wait",
    );
    expect(r.out).toContain(
      "bug on red main — #43 «main красный: test:standards — реестр > ссылка z»: wait for it to close",
    );
  });

  it("PR закрывает открытый баг «main красный…» — красный main его не останавливает: это починка", () => {
    // поиск отстаёт — бывает и дубль: починка закрывает не обязательно первый
    const bugs = [
      { number: 40, title: "main красный: чек deploy" },
      { number: 41, title: "main красный: test:standards" },
    ];
    const fix = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      runs: [{ name: "deploy", conclusion: "failure" }],
    };
    const r = premerge(
      fakeGh(fix.head, { main, bugs, body: "Чиню деплой.\n\nCloses #41" }).gh,
      fix.work,
    );
    expect(r.out).toContain(
      "○ main is red — check deploy of the last commit of main (c0ffee1); the PR closes bug #41 about it — checking the PR as usual",
    );
    expect(r.code).toBe(0);
    // починка, которая не чинит: красное слияние — её, код 1
    const p = project({
      pr: { "other.txt": "x\n" },
      mainAfter: { "uses.txt": "z\n" },
    });
    const red = premerge(
      fakeGh(p.head, { moved: AFTER, bugs, body: "Fixes #41" }).gh,
      p.work,
    );
    expect(red.code).toBe(1);
    expect(red.last).toStartWith(
      "❌ don't merge: test:standards is red on the merge with origin/main",
    );
  });
});

/**
 * Регрессия задачи, покрасившая main (#699, эпик #645): баг — переоткрытая задача, а не «main красный…», и её
 * починка — PR с «Closes #N» этой задачи; код 3 «жди баг» не давал её влить. PR другой задачи ждёт, как прежде.
 */
describe("pr premerge: чеки main — прогоны main, не любой ветки на его SHA", () => {
  /** Ветка пачки заведена на вершине main и запушена: её прогон на том же SHA отменён следующим пушем. */
  const BATCH_RUN = 61;

  it("красный чек прогона другой ветки на SHA базы не делает базу красной", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      suites: [{ id: BATCH_RUN, head_branch: "batch/2026-10-26-1" }],
      runs: [
        { id: 10, name: "ci-ok", conclusion: "success" },
        { id: 20, name: "ci-ok", conclusion: "failure", suite: BATCH_RUN },
        { id: 21, name: "report", conclusion: "failure", suite: BATCH_RUN },
      ],
    };
    const r = premerge(fakeGh(p.head, { main }).gh, p.work);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "○ report red on the last commit of main (c0ffee1) in a run of branch batch/2026-10-26-1, not of main: not counted",
    );
    expect(r.out).not.toContain("main is red");
  });

  it("агрегат, упавший из-за отменённых джобов своего прогона, не делает базу красной", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const main: MainChecks = {
      runs: [
        {
          id: 1,
          name: "verify (1)",
          conclusion: "cancelled",
          started: "2026-10-26T10:00:00Z",
          completed: "2026-10-26T10:00:30Z",
        },
        {
          id: 2,
          name: "verify (2)",
          conclusion: "cancelled",
          started: "2026-10-26T10:00:00Z",
          completed: "2026-10-26T10:00:31Z",
        },
        {
          id: 3,
          name: "ci-ok",
          conclusion: "failure",
          started: "2026-10-26T10:00:35Z",
          completed: "2026-10-26T10:00:40Z",
        },
      ],
    };
    const r = premerge(fakeGh(p.head, { main }).gh, p.work);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "○ ci-ok red on the last commit of main (c0ffee1) after cancelled jobs of its run — the verdict of a cancelled run, not a check of main: not counted",
    );
  });

  it("красный чек прогона самой базы делает её красной, как раньше — и джоб, упавший рядом с отменёнными (fail-fast)", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const own = premerge(
      fakeGh(p.head, {
        main: {
          runs: [{ id: 10, name: "ci-ok", conclusion: "failure" }],
          suites: [{ id: BATCH_RUN, head_branch: "batch/2026-10-26-1" }],
        },
      }).gh,
      p.work,
    );
    expect(own.code).toBe(1);
    expect(own.next).toStartWith(MAIN_RED_NEXT);
    expect(own.out).toContain(
      "main is red: check ci-ok of the last commit of main (c0ffee1)",
    );
    const main: MainChecks = {
      runs: [
        {
          id: 1,
          name: "verify (1)",
          conclusion: "failure",
          started: "2026-10-26T10:00:00Z",
          completed: "2026-10-26T10:00:20Z",
        },
        {
          id: 2,
          name: "verify (2)",
          conclusion: "cancelled",
          started: "2026-10-26T10:00:00Z",
          completed: "2026-10-26T10:00:21Z",
        },
        {
          id: 3,
          name: "ci-ok",
          conclusion: "failure",
          started: "2026-10-26T10:00:25Z",
          completed: "2026-10-26T10:00:30Z",
        },
      ],
    };
    const fast = premerge(fakeGh(p.head, { main }).gh, p.work);
    expect(fast.code).toBe(1);
    expect(fast.next).toStartWith(MAIN_RED_NEXT);
    expect(fast.out).toContain(
      "main is red: check verify (1) of the last commit of main (c0ffee1)",
    );
  });
});

describe("pr premerge: красный main чинит PR задачи, чей коммит его покрасил", () => {
  const RED_PUSH = "b".repeat(40);
  const COMMIT = "d".repeat(40);
  const main: MainChecks = {
    runs: [{ id: 55, name: "CI", conclusion: "failure" }],
    push: {
      before: RED_PUSH,
      commits: [
        { sha: "e".repeat(40), message: "docs: x\n\nRefs #670" },
        { sha: COMMIT, message: "fix(ci): предел apt-get\n\nRefs #674" },
      ],
    },
  };

  it("pr premerge на красном main пропускает PR, закрывающий задачу, чей коммит его покрасил", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const r = premerge(
      fakeGh(p.head, { main, body: "Чиню zsh.\n\nCloses #674" }).gh,
      p.work,
    );
    expect(r.out).toContain(
      `○ main is red — check CI of the last commit of main (c0ffee1); this PR fixes red main: it closes #674, whose commit ${COMMIT.slice(0, 7)} made it red — checking the PR as usual`,
    );
    expect(r.code).toBe(0);
    // выпуск пачки: задачу называет «Closes #N» влитого PR выпуска, коммиты — без Refs
    const release: MainChecks = {
      ...main,
      push: {
        before: RED_PUSH,
        commits: [{ sha: COMMIT, message: "feat: y" }],
        pulls: [{ number: 693, body: "Closes #672\nCloses #674" }],
      },
    };
    const fix = premerge(
      fakeGh(p.head, { main: release, body: "Closes #674" }).gh,
      p.work,
    );
    expect(fix.out).toContain("this PR fixes red main: it closes #674");
    expect(fix.code).toBe(0);
  });

  it("pr premerge на красном main останавливает PR другой задачи кодом 3", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const other = premerge(
      fakeGh(p.head, { main, body: "Closes #675" }).gh,
      p.work,
    );
    expect(other.code).toBe(1);
    expect(other.next).toStartWith(MAIN_RED_NEXT);
    expect(other.out).not.toContain("this PR fixes red main");
    expect(other.last).toBe(MAIN_RED);
    // без «Closes» — тоже: ветка задачи сама по себе починкой не делает
    const bare = fakeGh(p.head, { main });
    expect(premerge(bare.gh, p.work).next).toStartWith(MAIN_RED_NEXT);
    expect(bare.calls.filter((c) => c.includes("/compare/"))).toEqual([]);
  });

  it("упавший шаг установки называет баг красного main по чеку и шагу", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const steps = [
      { name: "Set up job", conclusion: "success" },
      { name: "Install zsh", conclusion: "failure" },
      { name: "Test", conclusion: "skipped" },
    ];
    const red: MainChecks = {
      runs: [
        {
          id: 55,
          name: "CI",
          conclusion: "failure",
          app: { id: 15368 },
          steps,
        },
      ],
    };
    const r = premerge(fakeGh(p.head, { main: red }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.next).toStartWith(MAIN_RED_NEXT);
    expect(r.out).toContain(
      "main is red: check CI (step Install zsh) of the last commit of main (c0ffee1)",
    );
    expect(r.out).toContain(
      `no bug on red main about check CI (step Install zsh) — find an open one on the failed test or step or file one (label — the failed test's decision; a step without a test — install, network — is named by the check and the step, no decision label) and ask the owner whether to queue it: bun --no-env-file ${GITHUB} task new --type Баг --title "main красный: чек CI (шаг Install zsh)"`,
    );
    // открытый баг по чеку — его и ждут
    const found = premerge(
      fakeGh(p.head, {
        main: red,
        bugs: [{ number: 41, title: "main красный: чек CI (шаг Install zsh)" }],
      }).gh,
      p.work,
    );
    expect(found.out).toContain(
      "bug on red main — #41 «main красный: чек CI (шаг Install zsh)»: wait for it to close",
    );
  });
});

/**
 * Красный main, который чинит сам PR (#893): выпуск пачки отвечал ⛔ «main is red, not this PR» на плановой проверке
 * версий, красной на main, — отставание, которое чинит задача из этой же пачки, а баг на красный main закрыл бы только
 * мерж этого выпуска — круг. Проверка, красная на последнем коммите main, зелёная на голове PR — PR её чинит. На PR она
 * не идёт (джоб по расписанию, только для main) — решают `paths` её воркфлоу у `push` и `pull_request` (вопрос 1): PR
 * меняет такой файл — чинит; без `paths` — ⛔, как прежде, и строка, почему не решено.
 */
describe("pr premerge: красный main чинит сам PR", () => {
  const ACTIONS = { id: 15368 };
  const main: MainChecks = {
    runs: [{ id: 55, name: "deps", conclusion: "failure", app: ACTIONS }],
  };

  it("`pr premerge` PR, на чьей голове зелёная проверка, красная на последнем коммите main, не отвечает ⛔: PR чинит красный main", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const at = `the head of PR #${PR} (${p.head.slice(0, 7)})`;
    const r = premerge(
      fakeGh(p.head, { main, onHead: { deps: "success", tests: "success" } })
        .gh,
      p.work,
    );
    expect(r.out).toContain(
      `○ main is red — check deps of the last commit of main (c0ffee1); this PR fixes red main: deps is green on ${at} — checking the PR as usual`,
    );
    expect(r.out).not.toContain(MAIN_RED);
    expect(r.code).toBe(0);
    expect(r.last).toStartWith(
      `✅ merge: main hasn't moved since the CI of PR #${PR}`,
    );
    // выпуск пачки — так же: его голову проверил полный CI
    const release = premerge(
      fakeGh(p.head, {
        main,
        onHead: { deps: "success" },
        ref: "batch/2026-11-21-1",
        body: "Closes #47\n",
      }).gh,
      p.work,
    );
    expect(release.out).toContain(
      `this PR fixes red main: deps is green on ${at}`,
    );
    expect(release.code).toBe(0);
    // красная и на голове — не его починка: ⛔, как прежде
    const red = premerge(
      fakeGh(p.head, { main, onHead: { deps: "failure" } }).gh,
      p.work,
    );
    expect(red.code).toBe(1);
    expect(red.next).toStartWith(MAIN_RED_NEXT);
    expect(red.out).not.toContain("this PR fixes");
    expect(red.last).toBe(MAIN_RED);
    // красных несколько: зелёная на голове — его, баг ждут только на остальные
    const two: MainChecks = {
      runs: [
        ...main.runs!,
        { id: 56, name: "deploy", conclusion: "failure", app: ACTIONS },
      ],
    };
    const part = premerge(
      fakeGh(p.head, {
        main: two,
        onHead: { deps: "success", deploy: "failure" },
      }).gh,
      p.work,
    );
    expect(part.out).toContain(
      `○ deps is green on ${at}: this PR fixes it — main stays red by the rest`,
    );
    expect(part.out).toContain(`--title "main красный: чек deploy"`);
    expect(part.code).toBe(1);
    expect(part.last).toBe(MAIN_RED);
  });

  it("pr premerge решает по paths воркфлоу проверки, которой на PR нет: PR меняет такой файл — чинит красный main, воркфлоу без paths — ⛔ и строка, почему не решено", () => {
    const WF = ".github/workflows/deps.yml";
    const on = (push: string) =>
      `on:\n  schedule:\n    - cron: "0 6 * * *"\n${push}jobs:\n  deps:\n    runs-on: ubuntu-latest\n    steps: [{ run: "true" }]\n`;
    const workflows = [
      {
        suite: 50,
        path: WF,
        text: on(
          `  push:\n    branches: [main]\n    paths: ["package.json", "skills/**", "!skills/**/*.md"]\n`,
        ),
      },
    ];
    const changed = (...paths: string[]) =>
      paths.map((x) => ({ path: x, changeType: "MODIFIED" }));
    const p = project({ pr: { "uses.txt": "a\n" } });
    // на голове PR её нет или джоб пропущен по условию — она на PR не идёт
    for (const onHead of [{ tests: "success" }, { deps: "skipped" }] as Record<
      string,
      string
    >[]) {
      const fixes = premerge(
        fakeGh(p.head, {
          main,
          workflows,
          onHead,
          files: changed("README.md", "package.json"),
        }).gh,
        p.work,
      );
      expect(fixes.out).toContain(
        `○ main is red — check deps of the last commit of main (c0ffee1); this PR fixes red main: deps doesn't run on PR #${PR} — its workflow ${WF} runs for the paths package.json, skills/**, !skills/**/*.md, and the PR changes package.json — checking the PR as usual`,
      );
      expect(fixes.code).toBe(0);
    }
    // PR не меняет файлов воркфлоу — отрицание снимает взятое: не его починка
    const other = premerge(
      fakeGh(p.head, {
        main,
        workflows,
        files: changed("README.md", "skills/a/SKILL.md"),
      }).gh,
      p.work,
    );
    expect(other.out).not.toContain("this PR fixes");
    expect(other.code).toBe(1);
    expect(other.last).toBe(MAIN_RED);
    // без paths — по файлам не решить: ⛔ и строка, почему
    const bare = premerge(
      fakeGh(p.head, {
        main,
        workflows: [{ suite: 50, path: WF, text: on("") }],
        files: changed("package.json"),
      }).gh,
      p.work,
    );
    expect(bare.out).toContain(
      `○ deps doesn't run on PR #${PR}, and its workflow ${WF} has no paths for push or pull_request — whether the PR fixes it isn't decided: counted as red main`,
    );
    expect(bare.code).toBe(1);
    expect(bare.last).toBe(MAIN_RED);
  });
});

/**
 * GitHub не вливает rebase-мержем PR больше 100 коммитов (#928): выпуск из 108 коммитов, зелёный и без конфликтов,
 * premerge пропустил, а `gh pr merge --rebase` ответил «This branch can't be rebased». REST отдаёт `rebaseable: false`
 * — premerge читает его до остальных проверок.
 */
describe("pr premerge: PR, который GitHub не вливает rebase-мержем", () => {
  const BATCH = "batch/2026-12-14-1";
  it("`pr premerge` не возвращает 0 у PR, который GitHub не считает rebaseable, и называет причину", () => {
    const p = project({ pr: { "uses.txt": "b\n" } });
    const over = premerge(
      fakeGh(p.head, {
        rebase: { rebaseable: false, mergeable: true, commits: 101 },
      }).gh,
      p.work,
    );
    expect(over.code).toBe(1);
    expect(over.out.split("\n")).toEqual([
      `❌ don't merge: GitHub can't rebase-merge PR #${PR} (rebaseable: false) — its 101 commits are more than GitHub's rebase-merge limit of 100; gh pr merge --rebase would answer «This branch can't be rebased»`,
    ]);
    expect(over.next).toBe(
      `Next: squash the PR's commits to at most 100 keeping its tree (the old and the new head's trees equal), push --force-with-lease, ci-wait, pr premerge ${PR} again`,
    );
    // в пределе — причину GitHub не называет: шаг — ребейз на базу
    const within = premerge(
      fakeGh(p.head, {
        rebase: { rebaseable: false, mergeable: true, commits: 3 },
      }).gh,
      p.work,
    );
    expect(within.code).toBe(1);
    expect(within.out).toBe(
      `❌ don't merge: GitHub can't rebase-merge PR #${PR} (rebaseable: false) — GitHub doesn't name the reason (3 commits — within the limit of 100); gh pr merge --rebase would answer «This branch can't be rebased»`,
    );
    expect(within.next).toStartWith(
      "Next: git rebase origin/main in the checkout",
    );
    // выпуск пачки за пределом — шаг диспетчера: свернуть коммиты задач в пачке, не пуш в main
    const release = premerge(
      fakeGh(p.head, {
        ref: BATCH,
        rebase: { rebaseable: false, mergeable: true, commits: 108 },
      }).gh,
      p.work,
    );
    expect(release.code).toBe(1);
    expect(release.next).toBe(
      `Next: squash adjacent commits of one task in ${BATCH} keeping its tree (reference.md, "A batch past the rebase-merge limit": the old and the new head's trees equal), push --force-with-lease, then batch release again; no direct push into main`,
    );
    // rebaseable или ещё не посчитан — проверки как прежде; конфликт (mergeable: false) — дело проверки слияния
    expect(
      premerge(
        fakeGh(p.head, {
          rebase: { rebaseable: true, mergeable: true, commits: 3 },
        }).gh,
        p.work,
      ).code,
    ).toBe(0);
    expect(premerge(fakeGh(p.head).gh, p.work).code).toBe(0);
    expect(
      premerge(
        fakeGh(p.head, {
          rebase: { rebaseable: false, mergeable: false, commits: 3 },
        }).gh,
        p.work,
      ).out,
    ).not.toContain("rebaseable: false");
  });
});

describe("pr premerge: проверить нельзя — ошибка, не «merge»", () => {
  it("не чекаут репозитория PR — ошибка (код 2)", () => {
    const r = premerge(
      fakeGh("0".repeat(40), { moved: "2026-10-02T10:20:00Z" }).gh,
      scratch(),
    );
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      `error: the merge check runs from a checkout of ${SLUG}`,
    );
  });

  // страховка от перекоррекции #505: без головы PR слияние не проверить — не «merge» без проверки
  it("головы PR нет ни на origin, ни в чекауте — ошибка (код 2), слияние не проверяется", () => {
    const p = project({
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
      headRef: null,
    });
    const proc = processes();
    const r = premerge(
      fakeGh(p.head, { moved: "2026-10-02T10:20:00Z" }).gh,
      checkoutWithoutHead(p.origin, p.head),
      proc.run,
    );
    expect(r.code).toBe(2);
    expect(r.err).toContain(`error: PR head ${p.head} not fetched from origin`);
    expect(proc.calls.filter((c) => c.cmd !== "git")).toEqual([]);
  });

  it("PR не открыт — ошибка (код 2)", () => {
    const p = project({ pr: { "uses.txt": "a\n" } });
    const r = premerge(fakeGh(p.head, { state: "closed" }).gh, p.work);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`error: PR #${PR} is not open — nothing to merge`);
  });
});

/**
 * У проекта с тестами на своей базе в стеке задачи (task-env) `test:standards` поднимает стек `task-env up` (#759).
 * Временный worktree слияния — на отцеплённом HEAD, без ветки задачи: без номера задачи `up` отказывал, тесты падали на
 * подключении и с обеих сторон — и premerge отвечал «красная база». Проверкам на слиянии premerge даёт номер задачи из
 * ветки PR (`ELVES_TASK`) и файл, куда task-env пишет неподнятый стек (`ELVES_TASK_ENV_FAILED`).
 */
describe("pr premerge: база стека задачи PR", () => {
  const AFTER = "2026-10-02T10:20:00Z";
  // test:standards проекта — тесты на базе стека: task-env up поднимает стек задачи ELVES_TASK; без номера — отказ в
  // файл ELVES_TASK_ENV_FAILED, как у task-env, и тест падает на подключении
  const STACK = `if [ -z "$ELVES_TASK" ]; then
  [ -n "$ELVES_TASK_ENV_FAILED" ] && echo "task-env up: the worktree has no task branch" >> "$ELVES_TASK_ENV_FAILED"
  echo "(fail) база > подключение к базе стека [1.0ms]" >&2; exit 1
fi
echo "(pass) база стека $ELVES_TASK"
`;
  const files = {
    "package.json": PKG({ "test:standards": "sh stack.sh" }),
    "stack.sh": STACK,
  };

  it("проверки на слиянии берут базу стека задачи PR", () => {
    const p = project({
      files,
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const proc = processes();
    const r = premerge(fakeGh(p.head, { moved: AFTER }).gh, p.work, proc.run);
    expect(r.last, r.out).toBe(
      "✅ merge: test:standards is green on the merge with origin/main",
    );
    expect(r.code).toBe(0);
    expect(
      proc.calls.find((c) => c.cmd === "bun" && c.args[0] === "run")?.env
        ?.ELVES_TASK,
    ).toBe("7");
  });

  it("база стека не поднялась — «не смог проверить», а не «красная база»", () => {
    // ветка PR без номера задачи: стек задачи не поднять — тесты красные на слиянии
    const p = project({
      files,
      pr: { "uses.txt": "a\n" },
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const r = premerge(
      fakeGh(p.head, { moved: AFTER, ref: "experiment" }).gh,
      p.work,
    );
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain(
      "❌ couldn't check: the stack of the PR's task (its branch has no task number) didn't come up for test:standards on the merge — task-env up: the worktree has no task branch",
    );
    expect(r.out).not.toContain("is red by itself");
    expect(r.out).not.toContain("checking bare origin/main");
    expect(worktrees(p.work)).toHaveLength(1);
  });
});

/**
 * Выпуск пачки (#649, эпик #645): живые исполнители выпуском не останавливаются (вопрос 2 эпика) — PR в ветку пачки,
 * пока открыт её выпуск, не вливается: выпуск проверен без него; после выпуска PR уходит в следующую пачку диспетчера,
 * а без неё — в main с полным CI, и задача выходит из пачки. Ожидание выпуска и переход в следующую пачку из маркера
 * диспетчера — в тестах задач (github-task), здесь — без диспетчера.
 */
describe("Выпуск пачки — один PR в main", () => {
  const BATCH = "batch/2026-10-02-1";
  const WAIT = path.resolve(
    import.meta.dir,
    "../../../skills/ci-wait/scripts/ci-wait.sh",
  );

  it("PR в выпущенную пачку без следующей пачки диспетчера переходит в main — задача выходит из пачки", () => {
    const p = project({ pr: { "uses.txt": "b\n" } });
    const proc = processes();
    const r = premerge(
      fakeGh(p.head, {
        base: BATCH,
        body: "Closes #61",
        ref: "feat/61-x",
        releases: [{ number: 9, state: "closed", merged: true }],
      }).gh,
      p.work,
      proc.run,
    );
    expect(r.code).toBe(1);
    expect(r.out).toBe(
      `❌ don't merge: ${BATCH} is released by PR #9 — the PR moves to main: gh pr edit ${PR} --base main, then git fetch origin main, git rebase origin/main ` +
        `(the batch's commits are in it already — the rebase drops them), git push --force-with-lease, ci-wait, pr premerge ${PR} again; ` +
        `into main the task leaves the batch: the full CI, after the merge — the deploy wait (bash ${WAIT} merged ${PR}), the epic refresh and task close 61, as outside a batch`,
    );
    expect(proc.calls).toEqual([]);
  });

  // GitHub сам переводит PR в main, удаляя голову влитого PR выпуска, если репозиторий удаляет головы при мерже
  it("PR, перешедший из выпущенной пачки с её коммитами, не вливается — ребейз на базу их уберёт", () => {
    // коммит пачки, каким он был до ребейза выпуска, — в голове PR; в main он уже лёг выпуском, с другим SHA
    const p = project({
      pr: { "uses.txt": "b\n" },
      mainAfter: { "uses.txt": "b\n" },
    });
    const proc = processes();
    const r = premerge(
      fakeGh(p.head, { moved: "2026-10-02T10:20:00Z" }).gh,
      p.work,
      proc.run,
    );
    expect(r.code).toBe(1);
    expect(r.last).toBe(
      "❌ don't merge: 1 commit of the PR is in origin/main already by the changes (a released batch's, a merged PR's) — " +
        `GitHub's rebase merge would replay them: git rebase origin/main (it drops them), push --force-with-lease, ci-wait, pr premerge ${PR} again`,
    );
    expect(proc.calls.filter((c) => c.cmd !== "git")).toEqual([]);
  });

  it("PR в ветку пачки без выпуска или с выпуском, закрытым без мержа, проверяется как обычно", () => {
    const p = project({ pr: { "uses.txt": "b\n" }, base: BATCH });
    for (const releases of [[], [{ number: 9, state: "closed" as const }]]) {
      const r = premerge(
        fakeGh(p.head, { base: BATCH, releases, suites: [] }).gh,
        p.work,
      );
      expect(r.code).toBe(0);
      expect(r.out).toStartWith(
        `✅ merge: PR #${PR} is on the fresh origin/${BATCH} `,
      );
    }
  });
});

/**
 * PR задачи в ветку пачки CI не запускает (#676): проверки перед коммитом исполнитель прогнал сам, второй прогон того же
 * набора в CI держал его слот ожиданием. Что проверено — сама голова PR, а не слияние, которое собрал CI: premerge
 * решает по git — голова на свежей ветке пачки — вливать без проверок; пачка ушла вперёд — быстрые проверки на слиянии
 * с ней, как при ушедшем main.
 */
describe("PR в ветку пачки CI не запускает — что проверено, premerge решает по git", () => {
  const BATCH = "batch/2026-10-02-1";

  it("pr premerge на PR в ветку пачки не требует прогона CI этого PR", () => {
    // голова PR — на свежей ветке пачки, чеков у неё нет: CI на PR в пачку не идёт
    const p = project({ pr: { "uses.txt": "b\n" }, base: BATCH });
    const proc = processes();
    const fake = fakeGh(p.head, { base: BATCH, suites: [] });
    const r = premerge(fake.gh, p.work, proc.run);
    expect(r.code).toBe(0);
    const tip = p.git("rev-parse", `origin/${BATCH}`).slice(0, 7);
    expect(r.out).toBe(
      `✅ merge: PR #${PR} is on the fresh origin/${BATCH} (${tip}) — a PR into the batch runs no CI: the checks before a commit checked this tree`,
    );
    // ни чеков головы, ни движения базы, ни чеков ветки пачки; быстрых проверок нет — их прогнал исполнитель
    expect(
      fake.calls.filter((c) => /check-suites|activity|\/commits\//.test(c)),
    ).toEqual([]);
    expect(proc.calls.filter((c) => c.cmd !== "git")).toEqual([]);
    expect(worktrees(p.work)).toHaveLength(1);
  });

  it("пачка ушла вперёд после ветки PR — быстрые проверки на слиянии с ней; красное — не вливать, после правки — снова premerge, а не ci-wait", () => {
    // в пачку после ветки PR влита задача, что добавила элемент реестра: слияние зелёное
    const green = project({
      pr: { "uses.txt": "b\n" },
      base: BATCH,
      mainAfter: { "items.txt": "a\nb\nc\n" },
    });
    const proc = processes();
    const ok = premerge(
      fakeGh(green.head, { base: BATCH, suites: [] }).gh,
      green.work,
      proc.run,
    );
    expect(ok.code).toBe(0);
    expect(ok.out).toContain(
      `${BATCH} moved on past the head of PR #${PR} (origin/${BATCH} — `,
    );
    expect(ok.last).toBe(
      `✅ merge: test:standards is green on the merge with origin/${BATCH}`,
    );
    expect(proc.seen).toEqual([
      { "items.txt": "a\nb\nc\n", "uses.txt": "b\n" },
    ]);
    // задача в пачке убрала элемент, на который ссылается PR: слияние красное, голая пачка — зелёная
    const red = project({
      pr: { "uses.txt": "b\n" },
      base: BATCH,
      mainAfter: { "items.txt": "a\n" },
    });
    const broken = premerge(
      fakeGh(red.head, { base: BATCH, suites: [] }).gh,
      red.work,
    );
    expect(broken.code).toBe(1);
    expect(broken.last).toBe(
      `❌ don't merge: test:standards is red on the merge with origin/${BATCH} — fix the root cause in the PR: rebase onto origin/${BATCH}, edit, push --force-with-lease, pr premerge ${PR} again`,
    );
  });
});

/**
 * «Проверка сначала красная» — механизм, а не слово агента (#844): premerge гоняет добавленные PR-ом тесты на базовом
 * коде (test-red) при каждом вызове и на любом пути к мержу — и когда CI проверил слияние, и на свежей ветке пачки, где
 * CI нет. Как читается результат — в тестах test-red (spec), здесь — что premerge по нему решает.
 */
describe("pr premerge: добавленные PR-ом тесты красные на базовом коде", () => {
  const SUM = "src/sum.ts";
  const SUM_TEST = "tests/capabilities/sum/sum.test.ts";
  // база: в сложении ошибка — PR её чинит и добавляет тест; lockfile нет — test-red зависимостей не ставит
  const BUG = {
    "bun.lock": null,
    [SUM]: "export const sum = (a: number, b: number) => a - b;\n",
  };
  const fix = (test: string) => ({
    [SUM]: "export const sum = (a: number, b: number) => a + b;\n",
    [SUM_TEST]: `import { expect, it } from "bun:test";\nimport { sum } from "../../../src/sum.ts";\n\n${test}\n`,
  });
  // ветка без номера задачи: меток решений premerge не ждёт — они в своих тестах
  const FILES = {
    files: [
      { path: SUM, changeType: "MODIFIED" },
      { path: SUM_TEST, changeType: "ADDED" },
    ],
    ref: "fix-sum",
  };

  it("pr premerge не вливает PR, чей добавленный тест зелёный на базовом коде, — и когда CI проверил слияние, и на свежей ветке пачки", () => {
    const green =
      'it("ноль ничего не меняет", () => expect(sum(2, 0)).toBe(2));';
    for (const base of ["main", "batch/2026-10-02-1"]) {
      const p = project({ files: BUG, pr: fix(green), base });
      const r = premerge(
        fakeGh(p.head, { ...FILES, base, suites: base === "main" ? [CI] : [] })
          .gh,
        p.work,
      );
      expect(r.code).toBe(1);
      expect(r.out).toContain(
        `❌ green on base: ${SUM_TEST}: ноль ничего не меняет — it doesn't check the PR's change`,
      );
      expect(r.last).toBe(
        `❌ don't merge: an added test is green on the base code or its existing-behavior mark is wrong (above) — fix the test in the PR, push, ${base === "main" ? "ci-wait again" : `pr premerge ${PR} again`}`,
      );
      expect(worktrees(p.work)).toHaveLength(1);
    }
  });

  /**
   * Выпуск пачки (#884): у теста пометка «существующее поведение», верная против пачки, а против main тест новый — CI
   * выпуска зелёный, а test-red — ❌. Чинит не PR выпуска, а виновная задача в пачке: premerge пишет метку ❌ на голове
   * выпуска с файлами своих строк — по ней выпуск красный для очереди и batch release, — и шаг — batch release.
   */
  it("pr premerge выпуска пачки с ❌ test-red пишет метку красного выпуска с файлом теста и называет batch release", () => {
    const BATCH = "batch/2026-10-02-1";
    const green =
      'it("ноль ничего не меняет", () => expect(sum(2, 0)).toBe(2));';
    const p = project({ files: BUG, pr: fix(green) });
    const r = premerge(fakeGh(p.head, { ...FILES, ref: BATCH }).gh, p.work);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      `❌ green on base: ${SUM_TEST}: ноль ничего не меняет — it doesn't check the PR's change`,
    );
    expect(r.last).toBe(
      "❌ don't merge: an added test is green on the base code or its existing-behavior mark is wrong (above) — the release is red: its guilty task fixes the test in the batch (batch release names it), not in the release PR",
    );
    expect(r.next).toMatch(
      /^Next: bun --no-env-file \S+github\.ts batch release --repo miroshnik\/elves again — the release is red by pr premerge \(its ❌ lines above\): it names the guilty task and prints its fix in the batch, the release PR stays open$/,
    );
    const mark = JSON.parse(
      readFileSync(
        path.join(r.config, "premerges", "miroshnik__elves__7.json"),
        "utf8",
      ),
    );
    expect({ head: mark.head, red: mark.red }).toEqual({
      head: p.head,
      red: [SUM_TEST],
    });
    // тест исправлен в пачке — тот же PR выпуска зелёный: метка ❌ сменяется пройденной
    const p2 = project({
      files: BUG,
      pr: fix('it("складывает два числа", () => expect(sum(1, 2)).toBe(3));'),
    });
    const ok = premerge(
      fakeGh(p2.head, { ...FILES, ref: BATCH }).gh,
      p2.work,
      processes().run,
      r.config,
    );
    expect(ok.code).toBe(0);
    expect(
      JSON.parse(
        readFileSync(
          path.join(r.config, "premerges", "miroshnik__elves__7.json"),
          "utf8",
        ),
      ).red,
    ).toBeUndefined();
  });

  it("добавленный тест красный на базовом коде — premerge идёт дальше к проверке слияния", () => {
    const p = project({
      files: BUG,
      pr: fix('it("складывает два числа", () => expect(sum(1, 2)).toBe(3));'),
    });
    const r = premerge(fakeGh(p.head, FILES).gh, p.work);
    expect(r.code).toBe(0);
    expect(r.out).toContain("✅ 1 added test is red on base");
    expect(r.last).toStartWith(
      `✅ merge: main hasn't moved since the CI of PR #${PR}`,
    );
  });

  // #892: против пачки тест зелёный, против main — красный; пометка spec-existing сломала бы выпуск, без неё premerge
  // держал PR — вторая база main для PR в пачку
  it("PR в пачку с тестом поведения другой задачи той же пачки вливается без пометки spec-existing, а выпуск по test-red не краснеет", () => {
    const BATCH = "batch/2026-10-02-1";
    const sumTest = fix(
      'it("складывает два числа", () => expect(sum(1, 2)).toBe(3));',
    );
    // в пачке — задача А, починка сложения; ветка задачи Б — от пачки, в ней только её тест
    const p = project({
      files: BUG,
      pr: { [SUM_TEST]: sumTest[SUM_TEST]! },
      base: BATCH,
      mainAfter: { [SUM]: sumTest[SUM]! },
      headRef: null,
    });
    p.git(
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "rebase",
      "-q",
      BATCH,
    );
    const head = p.git("rev-parse", "HEAD").trim();
    p.git("push", "-q", "origin", `HEAD:refs/pull/${PR}/head`);
    const into = premerge(
      fakeGh(head, {
        files: [{ path: SUM_TEST, changeType: "ADDED" }],
        ref: "test-sum",
        base: BATCH,
        suites: [],
      }).gh,
      p.work,
    );
    expect(into.out).toContain(
      "✅ 1 added test green on base is red on origin/main — it checks what the base adds to origin/main",
    );
    expect(into.last).toStartWith(
      `✅ merge: PR #${PR} is on the fresh origin/${BATCH}`,
    );
    expect(into.code).toBe(0);

    // PR влит в пачку перебазированием — голова пачки та же; её выпуск в main — test-red против main
    p.git("push", "-q", "origin", `HEAD:refs/heads/${BATCH}`);
    const release = premerge(fakeGh(head, { ...FILES, ref: BATCH }).gh, p.work);
    expect(release.out).toContain("✅ 1 added test is red on base");
    expect(release.out).not.toContain("❌");
    expect(release.code).toBe(0);
    expect(worktrees(p.work)).toHaveLength(1);
  });
});

/**
 * Красный выпуск (#650, вопрос 3 эпика #645): виновную задачу чинят в пачке, не revert'ом — PR её починки идёт в ветку
 * пачки при открытом выпуске: без него выпуск не позеленеет; PR живых исполнителей выпуск держит, как раньше. Какая
 * задача виновна и её задание — в тестах задач (github-task), здесь — без диспетчера.
 */
describe("Красный выпуск чинится в пачке", () => {
  const BATCH = "batch/2026-10-02-1";
  const RED = {
    number: 9,
    state: "open" as const,
    body: "Выпуск пачки.\n\nCloses #61\nCloses #62\n",
    checks: { tests: "failure" },
  };

  it("pr premerge при красном открытом выпуске пропускает в пачку PR виновной задачи, а PR живых исполнителей держит", () => {
    const p = project({ pr: { "uses.txt": "b\n" }, base: BATCH });
    // починка #61: ветка задачи, в теле — Refs #61
    const fix = premerge(
      fakeGh(p.head, {
        base: BATCH,
        body: "Refs #61",
        ref: "fix/61-red-release",
        releases: [RED],
        suites: [],
      }).gh,
      p.work,
    );
    expect(fix.code).toBe(0);
    expect(fix.out.split("\n")).toEqual([
      `○ ${BATCH} is being released — PR #9 into main is red (tests), and PR #${PR} is of its task #61: the guilty task's fix goes into the batch — checking the PR as usual; after its merge the release's full run goes again on PR #9`,
      `✅ merge: PR #${PR} is on the fresh origin/${BATCH} (${p.git("rev-parse", `origin/${BATCH}`).slice(0, 7)}) — a PR into the batch runs no CI: the checks before a commit checked this tree`,
    ]);
    // живой исполнитель: его задачи в выпуске нет — ждёт выпуска
    const live = premerge(
      fakeGh(p.head, {
        base: BATCH,
        body: "Closes #70",
        ref: "feat/70-live",
        releases: [RED],
      }).gh,
      p.work,
    );
    expect(live.code).toBe(1);
    expect(live.out).toStartWith(
      `❌ don't merge: ${BATCH} is being released — PR #9 into main: a merge into the batch now would change the release its CI checked. `,
    );
    // выпуск зелёный или ещё идёт — PR задачи выпуска тоже ждёт: выпуск проверен без него
    for (const checks of [{ tests: "success" }, { tests: "in_progress" }]) {
      const held = premerge(
        fakeGh(p.head, {
          base: BATCH,
          body: "Refs #61",
          ref: "fix/61-red-release",
          releases: [{ ...RED, checks }],
        }).gh,
        p.work,
      );
      expect(held.code).toBe(1);
      expect(held.out).toStartWith(
        `❌ don't merge: ${BATCH} is being released — PR #9 into main: `,
      );
    }
  });

  /**
   * Виновных у красного выпуска две (#902), их починки идут параллельно: первая влита — голова выпуска сдвинулась, полный
   * прогон на ней идёт, выпуск не красный. Вторую `pr premerge` держал до закрытия выпуска, а выпуск без неё не позеленеет
   * — тупик: её вливали вопреки отказу.
   */
  it("pr premerge пропускает в пачку PR второй починки красного выпуска, пока полный прогон идёт заново после влитой первой, а PR задачи не из выпуска держит", () => {
    const p = project({ pr: { "uses.txt": "b\n" }, base: BATCH });
    // выпуск открыт в 10:30; починка #62 влита в пачку в 11:10 — прогон на сдвинутой голове ещё идёт
    const rerun = {
      ...RED,
      opened: "2026-10-02T10:30:00Z",
      checks: { tests: "in_progress" },
    };
    const fixed = [
      {
        number: 11,
        ref: "exec/fix/62-red-release",
        body: "Refs #62",
        merged: "2026-10-02T11:10:00Z",
      },
    ];
    const fix61 = {
      base: BATCH,
      body: "Refs #61",
      ref: "exec/fix/61-red-release",
      suites: [],
    };
    const second = premerge(
      fakeGh(p.head, { ...fix61, releases: [rerun], intoBatch: fixed }).gh,
      p.work,
    );
    expect(second.code).toBe(0);
    expect(second.out.split("\n")).toEqual([
      `○ ${BATCH} is being released — PR #9 into main runs again after its fix PR #11 merged into the batch, and PR #${PR} is of its task #61: ` +
        `the red release's fixes go into the batch in parallel — checking the PR as usual; after its merge the release's full run goes again on PR #9`,
      `✅ merge: PR #${PR} is on the fresh origin/${BATCH} (${p.git("rev-parse", `origin/${BATCH}`).slice(0, 7)}) — a PR into the batch runs no CI: the checks before a commit checked this tree`,
    ]);
    // задача не из выпуска и при прогоне заново ждёт выпуска — её место в следующей пачке
    const live = premerge(
      fakeGh(p.head, {
        base: BATCH,
        body: "Closes #70",
        ref: "exec/feat/70-live",
        releases: [rerun],
        intoBatch: fixed,
      }).gh,
      p.work,
    );
    expect(live.code).toBe(1);
    expect(live.out).toStartWith(
      `❌ don't merge: ${BATCH} is being released — PR #9 into main: a merge into the batch now would change the release its CI checked. `,
    );
    // влитое до открытия выпуска — не починка: первый прогон держит и PR задачи выпуска; прогон после починки зелёный — тоже
    const first = premerge(
      fakeGh(p.head, {
        ...fix61,
        releases: [rerun],
        intoBatch: [{ ...fixed[0]!, merged: "2026-10-02T10:00:00Z" }],
      }).gh,
      p.work,
    );
    const green = premerge(
      fakeGh(p.head, {
        ...fix61,
        releases: [{ ...rerun, checks: { tests: "success" } }],
        intoBatch: fixed,
      }).gh,
      p.work,
    );
    for (const held of [first, green]) {
      expect(held.code).toBe(1);
      expect(held.out).toStartWith(
        `❌ don't merge: ${BATCH} is being released — PR #9 into main: a merge into the batch now would change the release its CI checked. `,
      );
    }
  });
});
