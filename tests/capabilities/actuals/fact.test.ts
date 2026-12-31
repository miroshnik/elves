import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import {
  branchHasIssue,
  branchType,
  computeFact,
  ActualsError,
  extractKeptLines,
  factCommentBody,
  fmtH,
  inRepo,
  loadPins,
  mergeIntervals,
  parseMarker,
  parseSessionFile,
  parseSince,
  linkedTranscripts,
  plural,
  resolveLinks,
  parsePeriods,
  periodSummary,
  periodTable,
  selectSessions,
  waitKind,
} from "../../../skills/actuals/scripts/actuals.ts";
import type {
  FactRepo,
  Period,
  PR,
  Session,
} from "../../../skills/actuals/scripts/actuals.ts";
import { codeOnly } from "../../../skills/spec/scripts/harness.ts";
import locale from "../../../skills/github/scripts/locale.ts";
import { exitOf, SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import { tmpDir, writeTree } from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const ACTUALS = fileURLToPath(
  new URL("../../../skills/actuals/scripts/actuals.ts", import.meta.url),
);
const ts = (hhmm: string) => Date.parse(`2026-09-01T${hhmm}:00Z`) / 1000;
const jsonl = (records: unknown[]) =>
  records.map((r) => JSON.stringify(r)).join("\n") + "\n";

let dir: string;
let cleanup: () => void;
beforeEach(() => ({ dir, cleanup } = tmpDir()));
afterEach(() => cleanup());

function claudeFixture(): string {
  const sid = "11111111-2222-3333-4444-555555555555";
  const top = [
    {
      type: "custom-title",
      customTitle: "#42 Биллинг · Экспорт счетов",
      timestamp: "2026-09-01T10:00:00Z",
      cwd: "/repo",
    },
    {
      type: "user",
      timestamp: "2026-09-01T10:00:00Z",
      cwd: "/repo",
      gitBranch: "feat/42-export",
      message: { role: "user", content: "#42 сделай экспорт" },
    },
    {
      type: "assistant",
      timestamp: "2026-09-01T10:05:00Z",
      gitBranch: "feat/42-export",
      message: {
        id: "msg_top_0001",
        model: "claude-fable-5-1",
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_creation_input_tokens: 1000,
          cache_read_input_tokens: 5000,
        },
        content: [
          {
            type: "tool_use",
            id: "tu1",
            input: { command: "git commit -m x" },
          },
        ],
      },
    },
    {
      type: "assistant",
      timestamp: "2026-09-01T10:05:01Z",
      gitBranch: "feat/42-export",
      message: {
        id: "msg_top_0001",
        model: "claude-fable-5-1",
        usage: { input_tokens: 100, output_tokens: 50 },
        content: [{ type: "text", text: "повтор usage того же ответа" }],
      },
    },
    {
      type: "user",
      timestamp: "2026-09-01T10:06:00Z",
      gitBranch: "feat/42-export",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu1",
            content: "[feat/42-export a1b2c3d] x",
          },
        ],
      },
    },
    { type: "pr-link", timestamp: "2026-09-01T10:10:00Z", prNumber: 77 },
    {
      type: "user",
      timestamp: "2026-09-01T10:11:00Z",
      gitBranch: "feat/42-export",
      message: { content: "<system-reminder>служебное</system-reminder>" },
    },
    {
      type: "user",
      timestamp: "2026-09-01T10:12:00Z",
      gitBranch: "feat/42-export",
      message: { content: "ещё промпт" },
    },
    {
      type: "user",
      timestamp: "2026-09-01T10:13:00Z",
      gitBranch: "feat/42-export",
      message: { content: "третий промпт" },
    },
  ];
  const sub = [
    {
      type: "user",
      timestamp: "2026-09-01T10:07:00Z",
      gitBranch: "feat/42-export",
      message: { content: "Задача #42: проверь тесты" },
    },
    {
      type: "assistant",
      timestamp: "2026-09-01T10:08:00Z",
      gitBranch: "feat/42-export",
      message: {
        id: "msg_sub_0001",
        model: "claude-haiku-4-5-20251001",
        usage: { input_tokens: 10, output_tokens: 5 },
        content: [{ type: "text", text: "ok" }],
      },
    },
  ];
  const file = path.join(dir, sid + ".jsonl");
  writeFileSync(file, jsonl(top));
  mkdirSync(path.join(dir, sid, "subagents"), { recursive: true });
  writeFileSync(path.join(dir, sid, "subagents", "agent-1.jsonl"), jsonl(sub));
  return file;
}

/** Репозиторий o/r с сессиями и закреплениями: id сессии → `owner/repo#N`. */
const stubRepo = (
  sessions: Session[],
  pins = new Map<string, string>(),
): FactRepo => ({
  full: "o/r",
  sessions: () => sessions,
  commitDiff: () => null,
  pins: () => pins,
});
/** То же, все сессии закреплены за задачей #42. */
const pinned42 = (...sessions: Session[]) =>
  stubRepo(sessions, new Map(sessions.map((s) => [s.sid, "o/r#42"])));

const pr77 = (): PR => ({
  number: 77,
  title: "feat: экспорт",
  state: "MERGED",
  headRefName: "feat/42-export",
  baseRefName: "main",
  body: "Closes #42",
  mergedAt: ts("11:00"),
  updatedAt: ts("11:00"),
  additions: 10,
  deletions: 2,
  changedFiles: 1,
  mergeCommit: "ffffffffffffffffffffffffffffffffffffffff",
  closing: [42],
  commits: [
    { oid: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0", at: ts("10:06") },
  ],
  commits_total: 1,
  files: [{ path: "src/a.ts", a: 10, d: 2 }],
});

/**
 * Факт — активные часы: записи агентов, которые делают задачу, и паузы между ними не длиннее gap (30 мин). Работу к
 * задаче привязывают два признака (#1013): закрепление сессии (`github task start`) и задание субагента «Задача #N».
 */
describe("Факт — активные часы работы над задачей по её сессиям", () => {
  it("записи закреплённой сессии и субагента с подсказкой считаются, паузы ≤ gap — время и токены", () => {
    const s = parseSessionFile(claudeFixture());
    const res = computeFact(
      pinned42(s),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    // 10:00 → 10:06 сессия и 10:07 → 10:08 субагент; с 10:06 сессия ждёт ввода — вставка приложения и два промпта
    expect(res.h).toBe(0.12);
    expect(res.cov).toBe("full");
    expect(res.sessions).toBe(1);
    expect(res.prompts).toBe(3);
    expect(res.details[0]!.rules).toEqual({ pin: 7, subagent: 2 });
    expect(res.tok).toEqual({
      in: 110,
      out: 55,
      cw: 1000,
      cr: 5000,
      total: 6165,
    });
    expect(res).not.toHaveProperty("usd");
    expect(res.diff).toBe(12);
    expect(res.commits).toBe(1);
  });

  it("сессия без закрепления, на ветке задачи, в факт задачи не идёт", () => {
    // ветка, PR с Closes #42, его коммит в выводе git commit, название «#42 …» и «#42» в первом промпте — не привязка
    const world = factWorld(
      {},
      {
        prs: [
          {
            number: 77,
            head: "feat/42-export",
            body: "Closes #42",
            mergedAt: new Date().toISOString(),
            commits: [
              {
                oid: "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
                authoredDate: "2026-09-01T10:06:00Z",
              },
            ],
          },
        ],
      },
    );
    renameSync(
      claudeFixture(),
      path.join(
        dir,
        ".claude/projects/-repo/42424242-0000-4000-8000-000000000042.jsonl",
      ),
    );
    rmSync(path.join(dir, "elves", "sessions"), { recursive: true });
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--write"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "actual unavailable: no session is pinned to #42 (github task start) and no subagent's assignment names it",
    );
    // PR задачи в комментарии остаётся: что задача дала, видно и без сессий
    expect(r.comment).toStartWith(
      "Факт недоступен: сессии не найдены (покрытие none). PR #77;",
    );
  });

  it("записанный факт остаётся, когда сессий задачи больше не найти: «недоступен» его не затирает", () => {
    const was = `Факт: 1.5 ч\n<!-- fact {"v":1,"h":1.5,"cov":"full","sessions":1} -->`;
    const world = factWorld({ comments: [{ databaseId: 7, body: was }] });
    rmSync(path.join(dir, ".claude"), { recursive: true });
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--write"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "kept: 1.5 h — sessions 1 → 0 — transcripts gone or the session not pinned to the task",
    );
    expect(r.writes).toEqual([]);
  });

  /** Факт #42 на 1.5 ч по `sessions` сессиям уже записан — в комментарии и в поле доски; нашлась одна его сессия. */
  const recorded = (sessions: number) =>
    factWorld({
      fact: 1.5,
      sessions,
      comments: [
        {
          databaseId: 7,
          body: `Факт: 1.5 ч\n<!-- fact {"v":1,"h":1.5,"cov":"full","sessions":${sessions}} -->`,
        },
      ],
    });

  it("`actuals fact <N> --write` оставляет записанный факт, когда нашлась только часть его сессий, и называет причину", () => {
    const world = recorded(3);
    const why =
      "sessions 3 → 1 — transcripts gone or the session not pinned to the task";
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--write"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(`kept: 1.5 h — ${why}`);
    expect(r.writes).toEqual([]);
    // правило одно: пересчёт записанных фактов оставляет тот же факт по той же причине
    const sweep = withFakeGh(world, [
      ...["fact", "--sweep", "--recompute"],
      ...["--repo", "o/r", "--write"],
    ]);
    expect(sweep.code).toBe(0);
    expect(sweep.stdout).toContain(`was 1.5 h; kept: ${why}`);
    expect(sweep.writes).toEqual([]);
  });

  // spec-existing #1033: факт перезаписывался всегда — тест держит, что правило о части сессий не мешает обычной записи
  it("`actuals fact <N> --write` пишет факт, когда сессий столько же или больше", () => {
    const bodyOf = (r: ReturnType<typeof withFakeGh>) =>
      r.calls
        .filter((c) => c.args.includes("PATCH"))
        .map((c) => JSON.parse(c.stdin).body as string);
    const args = ["fact", "42", "--repo", "o/r", "--write"];
    const same = withFakeGh(recorded(1), args);
    expect(same.stdout).not.toContain("kept:");
    expect(bodyOf(same)).toEqual([
      expect.stringContaining("Факт: 0.17 ч активных в Claude Code. 1 сессия,"),
    ]);
    // задача вернулась в работу: вторая сессия закреплена за ней же
    const world = recorded(1);
    writeFileSync(
      path.join(dir, "elves/sessions/43000000-0000-4000-8000-000000000000"),
      "o/r#42\n",
    );
    const more = withFakeGh(world, args);
    expect(more.stdout).not.toContain("kept:");
    expect(bodyOf(more)).toEqual([
      expect.stringContaining("Факт: 0.33 ч активных в Claude Code. 2 сессии,"),
    ]);
  });

  it("записанный факт эпика остаётся, когда ни у одной его подзадачи факта нет", () => {
    const was = `Факт: 5 ч\n<!-- fact {"v":1,"h":5,"cov":"full","sessions":0} -->`;
    const world = factWorld(
      {},
      { subIssues: [{ number: 43, title: "Импорт", state: "closed" }] },
    );
    Object.assign(world["o/r"].issues[0]!, {
      labels: ["epic"],
      comments: [{ databaseId: 7, body: was }],
    });
    rmSync(path.join(dir, ".claude"), { recursive: true });
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--write"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "kept: 5 h — none of its subtasks has an actual",
    );
    expect(r.writes).toEqual([]);
  });

  it("пауза длиннее gap не входит во время", () => {
    // пауза кончается не вводом, а ответом модели — сон машины посреди вызова: не время задачи, хоть ввода и не ждали
    const s: Session = {
      sid: "g",
      cwds: ["/repo"],
      ev: [
        [ts("10:00"), 1, -1, 0],
        [ts("10:10"), 0, -1, 0],
        [ts("12:00"), 0, -1, 0],
        [ts("12:05"), 0, -1, 0],
      ],
      tasks: [],
      usage: [],
    };
    const res = computeFact(pinned42(s), 42, [], [], 30);
    expect(res.h).toBe(0.25); // 10 + 5 минут, без двух часов паузы
    expect(res.wall).toBe(2.1);
  });
});

/**
 * Факт — всё время задачи, кроме ожидания ввода пользователя (#518): интервал до промпта человека, его команды, события
 * приложения, сообщения координатора субагенту и до одобрения разрешения в диалоге — ожидание ввода, сколько бы ни
 * длилось. Ожидание CI и проверок — время задачи без порога, у фоновой команды — до уведомления сессии; пауза длиннее
 * 30 минут вне ожиданий (сон машины посреди вызова, забытый фоновый процесс) — нет. Факт делится на ожидания: CI на PR,
 * после мержа и деплоя, локальные проверки (из них очередь slot) и остальное — чтобы их ускорять.
 */
