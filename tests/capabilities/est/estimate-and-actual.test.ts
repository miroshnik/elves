import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
  branchIssueNumber,
  branchType,
  computeFact,
  EstError,
  extractKeptLines,
  factCommentBody,
  fmtH,
  guestTranscripts,
  hashMatches,
  inRepo,
  loadPins,
  sidKey,
  mergeIntervals,
  parseMarker,
  parseSessionFile,
  parseSince,
  pinnedTranscripts,
  plural,
  resolveLinks,
  parsePeriods,
  periodSummary,
  periodTable,
  selectPeriodSessions,
  selectSessions,
  sweepOverlapWarning,
  waitKind,
} from "../../../skills/est/scripts/est.ts";
import type {
  FactRepo,
  Period,
  PR,
  Session,
} from "../../../skills/est/scripts/est.ts";
import { codeOnly } from "../../../skills/spec/scripts/harness.ts";
import locale from "../../../skills/github/scripts/locale.ts";
import { exitOf, SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import { gitRepo, tmpDir } from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const EST = fileURLToPath(
  new URL("../../../skills/est/scripts/est.ts", import.meta.url),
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

type Recorded = Map<number, Record<string, [number, number][]>>;

function stubRepo(
  sessions: Session[],
  prs: PR[],
  closingPr: Record<string, number[]> = {},
  recorded: Recorded = new Map(),
  pins = new Map<string, string>(),
): FactRepo {
  return {
    full: "o/r",
    prs: () => new Map(prs.map((p) => [p.number, p])),
    openPrs: () => ({ at: 0, items: {} }),
    closers: () => ({ oid: {}, pr: closingPr }),
    sessions: () => sessions,
    neutralBranches: () => new Set(["main"]),
    commitDiff: () => null,
    recorded: () => recorded,
    pins: () => pins,
  };
}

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
 * Факт — активные часы: записи, привязанные к задаче, и паузы между ними не длиннее gap (30 мин); общий PR на
 * несколько задач делится поровну.
 */
describe("Факт — активные часы работы над задачей по её сессиям", () => {
  it("записи на ветке задачи и субагента с подсказкой считаются, паузы ≤ gap — время и токены — с долей", () => {
    const s = parseSessionFile(claudeFixture());
    const res = computeFact(
      stubRepo([s], [pr77()]),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    // 10:00 → 10:06 сессия и 10:07 → 10:08 субагент; с 10:06 сессия ждёт ввода — вставка приложения и два промпта
    expect(res.h).toBe(0.12);
    expect(res.cov).toBe("full");
    expect(res.sessions).toBe(1);
    expect(res.prompts).toBe(3);
    expect(res.details[0]!.rules).toEqual({ branch: 7, subagent: 2 });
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
    expect(res.shared).toEqual([]);
  });

  it("общий PR на две задачи — доля ½ на записях ветки, субагент с подсказкой — целиком; в результате есть «shared»", () => {
    const s = parseSessionFile(claudeFixture());
    const res = computeFact(
      stubRepo([s], [pr77()], { "77": [43] }),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    // 6 мин ветки × ½ + 1 мин субагента = 0.067 ч; без доли — 7 мин
    expect(res.h).toBe(0.07);
    expect(res.h_raw).toBe(0.12);
    expect(res.shared).toEqual([{ unit: "PR #77", with: [43], k: 2 }]);
  });

  it("сессия на чужой ветке не привязывается — покрытие none, факт недоступен", () => {
    const foreign: Session = {
      sid: "f",
      cwd: "/repo",
      n_human: 3,
      ev: [
        [ts("12:00"), "fix/7-login", 1, "", -1],
        [ts("12:05"), "fix/7-login", 0, "", -1],
        [ts("12:06"), "fix/7-login", 1, "", -1],
        [ts("12:07"), "fix/7-login", 1, "", -1],
      ],
      prlinks: [],
      commits: [],
      first_refs: [7],
      first_urls: [],
      usage: [],
      title: "",
      title_refs: [],
      title_urls: [],
      n_subagents: 0,
      source: "claude",
      routine: false,
    };
    const pr78: PR = {
      ...pr77(),
      number: 78,
      headRefName: "fix/7-login",
      closing: [7],
      commits: [],
      body: "",
    };
    const res = computeFact(
      stubRepo([foreign], [pr77(), pr78]),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    expect(res.h).toBeNull();
    expect(res.cov).toBe("none");
    expect(res.tok).toBeNull();
  });

  it("пауза длиннее gap не входит во время", () => {
    // пауза кончается не вводом, а ответом модели — сон машины посреди вызова: не время задачи, хоть ввода и не ждали
    const s: Session = {
      sid: "g",
      cwd: "/repo",
      n_human: 3,
      ev: [
        [ts("10:00"), "feat/42-x", 1, "", -1],
        [ts("10:10"), "feat/42-x", 0, "", -1],
        [ts("12:00"), "feat/42-x", 0, "", -1],
        [ts("12:05"), "feat/42-x", 0, "", -1],
      ],
      prlinks: [],
      commits: [],
      first_refs: [42],
      first_urls: [],
      usage: [],
      title: "",
      title_refs: [],
      title_urls: [],
      n_subagents: 0,
      source: "claude",
      routine: false,
    };
    const res = computeFact(stubRepo([s], []), 42, [], [], 30);
    expect(res.h).toBe(0.25); // 10 + 5 минут, без двух часов паузы
    expect(res.wall).toBe(2.1);
  });

  // из нескольких номеров первого промпта не видно, чья это работа (#594)
  it("первый промпт с несколькими `#N` — сессия по промпту не связана ни с одной задачей", () => {
    const session = (refs: number[]): Session => ({
      sid: "m",
      cwd: "/repo",
      n_human: 1,
      ev: [
        [ts("10:00"), "claude/export-x", 1, "", -1],
        [ts("10:06"), "claude/export-x", 0, "", -1],
        [ts("10:12"), "claude/export-x", 0, "", -1],
      ],
      prlinks: [],
      commits: [],
      first_refs: refs,
      first_urls: [],
      usage: [],
      title: "",
      title_refs: [],
      title_urls: [],
      n_subagents: 0,
      source: "claude",
      routine: false,
    });
    expect(computeFact(stubRepo([session([42])], []), 42, [], []).h).toBe(0.2);
    for (const n of [40, 41, 42, 43])
      expect(
        computeFact(stubRepo([session([40, 41, 42, 43])], []), n, [], []).h,
      ).toBeNull();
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
  const fact = (s: Session) => computeFact(stubRepo([s], []), 42, [], []);
  const WAIT_CI = "bash .agents/skills/ci-wait/scripts/wait-ci.sh";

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
        call(5, "tu1", `${WAIT_CI} pr 77 --timeout 3600`),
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
    const res = fact(session(dispatcher, [worker]));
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
        call(9, "tu2", `${WAIT_CI} pr 77`),
        result(13, "tu2", "RESULT: PASS"),
        call(14, "tu3", `${WAIT_CI} merged 77`),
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

  it("вид ожидания — по команде: wait-ci, gh pr checks --watch, проверки и команда под slot; текст heredoc и чтение файлов — не ожидание", () => {
    const kinds: [string, number][] = [
      [`${WAIT_CI} pr 77 --timeout 540 2>&1 | tail -3`, 1],
      [`GH_REPO=o/r ${WAIT_CI} status 0123abc --context Vercel`, 1],
      [`${WAIT_CI} run 1234567`, 1],
      ["gh pr checks 77 --watch --interval 30", 1],
      [`${WAIT_CI} merged 77`, 2],
      [`${WAIT_CI} issue 61 --timeout 7200`, 2],
      [
        "set -o pipefail; bun run lint 2>&1 | tail -1 && bun run typecheck && bun run test:slow",
        3,
      ],
      ["bun --filter web test tests/x.test.ts", 3],
      ["bunx tsc --noEmit 2>&1 | head", 3],
      ["bun --no-env-file skills/slot/scripts/slot.ts 'bun run spec:doc'", 3],
      [". .agents/skills/slot/scripts/slot.sh && bun test", 3],
      ["bun test tests/capabilities/est", 3],
      [
        "cat > skills/ci-wait/SKILL.md <<'EOF'\nwait-ci.sh pr <N>\nbun run test\nEOF",
        0,
      ],
      ["head -60 skills/slot/scripts/slot.ts; cat eslint.config.js", 0],
      ['git commit -m "test: экспорт"', 0],
    ];
    expect(kinds.map(([cmd]) => waitKind(cmd))).toEqual(
      kinds.map(([, k]) => k),
    );
  });

  it("ожидание фоновой команды ci-wait до уведомления сессии — ожидание CI", () => {
    const note =
      "<task-notification>\n<task-id>bci1</task-id>\n<tool-use-id>tu1</tool-use-id>\n<output-file>/nonexistent/bci1.output</output-file>\n<status>completed</status>\n<summary>Background command completed (exit code 0)</summary>\n</task-notification>";
    const res = fact(
      session([
        human(0, "#42 дождись CI"),
        call(1, "tu1", `${WAIT_CI} pr 77 --timeout 3600`, {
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
      stubRepo([parseSessionFile(file)], [pr77()]),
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
    // ветка субагента — worktree без номера задачи: без подсказки его записи ни ветке, ни окнам не достаются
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
      stubRepo([parseSessionFile(file)], [pr77()]),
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
 * Ветка записи субагента в своём worktree — ветка этого worktree: Claude Code пишет в gitBranch ветку чужого чекаута.
 * Записи самой сессии он же пишет с веткой worktree исполнителя — такая ветка у записи в каталоге сессии нейтральна:
 * иначе время диспетчера уходило задаче исполнителя (#501). Свой worktree субагента — отдельный чекаут: коммит в его
 * выводе и PR с его ветки, который приложение привязало к сессии, — якоря только записей этого worktree, а листинг в
 * каталоге сессии — якорь только по коммиту, сделанному в каталоге сессии (#508).
 */
describe("Параллельные субагенты сессии считаются каждый по своим записям", () => {
  const SID = "44444444-5555-6666-7777-888888888888";
  const at = (min: number, sec = 0) => ts("10:00") + min * 60 + sec;
  const iso = (min: number, sec = 0) =>
    new Date(at(min, sec) * 1000).toISOString();
  const session = (ev: Session["ev"]): Session => ({
    sid: SID,
    cwd: "/repo",
    n_human: 1,
    ev,
    prlinks: [],
    commits: [],
    first_refs: [],
    first_urls: [],
    usage: [],
    title: "",
    title_refs: [],
    title_urls: [],
    n_subagents: 2,
    source: "claude",
    routine: false,
  });

  it("субагенты сессии работают параллельно — интервалы каждого считаются по его собственным записям, а не по соседним в общем потоке сессии", () => {
    // исполнители #42 и #43 пишут раз в две минуты со сдвигом на минуту, диспетчер — между ними
    const ev: Session["ev"] = [];
    for (let m = 0; m <= 20; m += 2) ev.push([at(m), "", 0, "42", -1, 1]);
    for (let m = 1; m <= 19; m += 2) ev.push([at(m), "", 0, "43", -1, 2]);
    for (let m = 0; m <= 20; m += 4) ev.push([at(m, 30), "", 0, "", -1, 0]);
    ev.sort((a, b) => a[0] - b[0]);
    const f42 = computeFact(stubRepo([session(ev)], []), 42, [], []);
    const f43 = computeFact(stubRepo([session(ev)], []), 43, [], []);
    expect(f42.h).toBe(0.33); // 10:00 → 10:20
    expect(f43.h).toBe(0.3); // 10:01 → 10:19
    expect(f42.details[0]!.hours).toBe(0.33);
    // вся сессия — одной задаче (закрепление): параллельные интервалы агентов считаются один раз — и в сессии, и в итоге
    const pinned = computeFact(
      stubRepo([session(ev)], [], {}, new Map(), new Map([[SID, "o/r#42"]])),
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
    const res = computeFact(stubRepo([dispatcher()], []), 42, [], []);
    expect(res.h).toBe(0.7); // 10:01 → 10:43: все паузы исполнителя не длиннее gap
    expect(res.details[0]!.hours).toBe(0.7);
    expect(res.details[0]!.rules).toEqual({ subagent: MINE.length });
  });

  it("факты параллельных исполнителей одной сессии не пересекаются: интервалы в маркере — по агенту сессии", () => {
    const s = dispatcher();
    const f43 = computeFact(stubRepo([s], []), 43, [], []);
    expect(Object.keys(f43.iv!)).toEqual(["44444444:agent-2"]);
    const f42 = computeFact(
      stubRepo([s], [], {}, new Map([[43, f43.iv!]])),
      42,
      [],
      [],
    );
    expect(f42.h).toBe(0.7);
    expect(f42.overlap).toEqual([]);
    // время того же исполнителя в чужом факте — двойной счёт: пересечение названо
    const twice = computeFact(
      stubRepo(
        [s],
        [],
        {},
        new Map([[7, { "44444444:agent-1": [[at(0), at(50)]] }]]),
      ),
      42,
      [],
      [],
    );
    expect(twice.overlap).toEqual([{ issue: 7, h: 0.7 }]);
  });

  it("ветка записи субагента в worktree — ветка его worktree, а не gitBranch записи", () => {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    const { git, commit } = gitRepo(repo);
    commit({ "a.txt": "a\n" });
    const wt = path.join(repo, ".claude", "worktrees", "agent-1");
    git("worktree", "add", "-q", "-b", "fix/42-export", wt);
    const file = path.join(dir, SID + ".jsonl");
    const rec = (
      type: string,
      min: number,
      cwd: string,
      branch: string,
      content: string,
    ) => ({
      type,
      timestamp: iso(min),
      cwd,
      gitBranch: branch,
      message: { role: type, content },
    });
    writeFileSync(
      file,
      jsonl([
        {
          ...rec("user", 0, repo, "main", "посмотри тесты"),
          origin: { kind: "human" },
        },
        rec("assistant", 1, repo, "main", "запускаю субагентов"),
      ]),
    );
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    // задание без номера задачи: привязка записей — только по ветке; gitBranch — ветка чужой задачи
    const sub = (cwd: string) =>
      jsonl([
        rec("user", 2, cwd, "docs/7-other", "проверь тесты"),
        rec("assistant", 3, cwd, "docs/7-other", "ok"),
        rec("assistant", 5, cwd, "docs/7-other", "готово"),
      ]);
    writeFileSync(path.join(dir, SID, "subagents", "agent-1.jsonl"), sub(wt));
    writeFileSync(
      path.join(dir, SID, "subagents", "agent-2.jsonl"),
      sub(path.join(repo, ".claude", "worktrees", "agent-2")),
    ); // worktree уже убран
    const s = parseSessionFile(file);
    const branchesOf = (agent: number) => [
      ...new Set(s.ev.filter((e) => (e[5] ?? 0) === agent).map((e) => e[1])),
    ];
    expect(branchesOf(0)).toEqual(["main"]);
    expect(branchesOf(1)).toEqual(["fix/42-export"]);
    expect(branchesOf(2)).toEqual([""]); // ветки нет — нейтральная, а не чужая
    const f42 = computeFact(stubRepo([s], []), 42, [], []);
    expect(f42.h).toBe(0.05); // 10:02 → 10:05 субагента в worktree задачи
    expect(f42.details[0]!.branches).toEqual({ "fix/42-export": 0.05 });
    expect(computeFact(stubRepo([s], []), 7, [], []).h).toBeNull();
  });

  /** Сессия в repo и её субагенты: agent-1 — в живом worktree на ветке задачи, agent-2 — в уже убранном. */
  function withWorktrees(
    top: (repo: string) => unknown[],
    subs: (repo: string, wt: string, gone: string) => unknown[][],
  ): Session {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    const { git, commit } = gitRepo(repo);
    commit({ "a.txt": "a\n" });
    const wt = path.join(repo, ".claude", "worktrees", "agent-1");
    git("worktree", "add", "-q", "-b", "fix/42-export", wt);
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(file, jsonl(top(repo)));
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    for (const [k, recs] of subs(
      repo,
      wt,
      path.join(repo, ".claude", "worktrees", "agent-2"),
    ).entries())
      writeFileSync(
        path.join(dir, SID, "subagents", `agent-${k + 1}.jsonl`),
        jsonl(recs),
      );
    return parseSessionFile(file);
  }
  const rec = (
    type: string,
    min: number,
    cwd: string,
    branch: string,
    content: unknown,
  ) => ({
    type,
    timestamp: iso(min),
    cwd,
    gitBranch: branch,
    message: { role: type, content },
  });

  it("запись сессии с gitBranch ветки worktree её субагента не привязывается к задаче этой ветки", () => {
    const s = withWorktrees(
      (repo) => [
        {
          ...rec(
            "user",
            0,
            repo,
            "claude/dispatcher",
            "сделай все задачи эпика #40",
          ),
          origin: { kind: "human" },
        },
        // gitBranch записей диспетчера — ветки worktree его исполнителей: живого и уже убранного
        rec("assistant", 4, repo, "fix/42-export", "жду исполнителей"),
        rec("assistant", 6, repo, "docs/43-other", "жду исполнителей"),
        rec("assistant", 8, repo, "claude/dispatcher", "жду исполнителей"),
      ],
      (repo, wt, gone) => [
        [
          rec(
            "user",
            1,
            wt,
            "claude/dispatcher",
            "Задача #42 в o/r: ты исполнитель",
          ),
          rec("assistant", 3, wt, "claude/dispatcher", "ok"),
          rec("assistant", 5, wt, "docs/43-other", "ok"),
        ],
        [
          rec(
            "user",
            2,
            gone,
            "fix/42-export",
            "Задача #43 в o/r: ты исполнитель",
          ),
          rec("assistant", 3, gone, "fix/42-export", [
            {
              type: "tool_use",
              id: "tu1",
              input: {
                command: "bun github.ts task status 43 --branch docs/43-other",
              },
            },
          ]),
          // ветку своего worktree исполнитель назвал в своём выводе — от убранного worktree остался только он
          {
            ...rec("user", 3, gone, "fix/42-export", [
              {
                type: "tool_result",
                tool_use_id: "tu1",
                content: "+ branch worktree-agent-2 → docs/43-other",
              },
            ]),
            toolUseResult: {
              stdout: "+ branch worktree-agent-2 → docs/43-other",
              stderr: "",
            },
          },
          rec("assistant", 7, gone, "fix/42-export", "ok"),
          // продолжен после того, как его worktree убран: пишет в каталоге сессии с gitBranch соседнего исполнителя
          rec("assistant", 9, repo, "fix/42-export", "ok"),
        ],
      ],
    );
    const branchesOf = (agent: number) => [
      ...new Set(s.ev.filter((e) => (e[5] ?? 0) === agent).map((e) => e[1])),
    ];
    expect(branchesOf(0)).toEqual(["claude/dispatcher", ""]);
    expect(branchesOf(2)).toEqual([""]);
    const f42 = computeFact(stubRepo([s], []), 42, [], []);
    expect(f42.details[0]!.rules).toEqual({ subagent: 3 });
    expect(f42.details[0]!.branches).toEqual({ "fix/42-export": 0.07 }); // 10:01 → 10:05 исполнителя в своём worktree
    const f43 = computeFact(stubRepo([s], []), 43, [], []);
    expect(f43.details[0]!.rules).toEqual({ subagent: 5 });
  });

  it("без перегиба: ветка самой сессии остаётся её веткой, хотя тот же gitBranch пишут и записи её субагента в worktree", () => {
    const s = withWorktrees(
      (repo) => [
        {
          ...rec("user", 0, repo, "feat/41-import", "#41 сделай импорт"),
          origin: { kind: "human" },
        },
        rec("assistant", 2, repo, "feat/41-import", "запускаю субагента"),
        rec("assistant", 6, repo, "feat/41-import", "готово"),
      ],
      (_repo, wt) => [
        [
          rec("user", 1, wt, "feat/41-import", "Задача #41: проверь тесты"),
          rec("assistant", 4, wt, "feat/41-import", "ok"),
        ],
      ],
    );
    expect([...new Set(s.ev.filter((e) => !e[5]).map((e) => e[1]))]).toEqual([
      "feat/41-import",
    ]);
    expect(
      computeFact(stubRepo([s], []), 41, [], []).details[0]!.rules,
    ).toEqual({ branch: 3, subagent: 2 });
  });

  const bash = (
    min: number,
    cwd: string,
    branch: string,
    id: string,
    command: string,
    out: string,
  ) => [
    rec("assistant", min, cwd, branch, [
      { type: "tool_use", id, input: { command } },
    ]),
    rec("user", min, cwd, branch, [
      { type: "tool_result", tool_use_id: id, content: out },
    ]),
  ];
  const OID42 = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
  const pr42 = (): PR => ({
    ...pr77(),
    headRefName: "fix/42-export",
    commits: [{ oid: OID42, at: at(5) }],
  });
  const pr43 = (): PR => ({
    ...pr77(),
    number: 78,
    headRefName: "docs/43-other",
    closing: [43],
    body: "Closes #43",
    commits: [{ oid: "b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1", at: at(9) }],
  });
  const ours = (p: PR) => [{ ...p, why: "closed the issue" }];
  // gitBranch записей диспетчера — ветка worktree исполнителя #42: такие записи без ветки
  const waiting = (repo: string, mins: number[]) =>
    mins.map((m) =>
      rec("assistant", m, repo, "fix/42-export", "жду исполнителей"),
    );
  const dispatcherTop = (repo: string, extra: unknown[] = []) => [
    {
      ...rec(
        "user",
        0,
        repo,
        "claude/dispatcher",
        "сделай все задачи эпика #40",
      ),
      origin: { kind: "human" },
    },
    ...waiting(repo, [2, 4, 6, 8]),
    ...extra,
  ];
  const executor42 = (wt: string, extra: unknown[] = []) => [
    rec("user", 1, wt, "claude/dispatcher", "Задача #42 в o/r: ты исполнитель"),
    rec("assistant", 3, wt, "claude/dispatcher", "работаю"),
    ...bash(
      5,
      wt,
      "claude/dispatcher",
      "c42",
      'git commit -m "fix: экспорт"',
      "[fix/42-export a1b2c3d] fix: экспорт",
    ),
    ...extra,
  ];

  it("коммит субагента в своём worktree не привязывает соседние по времени записи сессии к задаче этого коммита", () => {
    const s = withWorktrees(
      (repo) =>
        dispatcherTop(repo, [
          rec("assistant", 8, repo, "claude/dispatcher", "жду исполнителей"),
        ]),
      (repo, wt, wt2) => {
        gitRepo(repo, { init: false }).git(
          "worktree",
          "add",
          "-q",
          "-b",
          "worktree-agent-2",
          wt2,
        );
        return [
          executor42(wt),
          // субагент без задачи в задании: его время дают окна его коммитов — на ветке его worktree
          [
            rec("user", 6, wt2, "fix/42-export", "проверь тесты и закоммить"),
            rec("assistant", 7, wt2, "fix/42-export", "работаю"),
            ...bash(
              9,
              wt2,
              "fix/42-export",
              "c43",
              'git commit -m "docs: другое"',
              "[docs/43-other b2c3d4e] docs: другое",
            ),
          ],
        ];
      },
    );
    const repo = stubRepo([s], [pr42(), pr43()]);
    const f42 = computeFact(repo, 42, ours(pr42()), []);
    expect(f42.details[0]!.rules).toEqual({ subagent: 4 }); // записи диспетчера 10:02 и 10:04 — не в окне коммита исполнителя
    expect(Object.keys(f42.iv!)).toEqual(["44444444:agent-1"]);
    const f43 = computeFact(repo, 43, ours(pr43()), []);
    expect(f43.details[0]!.rules).toEqual({ anchor: 4 }); // 10:06–10:09 субагента; диспетчер в 10:06 и 10:08 — нет
    expect(Object.keys(f43.iv!)).toEqual(["44444444:agent-2"]);
    expect(f43.h).toBe(0.05);
  });

  it("хеш в листинге из каталога сессии не якорь, если коммит сделал субагент в своём worktree", () => {
    const s = withWorktrees(
      // диспетчер смотрит на соседей: в листинге — коммит исполнителя
      (repo) =>
        dispatcherTop(
          repo,
          bash(
            6,
            repo,
            "fix/42-export",
            "l0",
            "git worktree list",
            `${repo}  0a0b0c0 [claude/dispatcher]\n${repo}/.claude/worktrees/agent-1  a1b2c3d [fix/42-export]`,
          ),
        ),
      // листинг в том же worktree — якорь по его коммиту
      (_repo, wt) => [
        executor42(
          wt,
          bash(
            7,
            wt,
            "claude/dispatcher",
            "l1",
            "git log --oneline -1",
            "a1b2c3d fix: экспорт",
          ),
        ),
      ],
    );
    expect(s.commits).toEqual([
      [at(5), "a1b2c3d", 1],
      [at(7), "a1b2c3d", 1],
    ]);
    expect(
      computeFact(stubRepo([s], [pr42()]), 42, ours(pr42()), []).details[0]!
        .rules,
    ).toEqual({ subagent: 6 });
  });

  it("PR с ветки worktree субагента, привязанный к сессии, не привязывает соседние по времени записи сессии к своей задаче", () => {
    const link = (min: number, pr: number) => ({
      type: "pr-link",
      timestamp: iso(min),
      prNumber: pr,
      prRepository: "o/r",
    });
    const s = withWorktrees(
      // приложение привязывает к диспетчеру PR, которые исполнители открыли со своих веток
      (repo) => [
        ...dispatcherTop(repo).slice(0, 3),
        link(5, 77),
        rec("assistant", 6, repo, "docs/43-other", "жду"),
        rec("assistant", 8, repo, "docs/43-other", "жду"),
        link(9, 78),
        rec("assistant", 10, repo, "docs/43-other", "жду"),
      ],
      (_repo, wt, gone) => [
        [
          rec(
            "user",
            1,
            wt,
            "claude/dispatcher",
            "Задача #42 в o/r: ты исполнитель",
          ),
          rec("assistant", 3, wt, "claude/dispatcher", "ok"),
          rec("assistant", 5, wt, "claude/dispatcher", "ok"),
          rec("assistant", 7, wt, "claude/dispatcher", "ok"),
        ],
        [
          rec(
            "user",
            2,
            gone,
            "fix/42-export",
            "Задача #43 в o/r: ты исполнитель",
          ),
          // ветку своего уже убранного worktree исполнитель назвал в своём выводе
          ...bash(
            3,
            gone,
            "fix/42-export",
            "st",
            "bun github.ts task status 43 --branch docs/43-other",
            "+ branch worktree-agent-2 → docs/43-other",
          ),
          rec("assistant", 7, gone, "fix/42-export", "ok"),
          rec("assistant", 9, gone, "fix/42-export", "ok"),
        ],
      ],
    );
    expect(s.wt_branches).toEqual([["fix/42-export"], ["docs/43-other"]]);
    const repo = stubRepo([s], [pr42(), pr43()]);
    expect(computeFact(repo, 42, ours(pr42()), []).details[0]!.rules).toEqual({
      subagent: 4,
    });
    expect(computeFact(repo, 43, ours(pr43()), []).details[0]!.rules).toEqual({
      subagent: 5,
    });
  });

  it("без перегиба: окно PR с ветки worktree субагента — записи этого worktree до PR и после него, пока ветка та же", () => {
    // субагент без задачи в задании в уже убранном worktree (записи без ветки) и диспетчер на своей ветке вперемежку
    const sub = (min: number) => [at(min), "", 0, "", -1, 1, 1];
    const top = (min: number, human = 0) => [
      at(min),
      "claude/dispatcher",
      human,
      "",
      -1,
      0,
    ];
    const s: Session = {
      ...session([top(0, 1), sub(1), sub(3), top(4), sub(6), top(7), sub(8)]),
      prlinks: [[at(5), 77, "o/r"]],
      wt_branches: [["fix/42-export"]],
    };
    const res = computeFact(stubRepo([s], [pr42()]), 42, ours(pr42()), []);
    expect(res.details[0]!.rules).toEqual({ anchor: 4 }); // 10:01–10:08 субагента, хвост после PR — тоже; диспетчер — нет
    expect(Object.keys(res.iv!)).toEqual(["44444444:1"]);
  });
});

/**
 * Одна сессия может вести несколько задач подряд: её переименовывают под каждую следующую. Записи на ветке без
 * номера задачи (её назвал инструмент worktree) достаются задаче из названия сессии на момент записи: первое
 * название действует с начала сессии, каждое следующее — с переименования. Одна запись — одной задаче.
 */
describe("Сессия, которая ведёт задачи подряд, делит время между ними", () => {
  const SID = "33333333-4444-5555-6666-777777777777";
  const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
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
  // так пишет переименование Claude Code: без времени — оно берётся у следующей записи
  const rename = (customTitle: string) => ({
    type: "custom-title",
    customTitle,
    sessionId: SID,
  });
  const prLink = (hhmm: string, prNumber: number) => ({
    type: "pr-link",
    timestamp: at(hhmm),
    prNumber,
  });
  const WT = "claude/festive-kilby-1a2b3c"; // ветка worktree без номера задачи

  function session(): Session {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        rename("#41 Экспорт"),
        prompt("10:00", WT, "сделай #41, потом #42 и #43"),
        work("10:06", WT),
        work("10:12", WT),
        rename("#42 Импорт"),
        prompt("10:18", WT, "теперь импорт"),
        work("10:24", WT),
        work("10:30", "fix/41-export"),
        work("10:33", "fix/41-export"),
        prLink("10:36", 101),
        work("10:36", "fix/42-import"),
        work("10:42", "fix/42-import"),
        prLink("10:48", 102),
        work("10:48", "fix/42-import"),
        rename("#43 Отчёт"),
        prompt("10:54", "fix/43-report", "теперь отчёт"),
        work("11:00", "fix/43-report"),
        prLink("11:06", 103),
        work("11:06", "fix/43-report"),
      ]),
    );
    return parseSessionFile(file);
  }
  const pr = (number: number, headRefName: string, issue: number): PR => ({
    ...pr77(),
    number,
    headRefName,
    closing: [issue],
    commits: [],
    body: `Closes #${issue}`,
  });
  const prs = [
    pr(101, "fix/41-export", 41),
    pr(102, "fix/42-import", 42),
    pr(103, "fix/43-report", 43),
  ];
  const fact = (s: Session, n: number, recorded?: Recorded) =>
    computeFact(
      stubRepo([s], prs, {}, recorded),
      n,
      [{ ...prs.find((p) => p.closing[0] === n)!, why: "closed the issue" }],
      [],
    );

  it("записи безномерной ветки достаются задаче из названия на момент записи, а не из последнего; ни одна не засчитана двум задачам", () => {
    const s = session();
    const [f41, f42, f43] = [fact(s, 41), fact(s, 42), fact(s, 43)] as const;
    expect(f41.h).toBe(0.25); // 10:00–10:12 на ветке worktree под «#41» + 10:30–10:33 на своей ветке
    expect(f41.details[0]!.rules).toEqual({ title: 3, branch: 2 });
    expect(f42.h).toBe(0.3); // 10:18–10:24 на ветке worktree под «#42» + 10:36–10:48 на своей ветке
    expect(f42.details[0]!.rules).toEqual({ title: 2, branch: 3 });
    expect(f43.h).toBe(0.2); // только своя ветка: под «#43» на ветке worktree уже не работали
    expect(f43.details[0]!.rules).toEqual({ branch: 3 });
    const all = [f41, f42, f43].flatMap((f) => f.intervals);
    const len = (iv: [number, number][]) =>
      iv.reduce((a, [x, y]) => a + y - x, 0);
    expect(len(mergeIntervals(all))).toBe(len(all));
  });

  // Claude Code повторяет pr-link привязанного к сессии PR и после мержа — это статус приложения, не работа над PR
  it("pr-link смёрженного PR прошлой задачи, повторённый после мержа, не обрывает время следующей задачи", () => {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        rename("#41 Экспорт"),
        prompt("10:00", "fix/41-export", "сделай #41"),
        work("10:06", "fix/41-export"),
        prLink("10:10", 101),
        work("10:12", "fix/41-export"),
        rename("#44 Исследование"),
        prompt("10:18", "HEAD", "теперь #44"),
        prLink("10:20", 101),
        work("10:24", "HEAD"),
        prLink("10:26", 101),
        work("10:30", "HEAD"),
      ]),
    );
    const merged = { ...prs[0]!, mergedAt: ts("10:14") };
    const f44 = computeFact(
      stubRepo([parseSessionFile(file)], [merged]),
      44,
      [],
      [],
    );
    expect(f44.h).toBe(0.2); // 10:18–10:30 под «#44»
    expect(f44.details[0]!.rules).toEqual({ title: 3 }); // промпт и две записи работы; pr-link — не запись работы
  });

  it("окно своего PR не тянется назад через переименование: записи на HEAD под прошлым названием остаются прошлой задаче", () => {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(
      file,
      jsonl([
        rename("#41 Экспорт"),
        prompt("10:00", "HEAD", "сделай #41"),
        work("10:06", "HEAD"),
        work("10:12", "HEAD"),
        rename("#45 Отчёт"),
        prompt("10:18", "HEAD", "теперь #45"),
        work("10:24", "fix/45-report"),
        prLink("10:30", 105),
        work("10:30", "fix/45-report"),
      ]),
    );
    const p105 = pr(105, "fix/45-report", 45);
    const f45 = computeFact(
      stubRepo([parseSessionFile(file)], [p105]),
      45,
      [{ ...p105, why: "closed the issue" }],
      [],
    );
    expect(f45.h).toBe(0.2); // 10:18–10:30; 10:00–10:12 — время #41
  });

  it("маркер факта хранит интервалы по сессиям — по ним следующий расчёт видит, что уже засчитано", () => {
    const body = factCommentBody(fact(session(), 42), [], 0);
    expect(parseMarker(body, "fact").iv).toEqual({
      "33333333": [
        [ts("10:18"), ts("10:24")],
        [ts("10:36"), ts("10:48")],
      ],
    });
  });

  it("запись, уже засчитанная в записанном факте другой задачи той же сессии, по названию повторно не засчитывается — комментарий называет ту задачу", () => {
    // факт #42 записан до исправления и забрал записи 10:00–10:12, сделанные под «#41»
    const recorded: Recorded = new Map([
      [42, { "33333333": [[ts("10:00"), ts("10:12")]] }],
    ]);
    const f41 = fact(session(), 41, recorded);
    expect(f41.h).toBe(0.05); // осталась своя ветка, 10:30–10:33
    expect(f41.taken).toEqual([{ issue: 42, h: 0.2 }]);
    expect(factCommentBody(f41, [], 0)).toContain(
      "Не засчитано повторно: 0.2 ч уже в факте #42.",
    );
  });

  it("повтор той же записи названия не начинает новый период — переход на другую ветку без номера по-прежнему закрывает окно", () => {
    // Claude Code повторяет запись custom-title по ходу сессии, не только при переименовании
    const file = path.join(dir, SID + ".jsonl");
    const OTHER = "claude/brave-noether-9z8y7x";
    writeFileSync(
      file,
      jsonl([
        rename("#41 Экспорт"),
        prompt("10:00", WT, "сделай #41"),
        work("10:06", WT),
        rename("#41 Экспорт"),
        work("10:12", WT),
        work("10:18", OTHER),
        rename("#41 Экспорт"),
        work("10:24", OTHER),
        work("10:30", OTHER),
      ]),
    );
    const f41 = fact(parseSessionFile(file), 41);
    expect(f41.h).toBe(0.3); // 10:00–10:18: окно закрыла первая запись на другой ветке
  });

  it("запись на своей ветке остаётся своей и при пересечении с записанным фактом другой задачи — только предупреждение", () => {
    const recorded: Recorded = new Map([
      [43, { "33333333": [[ts("10:30"), ts("10:33")]] }],
    ]);
    const f41 = fact(session(), 41, recorded);
    expect(f41.h).toBe(0.25);
    expect(f41.overlap).toEqual([{ issue: 43, h: 0.05 }]);
    expect(factCommentBody(f41, [], 0)).toContain(
      "Пересечение с фактом #43: 0.05 ч — пересчитать #43.",
    );
  });
});

/**
 * `est fact --sweep` сверяет сумму часов задач с объединением их интервалов. Параллельные сессии законно идут
 * одновременно, поэтому объединение — внутри сессии (ключ — как `iv` в маркере «Факт»), а не по всем интервалам
 * подряд: иначе фан-аут в параллельные сессии давал бы ложный «двойной счёт» в каждом свипе.
 */
describe("Свип ищет двойной счёт внутри сессии, а не между параллельными сессиями", () => {
  const iv = (a: string, b: string): [number, number][] => [[ts(a), ts(b)]];
  type Counted = Parameters<typeof sweepOverlapWarning>[0];

  it("свип не предупреждает о двойном счёте, когда пересекаются интервалы разных сессий", () => {
    const facts: Counted = [
      { h: 1, iv: { aaaaaaaa: iv("10:00", "11:00") } },
      { h: 1, iv: { bbbbbbbb: iv("10:00", "11:00") } },
    ];
    expect(sweepOverlapWarning(facts)).toBeNull();
  });

  it("свип предупреждает о двойном счёте, когда интервалы одной сессии вошли в факты двух задач", () => {
    const facts: Counted = [
      { h: 1, iv: { aaaaaaaa: iv("10:00", "11:00") } },
      {
        h: 1,
        iv: { aaaaaaaa: iv("10:30", "11:00"), bbbbbbbb: iv("12:00", "12:30") },
      },
    ];
    expect(sweepOverlapWarning(facts)).toBe(
      "WARNING: intervals of one session in the actuals of different tasks: sum 2 h against the union by session 1.5 h — double counting ≈ 0.5 h",
    );
  });
});

/**
 * `github task status` «В работе» закрепляет задачу за сессией: файл `<каталог конфигурации>/sessions/<id сессии>` со
 * строкой `owner/repo#N`. Это прямой факт «сессия вела эту задачу» — сильнее признаков в транскрипте (хешей, веток,
 * `#N` в названии и первом промпте), на которых привязка ошибалась. Сессия без закрепления (до него, сессия эпика)
 * привязывается признаками, как раньше.
 */
describe("Закреплённая сессия целиком — задаче из закрепления, признаки — запасной путь для сессий без него", () => {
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
  const FOREIGN = "b1b2b3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0";
  const pr78: PR = {
    ...pr77(),
    number: 78,
    headRefName: B7,
    closing: [7],
    body: "Closes #7",
    commits: [{ oid: FOREIGN, at: ts("10:05") }],
  };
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
  const fact = (
    s: Session,
    n: number,
    pins?: Map<string, string>,
    recorded?: Recorded,
  ) =>
    computeFact(
      stubRepo([s], [pr78], {}, recorded, pins),
      n,
      n === 7 ? [{ ...pr78, why: "closed the issue" }] : [],
      [],
    );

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
    const f42 = computeFact(
      stubRepo([s], [], {}, new Map(), pinTo("o/r#42")),
      42,
      [],
      [],
    );
    expect(f42.h).toBe(0.67); // 10:00–10:40 — без исполнителя
    expect(f42.agents).toBe(0);
    const f51 = computeFact(
      stubRepo([s], [], {}, new Map(), pinTo("o/r#42")),
      51,
      [],
      [],
    );
    expect(f51.h).toBe(0.33); // 10:05–10:25
    expect(f51.agents).toBe(1);
    expect(f51.details[0]!.rules).toEqual({ subagent: 3 });
    // задача, которой в сессии нет ни исполнителя, ни закрепления, — не её
    expect(
      computeFact(stubRepo([s], [], {}, new Map(), pinTo("o/r#42")), 60, [], [])
        .cov,
    ).toBe("none");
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
    expect(
      computeFact(stubRepo([s], [], {}, new Map(), pinTo("o/r#42")), 43, [], [])
        .cov,
    ).toBe("none");
    expect(
      computeFact(stubRepo([s], [], {}, new Map(), pinTo("O/R#42")), 42, [], [])
        .h,
    ).toBe(0.33); // регистр owner/repo не важен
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
    const res = computeFact(
      stubRepo(
        [parseSessionFile(file)],
        [pr77()],
        {},
        new Map(),
        pinTo("o/x#42"),
      ),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );
    expect(res.cov).toBe("none");
  });

  it("сессия без файла закрепления привязывается признаками, как раньше", () => {
    const f7 = fact(session(), 7);
    expect(f7.h).toBe(0.33);
    expect(f7.details[0]!.rules.закрепление).toBeUndefined();
    expect(f7.cov).toBe("full");
    expect(fact(session(), 42).cov).toBe("none");
  });

  it("время закреплённой сессии, записанное признаками в факт другой задачи, остаётся ей — пересечение велит пересчитать тот факт", () => {
    const recorded: Recorded = new Map([
      [7, { [sidKey(SID)]: [[ts("10:00"), ts("10:20")]] }],
    ]);
    const f42 = fact(session(), 42, pinTo("o/r#42"), recorded);
    expect(f42.h).toBe(0.33);
    expect(f42.taken).toEqual([]);
    expect(f42.overlap).toEqual([{ issue: 7, h: 0.33 }]);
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
      pinnedTranscripts("o/r", pins, projects).map((f) =>
        path.relative(projects, f),
      ),
    ).toEqual([`-Users-u-elsewhere/${SID}.jsonl`]);
  });

  it("закреплённая сессия не отбрасывается как рутина и вне каталогов репозитория; незакреплённая рутина — отбрасывается", () => {
    const routine = (sid: string): Session => ({
      sid,
      cwd: "/elsewhere",
      n_human: 1,
      ev: [
        [ts("10:00"), "HEAD", 1, "", -1],
        [ts("10:10"), "HEAD", 0, "", -1],
      ],
      prlinks: [],
      commits: [],
      first_refs: [],
      first_urls: [],
      usage: [],
      title: "",
      title_refs: [],
      title_urls: [],
      n_subagents: 0,
      source: "claude",
      routine: true,
    });
    const parsed = { "/p/a.jsonl": routine("a"), "/p/b.jsonl": routine("b") };
    expect(
      selectSessions(parsed, ["/repo"], new Set(), new Set(["/p/a.jsonl"])),
    ).toEqual([routine("a")]);
  });
});

/**
 * Хеш коммита в выводе инструмента привязывает сессию к PR этого коммита. Но канон велит смотреть на соседей
 * (`git worktree list`, `git branch -a`, `git fetch`), и их вывод перечисляет чужие коммиты — свежие, рядом по
 * времени. Хеш из такого листинга — якорь, только если этот коммит сделала сама сессия: он есть и в выводе её
 * `git commit`, `git push` или скрипта.
 */
describe("Хеш в листинге git — якорь, только если коммит сделала сама сессия", () => {
  const SID = "55555555-6666-7777-8888-999999999999";
  const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
  const B = "fix/10-login";
  let n = 0;
  const bash = (hhmm: string, command: string, out: string, gitBranch = B) => {
    const id = `tu${++n}`;
    return [
      {
        type: "assistant",
        timestamp: at(hhmm),
        cwd: "/repo",
        gitBranch,
        message: {
          content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
        },
      },
      {
        type: "user",
        timestamp: at(hhmm),
        cwd: "/repo",
        gitBranch,
        message: {
          content: [{ type: "tool_result", tool_use_id: id, content: out }],
        },
      },
    ];
  };
  const work = (hhmm: string, gitBranch = "HEAD") => ({
    type: "assistant",
    timestamp: at(hhmm),
    cwd: "/repo",
    gitBranch,
    message: { content: [{ type: "text", text: "…" }] },
  });
  const OWN = "e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3";
  const FOREIGN = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
  const pr20: PR = {
    ...pr77(),
    number: 20,
    headRefName: B,
    closing: [10],
    body: "Closes #10",
    mergedAt: ts("10:10"),
    commits: [{ oid: OWN, at: ts("10:06") }],
  };
  const pr21: PR = {
    ...pr77(),
    number: 21,
    headRefName: "fix/12-signup",
    closing: [12],
    body: "Closes #12",
    commits: [{ oid: FOREIGN, at: ts("10:15") }],
  };

  function parse(records: unknown[]): Session {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(file, jsonl(records));
    return parseSessionFile(file);
  }

  // так было: `est fact 12` засчитал время сессии #10, а у #10 чужой якорь оборвал окно названия
  it("сессия «#10 …», в выводе которой только листинг с хешем PR задачи #12, отдаёт время #10, а не #12", () => {
    const s = parse([
      { type: "custom-title", customTitle: "#10 Логин", sessionId: SID },
      {
        type: "user",
        timestamp: at("10:00"),
        cwd: "/repo",
        gitBranch: B,
        origin: { kind: "human" },
        message: { role: "user", content: "#10 почини логин" },
      },
      ...bash(
        "10:06",
        'git commit -m "fix: логин"',
        `[${B} e4f5a6b] fix: логин`,
      ),
      { type: "pr-link", timestamp: at("10:08"), prNumber: 20 },
      work("10:14"),
      work("10:17"),
      // после мержа — соседи по канону; wt-12 только что закоммитил PR задачи #12
      ...bash(
        "10:20",
        "git worktree list",
        "/repo          0a0b0c0 (detached HEAD)\n/wt-12         a1b2c3d [fix/12-signup]",
        "HEAD",
      ),
      work("10:25"),
      work("10:30"),
    ]);
    const repo = stubRepo([s], [pr20, pr21]);
    const f12 = computeFact(
      repo,
      12,
      [{ ...pr21, why: "closed the issue" }],
      [],
    );
    expect(f12.h).toBeNull();
    expect(f12.cov).toBe("none");
    const f10 = computeFact(
      repo,
      10,
      [{ ...pr20, why: "closed the issue" }],
      [],
    );
    expect(f10.h).toBe(0.5); // 10:00–10:30: чужой хеш не обрывает окно названия
  });

  it("листинг git и чтение через gh дают якорем только коммит из вывода самой сессии; скрипт рядом и gh pr view — как git commit", () => {
    const s = parse([
      ...bash(
        "10:06",
        "bun scripts/ship.ts",
        `проверки ок\n[${B} e4f5a6b] fix: логин`,
      ),
      ...bash(
        "10:20",
        "git log --oneline -3",
        "e4f5a6b fix: логин\n0a0b0c0 Merge pull request #19\n9f8e7d6 feat: регистрация",
      ),
      ...bash(
        "10:21",
        "git fetch --prune 2>&1 && git -C ../wt-12 branch -v | head -5",
        "   b2c3d4e..a1b2c3d  fix/12-signup -> origin/fix/12-signup\n* fix/12-signup a1b2c3d fix: регистрация",
      ),
      ...bash(
        "10:22",
        `gh issue view 12 --json title --jq .title; gh api graphql -f query='query{repository(owner:"o",name:"r"){pullRequest(number:21){commits(last:1){nodes{commit{oid}}}}}}'`,
        '{"oid":"a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0"}',
      ),
      // скрипт мог закоммитить сам, не напечатав хеш: его коммит виден только в git log той же команды
      ...bash(
        "10:25",
        "bun scripts/amend.ts && git log -1 --oneline",
        "c0ffee1 fix: правка ревью",
      ),
      // SKILL.md советует напечатать коммиты своего PR перед est fact — это якорь
      ...bash(
        "10:26",
        "gh pr view 20 --json commits --jq '.commits[].oid'",
        "b0b0b0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7",
      ),
    ]);
    expect(s.commits).toEqual([
      [ts("10:06"), "e4f5a6b"],
      [ts("10:20"), "e4f5a6b"],
      [ts("10:25"), "c0ffee1"],
      [ts("10:26"), "b0b0b0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7"],
    ]);
  });

  // так было (#142): ключевые слова цикла делали всю проверку соседей «скриптом», и хеш wt-12 оставался якорем
  it("проверка соседей одной командой с циклом for по задачам — листинг: хеш соседнего worktree не якорь", () => {
    const s = parse([
      ...bash(
        "10:20",
        `cd /repo && git fetch -q --prune origin; gh pr list --state open --json number,title,headRefName --jq '.[] | "pr \\(.number) \\(.headRefName)"'; git branch -a --list "*/1[0-9]-*" | sed 's/^/br /'; git worktree list | sed 's/^/wt /'; for n in 11 12 13; do gh issue view $n --json number,labels,body --jq '.number'; done`,
        "wt /wt-12         a1b2c3d [fix/12-signup]",
      ),
      ...bash(
        "10:21",
        "git branch --format='%(refname:short)' | while read b; do if git merge-base --is-ancestor $b origin/main; then echo \"влита $b\"; else git log -1 --oneline $b; fi; done",
        "a1b2c3d fix: регистрация",
      ),
    ]);
    expect(s.commits).toEqual([]);
  });

  // сторож от перекоррекции: цикл и условие не делают листингом команду внутри них
  it("цикл или условие с git commit внутри — не листинг: хеш коммита — якорь", () => {
    const s = parse([
      ...bash(
        "10:06",
        `for f in a b; do git add $f && git commit -m "fix: $f"; done`,
        `[${B} e4f5a6b] fix: a`,
      ),
      ...bash(
        "10:08",
        "if git diff --quiet; then git log -1 --oneline; else git commit -am 'fix: ревью'; fi",
        `[${B} c0ffee1] fix: ревью`,
      ),
    ]);
    expect(s.commits).toEqual([
      [ts("10:06"), "e4f5a6b"],
      [ts("10:08"), "c0ffee1"],
    ]);
  });
});

/**
 * Разговор в сессии одного репозитория перерастает в задачу другого: задачу заводят там же, сессию переименовывают
 * «#N …», коммит и PR — в другом репозитории. Такая сессия — гость: её транскрипт лежит в каталоге чужого
 * репозитория, а номера задач у репозиториев свои. Поэтому гостя привязывают только признаки, в которых есть
 * репозиторий задачи: её PR и коммиты, точная ветка её PR, URL её issue; номер в названии — лишь вместе с ними.
 */
describe("Сессия из каталога другого репозитория даёт факт задаче только по признакам её репозитория", () => {
  const SID = "44444444-5555-6666-7777-888888888888";
  const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
  // сессия открыта в каталоге репозитория o/r, её ветка — своя, с тем же номером 57
  const B = "feat/57-legacy";
  const work = (hhmm: string, out = "…", gitBranch = B) => ({
    type: "user",
    timestamp: at(hhmm),
    cwd: "/b",
    gitBranch,
    message: {
      content: [{ type: "tool_result", tool_use_id: "t", content: out }],
    },
  });
  const prompt = (hhmm: string, text: string, gitBranch = B) => ({
    type: "user",
    timestamp: at(hhmm),
    cwd: "/b",
    gitBranch,
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });
  const rename = (customTitle: string) => ({
    type: "custom-title",
    customTitle,
    sessionId: SID,
  });
  const prLink = (hhmm: string, prNumber: number, prRepository: string) => ({
    type: "pr-link",
    timestamp: at(hhmm),
    prNumber,
    prRepository,
    prUrl: `https://github.com/${prRepository}/pull/${prNumber}`,
  });
  const OID = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
  // PR #7 задачи #57 репозитория o/a
  const pr7: PR = {
    ...pr77(),
    number: 7,
    headRefName: "docs/57-rules",
    closing: [57],
    body: "Closes #57",
    commits: [{ oid: OID, at: ts("10:10") }],
    mergedAt: ts("11:00"),
  };

  function session(lines: unknown[]): Session {
    const file = path.join(dir, SID + ".jsonl");
    writeFileSync(file, jsonl(lines));
    return parseSessionFile(file);
  }
  const discussion = [
    rename("Обсуждение правил"),
    prompt("09:00", "обсудим правила"),
    work("09:10"),
    work("09:15"),
  ];
  const task = [
    rename("#57 Правила · новое"),
    prompt("10:00", "заведи задачу и сделай"),
    work("10:10", `[docs/57-rules ${OID.slice(0, 7)}] правила`),
    prLink("10:20", 7, "o/a"),
    work("10:25"),
  ];
  const inA = (s: Session) => ({
    ...stubRepo([{ ...s, guest: true }], [pr7]),
    full: "o/a",
  });

  it("сессия из каталога другого репозитория с PR и коммитом задачи даёт ей факт — с переименования под задачу, ветка того репозитория не в счёт", () => {
    const res = computeFact(
      inA(session([...discussion, ...task])),
      57,
      [{ ...pr7, why: "closed the issue" }],
      [],
    );
    expect(res.h).toBe(0.42); // 10:00–10:25; обсуждение 09:00–09:15 на ветке feat/57-legacy — не задача o/a#57
    expect(res.cov).toBe("full");
    expect(res.details[0]!.rules.ветка).toBeUndefined();
  });

  it("та же сессия не даёт факта задаче своего репозитория с тем же номером — период с PR другого репозитория не её", () => {
    // сессия на main репозитория o/r: период «#57» — с PR o/a#7, задача o/r#57 его не получает
    const s = session([
      prompt("09:00", "обсудим правила", "main"),
      work("09:10", "…", "main"),
      rename("#57 Правила · новое"),
      prompt("10:00", "заведи задачу и сделай", "main"),
      work("10:10", "…", "main"),
      prLink("10:20", 7, "o/a"),
      work("10:25", "…", "main"),
    ]);
    const res = computeFact(stubRepo([s], []), 57, [], []);
    expect(res.h).toBeNull();
    expect(res.cov).toBe("none");
  });

  it("номер в названии сессии другого репозитория без признака репозитория задачи — не привязка", () => {
    // на main: привязать могло бы только название
    const s = session([
      rename("#57 Правила"),
      prompt("10:00", "сделай #57", "main"),
      work("10:10", "…", "main"),
      work("10:20", "…", "main"),
    ]);
    const res = computeFact(
      inA(s),
      57,
      [{ ...pr7, why: "closed the issue" }],
      [],
    );
    expect(res.h).toBeNull();
    expect(res.cov).toBe("none");
  });

  it("pr-link PR другого репозитория с тем же номером — не якорь", () => {
    // своя сессия o/r, PR #7 есть и у o/r (задача #9), но ссылка — на PR #7 репозитория o/a
    const own: PR = {
      ...pr77(),
      number: 7,
      headRefName: "fix/9-x",
      closing: [9],
      body: "Closes #9",
      commits: [],
    };
    const s = session([
      prompt("10:00", "посмотри", "main"),
      work("10:10", "…", "main"),
      prLink("10:20", 7, "o/a"),
      work("10:25", "…", "main"),
    ]);
    const res = computeFact(
      stubRepo([s], [own]),
      9,
      [{ ...own, why: "closed the issue" }],
      [],
    );
    expect(res.h).toBeNull();
  });

  it("сессия другого репозитория — кандидат, только если в её транскрипте есть имя репозитория задачи", () => {
    const projects = path.join(dir, "projects");
    const put = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(projects, rel)), { recursive: true });
      writeFileSync(path.join(projects, rel), text);
    };
    put("-work-b/s1.jsonl", '{"type":"pr-link","prRepository":"o/a"}\n');
    put("-work-b/s2.jsonl", '{"text":"работа в foo/abc и o/ab"}\n');
    put("-work-b/s3.jsonl", '{"text":"без упоминаний"}\n');
    put(
      "-work-b/s3/subagents/agent-1.jsonl",
      '{"text":"git -C ~/work/a push https://github.com/o/a.git"}\n',
    );
    put("-work-a/s4.jsonl", '{"prRepository":"o/a"}\n');
    const found = guestTranscripts(
      "o/a",
      ["/work/a"],
      ["/work/b"],
      projects,
    ).map((f) => path.relative(projects, f));
    expect(found).toEqual(["-work-b/s1.jsonl", "-work-b/s3.jsonl"]);
  });

  /**
   * Диспетчер репозитория o/b запускает исполнителей субагентами: задание называет задачу и её репозиторий
   * («Задача #57 в o/b: …» — `queue` скилла github), а у o/a своя #57 (#824). Ветка исполнителя — worktree без номера.
   */
  const dispatcher = [
    prompt("10:00", "сделай все задачи эпика #50", "main"),
    work("10:02", "…", "main"),
  ];
  function withExecutor(assignment: string): Session {
    mkdirSync(path.join(dir, SID, "subagents"), { recursive: true });
    const WT = "claude/agent-1a2b3c";
    writeFileSync(
      path.join(dir, SID, "subagents", "agent-1.jsonl"),
      jsonl([
        { ...prompt("10:05", assignment, WT), origin: undefined },
        work("10:15", "…", WT),
        work("10:25", "…", WT),
      ]),
    );
    return session(dispatcher);
  }
  const pinnedToB = () => new Map([[SID, "o/b#50"]]);

  it("Субагент, чьё задание называет задачу с тем же номером в другом репозитории, не попадает в факт нашей задачи", () => {
    const s = withExecutor(
      "Задача #57 в o/b: ты исполнитель сессии-диспетчера.",
    );
    // гость, закреплённый за задачей своего репозитория, — как сессия, что отдала нашей задаче чужого исполнителя
    expect(computeFact({ ...inA(s), pins: pinnedToB }, 57, [], []).cov).toBe(
      "none",
    );
    // та же сессия из каталога o/a — тоже не наша задача
    expect(
      computeFact({ ...stubRepo([s], []), full: "o/a" }, 57, [], []).cov,
    ).toBe("none");
    // задание гостя без репозитория — номер задачи его репозитория
    expect(
      computeFact(
        { ...inA(withExecutor("Задача #57: проверь тесты")), pins: pinnedToB },
        57,
        [],
        [],
      ).cov,
    ).toBe("none");
  });

  it("Субагент, чьё задание называет нашу задачу с нашим репозиторием, попадает в её факт и из каталога другого репозитория", () => {
    for (const assignment of [
      "Задача #57 в o/a: ты исполнитель сессии-диспетчера.",
      "Задача #57 «Правила · «новое»» в O/A (эпик #50): ты исполнитель сессии-диспетчера — сделай задачу целиком",
      "Task #57 «Rules» in o/a (epic #50): you are an executor of the dispatcher session",
    ]) {
      const s = withExecutor(assignment);
      const res = computeFact(inA(s), 57, [], []);
      expect(res.h).toBe(0.33); // 10:05–10:25 — исполнитель; записи диспетчера — не задача
      expect(res.details[0]!.rules).toEqual({ subagent: 3 });
      // закреплённый за задачей своего репозитория диспетчер отдаёт нашей задаче её исполнителя
      expect(computeFact({ ...inA(s), pins: pinnedToB }, 57, [], []).h).toBe(
        0.33,
      );
    }
  });
});

/**
 * Сессия приложения Claude без выбранной папки работает во временной папке приложения (`…/Claude/scratch-workspaces/…`),
 * потом переходит в репозиторий задачи (`change_directory`), а транскрипт остаётся в каталоге временной папки, пока
 * приложение не перенесёт его в каталог репозитория — уже после закрытия задачи. Такая сессия — гость любого
 * репозитория реестра: кандидат по имени репозитория задачи в транскрипте, привязка — его признаками.
 */
describe("Сессия из временной папки приложения — гость любого репозитория реестра", () => {
  const SID = "55555555-6666-7777-8888-999999999999";
  const SCRATCH_CWD =
    "/Users/u/Library/Application Support/Claude/scratch-workspaces/0a1b/2c3d/scratch-2026-09-01-abc123";
  const SCRATCH = SCRATCH_CWD.replace(/[^A-Za-z0-9]/g, "-");
  const at = (hhmm: string) => `2026-09-01T${hhmm}:00Z`;
  const prompt = (hhmm: string, text: string) => ({
    type: "user",
    timestamp: at(hhmm),
    cwd: SCRATCH_CWD,
    gitBranch: "",
    origin: { kind: "human" },
    message: { role: "user", content: text },
  });
  const work = (hhmm: string) => ({
    type: "user",
    timestamp: at(hhmm),
    cwd: SCRATCH_CWD,
    gitBranch: "",
    message: {
      content: [{ type: "tool_result", tool_use_id: "t", content: "…" }],
    },
  });
  const projects = () => path.join(dir, "projects");
  const put = (rel: string, text: string) => {
    mkdirSync(path.dirname(path.join(projects(), rel)), { recursive: true });
    writeFileSync(path.join(projects(), rel), text);
  };
  const candidates = () =>
    guestTranscripts("o/a", ["/work/a"], ["/work/b"], projects());

  it("сессия из временной папки приложения с именем репозитория задачи — кандидат-гость", () => {
    put(
      `${SCRATCH}/s1.jsonl`,
      '{"text":"#57 — задача репозитория o/a (https://github.com/o/a/issues/57)"}\n',
    );
    put(`${SCRATCH}/s2.jsonl`, '{"text":"без упоминаний"}\n');
    put(`${SCRATCH}/s2/subagents/agent-1.jsonl`, '{"prRepository":"o/a"}\n');
    expect(candidates().map((f) => path.relative(projects(), f))).toEqual([
      `${SCRATCH}/s1.jsonl`,
      `${SCRATCH}/s2.jsonl`,
    ]);
  });

  it("сессия из временной папки без имени репозитория задачи — не кандидат", () => {
    put(`${SCRATCH}/s1.jsonl`, '{"text":"работа в foo/abc и o/ab"}\n');
    put(`${SCRATCH}/s2.jsonl`, '{"text":"без упоминаний"}\n');
    expect(candidates()).toEqual([]);
  });

  it("задача без PR из такой сессии получает факт по названию и URL issue", () => {
    const title = {
      type: "custom-title",
      customTitle: "#57 Замер · неделя без очереди",
      sessionId: SID,
    };
    put(
      `${SCRATCH}/${SID}.jsonl`,
      jsonl([
        title,
        prompt(
          "10:00",
          "#57 — задача репозитория o/a (https://github.com/o/a/issues/57): замерь",
        ),
        work("10:10"),
        work("10:20"),
      ]),
    );
    const sessions = candidates().map((f) => ({
      ...parseSessionFile(f),
      guest: true,
    }));
    const res = computeFact(
      { ...stubRepo(sessions, []), full: "o/a" },
      57,
      [],
      [],
    );
    expect(res.h).toBe(0.33); // 10:00–10:20
    expect(res.details[0]!.rules.title).toBe(3);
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

/** Номер привязывает работу к задаче, тип нужен истории оценок — аналоги ищутся среди задач того же типа. */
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
    expect(branchIssueNumber("backend/fix/263-login-loop")).toBe(263);
    expect(branchType("backend/fix/263-login-loop")).toBe("fix");
    expect(branchIssueNumber("issues/15")).toBe(15);
    expect(branchIssueNumber("release/2026-09")).toBeNull();
    expect(branchType("claude/interesting-kilby-df89ea")).toBeNull();
  });
});

/**
 * Из транскрипта берутся привязки к задаче — название сессии, промпты, ветка, хеши коммитов, PR — и расход
 * токенов.
 */
describe("Транскрипт Claude Code даёт привязки к задаче и расход токенов", () => {
  it("название сессии, первый промпт, промпты, хеши из вывода инструментов, pr-link, usage раз на ответ, подсказка субагента", () => {
    const s = parseSessionFile(claudeFixture());
    expect(s.source).toBe("claude");
    expect(s.title_refs).toEqual([42]);
    expect(s.first_refs).toEqual([42]);
    expect(s.n_human).toBe(3); // служебная вставка и промпт субагента — не человек
    expect(s.prlinks).toEqual([[ts("10:10"), 77]]);
    expect(s.commits.map((c) => c[1])).toEqual(["a1b2c3d"]);
    expect(s.usage).toHaveLength(2);
    expect(s.usage[0]).toEqual(["msg_top_0001", 100, 50, 1000, 0, 5000]);
    expect(s.ev.filter((e) => e[3] === "42")).toHaveLength(2);
    expect(s.n_subagents).toBe(1);
    expect(s.routine).toBe(false);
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
    expect(computeFact(stubRepo([s], []), 42, [], []).tok).toEqual({
      in: 10,
      out: 486,
      cw: 0,
      cr: 1000,
      total: 1496,
    });
  });

  /** Подсказка задачи у записей субагента по его заданию; ветка субагента — worktree без номера задачи. */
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
    return parseSessionFile(file)
      .ev.filter((e) => e[5] > 0)
      .map((e) => e[3]);
  };

  it("задание субагенту «Задача #42 (эпик #40). …» даёт подсказку 42: номер после «эпик» — не задача", () => {
    expect(subHints("Задача #42 (эпик #40). Перенеси спеку в тесты")).toEqual([
      "42",
      "42",
    ]);
  });

  it("задание субагенту «Task #N» привязывает его работу к задаче", () => {
    expect(subHints("Task #42 (epic #40). Move the spec into tests")).toEqual([
      "42",
      "42",
    ]);
    expect(subHints("Task #40 (epic #42): other")).toEqual(["40", "40"]);
  });

  it("задание, начинающееся с «#42 (эпик #40)», даёт подсказку 42", () => {
    expect(subHints("#42 (эпик #40): перенеси спеку в тесты")).toEqual([
      "42",
      "42",
    ]);
  });

  it("ссылка на issue и «(эпик #40)» в задании — подсказка по ссылке, с репозиторием", () => {
    expect(
      subHints(
        "Задача https://github.com/o/r/issues/42 (эпик #40): перенеси спеку",
      ),
    ).toEqual(["o/r#42", "o/r#42"]);
  });

  it("Задание исполнителя диспетчера на любом языке словаря даёт подсказку с репозиторием задачи", () => {
    // все задания `queue` скилла github, что начинаются с задачи, — их пишет `task queue`, est читает обратно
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
      ]).toEqual([t, ["o/r#42", "o/r#42"]]);
    }
  });

  it("два номера без слов «Задача» и «эпик» и не в начале — подсказки нет, записи субагента идут по ветке и окнам", () => {
    expect(subHints("посмотри #42 и #39, потом ответь")).toEqual(["", ""]);
  });

  it("вставки <system-reminder> перед текстом промпта вырезаются: промпт человеческий, номер задачи — из текста, а не из вставки; одна вставка — не промпт", () => {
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
    const s = parseSessionFile(file);
    expect(s.n_human).toBe(2);
    expect(s.first_refs).toEqual([42]);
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
});

/**
 * Codex убран (#836): за всё время на машине четыре его сессии, после 15 октября — ни одной, а est держал их разбор,
 * индекс каталогов и раздел справки. Облачные сессии Claude Code убраны так же (#837): за всё время два импорта их
 * событий, а est держал импорт, комментарий «Факт (облако)», части факта в маркере и трейлер `Claude-Session`.
 * Источник факта — транскрипты локальных сессий Claude Code; Codex и облако вернутся по запросу.
 */
describe("Факт — из локальных транскриптов Claude Code: сессий Codex и облачных est не читает", () => {
  // минуты от суток назад — время сессии #42 в factWorld
  const ago = (min: number) =>
    new Date(Date.now() - 86_400_000 + min * 60_000).toISOString();

  it("`est fact` не ищет сессии Codex", () => {
    const world = factWorld();
    // сессия Codex в каталоге репозитория с тремя промптами о #42 — прежде её привязал бы номер в первом промпте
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

  it("`est fact` не читает облачные части и трейлер `Claude-Session`", () => {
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
  // spec-existing #835: чтение маркера факта было и до PR — тест переписан с маркера оценки, который ушёл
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
    const r = withFakeGh(factWorld({ est: 1 }), [
      "fact",
      "42",
      "--repo",
      "o/r",
      "--write",
    ]);
    expect(r.code).toBe(0);
    expect(r.comment).toStartWith(
      "Факт: 0.17 ч активных в Claude Code. 1 сессия, 3 промпта, стена 0.5 ч, покрытие partial. PR нет;",
    );
    expect(r.comment).not.toMatch(/оценк|×\d/i);
    expect(r.stdout).not.toMatch(/estimate/i);
    expect(parseMarker(r.comment, "fact")).not.toHaveProperty("cause");
  });

  it("текст с часами, PR и диффом; маркер разбирается обратно; строка человека сохранена", () => {
    const s = parseSessionFile(claudeFixture());
    const res = computeFact(
      stubRepo([s], [pr77()]),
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
      stubRepo([s], [pr77()]),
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

  it("строка человека «+ manually: N h» — на любом языке словаря: язык проекта мог смениться", () => {
    expect(
      extractKeptLines("Actual: 1 h.\n+ manually: 2 h\n<!-- fact {} -->"),
    ).toEqual([2, ["+ manually: 2 h"]]);
  });

  it("без сессий — «Факт недоступен» и покрытие none в маркере", () => {
    const res = computeFact(
      stubRepo([], [pr77()]),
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

  it("`est fact` и комментарий «Факт» называют токены по видам и накладные — без долларов и строки «no price»", () => {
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

  it("Модель, которой est не знает, факту не мешает, а личный `prices.json` не читается", () => {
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
      cov: "partial",
      tok: { in: 10, out: 10, cw: 0, cr: 0, total: 20 },
      rewrites: 0,
      rewrite_tok: 0,
    });
    for (const key of ["usd", "models", "rewrite_usd"])
      expect(Object.keys(marker)).not.toContain(key);
  });

  it("Таблицы цен в est нет, а `--model` — неизвестный флаг: пересчитывать по тарифу нечего", () => {
    expect(codeOnly(readFileSync(EST, "utf8"), "est.ts")).not.toMatch(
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

  it("документы скиллов est и github не упоминают стоимость и цены", () => {
    const skills = path.dirname(path.dirname(path.dirname(EST)));
    const doc = (skill: string) =>
      readdirSync(path.join(skills, skill))
        .filter((f) => f.endsWith(".md"))
        .map((f) => readFileSync(path.join(skills, skill, f), "utf8"))
        .join("\n");
    for (const skill of ["est", "github"])
      expect(doc(skill)).not.toMatch(
        /\bcost|\bpric(e|ing)|API rates?|\bUSD\b|\$ ?\d/i,
      );
    expect(doc("est")).not.toMatch(/codex|gpt-/i); // и прежнего примера модели вне прайса (#836)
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
const factMarker = (i) => "<!-- fact " + JSON.stringify({ v: 1, h: i.fact, cov: i.cov ?? "full", tok: { total: 2000000 }, type: i.type ?? "fix" }) + " -->";
const issueOf = (i) => ({ __typename: "Issue", id: "I_" + i.number, number: i.number, title: i.title, state: i.state, stateReason: null,
  closedAt: i.closedAt ?? null, createdAt: i.createdAt ?? null, body: i.body ?? "", labels: { nodes: (i.labels ?? []).map((name) => ({ name })) },
  comments: { nodes: i.fact ? [{ databaseId: i.number, body: factMarker(i) }] : [] } });
// числовые поля задачи в проекте: «Факт, ч» и «Оценка, ч» — она осталась в проектах, но est её не читает
const fieldValues = (i) => ({ nodes: [...(i.fact ? [num("Факт, ч", i.fact)] : []), ...(i.est ? [num("Оценка, ч", i.est)] : [])] });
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
  } else if (query.includes("pullRequests(states:[OPEN]")) print({ data: { repository: { pullRequests: { nodes: [] } } } });
  else if (query.includes("issues(states:[CLOSED]")) print({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } });
  // все issue репозитория с комментариями — строки задач без доски
  else if (query.includes("issues(first:")) print({ data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: repo.issues.map(issueOf) } } } });
  else if (query.includes("pullRequests(first:")) {
    // commits — коммиты PR как их отдаёт GraphQL: { oid, authoredDate, messageBody }
    const pr = (p) => ({ number: p.number, title: "PR " + p.number, state: "MERGED", headRefName: p.head ?? "b" + p.number, baseRefName: "main", body: p.body ?? "", mergedAt: p.mergedAt,
      updatedAt: p.mergedAt, additions: 0, deletions: 0, changedFiles: 0, mergeCommit: null, closingIssuesReferences: { nodes: [] },
      commits: { totalCount: (p.commits ?? []).length, nodes: (p.commits ?? []).map((commit) => ({ commit })) }, files: { nodes: [] } });
    print({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: (repo.prs ?? []).map(pr) } } } });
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
  } else print({});
} else { console.error("fake gh: " + args.join(" ")); process.exit(1); }
`;

/** Сбой фейкового gh: вызов с `match` в аргументах или теле падает со `stderr` первые `times` раз (-1 — всегда). */
type FakeFail = { match: string; times: number; stderr: string };

/**
 * `est <args>` с фейковым gh в мире `world` (все его репо — в реестре, `paths` репо — его каталоги) и сбоями `fails`:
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
  const r = spawnSync("bun", [EST, ...args], { encoding: "utf8", env, cwd });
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
 * Мир фейкового gh для факта: закрытые #42 (вчера) и #43 (позавчера) репозитория o/r — каждая со своей сессией (три
 * промпта — не рутина) на своей ветке в каталоге /repo; `issue` — поля обеих задач, `repo` — поля репозитория.
 */
function factWorld(
  issue: Record<string, unknown> = {},
  repo: Record<string, unknown> = {},
) {
  const proj = path.join(dir, ".claude", "projects", "-repo");
  mkdirSync(proj, { recursive: true });
  const ago = (days: number, min = 0) =>
    new Date(Date.now() - days * 86_400_000 + min * 60_000).toISOString();
  for (const [n, branch, days] of [
    [42, "feat/42-export", 1],
    [43, "feat/43-import", 2],
  ] as const) {
    writeFileSync(
      path.join(proj, `${n}000000-0000-4000-8000-000000000000.jsonl`),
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
 * комментарии. est берёт нынешнее имя у GitHub и пишет под ним.
 */
describe("Переименованный репозиторий — est работает под его нынешним именем", () => {
  it("est fact --write по старому имени переименованного репозитория записывает факт — под нынешним именем", () => {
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
  it("`est fact --write` без доски пишет факт комментарием и не ставит полей", () => {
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
 * открытый привязанный проект с именем репозитория, иначе первый открытый привязанный. Своё правило est расходилось с
 * github там, где владелец отказывается от доски, закрыв проект: est писал поля в закрытый проект и брал строки из его
 * элементов, без задач, заведённых после закрытия.
 */
describe("Доска est — та же, что у github: правило выбора одно", () => {
  /** Вызовы gh, в аргументах или теле которых есть `match`. */
  const callsWith = (
    r: { calls: { args: string[]; stdin: string }[] },
    match: string,
  ) => r.calls.filter((c) => `${c.args.join(" ")} ${c.stdin}`.includes(match));

  it("est: у репозитория только закрытый привязанный проект — доски нет, факт — комментарий, строки — из issue репозитория", () => {
    // в закрытом проекте элементы задач есть: доской его счёл бы только est со своим правилом
    const r = withFakeGh(
      factWorld({}, { projects: [{ number: 1, title: "r", closed: true }] }),
      ["fact", "42", "--repo", "o/r", "--write"],
    );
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
    expect(callsWith(r, "items(first:100")).toEqual([]);
    expect(callsWith(r, "issues(first:100").length).toBeGreaterThan(0);
  });

  it("est: два привязанных проекта — доска та же, что у github: открытый, названный именем репозитория", () => {
    // первым GitHub отдаёт чужой проект — est со своим правилом взял бы его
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

  it("est: доску выбирает модуль github — своего поиска проекта в est нет", () => {
    const est = codeOnly(readFileSync(EST, "utf8"), "est.ts");
    expect(est).toMatch(
      /import \{[^}]*\bmainProject\b[^}]*\} from "\.\.\/\.\.\/github\/scripts\/board\.ts";/,
    );
    // привязанные проекты и сам проект est читает запросами модуля: своего запроса к списку проектов в est нет
    expect(est).not.toMatch(/projectsV2\s*\(|projectV2\s*\(\s*number/);
  });
});

/** Время — объединение интервалов активности; хеш коммита в выводе инструментов бывает коротким или полным. */
describe("Время — без двойного счёта, коммит узнаётся и по короткому хешу", () => {
  it("пересекающиеся интервалы сливаются, короткий хеш — префикс полного", () => {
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
    expect(hashMatches("a1b2c3d", ["a1b2c3d4e5f6"])).toBe(true);
    expect(hashMatches("a1b2c3d4e5f6", ["a1b2c3d"])).toBe(true);
    expect(hashMatches("ffffff1", ["a1b2c3d"])).toBe(false);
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
    expect(() => parseSince("вчера")).toThrow(EstError);
  });
});

describe("Неверный вызов — справка или ошибка до обращения к GitHub", () => {
  const run = (...args: string[]) =>
    spawnSync("bun", [EST, ...args], {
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
    expect(run().stdout).toContain("est fact");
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
  it("`est` не знает команд `estimate` и `backtest`", () => {
    for (const args of [
      ["estimate", "42", "--type", "feat", "--write"],
      ["backtest"],
      ["history"],
    ]) {
      const r = withFakeGh(factWorld(), [...args, "--repo", "o/r"]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(
        `error: unknown command «${args[0]}»; expected fact, period, usage (est --help)`,
      );
      expect(r.calls).toEqual([]);
    }
  });

  /** Облачных сессий нет (#837): импорт их событий — неизвестная команда, как опечатка; каталога `cloud/` est не пишет. */
  it("`est` не знает команды `cloud-import`", () => {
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
      "error: unknown command «cloud-import»; expected fact, period, usage (est --help)",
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
  const fact = (s: Session, closing: Record<string, number[]> = {}) =>
    computeFact(
      stubRepo([s], [pr77()], closing),
      42,
      [{ ...pr77(), why: "closed the issue" }],
      [],
    );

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

  it("общий PR на две задачи делит токены, но не ходы — ход целый у каждой", () => {
    const res = fact(parseSessionFile(claudeFixture()), { "77": [43] });
    expect(res.shared).toEqual([{ unit: "PR #77", with: [43], k: 2 }]);
    expect(res.steps).toBe(2);
    expect(res.tok.total).toBeLessThan(6165);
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
import { saveJson } from ${JSON.stringify(EST)};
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
 * Кэш `est` пишут одновременные процессы: параллельные сессии закрывают задачи (`est fact --write`), свип идёт рядом
 * с фактом. Общий временный файл давал ENOENT на переименовании (#347).
 */
describe("Кэш est переживает параллельные запуски", () => {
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
    ev: unknown[][],
    usage: unknown[][],
    o: Partial<Session> = {},
  ): Session => ({
    sid,
    cwd: "/repo",
    n_human: 3,
    ev,
    prlinks: [],
    commits: [],
    first_refs: [],
    first_urls: [],
    usage,
    title: "",
    title_refs: [],
    title_urls: [],
    n_subagents: 0,
    source: "claude",
    routine: false,
    ...o,
  });
  // задача #42: промпт и ответ — 10 мин, ответ субагента, ожидание следующего промпта (не в счёт), промпт и ответ — 10 мин
  const task = sess(
    "s1",
    [
      [ts("10:00"), "feat/42-x", 1, "", -1, 0],
      [ts("10:10"), "feat/42-x", 0, "", 0, 0],
      [ts("10:20"), "feat/42-x", 0, "42", 1, 1],
      [ts("11:30"), "feat/42-x", 1, "", -1, 0],
      [ts("11:40"), "feat/42-x", 0, "", 2, 0],
    ],
    [opus("m1"), haiku("m2"), opus("m3")],
  );
  // сессия без задачи на main — её нет ни в одном факте; 20 мин, из них 15 — одновременно с #42
  const loose = sess(
    "s2",
    [
      [ts("10:05"), "main", 1, "", -1, 0],
      [ts("10:25"), "main", 0, "", 0, 0],
    ],
    [opus("m4")],
  );
  // записи до начала и с конца периода не в счёт
  const outside = sess(
    "s3",
    [
      [ts("08:00"), "main", 1, "", -1, 0],
      [ts("08:10"), "main", 0, "", 0, 0],
      [ts("12:00"), "main", 0, "", 1, 0],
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

  it("в сводку идут все сессии каталогов репозитория — и короткие без коммитов, и закреплённые за его задачами; гость другого репозитория — нет", () => {
    const parsed = {
      "/t/r.jsonl": sess("r", loose.ev, [], { n_human: 1, routine: true }),
      "/t/p.jsonl": sess("p", loose.ev, [], { cwd: "/elsewhere" }),
      "/t/g.jsonl": sess("g", loose.ev, [], { cwd: "/other" }),
      "/t/e.jsonl": sess("e", [], []),
    };
    expect(
      selectPeriodSessions(parsed, ["/repo"], new Set(["/t/p.jsonl"])).map(
        (s) => s.sid,
      ),
    ).toEqual(["r", "p"]);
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

  it("est period сравнивает два периода по часам, токенам и ходам, без стоимости — в GitHub не пишет", () => {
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

  it("est period делит ходы PR на работу, обвязку флоу, харнесс и проверки", () => {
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
        ["Bash", "bash ~/.claude/skills/ci-wait/scripts/wait-ci.sh pr 77"],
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
  const rec = (hms: string, uidx = -1, agent = 0, input = 0) => [
    Date.parse(`2026-09-01T${hms}Z`) / 1000,
    "main",
    input,
    "",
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

  it("est period считает перезапись кэша после паузы дольше TTL записи", () => {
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
      ].sort((a, b) => (a[0] as number) - (b[0] as number)),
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
  /** `est fact 42 --write`: комментарий «Факт» и поле «Факт, ч» закрытой #42 по её сессии. */
  const fact = (...fails: FakeFail[]) =>
    withFakeGh(factWorld(), ["fact", "42", "--repo", "o/r", "--write"], fails);
  const callsWith = (
    r: { calls: { args: string[]; stdin: string }[] },
    match: string,
  ) =>
    r.calls.filter((c) => `${c.args.join(" ")} ${c.stdin}`.includes(match))
      .length;

  it("временный сетевой сбой gh не роняет команду est: вызов повторяется", () => {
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
      "not written: 1 — #42\nretry: est fact --sweep --since 90d --repo o/r --write — it skips the written ones",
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

  // spec-existing #959: повтор по задаче был и у --recompute — тест переписан с флага --model, который ушёл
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
      "not written: 1 — #43\nretry task by task, in order (a sweep would recompute the written ones too): est fact <N> --repo o/r --write — #43",
    );
    expect(r.code).toBe(1);
  });
});