describe("Факт — всё время задачи, кроме ожидания ввода, с разбивкой ожиданий", () => {
  const SID = "51851851-0000-4000-8000-000000000518";
  const at = (min: number, sec = 0) =>
    new Date((ts("10:00") + min * 60 + sec) * 1000).toISOString();
  const BR = "feat/42-export";
  const rec = (
    type: string,
    min: number,
    content: unknown,
    o: Record<string, unknown> = {},
  ) => ({
    type,
    timestamp: at(min),
    cwd: "/repo",
    gitBranch: BR,
    message: { role: type, content },
    ...o,
  });
  const human = (min: number, text: string) =>
    rec("user", min, text, { origin: { kind: "human" } });
  const say = (min: number, text = "работаю") =>
    rec("assistant", min, [{ type: "text", text }]);
  const call = (
    min: number,
    id: string,
    command: string,
    o: Record<string, unknown> = {},
  ) =>
    rec("assistant", min, [
      { type: "tool_use", id, name: "Bash", input: { command, ...o } },
    ]);
  const result = (
    min: number,
    id: string,
    out: string,
    o: Record<string, unknown> = {},
  ) =>
    rec(
      "user",
      min,
      [{ type: "tool_result", tool_use_id: id, content: out }],
      o,
    );
  const session = (top: unknown[], subs: unknown[][] = []) => {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(file, jsonl(top));
    if (subs.length)
      mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    subs.forEach((recs, k) =>
      writeFileSync(
        path.join(dir, SID, "subagents", `agent-${k + 1}.jsonl`),
        jsonl(recs),
      ),
    );
    return parseSessionFile(file);
  };
  const fact = (s: Session, repo = pinned42(s)) =>
    computeFact(repo, 42, [], []);
  const CI_WAIT = "bash .agents/skills/ci-wait/scripts/ci-wait.sh";

  it("интервал перед промптом пользователя в факт не входит, сколько бы он ни длился", () => {
    // ответ за 5 мин; промпт через 10 мин — короче gap, но это ожидание; промпт через 3 ч
    const res = fact(
      session([
        human(0, "#42 сделай экспорт"),
        say(5),
        human(15, "дальше"),
        say(20),
        human(200, "ещё"),
        say(205),
      ]),
    );
    expect(res.h).toBe(0.25); // 3 × 5 минут работы
    expect(res.prompts).toBe(3);
    // команда пользователя и событие приложения — тоже ввод
    const command = {
      ...human(15, "<command-name>/model</command-name>"),
      origin: undefined,
    };
    const event = {
      ...human(
        26,
        "<system-reminder>The user started your suggested background task</system-reminder>",
      ),
      origin: undefined,
    };
    expect(
      fact(
        session([
          human(0, "#42 сделай экспорт"),
          say(5),
          command,
          say(16),
          event,
          say(30),
        ]),
      ).h,
    ).toBe(0.17); // 5 + 1 + 4 мин
  });

  it("ожидание одобрения разрешения в диалоге — ожидание ввода; разрешение по правилу — время вызова", () => {
    const res = fact(
      session([
        human(0, "#42 влей PR"),
        call(1, "tu1", "git push"),
        result(20, "tu1", "pushed", {
          permissionDecision: { decision: "accept", source: "user_temporary" },
        }),
        say(21),
        call(22, "tu2", "gh pr merge 77 --rebase"),
        result(25, "tu2", "merged", {
          permissionDecision: {
            decision: "accept",
            source: "config",
            reasonType: "rule",
          },
        }),
        say(26),
      ]),
    );
    expect(res.h).toBe(0.12); // 1 + 1 + 1 + 3 + 1 = 7 мин: 19 мин ожидания одобрения не в счёт
    expect(res.perm_unknown).toBe(0);
    // транскрипт без решения о разрешении ожидания одобрения не различает: оно во времени вызова, сессия названа
    expect(
      fact(
        session([
          human(0, "#42 влей PR"),
          call(1, "tu1", "git push"),
          result(20, "tu1", "pushed"),
          say(21),
        ]),
      ).perm_unknown,
    ).toBe(1);
  });

  it("ожидание CI дольше 30 минут входит в факт", () => {
    const res = fact(
      session([
        human(0, "#42 дождись CI"),
        call(5, "tu1", `${CI_WAIT} pr 77 --timeout 3600`),
        result(50, "tu1", "RESULT: PASS"),
        say(51),
      ]),
    );
    expect(res.h).toBe(0.85); // 51 минута, из них 45 — CI
    expect(res.waits).toMatchObject({ ci: 45, rest: 6 });
  });

  it("исполнитель диспетчера, ждущий ответа владельца, — ожидание ввода: в факт не входит", () => {
    // исполнитель сдаёт вопрос в 10:10; ответ владельца диспетчер пересылает через SendMessage в 10:25
    const worker = [
      rec("user", 0, "Задача #42 в o/r: ты исполнитель сессии-диспетчера"),
      say(10, "вопрос: …"),
      rec(
        "user",
        25,
        "The coordinator sent a message while you were working: ответ владельца — (а)",
        { isMeta: true, origin: { kind: "coordinator" } },
      ),
      say(30, "влито #77"),
    ];
    const dispatcher = [
      { ...human(0, "сделай все задачи эпика #40"), gitBranch: "main" },
      { ...say(1, "запускаю исполнителя"), gitBranch: "main" },
    ];
    const s = session(dispatcher, [worker]);
    const res = fact(s, stubRepo([s])); // диспетчер не закреплён: задачу называет задание исполнителя
    expect(res.h).toBe(0.25); // 10 + 5 минут: 15 минут ожидания ответа владельца не в счёт
    expect(res.details[0]!.rules).toEqual({ subagent: 4 });
  });

  it("факт делит время на ожидание CI на PR, после мержа и деплоя, локальные проверки с очередью slot и остальное", () => {
    const res = fact(
      session([
        human(0, "#42 проверь и влей"),
        call(2, "tu1", "bun run typecheck && bun run test"),
        result(
          8,
          "tu1",
          "slot: waiting for the machine queue — running /repo: bun test\nslot: waited 1 min 0 s\n 120 pass",
        ),
        call(9, "tu2", `${CI_WAIT} pr 77`),
        result(13, "tu2", "RESULT: PASS"),
        call(14, "tu3", `${CI_WAIT} merged 77`),
        result(18, "tu3", "RESULT: PASS"),
        say(30, "влито"),
      ]),
    );
    expect(res.h).toBe(0.5);
    const waits = { ci: 4, merged: 4, checks: 6, slot: 1, rest: 16 };
    expect(res.waits).toEqual(waits);
    const body = factCommentBody(res, [], 0);
    expect(body).toContain(
      "\nОжидания: CI 4 мин · после мержа 4 · проверки 6 (очередь slot 1) · остальное 16.",
    );
    expect(parseMarker(body, "fact").waits).toEqual(waits);
    expect(factCommentBody(res, [], 0, "en")).toContain(
      "\nWaits: CI 4 min · after the merge 4 · checks 6 (slot queue 1) · rest 16.",
    );
  });

  it("вид ожидания — по команде: ci-wait, gh pr checks --watch, проверки и команда под slot; текст heredoc и чтение файлов — не ожидание", () => {
    const kinds: [string, number][] = [
      [`${CI_WAIT} pr 77 --timeout 540 2>&1 | tail -3`, 1],
      [`GH_REPO=o/r ${CI_WAIT} status 0123abc --context Vercel`, 1],
      [`${CI_WAIT} run 1234567`, 1],
      ["gh pr checks 77 --watch --interval 30", 1],
      [`${CI_WAIT} merged 77`, 2],
      [`${CI_WAIT} issue 61 --timeout 7200`, 2],
      [
        "set -o pipefail; bun run lint 2>&1 | tail -1 && bun run typecheck && bun run test:slow",
        3,
      ],
      ["bun --filter web test tests/x.test.ts", 3],
      ["bunx tsc --noEmit 2>&1 | head", 3],
      ["bun --no-env-file skills/slot/scripts/slot.ts 'bun run test:all'", 3],
      [". .agents/skills/slot/scripts/slot.sh && bun test", 3],
      ["bun test tests/capabilities/actuals", 3],
      [
        "cat > skills/ci-wait/SKILL.md <<'EOF'\nci-wait.sh pr <N>\nbun run test\nEOF",
        0,
      ],
      ["head -60 skills/slot/scripts/slot.ts; cat eslint.config.js", 0],
      ['git commit -m "test: экспорт"', 0],
    ];
    expect(kinds.map(([cmd]) => waitKind(cmd))).toEqual(
      kinds.map(([, k]) => k),
    );
  });

  // скрипт звали wait-ci до #1018, а транскрипты машина хранит год: пересчёт читает и их
  it("ожидание прежней командой wait-ci — то же ожидание, что ci-wait", () => {
    const former = "bash .agents/skills/ci-wait/scripts/wait-ci.sh";
    expect(
      [`${former} pr 77 --timeout 540`, `${former} merged 77`].map(waitKind),
    ).toEqual([1, 2]);
  });

  it("ожидание фоновой команды ci-wait до уведомления сессии — ожидание CI", () => {
    const note =
      "<task-notification>\n<task-id>bci1</task-id>\n<tool-use-id>tu1</tool-use-id>\n<output-file>/nonexistent/bci1.output</output-file>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>";
    const res = fact(
      session([
        human(0, "#42 дождись CI"),
        call(1, "tu1", `${CI_WAIT} pr 77 --timeout 3600`, {
          run_in_background: true,
        }),
        result(1, "tu1", "Command running in background with ID: bci1", {
          toolUseResult: { stdout: "", stderr: "", backgroundTaskId: "bci1" },
        }),
        say(2, "жду CI в фоне"),
        // команда кончилась в 10:41 — уведомление встало в очередь сессии, сессия взяла его секундой позже
        {
          type: "queue-operation",
          operation: "enqueue",
          timestamp: at(41),
          content: note,
        },
        rec("user", 41, note, {
          timestamp: at(41, 1),
          origin: { kind: "task-notification" },
        }),
        say(42, "CI зелёный"),
      ]),
    );
    expect(res.h).toBe(0.7); // 42 минуты: ожидание уведомления — не ввод и не пауза
    expect(res.waits).toMatchObject({ ci: 40, rest: 2 });
  });
});

/**
 * Задачу, которую делают параллельные субагенты, часы сжимаются, а токены растут: каждый субагент заново читает
 * контекст. Число субагентов задачи — в факте: по нему видно, что задачу делал фан-аут.
 */
describe("Фан-аут задачи — число её субагентов в факте", () => {
  it("число субагентов задачи — в факте, в комментарии и в маркере; субагенты другой задачи не в счёт", () => {
    const file = claudeFixture();
    const subs = path.join(
      dir,
      "11111111-2222-3333-4444-555555555555",
      "subagents",
    );
    const sub = (hhmm: string, task: string) =>
      jsonl([
        {
          type: "user",
          timestamp: `2026-09-01T${hhmm}:00Z`,
          gitBranch: "feat/42-export",
          message: { content: task },
        },
        {
          type: "assistant",
          timestamp: `2026-09-01T${hhmm}:30Z`,
          gitBranch: "feat/42-export",
          message: {
            id: `msg_${hhmm}`,
            model: "claude-haiku-4-5-20251001",
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: "text", text: "ok" }],
          },
        },
      ]);
    writeFileSync(
      path.join(subs, "agent-2.jsonl"),
      sub("10:09", "Задача #42: проверь линт"),
    );
    writeFileSync(
      path.join(subs, "agent-3.jsonl"),
      sub("10:09", "Задача #43: другое"),
    );
    const res = computeFact(
      pinned42(parseSessionFile(file)),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    expect(res.agents).toBe(2);
    const body = factCommentBody(res, [], 0);
    expect(body).toContain("1 сессия, 3 промпта, 2 субагента,");
    expect(body).toContain('"agents": 2');
  });

  it("субагент с заданием «Задача #42 (эпик #40)» считается задаче 42 целиком; «Задача #40 (эпик #42)» — нет", () => {
    const file = claudeFixture();
    const subs = path.join(
      dir,
      "11111111-2222-3333-4444-555555555555",
      "subagents",
    );
    const sub = (hhmm: string, task: string) =>
      jsonl([
        {
          type: "user",
          timestamp: `2026-09-01T${hhmm}:00Z`,
          gitBranch: "claude/agent-1a2b3c",
          message: { content: task },
        },
        {
          type: "assistant",
          timestamp: `2026-09-01T${hhmm}:30Z`,
          gitBranch: "claude/agent-1a2b3c",
          message: {
            id: `msg_${hhmm}`,
            model: "claude-haiku-4-5-20251001",
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: "text", text: "ok" }],
          },
        },
      ]);
    writeFileSync(
      path.join(subs, "agent-2.jsonl"),
      sub("10:09", "Задача #42 (эпик #40): перенеси спеку в тесты"),
    );
    writeFileSync(
      path.join(subs, "agent-3.jsonl"),
      sub("10:09", "Задача #40 (эпик #42): другое"),
    );
    const res = computeFact(
      pinned42(parseSessionFile(file)),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    expect(res.agents).toBe(2);
    expect(res.details[0]!.rules["subagent"]).toBe(4); // agent-1 и agent-2 — по две записи
  });
});

/**
 * Сессия-диспетчер ведёт задачи фоновыми исполнителями — субагентами, по одному на задачу, до трёх сразу, и их записи
 * перемежаются в общем таймлайне сессии. Активное время — интервалы между соседними записями одного агента (сессии
 * или субагента): соседняя запись в общем потоке у исполнителя почти всегда чужая, и его время выпадало (#490).
 * Запись идёт одной задаче — той, что называет задание её субагента, — и факты исполнителей не пересекаются.
 */
describe("Параллельные субагенты сессии считаются каждый по своим записям", () => {
  const SID = "44444444-5555-6666-7777-888888888888";
  const at = (min: number, sec = 0) => ts("10:00") + min * 60 + sec;
  const iso = (min: number, sec = 0) =>
    new Date(at(min, sec) * 1000).toISOString();
  const session = (ev: Session["ev"]): Session => ({
    sid: SID,
    cwds: ["/repo"],
    ev,
    tasks: ["42", "43"],
    usage: [],
  });

  it("субагенты сессии работают параллельно — интервалы каждого считаются по его собственным записям, а не по соседним в общем потоке сессии", () => {
    // исполнители #42 и #43 пишут раз в две минуты со сдвигом на минуту, диспетчер — между ними
    const ev: Session["ev"] = [];
    for (let m = 0; m <= 20; m += 2) ev.push([at(m), 0, -1, 1]);
    for (let m = 1; m <= 19; m += 2) ev.push([at(m), 0, -1, 2]);
    for (let m = 0; m <= 20; m += 4) ev.push([at(m, 30), 0, -1, 0]);
    ev.sort((a, b) => a[0] - b[0]);
    const f42 = computeFact(stubRepo([session(ev)]), 42, [], []);
    const f43 = computeFact(stubRepo([session(ev)]), 43, [], []);
    expect(f42.h).toBe(0.33); // 10:00 → 10:20
    expect(f43.h).toBe(0.3); // 10:01 → 10:19
    expect(f42.details[0]!.hours).toBe(0.33);
    // субагенты без задачи в задании — задаче закрепления: их интервалы считаются один раз — и в сессии, и в итоге
    const pinned = computeFact(
      pinned42({ ...session(ev), tasks: ["", ""] }),
      42,
      [],
      [],
    );
    expect(pinned.h).toBe(0.34); // 10:00 → 10:20:30
    expect(pinned.details[0]!.hours).toBe(0.34);
  });

  // исполнитель #42: задание в 10:01, ответы раз в две минуты до 10:21, пауза 20 минут (≤ gap), ещё два ответа
  const MINE = [1, ...[3, 5, 7, 9, 11, 13, 15, 17, 19, 21], 41, 43];

  /** Транскрипт диспетчера: его записи раз в пять минут и два исполнителя (#42 и #43), пишущие вперемежку. */
  function dispatcher(): Session {
    const file = path.join(dir, SID + ".jsonl");
    const top = [
      { type: "custom-title", customTitle: "Задачи эпика #40", cwd: "/repo" },
      {
        type: "user",
        timestamp: iso(0),
        cwd: "/repo",
        gitBranch: "claude/dispatcher",
        origin: { kind: "human" },
        message: { role: "user", content: "сделай все задачи эпика #40" },
      },
    ];
    for (let m = 0; m <= 45; m += 5)
      top.push({
        type: "assistant",
        timestamp: iso(m, 30),
        cwd: "/repo",
        gitBranch: "claude/dispatcher",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "жду исполнителей" }],
        },
      } as never);
    const worker = (task: string, mins: number[], wt: string, branch: string) =>
      jsonl(
        mins.map((m, k) =>
          k === 0
            ? {
                type: "user",
                timestamp: iso(m),
                cwd: wt,
                gitBranch: branch,
                message: {
                  role: "user",
                  content: `${task} в o/r: ты исполнитель сессии-диспетчера`,
                },
              }
            : {
                type: "assistant",
                timestamp: iso(m),
                cwd: wt,
                gitBranch: branch,
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "работаю" }],
                },
              },
        ),
      );
    writeFileSync(file, jsonl(top));
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    // gitBranch записей исполнителя — ветка соседнего worktree; их worktree уже убраны
    writeFileSync(
      path.join(dir, SID, "subagents", "agent-1.jsonl"),
      worker("Задача #42", MINE, path.join(dir, "wt-1"), "fix/43-other"),
    );
    writeFileSync(
      path.join(dir, SID, "subagents", "agent-2.jsonl"),
      worker(
        "Задача #43",
        Array.from({ length: 22 }, (_, k) => 2 + 2 * k),
        path.join(dir, "wt-2"),
        "fix/42-export",
      ),
    );
    return parseSessionFile(file);
  }

  it("факт задачи исполнителя диспетчера равен активному времени его транскрипта", () => {
    const res = computeFact(stubRepo([dispatcher()]), 42, [], []);
    expect(res.h).toBe(0.7); // 10:01 → 10:43: все паузы исполнителя не длиннее gap
    expect(res.details[0]!.hours).toBe(0.7);
    expect(res.details[0]!.rules).toEqual({ subagent: MINE.length });
  });

  it("факты параллельных исполнителей одной сессии не пересекаются: запись идёт одной задаче", () => {
    const s = dispatcher();
    // диспетчер закреплён за своей задачей #7 — её факт без записей исполнителей
    const repo = stubRepo([s], new Map([[SID, "o/r#7"]]));
    const rules = [42, 43, 7].map(
      (n) => computeFact(repo, n, [], []).details[0]!.rules,
    );
    expect(rules).toEqual([{ subagent: 13 }, { subagent: 22 }, { pin: 11 }]);
    expect(s.ev).toHaveLength(13 + 22 + 11);
  });
});

/**
 * `github task start` закрепляет задачу за сессией: файл `<каталог конфигурации>/sessions/<id сессии>` со строкой
 * `owner/repo#N`. Это прямой факт «сессия вела эту задачу»; признаки в транскрипте — хеши, ветки, `#N` в названии и
 * первом промпте — ошибались и ушли (#1013).
 */
describe("Закреплённая сессия целиком — задаче из закрепления", () => {
  const SID = "66666666-7777-8888-9999-aaaaaaaaaaaa";
  const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
  const WT = "claude/calm-hopper-1a2b3c";
  const B7 = "fix/7-login";
  const work = (hhmm: string, gitBranch: string) => ({
    type: "assistant",
    timestamp: at(hhmm),
    cwd: "/repo",
    gitBranch,
    message: { content: [{ type: "text", text: "…" }] },
  });
  const prompt = (hhmm: string, gitBranch: string, text: string) => ({
    type: "user",
    timestamp: at(hhmm),
    cwd: "/repo",
    gitBranch,
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });
  const pinTo = (task: string) => new Map([[SID, task]]);

  // сессия вела #42 (закрепление), а в её выводах — название и первый промпт #7, коммит, PR, ветка и субагент задачи #7
  function session(): Session {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        { type: "custom-title", customTitle: "#7 Логин", sessionId: SID },
        prompt("10:00", WT, "#7 почини логин"),
        {
          type: "assistant",
          timestamp: at("10:05"),
          cwd: "/repo",
          gitBranch: B7,
          message: {
            content: [
              {
                type: "tool_use",
                id: "tu1",
                name: "Bash",
                input: { command: 'git commit -m "fix: логин"' },
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: at("10:05"),
          cwd: "/repo",
          gitBranch: B7,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu1",
                content: `[${B7} b1b2b3b] fix: логин`,
              },
            ],
          },
        },
        { type: "pr-link", timestamp: at("10:08"), prNumber: 78 },
        work("10:12", B7),
        work("10:20", "HEAD"),
      ]),
    );
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    writeFileSync(
      path.join(dir, SID, "subagents", "agent-1.jsonl"),
      jsonl([
        prompt("10:14", WT, "Задача #7: проверь тесты"),
        work("10:15", WT),
      ]),
    );
    return parseSessionFile(file);
  }
  const fact = (s: Session, n: number, pins: Map<string, string>) =>
    computeFact(stubRepo([s], pins), n, [], []);

  it("сессия с файлом закрепления целиком относится к задаче из файла, даже если в её выводах хеши и ветки чужих задач", () => {
    const f42 = fact(session(), 42, pinTo("o/r#42"));
    expect(f42.h).toBe(0.33); // 10:00–10:20
    expect(f42.details[0]!.rules).toEqual({ pin: 5 });
    expect(f42.agents).toBe(0);
    // название, первый промпт, коммит, PR и ветка #7 время сессии у #42 не забирают — только исполнитель #7 (ниже)
    const f7 = fact(session(), 7, pinTo("o/r#42"));
    expect(f7.details.map((d) => d.rules)).toEqual([{ subagent: 2 }]);
  });

  /**
   * Сессия с задачей на «да» владельца ставит другую задачу в очередь — запускает исполнителя фоновым субагентом (#546).
   * Субагент делит id сессии, а значит, и её закрепление: целиком — задаче сессии, он отдал бы свою работу ей. Его
   * задание начинается с «Задача #N» — по нему его записи идут задаче N, а у закреплённой задачи их нет.
   */
  it("субагент закреплённой сессии с заданием «Задача #N» — исполнитель задачи N: его записи — ей, а не задаче закрепления", () => {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        prompt("10:00", "feat/42-export", "#42"),
        work("10:10", "feat/42-export"),
        work("10:40", "feat/42-export"),
      ]),
    );
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    const executor = (hhmm: string, text: string) => ({
      ...prompt(hhmm, "feat/51-import", text),
      origin: undefined,
    });
    writeFileSync(
      path.join(dir, SID, "subagents", "agent-1.jsonl"),
      jsonl([
        executor(
          "10:05",
          "Задача #51 в o/r: ты исполнитель сессии-диспетчера.",
        ),
        work("10:15", "feat/51-import"),
        work("10:25", "feat/51-import"),
      ]),
    );
    const s = parseSessionFile(file);
    const f42 = fact(s, 42, pinTo("o/r#42"));
    expect(f42.h).toBe(0.67); // 10:00–10:40 — без исполнителя
    expect(f42.agents).toBe(0);
    const f51 = fact(s, 51, pinTo("o/r#42"));
    expect(f51.h).toBe(0.33); // 10:05–10:25
    expect(f51.agents).toBe(1);
    expect(f51.details[0]!.rules).toEqual({ subagent: 3 });
    // задача, которой в сессии нет ни исполнителя, ни закрепления, — не её
    expect(fact(s, 60, pinTo("o/r#42")).cov).toBe("none");
  });

  it("закреплённая сессия и субагент с «Задача #N в owner/repo» идут факту задачи, как раньше", () => {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([prompt("10:00", "HEAD", "сделай задачу"), work("10:10", "HEAD")]),
    );
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    const agent = (k: number, from: string, to: string, text: string) =>
      writeFileSync(
        path.join(dir, SID, "subagents", `agent-${k}.jsonl`),
        jsonl([
          { ...prompt(from, "HEAD", text), origin: undefined },
          work(to, "HEAD"),
        ]),
      );
    agent(1, "10:20", "10:30", "Задача #42 в o/r (эпик #40): проверь тесты");
    agent(2, "10:40", "10:50", "найди все вызовы экспорта"); // без задачи — задача сессии
    const s = parseSessionFile(file);
    const pinned = fact(s, 42, pinTo("o/r#42"));
    expect(pinned.h).toBe(0.5); // 10:00–10:10, 10:20–10:30, 10:40–10:50
    expect(pinned.agents).toBe(2);
    expect(pinned.details[0]!.rules).toEqual({ pin: 4, subagent: 2 });
    // тот же исполнитель у диспетчера без закрепления — факту только его записи
    expect(fact(s, 42, new Map()).details[0]!.rules).toEqual({ subagent: 2 });
  });

  it("закреплённая сессия не достаётся другой задаче по `#N` в названии или в первом промпте", () => {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        { type: "custom-title", customTitle: "#43 Отчёт", sessionId: SID },
        prompt("10:00", "HEAD", "#43 сделай отчёт"),
        work("10:10", "HEAD"),
        work("10:20", "HEAD"),
      ]),
    );
    const s = parseSessionFile(file);
    expect(fact(s, 43, pinTo("o/r#42")).cov).toBe("none");
    expect(fact(s, 42, pinTo("O/R#42")).h).toBe(0.33); // регистр owner/repo не важен
  });

  it("закрепление за задачей другого репозитория уводит сессию и от задачи с тем же номером в этом", () => {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        { type: "custom-title", customTitle: "#42 Экспорт", sessionId: SID },
        prompt("10:00", "feat/42-export", "#42"),
        work("10:10", "feat/42-export"),
      ]),
    );
    const res = fact(parseSessionFile(file), 42, pinTo("o/x#42"));
    expect(res.cov).toBe("none");
  });

  it("закрепления читаются из каталога: имя файла — id сессии, строка — задача `owner/repo#N`; прочее пропускается", () => {
    const sessions = path.join(dir, "sessions");
    mkdirSync(sessions);
    writeFileSync(path.join(sessions, SID), "o/r#42\n");
    writeFileSync(path.join(sessions, ".gitignore"), "*\n");
    writeFileSync(
      path.join(sessions, "77777777-0000-0000-0000-000000000000"),
      "не задача\n",
    );
    expect(loadPins(sessions)).toEqual(new Map([[SID, "o/r#42"]]));
    expect(loadPins(path.join(dir, "нет"))).toEqual(new Map());
  });

  it("транскрипт закреплённой сессии находится в любом каталоге транскриптов, закреплённой за другим репозиторием — нет", () => {
    const projects = path.join(dir, "projects");
    const put = (rel: string) => {
      mkdirSync(path.dirname(path.join(projects, rel)), { recursive: true });
      writeFileSync(path.join(projects, rel), "{}\n");
    };
    const OTHER = "88888888-0000-0000-0000-000000000000";
    put(`-Users-u-elsewhere/${SID}.jsonl`);
    put(`-Users-u-repo/${OTHER}.jsonl`);
    put("-Users-u-repo/99999999-0000-0000-0000-000000000000.jsonl");
    const pins = new Map([
      [SID, "O/R#42"],
      [OTHER, "o/x#1"],
    ]);
    expect(
      linkedTranscripts("o/r", pins, projects).map((f) =>
        path.relative(projects, f),
      ),
    ).toEqual([`-Users-u-elsewhere/${SID}.jsonl`]);
  });

  it("сессия репозитория — из его каталогов или закреплённая за его задачей в любом; пустая и чужая — нет", () => {
    const session = (cwd: string, ev: Session["ev"]): Session => ({
      sid: cwd,
      cwds: [cwd],
      ev,
      tasks: [],
      usage: [],
    });
    const ev: Session["ev"] = [[ts("10:00"), 1, -1, 0]];
    const parsed = {
      "/p/own.jsonl": session("/repo", ev),
      "/p/pinned.jsonl": session("/elsewhere", ev),
      "/p/other.jsonl": session("/other", ev),
      "/p/empty.jsonl": session("/repo", []),
    };
    expect(
      selectSessions(parsed, ["/repo"], new Set(["/p/pinned.jsonl"])).map(
        (x) => x.sid,
      ),
    ).toEqual(["/repo", "/elsewhere"]);
  });
});

/**
 * Номера задач у репозиториев свои, а сессия одного репозитория работает и над задачей другого: диспетчер o/b запускает
 * её исполнителя субагентом, задание называет задачу и её репозиторий («Задача #57 в o/b: …» — `queue` скилла github,
 * #824). Упоминание репозитория в транскрипте — PR, ветка, имя — задачи не называет (#1013).
 */
describe("Сессия из каталога другого репозитория даёт факт задаче только по заданию субагента с её репозиторием", () => {
  const SID = "44444444-5555-6666-7777-888888888888";
  const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
  const work = (hhmm: string) => ({
    type: "assistant",
    timestamp: at(hhmm),
    cwd: "/b",
    message: { content: [{ type: "text", text: "…" }] },
  });
  const prompt = (hhmm: string, text: string) => ({
    type: "user",
    timestamp: at(hhmm),
    cwd: "/b",
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });
  /** Диспетчер в каталоге /b, закреплённый за o/b#50, и его исполнитель с заданием `assignment`. */
  function withExecutor(assignment: string): Session {
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    writeFileSync(
      path.join(dir, SID, "subagents", "agent-1.jsonl"),
      jsonl([
        { ...prompt("10:05", assignment), origin: undefined },
        work("10:15"),
        work("10:25"),
      ]),
    );
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([prompt("10:00", "сделай все задачи эпика #50"), work("10:02")]),
    );
    return parseSessionFile(file);
  }
  const pinnedToB = new Map([[SID, "o/b#50"]]);
  /** Факт задачи #57 репозитория `full`; сессия — с закреплением `pins`. */
  const fact57 = (s: Session, full: string, pins = pinnedToB) =>
    computeFact({ ...stubRepo([s], pins), full }, 57, [], []);

  it("транскрипт другого проекта с упоминанием репозитория в факт не идёт", () => {
    // сессия каталога /b называет o/a#57 всем, что было признаком: названием, промптом, PR и коммитом
    const projects = path.join(dir, ".claude", "projects", "-b");
    mkdirSync(projects, { recursive: true });
    writeFileSync(
      path.join(projects, `${SID}.jsonl`),
      jsonl([
        { type: "custom-title", customTitle: "#42 Экспорт", sessionId: SID },
        prompt("10:00", "сделай https://github.com/o/r/issues/42"),
        work("10:10"),
        {
          type: "pr-link",
          timestamp: at("10:20"),
          prNumber: 77,
          prRepository: "o/r",
          prUrl: "https://github.com/o/r/pull/77",
        },
        prompt("10:21", "git push https://github.com/o/r.git"),
        prompt("10:25", "дальше"),
      ]),
    );
    const world = factWorld(
      {},
      {
        prs: [
          {
            number: 77,
            head: "feat/42-export",
            body: "Closes #42",
            mergedAt: new Date().toISOString(),
          },
        ],
      },
    );
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--json"]);
    expect(r.code).toBe(0);
    // только закреплённая сессия задачи из мира теста — её три промпта
    expect(JSON.parse(r.stdout)).toMatchObject({ sessions: 1, prompts: 3 });
  });

  it("диспетчер другого репозитория, выдавший нашу задачу, находится в любом каталоге: исполнитель — её факту, сводке периода — нет", () => {
    const projects = path.join(dir, ".claude", "projects", "-b");
    mkdirSync(path.join(projects, SID, "subagents"), { recursive: true });
    const now = Date.now();
    const live = (min: number, record: object) => ({
      ...record,
      timestamp: new Date(now - 86_400_000 + min * 60_000).toISOString(),
    });
    writeFileSync(
      path.join(projects, `${SID}.jsonl`),
      jsonl([live(0, prompt("10:00", "сделай задачу соседнего репозитория"))]),
    );
    const executor = (k: number, assignment: string) =>
      writeFileSync(
        path.join(projects, SID, "subagents", `agent-${k}.jsonl`),
        jsonl([
          live(1, { ...prompt("10:01", assignment), origin: undefined }),
          live(13, work("10:13")),
        ]),
      );
    executor(1, "Задача #42 в o/r: ты исполнитель сессии-диспетчера.");
    executor(2, "Задача #42: проверь тесты"); // номер без репозитория — задача каталога /b, а не наша
    const world = factWorld();
    const handouts = path.join(dir, "elves", "dispatchers");
    mkdirSync(handouts, { recursive: true });
    writeFileSync(
      path.join(handouts, `${SID}.tasks`),
      "o/b#50 /b/.claude/worktrees/agent-0\no/r#42 /b/.claude/worktrees/agent-1\n",
    );
    const fact = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--json"]);
    expect(JSON.parse(fact.stdout)).toMatchObject({ sessions: 2, agents: 1 });
    // в сводке — сессии самого репозитория: #42 и #43
    const period = withFakeGh(world, [
      "period",
      ...["--since", "7d", "--repo", "o/r"],
    ]);
    expect(period.stdout).toMatch(/^sessions +2$/m);
  });

  it("Субагент, чьё задание называет задачу с тем же номером в другом репозитории, не попадает в факт нашей задачи", () => {
    const s = withExecutor(
      "Задача #57 в o/b: ты исполнитель сессии-диспетчера.",
    );
    expect(fact57(s, "o/a").cov).toBe("none");
    // та же сессия без закрепления, из каталога o/a, — тоже не наша задача
    expect(fact57(s, "o/a", new Map()).cov).toBe("none");
    // задание без репозитория — номер задачи репозитория закрепления
    const plain = withExecutor("Задача #57: проверь тесты");
    expect(fact57(plain, "o/a").cov).toBe("none");
    expect(fact57(plain, "o/b").details[0]!.rules).toEqual({ subagent: 3 });
  });

  it("Субагент, чьё задание называет нашу задачу с нашим репозиторием, попадает в её факт и из каталога другого репозитория", () => {
    for (const assignment of [
      "Задача #57 в o/a: ты исполнитель сессии-диспетчера.",
      "Задача #57 «Правила · «новое»» в O/A (эпик #50): ты исполнитель сессии-диспетчера — сделай задачу целиком",
      "Task #57 «Rules» in o/a (epic #50): you are an executor of the dispatcher session",
    ]) {
      const s = withExecutor(assignment);
      // диспетчер, закреплённый за задачей своего репозитория, отдаёт нашей задаче её исполнителя; без закрепления — тоже
      for (const pins of [pinnedToB, new Map<string, string>()]) {
        const res = fact57(s, "o/a", pins);
        expect(res.h).toBe(0.33); // 10:05–10:25 — исполнитель; записи диспетчера — не задача
        expect(res.details[0]!.rules).toEqual({ subagent: 3 });
      }
    }
  });
});

/**
 * PR задачи: сильные связи (закрыл, `Closes #N`, номер в ветке, связан вручную) и — только если сильных нет —
 * слабые, упоминания. Упоминание в PR, который закрывает другие задачи, — не работа над этой: иначе задача без
 * своего PR получает чужой PR, его время и тип.
 */
describe("PR достаётся задаче, которую он делает, а не той, что упомянута", () => {
  const pr = (
    number: number,
    closing: number[],
    body: string,
    headRefName = "feat/1-x",
  ): PR => ({ ...pr77(), number, closing, body, headRefName });
  const repo = (prs: PR[]) => ({
    full: "o/r",
    owner: "o",
    name: "r",
    prs: () => new Map(prs.map((p) => [p.number, p])),
    pr: (n: number) => prs.find((p) => p.number === n) ?? null,
  });
  const issue = (number: number, refs: number[] = []) => ({
    number,
    closedByPullRequestsReferences: { nodes: [] },
    timelineItems: {
      nodes: refs.map((n) => ({
        __typename: "CrossReferencedEvent",
        source: { __typename: "PullRequest", number: n },
      })),
    },
  });

  it("PR закрывает другую задачу и лишь упоминает эту — к ней не привязывается", () => {
    const [prs, , weak] = resolveLinks(
      repo([pr(51, [47], "Closes #47\n\nсоздана #50")]),
      issue(50, [51]),
    );
    expect(prs.map((p) => p.number)).toEqual([]);
    expect(weak).toBe(false);
  });

  it("PR без закрываемых задач, упоминающий задачу, — слабая связь, когда сильных нет", () => {
    const [prs, , weak] = resolveLinks(
      repo([pr(60, [], "продолжение #50")]),
      issue(50, [60]),
    );
    expect(prs.map((p) => [p.number, p.why])).toEqual([[60, "mention"]]);
    expect(weak).toBe(true);
  });

  it("сильная связь — Closes #N или номер в ветке — важнее упоминаний", () => {
    const [prs, , weak] = resolveLinks(
      repo([
        pr(61, [], "Closes #50"),
        pr(62, [], "см. #50"),
        pr(63, [], "", "fix/50-x"),
      ]),
      issue(50, [62]),
    );
    expect(prs.map((p) => [p.number, p.why])).toEqual([
      [61, "Closes #50 in the PR body"],
      [63, "number in the branch"],
    ]);
    expect(weak).toBe(false);
  });

  it("PR ветки с другим номером в каноническом месте задаче не достаётся, хотя её номер есть в слаге", () => {
    const [prs] = resolveLinks(
      repo([
        pr(70, [128], "Closes #128", "fix/128-api-409-on-retry"),
        pr(71, [136], "Closes #136", "docs/136-api-409-schema"),
      ]),
      issue(409),
    );
    expect(prs.map((p) => p.number)).toEqual([]);
  });
});

/** По номеру в ветке к задаче привязывается PR, тип — поле `type` маркера факта. */
describe("Ветка `<type>/<issue>-<slug>` даёт номер и тип задачи", () => {
  it("в канонической ветке номер задачи — первое число после типа, число в слаге номером не считается", () => {
    expect(branchHasIssue("feat/42-invoice-export", 42)).toBe(true);
    expect(branchHasIssue("fix/7-login", 7)).toBe(true);
    expect(branchHasIssue("fix/128-api-409-on-retry", 128)).toBe(true);
    expect(branchHasIssue("fix/128-api-409-on-retry", 409)).toBe(false);
    expect(branchHasIssue("backend/docs/136-api-409-schema", 136)).toBe(true);
    expect(branchHasIssue("backend/docs/136-api-409-schema", 409)).toBe(false);
    expect(branchHasIssue("feat/420-x", 42)).toBe(false);
  });

  it("в неканонической ветке номер — отдельный токен, даты и однозначные числа без issue- не считаются", () => {
    expect(branchHasIssue("issue-7-login", 7)).toBe(true);
    expect(branchHasIssue("gh-15-sync", 15)).toBe(true);
    expect(branchHasIssue("api-409-on-retry", 409)).toBe(true);
    expect(branchHasIssue("release/2026-09-16", 9)).toBe(false);
    expect(branchHasIssue("hotfix-7-login", 7)).toBe(false);
  });

  it("конвенция <type>/N-slug даёт номер и тип, префикс области допустим", () => {
    expect(branchType("backend/fix/263-login-loop")).toBe("fix");
    expect(branchType("claude/interesting-kilby-df89ea")).toBeNull();
  });
});

/** Из транскрипта берутся записи агентов, расход токенов и задачи, которые называют задания субагентов. */
describe("Транскрипт Claude Code даёт задачи субагентов и расход токенов", () => {
  it("промпты человека, usage раз на ответ, каталоги и задача субагента — из записей сессии и её субагентов", () => {
    const s = parseSessionFile(claudeFixture());
    expect(s.ev.filter(([, input]) => input === 1)).toHaveLength(3); // служебная вставка и промпт субагента — не человек
    expect(s.usage).toHaveLength(2);
    expect(s.usage[0]).toEqual(["msg_top_0001", 100, 50, 1000, 0, 5000]);
    expect(s.cwds).toEqual(["/repo"]);
    expect(s.tasks).toEqual(["42"]);
    expect(s.ev.filter(([, , , agent]) => agent === 1)).toHaveLength(2);
  });

  // Claude Code пишет ответ субагента несколькими записями одного message.id, пока идёт поток: вход и кэш у них
  // одинаковы, а output_tokens первой — частичный, итоговый — у последней (#660)
  it("факт считает выход ответа субагента по его итоговой записи, а не по первой частичной", () => {
    const sid = "66066066-0000-4000-8000-000000000660";
    const file = path.join(dir, sid + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        {
          type: "user",
          timestamp: "2026-09-01T10:00:00Z",
          cwd: "/repo",
          gitBranch: "feat/42-export",
          message: { role: "user", content: "#42 сделай экспорт" },
        },
      ]),
    );
    const part = (sec: string, out: number, block: object) => ({
      type: "assistant",
      timestamp: `2026-09-01T10:08:${sec}Z`,
      gitBranch: "feat/42-export",
      message: {
        id: "msg_sub_0660",
        model: "claude-haiku-4-5-20251001",
        usage: {
          input_tokens: 10,
          output_tokens: out,
          cache_read_input_tokens: 1000,
        },
        content: [block],
      },
    });
    mkdirSync(path.join(dir, sid, "subagents"), { recursive: true });
    writeFileSync(
      path.join(dir, sid, "subagents", "agent-1.jsonl"),
      jsonl([
        {
          type: "user",
          timestamp: "2026-09-01T10:07:00Z",
          gitBranch: "feat/42-export",
          message: { content: "Задача #42: проверь тесты" },
        },
        part("00", 16, { type: "text", text: "проверяю" }),
        part("05", 486, {
          type: "tool_use",
          id: "tu1",
          name: "Bash",
          input: { command: "bun test" },
        }),
      ]),
    );
    const s = parseSessionFile(file);
    expect(s.usage).toEqual([["msg_sub_0660", 10, 486, 0, 0, 1000]]);
    expect(computeFact(stubRepo([s]), 42, [], []).tok).toEqual({
      in: 10,
      out: 486,
      cw: 0,
      cr: 1000,
      total: 1496,
    });
  });

  /** Задача субагента по его заданию. */
  const subHints = (task: string) => {
    const sid = "22222222-3333-4444-5555-666666666666";
    const file = path.join(dir, sid + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        {
          type: "user",
          timestamp: "2026-09-01T10:00:00Z",
          cwd: "/repo",
          gitBranch: "feat/42-export",
          message: { role: "user", content: "#42 сделай экспорт" },
        },
      ]),
    );
    mkdirSync(path.join(dir, sid, "subagents"), { recursive: true });
    writeFileSync(
      path.join(dir, sid, "subagents", "agent-1.jsonl"),
      jsonl([
        {
          type: "user",
          timestamp: "2026-09-01T10:07:00Z",
          gitBranch: "claude/agent-1a2b3c",
          message: { content: task },
        },
        {
          type: "assistant",
          timestamp: "2026-09-01T10:08:00Z",
          gitBranch: "claude/agent-1a2b3c",
          message: {
            id: "msg_sub_0001",
            model: "claude-haiku-4-5-20251001",
            usage: { input_tokens: 10, output_tokens: 5 },
            content: [{ type: "text", text: "ok" }],
          },
        },
      ]),
    );
    return parseSessionFile(file).tasks[0];
  };

  it("задание субагенту «Задача #42 (эпик #40). …» даёт подсказку 42: номер после «эпик» — не задача", () => {
    expect(subHints("Задача #42 (эпик #40). Перенеси спеку в тесты")).toBe(
      "42",
    );
  });

  it("задание субагенту «Task #N» привязывает его работу к задаче", () => {
    expect(subHints("Task #42 (epic #40). Move the spec into tests")).toBe(
      "42",
    );
    expect(subHints("Task #40 (epic #42): other")).toBe("40");
  });

  it("задание, начинающееся с «#42 (эпик #40)», даёт подсказку 42", () => {
    expect(subHints("#42 (эпик #40): перенеси спеку в тесты")).toBe("42");
  });

  it("ссылка на issue и «(эпик #40)» в задании — подсказка по ссылке, с репозиторием", () => {
    expect(
      subHints(
        "Задача https://github.com/o/r/issues/42 (эпик #40): перенеси спеку",
      ),
    ).toBe("o/r#42");
  });

  it("Задание исполнителя диспетчера на любом языке словаря даёт подсказку с репозиторием задачи", () => {
    // все задания `queue` скилла github, что начинаются с задачи, — их пишет `task queue`, actuals читает обратно
    const leads = locale.everyNames().flatMap((n) =>
      Object.values(n.queue)
        .filter((t) => t.startsWith("{task} #{number}"))
        .map((t) => [n, t] as const),
    );
    expect(leads.length).toBeGreaterThan(10);
    for (const [n, t] of leads) {
      const epic = locale.fill(n.queue.epic, {
        epicWord: n.subagentPrompt.epic,
        epic: 40,
      });
      expect([
        t,
        subHints(
          locale.fill(t, {
            task: n.subagentPrompt.task,
            number: 42,
            title: "Экспорт «счетов»",
            repo: "o/r",
            epic,
          }),
        ),
      ]).toEqual([t, "o/r#42"]);
    }
  });

  it("два номера без слов «Задача» и «эпик» и не в начале — подсказки нет, записи субагента идут задаче закрепления", () => {
    expect(subHints("посмотри #42 и #39, потом ответь")).toBe("");
  });

  it("вставки <system-reminder> перед текстом промпта вырезаются: промпт человеческий; одна вставка — не промпт", () => {
    // так пишет Claude Code desktop (Code tab): картинка, затем текст, начинающийся со вставки приложения
    const reminder = (s: string) =>
      `<system-reminder>\n${s}\n</system-reminder>`;
    const file = path.join(dir, "code-tab.jsonl");
    writeFileSync(
      file,
      jsonl([
        {
          type: "user",
          timestamp: "2026-09-01T10:00:00Z",
          cwd: "/repo",
          gitBranch: "main",
          origin: { kind: "human" },
          message: {
            role: "user",
            content: [
              { type: "image", source: { type: "base64", data: "" } },
              {
                type: "text",
                text: `${reminder("git status: Merge pull request #31")}\n${reminder("worktree")}\n#42 сделай экспорт`,
              },
            ],
          },
        },
        {
          type: "user",
          timestamp: "2026-09-01T10:01:00Z",
          gitBranch: "main",
          message: {
            content: [{ type: "text", text: reminder("только вставка") }],
          },
        },
        {
          type: "user",
          timestamp: "2026-09-01T10:02:00Z",
          gitBranch: "main",
          origin: { kind: "human" },
          message: { content: "ещё промпт" },
        },
      ]),
    );
    const inputs = parseSessionFile(file).ev.map(([, input]) => input);
    expect(inputs).toEqual([1, 2, 1]);
  });

  // Сессия приложения без проекта, перенесённая в репозиторий и дальше в worktree: каталог первой записи — не
  // репозиторий, и факт всех её задач был «недоступен» (#93)
  it("сессия, перешедшая в каталог репозитория по ходу работы, относится к нему; сессия целиком вне репозитория — нет", () => {
    const rec = (hhmm: string, cwd: string, content: string) => ({
      type: "user",
      timestamp: `2026-09-01T${hhmm}:00Z`,
      cwd,
      gitBranch: "HEAD",
      origin: { kind: "human" },
      message: { role: "user", content },
    });
    const moved = path.join(dir, "moved.jsonl");
    writeFileSync(
      moved,
      jsonl([
        rec("10:00", "/scratch/session-1", "обсудим правила"),
        rec("10:10", "/repo", "#42 сделай"),
        rec("10:20", "/repo/.claude/worktrees/epic", "дальше"),
      ]),
    );
    const outside = path.join(dir, "outside.jsonl");
    writeFileSync(
      outside,
      jsonl([
        rec("10:00", "/scratch/session-2", "вопрос"),
        rec("10:05", "/repo-other", "ещё"),
      ]),
    );
    expect(inRepo(parseSessionFile(moved), ["/repo"])).toBe(true);
    expect(inRepo(parseSessionFile(outside), ["/repo"])).toBe(false);
  });

  /** Пик памяти процесса, МБ: разбор транскрипта `file` фактом и сводкой периода (parseSessionFile) и отчётом usage. */
  function peakMb(file: string): number {
    const code = `
      const actuals = await import(process.argv[1]);
      const s = actuals.parseSessionFile(process.argv[2]);
      const u = actuals.scanUsage(process.argv[2]);
      console.log(JSON.stringify([s.ev.length, u.uses.length, process.resourceUsage().maxRSS / 1024]));
    `;
    const r = spawnSync("bun", ["--no-env-file", "-e", code, ACTUALS, file], {
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    const [records, uses, mb] = JSON.parse(r.stdout);
    expect([records, uses]).toEqual([3, 1]); // файл прочитан до конца: записи — и после объёмного вывода
    return mb;
  }

  it("большой транскрипт actuals читает построчно: память не растёт вместе с размером файла", () => {
    const at = (min: number) => ({
      timestamp: `2026-09-01T10:0${min}:00Z`,
      cwd: "/repo",
    });
    const ask = { type: "user", ...at(0), message: { content: "#42" } };
    const call = {
      type: "assistant",
      ...at(1),
      message: {
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "Bash",
            input: { command: "bun skills/actuals/scripts/actuals.ts usage" },
          },
        ],
      },
    };
    const done = {
      type: "assistant",
      ...at(2),
      message: { content: [{ type: "text", text: "готово" }] },
    };
    // между записями — `mb` мегабайт вывода без времени: такие строки пишет долгая сессия
    const transcript = (name: string, mb: number) => {
      const file = path.join(dir, name);
      writeFileSync(file, jsonl([ask, call]));
      const line = jsonl([{ type: "progress", data: "x".repeat(2 ** 20) }]);
      for (let k = 0; k < mb; k++) appendFileSync(file, line);
      appendFileSync(file, jsonl([done]));
      return file;
    };
    const small = peakMb(transcript("small.jsonl", 1));
    const big = peakMb(transcript("big.jsonl", 256));
    expect(big - small).toBeLessThan(128); // целиком файл занял бы не меньше своих 256 МБ
  });
});

/**
 * Codex убран (#836): за всё время на машине четыре его сессии, после 15 октября — ни одной, а actuals держал их разбор,
 * индекс каталогов и раздел справки. Облачные сессии Claude Code убраны так же (#837): за всё время два импорта их
 * событий, а actuals держал импорт, комментарий «Факт (облако)», части факта в маркере и трейлер `Claude-Session`.
 * Источник факта — транскрипты локальных сессий Claude Code; Codex и облако вернутся по запросу.
 */
describe("Факт — из локальных транскриптов Claude Code: сессий Codex и облачных actuals не читает", () => {
  // минуты от суток назад — время сессии #42 в factWorld
  const ago = (min: number) =>
    new Date(Date.now() - 86_400_000 + min * 60_000).toISOString();

  it("`actuals fact` не ищет сессии Codex", () => {
    const world = factWorld();
    // сессия Codex в каталоге репозитория с тремя промптами о #42
    const rollout = path.join(
      dir,
      ".codex",
      "sessions",
      "2026",
      "11",
      "15",
      "rollout-1.jsonl",
    );
    mkdirSync(path.dirname(rollout), { recursive: true });
    writeFileSync(
      rollout,
      jsonl([
        { type: "session_meta", payload: { cwd: "/repo", id: "codex-1" } },
        { type: "turn_context", payload: { model: "gpt-5-codex" } },
        ...[-25, -24, -23].map((min, k) => ({
          type: "event_msg",
          timestamp: ago(min),
          payload: {
            type: "item_completed",
            item: {
              type: "UserMessage",
              content: [{ type: "text", text: `#42 шаг ${k}` }],
            },
          },
        })),
        {
          type: "token_usage_record",
          timestamp: ago(-22),
          payload: {
            response_id: "resp_1",
            usage: { input_tokens: 1000, output_tokens: 20 },
          },
        },
      ]),
    );
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(" h active in Claude Code; 1 sess.,");
    expect(r.stdout).not.toMatch(/codex|gpt-/i);
    expect(
      existsSync(path.join(dir, "elves", "cache", "codex-index.json")),
    ).toBe(false);
  });

  it("`actuals fact` не читает облачные части и трейлер `Claude-Session`", () => {
    // прежний комментарий «Факт (облако)» задачи: в маркере — часть облачной сессии на пять часов
    const sec = (min: number) => Date.parse(ago(min)) / 1000;
    const part = {
      session: "session_01Part",
      h: 5,
      iv: [[sec(-400), sec(-100)]],
      prompts: 3,
      tok: { in: 1, out: 1000, cw: 0, cr: 100000, total: 101001 },
      models: { "claude-opus-5-5": { mtok: 0.1, usd: 0.08 } },
    };
    const old = `Факт (облако): 5 ч активных в облачной сессии Claude Code, 3 промпта.\n<!-- fact ${JSON.stringify({ v: 1, h: 5, manual: 0, cov: "cloud", src: "cloud", session: "session_01Part", cloud: [part] })} -->`;
    // коммит PR задачи сделан в другой облачной сессии — прежде трейлер без её выгрузки давал покрытие partial
    const commit = {
      oid: "a".repeat(40),
      authoredDate: ago(-35),
      messageBody:
        "fix: экспорт\n\nClaude-Session: https://claude.ai/code/session_01Trailer",
    };
    const world = factWorld(
      { comments: [{ databaseId: 7, body: old }] },
      {
        prs: [
          {
            number: 77,
            head: "feat/42-export",
            body: "Closes #42",
            mergedAt: ago(-20),
            commits: [commit],
          },
        ],
      },
    );
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--write"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(" h active in Claude Code; 1 sess., 3 prompts,");
    expect(r.stdout).toContain("coverage full");
    expect(r.stdout).not.toMatch(/cloud|claude\.ai\/code/i);
    // прежний комментарий перезаписан фактом одной локальной сессии
    const body = r.calls
      .filter((c) => c.args.includes("PATCH"))
      .map((c) => JSON.parse(c.stdin).body as string)[0]!;
    expect(body).toStartWith("Факт: ");
    expect(body).not.toMatch(/облачн|облако|claude\.ai\/code/);
    const m = parseMarker(body, "fact");
    expect(m).toMatchObject({
      sessions: 1,
      prompts: 3,
      cov: "full",
      prs: [77],
    });
    expect(m.h).toBeLessThan(1);
    expect(Object.keys(m)).not.toContain("cloud");
    expect(Object.keys(m)).not.toContain("cloud_missing");
  });
});

/**
 * Комментарий «Факт» кончается машинным маркером `<!-- fact {…} -->`: по нему скрипт находит свой комментарий и
 * обновляет его, а не пишет новый. Строка «+ вручную: N ч», дописанная человеком, переживает перезапись. С оценкой факт
 * не сравнивается и причины расхождения не просит: оценки задач нет (#835), по факту меряется флоу.
 */
describe("Комментарий «Факт» обновляется на месте, строка человека сохраняется", () => {
  it("маркер <!-- fact {…} --> читается, битый JSON — как отсутствие", () => {
    expect(
      parseMarker('Факт: 1 ч\n<!-- fact {"v": 1, "h": 1} -->', "fact"),
    ).toEqual({ v: 1, h: 1 });
    expect(parseMarker("<!-- fact {v: 1} -->", "fact")).toBeNull();
    expect(parseMarker('<!-- est {"h": 1} -->', "fact")).toBeNull();
  });

  it("«+ вручную: N ч» сохраняется при перезаписи комментария, строка причины расхождения — нет", () => {
    const [manual, lines] = extractKeptLines(
      "Факт: 1 ч.\n+ вручную: 1,5 ч\nПричина: вырос объём: две подсистемы\n<!-- fact {} -->",
    );
    expect(manual).toBe(1.5);
    expect(lines).toEqual(["+ вручную: 1,5 ч"]);
  });

  it("Комментарий факта не сравнивает факт с оценкой", () => {
    // у #42 в проекте стоит «Оценка, ч» 1: факт её не читает
    const r = withFakeGh(factWorld({ estimate: 1 }), [
      "fact",
      "42",
      "--repo",
      "o/r",
      "--write",
    ]);
    expect(r.code).toBe(0);
    expect(r.comment).toStartWith(
      "Факт: 0.17 ч активных в Claude Code. 1 сессия, 3 промпта, стена 0.5 ч, покрытие full. PR нет;",
    );
    expect(r.comment).not.toMatch(/оценк|×\d/i);
    expect(r.stdout).not.toMatch(/estimate/i);
    expect(parseMarker(r.comment, "fact")).not.toHaveProperty("cause");
  });

  it("текст с часами, PR и диффом; маркер разбирается обратно; строка человека сохранена", () => {
    const s = parseSessionFile(claudeFixture());
    const res = computeFact(
      pinned42(s),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    res.type = "feat";
    const body = factCommentBody(res, ["+ вручную: 1 ч"], 1);
    expect(body).toContain(
      "Факт: 0.12 ч активных в Claude Code. 1 сессия, 3 промпта, 1 субагент, стена 0.2 ч, покрытие full. PR #77; 1 коммит, дифф 12 строк.",
    );
    expect(body).toContain(
      "Токены: 0.01 млн (вход 0 · выход 0 · запись кэша 0 · чтение кэша 0.01).\n",
    );
    expect(body).toContain("\n+ вручную: 1 ч\n");
    const marker = parseMarker(body, "fact");
    expect(marker.h).toBe(0.12);
    expect(marker.manual).toBe(1);
    expect(marker.type).toBe("feat");
    expect(marker.prs).toEqual([77]);
  });

  it("в проекте на en — комментарий «Actual: …» по-английски, маркер тот же", () => {
    const s = parseSessionFile(claudeFixture());
    const res = computeFact(
      pinned42(s),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    const body = factCommentBody(res, ["+ manually: 1 h"], 1, "en");
    expect(body).toContain(
      "Actual: 0.12 h active in Claude Code. 1 session, 3 prompts, 1 subagent, wall 0.2 h, coverage full. PR #77; 1 commit, diff 12 lines.",
    );
    expect(body).toContain(
      "Tokens: 0.01 M (input 0 · output 0 · cache write 0 · cache read 0.01).\n",
    );
    expect(parseMarker(body, "fact")).toMatchObject({
      h: 0.12,
      manual: 1,
      prs: [77],
    });
  });

  /** Комментарий, который записал `est` — так скилл назывался до #1018: маркер и тогда был `fact`. */
  const BY_EST = {
    databaseId: 900,
    author: { login: "owner" },
    body: 'Факт: 1.5 ч активных в Claude Code. 1 сессия, 9 промптов, стена 2 ч, покрытие full. PR #77; 1 коммит, дифф 12 строк.\n+ вручную: 2 ч\n<!-- fact {"v": 1, "h": 1.5, "manual": 2, "cov": "full", "prs": [77]} -->',
  };

  it("actuals fact читает факт, записанный комментарием est", () => {
    const args = ["fact", "42", "--repo", "o/r", "--write"];
    const world = factWorld({ comments: [BY_EST] }, { project: null });
    const r = withFakeGh(world, args);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    // тот же комментарий на месте, а не второй рядом; строка человека сохранена
    expect(r.writes.map((c) => c.args.slice(2, 4))).toEqual([
      ["PATCH", "repos/o/r/issues/comments/900"],
    ]);
    const body = JSON.parse(r.writes[0]!.stdin).body as string;
    expect(body).toStartWith("Факт: 0.17 ч активных");
    expect(body).toContain("\n+ вручную: 2 ч\n");
    expect(parseMarker(body, "fact")).toMatchObject({ h: 0.17, manual: 2 });
    // транскриптов задачи больше нет — записанное est остаётся
    rmSync(path.join(dir, ".claude", "projects"), { recursive: true });
    const kept = withFakeGh(world, args);
    expect(kept.code).toBe(0);
    expect(kept.stdout).toContain("kept: 1.5 h");
    expect(kept.writes).toEqual([]);
  });

  it("строка человека «+ manually: N h» — на любом языке словаря: язык проекта мог смениться", () => {
    expect(
      extractKeptLines("Actual: 1 h.\n+ manually: 2 h\n<!-- fact {} -->"),
    ).toEqual([2, ["+ manually: 2 h"]]);
  });

  it("без сессий — «Факт недоступен» и покрытие none в маркере", () => {
    const res = computeFact(
      stubRepo([]),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    const body = factCommentBody(res, [], 0);
    expect(
      body.startsWith(
        "Факт недоступен: сессии не найдены (покрытие none). PR #77;",
      ),
    ).toBe(true);
    expect(parseMarker(body, "fact").cov).toBe("none");
  });
});

/**
 * Стоимости в факте нет (#959): родного источника стоимости по задаче у Claude Code нет, а своя таблица цен отставала от
 * моделей — факт выходил со строкой «no price» и нулём долларов. Расход задачи — токены, накладные флоу — ходы и
 * перезаписи кэша. Факт, записанный прежде, читается: его `usd` и `models` в маркере не учитываются.
 */
describe("Факт — часы, токены и накладные, без стоимости", () => {
  /** Упоминание стоимости: доллары, цена, тариф. */
  const MONEY = /\$|\busd\b|\bcost|\bprice|стоимост|тариф|прайс|без цены/i;

  it("`actuals fact` и комментарий «Факт» называют токены по видам и накладные — без долларов и строки «no price»", () => {
    const r = withFakeGh(factWorld(), [
      "fact",
      "42",
      "--repo",
      "o/r",
      "--write",
    ]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(
      "\nTokens: 0 M (input 0 · output 0 · cache write 0 · cache read 0).\n",
    );
    expect(r.stdout).toContain("cache rewrites after a pause 0 — 0 M tokens.");
    expect(r.comment).toContain(
      "\nТокены: 0 млн (вход 0 · выход 0 · запись кэша 0 · чтение кэша 0).\n",
    );
    expect(r.comment).toContain(
      "перезаписей кэша после паузы 0 — 0 млн токенов.",
    );
    for (const text of [r.stdout, r.comment!]) expect(text).not.toMatch(MONEY);
  });

  it("Модель, которой actuals не знает, факту не мешает, а личный `prices.json` не читается", () => {
    const world = factWorld();
    const transcript = path.join(
      dir,
      ".claude",
      "projects",
      "-repo",
      "42000000-0000-4000-8000-000000000000.jsonl",
    );
    writeFileSync(
      transcript,
      readFileSync(transcript, "utf8").replaceAll(
        "claude-opus-5-5",
        "claude-nova-1",
      ),
    );
    mkdirSync(path.join(dir, "elves"), { recursive: true });
    writeFileSync(
      path.join(dir, "elves", "prices.json"),
      JSON.stringify({ "claude-nova-1": [5, 25, 0.5] }),
    );
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--write"]);
    expect(r.code).toBe(0);
    for (const text of [r.stdout, r.comment!])
      expect(text).not.toMatch(/claude-nova-1/);
    const marker = parseMarker(r.comment!, "fact");
    expect(marker).toMatchObject({
      cov: "full",
      tok: { in: 10, out: 10, cw: 0, cr: 0, total: 20 },
      rewrites: 0,
      rewrite_tok: 0,
    });
    for (const key of ["usd", "models", "rewrite_usd"])
      expect(Object.keys(marker)).not.toContain(key);
  });

  it("Таблицы цен в actuals нет, а `--model` — неизвестный флаг: пересчитывать по тарифу нечего", () => {
    expect(codeOnly(readFileSync(ACTUALS, "utf8"), "actuals.ts")).not.toMatch(
      /prices?\b|usd|cost/i,
    );
    const r = withFakeGh(factWorld(), [
      "fact",
      "--sweep",
      "--model",
      "claude-opus-5-5",
      "--repo",
      "o/r",
    ]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--model");
    expect(r.calls).toEqual([]);
  });

  it("документы скиллов actuals и github не упоминают стоимость и цены", () => {
    const skills = path.dirname(path.dirname(path.dirname(ACTUALS)));
    const doc = (skill: string) =>
      readdirSync(path.join(skills, skill))
        .filter((f) => f.endsWith(".md"))
        .map((f) => readFileSync(path.join(skills, skill, f), "utf8"))
        .join("\n");
    for (const skill of ["actuals", "github"])
      expect(doc(skill)).not.toMatch(
        /\bcost|\bpric(e|ing)|API rates?|\bUSD\b|\$ ?\d/i,
      );
    expect(doc("actuals")).not.toMatch(/codex|gpt-/i); // и прежнего примера модели вне прайса (#836)
  });
});

// `gh` — внешний край, подменяется он: ответы — из мира $FAKE_GH/world.json (репозиторий → видимость, номер проекта с
// элементами задач, привязанные проекты `projects` — без них один открытый проект с именем репозитория, если номер есть,
// задачи с фактом и полями проекта), каждый вызов — строкой JSON в $FAKE_GH/calls.jsonl. Сбои — из $FAKE_GH/fails.json: вызов, в
// аргументах или теле которого есть match, падает со stderr, пока не исчерпано times (-1 — всегда).
const FAKE_GH = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const dir = process.env.FAKE_GH;
const args = process.argv.slice(2);
const stdin = args.includes("--input") ? readFileSync(0, "utf8") : "";
appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, stdin }) + "\\n");
const fails = JSON.parse(readFileSync(dir + "/fails.json", "utf8"));
const fail = fails.find((f) => f.times !== 0 && (args.join(" ") + " " + stdin).includes(f.match));
if (fail) {
  if (fail.times > 0) fail.times--;
  writeFileSync(dir + "/fails.json", JSON.stringify(fails));
  console.error(fail.stderr);
  process.exit(1);
}
const world = JSON.parse(readFileSync(dir + "/world.json", "utf8"));
// имя репозитория, как его знает GitHub: прежнее имя переименованного (formerly) — его нынешнее, чужое — undefined
const current = (full) => (world[full] ? full : Object.keys(world).find((k) => (world[k].formerly ?? []).includes(full)));
const print = (x) => console.log(JSON.stringify(x));
const num = (name, number) => ({ __typename: "ProjectV2ItemFieldNumberValue", number, field: { name } });
const factMarker = (i) => "<!-- fact " + JSON.stringify({ v: 1, h: i.fact, cov: i.cov ?? "full", sessions: i.sessions, tok: { total: 2000000 }, type: i.type ?? "fix" }) + " -->";
const issueOf = (i) => ({ __typename: "Issue", id: "I_" + i.number, number: i.number, title: i.title, state: i.state, stateReason: null,
  closedAt: i.closedAt ?? null, createdAt: i.createdAt ?? null, body: i.body ?? "", labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
  comments: { nodes: i.fact ? [{ databaseId: i.number, body: factMarker(i) }] : [] } });
// числовые поля задачи в проекте: «Факт, ч» и «Оценка, ч» — она осталась в проектах, но actuals её не читает
const fieldValues = (i) => ({ nodes: [...(i.fact ? [num("Факт, ч", i.fact)] : []), ...(i.estimate ? [num("Оценка, ч", i.estimate)] : [])] });
if (args[1] === "graphql") {
  const { query, variables: v } = JSON.parse(stdin);
  const repo = world[current(v.o + "/" + v.r)];
  // привязанные к репозиторию проекты: «projects» мира, без них — проект задач, открытый, с именем репозитория
  const linked = (full) => (world[full].projects ?? (world[full].project ? [{ number: world[full].project, title: full.split("/")[1] }] : []))
    .map((p) => ({ id: "P" + p.number, number: p.number, title: p.title, url: "https://github.com/orgs/o/projects/" + p.number, closed: !!p.closed }));
  const byProject = (pred) => Object.values(world).find((r) => pred(r.project));
  if (/^\\s*mutation/.test(query)) print({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: v.i } } } });
  else if (query.includes("projectsV2(first: 20)")) print({ data: { repository: { projectsV2: { nodes: linked(current(v.o + "/" + v.r)) } } } });
  else if (query.includes("fields(first:50)")) {
    const fields = { nodes: [{ id: "F_est", name: "Оценка, ч" }, { id: "F_fact", name: "Факт, ч" }, { id: "F_st", name: "Status", options: [] }] };
    print({ data: { node: { id: v.id, title: "p", number: Number(v.id.slice(1)), fields } } });
  } else if (query.includes("node(id:$id)")) {
    // элементы задач — только в проекте задач, в другом привязанном их нет
    const r = byProject((p) => "P" + p === v.id);
    const nodes = (r?.issues ?? []).map((i) => ({ id: "PI_" + i.number, type: "ISSUE", content: issueOf(i), fieldValues: fieldValues(i) }));
    print({ data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });
  }
  // все issue репозитория с комментариями — строки задач без доски
  else if (query.includes("issues(first:")) print({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: repo.issues.map(issueOf) } } } });
  else if (query.includes("pullRequests(first:")) {
    // commits — коммиты PR как их отдаёт GraphQL: { oid, authoredDate, messageBody }
    const pr = (p) => ({ number: p.number, title: "PR " + p.number, state: "MERGED", headRefName: p.head ?? "b" + p.number, baseRefName: "main", body: p.body ?? "", mergedAt: p.mergedAt,
      updatedAt: p.mergedAt, additions: 0, deletions: 0, changedFiles: 0, mergeCommit: null, closingIssuesReferences: { nodes: [] },
      commits: { totalCount: (p.commits ?? []).length, nodes: (p.commits ?? []).map((commit) => ({ commit })) }, files: { nodes: [] } });
    print({ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: (repo.prs ?? []).map(pr) } } } });
  } else if (query.includes("issue(number:$n)")) {
    const i = repo.issues.find((x) => x.number === v.n);
    print({ data: { repository: { issue: { ...issueOf(i), url: "", closedByPullRequestsReferences: { nodes: [] }, timelineItems: { nodes: [] }, closedEvents: { nodes: [] },
      projectItems: { nodes: repo.project ? [{ id: "PI_" + i.number, project: { id: "P" + repo.project }, fieldValues: fieldValues(i) }] : [] }, comments: { nodes: i.comments ?? [] } } } } });
  } else { console.error("fake gh: " + query.slice(0, 80)); process.exit(1); }
} else if (args[0] === "api" && args[1] === "-X") {
  const [, owner, name] = /^repos\\/([^/]+)\\/([^/]+)/.exec(args[3]);
  const full = current(owner + "/" + name);
  // запись по прежнему имени GitHub перенаправляет, а gh не повторяет не-GET по редиректу
  if (args[2] !== "GET" && full && full !== owner + "/" + name) { console.error("gh: HTTP 307"); process.exit(1); }
  if (args[2] === "GET" && args[3] === "repos/" + owner + "/" + name) {
    if (!full) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
    print({ full_name: full, visibility: world[full].visibility });
  } else if (args[3].includes("/sub_issues?")) print(world[full].subIssues);
  else print({});
} else { console.error("fake gh: " + args.join(" ")); process.exit(1); }
`;

/** Сбой фейкового gh: вызов с `match` в аргументах или теле падает со `stderr` первые `times` раз (-1 — всегда). */
type FakeFail = { match: string; times: number; stderr: string };

/**
 * `actuals <args>` с фейковым gh в мире `world` (все его репо — в реестре, `paths` репо — его каталоги) и сбоями `fails`:
 * исход, все вызовы gh, записи в GitHub, тело нового комментария. Повтор gh при сбое сети — без пауз.
 */
/** `cwd` — каталог проекта: язык комментариев — его `.agents/elves.json`; без него — клон Elves (ru). */
function withFakeGh(
  world: Record<string, unknown>,
  args: string[],
  fails: FakeFail[] = [],
  cwd?: string,
) {
  const bin = path.join(dir, "bin");
  const cfg = path.join(dir, "elves");
  mkdirSync(bin, { recursive: true });
  mkdirSync(cfg, { recursive: true });
  writeFileSync(path.join(bin, "fake-gh.mjs"), FAKE_GH);
  writeFileSync(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash\nexec bun "$FAKE_GH/fake-gh.mjs" "$@"\n`,
  );
  chmodSync(path.join(bin, "gh"), 0o755);
  writeFileSync(path.join(bin, "world.json"), JSON.stringify(world));
  writeFileSync(
    path.join(cfg, "repos.json"),
    JSON.stringify(
      Object.fromEntries(
        Object.entries(world).map(([k, v]) => [
          k,
          (v as { paths?: string[] }).paths
            ? { paths: (v as { paths: string[] }).paths }
            : {},
        ]),
      ),
    ),
  );
  const log = path.join(bin, "calls.jsonl");
  writeFileSync(log, "");
  writeFileSync(path.join(bin, "fails.json"), JSON.stringify(fails));
  const env = {
    ...process.env,
    HOME: dir,
    ELVES_CONFIG_DIR: cfg,
    CLAUDE_CODE_REMOTE: "",
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_GH: bin,
    ELVES_GH_RETRY_MS: "0,0,0",
  };
  const r = spawnSync("bun", [ACTUALS, ...args], {
    encoding: "utf8",
    env,
    cwd,
  });
  const calls: { args: string[]; stdin: string }[] = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const writes = calls.filter(
    (c) =>
      c.args.includes("POST") ||
      c.args.includes("PATCH") ||
      /^\s*mutation/.test(
        c.args[1] === "graphql" ? JSON.parse(c.stdin).query : "",
      ),
  );
  const comment =
    calls
      .filter((c) => c.args.includes("POST"))
      .map((c) => JSON.parse(c.stdin).body as string)[0] ?? null;
  return {
    code: exitOf(r),
    stdout: r.stdout,
    stderr: r.stderr,
    calls,
    writes,
    comment,
  };
}

/**
 * Мир фейкового gh для факта: закрытые #42 (вчера) и #43 (позавчера) репозитория o/r — каждая со своей закреплённой
 * сессией (три промпта) в каталоге /repo; `issue` — поля обеих задач, `repo` — поля репозитория.
 */
function factWorld(
  issue: Record<string, unknown> = {},
  repo: Record<string, unknown> = {},
) {
  const proj = path.join(dir, ".claude", "projects", "-repo");
  const pins = path.join(dir, "elves", "sessions");
  mkdirSync(proj, { recursive: true });
  mkdirSync(pins, { recursive: true });
  const ago = (days: number, min = 0) =>
    new Date(Date.now() - days * 86_400_000 + min * 60_000).toISOString();
  for (const [n, branch, days] of [
    [42, "feat/42-export", 1],
    [43, "feat/43-import", 2],
  ] as const) {
    const sid = `${n}000000-0000-4000-8000-000000000000`;
    writeFileSync(path.join(pins, sid), `o/r#${n}\n`);
    writeFileSync(
      path.join(proj, `${sid}.jsonl`),
      jsonl([
        ...[-60, -50, -40].map((min, k) => ({
          type: "user",
          timestamp: ago(days, min),
          cwd: "/repo",
          gitBranch: branch,
          message: { role: "user", content: `#${n} шаг ${k}` },
        })),
        {
          type: "assistant",
          timestamp: ago(days, -30),
          cwd: "/repo",
          gitBranch: branch,
          message: {
            id: `msg_${n}`,
            model: "claude-opus-5-5",
            usage: { input_tokens: 10, output_tokens: 10 },
            content: [{ type: "text", text: "ok" }],
          },
        },
      ]),
    );
  }
  const issues = [
    {
      number: 42,
      title: "Экспорт",
      state: "CLOSED",
      closedAt: ago(1),
      ...issue,
    },
    {
      number: 43,
      title: "Импорт",
      state: "CLOSED",
      closedAt: ago(2),
      ...issue,
    },
  ];
  return {
    "o/r": {
      visibility: "private",
      project: 1,
      paths: ["/repo"],
      issues,
      ...repo,
    },
  };
}

/**
 * Репозиторий переименовали (#560): GitHub отвечает на прежнее имя нынешним — чтения по прежнему имени проходят, а запись
 * (`gh api -X POST|PATCH`) получает редирект 307, который gh для не-GET не повторяет. Запись по прежнему имени падала на
 * комментарии. actuals берёт нынешнее имя у GitHub и пишет под ним.
 */
describe("Переименованный репозиторий — actuals работает под его нынешним именем", () => {
  it("actuals fact --write по старому имени переименованного репозитория записывает факт — под нынешним именем", () => {
    const r = withFakeGh(factWorld({}, { formerly: ["o/old"] }), [
      "fact",
      "42",
      "--repo",
      "o/old",
      "--write",
    ]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("== o/r#42: Экспорт");
    expect(r.comment).toStartWith("Факт: ");
    expect(
      r.writes
        .filter((c) => c.args[0] === "api" && c.args[1] === "-X")
        .map((c) => c.args.slice(2, 4)),
    ).toEqual([["POST", "repos/o/r/issues/42/comments"]]);
    expect(r.writes).toHaveLength(2); // комментарий и поле «Факт, ч»
  });
});

/**
 * Доска GitHub Projects — по желанию проекта (#847): поля факта — только где доска есть. Без неё — нет открытого
 * привязанного проекта — факт не ошибка, а комментарий задачи с маркером.
 */
describe("Репозиторий без доски — факт комментарием задачи", () => {
  it("`actuals fact --write` без доски пишет факт комментарием и не ставит полей", () => {
    // у репозитория нет проекта: projectsV2 — пустой список, в реестре — только каталоги
    const r = withFakeGh(factWorld({}, { project: null }), [
      "fact",
      "42",
      "--repo",
      "o/r",
      "--write",
    ]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.comment).toStartWith("Факт: ");
    expect(r.writes.map((c) => c.args.slice(2, 4))).toEqual([
      ["POST", "repos/o/r/issues/42/comments"],
    ]);
    expect(
      r.calls.filter((c) =>
        /updateProjectV2ItemFieldValue|addProjectV2ItemById/.test(c.stdin),
      ),
    ).toEqual([]);
    expect(r.stdout).toContain(
      "no project fields: the repository has no board — the actual is the comment",
    );
  });
});

/**
 * Есть ли у репозитория доска и какая — одно правило флоу, `mainProject` модуля `skills/github/scripts/board.ts` (#880):
 * открытый привязанный проект с именем репозитория, иначе первый открытый привязанный. Своё правило actuals расходилось с
 * github там, где владелец отказывается от доски, закрыв проект: actuals писал поля в закрытый проект и брал строки из его
 * элементов, без задач, заведённых после закрытия.
 */
describe("Доска actuals — та же, что у github: правило выбора одно", () => {
  /** Вызовы gh, в аргументах или теле которых есть `match`. */
  const callsWith = (
    r: { calls: { args: string[]; stdin: string }[] },
    match: string,
  ) => r.calls.filter((c) => `${c.args.join(" ")} ${c.stdin}`.includes(match));

  it("actuals: у репозитория только закрытый привязанный проект — доски нет, факт — комментарий, строки — из issue репозитория", () => {
    // в закрытом проекте элементы задач есть: доской его счёл бы только actuals со своим правилом
    const world = factWorld(
      {},
      { projects: [{ number: 1, title: "r", closed: true }] },
    );
    const r = withFakeGh(world, ["fact", "42", "--repo", "o/r", "--write"]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.comment).toStartWith("Факт: ");
    expect(r.writes.map((c) => c.args.slice(2, 4))).toEqual([
      ["POST", "repos/o/r/issues/42/comments"],
    ]);
    expect(r.stdout).toContain(
      "no project fields: the repository has no board — the actual is the comment",
    );
    expect(callsWith(r, "fields(first:50)")).toEqual([]);
    // строки задач нужны своду
    const sweep = withFakeGh(world, ["fact", "--sweep", "--repo", "o/r"]);
    expect(sweep.code).toBe(0);
    for (const run of [r, sweep])
      expect(callsWith(run, "items(first:100")).toEqual([]);
    expect(callsWith(sweep, "issues(first:100").length).toBeGreaterThan(0);
  });

  it("actuals: два привязанных проекта — доска та же, что у github: открытый, названный именем репозитория", () => {
    // первым GitHub отдаёт чужой проект — actuals со своим правилом взял бы его
    const r = withFakeGh(
      factWorld(
        {},
        {
          projects: [
            { number: 2, title: "Roadmap" },
            { number: 1, title: "r" },
          ],
        },
      ),
      ["fact", "42", "--repo", "o/r", "--write"],
    );
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const field = r.calls
      .filter(
        (c) =>
          c.args[1] === "graphql" &&
          /updateProjectV2ItemFieldValue/.test(c.stdin),
      )
      .map((c) => JSON.parse(c.stdin).variables.p);
    expect(field.length).toBeGreaterThan(0);
    expect(new Set(field)).toEqual(new Set(["P1"]));
    expect(callsWith(r, '"id":"P2"')).toEqual([]);
  });

  it("actuals: доску выбирает модуль github — своего поиска проекта в actuals нет", () => {
    const actuals = codeOnly(readFileSync(ACTUALS, "utf8"), "actuals.ts");
    expect(actuals).toMatch(
      /import \{[^}]*\bmainProject\b[^}]*\} from "\.\.\/\.\.\/github\/scripts\/board\.ts";/,
    );
    // привязанные проекты и сам проект actuals читает запросами модуля: своего запроса к списку проектов в actuals нет
    expect(actuals).not.toMatch(/projectsV2\s*\(|projectV2\s*\(\s*number/);
  });
});

/** Время — объединение интервалов активности: параллельные агенты работают одновременно. */
describe("Время — без двойного счёта", () => {
  it("пересекающиеся интервалы сливаются", () => {
    expect(
      mergeIntervals([
        [10, 20],
        [15, 30],
        [40, 50],
        [5, 8],
      ]),
    ).toEqual([
      [5, 8],
      [10, 30],
      [40, 50],
    ]);
  });
});

describe("Вывод читается человеком: часы без хвостовых нулей, склонения, периоды", () => {
  it("часы без хвостовых нулей, отсутствие — тире, склонение по числу", () => {
    expect(fmtH(2.5)).toBe("2.5");
    expect(fmtH(2)).toBe("2");
    expect(fmtH(0.004)).toBe("0");
    expect(fmtH(null)).toBe("—");
    expect(fmtH(33, 1)).toBe("33");
    expect(
      [0, 1, 2, 5, 11, 21].map((n) => plural(n, "session", "sessions")),
    ).toEqual([
      "sessions",
      "session",
      "sessions",
      "sessions",
      "sessions",
      "sessions",
    ]);
  });

  it("период --since: дни, недели, месяцы, часы; иное — ошибка", () => {
    expect(parseSince("90d")).toBe(90 * 86400);
    expect(parseSince("12w")).toBe(12 * 7 * 86400);
    expect(parseSince("6m")).toBe(6 * 30 * 86400);
    expect(parseSince("48h")).toBe(48 * 3600);
    expect(() => parseSince("вчера")).toThrow(ActualsError);
  });
});

describe("Неверный вызов — справка или ошибка до обращения к GitHub", () => {
  const run = (...args: string[]) =>
    spawnSync("bun", [ACTUALS, ...args], {
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: dir,
        ELVES_CONFIG_DIR: path.join(dir, "elves"),
        CLAUDE_CODE_REMOTE: "",
      },
    });

  it("без команды — справка и код 2, неизвестная команда — ошибка", () => {
    expect(exitOf(run())).toBe(2);
    expect(run().stdout).toContain("actuals fact");
    const r = run("frobnicate");
    expect(exitOf(r)).toBe(1);
    expect(r.stderr).toContain("error: unknown command «frobnicate»");
  });

  it("проверки аргументов — до обращения к GitHub", () => {
    expect(run("fact", "1", "--repo", "o/r", "--gap", "0").stderr).toContain(
      "--gap must be ≥ 1 minute",
    );
    expect(run("fact", "1", "--sweep", "--repo", "o/r").stderr).toContain(
      "an issue number and --sweep are incompatible",
    );
    expect(run("fact", "1", "--recompute", "--repo", "o/r").stderr).toContain(
      "--recompute — only with --sweep",
    );
    expect(exitOf(run("fact", "--repo", "o/r", "--bogus"))).toBe(2);
  });

  /** Оценки задач нет (#835): её команды — неизвестные, как опечатка, а не успех, который ничего не записал. */
  it("`actuals` не знает команд `estimate` и `backtest`", () => {
    for (const args of [
      ["estimate", "42", "--type", "feat", "--write"],
      ["backtest"],
      ["history"],
    ]) {
      const r = withFakeGh(factWorld(), [...args, "--repo", "o/r"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        `error: unknown command «${args[0]}»; expected fact, period, usage (actuals --help)`,
      );
      expect(r.calls).toEqual([]);
    }
  });

  /** Облачных сессий нет (#837): импорт их событий — неизвестная команда, как опечатка; каталога `cloud/` actuals не пишет. */
  it("`actuals` не знает команды `cloud-import`", () => {
    const file = path.join(dir, "session_01Old.json");
    writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        session: "session_01Old",
        repo: "o/r",
        events: [],
      }),
    );
    const r = withFakeGh(factWorld(), ["cloud-import", file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "error: unknown command «cloud-import»; expected fact, period, usage (actuals --help)",
    );
    expect(r.calls).toEqual([]);
    expect(existsSync(path.join(dir, "elves", "cloud"))).toBe(false);
  });
});

/**
 * Токены задачи растут квадратично от числа ходов: каждый ход заново читает весь контекст. Факт показывает ходы,
 * преамбулу (контекст первого хода), контекст в конце и хвост (ходы на контексте больше 400 тыс.) — иначе эффект
 * правил про субагентов и число ходов невидим.
 */
describe("Факт — ходы и контекст задачи", () => {
  const SID = "44444444-5555-6666-7777-888888888888";
  const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
  const step = (
    hhmm: string,
    id: string,
    cr: number,
    branch = "feat/42-x",
  ) => ({
    type: "assistant",
    timestamp: at(hhmm),
    gitBranch: branch,
    message: {
      id,
      model: "claude-opus-5-5",
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: cr,
      },
      content: [{ type: "text", text: "…" }],
    },
  });
  const prompt = (hhmm: string, text: string, branch = "feat/42-x") => ({
    type: "user",
    timestamp: at(hhmm),
    cwd: "/repo",
    gitBranch: branch,
    message: { role: "user", content: text },
  });
  function session(top: unknown[], sub: unknown[] = []): Session {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(file, jsonl(top));
    if (sub.length) {
      mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
      writeFileSync(
        path.join(dir, SID, "subagents", "agent-1.jsonl"),
        jsonl(sub),
      );
    }
    return parseSessionFile(file);
  }
  const fact = (s: Session) => computeFact(pinned42(s), 42, [], []);

  it("ход — один ответ модели: повтор usage того же message.id и ответы субагента другой задачи не считаются", () => {
    const file = claudeFixture(); // верхний уровень: один ответ, записанный дважды; субагент задачи — один ответ
    const subs = path.join(
      dir,
      "11111111-2222-3333-4444-555555555555",
      "subagents",
    );
    writeFileSync(
      path.join(subs, "agent-2.jsonl"),
      jsonl([
        {
          type: "user",
          timestamp: at("10:09"),
          gitBranch: "claude/agent-9z8y7x",
          message: { content: "Задача #43: другое" },
        },
        step("10:09", "msg_other", 1000, "claude/agent-9z8y7x"),
      ]),
    );
    const res = fact(parseSessionFile(file));
    expect(res.steps).toBe(2);
    expect(res.steps_agents).toBe(1);
  });

  it("преамбула — контекст первого хода сессии, контекст в конце — последнего; хвост — ходы с контекстом больше 400 тыс., включая субагентов", () => {
    const s = session(
      [
        prompt("10:00", "#42 сделай"),
        step("10:01", "m1", 100_000),
        step("10:02", "m2", 450_000),
        step("10:03", "m3", 500_000),
      ],
      [
        {
          type: "user",
          timestamp: at("10:02"),
          gitBranch: "feat/42-x",
          message: { content: "Задача #42: проверь" },
        },
        step("10:02", "s1", 600_000),
      ],
    );
    const res = fact(s);
    expect(res).toMatchObject({
      steps: 4,
      steps_agents: 1,
      tail: 3,
      preamble: 100_010,
      ctx_end: 500_010,
    });
  });

  it("строка «Ходы: …» в комментарии «Факт» и поля в маркере; без ответов модели строки нет", () => {
    const res = fact(parseSessionFile(claudeFixture()));
    const body = factCommentBody(res, [], 0);
    expect(body).toContain(
      "Ходы: 2 (субагентов 1, их ходов 1), преамбула 6 тыс., контекст в конце 6 тыс., ходов с контекстом > 400 тыс. — 0 %.",
    );
    expect(parseMarker(body, "fact")).toMatchObject({
      steps: 2,
      steps_agents: 1,
      tail: 0,
      preamble: 6100,
      ctx_end: 6100,
    });
    const bare = session([
      prompt("10:00", "#42 сделай"),
      {
        type: "assistant",
        timestamp: at("10:05"),
        gitBranch: "feat/42-x",
        message: { content: [{ type: "text", text: "без usage" }] },
      },
    ]);
    const noSteps = factCommentBody(fact(bare), [], 0);
    expect(noSteps).not.toContain("Ходы:");
    expect(parseMarker(noSteps, "fact").steps).toBeUndefined();
  });

  it("факт задачи показывает ходы обвязки и токены перезаписей одной строкой", () => {
    const call = (
      hms: string,
      id: string,
      name: string,
      command?: string,
      cw5 = 0,
    ) => ({
      type: "assistant",
      timestamp: `2026-09-01T${hms}Z`,
      gitBranch: "feat/42-x",
      message: {
        id,
        model: "claude-opus-5",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: cw5,
          cache_creation: { ephemeral_5m_input_tokens: cw5 },
        },
        content: [
          {
            type: "tool_use",
            id: `${id}-t`,
            name,
            input: command === undefined ? {} : { command },
          },
        ],
      },
    });
    const done = (hms: string, id: string) => ({
      type: "user",
      timestamp: `2026-09-01T${hms}Z`,
      gitBranch: "feat/42-x",
      message: {
        content: [
          { type: "tool_result", tool_use_id: `${id}-t`, content: "ok" },
        ],
      },
    });
    const s = session([
      prompt("10:00", "#42 сделай"),
      call("10:01:00", "f1", "Read"),
      done("10:01:10", "f1"),
      call(
        "10:02:00",
        "f2",
        "Bash",
        `bun --no-env-file ~/.agents/skills/github/scripts/github.ts task status 42 "В работе"`,
      ),
      done("10:02:10", "f2"),
      call("10:03:00", "f3", "ToolSearch"),
      done("10:03:10", "f3"),
      call("10:04:00", "f4", "Bash", "bun test tests/x"),
      done("10:12:00", "f4"), // тесты — 8 минут: кэш на 5 минут истёк
      call("10:12:10", "f5", "Bash", "gh pr merge 77 --rebase", 160_000), // запись кэша 160 тыс.
    ]);
    const body = factCommentBody(fact(s), [], 0);
    expect(body).toContain(
      "\nОбвязка: ходов флоу 2, харнесса 1, проверок 1 из 5; перезаписей кэша после паузы 1 — 0.16 млн токенов.\n",
    );
    expect(parseMarker(body, "fact")).toMatchObject({
      kinds: { work: 1, flow: 2, harness: 1, checks: 1 },
      rewrites: 1,
      rewrite_tok: 160_000,
    });
  });
});

/** Процесс-писатель кэша: `ready` — запущен, ждёт файла `go`; затем `rounds` записей, после каждой — чтение. */
const CACHE_WRITER = `import { existsSync, readFileSync } from "node:fs";
import { saveJson } from ${JSON.stringify(ACTUALS)};
const [file, id, go, rounds] = process.argv.slice(2);
const pad = "x".repeat(2000 * (Number(id) + 1)); // разная длина: смешанная запись — не JSON
console.log("ready");
while (!existsSync(go));
let torn = 0;
for (let i = 0; i < Number(rounds); i++) {
  saveJson(file, { writer: id, i, pad });
  try { JSON.parse(readFileSync(file, "utf8")); } catch { torn++; }
}
console.log(JSON.stringify({ torn }));
`;

/**
 * Кэш `actuals` пишут одновременные процессы: параллельные сессии закрывают задачи (`actuals fact --write`), свип идёт рядом
 * с фактом. Общий временный файл давал ENOENT на переименовании (#347).
 */
describe("Кэш actuals переживает параллельные запуски", () => {
  it("кэши est и индекс Codex первый запуск убирает, чужое в каталоге не трогает", () => {
    const cache = path.join(dir, "elves", "cache");
    writeTree(cache, {
      "usage.json": "{}",
      "codex-index.json": "{}",
      "o__r/sessions.json": "{}",
      "o__r/closers.json": "{}",
      "notes.txt": "моё",
    });
    // справка — ещё не запуск: каталогов она не касается
    expect(withFakeGh(factWorld(), ["--help"]).code).toBe(0);
    expect(readdirSync(cache).sort()).toEqual([
      "codex-index.json",
      "notes.txt",
      "o__r",
      "usage.json",
    ]);
    const run = () => withFakeGh(factWorld(), ["fact", "42", "--repo", "o/r"]);
    expect(run().code).toBe(0);
    expect(readdirSync(cache).sort()).toEqual(["actuals", "notes.txt"]);
    expect(readdirSync(path.join(cache, "actuals"))).toContain("o__r");
    // второй запуск свой кэш не убирает
    const mine = path.join(cache, "actuals", "o__r", "sessions.json");
    expect(existsSync(mine)).toBe(true);
    expect(run().code).toBe(0);
    expect(existsSync(mine)).toBe(true);
  });

  const WRITERS = 4;
  const ROUNDS = 300;

  /** Писатели стартуют разом — по файлу `go`, когда все запущены; итог — код выхода, stderr и вывод каждого. */
  async function race(file: string) {
    const script = path.join(dir, "writer.ts");
    const go = path.join(dir, "go");
    writeFileSync(script, CACHE_WRITER);
    const procs = Array.from({ length: WRITERS }, (_, id) => {
      const p = spawn("bun", [script, file, String(id), go, String(ROUNDS)], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout!.on("data", (d) => (out += d));
      p.stderr!.on("data", (d) => (err += d));
      const done = new Promise<{
        code: number | string;
        out: string;
        err: string;
      }>((resolve) =>
        p.on("close", (code, signal) =>
          resolve({ code: code ?? `сигнал ${signal}`, out, err }),
        ),
      );
      const ready = Promise.race([
        new Promise<void>((resolve) =>
          p.stdout!.on("data", () => out.includes("ready") && resolve()),
        ),
        done,
      ]);
      return { ready, done };
    });
    await Promise.all(procs.map((p) => p.ready));
    writeFileSync(go, "");
    return Promise.all(procs.map((p) => p.done));
  }

  it("параллельные записи одного кэша не падают", async () => {
    const res = await race(path.join(dir, "cache", "prs.json"));
    expect(
      res.map((r) => (r.code === 0 ? 0 : `${r.code}: ${r.err.slice(-500)}`)),
    ).toEqual(Array(WRITERS).fill(0));
  });

  it("во время и после параллельных записей кэш — валидный JSON последней записи одного из писателей, без временных файлов", async () => {
    const file = path.join(dir, "cache", "prs.json");
    const res = await race(file);
    expect(res.map((r) => r.out.trim().split("\n").at(-1))).toEqual(
      Array(WRITERS).fill(JSON.stringify({ torn: 0 })),
    );
    const last = JSON.parse(readFileSync(file, "utf8"));
    expect(last).toEqual({
      writer: last.writer,
      i: ROUNDS - 1,
      pad: "x".repeat(2000 * (Number(last.writer) + 1)),
    });
    expect(readdirSync(path.dirname(file))).toEqual(["prs.json"]);
  });
});

/**
 * Факт задачи видит только работу, привязанную к задаче: во флоу без задач (PR без issue, ветка worktree до
 * переименования, общая ветка нескольких PR) он занижен или делится неверно, и сравнить по нему флоу до и после правки
 * нельзя. Сводка периода берёт все сессии репозитория за период, без привязки к задачам: часы агента (сумма по
 * сессиям), часы машины (объединение сессий) и их отношение — параллельность, токены, выход, ходы, субагентов,
 * промпты человека, — и то же на влитой за период PR. Два периода — рядом, с отношением «после / до».
 *
 * Мера трат флоу (эпик #663): ходы по видам — работа, обвязка флоу (его скрипты, gh, git, ожидания CI), харнесс
 * (инструменты приложения, ToolSearch) и проверки (lint, typecheck, тесты), — и перезаписи кэша: ход после паузы
 * дольше TTL записи кэша пишет весь контекст заново, а не читает.
 */
describe("Сводка периода — все сессии репозитория без привязки к задачам", () => {
  const opus = (mid: string): unknown[] => [mid, 0, 40_000, 0, 0, 2_000_000];
  const haiku = (mid: string): unknown[] => [mid, 0, 100_000, 0, 0, 0];
  const sess = (
    sid: string,
    ev: Session["ev"],
    usage: unknown[][],
    o: Partial<Session> = {},
  ): Session => ({
    sid,
    cwds: ["/repo"],
    ev,
    tasks: [],
    usage,
    ...o,
  });
  // задача #42: промпт и ответ — 10 мин, ответ субагента, ожидание следующего промпта (не в счёт), промпт и ответ — 10 мин
  const task = sess(
    "s1",
    [
      [ts("10:00"), 1, -1, 0],
      [ts("10:10"), 0, 0, 0],
      [ts("10:20"), 0, 1, 1],
      [ts("11:30"), 1, -1, 0],
      [ts("11:40"), 0, 2, 0],
    ],
    [opus("m1"), haiku("m2"), opus("m3")],
  );
  // сессия без задачи — её нет ни в одном факте; 20 мин, из них 15 — одновременно с #42
  const loose = sess(
    "s2",
    [
      [ts("10:05"), 1, -1, 0],
      [ts("10:25"), 0, 0, 0],
    ],
    [opus("m4")],
  );
  // записи до начала и с конца периода не в счёт
  const outside = sess(
    "s3",
    [
      [ts("08:00"), 1, -1, 0],
      [ts("08:10"), 0, 0, 0],
      [ts("12:00"), 0, 1, 0],
    ],
    [opus("m5"), opus("m6")],
  );
  const merged = (number: number, hhmm: string): PR => ({
    ...pr77(),
    number,
    mergedAt: ts(hhmm),
  });

  it("сводка периода считает часы, токены и ходы всех сессий репо, а не только привязанных к задачам", () => {
    const p = periodSummary(
      [task, loose, outside],
      [
        merged(1, "09:00"),
        merged(2, "10:30"),
        merged(3, "11:50"),
        merged(4, "12:00"),
      ],
      ts("09:30"),
      ts("12:00"),
    );
    expect(p).toMatchObject({
      sessions: 2,
      prs: 2,
      h: 40 * 60,
      machine: 35 * 60,
      tok: 6_220_000,
      out: 220_000,
      steps: 4,
      agents: 1,
      prompts: 3,
    });
  });

  /** Строка таблицы по началу подписи — ячейки, разделённые двумя и более пробелами. */
  const cells = (lines: string[] | string, label: string) =>
    (typeof lines === "string" ? lines.split("\n") : lines)
      .find((l) => l.startsWith(label))
      ?.trim()
      .split(/\s{2,}/);
  const period = (o: Partial<Period>): Period => ({
    since: ts("00:00"),
    until: ts("12:00"),
    sessions: 5,
    prs: 4,
    h: 4 * 3600,
    machine: 2 * 3600,
    tok: 40e6,
    out: 400_000,
    steps: 400,
    kinds: { work: 300, flow: 60, harness: 20, checks: 20 },
    rewrites: 4,
    rewrite_tok: 2e6,
    agents: 8,
    prompts: 12,
    ...o,
  });

  it("сводка периода делит итоги на влитые за период PR", () => {
    const before = period({});
    const after = period({
      since: ts("12:00"),
      until: ts("18:00"),
      prs: 2,
      machine: 3600,
      tok: 30e6,
      out: 300_000,
      steps: 300,
      agents: 2,
      prompts: 4,
    });
    const lines = periodTable([before, after]);
    expect(lines[0]).toContain("after / before");
    expect(cells(lines, "merged PRs")).toEqual([
      "merged PRs",
      "4",
      "2",
      "×0.5",
    ]);
    expect(cells(lines, "session parallelism")).toEqual([
      "session parallelism",
      "×2",
      "×4",
      "×2",
    ]);
    expect(cells(lines, "  agent hours")).toEqual([
      "agent hours",
      "1",
      "2",
      "×2",
    ]);
    expect(cells(lines, "  machine hours")).toEqual([
      "machine hours",
      "0.5",
      "0.5",
      "×1",
    ]);
    expect(cells(lines, "  tokens, M")).toEqual([
      "tokens, M",
      "10",
      "15",
      "×1.5",
    ]);
    expect(cells(lines, "  output, K")).toEqual([
      "output, K",
      "100",
      "150",
      "×1.5",
    ]);
    expect(cells(lines, "  turns")).toEqual(["turns", "100", "150", "×1.5"]);
    expect(cells(lines, "    their cache write, M")).toEqual([
      "their cache write, M",
      "0.5",
      "1",
      "×2",
    ]);
    expect(cells(lines, "  subagents")).toEqual([
      "subagents",
      "2",
      "1",
      "×0.5",
    ]);
    expect(cells(lines, "  human prompts")).toEqual([
      "human prompts",
      "3",
      "2",
      "×0.67",
    ]);
    // без влитых PR делить не на что; один период — без отношения
    const alone = periodTable([period({ prs: 0 })]);
    expect(alone[0]).not.toContain("after / before");
    expect(cells(alone, "  agent hours")).toEqual(["agent hours", "—"]);
  });

  it("период — пары --since … [--until …] по порядку, без --until — до сейчас; дата, время ISO или 90d", () => {
    const now = Date.parse("2026-09-10T12:00:00Z") / 1000;
    expect(
      parsePeriods(
        ["2026-09-01T00:00:00Z", "2026-09-05T00:00:00Z"],
        ["2026-09-05T00:00:00Z"],
        now,
      ),
    ).toEqual([
      [
        Date.parse("2026-09-01T00:00:00Z") / 1000,
        Date.parse("2026-09-05T00:00:00Z") / 1000,
      ],
      [Date.parse("2026-09-05T00:00:00Z") / 1000, now],
    ]);
    expect(parsePeriods(["7d"], [], now)).toEqual([[now - 7 * 86400, now]]);
    expect(parsePeriods(["2026-09-01"], [], now)[0]![0]).toBe(
      new Date(2026, 8, 1).getTime() / 1000,
    );
    expect(() => parsePeriods([], [], now)).toThrow("pass --since");
    expect(() => parsePeriods(["вчера"], [], now)).toThrow(
      "invalid date «вчера»",
    );
    expect(() => parsePeriods(["2026-09-05"], ["2026-09-01"], now)).toThrow(
      "the end isn't after the start",
    );
    expect(() =>
      parsePeriods(["2026-09-01"], ["2026-09-02", "2026-09-03"], now),
    ).toThrow("--until without its --since");
  });

  it("actuals period сравнивает два периода по часам, токенам и ходам, без стоимости — в GitHub не пишет", () => {
    const proj = path.join(dir, ".claude", "projects", "-repo");
    mkdirSync(proj, { recursive: true });
    const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
    const prompt = (hhmm: string, text: string) => ({
      type: "user",
      timestamp: at(hhmm),
      cwd: "/repo",
      gitBranch: "main",
      message: { role: "user", content: text },
    });
    const answer = (hhmm: string, id: string) => ({
      type: "assistant",
      timestamp: at(hhmm),
      cwd: "/repo",
      gitBranch: "main",
      message: {
        id,
        model: "claude-opus-5",
        usage: {
          input_tokens: 0,
          output_tokens: 40_000,
          cache_read_input_tokens: 2_000_000,
        },
        content: [{ type: "text", text: "ok" }],
      },
    });
    writeFileSync(
      path.join(proj, "55555555-6666-7777-8888-999999999999.jsonl"),
      jsonl([
        prompt("10:00", "вопрос"),
        answer("10:10", "msg_a"),
        prompt("10:20", "ещё"),
        prompt("11:00", "дальше"),
        answer("11:10", "msg_b"),
        answer("11:20", "msg_c"),
      ]),
    );
    const world = {
      "o/r": {
        visibility: "private",
        project: 1,
        paths: ["/repo"],
        issues: [],
        prs: [
          { number: 5, mergedAt: at("10:15") },
          { number: 6, mergedAt: at("11:15") },
          { number: 7, mergedAt: at("11:30") },
        ],
      },
    };
    const r = withFakeGh(world, [
      "period",
      "--repo",
      "o/r",
      "--since",
      at("09:00"),
      "--until",
      at("10:30"),
      "--since",
      at("10:30"),
      "--until",
      at("12:00"),
    ]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("after / before");
    expect(cells(r.stdout, "merged PRs")).toEqual([
      "merged PRs",
      "1",
      "2",
      "×2",
    ]);
    expect(cells(r.stdout, "agent hours")).toEqual([
      "agent hours (sum over sessions)",
      "0.17",
      "0.33",
      "×2",
    ]);
    expect(cells(r.stdout, "tokens, M")).toEqual([
      "tokens, M",
      "2",
      "4.1",
      "×2",
    ]);
    expect(cells(r.stdout, "turns")).toEqual(["turns", "1", "2", "×2"]);
    expect(r.stdout).not.toMatch(/\$|\bcost|\bprice|claude-opus/i);
    expect(r.writes).toEqual([]);
  });

  /** Транскрипт из записей: ход — ответ модели с вызовами инструментов [имя, команда?], без вызовов — текст. */
  const transcript = (records: unknown[]) => {
    const file = path.join(dir, "66466466-0000-4000-8000-000000000664.jsonl");
    writeFileSync(file, jsonl(records));
    return parseSessionFile(file);
  };
  const turn = (hhmm: string, id: string, calls: [string, string?][]) => ({
    type: "assistant",
    timestamp: `2026-09-01T${hhmm}:00Z`,
    cwd: "/repo",
    gitBranch: "main",
    message: {
      id,
      model: "claude-opus-5",
      usage: { input_tokens: 0, output_tokens: 40_000 },
      content: calls.length
        ? calls.map(([name, command], k) => ({
            type: "tool_use",
            id: `${id}-${k}`,
            name,
            input: command === undefined ? {} : { command },
          }))
        : [{ type: "text", text: "готово" }],
    },
  });

  it("actuals period делит ходы PR на работу, обвязку флоу, харнесс и проверки", () => {
    const s = transcript([
      {
        type: "user",
        timestamp: "2026-09-01T10:00:00Z",
        cwd: "/repo",
        gitBranch: "main",
        message: { role: "user", content: "сделай" },
      },
      turn("10:01", "m1", [["Read"]]),
      turn("10:02", "m2", [
        [
          "Bash",
          `bun --no-env-file "$HOME/.agents/skills/github/scripts/github.ts" task status 42 "В работе" --branch feat/42-x`,
        ],
      ]),
      turn("10:03", "m3", [["ToolSearch"]]),
      turn("10:04", "m4", [["Edit"]]),
      turn("10:05", "m5", [
        ["Bash", "set -o pipefail; bun run lint 2>&1 | tail -5"],
      ]),
      turn("10:06", "m6", [
        ["Bash", "cd /repo && git push -u origin feat/42-x"],
      ]),
      turn("10:07", "m7", [["Bash", "gh pr create --base main --fill"]]),
      turn("10:08", "m8", [
        ["Bash", "bash ~/.claude/skills/ci-wait/scripts/ci-wait.sh pr 77"],
      ]),
      turn("10:09", "m9", [["mcp__ccd_session__mark_chapter"]]),
      turn("10:10", "m10", [["Bash", "grep -rn export src | head"]]),
      turn("10:11", "m11", []),
    ]);
    const p = periodSummary(
      [s],
      [merged(1, "10:30"), merged(2, "11:00")],
      ts("09:30"),
      ts("12:00"),
    );
    expect(p.kinds).toEqual({ work: 4, flow: 4, harness: 2, checks: 1 });
    const lines = periodTable([p]);
    expect(cells(lines, "turns")).toEqual(["turns", "11"]);
    expect(cells(lines, "  work turns")).toEqual(["work turns", "4"]);
    expect(cells(lines, "  flow turns")).toEqual(["flow turns", "4"]);
    expect(cells(lines, "  harness turns")).toEqual(["harness turns", "2"]);
    expect(cells(lines, "  check turns")).toEqual(["check turns", "1"]);
    // на влитую PR
    expect(cells(lines, "    work turns")).toEqual(["work turns", "2"]);
    expect(cells(lines, "    flow turns")).toEqual(["flow turns", "2"]);
    expect(cells(lines, "    check turns")).toEqual(["check turns", "0.5"]);
    expect(lines.join("\n")).toContain(
      "Turn kinds: flow — the flow's scripts, gh, git, CI waits",
    );
  });

  it("ход с несколькими вызовами делится между их видами поровну", () => {
    const s = transcript([
      {
        type: "user",
        timestamp: "2026-09-01T10:00:00Z",
        cwd: "/repo",
        gitBranch: "main",
        message: { role: "user", content: "сделай" },
      },
      turn("10:01", "m1", [["Read"], ["Grep"], ["Bash", "git status"]]), // три вызова, два вида — по половине хода
      turn("10:02", "m2", [
        ["Bash", "bun test tests/x"],
        ["Bash", "gh pr checks 77"],
        ["TodoWrite"],
      ]), // три вида — по трети
    ]);
    const p = periodSummary([s], [], ts("09:30"), ts("12:00"));
    expect(p.steps).toBe(2);
    expect(p.kinds.work).toBeCloseTo(1 / 2, 9);
    expect(p.kinds.flow).toBeCloseTo(1 / 2 + 1 / 3, 9);
    expect(p.kinds.harness).toBeCloseTo(1 / 3, 9);
    expect(p.kinds.checks).toBeCloseTo(1 / 3, 9);
  });

  // ход: [время, uidx, агент]; записи до хода — результат инструмента или промпт, с ними уходит запрос модели
  const rec = (
    hms: string,
    uidx = -1,
    agent = 0,
    input = 0,
  ): Session["ev"][number] => [
    Date.parse(`2026-09-01T${hms}Z`) / 1000,
    input,
    uidx,
    agent,
  ];
  // запись кэша: cw5 — на 5 минут, cw1 — на час
  const write = (mid: string, cw5: number, cw1 = 0): unknown[] => [
    mid,
    0,
    0,
    cw5,
    cw1,
    0,
  ];

  it("actuals period считает перезапись кэша после паузы дольше TTL записи", () => {
    // кэш на 5 минут: после ожидания CI 9 минут ход пишет контекст заново; первый ход агента — не перезапись
    const five = sess(
      "s5",
      [
        rec("10:00:00", -1, 0, 1),
        rec("10:01:00", 0),
        rec("10:02:00"),
        rec("10:02:30", 1),
        rec("10:11:00"),
        rec("10:11:20", 2),
        rec("10:03:00", -1, 1),
        rec("10:04:00", 3, 1),
        rec("10:20:00", -1, 1),
        rec("10:20:10", 4, 1), // субагент — свой поток
      ].sort((a, b) => a[0] - b[0]),
      [
        write("a1", 200_000),
        write("a2", 1000),
        write("a3", 160_000),
        write("b1", 50_000),
        write("b2", 80_000),
      ],
    );
    // кэш на час: человек вернулся через 70 минут
    const hour = sess(
      "s1",
      [
        rec("10:00:00", -1, 0, 1),
        rec("10:01:00", 0),
        rec("11:11:00", -1, 0, 1),
        rec("11:11:10", 1),
      ],
      [write("c1", 0, 100_000), write("c2", 0, 100_000)],
    );
    const p = periodSummary([five, hour], [], ts("09:30"), ts("12:00"));
    expect(p.rewrites).toBe(3);
    expect(p.rewrite_tok).toBe(160_000 + 80_000 + 100_000);
    // пауза — от хода до периода: перезапись в периоде считается и тогда
    expect(periodSummary([five], [], ts("10:05"), ts("12:00")).rewrites).toBe(
      2,
    );
    const lines = periodTable([p]);
    expect(cells(lines, "cache rewrites after a pause > TTL")).toEqual([
      "cache rewrites after a pause > TTL",
      "3",
    ]);
    expect(cells(lines, "  their cache write, M")).toEqual([
      "their cache write, M",
      "0.34",
    ]);
  });

  it("запись после паузы короче TTL — не перезапись", () => {
    // 5 минут: пауза 4 минуты; час: пауза 40 минут; после паузы 9 минут ход без записи кэша — не перезапись
    const five = sess(
      "s5",
      [
        rec("10:00:00", -1, 0, 1),
        rec("10:01:00", 0),
        rec("10:04:00"),
        rec("10:04:10", 1),
        rec("10:13:00"),
        rec("10:13:10", 2),
      ],
      [write("a1", 1000), write("a2", 1000), write("a3", 0)],
    );
    const hour = sess(
      "s1",
      [
        rec("10:00:00", -1, 0, 1),
        rec("10:01:00", 0),
        rec("10:40:00", -1, 0, 1),
        rec("10:40:10", 1),
      ],
      [write("c1", 0, 100_000), write("c2", 0, 100_000)],
    );
    const p = periodSummary([five, hour], [], ts("09:30"), ts("12:00"));
    expect(p.rewrites).toBe(0);
    expect(p.rewrite_tok).toBe(0);
  });
});

/**
 * gh ходит в сеть, а сеть рвётся: таймаут соединения, обрыв, 5xx GitHub лечит повтор, поэтому вызов gh повторяется с
 * паузой (2, 5 и 15 с), прежде чем стать ошибкой. Ошибка самого запроса (404, права, валидация) от повтора не пройдёт —
 * она сразу. Новый комментарий (POST) повторяется, только если запрос не ушёл: иначе GitHub мог его принять, и повтор
 * задвоил бы «Факт». Свип с `--write` — сотни вызовов: ошибка одной задачи — строка и дальше по списку, сеть, не
 * вернувшаяся за повторы, останавливает свип; в итоге — что не записано и команда повтора (#353).
 */
describe("Сбой сети gh повторяется, ошибка запроса — нет, ошибка задачи не обрывает свип", () => {
  const TIMEOUT =
    'Post "https://api.github.com/graphql": dial tcp 140.82.121.6:443: connect: operation timed out';
  const RESET =
    'Post "https://api.github.com/graphql": read tcp 10.0.0.2:51234->140.82.121.6:443: read: connection reset by peer';
  const BAD_GATEWAY = "HTTP 502: Bad Gateway (https://api.github.com/graphql)";
  const onComments = (n: number, stderr: string) =>
    stderr.replace("graphql", `repos/o/r/issues/${n}/comments`);
  /** `actuals fact 42 --write`: комментарий «Факт» и поле «Факт, ч» закрытой #42 по её сессии. */
  const fact = (...fails: FakeFail[]) =>
    withFakeGh(factWorld(), ["fact", "42", "--repo", "o/r", "--write"], fails);
  const callsWith = (
    r: { calls: { args: string[]; stdin: string }[] },
    match: string,
  ) =>
    r.calls.filter((c) => `${c.args.join(" ")} ${c.stdin}`.includes(match))
      .length;

  it("временный сетевой сбой gh не роняет команду actuals: вызов повторяется", () => {
    const clean = fact();
    cleanup(); // свой каталог: кэш проекта первого запуска убрал бы вызовы второго
    ({ dir, cleanup } = tmpDir());
    const r = fact(
      { match: "fields(first:50)", times: 1, stderr: BAD_GATEWAY },
      {
        match: "issues/42/comments",
        times: 2,
        stderr: onComments(42, TIMEOUT),
      },
      { match: "updateProjectV2ItemFieldValue", times: 1, stderr: RESET },
    );
    expect(r.code).toBe(0);
    expect(r.comment).toStartWith("Факт: ");
    // те же вызовы, что без сбоев, и по повтору на каждый сбой
    expect(callsWith(r, "fields(first:50)")).toBe(
      callsWith(clean, "fields(first:50)") + 1,
    );
    expect(callsWith(r, "issues/42/comments")).toBe(
      callsWith(clean, "issues/42/comments") + 2,
    );
    expect(callsWith(r, "updateProjectV2ItemFieldValue")).toBe(
      callsWith(clean, "updateProjectV2ItemFieldValue") + 1,
    );
    expect(r.stderr).toContain(
      "network failure, retry in 0 s: command gh api -X…",
    );
  });

  it("ошибка запроса без сбоя сети не повторяется", () => {
    const r = fact({
      match: "issues/42/comments",
      times: 1,
      stderr:
        "HTTP 403: Resource not accessible by personal access token (https://api.github.com/repos/o/r/issues/42/comments)",
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("HTTP 403: Resource not accessible");
    expect(r.stderr).not.toContain("network failure");
    expect(callsWith(r, "issues/42/comments")).toBe(1);
  });

  it("сеть, не вернувшаяся за повторы, — ошибка «network failure» с числом повторов", () => {
    const r = fact({
      match: "updateProjectV2ItemFieldValue",
      times: -1,
      stderr: TIMEOUT,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(
      "connect: operation timed out — network failure, retries: 3",
    );
    expect(callsWith(r, "updateProjectV2ItemFieldValue")).toBe(4);
  });

  it("новый комментарий после обрыва ответа не повторяется — GitHub мог его принять", () => {
    const r = fact({
      match: "issues/42/comments",
      times: 1,
      stderr: onComments(42, RESET),
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("the request may have reached GitHub");
    expect(callsWith(r, "issues/42/comments")).toBe(1);
  });

  it("сетевой сбой при поиске доски — ошибка, а не «доски нет»: факт без полей не пишется", () => {
    const r = fact({
      match: "projectsV2(first: 20)",
      times: -1,
      stderr: TIMEOUT,
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("network failure, retries: 3");
    expect(r.comment).toBeNull();
  });

  it("ошибка записи одной задачи в свипе не обрывает свип — задача в итоге «not written»", () => {
    const r = withFakeGh(
      factWorld(),
      ["fact", "--sweep", "--repo", "o/r", "--write"],
      [
        {
          match: "issues/42/comments",
          times: -1,
          stderr:
            "HTTP 422: Validation Failed (https://api.github.com/repos/o/r/issues/42/comments)",
        },
      ],
    );
    expect(r.stdout).toContain(
      "#42: error writing: command gh api -X… exited with code 1: HTTP 422: Validation Failed",
    );
    expect(callsWith(r, "issues/43/comments")).toBe(1);
    expect(r.stdout).toContain(
      "not written: 1 — #42\nretry: actuals fact --sweep --since 90d --repo o/r --write — it skips the written ones",
    );
    expect(r.code).toBe(1);
  });

  it("сеть, не вернувшаяся за повторы, останавливает свип — непройденные тоже в «not written»", () => {
    const r = withFakeGh(
      factWorld(),
      ["fact", "--sweep", "--repo", "o/r", "--write"],
      [
        {
          match: "issues/42/comments",
          times: -1,
          stderr: onComments(42, TIMEOUT),
        },
      ],
    );
    expect(r.stdout).toContain(
      "the network didn't come back within the retries — sweep stopped, not processed: 1",
    );
    expect(callsWith(r, "issues/42/comments")).toBe(4);
    expect(callsWith(r, "issues/43/comments")).toBe(0);
    expect(r.stdout).toContain("not written: 2 — #42, #43");
    expect(r.code).toBe(1);
  });

  it("пересчёт записанных фактов называет повтор по задаче — повтор свипа пересчитал бы и записанные", () => {
    const world = factWorld({ fact: 0.5 });
    const r = withFakeGh(
      world,
      ["fact", "--sweep", "--recompute", "--repo", "o/r", "--write"],
      [
        {
          match: "issues/43/comments",
          times: -1,
          stderr: "HTTP 422: Validation Failed",
        },
      ],
    );
    expect(callsWith(r, "issues/42/comments")).toBe(1);
    expect(r.stdout).toContain(
      "not written: 1 — #43\nretry task by task, in order (a sweep would recompute the written ones too): actuals fact <N> --repo o/r --write — #43",
    );
    expect(r.code).toBe(1);
  });
});
