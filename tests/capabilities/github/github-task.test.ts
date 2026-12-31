import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import { sandboxRefusal } from "../../../skills/github/scripts/command.ts";
import { main, realRun } from "../../../skills/github/scripts/github.ts";
import type { Io } from "../../../skills/github/scripts/github.ts";
import {
  asOrg,
  epicInProgress,
  FakeGitHub,
  SIGNATURE,
} from "../../lib/fake-github.ts";
import type { Recording } from "../../lib/fake-github.ts";
import { SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import {
  committedFiles,
  githubOrigin,
  gitRepo,
  tmpDir,
  writeTree,
} from "../../lib/spec.ts";
import {
  SANDBOX_DOCKER,
  sandboxedDocker,
  SCRIPT as TASK_ENV,
} from "../../lib/task-env.ts";

// модель архитектуры скилл читает отдельным процессом bun
setDefaultTimeout(SPAWN_TIMEOUT);

// Ответы GitHub — записанные с проекта Elves, `gh` подменён: мутации меняют запись так, как это сделал бы GitHub;
// поверх записи — сценарий тестов: эпик #45 «В работе», #42 и #49 в «Бэклоге» (epicInProgress)
const REC: Recording = epicInProgress(
  JSON.parse(
    readFileSync(
      new URL("../../lib/github-elves.json", import.meta.url),
      "utf8",
    ),
  ),
);
const REPO = "miroshnik/elves";
const ORG = "acme/elves";
/** Исполнитель диспетчера в Claude Code — агент плагина Elves (#860): свой worktree и фон — в его определении. */
const EXECUTOR_AGENT =
  'the plugin\'s agent elves:executor (Agent with subagent_type: "elves:executor" — its own worktree, in the background)';

let pauses = 0;
/** Вызов скрипта task-env (снятие стеков задачи в `task close`) — подпроцесс bun, как actuals. */
const isTaskEnv = (args: string[]) =>
  args.some((a) => /skills\/task-env\/scripts\/task-env\.ts$/.test(a));
/** Аргументы вызова task-env без пути к скрипту: флаги bun и команда. */
const taskEnvArgs = (args: string[]) => args.filter((a) => !isTaskEnv([a]));
// actuals — подпроцесс bun (внешний край): по умолчанию молчит и ничего не пишет, git — настоящий; тесты actuals подменяют его сами
const silentActuals = (cmd: string, args: string[], cwd?: string) =>
  cmd === "bun"
    ? { status: 0, stdout: "", stderr: "" }
    : realRun(cmd, args, cwd);
// actuals по умолчанию — в каталоге вне git: рядом со скриптом лежал бы actuals клона, который прогоняет тесты, и task close
// подтягивал бы его (#517) — сетью и с правкой чужого чекаута; клон скриптов тестам подставляют их тесты
const { dir: OUTSIDE_GIT, cleanup: outsideGit } = tmpDir();
const OUTSIDE_ACTUALS = path.join(
  OUTSIDE_GIT,
  "skills/actuals/scripts/actuals.ts",
);
/** slot клона: мощность машины для очереди диспетчера (#779). */
const SLOT_SCRIPT = fileURLToPath(
  new URL("../../../skills/slot/scripts/slot.ts", import.meta.url),
);
// spec-diff выпуска пачки — там же: процесс подменён, скрипт только должен быть
const OUTSIDE_SPEC = path.join(OUTSIDE_GIT, "skills/spec/scripts/spec-diff.ts");
writeTree(OUTSIDE_GIT, {
  "skills/actuals/scripts/actuals.ts": "",
  "skills/spec/scripts/spec-diff.ts": "",
});
afterAll(outsideGit);
const task = (f: FakeGitHub, args: string[], repo?: string, io?: Partial<Io>) =>
  github(f, ["task", ...args], repo, io);
const epicRefresh = (
  f: FakeGitHub,
  args: string[],
  repo?: string,
  io?: Partial<Io>,
) => github(f, ["epic", "refresh", ...args], repo, io);
function github(
  f: FakeGitHub,
  args: string[],
  repo = REPO,
  io: Partial<Io> = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  // каталог конфигурации — временный, если тест не дал свой: метки finish и premerge (#842) и пины — не из ~/.config/elves
  const code = main([...args, "--repo", repo], {
    gh: f.gh,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    sleep: () => void pauses++,
    run: silentActuals,
    ...io,
    env: {
      ELVES_ACTUALS: OUTSIDE_ACTUALS,
      ELVES_CONFIG_DIR: scratch(),
      ...io.env,
    },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const byOp = (f: FakeGitHub, op: string) =>
  f.mutations.filter((m) => m.op === op).map((m) => m.input);
/** Строка запуска скрипта в готовой команде вывода (#841): агент запускает её как есть. */
const RUN = `bun --no-env-file ${fileURLToPath(new URL("../../../skills/github/scripts/github.ts", import.meta.url))} `;
/** Хвост задачи n в пачке в задании исполнителя (#933): готовая команда task finish, а не gh pr create и тело PR руками. */
const tail = (n: number, batch: string) =>
  `\`${RUN}task finish ${n} --repo miroshnik/elves\`: PR в пачку \`${batch}\` с телом из spec-diff, \`pr premerge\` и команда мержа — делай, что печатает его \`Next:\`.`;
/** Готовая команда ответа на вопрос k задачи n — в строке «Questions:» `task show`. */
const answerCmd = (n: number, k: number) =>
  `${RUN}task answer ${n} ${k} '<answer>' --repo miroshnik/elves, auto mode — with --auto`;
const statusSet = (f: FakeGitHub) =>
  byOp(f, "SetItemStatus").map((m) => [
    f.items().find((it) => it.id === m.itemId)?.content.number,
    f
      .field("Status")
      .options.find(
        (o: { id: string }) => o.id === m.value.singleSelectOptionId,
      ).name,
  ]);

// Сессия агента: её id и каталог конфигурации скрипт берёт из окружения; каталог в тестах — временный
const SESSION = "0b1f6c1e-7a52-4f0e-9d3a-2c4e8a9b5d10";
const temp: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of temp.splice(0)) cleanup();
});
function scratch(): string {
  const { dir, cleanup } = tmpDir();
  temp.push(cleanup);
  return dir;
}
/** Каталог другого проекта — не чекаут репозитория задачи, но с манифестом: без него команды, что пишут имена, отказывают (#681). */
function elsewhere(): string {
  const dir = scratch();
  writeTree(dir, { ".agents/elves.json": '{ "language": "ru" }\n' });
  return dir;
}
const inSession = (config: string, id = SESSION): Partial<Io> => ({
  env: { CLAUDE_CODE_SESSION_ID: id, ELVES_CONFIG_DIR: config },
});
const pinFile = (config: string, id = SESSION) =>
  path.join(config, "sessions", id);
const pinned = (config: string, id = SESSION) =>
  readFileSync(pinFile(config, id), "utf8").trim();

describe("task new заводит задачу со всем сразу", () => {
  it("подзадача эпика: заголовок с префиксом эпика, в проекте в Бэклог, sub-issue, blocked by", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, [
      "new",
      "--title",
      "Экспорт задач",
      "--body",
      "Что сделать",
      "--epic",
      "45",
      "--blocked-by",
      "#49",
    ]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateIssue")).toEqual([
      {
        repositoryId: f.repo.id,
        title: "GitHub · Экспорт задач",
        body: "Что сделать",
        projectV2Ids: [f.project().id],
        parentIssueId: f.issue(45).id,
      },
    ]);
    expect(statusSet(f)).toEqual([[561, "Бэклог"]]);
    expect(byOp(f, "AddBlockedBy")).toEqual([
      { issueId: f.issue(561).id, blockingIssueId: f.issue(49).id },
    ]);
    expect(r.out.split("\n")).toEqual([
      "Created #561 GitHub · Экспорт задач — https://github.com/miroshnik/elves/issues/561",
      "+ project «elves»: Status «Бэклог»",
      "+ subtask of epic #45",
      "+ blocked by #49",
    ]);
  });

  it("заголовок уже с префиксом эпика — префикс не удваивается", () => {
    const f = new FakeGitHub(REC);
    task(f, ["new", "--title", "GitHub · Экспорт задач", "--epic", "45"]);
    expect(byOp(f, "CreateIssue")[0].title).toBe("GitHub · Экспорт задач");
  });

  it("закрытый блокер пропускается — он уже не блокирует", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["new", "--title", "Экспорт", "--blocked-by", "46,49"]);
    expect(byOp(f, "AddBlockedBy").map((m) => m.blockingIssueId)).toEqual([
      f.issue(49).id,
    ]);
    expect(r.out).toContain("+ #46 is closed — doesn't block, skipped");
  });

  it("тело задачи — из файла --body-file", () => {
    const f = new FakeGitHub(REC);
    const file = new URL("../../lib/github-elves.json", import.meta.url)
      .pathname;
    task(f, ["new", "--title", "Экспорт", "--body-file", file]);
    expect(byOp(f, "CreateIssue")[0].body).toBe(readFileSync(file, "utf8"));
  });

  // в личном аккаунте типов issue нет — эпик помечается меткой epic, это единственное исключение
  it("эпик в личном аккаунте — метка epic вместо типа", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, [
      "new",
      "--title",
      "Импорт · Импорт задач из CSV",
      "--type",
      "Эпик",
    ]);
    expect(byOp(f, "CreateIssue")[0].labelIds).toEqual([
      f.taskContext.label.id,
    ]);
    expect(byOp(f, "CreateIssue")[0]).not.toHaveProperty("issueTypeId");
    expect(r.out).toContain("+ label «epic» — the type in a personal account");
  });

  it("метки epic в репозитории нет — создаёт её и ставит", () => {
    const f = new FakeGitHub(REC);
    f.taskContext.label = null;
    task(f, [
      "new",
      "--title",
      "Импорт · Импорт задач из CSV",
      "--type",
      "Эпик",
    ]);
    expect(byOp(f, "CreateLabel")).toEqual([
      {
        repositoryId: f.repo.id,
        name: "epic",
        color: "8250DF",
        description: "Эпик: большая задача с подзадачами",
      },
    ]);
    expect(byOp(f, "CreateIssue")[0].labelIds).toEqual([
      f.taskContext.label.id,
    ]);
  });

  it("задача и баг в личном аккаунте — без типа и без меток", () => {
    const f = new FakeGitHub(REC);
    task(f, ["new", "--title", "Экспорт", "--type", "Баг"]);
    expect(byOp(f, "CreateIssue").map((m) => Object.keys(m).sort())).toEqual([
      ["body", "projectV2Ids", "repositoryId", "title"],
    ]);
  });

  // канон требует Priority у открытой задачи (#682): агент, который его ставит, не теряет вызов — задача создаётся,
  // строка ○ говорит, что личный аккаунт приоритет и тип не хранит
  it("task new в личном аккаунте с --priority — задача создаётся, строка ○: личный аккаунт не хранит приоритет", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["new", "--title", "Экспорт", "--priority", "High"]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateIssue")[0]).not.toHaveProperty("issueFields");
    expect(r.out).toContain(
      "○ Priority «High» isn't kept: a personal account has no issue fields",
    );
  });

  it("task new в личном аккаунте с --type Bug — строка ○: личный аккаунт не хранит тип задачи", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["new", "--title", "Падает экспорт", "--type", "Bug"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "○ type «Баг» isn't kept: a personal account has no issue types, only an epic gets its label",
    );
    expect(task(f, ["new", "--title", "Импорт"]).out).not.toContain("○ type");
  });

  it("milestone — по названию среди открытых", () => {
    const f = new FakeGitHub(REC);
    const m = f.milestone("GitHub · 1 · Проект");
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--milestone",
      "GitHub · 1 · Проект",
    ]);
    expect(byOp(f, "CreateIssue")[0].milestoneId).toBe(m.id);
    expect(r.out).toContain("+ milestone «GitHub · 1 · Проект»");
  });

  /**
   * Заведённую задачу сессия с закреплённой задачей сама не возьмёт (`task status` откажет). Карточку новой сессии
   * запускал владелец кликом, и её работа выпадала из виду этой сессии (#546): теперь вывод велит спросить владельца,
   * ставить ли задачу в очередь, и даёт промпт исполнителя — на «да» сессия сразу запускает фонового субагента.
   */
  it("в сессии с закреплённой задачей «Next:» — вопрос владельцу, ставить ли новую задачу в очередь, и промпт её исполнителя", () => {
    const f = new FakeGitHub(REC);
    const io = inSession(scratch());
    expect(task(f, ["new", "--title", "Импорт"], REPO, io).out).not.toContain(
      "the session runs",
    );
    task(f, ["status", "49", "В работе"], REPO, io);
    const r = task(f, ["new", "--title", "Экспорт", "--epic", "45"], REPO, io);
    expect(r.code).toBe(0);
    const last = r.out.split("\n").at(-1)!;
    expect(last).toStartWith(
      `Next: the session runs miroshnik/elves#49; #562 isn't taken here — the question to the owner «queue #562?» — yes: ${EXECUTOR_AGENT}, ` +
        "its prompt: Задача #562 в miroshnik/elves (эпик #45): ты исполнитель сессии-диспетчера. Задание целиком печатает `bun --no-env-file ",
    );
    expect(last).toContain(
      "task queue --assignment 562 --repo miroshnik/elves`",
    );
  });

  // эпик заводят — владельца спрашивают, запускать ли диспетчера на его задачи, а не раздают карточки сессий (#546)
  it("эпик заведён — «Next:» велит спросить владельца, запускать ли диспетчера на задачи эпика, и называет команду очереди", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, [
      "new",
      "--title",
      "Импорт · Импорт задач из CSV",
      "--type",
      "Эпик",
    ]);
    expect(r.code).toBe(0);
    expect(r.out.split("\n").at(-1)).toMatch(
      /^Next: once its subtasks are created — the question to the owner «run the dispatcher on epic #561\?»; yes — bun --no-env-file \S+github\.ts task queue --epic 561 --repo miroshnik\/elves in this session, its executors — the plugin's agent elves:executor \(Agent with subagent_type: "elves:executor" — its own worktree, in the background\)\.$/,
    );
  });

  describe("ошибка до создания — задача не заводится наполовину", () => {
    const refused = (
      f: FakeGitHub,
      args: string[],
      message: string,
      repo = REPO,
    ) => {
      const r = task(f, ["new", ...args], repo);
      expect(r.code).toBe(2);
      expect(r.err).toContain(message);
      expect(f.mutations).toEqual([]);
    };

    it("--epic указывает не на эпик", () =>
      refused(
        new FakeGitHub(REC),
        ["--title", "Экспорт", "--epic", "47"],
        "#47 is not an epic (no epic label)",
      ));
    it("эпик закрыт", () => {
      const f = new FakeGitHub(REC);
      f.closed(45);
      refused(f, ["--title", "Экспорт", "--epic", "45"], "epic #45 is closed");
    });
    it("открытого milestone с таким названием нет", () =>
      refused(
        new FakeGitHub(REC),
        ["--title", "Экспорт", "--milestone", "Нет такого"],
        "no open milestone «Нет такого»",
      ));
    it("открытая задача с тем же заголовком уже есть — дубль не заводится", () => {
      const f = new FakeGitHub(REC);
      refused(
        f,
        ["--title", f.issue(49).title],
        "an open task with this title already exists: #49",
      );
    });
    it("в личном аккаунте чужое значение --priority — ошибка, как в организации", () =>
      refused(
        new FakeGitHub(REC),
        ["--title", "Экспорт", "--priority", "P1"],
        "--priority: Urgent, High, Medium, Low",
      ));
    it("блокера нет в репозитории", () =>
      refused(
        new FakeGitHub(REC),
        ["--title", "Экспорт", "--blocked-by", "999"],
        "no issue #999 in miroshnik/elves",
      ));
  });
});

/**
 * Задачу больше не оценивают (#835): оценка по аналогам попадала в ×0,5…×2 от факта в половине задач, а задачи идут
 * 15–30 минут. `task new` не зовёт actuals и не пишет комментарий «Оценка»; тип ветки ей был нужен только для аналогов.
 */
describe("task new — без оценки", () => {
  const spy =
    (calls: string[][]) => (cmd: string, args: string[], cwd?: string) =>
      cmd === "bun"
        ? (calls.push(args), { status: 0, stdout: "", stderr: "" })
        : realRun(cmd, args, cwd);

  it("`task new` создаёт задачу без оценки и без комментария оценки", () => {
    const f = new FakeGitHub(REC);
    const calls: string[][] = [];
    const r = task(f, ["new", "--title", "Экспорт", "--type", "Баг"], REPO, {
      run: spy(calls),
    });
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateIssue")).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(byOp(f, "AddComment")).toEqual([]);
    expect(r.out).not.toMatch(/estimate|Оценка/i);
  });

  it("`task new` принимает задачу без `--branch-type`", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["new", "--title", "Экспорт", "--body", "Что сделать"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateIssue").map((m) => m.title)).toEqual(["Экспорт"]);
    expect(statusSet(f)).toEqual([[561, "Бэклог"]]);
  });
});

const issueLabels = (f: FakeGitHub, n: number) =>
  f.issue(n).labels.nodes.map((l: { name: string }) => l.name);

const CAP = "0E8A16";

/** Метка решения ставится при создании: по ней задачу находят из спеки, а `actuals` — аналоги по тому же решению. */
describe("task new ставит метки решений — по имени решения, новое решение — `вид:имя`", () => {
  it("--labels ставит метки решений по имени; метки нет — создаётся с цветом вида", () => {
    const f = new FakeGitHub(REC);
    Object.assign(f.tree, { capabilities: ["billing"], standards: ["audit"] });
    const audit = f.label("audit", "1D76DB", "Решение: tests/standards/audit");
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--labels",
      "billing,audit",
    ]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateLabel")).toEqual([
      {
        repositoryId: f.repo.id,
        name: "billing",
        color: CAP,
        description: "Решение: tests/capabilities/billing",
      },
    ]);
    const billing = f.labels.find((l) => l.name === "billing")!;
    expect(byOp(f, "CreateIssue")[0].labelIds).toEqual([billing.id, audit.id]);
    expect(issueLabels(f, 561)).toEqual(["billing", "audit"]);
    expect(r.out).toContain("+ created label «billing»");
    expect(r.out).toContain("+ labels: billing, audit");
  });

  it("новое решение — `вид:имя`: метка с именем, строка называет решение новым", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--labels",
      "capability:export",
    ]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateLabel")).toEqual([
      {
        repositoryId: f.repo.id,
        name: "export",
        color: CAP,
        description: "Решение: tests/capabilities/export",
      },
    ]);
    expect(issueLabels(f, 561)).toEqual(["export"]);
    expect(r.out).toContain(
      "+ export — new decision: tests/capabilities/export is not in the default branch yet",
    );
  });

  it("метка не решения, которой нет в репозитории, — ошибка до создания задачи", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--labels",
      "capability:export,срочно",
    ]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("no label «срочно» in the repository");
    expect(r.err).toContain("a new decision — kind:name");
    expect(byOp(f, "CreateIssue")).toEqual([]);
    expect(byOp(f, "CreateLabel")).toEqual([]);
  });

  it("task new --epic — метки решений задачи добавляются эпику", () => {
    const f = new FakeGitHub(REC);
    f.tree.capabilities = ["billing"];
    f.label("срочно", "B60205");
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--epic",
      "45",
      "--labels",
      "billing,срочно",
    ]);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 45)).toEqual(["epic", "billing"]);
    expect(r.out).toContain("+ epic #45: billing");
  });

  /**
   * GitHub ставит на issue не больше 100 меток, мутация сверх предела падает целиком (#569), а объединение меток подзадач
   * у эпика копится до предела. Задача к этому времени уже заведена: падение оставляло эпик без её меток и без строки о
   * них (#574). PR ещё нет — выбора по утверждениям нет: по алфавиту, сколько помещается.
   */
  it("эпик у предела меток — ставит эпику, что помещается, остальное печатает, не падает", () => {
    const f = new FakeGitHub(REC);
    Object.assign(f.tree, {
      capabilities: ["billing", "export"],
      standards: ["audit"],
    });
    // у эпика 99 меток: epic и 98 решений прежних подзадач
    for (let i = 0; i < 98; i++) f.labelIssue(45, `прежнее-${i}`);
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--epic",
      "45",
      "--labels",
      "export,billing,audit",
    ]);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 561)).toEqual(["export", "billing", "audit"]);
    expect(issueLabels(f, 45)).toHaveLength(100);
    expect(issueLabels(f, 45).at(-1)).toBe("audit");
    expect(r.out).toContain("+ epic #45: audit");
    expect(r.out).toContain(
      "○ epic #45: 3 new decision labels, room for 1 (GitHub puts at most 100 on an issue, it has 99) — alphabetically, as many as fit",
    );
    expect(r.out).toContain("○ epic #45: no room — not set: billing, export");
  });

  // метка-разрез (описание «Разрез: …») — разрез задач проекта, а не метка решения, хотя имя у них одно (#343)
  it("метка-разрез с именем решения: `вид:имя` — ошибка до создания, по имени — обычная метка задачи, эпику не передаётся", () => {
    const f = new FakeGitHub(REC);
    f.tree.model = `export default { modules: { api: { path: "apps/api" } } };\n`;
    const api = f.label("api", "C5DEF5", "Разрез: приложения — API-сервер");
    const refused = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--labels",
      "architecture:api",
    ]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain(
      "label «api» is slice «приложения», not a decision label: decision api isn't labeled; the slice label — --labels api",
    );
    expect(f.mutations).toEqual([]);
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--epic",
      "45",
      "--labels",
      "api",
    ]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateIssue")[0].labelIds).toEqual([api.id]);
    expect(issueLabels(f, 45)).toEqual(["epic"]);
  });

  // у раздела нет своего лейбла — его правки помечают тему (#688): лейбл раздела задачу не найдёт
  it("task new --labels с именем раздела — ошибка до создания: лейбл у темы", () => {
    const f = new FakeGitHub(REC);
    f.tree.standards = ["forms"];
    f.tree.files = {
      "standards/forms": [
        "forms.md",
        "reset-button.md",
        "reset-button.test.ts",
      ],
    };
    // прежний лейбл раздела ещё в репозитории — project fix его не слил
    f.label("reset-button", "1D76DB", "Решение: tests/standards/reset-button");
    for (const labels of ["reset-button", "standard:reset-button"]) {
      const r = task(f, ["new", "--title", "Экспорт", "--labels", labels]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(
        "reset-button is a section of topic «forms»: the label is the topic's, a section has none — --labels forms",
      );
    }
    f.labels.splice(0);
    expect(
      task(f, ["new", "--title", "Экспорт", "--labels", "reset-button"]).err,
    ).toContain("--labels forms");
    expect(f.mutations).toEqual([]);
  });
});

/**
 * По метке «вопросы» в списке задач GitHub видно, какие ждут ответа владельца, а `task answer` снимает её с последним ответом.
 * Ставили её руками: в пилоте #471 диспетчер — у шести задач, и раз промахнулся номером, поставив её на PR (#536).
 * Метку ставит `task new` по разделу вопросов в описании — той же мутацией, что заводит задачу.
 */
describe("task new ставит метку «вопросы», когда в описании есть открытый вопрос", () => {
  const OPEN =
    "Что сделать.\n\n## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV.\n2. Кодировка?\n3. Разделитель?\n   - запятая\n";
  const QUESTIONS = {
    color: "FBCA04",
    description: "Есть открытые вопросы в разделе «## Вопросы»",
  };

  it("task new с открытым вопросом в описании ставит задаче метку «вопросы»", () => {
    const f = new FakeGitHub(REC);
    Object.assign(f.tree, { capabilities: ["billing"] });
    const billing = f.label(
      "billing",
      CAP,
      "Решение: tests/capabilities/billing",
    );
    const questions = f.label(
      "вопросы",
      QUESTIONS.color,
      QUESTIONS.description,
    );
    const r = task(f, [
      "new",
      "--title",
      "Экспорт",
      "--body",
      OPEN,
      "--labels",
      "billing",
    ]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateLabel")).toEqual([]);
    expect(byOp(f, "CreateIssue")[0].labelIds).toEqual([
      billing.id,
      questions.id,
    ]);
    expect(issueLabels(f, 561)).toEqual(["billing", "вопросы"]);
    expect(r.out).toContain(
      "+ label «вопросы» — open questions in the description: 2, 3",
    );
  });

  it("task new без раздела вопросов или со всеми отвеченными вопросами метку не ставит", () => {
    const bodies = [
      [],
      ["--body", "Что сделать."],
      [
        "--body",
        "## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV.\n2. ✅ авто Кодировка? **Ответ:** UTF-8.\n",
      ],
    ];
    for (const body of bodies) {
      const f = new FakeGitHub(REC);
      f.label("вопросы", QUESTIONS.color, QUESTIONS.description);
      const r = task(f, ["new", "--title", "Экспорт", ...body]);
      expect(r.code).toBe(0);
      expect(byOp(f, "CreateIssue")[0]).not.toHaveProperty("labelIds");
      expect(issueLabels(f, 561)).toEqual([]);
      expect(r.out).not.toContain("вопросы");
    }
  });

  it("метки «вопросы» в репозитории нет — task new создаёт её и ставит", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["new", "--title", "Экспорт", "--body", OPEN]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateLabel")).toEqual([
      { repositoryId: f.repo.id, name: "вопросы", ...QUESTIONS },
    ]);
    expect(issueLabels(f, 561)).toEqual(["вопросы"]);
    expect(r.out).toContain("+ created label «вопросы»");
  });
});

const HEAD = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
// модель в голове PR: модуль web — весь src, domain — его подкаталог и ещё один каталог
const MODEL = `export default { modules: {
  web: { path: "src", purpose: "приложение" },
  domain: { path: ["src/domain", "lib/domain"], purpose: "правила" },
} };
`;
function prLabels(f: FakeGitHub, number: number) {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(["pr", "labels", String(number), "--repo", REPO], {
    gh: f.gh,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: {},
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/**
 * Метки решений задачи ставит её PR: какие папки спеки и модули модели он меняет, те решения задача и трогала.
 * Эпик копит метки подзадач — по нему видно, каких решений касается вся большая задача.
 */
describe("pr labels ставит задаче метки решений по диффу PR, эпику — объединение", () => {
  it("задача из «Closes #N» получает метки решений по папкам спеки в диффе PR", () => {
    const f = new FakeGitHub(REC);
    f.label("billing", CAP, "Решение: tests/capabilities/billing");
    f.label("audit", "1D76DB", "Решение: tests/standards/audit");
    const files = [
      "tests/capabilities/billing/billing.test.ts",
      "tests/capabilities/billing/billing.md",
      "tests/standards/audit/eslint.ts",
      "tests/lib/fake.ts",
      "README.md",
    ];
    f.prs[120] = { files, closes: [49], head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 49)).toEqual(["audit", "billing"]);
    expect(r.out).toContain("+ #49: audit, billing");
  });

  it("изменённый код — метка модуля модели из головы PR, путь модуля — самый длинный подходящий", () => {
    const f = new FakeGitHub(REC);
    f.prs[120] = {
      files: [
        "src/domain/invoice.ts",
        "src/web/page.tsx",
        "lib/domain/money.ts",
        "docs/readme.md",
      ],
      closes: [49],
      head: HEAD,
      model: MODEL,
    };
    expect(prLabels(f, 120).code).toBe(0);
    expect(issueLabels(f, 49)).toEqual(["domain", "web"]);
  });

  it("pr labels: файл раздела даёт лейбл его темы", () => {
    const f = new FakeGitHub(REC);
    const files = [
      "tests/standards/forms/reset-button.test.ts",
      "tests/standards/forms/reset-button.md",
      "tests/capabilities/orders/persistence.e2e.ts",
    ];
    f.prs[120] = { files, closes: [49], head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(r.out).toContain("PR #120 → #49: forms, orders");
    expect(issueLabels(f, 49)).toEqual(["forms", "orders"]);
    expect(f.labels.map((l) => l.name).sort()).toEqual(["forms", "orders"]);
  });

  it("метки решения нет в репозитории — создаётся с цветом вида", () => {
    const f = new FakeGitHub(REC);
    f.prs[120] = {
      files: ["tests/capabilities/billing/billing.test.ts"],
      closes: [49],
      head: HEAD,
      model: null,
    };
    const r = prLabels(f, 120);
    expect(byOp(f, "CreateLabel")).toEqual([
      {
        repositoryId: f.repo.id,
        name: "billing",
        color: CAP,
        description: "Решение: tests/capabilities/billing",
      },
    ]);
    expect(r.out).toContain("+ created label «billing»");
  });

  it("прежняя метка решения, которого нет в диффе, — не снимается, строка в выводе", () => {
    const f = new FakeGitHub(REC);
    f.label("old", CAP, "Решение: tests/capabilities/old");
    f.label("срочно", "B60205");
    f.labelIssue(49, "old");
    f.labelIssue(49, "срочно");
    f.prs[120] = {
      files: ["tests/capabilities/billing/billing.test.ts"],
      closes: [49],
      head: HEAD,
      model: null,
    };
    const r = prLabels(f, 120);
    expect(issueLabels(f, 49)).toEqual(["old", "срочно", "billing"]);
    expect(r.out).toContain(
      "= #49: old — the decision is not in the PR diff, the label stays",
    );
    expect(r.out).not.toContain("= #49: срочно");
  });

  // механическая правка решение не меняет: её метка — шум, который в проекте с массовыми правками чистят руками (#192)
  it("переименование файла в папке решения не даёт метку этого решения", () => {
    const f = new FakeGitHub(REC);
    const files = [
      {
        path: "tests/capabilities/billing/invoice.test.ts",
        changeType: "RENAMED",
        additions: 0,
        deletions: 0,
      },
      {
        path: "tests/capabilities/export/export.test.ts",
        changeType: "RENAMED",
        additions: 3,
        deletions: 1,
      },
    ];
    f.prs[120] = { files, closes: [49], head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 49)).toEqual(["export"]);
    expect(r.out).toContain("PR #120 → #49: export");
    expect(r.out).toContain("○ billing — only a mechanical edit");
  });

  it("правка только файлов `exceptions/` не даёт метку решения", () => {
    const f = new FakeGitHub(REC);
    f.label("audit", "1D76DB", "Решение: tests/standards/audit");
    const files = [
      {
        path: "tests/standards/audit/exceptions/importLegacy.json",
        changeType: "DELETED",
        additions: 0,
        deletions: 5,
      },
      {
        path: "tests/standards/audit/exceptions/createInvoice.json",
        changeType: "ADDED",
        additions: 5,
        deletions: 0,
      },
    ];
    f.prs[120] = { files, closes: [49], head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(f.mutations).toEqual([]);
    expect(r.out).toContain("○ audit — only a mechanical edit");
  });

  // исключений названий больше нет (#447): удаление оставшегося каталога в папке каждого решения — не правка решений
  it("`pr labels`: удаление оставшихся файлов `names.exceptions/` не даёт метку решения", () => {
    const f = new FakeGitHub(REC);
    f.label("billing", CAP, "Решение: tests/capabilities/billing");
    const files = [
      {
        path: "tests/capabilities/billing/names.exceptions/returns-201.json",
        changeType: "DELETED",
        additions: 0,
        deletions: 6,
      },
    ];
    f.prs[120] = { files, closes: [49], head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(f.mutations).toEqual([]);
    expect(r.out).toContain("○ billing — only a mechanical edit");
  });

  it("удалённые файлы не дают метку ни решению, ни модулю модели", () => {
    const f = new FakeGitHub(REC);
    const files = [
      {
        path: "tests/capabilities/legacy/legacy.test.ts",
        changeType: "DELETED",
        additions: 0,
        deletions: 40,
      },
      {
        path: "src/domain/old.ts",
        changeType: "DELETED",
        additions: 0,
        deletions: 12,
      },
      {
        path: "src/web/page.tsx",
        changeType: "MODIFIED",
        additions: 2,
        deletions: 2,
      },
    ];
    f.prs[120] = { files, closes: [49], head: HEAD, model: MODEL };
    const r = prLabels(f, 120);
    expect(issueLabels(f, 49)).toEqual(["web"]);
    expect(r.out).toContain("○ domain — only a mechanical edit");
    expect(r.out).toContain("○ legacy — only a mechanical edit");
  });

  // сторож от перекоррекции: механический файл не отменяет содержательную правку решения
  it("механическая правка рядом с содержательной в той же папке — метка решения ставится", () => {
    const f = new FakeGitHub(REC);
    const files = [
      {
        path: "tests/capabilities/billing/billing.test.ts",
        changeType: "MODIFIED",
        additions: 5,
        deletions: 0,
      },
      {
        path: "tests/capabilities/billing/exceptions/a.json",
        changeType: "MODIFIED",
        additions: 1,
        deletions: 0,
      },
    ];
    f.prs[120] = { files, closes: [49], head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(issueLabels(f, 49)).toEqual(["billing"]);
    expect(r.out).not.toContain("○ billing");
  });

  it("эпик задачи получает метки подзадачи — объединение", () => {
    const f = new FakeGitHub(REC);
    f.label("export", CAP, "Решение: tests/capabilities/export");
    f.labelIssue(45, "export");
    f.prs[120] = {
      files: [
        "tests/capabilities/billing/billing.test.ts",
        "tests/capabilities/export/export.test.ts",
      ],
      closes: [47],
      head: HEAD,
      model: null,
    };
    const r = prLabels(f, 120);
    expect(issueLabels(f, 47)).toEqual(["billing", "export"]);
    expect(issueLabels(f, 45)).toEqual(["epic", "export", "billing"]);
    expect(r.out).toContain("+ epic #45: billing");
  });

  // модуль web модели и метка-разрез web команды — одно имя, разный смысл: метка решения модулю не нужна (#343)
  it("модуль модели в диффе, его имя у метки-разреза — строка ○, метка-разрез задаче и эпику не ставится", () => {
    const f = new FakeGitHub(REC);
    f.label("web", "C5DEF5", "Разрез: приложения");
    f.prs[120] = {
      files: ["src/domain/invoice.ts", "src/web/page.tsx"],
      closes: [47],
      head: HEAD,
      model: MODEL,
    };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 47)).toEqual(["domain"]);
    expect(issueLabels(f, 45)).toEqual(["epic", "domain"]);
    expect(r.out).toContain("PR #120 → #47: domain");
    expect(r.out).toContain(
      "○ web — label «web» is slice «приложения», not a decision label: not set",
    );
  });

  /**
   * GitHub ставит на issue не больше 100 меток, и мутация сверх предела падает целиком (#569): PR, задевший почти все
   * решения (смена раннера переписывает тела всех тестов), оставлял задачу без единой новой метки. Не помещается — метку
   * получают решения, чьи утверждения PR меняет: `<тема>.md`, `<раздел>.md` или имена тестов (раздел спеки тела PR), — по алфавиту,
   * сколько помещается.
   */
  it("решений в диффе больше, чем помещается меток, — ставит, что помещается, остальное печатает, не падает", () => {
    const f = new FakeGitHub(REC);
    // меток у задачи больше, чем отдаёт первая страница в 20
    for (let i = 0; i < 30; i++) f.labelIssue(49, `тема-${i}`);
    const names = Array.from(
      { length: 80 },
      (_, i) => `d${String(i).padStart(2, "0")}`,
    );
    // тела тестов 80 решений, у d79 — ещё и описание темы, у d72 — описание её раздела
    const files = [
      ...names.map((n) => `tests/capabilities/${n}/${n}.test.ts`),
      "tests/capabilities/d79/d79.md",
      "tests/capabilities/d72/persistence.md",
    ];
    // имена тестов меняют 72 решения — сводкой по папкам, как её пишет spec-diff
    const body = [
      "Closes #49",
      "",
      "## Спека (тесты)",
      "",
      "| Папка | Удалены | Изменены | Добавлены |",
      "|---|--:|--:|--:|",
      ...names
        .slice(0, 72)
        .map((n) => `| \`tests/capabilities/${n}\` | 0 | 1 | 0 |`),
      "| **Всего** | 0 | 72 | 0 |",
    ].join("\n");
    f.prs[120] = { files, closes: [49], body, head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 49)).toHaveLength(100);
    expect(issueLabels(f, 49).slice(30)).toEqual(names.slice(0, 70));
    expect(r.out).toContain(
      "○ #49: 80 new decision labels, room for 70 (GitHub puts at most 100 on an issue, it has 30) — only decisions whose <topic>.md, <section>.md or test names the PR changes; test bodies and code only, no label: d73, d74, d75, d76, d77, d78",
    );
    expect(r.out).toContain("○ #49: no room — not set: d70, d71, d72, d79");
  });

  it("эпик у предела меток — новые решения подзадачи печатаются, а не роняют команду", () => {
    const f = new FakeGitHub(REC);
    // у эпика 99 меток: epic и 98 решений прежних подзадач
    for (let i = 0; i < 98; i++) f.labelIssue(45, `прежнее-${i}`);
    const files = [
      "tests/capabilities/billing/billing.test.ts",
      "tests/capabilities/export/export.test.ts",
      "tests/standards/audit/audit.test.ts",
    ];
    const body = [
      "Closes #47",
      "",
      "## Спека (тесты)",
      "",
      "**Добавлены (2):**",
      "",
      "- `tests/standards/audit` · правило держит импорт",
      "- `tests/capabilities/billing` · счёт выставляется в конце месяца",
      "",
      // исключение — не утверждение решения
      "**Исключения — добавлено (1):**",
      "",
      "- `tests/capabilities/export` · importLegacy (#12) — старый импорт",
      "",
      "## Прочее",
      "",
      "- `tests/capabilities/export` · вне раздела спеки — не имя теста",
    ].join("\n");
    f.prs[120] = { files, closes: [47], body, head: HEAD, model: null };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 47)).toEqual(["audit", "billing", "export"]);
    expect(issueLabels(f, 45)).toHaveLength(100);
    expect(issueLabels(f, 45).at(-1)).toBe("audit");
    expect(r.out).toContain(
      "○ epic #45: 3 new decision labels, room for 1 (GitHub puts at most 100 on an issue, it has 99) — only decisions whose <topic>.md, <section>.md or test names the PR changes; test bodies and code only, no label: export",
    );
    expect(r.out).toContain("○ epic #45: no room — not set: billing");
  });

  // GitHub связывает PR с задачей не сразу после создания: pr labels зовут как раз тогда (#164)
  it("связь PR с задачей ещё не появилась — задачи берутся из «Closes #N» в теле PR", () => {
    const f = new FakeGitHub(REC);
    f.prs[120] = {
      files: ["tests/capabilities/billing/billing.test.ts"],
      closes: [],
      body: "Экспорт счетов.\n\nCloses #49, fixes #47, #45",
      head: HEAD,
      model: null,
    };
    const r = prLabels(f, 120);
    expect(r.code).toBe(0);
    expect(issueLabels(f, 49)).toEqual(["billing"]);
    expect(issueLabels(f, 47)).toEqual(["billing"]);
    // «, #45» без ключевого слова GitHub не закрывает: задачи PR — только #49 и #47 (#45 — их эпик)
    expect(r.out).toContain("PR #120 → #49, #47: billing");
  });

  it("PR без «Closes #N» — ошибка, ничего не меняется", () => {
    const f = new FakeGitHub(REC);
    f.prs[120] = {
      files: ["tests/capabilities/billing/billing.test.ts"],
      closes: [],
      head: HEAD,
      model: null,
    };
    const r = prLabels(f, 120);
    expect(r.code).toBe(2);
    expect(r.err).toContain("PR #120 has no «Closes #N»");
    expect(f.mutations).toEqual([]);
  });
});

describe("В организации задача получает тип issue и Priority, эпик — не ниже подзадачи", () => {
  const org = () => new FakeGitHub(asOrg(REC));

  it("тип issue организации и Priority Medium по умолчанию — в той же мутации, что и задача", () => {
    const f = org();
    const r = task(f, ["new", "--title", "Экспорт"], ORG);
    expect(byOp(f, "CreateIssue")[0]).toMatchObject({
      issueTypeId: "IT_1",
      issueFields: [
        { fieldId: "IFSS_priority", singleSelectOptionId: "IFO_medium" },
      ],
    });
    expect(r.out).toContain("+ type «Задача»");
    expect(r.out).toContain("+ Priority «Medium»");
  });

  it("task new в организации с --priority High — у задачи Priority High, как прежде", () => {
    const f = org();
    const r = task(
      f,
      [
        "new",
        "--title",
        "Падает экспорт",
        "--type",
        "Bug",
        "--priority",
        "High",
      ],
      ORG,
    );
    expect(byOp(f, "CreateIssue")[0]).toMatchObject({
      issueTypeId: "IT_2",
      issueFields: [
        { fieldId: "IFSS_priority", singleSelectOptionId: "IFO_high" },
      ],
    });
    expect(r.out).toContain("+ Priority «High»");
    expect(r.out).not.toContain("○");
  });

  it("подзадача срочнее эпика — Priority эпика поднимается до неё; не срочнее — эпик не трогается", () => {
    const f = org();
    f.setPriority(45, "Low");
    const r = task(
      f,
      ["new", "--title", "Экспорт", "--epic", "45", "--priority", "High"],
      ORG,
    );
    expect(byOp(f, "SetIssueField")).toEqual([
      {
        issueId: f.issue(45).id,
        issueFields: [
          { fieldId: "IFSS_priority", singleSelectOptionId: "IFO_high" },
        ],
      },
    ]);
    expect(r.out).toContain("+ Priority of epic #45: Low → High");
    task(
      f,
      ["new", "--title", "Импорт", "--epic", "45", "--priority", "Medium"],
      ORG,
    );
    expect(byOp(f, "SetIssueField")).toHaveLength(1);
  });

  it("выключенный тип или чужое значение Priority — ошибка до создания", () => {
    const f = org();
    f.repo.owner.issueTypes.nodes.find(
      (t: { name: string }) => t.name === "Баг",
    ).isEnabled = false;
    expect(
      task(f, ["new", "--title", "Экспорт", "--type", "Баг"], ORG).err,
    ).toContain(
      "the organization has no enabled type «Баг» — github project fix",
    );
    expect(
      task(f, ["new", "--title", "Экспорт", "--priority", "P1"], ORG).err,
    ).toContain("--priority: Urgent, High, Medium, Low");
    expect(f.mutations).toEqual([]);
  });
});

describe("task status двигает задачу по доске, эпик — следом", () => {
  it("подзадача «В работе» — эпик из Бэклог тоже «В работе»: взята первая подзадача", () => {
    const f = new FakeGitHub(REC);
    f.status(45, "Бэклог");
    const r = task(f, ["status", "47", "В работе"]);
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([
      [47, "В работе"],
      [45, "В работе"],
    ]);
    expect(r.out).toContain(
      "+ epic #45: Status «В работе» — the first subtask is taken",
    );
  });

  it("эпик уже в работе — не трогается", () => {
    const f = new FakeGitHub(REC);
    f.status(45, "В работе");
    task(f, ["status", "47", "В работе"]);
    expect(statusSet(f)).toEqual([[47, "В работе"]]);
  });

  it("задача вне проекта — добавляется и получает статус", () => {
    const f = new FakeGitHub(REC);
    f.items().splice(f.items().indexOf(f.item(49)), 1);
    const r = task(f, ["status", "#49", "Бэклог"]);
    expect(byOp(f, "AddItem")).toEqual([
      { projectId: f.project().id, contentId: f.issue(49).id },
    ]);
    expect(r.out).toContain("+ #49: Status «Бэклог» (added to the project)");
  });

  it("последняя подзадача закрыта и в Готово — подсказка закрыть эпик", () => {
    const f = new FakeGitHub(REC);
    f.closed(47);
    const r = task(f, ["status", "47", "Готово"]);
    expect(r.out).toContain(
      "Next: all subtasks of epic #45 are closed — close the epic and set it to «Готово».",
    );
  });

  it("статус не из канона — ошибка, ничего не меняется", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["status", "47", "Сделано"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("status: Бэклог, В работе, Готово");
    expect(f.mutations).toEqual([]);
  });
});

/**
 * Сессия ведёт одну задачу: по сессии `actuals` считает факт, а вторая задача в той же сессии отдаёт своё время первой.
 * Правило прозой не держалось, поэтому первая задача «В работе» закрепляется за сессией файлом
 * `<каталог конфигурации>/sessions/<CLAUDE_CODE_SESSION_ID>`, другой задаче скрипт отказывает до изменений. Закрепление
 * не снимает ни одна команда: ошибочное убирает человек, удалив файл.
 */
describe("task status берёт в работу одну задачу на сессию", () => {
  it("первая задача «В работе» закрепляется за сессией — файл sessions/<id сессии> в каталоге конфигурации называет owner/repo#N", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    const r = task(f, ["status", "49", "В работе"], REPO, inSession(config));
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(pinned(config)).toBe("miroshnik/elves#49");
  });

  it("другая задача «В работе» в той же сессии — отказ (код 2) до изменений: закреплённая задача, вопрос владельцу о постановке в очередь с промптом исполнителя и файл закрепления — одной строкой", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    task(f, ["status", "49", "В работе"], REPO, inSession(config));
    const r = task(f, ["status", "42", "В работе"], REPO, inSession(config));
    expect(r.code).toBe(2);
    expect(r.err.split("\n")).toHaveLength(1);
    expect(r.err).toStartWith(
      `error: the session runs miroshnik/elves#49; #42 isn't taken here — the question to the owner «queue #42?» — yes: ${EXECUTOR_AGENT}, ` +
        "its prompt: Задача #42 в miroshnik/elves: ты исполнитель сессии-диспетчера. Задание целиком печатает `bun --no-env-file ",
    );
    expect(r.err).toContain(
      "task queue --assignment 42 --repo miroshnik/elves`",
    );
    expect(r.err).toEndWith(
      ` (pin: ${pinFile(config)} — a mistaken one is removed by a human)`,
    );
    expect(r.out).toBe("");
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(f.mutations).toHaveLength(1);
    expect(pinned(config)).toBe("miroshnik/elves#49");
  });

  it("та же задача «В работе» повторно — без отказа", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    task(f, ["status", "49", "В работе"], REPO, inSession(config));
    const r = task(f, ["status", "49", "В работе"], REPO, inSession(config));
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([
      [49, "В работе"],
      [49, "В работе"],
    ]);
  });

  // строку не по форме actuals не считает закреплением — сессия свободна и для github (tests/standards/scripts/session-pin)
  it("файл закрепления не по форме owner/repo#N — сессия свободна: «В работе» перезаписывает его задачей со строкой ○", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    mkdirSync(path.join(config, "sessions"), { recursive: true });
    writeFileSync(pinFile(config), "49\n");
    const r = task(f, ["status", "42", "В работе"], REPO, inSession(config));
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `○ the session pin ${pinFile(config)} held «49», not owner/repo#N — replaced with miroshnik/elves#42`,
    );
    expect(statusSet(f)).toEqual([[42, "В работе"]]);
    expect(pinned(config)).toBe("miroshnik/elves#42");
  });

  it("задача с тем же номером в другом репозитории — другая задача: отказ", () => {
    const config = scratch();
    task(
      new FakeGitHub(REC),
      ["status", "49", "В работе"],
      REPO,
      inSession(config),
    );
    const other = new FakeGitHub(asOrg(REC));
    const r = task(other, ["status", "49", "В работе"], ORG, inSession(config));
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "the session runs miroshnik/elves#49; #49 isn't taken here — the question to the owner «queue #49?»",
    );
    expect(other.mutations).toEqual([]);
  });

  // сессия эпика планирует и раздаёт подзадачи, а статус эпику ставит и сама команда — с первой подзадачей
  it("эпик не закрепляется — после него сессия берёт подзадачу", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    expect(
      task(f, ["status", "45", "В работе"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(existsSync(pinFile(config))).toBe(false);
    expect(
      task(f, ["status", "47", "В работе"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(pinned(config)).toBe("miroshnik/elves#47");
  });

  it("«Бэклог» и «Готово» другой задаче — без отказа: закрепляет только «В работе»", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    task(f, ["status", "49", "В работе"], REPO, inSession(config));
    expect(
      task(f, ["status", "42", "Бэклог"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(
      task(f, ["status", "42", "Готово"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(statusSet(f)).toEqual([
      [49, "В работе"],
      [42, "Бэклог"],
      [42, "Готово"],
    ]);
    expect(pinned(config)).toBe("miroshnik/elves#49");
  });

  it("закрепление не снимают ни «Готово», ни task close — другая задача после них всё равно отказ", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    const io = inSession(config);
    task(f, ["status", "49", "В работе"], REPO, io);
    expect(task(f, ["status", "49", "Готово"], REPO, io).code).toBe(0);
    expect(task(f, ["status", "42", "В работе"], REPO, io).code).toBe(2);
    f.prs[77] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    };
    expect(
      task(f, ["close", "49", "--no-git"], REPO, {
        ...io,
        run: () => ({ status: 0, stdout: "Факт: …\n", stderr: "" }),
      }).code,
    ).toBe(0);
    expect(task(f, ["status", "42", "В работе"], REPO, io).code).toBe(2);
    expect(pinned(config)).toBe("miroshnik/elves#49");
  });

  // ключ — id сессии, а не чекаут и не машина: параллельные сессии делят каталог конфигурации
  it("другая сессия с тем же каталогом конфигурации берёт другую задачу без отказа", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    const neighbour = "7d9e2a44-1c3b-4e6f-8a70-5b2c9d1e3f08";
    task(f, ["status", "49", "В работе"], REPO, inSession(config));
    expect(
      task(f, ["status", "42", "В работе"], REPO, inSession(config, neighbour))
        .code,
    ).toBe(0);
    expect(pinned(config)).toBe("miroshnik/elves#49");
    expect(pinned(config, neighbour)).toBe("miroshnik/elves#42");
  });

  // id сессии даёт Bash-инструмент Claude Code; у другого агента его нет — статус важнее гарда
  it("CLAUDE_CODE_SESSION_ID нет — статус ставится, строка «session not recognized», файла нет", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    const io = { env: { ELVES_CONFIG_DIR: config } };
    const r = task(f, ["status", "49", "В работе"], REPO, io);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "○ session not recognized (no CLAUDE_CODE_SESSION_ID) — the task isn't pinned",
    );
    expect(task(f, ["status", "42", "В работе"], REPO, io).code).toBe(0);
    expect(statusSet(f)).toEqual([
      [49, "В работе"],
      [42, "В работе"],
    ]);
    expect(existsSync(path.join(config, "sessions"))).toBe(false);
  });

  // каталог конфигурации бывает симлинком на личный чекаут (ELVES_PRIVATE при install -g)
  it("каталог конфигурации — чекаут git: закрепления в него не коммитятся — sessions/ закрыт своим .gitignore", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    const repo = gitRepo(config);
    repo.commit({ "repos.json": "{}\n" }, "init");
    expect(
      task(f, ["status", "49", "В работе"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(existsSync(pinFile(config))).toBe(true);
    expect(repo.git("status", "--porcelain", "--untracked-files=all")).toBe("");
  });
});

// чекаут сессии — worktree от origin/main с upstream, как его заводит инструмент: .git/config — общий с основным чекаутом;
// `auto` — режим проекта в его манифесте, `at` — каталог чекаута: у исполнителя диспетчера — worktree агента (`EXECUTOR`)
const EXECUTOR = "main/.claude/worktrees/agent-a0008f7e219bfb5c5";
function worktree(name = REPO, auto = false, at = "wt") {
  const { dir, cleanup } = tmpDir();
  temp.push(cleanup);
  const origin = path.join(dir, `${name}.git`);
  mkdirSync(path.dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const main = path.join(dir, "main");
  mkdirSync(main);
  const repo = gitRepo(main);
  repo.commit(
    {
      "README.md": "x\n",
      ".agents/elves.json": `${JSON.stringify({ language: "ru", ...(auto ? { auto } : {}) })}\n`,
    },
    "init",
  );
  repo.git("remote", "add", "origin", origin);
  repo.git("push", "-q", "-u", "origin", "main");
  const work = path.join(dir, at);
  repo.git(
    "worktree",
    "add",
    "-q",
    "--track",
    "-b",
    "claude/x-1",
    work,
    "origin/main",
  );
  // путь блокировки — как его называет git: настоящий, без симлинков временного каталога (/var → /private/var на macOS)
  return {
    work,
    main,
    lock: path.join(realpathSync(main), ".git", "config.lock"),
  };
}

/**
 * Ветку worktree (`claude/<слаг>-<хеш>`) агент переименовывал в ветку задачи сам, `git branch -m`, — и 11 раз получал
 * `could not lock config file .git/config` (#438): `.git/config` общий у всех worktree репозитория, его держит git
 * другого чекаута. git переименовывает ссылку, а секцию ветки в конфиге (upstream) — нет, код 128; повтор `git branch
 * -m` старого имени уже не находит. `task status N "В работе" --branch <ветка задачи>` переименовывает тем же вызовом,
 * что берёт задачу, и повторяет запись секции, пока конфиг занят.
 */
describe("task status --branch переименовывает ветку worktree в ветку задачи", () => {
  const config = (cwd: string, key: string) => {
    try {
      return execFileSync("git", ["config", "--get", key], {
        cwd,
        encoding: "utf8",
      }).trim();
    } catch {
      return null;
    }
  };

  it("ветка worktree переименована в ветку задачи вместе с её настройкой — upstream остался у ветки", () => {
    const { work } = worktree();
    const f = new FakeGitHub(REC);
    const r = task(
      f,
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: work },
    );
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(git(work, "branch", "--show-current")).toBe("fix/49-config-lock");
    expect(config(work, "branch.fix/49-config-lock.merge")).toBe(
      "refs/heads/main",
    );
    expect(config(work, "branch.claude/x-1.merge")).toBe(null);
    expect(r.out).toContain("+ branch claude/x-1 → fix/49-config-lock");
  });

  // клон, сделанный до переименования репозитория, — его чекаут, хотя origin называет прежнее имя (#560)
  it("origin чекаута называет прежнее имя переименованного репозитория — это его чекаут: ветка переименована", () => {
    const { work } = worktree("miroshnik/old-name");
    const f = new FakeGitHub(REC);
    f.formerNames = ["miroshnik/old-name"];
    const r = task(
      f,
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: work },
    );
    expect(r.code).toBe(0);
    expect(git(work, "branch", "--show-current")).toBe("fix/49-config-lock");
    expect(r.out).toContain("+ branch claude/x-1 → fix/49-config-lock");
  });

  it("блокировка .git/config при переименовании ветки — повтор, ветка и её настройка переименованы", () => {
    const { work, lock } = worktree();
    writeFileSync(lock, "");
    let waits = 0;
    // git другого чекаута отпускает конфиг через две паузы
    const sleep = () => void (++waits === 2 && rmSync(lock));
    const r = task(
      new FakeGitHub(REC),
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: work, sleep },
    );
    expect(r.code).toBe(0);
    expect(waits).toBe(2);
    expect(git(work, "branch", "--show-current")).toBe("fix/49-config-lock");
    expect(config(work, "branch.fix/49-config-lock.merge")).toBe(
      "refs/heads/main",
    );
    expect(config(work, "branch.claude/x-1.merge")).toBe(null);
    expect(r.out).toContain(
      "+ branch claude/x-1 → fix/49-config-lock (.git/config was locked: 2 retries)",
    );
  });

  it("блокировка не снята за время повторов — ветка переименована, строка ! с файлом блокировки и командой, которая доделает настройку; код 1, блокировка не тронута", () => {
    const { work, lock } = worktree();
    writeFileSync(lock, "");
    let waits = 0;
    const f = new FakeGitHub(REC);
    const r = task(
      f,
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: work, sleep: () => void waits++ },
    );
    expect(r.code).toBe(1);
    expect(waits).toBe(19);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(git(work, "branch", "--show-current")).toBe("fix/49-config-lock");
    expect(existsSync(lock)).toBe(true);
    expect(r.out).toMatch(
      new RegExp(
        `^! branch renamed to fix/49-config-lock, its section in \\.git/config is not: ${lock.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is held by another git process \\(\\d+ s\\) — not removed; finish: git config --rename-section branch\\.claude/x-1 branch\\.fix/49-config-lock$`,
        "m",
      ),
    );
  });

  /**
   * git 2.56 на занятом `.git/config` сам повторяет захват `core.configLockTimeout` — по умолчанию 1 с — и лишь затем
   * отвечает «could not lock config file» (#905: в CI, git 2.56.1 раннера, — 1,1 с на попытку и 22 с на тест выше; git
   * 2.52 и Apple Git 2.54 отвечают сразу). git здесь настоящий, его ожидание — модель поверх него на любой версии: вызов,
   * упавший на блокировке, ждал столько, сколько велит настройка, которую читает сам git с `-c` этого вызова.
   */
  function gitWaitingOnLock() {
    let locked = 0;
    let waitedMs = 0;
    const run = (cmd: string, args: string[], cwd?: string) => {
      const r = noActuals(cmd, args, cwd);
      if (cmd !== "git" || !/could not lock config file/.test(r.stderr))
        return r;
      const opts: string[] = [];
      for (let i = 0; args[i] === "-c"; i += 2) opts.push("-c", args[i + 1]!);
      const timeout = realRun(
        "git",
        [...opts, "config", "--get", "core.configLockTimeout"],
        cwd,
      );
      locked++;
      waitedMs += timeout.status === 0 ? Number(timeout.stdout.trim()) : 1000;
      return r;
    };
    return { run, locked: () => locked, waitedMs: () => waitedMs };
  }

  it("повторы на заблокированном `.git/config` ждут только свои паузы — N попыток идут за время N вызовов git без ожидания внутри git", () => {
    const { work, lock } = worktree();
    writeFileSync(lock, "");
    let waits = 0;
    const waiting = gitWaitingOnLock();
    const r = task(
      new FakeGitHub(REC),
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: waiting.run, cwd: work, sleep: () => void waits++ },
    );
    expect(r.code).toBe(1);
    expect(waiting.locked()).toBe(20);
    expect(waits).toBe(19);
    expect(waiting.waitedMs()).toBe(0);
  });

  it("ошибка git не из-за блокировки — без повторов: строка !, код 1", () => {
    const { work } = worktree();
    git(work, "branch", "fix/49-config-lock", "origin/main");
    let waits = 0;
    const r = task(
      new FakeGitHub(REC),
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: work, sleep: () => void waits++ },
    );
    expect(r.code).toBe(1);
    expect(waits).toBe(0);
    expect(git(work, "branch", "--show-current")).toBe("claude/x-1");
    expect(r.out).toContain(
      "! git branch -m claude/x-1 fix/49-config-lock: fatal: a branch named 'fix/49-config-lock' already exists",
    );
  });

  it("повторный вызов на ветке задачи — без изменений: строка =", () => {
    const { work } = worktree();
    const args = ["status", "49", "В работе", "--branch", "fix/49-config-lock"];
    task(new FakeGitHub(REC), args, REPO, { run: noActuals, cwd: work });
    const r = task(new FakeGitHub(REC), args, REPO, {
      run: noActuals,
      cwd: work,
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain("= branch fix/49-config-lock");
  });

  it("--branch не ветка этой задачи по канону — ошибка до изменений", () => {
    const { work } = worktree();
    for (const branch of [
      "fix/50-config-lock",
      "claude/x-2",
      "wip/49-config-lock",
      "fix/49-Конфиг",
      "fix/49-Config-Lock",
    ]) {
      const f = new FakeGitHub(REC);
      const r = task(
        f,
        ["status", "49", "В работе", "--branch", branch],
        REPO,
        { run: noActuals, cwd: work },
      );
      expect(r.code).toBe(2);
      expect(r.err).toBe(
        `error: --branch «${branch}»: expected a branch of #49 by the canon — [<area>/]<type>/49-<slug>, type feat|fix|docs|refactor|perf|test|chore|ci|build|research, slug — Latin kebab-case`,
      );
      expect(f.mutations).toEqual([]);
      expect(git(work, "branch", "--show-current")).toBe("claude/x-1");
    }
  });

  it("--branch не с «В работе» и у эпика — ошибка до изменений: ветку заводят, беря задачу в работу, у эпика ветки нет", () => {
    const { work } = worktree();
    const f = new FakeGitHub(REC);
    const backlog = task(
      f,
      ["status", "49", "Бэклог", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: work },
    );
    expect(backlog.code).toBe(2);
    expect(backlog.err).toBe(
      "error: --branch — only with «В работе»: the branch is renamed when the task is taken into work",
    );
    const epic = task(
      f,
      ["status", "45", "В работе", "--branch", "fix/45-config-lock"],
      REPO,
      { run: noActuals, cwd: work },
    );
    expect(epic.code).toBe(2);
    expect(epic.err).toBe(
      "error: --branch: #45 is an epic — an epic has no branch",
    );
    expect(f.mutations).toEqual([]);
    expect(git(work, "branch", "--show-current")).toBe("claude/x-1");
  });

  it("текущая ветка уже есть на origin (main) или HEAD отсоединён — не трогается, строка ○", () => {
    const { work, main } = worktree();
    const onMain = task(
      new FakeGitHub(REC),
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: main },
    );
    expect(onMain.code).toBe(0);
    expect(onMain.out).toContain(
      "○ branch main is already on origin — left alone: a pushed branch is renamed together with its PR, by hand",
    );
    expect(git(main, "branch", "--show-current")).toBe("main");
    git(work, "switch", "-q", "--detach");
    const detached = task(
      new FakeGitHub(REC),
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: work },
    );
    expect(detached.code).toBe(0);
    expect(detached.out).toContain(
      "○ branch left alone: HEAD is detached — a task branch from a fresh origin/main: git fetch origin && git switch -c fix/49-config-lock origin/main --no-track",
    );
    expect(git(work, "branch", "--list", "fix/49-config-lock")).toBe("");
  });

  it("каталог — не чекаут репозитория задачи — ветка не трогается, строка ○", () => {
    const f = new FakeGitHub(REC);
    const r = task(
      f,
      ["status", "49", "В работе", "--branch", "fix/49-config-lock"],
      REPO,
      { run: noActuals, cwd: elsewhere() },
    );
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(r.out).toContain(
      "○ branch left alone: the current directory is not a checkout of miroshnik/elves",
    );
  });
});

/**
 * #666: начало задачи — медиана 11 ходов одного флоу: `project check`, `task show` задачи и эпика, проверка
 * параллельной работы, `task status --branch`, имя сессии, загрузка инструментов приложения по одному. `task start`
 * делает это одним вызовом и останавливается до изменений, когда брать задачу рано.
 */
describe("task start берёт задачу одним вызовом", () => {
  const BODY =
    "Что сделать.\n\n## Сценарии\n\n1. экспорт в PDF\n2. экспорт пустого счёта\n\n## Вопросы\n";
  // actuals — подпроцесс bun: вызовы записываются, git — настоящий во временном worktree
  function start(
    f: FakeGitHub,
    args: string[],
    o: { config?: string; cwd?: string; env?: Record<string, string> } = {},
  ) {
    const actuals: string[][] = [];
    const run = githubOrigin((cmd: string, a: string[], cwd?: string) =>
      cmd === "bun"
        ? (actuals.push(a), { status: 0, stdout: "", stderr: "" })
        : realRun(cmd, a, cwd),
    );
    const config = o.config ?? scratch();
    const r = task(f, ["start", ...args], REPO, {
      run,
      cwd: o.cwd ?? worktree().work,
      env: {
        CLAUDE_CODE_SESSION_ID: SESSION,
        ELVES_CONFIG_DIR: config,
        ...o.env,
      },
    });
    return { ...r, actuals, config };
  }

  it("task start берёт задачу без открытых вопросов: статус «В работе», закрепление за сессией, ветка по типу и названию", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body = BODY;
    const { work } = worktree();
    const r = start(f, ["49", "--branch", "fix/49-invoice-export"], {
      cwd: work,
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(pinned(r.config)).toBe("miroshnik/elves#49");
    expect(git(work, "branch", "--show-current")).toBe("fix/49-invoice-export");
    expect(r.out).toContain("+ branch claude/x-1 → fix/49-invoice-export");
  });

  it("task start с открытыми вопросами задачи или эпика печатает их и не берёт задачу", () => {
    const own = new FakeGitHub(REC);
    own.issue(49).body =
      `${BODY}\n1. ✅ Формат? **Ответ:** PDF.\n2. Кодировка?\n`;
    const r = start(own, ["49", "--branch", "fix/49-invoice-export"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      `Questions: open 2; answered 1 — ${answerCmd(49, 2)}`,
    );
    expect(r.out).toContain(
      "! open questions — #49: 2: the answers first, then task start 49 again — the task isn't taken",
    );
    expect(r.out.split("\n").at(-1)).toStartWith(
      "Next: waits for the owner — the answers to the open questions — asked in one message, each with options and a recommendation",
    );
    expect(own.mutations).toEqual([]);

    const epic = new FakeGitHub(REC);
    epic.issue(47).body = BODY;
    epic.issue(45).body = "Цель эпика.\n\n## Вопросы\n\n1. Сроки?\n";
    const e = start(epic, ["47", "--branch", "feat/47-invoice-export"]);
    expect(e.code).toBe(1);
    expect(e.out).toContain("- question 1. Сроки?");
    expect(e.out).toContain("! open questions — epic #45: 1:");
    expect(epic.mutations).toEqual([]);
    expect(existsSync(pinFile(e.config))).toBe(false);
  });

  /**
   * #869: правило «задачу с открытым blocked by или меткой «внешний блокер» не берут» держала только очередь — готовой
   * такую задачу она не выдаёт, а ручной `task start` брал её молча. Теперь он останавливается до изменений, как на
   * открытых вопросах: строка с блокерами, код 1. Блокеры — по правилу очереди (`holdingBlockers` в queue.ts): закрытый не
   * держит, блокер другого репозитория называется с репозиторием.
   */
  it("task start не берёт задачу с открытым blocked by и называет блокеры", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body = BODY;
    // #46 закрыта — не держит; номер блокера другого репозитория совпадает с задачей этого — строка называет репозиторий
    f.blockedBy[49] = [
      47,
      46,
      {
        repo: "acme/runtime",
        number: 42,
        state: "OPEN",
        title: "Падает при старте",
        id: "I_ext42",
      },
    ];
    const r = start(f, ["49", "--branch", "fix/49-invoice-export"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "! #49 is blocked — blocked by #47, acme/runtime#42 — the task isn't taken till they're lifted",
    );
    expect(r.out.split("\n").at(-1)).toBe(
      `Next: waits for the owner — the blockers lifted: a blocker issue closed, the external blocker label removed; then ${RUN}task start 49 --branch '<type>/49-<slug>' --repo miroshnik/elves`,
    );
    expect(f.mutations).toEqual([]);
    expect(existsSync(pinFile(r.config))).toBe(false);

    // без перегиба: блокеры закрыты — задача берётся
    const free = new FakeGitHub(REC);
    free.issue(49).body = BODY;
    free.blockedBy[49] = [
      46,
      {
        repo: "acme/runtime",
        number: 42,
        state: "CLOSED",
        title: "Падает при старте",
        id: "I_ext42",
      },
    ];
    const t = start(free, ["49", "--branch", "fix/49-invoice-export"]);
    expect(t.code).toBe(0);
    expect(t.out).not.toContain("is blocked");
    expect(statusSet(free)).toEqual([[49, "В работе"]]);
  });

  it("task start не берёт задачу с меткой external blocker", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body = BODY;
    f.labelIssue(49, "внешний блокер");
    f.comments[49] = [
      {
        body: "Внешний блокер: ответ поставщика по лицензии\nподробности — в письме",
        url: "c1",
      },
    ];
    const r = start(f, ["49", "--branch", "fix/49-invoice-export"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "! #49 is blocked — label «внешний блокер»: ответ поставщика по лицензии — the task isn't taken till they're lifted",
    );
    expect(f.mutations).toEqual([]);

    // метка без комментария с причиной — стоп всё равно, строка просит причину
    const silent = new FakeGitHub(REC);
    silent.issue(49).body = BODY;
    silent.labelIssue(49, "внешний блокер");
    const s = start(silent, ["49", "--branch", "fix/49-invoice-export"]);
    expect(s.code).toBe(1);
    expect(s.out).toContain(
      "! #49 is blocked — label «внешний блокер», no comment «Внешний блокер: <reason>» — the task isn't taken till they're lifted",
    );

    // без перегиба: метку сняли, комментарий с причиной остался — он сам задачу не держит
    const lifted = new FakeGitHub(REC);
    lifted.issue(49).body = BODY;
    lifted.comments[49] = [
      { body: "Внешний блокер: ответ поставщика по лицензии", url: "c1" },
    ];
    expect(
      start(lifted, ["49", "--branch", "fix/49-invoice-export"]).code,
    ).toBe(0);
  });

  /**
   * Исполнитель пачки (#648) режет ветку задачи от ветки пачки: блокер, влитый в неё, уже в его коде — не стоп, как в
   * очереди, что выдала задачу. Блокер, влитый в другую пачку, и выдача мимо пачки (`--main`: ветка от main) — стоп.
   */
  it("Исполнитель пачки берёт задачу, чей блокер влит в ветку пачки", () => {
    const name = "batch/2026-11-16-1";
    const executor = (merged: string, main = false) => {
      const f = new FakeGitHub(REC);
      f.issue(49).body = BODY;
      f.blockedBy[49] = [47];
      f.prs[300] = batchPr(47, "feat/47-export", merged);
      const { work } = worktree();
      const config = scratch();
      writeTree(config, {
        [`dispatchers/${SESSION}`]: `bun --no-env-file github.ts task queue --epic 45 --repo ${REPO}\nbatch ${REPO} ${name}\n`,
        [`dispatchers/${SESSION}.tasks`]: `${REPO}#49 ${work}${main ? " @main" : ""}\n`,
      });
      return {
        f,
        r: start(f, ["49", "--branch", "fix/49-invoice-export"], {
          config,
          cwd: work,
        }),
      };
    };
    const inside = executor(name);
    expect(inside.r.err).toBe("");
    expect(inside.r.code).toBe(0);
    expect(inside.r.out).not.toContain("is blocked");
    expect(statusSet(inside.f)).toEqual([[49, "В работе"]]);

    const other = executor("batch/2026-10-01-1");
    expect(other.r.code).toBe(1);
    expect(other.r.out).toContain(
      "! #49 is blocked — blocked by #47 — the task isn't taken till they're lifted",
    );
    expect(other.f.mutations).toEqual([]);

    const past = executor(name, true);
    expect(past.r.code).toBe(1);
    expect(past.r.out).toContain("! #49 is blocked — blocked by #47 —");
  });

  it("task start находит открытый PR или ветку задачи и не берёт её второй раз", () => {
    const pr = new FakeGitHub(REC);
    pr.issue(49).body = BODY;
    pr.prs[80] = {
      files: [],
      closes: [49],
      head: "fix/49-other",
      base: "main",
      model: null,
    };
    const r = start(pr, ["49", "--branch", "fix/49-invoice-export"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "! #49 is in work elsewhere — PR #80 (fix/49-other): continue that work or wait for its merge — the task isn't taken a second time",
    );
    expect(pr.mutations).toEqual([]);

    const branch = new FakeGitHub(REC);
    branch.issue(49).body = BODY;
    const { work, main } = worktree();
    git(main, "branch", "fix/49-earlier");
    const b = start(branch, ["49", "--branch", "fix/49-invoice-export"], {
      cwd: work,
    });
    expect(b.code).toBe(1);
    expect(b.out).toContain(
      "! #49 is in work elsewhere — branch fix/49-earlier:",
    );
    expect(branch.mutations).toEqual([]);
    expect(git(work, "branch", "--show-current")).toBe("claude/x-1");
  });

  /**
   * Перезапуск исполнителя (#709): ветка задачи — работа прежнего исполнителя, `task start` без флага остановился бы на
   * ней. С `--resume` ветка и PR — то, что продолжают: задача «В работе», текущая ветка не переименована, строка
   * `Branch:` называет, что продолжать; продолжать нечего или флаг вместе с `--branch` — отказ до изменений.
   */
  it("задание перезапуска исполнителя продолжает его ветку без отказа task start", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body = BODY;
    f.prs[80] = {
      files: [],
      closes: [49],
      head: "fix/49-earlier",
      base: "main",
      model: null,
    };
    const { work, main } = worktree();
    git(main, "branch", "fix/49-earlier");
    const r = start(f, ["49", "--resume"], { cwd: work });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(git(work, "branch", "--show-current")).toBe("claude/x-1");
    expect(r.out).not.toContain("is in work elsewhere");
    expect(r.out).toContain(
      "Branch: continue PR #80 (fix/49-earlier), branch fix/49-earlier — checked out in another worktree (git worktree list): work in that one; in none — git switch it here",
    );
    // задачу не оценивают (#835): actuals при взятии не зовётся
    expect(r.actuals).toEqual([]);

    const nothing = new FakeGitHub(REC);
    nothing.issue(49).body = BODY;
    const n = start(nothing, ["49", "--resume"]);
    expect(n.code).toBe(2);
    expect(n.err).toContain(
      "--resume: #49 has no branch or open PR to continue — a first take: task start 49 --branch <type>/49-<slug>",
    );
    expect(nothing.mutations).toEqual([]);
    const both = start(nothing, ["49", "--resume", "--branch", "fix/49-x"]);
    expect(both.code).toBe(2);
    expect(both.err).toContain(
      "--resume continues the task's existing branch — without --branch",
    );
  });

  it("task start печатает имя сессии, ветку, сценарии и строку загрузки инструментов", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body = BODY;
    const r = start(f, ["49", "--branch", "fix/49-invoice-export"], {
      env: { CLAUDECODE: "1" },
    });
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    // последняя строка — шаг автомата (#842): ветка задачи без коммитов — работа задачи, затем task finish
    expect(lines.slice(-5)).toEqual([
      `Session name: «#49 ${f.issue(49).title}»`,
      "Branch: fix/49-invoice-export",
      "Scenarios: 2 in «## Сценарии» — the future it names",
      "ToolSearch select:mcp__ccd_session_mgmt__set_session_title,mcp__ccd_pr__set_monitor,TaskStop,mcp__ccd_session_mgmt__archive_session",
      `Next: the task's code and tests — the scenarios are their it names; the checks before a commit (elves precommit), git commit; then ${RUN}task finish 49 --repo miroshnik/elves`,
    ]);
    expect(r.actuals).toEqual([]);

    const bare = new FakeGitHub(REC);
    const n = start(bare, ["49", "--branch", "fix/49-invoice-export"]);
    expect(n.out).toContain(
      "○ no scenarios in «## Сценарии» — a code task gets them in the description before code",
    );
    expect(n.out).not.toContain("ToolSearch");
  });

  // #1011: сессию называет и архивирует диспетчер, PR исполнителя к ней не привязан — загружать исполнителю нечего
  it("task start исполнителя не печатает строку ToolSearch с инструментами приложения", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body = BODY;
    const r = start(f, ["49", "--branch", "fix/49-invoice-export"], {
      cwd: worktree(REPO, false, EXECUTOR).work,
      env: { CLAUDECODE: "1" },
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Branch: fix/49-invoice-export");
    expect(r.out).not.toContain("ToolSearch");
  });

  // следующий шаг — готовой командой с номером задачи (#841): синтаксис task edit и task answer агент не угадывает
  it("task start печатает готовые команды следующего шага: сценарии в описание и ответ на открытый вопрос", () => {
    const bare = new FakeGitHub(REC);
    expect(
      start(bare, ["49", "--branch", "fix/49-invoice-export"]).out,
    ).toContain(
      `○ no scenarios in «## Сценарии» — a code task gets them in the description before code: ${RUN}task edit 49 --add '## Сценарии' '<scenario>' --repo miroshnik/elves`,
    );
    const own = new FakeGitHub(REC);
    own.issue(49).body =
      `${BODY}\n1. ✅ Формат? **Ответ:** PDF.\n2. Кодировка?\n`;
    // ответ — по режиму проекта (#842): в auto — сам агент по рекомендации, вне auto — ждёт владельца
    const auto = worktree().work;
    writeTree(auto, {
      ".agents/elves.json": '{ "language": "ru", "auto": true }\n',
    });
    expect(
      start(own, ["49", "--branch", "fix/49-invoice-export"], { cwd: auto })
        .out.split("\n")
        .at(-1),
    ).toBe(
      `Next: each open question answered by its recommendation — ${RUN}task answer 49 2 '<answer>' --auto --repo miroshnik/elves; one without a clear recommendation — the owner's`,
    );
    expect(
      start(own, ["49", "--branch", "fix/49-invoice-export"]).out,
    ).toContain(
      `each answer — ${RUN}task answer 49 2 '<answer>' --repo miroshnik/elves`,
    );
    // у задачи вопросов нет — команда вопроса эпика
    const epic = new FakeGitHub(REC);
    epic.issue(47).body = BODY;
    epic.issue(45).body = "Цель эпика.\n\n## Вопросы\n\n1. Сроки?\n";
    expect(
      start(epic, ["47", "--branch", "feat/47-invoice-export"], { cwd: auto })
        .out,
    ).toContain(
      `${RUN}task answer 45 1 '<answer>' --auto --repo miroshnik/elves;`,
    );
  });

  it("task start видит сценарии раздела «## Сценарии», пункты которого — имена в ёлочках", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body =
      "## Что сделать\n- починить разбор\n\n## Сценарии\n- «task start видит сценарии»\n* [ ] «экспорт пустого счёта»\n";
    const r = start(f, ["49", "--branch", "fix/49-invoice-export"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "Scenarios: 2 in «## Сценарии» — the future it names",
    );
    expect(r.out).not.toContain("○ no scenarios");
  });

  it("project check в task start идёт один раз за сессию", () => {
    const config = scratch();
    const first = start(
      new FakeGitHub(REC),
      ["49", "--branch", "fix/49-invoice-export"],
      { config },
    );
    expect(first.out.split("\n")[0]).toBe(
      "✅ project check: miroshnik/elves per the canon",
    );
    const again = start(
      new FakeGitHub(REC),
      ["49", "--branch", "fix/49-invoice-export"],
      { config },
    );
    expect(again.out.split("\n")[0]).toBe(
      "= project check — done in this session",
    );
    const other = start(
      new FakeGitHub(REC),
      ["49", "--branch", "fix/49-invoice-export"],
      {
        config,
        env: { CLAUDE_CODE_SESSION_ID: "7d9e2a44-1c3b-4e6f-8a70-5b2c9d1e3f08" },
      },
    );
    expect(other.out.split("\n")[0]).toBe(
      "✅ project check: miroshnik/elves per the canon",
    );
  });

  /**
   * #791: GitHub порой не отдаёт в ProjectV2.items элемент, который у задачи есть, — до переиндексации проекта; AddItem
   * отвечает тем же элементом, и ❌ «not in the project» останавливал task start любой задачи репозитория. Задача,
   * которую список не отдаёт, перепроверяется по её projectItems: живой элемент этого проекта — строка ○, не ❌.
   */
  it("Задача, которую список проекта не отдаёт, а её projectItems — отдаёт, не останавливает task start", () => {
    const f = new FakeGitHub(REC);
    f.unlistedItems = [47];
    const r = start(f, ["49", "--branch", "fix/49-invoice-export"]);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toBe(
      "✅ project check: miroshnik/elves per the canon",
    );
    expect(statusSet(f)).toEqual([[49, "В работе"]]);

    const out: string[] = [];
    const check = main(["project", "check", "--repo", REPO], {
      gh: f.gh,
      out: (l) => out.push(l),
      err: () => {},
      env: {},
    });
    expect(check).toBe(0);
    expect(out).toContain(
      `   ○ GitHub doesn't return the item in the project's list: #47 (${f.item(47).id}) — the issue's projectItems has it`,
    );
    expect(byOp(f, "AddItem")).toEqual([]);
  });

  it("task start эпика и задачи с --branch не по канону — отказ до изменений", () => {
    const f = new FakeGitHub(REC);
    const epic = start(f, ["45"]);
    expect(epic.code).toBe(2);
    expect(epic.err).toContain("#45 is an epic — it isn't taken into work");
    const wrong = start(f, ["49", "--branch", "fix/50-x"]);
    expect(wrong.code).toBe(2);
    expect(wrong.err).toContain(
      "--branch «fix/50-x»: expected a branch of #49 by the canon",
    );
    expect(f.mutations).toEqual([]);
  });
});

describe("task drop закрывает без выполнения и убирает из проекта", () => {
  // закрытую без выполнения «Item closed» запишет в «Готово» — поэтому её убирают из проекта
  it("закрывает как not planned и убирает из проекта", () => {
    const f = new FakeGitHub(REC);
    const itemId = f.item(49).id;
    const r = task(f, ["drop", "49"]);
    expect(r.code).toBe(0);
    expect(byOp(f, "CloseIssue")).toEqual([
      { issueId: f.issue(49).id, stateReason: "NOT_PLANNED" },
    ]);
    expect(byOp(f, "DeleteItem")).toEqual([
      { projectId: f.project().id, itemId },
    ]);
    expect(f.item(49)).toBeUndefined();
  });

  it("--duplicate-of — закрывает как дубль со ссылкой на оригинал", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["drop", "49", "--duplicate-of", "42"]);
    expect(byOp(f, "CloseIssue")).toEqual([
      {
        issueId: f.issue(49).id,
        stateReason: "DUPLICATE",
        duplicateIssueId: f.issue(42).id,
      },
    ]);
    expect(r.out).toContain("+ #49 closed: duplicate of #42");
  });

  // последняя строка — шаг автомата (#842): у снятой задачи шагов нет; подсказки об оценке эпика нет
  it("подзадача эпика — без подсказки пересчитать оценку эпика: оценки нет", () => {
    const f = new FakeGitHub(REC);
    const out = task(f, ["drop", "47"]).out;
    expect(out).not.toContain("estimate");
    expect(out.split("\n").at(-1)).toBe(
      "Next: none — the task has no steps left",
    );
  });

  it("уже закрыта без выполнения, но в проекте — только убирает из проекта", () => {
    const f = new FakeGitHub(REC);
    f.closed(49, "NOT_PLANNED");
    task(f, ["drop", "49"]);
    expect(byOp(f, "CloseIssue")).toEqual([]);
    expect(byOp(f, "DeleteItem")).toHaveLength(1);
  });

  it("выполненную задачу не трогает — ошибка", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["drop", "46"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "#46 is closed as completed — drop is only for tasks not done",
    );
    expect(f.mutations).toEqual([]);
  });
});

/**
 * GitHub добавляет задачу в проект не мгновенно для чтения: ответ createIssue и чтение задачи могут ещё не показывать
 * элемент, а повторное добавление отвечает «Content already exists». Статус всё равно ставится — по элементу, который
 * станет виден после короткой паузы.
 */
describe("Статус ставится, даже если проект ещё не показал задачу", () => {
  it("createIssue ещё не показывает элемент, добавление — «уже есть»: task new всё равно ставит Бэклог", () => {
    const f = new FakeGitHub(REC);
    f.createIssueHidesItems = true;
    const r = task(f, ["new", "--title", "Экспорт"]);
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[561, "Бэклог"]]);
    expect(r.out).toContain("+ project «elves»: Status «Бэклог»");
  });

  it("задачу проект уже добавил, а чтение её ещё не показывает: task status перечитывает с паузой и ставит статус", () => {
    const f = new FakeGitHub(REC);
    f.issueRefLag[49] = 2; // не видно при первом чтении и при первом перечитывании после «уже есть»
    pauses = 0;
    const r = task(f, ["status", "49", "В работе"]);
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(pauses).toBe(2);
    expect(r.out).toContain("+ #49: Status «В работе»");
    expect(r.out).not.toContain("added to the project");
  });

  it("элемент так и не виден — понятная ошибка с тем, что повторить, а не падение", () => {
    const f = new FakeGitHub(REC);
    f.issueRefLag[49] = 100;
    const r = task(f, ["status", "49", "В работе"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "#49 is already in the project, but its item isn't visible — retry: github task status 49",
    );
  });
});

/**
 * Ручного `gh` в сессиях больше, чем вызовов скриптов: `gh issue view` — ~1,1–1,2 тыс. на проект (медиана 4 на сессию),
 * и задачу собирали по частям — описание, эпик, его подзадачи, PR и его чеки. `task show` печатает это одним выводом.
 */
describe("task show печатает задачу одним выводом", () => {
  const BODY =
    "Задача одной командой.\n\n## Сценарии\n\n1. task new заводит задачу\n\n## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV.\n2. Кодировка?\n3. Разделитель?\n";

  it("`task show` печатает задачу, её открытые вопросы, эпик и PR одним выводом", () => {
    const f = new FakeGitHub(REC);
    task(f, ["new", "--title", "Экспорт счетов", "--epic", "45"]);
    const before = f.mutations.length;
    f.issue(47).body = BODY;
    f.issue(45).body =
      "Цель эпика.\n\n## Вопросы\n\n1. Сроки?\n2. ✅ Владелец? **Ответ:** я.\n";
    // старое поле оценки (#835) не печатается
    f.numbers[47] = { "Оценка, ч": 0.5 };
    f.blockedBy[47] = [49, 46];
    f.prs[80] = {
      files: [],
      closes: [47],
      head: "feat/47-task",
      base: "main",
      model: null,
      checks: {
        tests: "SUCCESS",
        deploy: "SKIPPED",
        e2e: "IN_PROGRESS",
        lint: "FAILURE",
      },
    };
    // вне чекаута и без auto: последняя строка — шаг автомата (#842), ответы владельца
    const r = task(f, ["show", "47"], REPO, { cwd: elsewhere() });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      "#47 GitHub · Задача одной командой — github task — https://github.com/miroshnik/elves/issues/47",
      "Status «В работе»",
      "Epic #45 «GitHub · Скилл github: проект и задачи по канону одной командой» — open questions: 1, other open tasks: 1",
      "- question 1. Сроки?",
      "- task #561 «GitHub · Экспорт счетов»",
      // закрытый блокер уже не блокирует
      "Blocked by: #49 «Стандарт · облачная сессия — скрипты скиллов с Projects v2 выходят с объяснением»",
      "PR #80 open — checks: 2 ✅, 1 ⏳ (e2e), 1 ❌ (lint)",
      `Questions: open 2, 3; answered 1 — ${answerCmd(47, 2)}`,
      "Comments: none",
      "Epic #45 comments: none",
      "",
      ...BODY.trimEnd().split("\n"),
      `Next: waits for the owner — the answers to the open questions — asked in one message, each with options and a recommendation; each answer — ${RUN}task answer 47 2 '<answer>' --repo miroshnik/elves`,
    ]);
    expect(f.mutations).toHaveLength(before);
  });

  /**
   * #651: канон велит сверить вопросы с тем, что уже ответено, — «комментарии, код», а `task show` комментариев не
   * запрашивал: ответ человека комментарием исполнитель не видел и спрашивал заново или отвечал «✅ авто» поверх него.
   */
  it("комментарии задачи и эпика — автор, дата и текст полностью", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body = "Что сделать.\n";
    f.comments[47] = [
      {
        body: "Кодировку берём из файла.\r\n\r\nПример — во вложении.",
        url: "c1",
        author: "anna",
        createdAt: "2026-10-19T08:05:41Z",
      },
    ];
    f.comments[45] = [{ body: "Сроки — к релизу.", url: "c2" }];
    const lines = task(f, ["show", "47"], REPO, { cwd: elsewhere() }).out.split(
      "\n",
    );
    expect(lines.slice(lines.indexOf("Questions: none"))).toEqual([
      "Questions: none",
      "Comments: 1",
      "- @anna 2026-10-19 08:05 UTC:",
      "  Кодировку берём из файла.",
      "",
      "  Пример — во вложении.",
      "Epic #45 comments: 1",
      "- @miroshnik 2026-10-20 12:00 UTC:",
      "  Сроки — к релизу.",
      "",
      "Что сделать.",
      `Next: ${RUN}task start 47 --branch '<type>/47-<slug>' --repo miroshnik/elves`,
    ]);
  });

  it("служебные комментарии флоу — строкой без текста, «Состояние» — полностью", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body = "Что сделать.\n";
    const at = (h: number) => `2026-10-19T${String(h).padStart(2, "0")}:00:00Z`;
    f.comments[47] = [
      {
        body: 'Оценка: 0.5 ч (тип feat, доверие A; прогноз по фактам аналогов). Аналоги (подбор скриптом): #281 (факт 0.33 ч).\n<!-- est {"v": 1, "h": 0.5} -->',
        url: "c1",
        createdAt: at(9),
      },
      // человек начал словом оценки — маркера actuals нет: это его текст, а не комментарий флоу
      {
        body: "Оценка: по-моему, тут на час.",
        url: "c2",
        author: "anna",
        createdAt: at(10),
      },
      {
        body: "**Состояние:** парсер готов, дальше — вывод.\nВетка feat/47-task.",
        url: "c3",
        createdAt: at(11),
      },
      {
        body: "Закрыта по PR #80: GitHub не связал PR с задачей",
        url: "c4",
        createdAt: at(12),
      },
      {
        body: 'Факт: 0.41 ч активных в Claude Code (оценка 0.5 ч, ×0.82).\n+ вручную: 0.2 ч\n<!-- fact {"v": 1, "h": 0.41} -->',
        url: "c5",
        createdAt: at(13),
      },
    ];
    // отчёт актуализации — на любом языке словаря
    f.comments[45] = [
      {
        body: "Актуализация после #46, скрипт: у #47 снят blocked by на выполненных #46.",
        url: "c6",
        createdAt: at(14),
      },
      {
        body: "**Refresh after #46, result:** the block is up to date",
        url: "c7",
        createdAt: at(15),
      },
    ];
    const lines = task(f, ["show", "47"]).out.split("\n");
    expect(
      lines.slice(lines.indexOf("Comments: 5"), lines.indexOf("")),
    ).toEqual([
      "Comments: 5",
      "- @miroshnik 2026-10-19 09:00 UTC — flow: estimate",
      "- @anna 2026-10-19 10:00 UTC:",
      "  Оценка: по-моему, тут на час.",
      "- @miroshnik 2026-10-19 11:00 UTC — State:",
      "  **Состояние:** парсер готов, дальше — вывод.",
      "  Ветка feat/47-task.",
      "- @miroshnik 2026-10-19 12:00 UTC — flow: closed by PR",
      "- @miroshnik 2026-10-19 13:00 UTC — flow: actual",
      "Epic #45 comments: 2",
      "- @miroshnik 2026-10-19 14:00 UTC — flow: epic refresh, the script's fixes",
      "- @miroshnik 2026-10-19 15:00 UTC — flow: epic refresh report",
    ]);
  });

  it("комментарий вида «k. ✅» к открытому вопросу помечен у вопроса строкой «ответ в комментарии»", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body =
      "## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV.\n2. Кодировка?\n3. Разделитель?\n";
    f.issue(45).body = "## Вопросы\n\n1. Сроки?\n2. Владелец?\n";
    f.comments[47] = [
      // вопрос 1 уже отвечен — помечен только открытый 2
      {
        body: "1. ✅ CSV\n2. ✅ UTF-8",
        url: "c1",
        author: "anna",
        createdAt: "2026-10-19T08:05:00Z",
      },
      // «Состояние» и комментарий флоу — не ответы
      { body: "Состояние: жду ответа на вопрос 3.", url: "c2" },
      { body: 'Оценка: 0.5 ч.\n<!-- est {"v": 1} -->', url: "c3" },
    ];
    f.comments[45] = [
      {
        body: "2. ✅ я",
        url: "c4",
        author: "anna",
        createdAt: "2026-10-18T10:00:00Z",
      },
    ];
    const lines = task(f, ["show", "47"]).out.split("\n");
    expect(lines.slice(2, 6)).toEqual([
      "Epic #45 «GitHub · Скилл github: проект и задачи по канону одной командой» — open questions: 2, other open tasks: 0",
      "- question 1. Сроки?",
      "- question 2. Владелец?",
      '  ? 2: answer in a comment of @anna 2026-10-18 10:00 UTC — check it and task answer 45 2 "<answer>"',
    ]);
    const questions = lines.findIndex((l) => l.startsWith("Questions:"));
    expect(lines.slice(questions, questions + 3)).toEqual([
      `Questions: open 2, 3; answered 1 — ${answerCmd(47, 2)}`,
      '? 2: answer in a comment of @anna 2026-10-19 08:05 UTC — check it and task answer 47 2 "<answer>"',
      "Comments: 3",
    ]);
  });

  it("комментарий свободным текстом при открытых вопросах помечен у каждого открытого вопроса: какой из них он отвечает, сверяет агент", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body =
      "## Вопросы\n\n1. Кодировка?\n2. ✅ Формат? **Ответ:** CSV.\n3. Разделитель?\n";
    f.comments[47] = [
      {
        body: "Делай через REST, кэш не нужен.",
        url: "c1",
        author: "anna",
        createdAt: "2026-10-19T08:05:00Z",
      },
      {
        body: "Согласен.",
        url: "c2",
        author: "boris",
        createdAt: "2026-10-19T09:30:00Z",
      },
    ];
    const lines = task(f, ["show", "47"]).out.split("\n");
    const questions = lines.findIndex((l) => l.startsWith("Questions:"));
    expect(lines.slice(questions + 1, questions + 3)).toEqual([
      '? 1: answer in comments of @anna 2026-10-19 08:05 UTC, @boris 2026-10-19 09:30 UTC — check it and task answer 47 1 "<answer>"',
      '? 3: answer in comments of @anna 2026-10-19 08:05 UTC, @boris 2026-10-19 09:30 UTC — check it and task answer 47 3 "<answer>"',
    ]);
  });

  it("`task show` задачи с открытыми вопросами печатает готовую команду ответа", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body =
      "## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV.\n2. Кодировка?\n3. Разделитель?\n";
    const line = task(f, ["show", "47"])
      .out.split("\n")
      .find((l) => l.startsWith("Questions:"))!;
    expect(line).toBe(
      `Questions: open 2, 3; answered 1 — ${RUN}task answer 47 2 '<answer>' --repo miroshnik/elves, auto mode — with --auto`,
    );
    // команда — как её разберёт shell: номер задачи и первого открытого вопроса, место ответа, репозиторий
    const command = line.slice(
      line.indexOf(RUN) + RUN.length,
      line.lastIndexOf(", auto mode"),
    );
    expect(
      execFileSync("sh", ["-c", `printf '%s\\0' ${command}`], {
        encoding: "utf8",
      })
        .split("\0")
        .slice(0, -1),
    ).toEqual(["task", "answer", "47", "2", "<answer>", "--repo", REPO]);
  });

  it("блокер — issue другого репозитория: в «Blocked by» — с именем репозитория, а не номером, похожим на задачу этого", () => {
    const f = new FakeGitHub(REC);
    f.blockedBy[47] = [
      49,
      {
        repo: "acme/runtime",
        number: 46,
        state: "OPEN",
        title: "Падает при старте",
        id: "I_ext46",
      },
    ];
    expect(task(f, ["show", "47"]).out.split("\n")).toContain(
      "Blocked by: #49 «Стандарт · облачная сессия — скрипты скиллов с Projects v2 выходят с объяснением», acme/runtime#46 «Падает при старте»",
    );
  });

  // #492: из перезапусков task show брал лучший прогон — ✅ у чека, на котором ожидание ci-wait даёт FAIL
  it("чек зелёный, потом красный на перезапуске — task show называет его красным, как ci-wait", () => {
    const f = new FakeGitHub(REC);
    f.prs[80] = {
      files: [],
      closes: [47],
      head: "feat/47-task",
      base: "main",
      model: null,
      checks: { tests: ["SUCCESS", "FAILURE"], lint: ["FAILURE", "SUCCESS"] },
    };
    expect(task(f, ["show", "47"]).out.split("\n")).toContain(
      "PR #80 open — checks: 1 ✅, 1 ❌ (tests)",
    );
  });

  it("эпик: тип из метки epic, его открытые подзадачи; строки PR у эпика нет", () => {
    const f = new FakeGitHub(REC);
    f.issue(45).body = "## Вопросы\n\n1. Сроки?\n";
    const lines = task(f, ["show", "45"]).out.split("\n");
    // у эпика в записи три подзадачи: #46 и #50 закрыты, открыта #47
    expect(lines.slice(1, 5)).toEqual([
      "Эпик · Status «В работе»",
      "Subtasks: open 1 of 3",
      "- task #47 «GitHub · Задача одной командой — github task»",
      `Questions: open 1 — ${answerCmd(45, 1)}`,
    ]);
    expect(lines.some((l) => l.startsWith("PR"))).toBe(false);
  });

  it("GitHub ещё не связал PR с задачей — PR находится по ветке задачи; вопросов нет — «Questions: none»", () => {
    const f = new FakeGitHub(REC);
    f.prs[81] = {
      files: [],
      closes: [],
      head: "feat/49-cloud",
      base: "main",
      model: null,
    };
    const lines = task(f, ["show", "49"]).out.split("\n");
    expect(lines).toContain(
      "PR #81 open — no checks yet (not linked: branch feat/49-cloud)",
    );
    expect(lines).toContain("Questions: none");
  });

  // #603: рекомендация вопроса 2 #598 называла «✅ авто» — task queue и task show сочли вопрос отвеченным
  it("вопрос с ✅ внутри текста — открытый: отвеченным его делает ✅ в начале ответа — после номера, после вопроса или в начале строки пункта", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body = [
      "## Вопросы",
      "",
      "1. Ответ — скриптом или руками (✅ авто, метка вопросов)? **Рекомендация:** скриптом — он ставит «✅ авто» и `✅ auto` сам.",
      "2. ✅ Кодировка? **Ответ:** UTF-8.",
      "3. Разделитель? ✅ авто: запятая.",
      "4. Порог тишины?",
      "   ✅ авто: 15 мин.",
      "5. Песочница — ✅ auto: проверено.",
    ].join("\n");
    expect(task(f, ["show", "47"]).out.split("\n")).toContain(
      `Questions: open 1; answered 2, 3, 4, 5 — ${answerCmd(47, 1)}`,
    );
  });

  it("PR у задачи нет — «PR: none»; задачи нет — ошибка, код 2", () => {
    const f = new FakeGitHub(REC);
    expect(task(f, ["show", "49"]).out.split("\n")).toContain("PR: none");
    const r = task(f, ["show", "999"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("no issue #999 in miroshnik/elves");
  });
});

/**
 * `gh issue edit --body-file` в сессиях — 280 раз, чаще всего ради ✅ у вопроса: агент переписывал описание целиком, чтобы
 * поменять одну строку. `task answer` ставит ✅ и ответ у вопроса и снимает метку вопросов, когда открытых не осталось.
 */
describe("task answer ставит ответ у вопроса задачи", () => {
  const BODY =
    "Что сделать.\n\n## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV.\n2. Кодировка?\n3. Разделитель?\n   - запятая\n   - точка с запятой\n\n## Готово, когда\n\n- файл открывается\n";
  const bodyOf = (f: FakeGitHub) => byOp(f, "UpdateIssue").at(-1)?.body;

  it("`task answer` ставит ✅ и ответ у вопроса, нумерация не меняется", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body = BODY;
    const r = task(f, ["answer", "47", "2", "UTF-8."], REPO, {
      cwd: elsewhere(),
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(bodyOf(f)).toBe(
      BODY.replace("2. Кодировка?", "2. ✅ Кодировка? **Ответ:** UTF-8."),
    );
    // последняя строка — шаг автомата (#842) по записанному описанию: следующий открытый вопрос
    expect(r.out.split("\n")).toEqual([
      "+ #47: question 2 — ✅ and the answer in the description",
      "○ #47: open questions left: 3",
      `Next: waits for the owner — the answers to the open questions — asked in one message, each with options and a recommendation; each answer — ${RUN}task answer 47 3 '<answer>' --repo miroshnik/elves`,
    ]);
    expect(byOp(f, "RemoveLabels")).toEqual([]);
  });

  it("вопрос в несколько строк — ответ отдельной строкой в конце пункта, следующий раздел не тронут", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body = BODY;
    task(f, ["answer", "47", "3", "запятая"]);
    expect(bodyOf(f)).toBe(
      BODY.replace(
        "3. Разделитель?\n   - запятая\n   - точка с запятой\n",
        "3. ✅ Разделитель?\n   - запятая\n   - точка с запятой\n   **Ответ:** запятая\n",
      ),
    );
  });

  it("ответ на последний открытый вопрос снимает метку вопросов", () => {
    const f = new FakeGitHub(REC);
    f.issue(42).body =
      "## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV.\n2. Кодировка?\n";
    const r = task(f, ["answer", "42", "2", "UTF-8."], REPO, {
      cwd: elsewhere(),
    });
    expect(r.code).toBe(0);
    expect(byOp(f, "RemoveLabels")).toEqual([
      { labelableId: f.issue(42).id, labelIds: ["LA_вопросы"] },
    ]);
    expect(f.issue(42).labels.nodes).toEqual([]);
    // вопросов не осталось — следующий шаг: взять задачу
    expect(r.out.split("\n").slice(-2)).toEqual([
      "+ #42: label «вопросы» removed — no open questions left",
      `Next: ${RUN}task start 42 --branch '<type>/42-<slug>' --repo miroshnik/elves`,
    ]);
  });

  // подпись после `---` в конце описания (#603) — не строка последнего вопроса: ответ встаёт в вопрос, подпись остаётся последней
  it("`task answer` ставит ответ в последний вопрос до подписи в конце описания", () => {
    const f = new FakeGitHub(REC);
    const body = `Что сделать.\n\n## Вопросы\n\n1. Кодировка?\n2. Разделитель?\n\n${SIGNATURE}`;
    f.issue(47).body = body;
    const r = task(f, ["answer", "47", "2", "запятая", "--auto"], REPO, {
      cwd: elsewhere(),
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(bodyOf(f)).toBe(
      body.replace(
        "2. Разделитель?",
        "2. ✅ авто Разделитель? **Ответ:** запятая",
      ),
    );
    expect(r.out.split("\n").slice(0, 2)).toEqual([
      "+ #47: question 2 — ✅ and the answer in the description",
      "○ #47: open questions left: 1",
    ]);
  });

  it("`task answer --auto` помечает ответ «✅ авто»", () => {
    const f = new FakeGitHub(REC);
    f.issue(47).body = BODY;
    task(f, ["answer", "47", "2", "UTF-8:", "файлы из Excel", "--auto"]);
    expect(bodyOf(f)).toContain(
      "\n2. ✅ авто Кодировка? **Ответ:** UTF-8: файлы из Excel\n",
    );
  });

  describe("ошибка до изменений — описание не тронуто", () => {
    const refused = (
      args: string[],
      message: string,
      body: string | undefined = BODY,
    ) => {
      const f = new FakeGitHub(REC);
      f.issue(47).body = body;
      const r = task(f, ["answer", "47", ...args]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(message);
      expect(f.mutations).toEqual([]);
    };
    it("вопрос уже с ✅ — ответ меняют руками", () =>
      refused(["1", "TSV"], "#47: question 1 is already answered (✅)"));
    it("вопроса с таким номером нет — ошибка называет номера вопросов", () =>
      refused(
        ["9", "TSV"],
        "#47: no question 9 in «## Вопросы»; questions: 1, 2, 3",
      ));
    it("раздела вопросов нет", () =>
      refused(
        ["1", "TSV"],
        "#47: no «## Вопросы» section with numbered questions",
        "Что сделать.",
      ));
    it("ответ пустой", () =>
      refused(
        ["2"],
        "task answer: expected the answer text after the question number",
      ));
  });
});

/**
 * Правка описания — три хода: `gh issue view --json body`, правка в файле, `gh issue edit --body-file`; за две недели в
 * пяти проектах ≈ 2200 чтений описания и ≈ 480 `gh issue edit` (#670). `task edit` правит описание одним вызовом: замена
 * текста, пункт в раздел, отметка пункта — и отказывает целиком, если хоть одна правка неоднозначна.
 */
describe("task edit правит описание задачи одним вызовом", () => {
  const BODY =
    "Экспорт счетов.\n\n## Что сделать\n\n- [ ] PDF-выгрузка\n- [ ] CSV-выгрузка\n\n## Сценарии\n\n1. выгрузка в PDF\n\n## Вопросы\n\n1. ✅ Формат? **Ответ:** PDF.\n";
  const bodyOf = (f: FakeGitHub) => byOp(f, "UpdateIssue").at(-1)?.body;
  const edit = (args: string[], body = BODY) => {
    const f = new FakeGitHub(REC);
    f.issue(47).body = body;
    return {
      f,
      r: task(f, ["edit", "47", ...args], REPO, { cwd: elsewhere() }),
    };
  };

  it("task edit заменяет текст, который встречается в описании один раз", () => {
    const { f, r } = edit([
      "--replace",
      "Экспорт счетов.",
      "Экспорт счетов клиенту.",
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(bodyOf(f)).toBe(
      BODY.replace("Экспорт счетов.", "Экспорт счетов клиенту."),
    );
    expect(byOp(f, "UpdateIssue")).toHaveLength(1);
    // последняя строка — шаг автомата (#842) по записанному описанию
    expect(r.out.split("\n")).toEqual([
      "+ #47: description — 1 edit: replaced «Экспорт счетов.»",
      `Next: ${RUN}task start 47 --branch '<type>/47-<slug>' --repo miroshnik/elves`,
    ]);
  });

  describe("task edit отказывает, если текст не найден или встречается дважды, и ничего не меняет", () => {
    const refused = (args: string[], message: string) => {
      const { f, r } = edit(args);
      expect(r.code).toBe(2);
      expect(r.err).toContain(message);
      expect(f.mutations).toEqual([]);
    };
    it("замена: текста нет", () =>
      refused(
        ["--replace", "XML-выгрузка", "JSON"],
        "#47: --replace «XML-выгрузка» — not found in the description",
      ));
    it("замена: текст встречается дважды", () =>
      refused(
        ["--replace", "-выгрузка", "-экспорт"],
        "#47: --replace «-выгрузка» — found 2 times, expected once: give a longer text",
      ));
    it("пункт: раздела нет", () =>
      refused(
        ["--add", "## Готово, когда", "файл открывается"],
        "#47: --add — no section «## Готово, когда»",
      ));
    it("отметка: пункта нет", () =>
      refused(
        ["--check", "XML"],
        "#47: --check «XML» — no unchecked item «- [ ] …» with it",
      ));
    it("отметка: подходят два пункта", () =>
      refused(
        ["--check", "выгрузка"],
        "#47: --check «выгрузка» — 2 unchecked items with it, expected one: give a longer text",
      ));
    it("без правок", () =>
      refused(
        [],
        "task edit: expected edits — --replace <old> <new>, --add <section> <item>, --check <item text>",
      ));
    it("правке не хватает аргумента", () =>
      refused(
        ["--replace", "Экспорт"],
        "task edit: --replace expects 2 values: --replace <old> <new>",
      ));
  });

  it("task edit добавляет пункт в раздел и отмечает пункт выполненным", () => {
    const { f, r } = edit([
      "--add",
      "## Что сделать",
      "XML-выгрузка",
      "--add",
      "## Сценарии",
      "выгрузка в CSV",
      "--check",
      "PDF",
    ]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    // вид пункта — по последнему пункту раздела: чек-лист — `- [ ]`, нумерованный — следующий номер
    expect(bodyOf(f)).toBe(
      BODY.replace(
        "- [ ] PDF-выгрузка\n- [ ] CSV-выгрузка\n",
        "- [x] PDF-выгрузка\n- [ ] CSV-выгрузка\n- [ ] XML-выгрузка\n",
      ).replace(
        "1. выгрузка в PDF\n",
        "1. выгрузка в PDF\n2. выгрузка в CSV\n",
      ),
    );
    expect(r.out.split("\n")[0]).toBe(
      "+ #47: description — 3 edits: added to «## Что сделать», added to «## Сценарии», checked «PDF»",
    );
  });

  it("task edit --add в пустой раздел вопросов нумерует вопрос с 1", () => {
    // `task answer <N> <k>` ищет вопрос по номеру: пункт `- ` в пустом разделе вопросов он не находил (#795)
    const body = "Экспорт.\n\n## Готово, когда\n\n## Вопросы\n";
    const { f, r } = edit(
      [
        "--add",
        "## Вопросы",
        "Формат?",
        "--add",
        "## Готово, когда",
        "файл открывается",
      ],
      body,
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    // другой пустой раздел — `- `, как прежде
    expect(bodyOf(f)).toBe(
      "Экспорт.\n\n## Готово, когда\n\n- файл открывается\n\n## Вопросы\n\n1. Формат?\n",
    );
    const answered = task(f, ["answer", "47", "1", "PDF."]);
    expect(answered.err).toBe("");
    expect(answered.code).toBe(0);
    expect(bodyOf(f)).toContain("\n1. ✅ Формат? **Ответ:** PDF.\n");
    // раздел вопросов на другом языке словаря — тоже с 1
    expect(
      bodyOf(
        edit(["--add", "## Questions", "Format?"], "Export.\n\n## Questions\n")
          .f,
      ),
    ).toBe("Export.\n\n## Questions\n\n1. Format?\n");
  });

  it("несколько правок task edit в одном вызове применяются вместе или не применяются", () => {
    const together = edit([
      "--replace",
      "Экспорт счетов.",
      "Экспорт.",
      "--check",
      "CSV",
    ]);
    expect(together.r.code).toBe(0);
    expect(byOp(together.f, "UpdateIssue")).toHaveLength(1);
    expect(bodyOf(together.f)).toBe(
      BODY.replace("Экспорт счетов.", "Экспорт.").replace(
        "- [ ] CSV",
        "- [x] CSV",
      ),
    );
    // вторая правка не находит текст — первая тоже не записана
    const none = edit([
      "--replace",
      "Экспорт счетов.",
      "Экспорт.",
      "--check",
      "XML",
    ]);
    expect(none.r.code).toBe(2);
    expect(none.f.mutations).toEqual([]);
    // правки идут по порядку: следующая видит текст предыдущей
    const chained = edit([
      "--add",
      "## Что сделать",
      "XML-выгрузка",
      "--check",
      "XML",
    ]);
    expect(bodyOf(chained.f)).toContain("- [x] XML-выгрузка\n");
  });

  // подпись после `---` в конце описания (#603) — не пункт раздела: новый пункт встаёт до неё
  it("`task edit --add` ставит пункт в раздел до подписи в конце описания", () => {
    const body = `Что сделать.\n\n## Что сделать\n\n- [ ] PDF\n\n${SIGNATURE}`;
    const { f, r } = edit(["--add", "## Что сделать", "CSV"], body);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(bodyOf(f)).toBe(
      body.replace("- [ ] PDF\n", "- [ ] PDF\n- [ ] CSV\n"),
    );
  });
});

/**
 * Закрытие после мержа шло фазами друг за другом: деплой, `task close`, актуализация блока субагентом, — медиана 8,5 мин
 * и 12 ходов на пиковом контексте, больше половины — ходы модели: прочитать справочник, собрать задание субагенту.
 * Актуализация от деплоя не зависит и идёт параллельно с ним, а задание печатает скрипт: агенту не нужен справочник.
 * Нет эпика или открытых задач в нём — актуализировать нечего, субагент не нужен.
 *
 * Субагент сам собирал то, что знает скрипт (#435): в одном проекте 248 запусков, ~35 вызовов на запуск, из них 40% —
 * `gh`. Механику — blocked by на выполненных задачах, метку вопросов без открытых вопросов, milestone без открытых задач
 * — делает `epic refresh`; тексты задач эпика и файлы PR кладёт в задание, его печатает `--assignment` — первым
 * вызовом субагента: сессия на пиковом контексте не переписывает десятки КБ в вызов субагента.
 */
describe("epic refresh делает механику актуализации блока и печатает задание субагенту", () => {
  const REFERENCE = readFileSync(
    new URL("../../../skills/github/reference.md", import.meta.url),
    "utf8",
  );
  // пять проверок канона — список между «Five checks:» и «What was fixed» в справочнике
  const CHECKS = (
    /Five checks:\n\n([\s\S]*?)\n\nWhat was fixed/.exec(REFERENCE)?.[1] ?? ""
  ).split(/\n(?=\d\. )/);
  const LEAD =
    "Задача #46 (эпик #45): актуализация блока после мержа — открытые задачи эпика привести в соответствие с выкаченным.";
  const merged46 = (
    f: FakeGitHub,
    files: FakeGitHub["prs"][number]["files"] = [],
  ) =>
    (f.prs[77] = {
      files,
      closes: [46],
      head: "feat/46-project-check",
      base: "main",
      model: null,
      merged: true,
    });
  /** Подзадача эпика #45 — новая открытая задача (#561, #562, …: следующие за последней задачей записи). */
  const subtask = (f: FakeGitHub, title: string, ...more: string[]) =>
    task(f, ["new", "--title", title, "--epic", "45", ...more]).out.match(
      /^Created #(\d+)/,
    )![1]!;

  it("сессия получает от скрипта короткий промпт субагенту: строка «Задача #N (эпик #M)» и команда, которая печатает задание", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    const r = epicRefresh(f, ["46"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines.at(-3)).toBe(
      "Next: a subagent in the background — the two lines below are its whole prompt, pass them as is.",
    );
    // номер задачи — после слова «Задача»: actuals привязывает работу субагента к задаче, эпик после «эпик» — нет
    expect(lines.at(-2)).toBe(LEAD);
    expect(lines.at(-1)).toMatch(
      /^Задание целиком — тексты открытых задач эпика, файлы PR, .* печатает `bun --no-env-file \S+\/skills\/github\/scripts\/github\.ts epic refresh 46 --assignment --repo miroshnik\/elves`: позови первым; задачи и PR сам не собирай/,
    );
    // механике нечего править — ни мутаций, ни комментария к эпику
    expect(f.mutations).toEqual([]);
  });

  it("задание субагенту содержит тексты эпика и его открытых задач, файлы PR и проверки по смыслу — 1, 3 и 5", () => {
    const f = new FakeGitHub(REC);
    merged46(f, [
      "skills/github/scripts/github.ts",
      {
        path: "docs/old.md",
        changeType: "DELETED",
        additions: 0,
        deletions: 12,
      },
    ]);
    f.issue(45).body = "Цель эпика: проект по канону.";
    f.issue(47).body =
      "Задача одной командой.\n\n## Сценарии\n\n1. task new заводит задачу";
    const closed = subtask(
      f,
      "Закрытая задача",
      "--body",
      "Текст закрытой задачи",
    );
    f.closed(Number(closed));
    const before = f.mutations.length;
    const r = epicRefresh(f, ["46", "--assignment"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toBe(LEAD);
    expect(lines).toContain(
      "Репозиторий miroshnik/elves. Выкачено: #46 «GitHub · Проект по канону — github project check и fix», PR #77, дифф — `git log -p -E --grep '#46([^0-9]|$)' origin/main`.",
    );
    expect(r.out).toContain(
      "Файлы PR #77:\n- skills/github/scripts/github.ts (+1 −1)\n- docs/old.md (deleted, +0 −12)",
    );
    expect(r.out).toContain(
      "## Эпик #45 «GitHub · Скилл github: проект и задачи по канону одной командой»\n~~~~markdown\nЦель эпика: проект по канону.\n~~~~",
    );
    expect(r.out).toContain(
      "## Открытые задачи эпика — его подзадачи (sub-issues), а не список в описании эпика",
    );
    // под заголовком — куда идёт находка-повтор проверки 5 (#636): #47 в записи — «В работе»
    expect(r.out).toContain(
      "### #47 «GitHub · Задача одной командой — github task»\nСтатус «В работе» — задача уже идёт: находку-повтор того же рода сюда не дописывать, а завести новой задачей.\n" +
        "~~~~markdown\nЗадача одной командой.\n\n## Сценарии\n\n1. task new заводит задачу\n~~~~",
    );
    // закрытая задача эпика в задание не идёт
    expect(r.out).not.toContain("Текст закрытой задачи");
    // механику проверок 2 и 4 сделал скрипт — субагенту из пяти проверок канона остаются проверки по смыслу
    expect(CHECKS).toHaveLength(5);
    expect(CHECKS.every((c, i) => c.startsWith(`${i + 1}. **`))).toBe(true);
    for (const i of [0, 2, 4]) expect(r.out).toContain(CHECKS[i]!);
    for (const i of [1, 3]) expect(r.out).not.toContain(CHECKS[i]!);
    expect(r.out).toContain(
      "#46, эпик #45 и их milestone не закрывать — это сделает task close после тебя",
    );
    // итог — всегда, и «блок актуален» тоже: по нему task close видит, что актуализация закончена (#571)
    expect(r.out).toContain("Итог — всегда: «report» файла");
    expect(r.out).toContain(
      "Скрипт пишет его комментарием к эпику #45 — «Актуализация после #46, итог: …»",
    );
    // задание печатается, ничего не меняя
    expect(f.mutations.length).toBe(before);
  });

  it("blocked by на закрытой задаче снимает сам epic refresh, на открытой — оставляет", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.blockedBy[47] = [46, 49];
    const r = epicRefresh(f, ["46"]);
    expect(byOp(f, "RemoveBlockedBy")).toEqual([
      { issueId: f.issue(47).id, blockingIssueId: f.issue(46).id },
    ]);
    expect(f.blockedBy[47]).toEqual([49]);
    expect(r.out).toContain("+ #47: blocked by #46 (closed) removed");
  });

  it("blocked by на влитой, но ещё открытой задаче — её PR влит — снимается тоже", () => {
    const f = new FakeGitHub(REC);
    f.prs[78] = {
      files: [],
      closes: [47],
      head: "feat/47-task",
      base: "main",
      model: null,
      merged: true,
    };
    const next = subtask(f, "Экспорт", "--blocked-by", "47");
    expect(f.blockedBy[Number(next)]).toEqual([47]);
    const r = epicRefresh(f, ["47"]);
    expect(f.blockedBy[Number(next)]).toEqual([]);
    expect(r.out).toContain(`+ #${next}: blocked by #47 (merged) removed`);
  });

  it("blocked by на issue другого репозитория: закрытый снимается и назван с репозиторием, открытый с номером влитой задачи — остаётся", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    const other = (number: number, state: string) => ({
      repo: "acme/runtime",
      number,
      state,
      title: "Падает при старте",
      id: `I_ext${number}`,
    });
    f.blockedBy[47] = [other(7, "CLOSED"), other(46, "OPEN")];
    const r = epicRefresh(f, ["46"]);
    expect(byOp(f, "RemoveBlockedBy")).toEqual([
      { issueId: f.issue(47).id, blockingIssueId: "I_ext7" },
    ]);
    expect(r.out).toContain(
      "+ #47: blocked by acme/runtime#7 (closed) removed",
    );
    expect(byOp(f, "AddComment")[0].body).toContain(
      "у #47 снят blocked by на выполненных acme/runtime#7",
    );
  });

  it("метку вопросов у задачи эпика без открытых вопросов снимает сам epic refresh, с открытым вопросом — оставляет", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.labelIssue(47, "вопросы");
    f.issue(47).body = "## Вопросы\n\n1. ✅ Формат?\n   Ответ: PDF.\n";
    // метку вопросов задаче с открытым вопросом ставит сам task new
    const other = Number(
      subtask(
        f,
        "Экспорт",
        "--body",
        "## Вопросы\n\n1. ✅ Формат? Ответ: PDF.\n2. Срок?\n",
      ),
    );
    // метка на английском (проект сменил язык) — тоже метка вопросов; раздела нет — открытых вопросов нет
    f.labelIssue(45, "questions");
    const r = epicRefresh(f, ["46"]);
    expect(byOp(f, "RemoveLabels")).toEqual([
      { labelableId: f.issue(45).id, labelIds: [f.labelId("questions")] },
      { labelableId: f.issue(47).id, labelIds: [f.labelId("вопросы")] },
    ]);
    expect(f.issue(47).labels.nodes).toEqual([]);
    expect(f.issue(other).labels.nodes).toEqual([{ name: "вопросы" }]);
    expect(r.out).toContain(
      "+ #47: label «вопросы» removed — no open questions",
    );
  });

  it("milestone задач эпика без открытых задач закрывает сам epic refresh, milestone самой задачи оставляет task close", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    const own = f.milestone("GitHub · 0 · Проект");
    f.issueMilestones[46] = own.id;
    const done = Number(subtask(f, "Сделанная"));
    const stage = f.milestone("GitHub · 1 · Задачи");
    f.issueMilestones[done] = stage.id;
    f.closed(done);
    const later = f.milestone("GitHub · 2 · Дальше");
    f.issueMilestones[47] = later.id;
    const r = epicRefresh(f, ["46"]);
    expect(f.closedMilestones).toEqual([stage.number]);
    expect(r.out).toContain(
      "+ milestone «GitHub · 1 · Задачи» closed: no open tasks left",
    );
  });

  it("правки скрипта — одной строкой в комментарии к эпику; повторный запуск ничего не правит и не комментирует", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.blockedBy[47] = [46];
    f.labelIssue(47, "вопросы");
    const r = epicRefresh(f, ["46"]);
    expect(byOp(f, "AddComment")).toEqual([
      {
        subjectId: f.issue(45).id,
        body: "Актуализация после #46, скрипт: у #47 снят blocked by на выполненных #46; у #47 снята метка «вопросы»: открытых вопросов нет.",
      },
    ]);
    expect(r.out).toContain("+ epic #45: a comment with the script's fixes");
    const before = f.mutations.length;
    epicRefresh(f, ["46"]);
    expect(f.mutations.length).toBe(before);
  });

  it("ответ на открытый вопрос в комментарии и копии связей в тексте задание называет, а не правит", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.issue(45).body =
      "Цель.\n\n## План\n\n- #46 «Проект»\n- [ ] #47 «Задача»\n- #12 чужая задача — не подзадача";
    f.issue(47).body =
      "Задача.\n\nПосле #46 — сначала проект.\n⛔ ждёт решения\n\n## Вопросы\n\n1. Формат?\n2. ✅ Срок? Ответ: неделя.\n3. Цвет?\n";
    f.comments[47] = [
      {
        body: "Ответы владельца:\n1. ✅ PDF\n2. ✅ месяц",
        url: "https://github.com/miroshnik/elves/issues/47#issuecomment-1",
      },
      {
        body: "1. ✅ PDF и CSV",
        url: "https://github.com/miroshnik/elves/issues/47#issuecomment-2",
      },
    ];
    expect(epicRefresh(f, ["46"]).out).not.toContain("+ ");
    expect(f.mutations).toEqual([]);
    const r = epicRefresh(f, ["46", "--assignment"]);
    expect(r.out).toContain(
      "## Копии связей в тексте — убрать: связи держит GitHub (sub-issue, blocked by)\n- #45: «- #46 «Проект»»\n- #45: «- [ ] #47 «Задача»»\n- #47: «После #46 — сначала проект.»\n- #47: «⛔ ждёт решения»",
    );
    // #12 — не подзадача эпика: пункт списка с ней — не копия связи
    expect(r.out).not.toContain("- #45: «- #12");
    // ответ — из последнего комментария; на уже отмеченный вопрос 2 и на вопрос без ответа 3 — ничего
    expect(r.out).toContain(
      "- #47, вопрос 1: «PDF и CSV» — https://github.com/miroshnik/elves/issues/47#issuecomment-2",
    );
    expect(r.out).not.toContain("вопрос 2");
    expect(r.out).not.toContain("вопрос 3");
    expect(f.mutations).toEqual([]);
  });

  // имя команды зовёт дать ей номер эпика, а у эпика своего эпика нет: ответ был бы «не нужна» (#1018)
  it("номер самого эпика вместо влитой задачи — ошибка, а не «актуализация не нужна»", () => {
    const f = new FakeGitHub(REC);
    const r = epicRefresh(f, ["45"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "#45 is an epic — epic refresh takes the numbers of its shipped tasks",
    );
    expect(f.mutations).toEqual([]);
  });

  it("у задачи без эпика скрипт пишет, что актуализация не нужна", () => {
    const f = new FakeGitHub(REC);
    const r = epicRefresh(f, ["49"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      "○ refresh not needed: #49 has no epic. Next: task close 49 — after the deploy, where the merge deploys.",
    );
  });

  it("в эпике нет открытых задач, кроме этой, — субагент без проверок по смыслу не нужен: механика и строка «актуализация не нужна»", () => {
    const f = new FakeGitHub(REC);
    f.prs[78] = {
      files: [],
      closes: [47],
      head: "feat/47-task",
      base: "main",
      model: null,
      merged: true,
    };
    const stage = f.milestone("GitHub · 0 · Проект");
    f.issueMilestones[46] = stage.id;
    const r = epicRefresh(f, ["47"]);
    expect(r.code).toBe(0);
    expect(f.closedMilestones).toEqual([stage.number]);
    expect(r.out.split("\n").at(-1)).toBe(
      "○ refresh not needed: epic #45 has no open tasks besides #47. Next: task close 47 — after the deploy, where the merge deploys.",
    );
    expect(epicRefresh(f, ["47", "--assignment"]).out).toBe(
      "○ refresh not needed: epic #45 has no open tasks besides #47. Next: task close 47 — after the deploy, where the merge deploys.",
    );
  });

  it("задачи эпика в задании — его подзадачи (sub-issues): список задач в описании эпика туда не попадает", () => {
    const f = new FakeGitHub(REC);
    f.issue(45).body =
      "## План\n\n- #48 «GitHub · Старая задача из плана»\n- #49 «GitHub · Задача без эпика»";
    const r = epicRefresh(f, ["46", "--assignment"]);
    expect(r.out).toContain(
      "### #47 «GitHub · Задача одной командой — github task»",
    );
    expect(r.out).not.toContain("### #48");
    expect(r.out).not.toContain("### #49");
  });

  it("новая открытая подзадача эпика попадает в задание", () => {
    const f = new FakeGitHub(REC);
    subtask(f, "Экспорт счетов");
    const r = epicRefresh(f, ["47", "--assignment"]);
    expect(r.out).toContain("### #561 «GitHub · Экспорт счетов»");
    expect(r.out).not.toContain("### #47 ");
  });

  /** Строка задания сразу под заголовком открытой задачи эпика. */
  const underHeading = (out: string, heading: string) => {
    const lines = out.split("\n");
    expect(lines).toContain(heading);
    return lines[lines.indexOf(heading) + 1];
  };

  /**
   * Диспетчер эпика, 19.10.2026 (#636): проверка 5 после почти каждой закрытой задачи заводила новую задачу «Стандарт · …»
   * на следующий дубль рядом — семь задач по 0,5–1 ч за день, у каждой свой PR, CI, деплой и своя актуализация, которая
   * снова что-то находила. Находке того же рода есть место в открытой задаче эпика в Бэклоге: задание называет у открытых
   * задач, куда её дописать, а итог — куда она ушла.
   */
  it("находка-повтор дописывается в открытую задачу эпика того же рода в Бэклоге, а не заводит новую", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.status(47, "Бэклог");
    const before = f.mutations.length;
    const r = epicRefresh(f, ["46", "--assignment"]);
    expect(r.code).toBe(0);
    expect(
      underHeading(
        r.out,
        "### #47 «GitHub · Задача одной командой — github task»",
      ),
    ).toBe(
      "Статус «Бэклог» — находку-повтор того же рода (тот же помощник, модуль или стандарт) дописать сюда пунктом в «Что сделать» (и сценарий, если нужен), новую задачу не заводить.",
    );
    // проверка 5 канона, которую задание цитирует: сначала открытая задача эпика того же рода в Бэклоге, затем — новая
    expect(CHECKS[4]!.replace(/\s+/g, " ")).toContain(
      "First look for an open task of the epic about the same helper, module or standard. If it is in Backlog, add the finding to its «What to do»",
    );
    expect(r.out).toContain(CHECKS[4]!);
    // итог называет, куда ушла находка
    expect(r.out).toContain(
      "что поправил, находку-повтор — с тем, куда она ушла: «дописано в #N» или «заведена #new1»;",
    );
    expect(r.out.split("\n").at(-1)).toBe(
      "Ответ — правки по строке с номерами задач (находка-повтор — «дописано в #N» или «заведена #M») и вопросы владельцу, если есть; иначе «Блок актуален».",
    );
    expect(f.mutations.length).toBe(before);
  });

  it("задача того же рода в работе — находка заводит новую задачу", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.status(47, "В работе");
    // Бэклог, но PR уже открыт — задача тоже идёт
    const opened = subtask(f, "Экспорт счетов");
    f.prs[80] = {
      files: [],
      closes: [Number(opened)],
      head: `feat/${opened}-invoice-export`,
      base: "main",
      model: null,
    };
    const r = epicRefresh(f, ["46", "--assignment"]);
    expect(r.code).toBe(0);
    expect(
      underHeading(
        r.out,
        "### #47 «GitHub · Задача одной командой — github task»",
      ),
    ).toBe(
      "Статус «В работе» — задача уже идёт: находку-повтор того же рода сюда не дописывать, а завести новой задачей.",
    );
    expect(
      underHeading(r.out, `### #${opened} «GitHub · Экспорт счетов»`),
    ).toBe(
      "PR #80 открыт — задача уже идёт: находку-повтор того же рода сюда не дописывать, а завести новой задачей.",
    );
    expect(CHECKS[4]!.replace(/\s+/g, " ")).toContain(
      "If it is In progress or has an open PR, file a new task",
    );
  });

  /**
   * Субагент обновления эпика — 27 ходов на обновление; в пяти проектах за две недели ≈ 1800 прямых вызовов `gh` (#669),
   * хотя задание уже содержит тексты эпика и его задач. Правки — одним файлом: `--apply` сверяет все до изменений,
   * применяет все или ни одной и сам пишет итог в эпик.
   */
  const refreshFile = (data: unknown) => {
    const file = path.join(scratch(), "refresh.json");
    writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const BODY47 =
    "Задача.\n\nПосле #46 — сначала проект.\n\n## Что сделать\n\n- [ ] экспорт\n\n## Вопросы\n\n1. Формат?\n";

  it("epic refresh --apply применяет все правки файла и пишет комментарий в эпик", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.issue(47).body = BODY47;
    f.labelIssue(47, "вопросы");
    f.blockedBy[47] = [49];
    const extra = Number(subtask(f, "Лишняя"));
    const shipped = Number(subtask(f, "Уже сделана"));
    const file = refreshFile({
      report: "у #47 убрана копия связи, ответ на вопрос 1; заведена #new1",
      edits: [
        { task: 47, replace: "После #46 — сначала проект.\n\n", with: "" },
        { task: 47, add: "## Что сделать", item: "импорт" },
        { task: 47, check: "экспорт" },
        { task: 47, answer: 1, text: "CSV" },
        { task: 47, unblock: 49 },
        { task: extra, close: "not needed" },
        { task: shipped, close: "done" },
        { new: "Стандарт · одна выгрузка" },
      ],
    });
    const r = epicRefresh(f, ["46", "--apply", file]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    // правки описания — по порядку, одной записью
    expect(
      byOp(f, "UpdateIssue").filter((m) => m.id === f.issue(47).id),
    ).toEqual([
      {
        id: f.issue(47).id,
        body: "Задача.\n\n## Что сделать\n\n- [x] экспорт\n- [ ] импорт\n\n## Вопросы\n\n1. ✅ Формат? **Ответ:** CSV",
      },
    ]);
    expect(f.issue(47).labels.nodes).toEqual([]);
    expect(f.blockedBy[47]).toEqual([]);
    expect([f.issue(extra).state, f.issue(extra).stateReason]).toEqual([
      "CLOSED",
      "NOT_PLANNED",
    ]);
    expect([f.issue(shipped).state, f.issue(shipped).stateReason]).toEqual([
      "CLOSED",
      "COMPLETED",
    ]);
    const created = Number(/^Created #(\d+)/m.exec(r.out)![1]);
    expect(f.issue(created).parent).toEqual({ id: f.issue(45).id, number: 45 });
    // итог — комментарием в эпик, #new1 — номер заведённой задачи: по нему task close видит, что обновление закончено
    expect(byOp(f, "AddComment").at(-1)).toEqual({
      subjectId: f.issue(45).id,
      body: `Актуализация после #46, итог: у #47 убрана копия связи, ответ на вопрос 1; заведена #${created}`,
    });
    expect(r.out.split("\n").at(-1)).toBe(
      `+ epic #45: the refresh report — «у #47 убрана копия связи, ответ на вопрос 1; заведена #${created}»`,
    );
    // без правок — только итог «блок актуален»
    const g = new FakeGitHub(REC);
    merged46(g);
    expect(
      epicRefresh(g, [
        "46",
        "--apply",
        refreshFile({ report: "блок актуален" }),
      ]).code,
    ).toBe(0);
    expect(g.mutations.map((m) => m.op)).toEqual(["AddComment"]);
  });

  it("epic refresh --apply с невыполнимой правкой ничего не меняет и называет её", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.issue(47).body = BODY47;
    f.closed(Number(subtask(f, "Закрытая")));
    const closed = f.mutations.length;
    const file = refreshFile({
      report: "заведена #new2",
      edits: [
        { task: 47, check: "экспорт" },
        { task: 47, replace: "XML-выгрузка", with: "JSON" },
        { task: 46, close: "done" },
        { task: 47, answer: 3, text: "CSV" },
        { task: 47, unblock: 49 },
        { task: 47, check: "импорт", close: "done" },
        { new: " " },
      ],
    });
    const r = epicRefresh(f, ["46", "--apply", file]);
    expect(r.code).toBe(2);
    expect(r.err).toBe(
      `error: --apply ${file}: nothing changed — ` +
        "edit 2: #47: --replace «XML-выгрузка» — not found in the description; " +
        "edit 3: #46 shipped — task close closes it; editable: #45, #47; " +
        "edit 4: #47: no question 3 in «## Вопросы»; questions: 1; " +
        "edit 5: #47 isn't blocked by #49; blocked by: none; " +
        "edit 6: expected one action of replace, add, check, answer, unblock, close, new, not check and close; " +
        "edit 7: «new» — the new task's title; " +
        "report: #new2 — the file has 0 «new» edits",
    );
    expect(f.mutations.length).toBe(closed);
    // без итога файл не применяется: по нему task close видит конец обновления
    expect(
      epicRefresh(f, ["46", "--apply", refreshFile({ edits: [] })]).err,
    ).toContain("no «report»");
    expect(f.mutations.length).toBe(closed);
  });

  it("задание обновления содержит формат файла правок и всё о задачах эпика", () => {
    const f = new FakeGitHub(REC);
    merged46(f);
    f.issue(47).body = BODY47;
    const r = epicRefresh(f, ["46", "--assignment"]);
    expect(r.code).toBe(0);
    // применяет правки одна команда, gh субагенту не нужен: тексты задач — в задании, дифф — git log
    expect(r.out).toMatch(
      /и примени `bun --no-env-file \S+github\.ts epic refresh 46 --apply <файл> --repo miroshnik\/elves` — он сверяет каждую правку/,
    );
    expect(r.out).toContain(
      "«report» — текст после «Актуализация после #46, итог:», в нём «#new1», «#new2» — номера новых задач. Пример:",
    );
    const example = /~~~~json\n([\s\S]*?)\n~~~~/.exec(r.out)![1]!;
    const parsed = JSON.parse(example);
    expect(
      parsed.edits.map((e: Record<string, unknown>) =>
        Object.keys(e).find(
          (k) =>
            k !== "task" &&
            k !== "with" &&
            k !== "item" &&
            k !== "text" &&
            k !== "body",
        ),
      ),
    ).toEqual(["replace", "add", "check", "answer", "unblock", "close", "new"]);
    expect(parsed.edits[0].task).toBe(47);
    expect(r.out).toContain("~~~~markdown\n" + BODY47.trim() + "\n~~~~");
    expect(r.out).not.toMatch(/`gh \S/);
  });
});

/**
 * После мержа PR сессия делала ещё ≈21 ход на пиковом контексте — факт, статус, milestone, уборка ветки. `task close`
 * сворачивает это в один вызов; актуализацию блока до него делает субагент со свежим контекстом.
 */
describe("task close закрывает задачу одной командой", () => {
  const FACT =
    "Факт: 0.25 ч активных в Claude Code (оценка 0.25 ч, ×1.00). 1 сессия, 2 промпта, стена 0.3 ч, покрытие full. PR #77; 1 коммит, дифф 12 строк.";
  // actuals — подпроцесс (внешний край): в тестах подменяется, его вывод печатается как есть; снятие стеков task-env молчит,
  // git — настоящий
  const actuals =
    (
      calls: string[][],
      r: { status: number; stdout?: string; stderr?: string } = {
        status: 0,
        stdout: FACT + "\nкомментарий «Факт» создан\n",
      },
    ) =>
    (cmd: string, args: string[], cwd?: string) =>
      cmd !== "bun"
        ? realRun(cmd, args, cwd)
        : isTaskEnv(args)
          ? { status: 0, stdout: "", stderr: "" }
          : (calls.push([cmd, ...args]),
            {
              status: r.status,
              stdout: r.stdout ?? "",
              stderr: r.stderr ?? "",
            });
  const mergedPr = (f: FakeGitHub, closes: number, head = `fix/${closes}-x`) =>
    (f.prs[77] = {
      files: [],
      closes: [closes],
      head,
      base: "main",
      model: null,
      merged: true,
    });

  it("PR задачи влит: задача закрыта, факт записан actuals, Status «Готово» — в выводе всё сделанное и следующий шаг", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 49);
    const calls: string[][] = [];
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals(calls),
    });
    expect(r.code).toBe(0);
    expect(byOp(f, "CloseIssue")).toEqual([
      { issueId: f.issue(49).id, stateReason: "COMPLETED" },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.slice(-5)).toEqual([
      "fact",
      "49",
      "--repo",
      REPO,
      "--write",
    ]);
    expect(calls[0]!.slice(0, 2)).toEqual(["bun", "--no-env-file"]);
    expect(calls[0]![2]).toMatch(/skills\/actuals\/scripts\/actuals\.ts$/);
    expect(statusSet(f)).toEqual([[49, "Готово"]]);
    expect(r.out).toContain("+ #49 closed: PR #77 merged");
    expect(r.out).toContain(FACT);
    expect(r.out).toContain("+ #49: Status «Готово»");
    // у задачи нет эпика — актуализировать нечего, следующий шаг — конец сессии
    expect(r.out.split("\n").at(-1)).toStartWith(
      "Next: none — the task's steps are over; the last line of the answer is one of three",
    );
  });

  /** Итог актуализации эпика #45 после задачи — комментарий субагента к эпику. */
  const reported = (
    f: FakeGitHub,
    number: number,
    body = `Актуализация после #${number}, итог: блок актуален`,
  ) =>
    (f.comments[45] = [
      ...(f.comments[45] ?? []),
      {
        body,
        url: `https://github.com/miroshnik/elves/issues/45#issuecomment-${number}`,
      },
    ]);

  /**
   * Актуализация блока идёт до `task close`, параллельно с деплоем, субагентом. Исполнитель диспетчера запустил её фоном,
   * не дождался, закрыл задачу и ответил (#571): следующий `task queue` убрал его worktree, а субагент работал в нём —
   * без каталога он не применил ни одной правки. Конец актуализации виден по её итогу — комментарию к эпику
   * «Актуализация после #N, итог: …»; комментарий механики скрипта пишется до субагента и итогом не считается.
   */
  it("актуализация эпика ещё не отчиталась — отказ с подсказкой дождаться", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 46);
    reported(
      f,
      46,
      "Актуализация после #46, скрипт: у #47 снят blocked by на выполненных #46.",
    );
    // итог актуализации после другой задачи
    reported(f, 4);
    const calls: string[][] = [];
    const r = task(f, ["close", "46", "--no-git"], REPO, {
      run: actuals(calls),
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "#46 is too early to close: the epic refresh hasn't reported — epic #45 has open tasks besides #46 (1), and no comment «Актуализация после #46, итог: …» on it.",
    );
    expect(r.err).toContain(
      "The refresh subagent is at work — wait for its answer, then task close 46 again;",
    );
    expect(f.mutations).toEqual([]);
    expect(calls).toEqual([]);
  });

  // без перегиба: итог на любом языке словаря и в разметке; «не нужна» — без эпика или без других открытых задач в нём
  it("итог актуализации в комментарии к эпику — задача закрыта, последняя строка — конец сессии", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 46);
    reported(f, 46, "**Refresh after #46, result:** the block is current");
    const r = task(f, ["close", "46", "--no-git"], REPO, { run: actuals([]) });
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[46, "Готово"]]);
    expect(r.out.split("\n").at(-1)).toStartWith(
      "Next: none — the task's steps are over; the last line of the answer is one of three",
    );
  });

  it("epic refresh принимает отчёт и пропускает task close, как прежде task actualize", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 46);
    const close = () =>
      task(f, ["close", "46", "--no-git"], REPO, { run: actuals([]) });
    // до отчёта отказ называет команду её нынешним именем
    const early = close();
    expect(early.code).toBe(2);
    expect(early.err).toContain("it wasn't launched — epic refresh 46 and");
    expect(early.err).not.toContain("actualize");
    const file = path.join(scratch(), "refresh.json");
    writeFileSync(file, JSON.stringify({ report: "блок актуален" }));
    expect(epicRefresh(f, ["46", "--apply", file]).code).toBe(0);
    const posted = byOp(f, "AddComment").map((c) => String(c.body));
    expect(posted).toEqual(["Актуализация после #46, итог: блок актуален"]);
    // task close читает то, что команда написала в эпик: фейковый GitHub мутаций в комментарии не переносит
    reported(f, 46, posted[0]);
    const r = close();
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[46, "Готово"]]);
    // псевдонима у прежнего имени нет
    const former = task(f, ["actualize", "46"]);
    expect(former.code).toBe(2);
    expect(former.err).toContain("actualize");
  });

  /**
   * Параллельных сессий много, и по хвосту каждой надо видеть, закончила она или чего-то ждёт. Подсказка приходит с
   * выводом `task close`: сессия на пиковом контексте, и канон от неё дальше всего. Исходов три: работа сделана, а
   * владельцу есть что решать — «Сессию можно закрывать» читалось бы как «решать нечего», и вопросы терялись.
   */
  it("последняя строка вывода называет три исхода конца сессии: всё сделано, всё сделано, но есть вопросы, осталось", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 47);
    const last = task(f, ["close", "47", "--no-git"], REPO, {
      run: actuals([]),
    })
      .out.split("\n")
      .at(-1)!;
    expect(last).toContain(
      "Next: none — the task's steps are over; the last line of the answer is one of three: «Всё сделано. Сессию можно закрывать.»; " +
        "the owner has something to decide — «Всё сделано, но есть вопросы: …» with the questions themselves, without «Всё сделано. Сессию можно закрывать.»; " +
        "something remains — «Осталось: …».",
    );
  });

  /**
   * В режиме auto сессия ведёт задачу целиком без спроса, и закрыть её — последний шаг, оставшийся человеку: после
   * строки «Всё сделано. Сессию можно закрывать.» сессия архивирует себя сама. Архивная сессия уходит из списка, и
   * вопросы в её последнем ответе владелец уже не прочтёт — после двух других строк архивации нет. Манифест команда
   * не читает — называет условие словами.
   */
  it("последняя строка вывода называет архивацию сессии в режиме auto — только после «Всё сделано. Сессию можно закрывать.»", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 47);
    const last = task(f, ["close", "47", "--no-git"], REPO, {
      run: actuals([]),
    })
      .out.split("\n")
      .at(-1)!;
    expect(last).toContain(
      "In auto mode after «Всё сделано. Сессию можно закрывать.» — archive the session where the agent has the tool",
    );
    expect(last).toContain("; after the other two lines — don't.");
  });

  /**
   * Живая фоновая задача сессии — ожидание, наблюдатель за его выводом, субагент — держит архивацию: «still has live
   * work», 24 отказа в 17 сессиях (#437). На строке «всё сделано» всё нужное уже завершилось, оставшееся — забытое;
   * его остановка сразу давала архивацию. Команда задач сессии не видит — называет шаг словами.
   */
  it("последняя строка вывода называет остановку своих фоновых задач перед архивацией в режиме auto", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 47);
    const last = task(f, ["close", "47", "--no-git"], REPO, {
      run: actuals([]),
    })
      .out.split("\n")
      .at(-1)!;
    expect(last).toContain(
      "archive the session where the agent has the tool, first stopping its own background tasks still running " +
        "(a wait, a watcher over its output, a subagent): a live one blocks archiving;",
    );
  });

  /**
   * «Есть вопросы» без вопроса — шум: наблюдение, срок, предупреждение владелец читает в отчёте, решать ему нечего.
   * Такая сессия заканчивает как обычно и в режиме auto архивирует себя.
   */
  it("последняя строка вывода не считает вопросом информацию без решения: строка и архивация — как у «всё сделано»", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 47);
    const last = task(f, ["close", "47", "--no-git"], REPO, {
      run: actuals([]),
    })
      .out.split("\n")
      .at(-1)!;
    expect(last).toContain(
      "Information without a decision (an observation, a deadline, a warning) isn't a question: the line and archiving are as with «Всё сделано. Сессию можно закрывать.»",
    );
  });

  it("PR открыт или закрыт без мержа — ошибка до изменений, ничего не тронуто", () => {
    const f = new FakeGitHub(REC);
    f.prs[78] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      model: null,
      merged: false,
      state: "OPEN",
    };
    const calls: string[][] = [];
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals(calls),
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain("PR #78 open");
    expect(f.mutations).toEqual([]);
    expect(calls).toEqual([]);
  });

  // PR задачи, с которым GitHub её не связал: closedByPullRequestsReferences пуст, задача открыта
  const unlinkedPr = (
    f: FakeGitHub,
    pr: Partial<FakeGitHub["prs"][number]> = {},
  ) =>
    (f.prs[77] = {
      files: [],
      closes: [],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
      ...pr,
    });

  /**
   * GitHub бывает часами не связывает влитый PR с задачей по «Closes #N»: задача сама не закрывается, связи нет. PR
   * задачи тогда — среди последних PR основной ветки: по ветке `<type>/<N>-<slug>` или «Closes #N» в теле.
   */
  it("связи PR с задачей нет, влитый PR задачи найден по ветке — задача закрыта с комментарием о PR", () => {
    const f = new FakeGitHub(REC);
    unlinkedPr(f);
    const calls: string[][] = [];
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals(calls),
    });
    expect(r.code).toBe(0);
    expect(byOp(f, "AddComment")).toEqual([
      {
        subjectId: f.issue(49).id,
        body: "Закрыта по PR #77: GitHub не связал PR с задачей",
      },
    ]);
    expect(byOp(f, "CloseIssue")).toEqual([
      { issueId: f.issue(49).id, stateReason: "COMPLETED" },
    ]);
    expect(calls).toHaveLength(1);
    expect(statusSet(f)).toEqual([[49, "Готово"]]);
    expect(r.out).toContain(
      "+ #49 closed by PR #77 (branch fix/49-x): GitHub didn't link the PR to the task",
    );
  });

  it("связи нет, влитый PR с «Closes #N» в теле — задача закрыта по нему", () => {
    const f = new FakeGitHub(REC);
    unlinkedPr(f, {
      head: "export-invoices",
      body: "Экспорт счетов.\n\nCloses #49",
    });
    const r = task(f, ["close", "49", "--no-git"], REPO, { run: actuals([]) });
    expect(r.code).toBe(0);
    expect(byOp(f, "AddComment").map((c) => c.body)).toEqual([
      "Закрыта по PR #77: GitHub не связал PR с задачей",
    ]);
    expect(r.out).toContain(
      "+ #49 closed by PR #77 («Closes #49» in the body): GitHub didn't link the PR to the task",
    );
  });

  it("связи нет и влитого PR задачи нет — отказ с перечнем проверенного", () => {
    const f = new FakeGitHub(REC);
    // чужие PR: ветка задачи с тем же хвостом номера, её «Closes», упоминание без ключевого слова, мерж не в основную ветку
    f.prs[70] = {
      files: [],
      closes: [],
      head: "fix/149-x",
      body: "Closes #149",
      model: null,
      merged: true,
    };
    f.prs[71] = {
      files: [],
      closes: [],
      head: "docs/readme",
      body: "См. #49",
      model: null,
      merged: true,
    };
    f.prs[72] = {
      files: [],
      closes: [],
      head: "fix/49-x",
      base: "release",
      model: null,
      merged: true,
    };
    const calls: string[][] = [];
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals(calls),
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "#49 is too early to close: the task is open, no merged PR",
    );
    expect(r.err).toContain(
      "checked: the PR–task link, the branch <type>/49-<slug> and «Closes #49» in the body of the last 50 PRs into main",
    );
    expect(f.mutations).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("связи нет, PR задачи по ветке открыт — отказ, ничего не тронуто", () => {
    const f = new FakeGitHub(REC);
    unlinkedPr(f, { merged: false, state: "OPEN" });
    const r = task(f, ["close", "49", "--no-git"], REPO, { run: actuals([]) });
    expect(r.code).toBe(2);
    expect(r.err).toContain("#49 is too early to close: PR #77 open");
    // без перегиба: у задачи есть PR — закрывать issue руками она не велит
    expect(r.err).not.toContain("gh issue close");
    expect(f.mutations).toEqual([]);
  });

  // исполнитель задачи без PR не знал, что `task close` ждёт закрытой задачи, и ждал сам (#628)
  it("task close задачи без PR и с открытым issue подсказывает закрыть issue", () => {
    const f = new FakeGitHub(REC);
    const calls: string[][] = [];
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals(calls),
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain(
      "#49 is too early to close: the task is open, no merged PR",
    );
    expect(r.err).toContain(
      `a task without a PR (a data edit, a reconciliation, research) — close the issue as completed with a result comment: gh issue close 49 --repo ${REPO} --reason completed --comment "<result>", then task close 49 again`,
    );
    expect(f.mutations).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("задача закрыта без PR — факт и «Готово», задачу повторно не закрывает", () => {
    const f = new FakeGitHub(REC);
    f.closed(49);
    const calls: string[][] = [];
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals(calls),
    });
    expect(r.code).toBe(0);
    expect(byOp(f, "CloseIssue")).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(statusSet(f)).toEqual([[49, "Готово"]]);
  });

  it("actuals не установлен рядом — «actual unavailable: actuals is not installed», остальное сделано", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 49);
    const calls: string[][] = [];
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals(calls),
      env: { ELVES_ACTUALS: "/nowhere/actuals.ts" },
    });
    expect(r.code).toBe(0);
    expect(calls).toEqual([]);
    expect(r.out).toContain("○ actual unavailable: actuals is not installed");
    expect(statusSet(f)).toEqual([[49, "Готово"]]);
  });

  it("actuals упал — его ошибка строкой «!», остальное сделано", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 49);
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: actuals([], {
        status: 1,
        stderr: "ActualsError: the repository has no paths in the registry\n",
      }),
    });
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "! actuals fact: ActualsError: the repository has no paths in the registry",
    );
    expect(statusSet(f)).toEqual([[49, "Готово"]]);
  });

  it("последняя подзадача — эпик закрыт и в «Готово»", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 47);
    const r = task(f, ["close", "47", "--no-git"], REPO, { run: actuals([]) });
    expect(byOp(f, "CloseIssue").map((m) => m.issueId)).toEqual([
      f.issue(47).id,
      f.issue(45).id,
    ]);
    expect(statusSet(f)).toEqual([
      [47, "Готово"],
      [45, "Готово"],
    ]);
    expect(r.out).toContain(
      "+ epic #45 closed and in «Готово»: all subtasks are closed",
    );
  });

  it("есть открытые подзадачи — эпик не трогается", () => {
    const f = new FakeGitHub(REC);
    mergedPr(f, 46);
    reported(f, 46);
    const r = task(f, ["close", "46", "--no-git"], REPO, { run: actuals([]) });
    expect(byOp(f, "CloseIssue")).toEqual([]);
    expect(statusSet(f)).toEqual([[46, "Готово"]]);
    expect(r.out).toContain("○ epic #45: open subtasks 1");
  });

  it("последняя открытая задача milestone — milestone закрыт", () => {
    const f = new FakeGitHub(REC);
    const m = f.milestone("Релиз 2026-10");
    f.issueMilestones[49] = m.id;
    mergedPr(f, 49);
    const r = task(f, ["close", "49", "--no-git"], REPO, { run: actuals([]) });
    expect(f.closedMilestones).toEqual([m.number]);
    expect(r.out).toContain(
      "+ milestone «Релиз 2026-10» closed: no open tasks left",
    );
  });

  it("в milestone остались открытые задачи — не закрыт", () => {
    const f = new FakeGitHub(REC);
    const m = f.milestone("Релиз 2026-10");
    f.issueMilestones[49] = m.id;
    f.issueMilestones[42] = m.id;
    mergedPr(f, 49);
    const r = task(f, ["close", "49", "--no-git"], REPO, { run: actuals([]) });
    expect(f.closedMilestones).toEqual([]);
    expect(r.out).toContain("○ milestone «Релиз 2026-10»: open tasks 1");
  });
});

// репозиторий задачи: bare origin с путём вида …/<slug>.git — для скрипта репозиторий GitHub slug, чекаут на ветке задачи;
// before — ветки, влитые в main до неё (первый PR задачи, когда чекаут — на ветке доправки)
function checkout(
  branch: string,
  { merged = true, slug = REPO, before = [] as string[] } = {},
) {
  const { dir, cleanup } = tmpDir();
  const origin = path.join(dir, `${slug}.git`);
  mkdirSync(path.dirname(origin), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  const work = path.join(dir, "work");
  mkdirSync(work);
  const repo = gitRepo(work);
  // чекаут Elves: язык проекта — русский, как у записанного проекта GitHub
  repo.commit(
    { "README.md": "x\n", ".agents/elves.json": '{ "language": "ru" }\n' },
    "init",
  );
  repo.git("remote", "add", "origin", origin);
  repo.git("push", "-q", "-u", "origin", "main");
  for (const b of before) {
    repo.git("switch", "-q", "-c", b);
    repo.commit({ [`${b.replace(/\W/g, "-")}.txt`]: "b\n" }, b);
    repo.git("push", "-q", "-u", "origin", b);
    repo.git("switch", "-q", "main");
    repo.git(
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "merge",
      "-q",
      "--no-ff",
      "-m",
      `merge ${b}`,
      b,
    );
    repo.git("push", "-q", "origin", "main");
  }
  repo.git("switch", "-q", "-c", branch);
  repo.commit({ "a.txt": "a\n" }, "work");
  repo.git("push", "-q", "-u", "origin", branch);
  if (merged) {
    repo.git("switch", "-q", "main");
    repo.git(
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "merge",
      "-q",
      "--no-ff",
      "-m",
      "merge",
      branch,
    );
    repo.git("push", "-q", "origin", "main");
    repo.git("switch", "-q", branch);
  }
  return { work, origin, cleanup };
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
// git — настоящий во временном репозитории, его origin — репозиторий GitHub; actuals — подменён
const noActuals = githubOrigin((cmd: string, args: string[], cwd?: string) =>
  cmd !== "bun"
    ? realRun(cmd, args, cwd)
    : { status: 0, stdout: isTaskEnv(args) ? "" : "Факт: …\n", stderr: "" },
);

/** Влитое убирается по правилу «влитое удаляю целиком» (скилл github, «Git, PRs and merging — mechanics»): чекаут — на origin/main, ветка — долой локально и на хостинге. */
describe("task close убирает влитое", () => {
  it("чекаут на ветке задачи, PR влит: после close — detach на origin/main, локальной и удалённой ветки нет", () => {
    const { work, origin, cleanup } = checkout("fix/49-x");
    try {
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "fix/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      const r = task(f, ["close", "49"], REPO, { run: noActuals, cwd: work });
      expect(r.code).toBe(0);
      expect(git(work, "branch", "--show-current")).toBe("");
      expect(git(work, "rev-parse", "HEAD")).toBe(
        git(work, "rev-parse", "origin/main"),
      );
      expect(git(work, "branch", "--list", "fix/49-x")).toBe("");
      expect(git(origin, "branch", "--list", "fix/49-x")).toBe("");
      expect(r.out).toContain("+ checkout — on origin/main (detached)");
      expect(r.out).toContain("+ local branch fix/49-x deleted");
      expect(r.out).toContain("+ remote branch fix/49-x deleted");
    } finally {
      cleanup();
    }
  });

  it("связи PR с задачей нет, влитый PR найден по ветке — ветка убрана", () => {
    const { work, origin, cleanup } = checkout("fix/49-x");
    try {
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [],
        head: "fix/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      const r = task(f, ["close", "49"], REPO, { run: noActuals, cwd: work });
      expect(r.code).toBe(0);
      expect(git(work, "branch", "--list", "fix/49-x")).toBe("");
      expect(git(origin, "branch", "--list", "fix/49-x")).toBe("");
      expect(r.out).toContain("+ remote branch fix/49-x deleted");
    } finally {
      cleanup();
    }
  });

  // без перегиба: ветка влитого PR задачи не по канону (ветка worktree приложения `claude/<slug>`, не переименованная) — тоже влитое
  it("task close в чекауте на main удаляет влитую ветку PR задачи не по канону", () => {
    const { work, origin, cleanup } = checkout("claude/vigilant-x");
    try {
      git(work, "switch", "-q", "main");
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "claude/vigilant-x",
        base: "main",
        model: null,
        merged: true,
      };
      const r = task(f, ["close", "49"], REPO, { run: noActuals, cwd: work });
      expect(r.code).toBe(0);
      expect(git(work, "branch", "--list", "claude/vigilant-x")).toBe("");
      expect(git(origin, "branch", "--list", "claude/vigilant-x")).toBe("");
      expect(r.out).toContain("+ remote branch claude/vigilant-x deleted");
    } finally {
      cleanup();
    }
  });

  /**
   * Задача — один PR, а доправка к влитому PR — та же задача (канон): у задачи бывает два влитых PR. Доправку GitHub с
   * задачей не связывает — в её коммитах и теле «Refs #N», а не «Closes» — и close убирал одну ветку: ветку чекаута
   * (доправки), а ветку первого PR — ни локальную, ни удалённую (#435).
   */
  it("у задачи два влитых PR — task close удаляет обе их ветки, локальные и удалённые", () => {
    const { work, origin, cleanup } = checkout("docs/49-y", {
      before: ["feat/49-x"],
    });
    try {
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "feat/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      f.prs[78] = {
        files: [],
        closes: [],
        head: "docs/49-y",
        base: "main",
        body: "Refs #49",
        model: null,
        merged: true,
      };
      const r = task(f, ["close", "49"], REPO, { run: noActuals, cwd: work });
      expect(r.code).toBe(0);
      expect(git(work, "branch", "--show-current")).toBe("");
      expect(git(work, "rev-parse", "HEAD")).toBe(
        git(work, "rev-parse", "origin/main"),
      );
      for (const b of ["feat/49-x", "docs/49-y"]) {
        expect(git(work, "branch", "--list", b)).toBe("");
        expect(git(origin, "branch", "--list", b)).toBe("");
        expect(r.out).toContain(`+ local branch ${b} deleted`);
        expect(r.out).toContain(`+ remote branch ${b} deleted`);
      }
    } finally {
      cleanup();
    }
  });

  /** «Влита» — по PR или `git cherry` (скилл github): ветка чекаута без влитого PR не убирается из-за чужого влитого PR. */
  it("ветка чекаута — задачи, но без влитого PR и не влита — не тронута, ветка влитого PR задачи убрана", () => {
    const { work, origin, cleanup } = checkout("fix/49-y", {
      merged: false,
      before: ["feat/49-x"],
    });
    try {
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "feat/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      const r = task(f, ["close", "49"], REPO, { run: noActuals, cwd: work });
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        "○ branch fix/49-y is not merged into origin/main — left alone",
      );
      expect(git(work, "branch", "--show-current")).toBe("fix/49-y");
      expect(git(origin, "branch", "--list", "fix/49-y")).toContain("fix/49-y");
      expect(git(work, "branch", "--list", "feat/49-x")).toBe("");
      expect(git(origin, "branch", "--list", "feat/49-x")).toBe("");
    } finally {
      cleanup();
    }
  });

  it("ветка не влита — не тронута, строка ○", () => {
    const { work, origin, cleanup } = checkout("fix/49-x", { merged: false });
    try {
      const f = new FakeGitHub(REC);
      f.closed(49);
      const r = task(f, ["close", "49"], REPO, { run: noActuals, cwd: work });
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        "○ branch fix/49-x is not merged into origin/main — left alone",
      );
      expect(git(work, "branch", "--show-current")).toBe("fix/49-x");
      expect(git(origin, "branch", "--list", "fix/49-x")).toContain("fix/49-x");
    } finally {
      cleanup();
    }
  });

  /** Имя проекта стеков — из `origin` чекаута (task-env): из чужого чекаута сняли бы стеки другого проекта. */
  it("текущий каталог — не чекаут репозитория задачи: ветки и стеки задачи не трогаются", () => {
    const { dir, cleanup } = tmpDir();
    try {
      writeTree(dir, { ".agents/elves.json": '{ "language": "ru" }\n' });
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "fix/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      const calls: string[][] = [];
      const run = (cmd: string, args: string[], cwd?: string) => (
        isTaskEnv(args) && calls.push(args),
        noActuals(cmd, args, cwd)
      );
      const r = task(f, ["close", "49"], REPO, { run, cwd: dir });
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        "○ branches and task stacks left alone: the current directory is not a checkout of miroshnik/elves",
      );
      expect(calls).toEqual([]);
    } finally {
      cleanup();
    }
  });

  /** Чекаут узнаётся равенством owner/repo из origin (стандарт origin-repo), не подстрокой URL. */
  it("task close из чекаута репозитория с тем же префиксом имени (elves-tools при elves) — не чекаут задачи: ни стеки, ни ветки не трогаются", () => {
    const { work, origin, cleanup } = checkout("fix/49-x", {
      slug: "miroshnik/elves-tools",
    });
    try {
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "fix/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      const calls: string[][] = [];
      const run = (cmd: string, args: string[], cwd?: string) => (
        isTaskEnv(args) && calls.push(args),
        noActuals(cmd, args, cwd)
      );
      const r = task(f, ["close", "49"], REPO, { run, cwd: work });
      expect(r.code).toBe(0);
      expect(r.out).toContain(
        "○ branches and task stacks left alone: the current directory is not a checkout of miroshnik/elves",
      );
      expect(calls).toEqual([]);
      expect(git(work, "branch", "--show-current")).toBe("fix/49-x");
      expect(git(origin, "branch", "--list", "fix/49-x")).toContain("fix/49-x");
    } finally {
      cleanup();
    }
  });

  it("регистр owner/repo в origin не важен: из чекаута Miroshnik/Elves task close убирает ветку и снимает стеки задачи", () => {
    const { work, origin, cleanup } = checkout("fix/49-x", {
      slug: "Miroshnik/Elves",
    });
    try {
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "fix/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      const calls: string[][] = [];
      const run = (cmd: string, args: string[], cwd?: string) => (
        isTaskEnv(args) && calls.push(taskEnvArgs(args)),
        noActuals(cmd, args, cwd)
      );
      const r = task(f, ["close", "49"], REPO, { run, cwd: work });
      expect(r.code).toBe(0);
      expect(calls).toEqual([["--no-env-file", "down", "49"]]);
      expect(git(work, "branch", "--list", "fix/49-x")).toBe("");
      expect(git(origin, "branch", "--list", "fix/49-x")).toBe("");
    } finally {
      cleanup();
    }
  });

  /**
   * Исполнитель диспетчера работает в worktree агента и убрать его сам не может — он в нём. Подсказка «убери worktree из
   * основного чекаута» становилась просьбой к диспетчеру в конце ответа — у 16 исполнителей из 16 в пилоте #471: worktree
   * агента убирает следующий `task queue` диспетчера (#515), worktree сессии — по-прежнему подсказкой.
   */
  it("task close в worktree агента не просит убрать его руками — его уберёт следующий task queue диспетчера", () => {
    const closeIn = (name: string) => {
      const { work, cleanup } = checkout("fix/49-x");
      temp.push(cleanup);
      git(work, "switch", "-q", "main");
      const dir = path.join(realpathSync(work), ".claude/worktrees", name);
      git(work, "worktree", "add", "-q", dir, "fix/49-x");
      const f = new FakeGitHub(REC);
      f.prs[77] = {
        files: [],
        closes: [49],
        head: "fix/49-x",
        base: "main",
        model: null,
        merged: true,
      };
      return {
        dir,
        out: task(f, ["close", "49"], REPO, {
          run: noActuals,
          cwd: dir,
        }).out.split("\n"),
      };
    };
    const agent = closeIn("agent-a0008f7e219bfb5c5");
    expect(agent.out).toContain(
      `○ agent worktree ${agent.dir}: the dispatcher's next task queue removes it`,
    );
    expect(
      agent.out.filter((l) => l.startsWith("Next: remove worktree")),
    ).toEqual([]);
    const session = closeIn("bold-raman-12428f");
    expect(session.out).toContain(
      `Next: remove worktree ${session.dir} from the main checkout: git worktree remove ${session.dir}`,
    );
  });
});

/**
 * Стек задачи (скилл task-env, эпик #392) живёт, пока его не снимут: `task close` снимает стеки задачи — dev и e2e с
 * томами — командой `task-env down <N>` в чекауте задачи. Что снято и что нет, печатает task-env; ошибка снятия
 * закрытие не валит — стек, который не сняли, найдёт `task-env prune`.
 */
describe("task close снимает стеки задачи", () => {
  type Answer = { status: number; stdout?: string; stderr?: string };
  /** task-env — подпроцесс bun (внешний край): ответ подменён, вызовы записаны; git — настоящий, actuals — молчит. */
  const taskEnv =
    (calls: { args: string[]; cwd?: string }[], r: Answer) =>
    (cmd: string, args: string[], cwd?: string) =>
      cmd === "bun" && isTaskEnv(args)
        ? (calls.push({ args: taskEnvArgs(args), cwd }),
          { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" })
        : noActuals(cmd, args, cwd);
  const DOWN =
    "+ stack elves-49: down, with its volumes\n+ stack elves-49-e2e: down, with its volumes\n";
  const merged = (f: FakeGitHub) =>
    (f.prs[77] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    });

  function close(
    args: string[],
    answer: Answer,
    env: Record<string, string> = {},
  ) {
    const { work, cleanup } = checkout("fix/49-x");
    temp.push(cleanup);
    const f = new FakeGitHub(REC);
    merged(f);
    const calls: { args: string[]; cwd?: string }[] = [];
    const r = task(f, ["close", "49", ...args], REPO, {
      run: taskEnv(calls, answer),
      cwd: work,
      env,
    });
    return { ...r, f, work, calls };
  }

  it("task close снимает стеки закрытой задачи вместе с томами — командой task-env down <N> в чекауте задачи", () => {
    const r = close([], { status: 0, stdout: DOWN });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      { args: ["--no-env-file", "down", "49"], cwd: r.work },
    ]);
    expect(r.out).toContain(DOWN.trimEnd());
    expect(statusSet(r.f)).toEqual([[49, "Готово"]]);
  });

  it("ошибка снятия выводится строкой и не мешает закрытию задачи", () => {
    const failed =
      "! stack elves-49: not removed — permission denied while trying to connect to the docker API";
    const reported = close([], { status: 2, stdout: failed + "\n" });
    expect(reported.code).toBe(0);
    expect(reported.out).toContain(failed);
    expect(statusSet(reported.f)).toEqual([[49, "Готово"]]);
    expect(reported.out).toContain("+ local branch fix/49-x deleted");
    // task-env упал, ничего не сказав в stdout, — его ошибка строкой «!»
    const crashed = close([], {
      status: 1,
      stderr: "error: Cannot find module 'node:fs'\n",
    });
    expect(crashed.code).toBe(0);
    expect(crashed.out).toContain(
      "! task-env down: error: Cannot find module 'node:fs'",
    );
    expect(statusSet(crashed.f)).toEqual([[49, "Готово"]]);
  });

  it("task close со стеком задачи в песочнице печатает команду целиком для запуска вне неё", () => {
    const { work, cleanup } = checkout("fix/49-x");
    temp.push(cleanup);
    const bin = scratch();
    writeTree(work, { "compose.yaml": "services:\n  db:\n    image: x\n" });
    writeFileSync(
      path.join(bin, "docker"),
      `#!/bin/sh\necho "${SANDBOX_DOCKER}" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    const f = new FakeGitHub(REC);
    merged(f);
    const PATH = `${bin}:${process.env.PATH}`;
    const io: Partial<Io> = {
      cwd: work,
      // task-env — настоящий, docker у него — закрытый песочницей
      run: (cmd, args, cwd) =>
        isTaskEnv(args)
          ? realRun(cmd, args, cwd, { PATH })
          : noActuals(cmd, args, cwd),
    };
    // первый же вызов gh закрыт песочницей: отказ до изменений — само закрытие целиком
    const refused = task(f, ["close", "49"], REPO, {
      ...io,
      gh: () => {
        throw sandboxRefusal("x509: OSStatus -26276")!;
      },
    });
    expect(refused.code).toBe(2);
    expect(refused.out).toBe("");
    expect(refused.err).toEndWith(
      `a separate call with dangerouslyDisableSandbox: ${RUN}task close 49 --repo miroshnik/elves`,
    );
    expect(f.mutations).toEqual([]);
    // gh работает, закрыт один Docker: задача закрыта, а строка стеков — с командой их снятия, а не ошибка Docker
    const r = task(f, ["close", "49"], REPO, io);
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      `! stacks elves-49, elves-49-e2e: not removed — Docker unavailable: ${sandboxedDocker(`bun --no-env-file ${TASK_ENV} down 49`)}`,
    );
    expect(statusSet(f)).toEqual([[49, "Готово"]]);
  });

  it("task close задачи с уже снятым стеком проходит без ошибки — стек пачки снят при мерже в неё (#765)", () => {
    // страховка от перегиба: снятие при мерже в пачку не должно сделать снятый стек ошибкой выпуска
    const gone = "○ stacks elves-49, elves-49-e2e: none on the machine";
    const r = close([], { status: 0, stdout: `${gone}\n` });
    expect(r.code).toBe(0);
    expect(r.out).toContain(gone);
    expect(r.out).not.toContain("! task-env");
    expect(statusSet(r.f)).toEqual([[49, "Готово"]]);
  });

  it("--no-git стеки снимает: флаг — про ветки", () => {
    const r = close(["--no-git"], { status: 0, stdout: DOWN });
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([
      { args: ["--no-env-file", "down", "49"], cwd: r.work },
    ]);
    expect(git(r.work, "branch", "--show-current")).toBe("fix/49-x");
  });

  it("task-env не установлен рядом — строка ○, остальное сделано", () => {
    const r = close(
      [],
      { status: 0, stdout: DOWN },
      { ELVES_TASK_ENV: "/nowhere/task-env.ts" },
    );
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.out).toContain(
      "○ task stacks: task-env is not installed (/nowhere/task-env.ts)",
    );
    expect(statusSet(r.f)).toEqual([[49, "Готово"]]);
  });
});

/**
 * Исполнители сессии-диспетчера зовут скрипты из клона машины, а клон за сессию никто не обновляет: исправления `actuals`,
 * влитые ранними исполнителями, поздние не получали — `task close` считал факт старым `actuals`, и его переписывали руками
 * (#517). Влитый PR меняет скрипты только у самого Elves — клон подтягивается перед фактом только у задачи репозитория
 * скриптов, и только перемоткой: другая ветка или правка в клоне — чья-то работа.
 */
describe("task close подтягивает клон скриптов до влитого main перед фактом", () => {
  const ACTUALS = "skills/actuals/scripts/actuals.ts";
  // клон скриптов машины: чекаут на main, actuals — рядом со скриптом; в origin уже влит PR с новым actuals
  function machineClone(slug = REPO) {
    const dir = scratch();
    const origin = path.join(dir, `${slug}.git`);
    mkdirSync(path.dirname(origin), { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    const clone = path.join(dir, "clone");
    mkdirSync(clone);
    const repo = gitRepo(clone);
    repo.commit({ [ACTUALS]: "actuals до PR\n", "README.md": "x\n" }, "init");
    repo.git("remote", "add", "origin", origin);
    repo.git("push", "-q", "-u", "origin", "main");
    const other = path.join(dir, "other");
    execFileSync("git", ["clone", "-q", origin, other]);
    gitRepo(other, { init: false }).commit(
      { [ACTUALS]: "actuals из влитого PR\n" },
      "fix(actuals)",
    );
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: other });
    // путь клона — как его называет git: без симлинков временного каталога (/var → /private/var на macOS)
    return {
      clone: realpathSync(clone),
      repo,
      head: () => repo.git("rev-parse", "--short", "HEAD"),
      merged: git(other, "rev-parse", "--short", "HEAD"),
    };
  }
  // actuals — подпроцесс bun (внешний край): записывает код actuals, которым считается факт, — файл в момент вызова; git — настоящий
  function close(clone: string) {
    const codes: string[] = [];
    const run = githubOrigin((cmd: string, args: string[], cwd?: string) => {
      if (cmd !== "bun") return realRun(cmd, args, cwd);
      if (!isTaskEnv(args)) codes.push(readFileSync(args[1]!, "utf8").trim());
      return { status: 0, stdout: "", stderr: "" };
    });
    const f = new FakeGitHub(REC);
    f.prs[77] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    };
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run,
      env: { ELVES_ACTUALS: path.join(clone, ACTUALS) },
    });
    return { ...r, codes, f };
  }

  it("task close задачи Elves считает факт кодом из влитого main, а не из отставшего клона", () => {
    const m = machineClone();
    const before = m.head();
    const r = close(m.clone);
    expect(r.code).toBe(0);
    expect(r.codes).toEqual(["actuals из влитого PR"]);
    expect(m.head()).toBe(m.merged);
    expect(r.out).toContain(`+ clone ${m.clone} ${before} → ${m.merged}`);
    expect(statusSet(r.f)).toEqual([[49, "Готово"]]);
  });

  it("клон уже на влитом main — строка =, ничего не меняется", () => {
    const m = machineClone();
    m.repo.git("pull", "-q", "--ff-only", "origin", "main");
    const r = close(m.clone);
    expect(r.codes).toEqual(["actuals из влитого PR"]);
    expect(r.out).toContain(`= clone ${m.clone} ${m.merged}`);
  });

  // в клоне живут worktree сессий (.claude/worktrees) — неотслеживаемые файлы перемотку не держат
  it("неотслеживаемые файлы в клоне перемотке не мешают", () => {
    const m = machineClone();
    writeTree(m.clone, { ".claude/worktrees/x/a.txt": "a\n" });
    const r = close(m.clone);
    expect(r.codes).toEqual(["actuals из влитого PR"]);
    expect(m.head()).toBe(m.merged);
  });

  it("клон не на main — не трогается, строка ○; факт — его кодом", () => {
    const m = machineClone();
    m.repo.git("switch", "-q", "-c", "feat/1-x");
    const before = m.head();
    const r = close(m.clone);
    expect(r.code).toBe(0);
    expect(r.codes).toEqual(["actuals до PR"]);
    expect(m.head()).toBe(before);
    expect(r.out).toContain(
      `○ clone ${m.clone} left alone: on branch feat/1-x, not main — the actual is by its code`,
    );
  });

  it("в клоне правка отслеживаемого файла — не трогается, строка ○", () => {
    const m = machineClone();
    writeTree(m.clone, { "README.md": "правка\n" });
    const before = m.head();
    const r = close(m.clone);
    expect(r.codes).toEqual(["actuals до PR"]);
    expect(m.head()).toBe(before);
    expect(r.out).toContain(
      `○ clone ${m.clone} left alone: uncommitted changes — the actual is by its code`,
    );
  });

  it("main клона разошёлся с origin — перемотки нет, строка ! с ошибкой git; факт и «Готово» — как обычно", () => {
    const m = machineClone();
    m.repo.commit({ "local.txt": "l\n" }, "local");
    const before = m.head();
    const r = close(m.clone);
    expect(r.code).toBe(0);
    expect(r.codes).toEqual(["actuals до PR"]);
    expect(m.head()).toBe(before);
    const line = r.out
      .split("\n")
      .find((l) =>
        l.startsWith(`! clone ${m.clone}: git pull --ff-only origin main: `),
      );
    expect(line).toEndWith(" — the actual is by its code");
    expect(statusSet(r.f)).toEqual([[49, "Готово"]]);
  });

  it("клон — чекаут другого репозитория: влитый PR задачи скриптов не меняет — не трогается, без строки", () => {
    const m = machineClone("miroshnik/elves-tools");
    const before = m.head();
    const r = close(m.clone);
    expect(r.codes).toEqual(["actuals до PR"]);
    expect(m.head()).toBe(before);
    expect(r.out).not.toMatch(/^[+=○!] clone /m);
  });
});

/**
 * Фоновое ожидание (ci-wait) умирает с процессом приложения: при перезапуске четыре сессии потеряли ожидания в одну
 * минуту, и владелец 17 раз писал «продолжай» (#433). Хук SessionStart зовёт `task resume` в возобновлённой сессии:
 * закреплённая задача и её PR называют, какое ожидание перезапустить, — готовой командой, без хода на поиски.
 */
describe("task resume называет, какое ожидание перезапустить закреплённой задаче сессии", () => {
  const WAIT = path.resolve(
    import.meta.dir,
    "../../../skills/ci-wait/scripts/ci-wait.sh",
  );
  const GITHUB = path.resolve(
    import.meta.dir,
    "../../../skills/github/scripts/github.ts",
  );
  const pr = (f: FakeGitHub, p: Partial<FakeGitHub["prs"][number]>) =>
    (f.prs[77] = {
      files: [],
      closes: [49],
      head: "feat/49-x",
      base: "main",
      model: null,
      ...p,
    });
  /** Сессия с закреплённой задачей #49: `task status` её и закрепляет. */
  function pinnedSession(f: FakeGitHub) {
    const io = inSession(scratch());
    task(f, ["status", "49", "В работе"], REPO, io);
    f.mutations.length = 0;
    return io;
  }

  it("возобновлённая сессия с открытым PR задачи получает команду перезапустить ожидание его чеков", () => {
    const f = new FakeGitHub(REC);
    const io = pinnedSession(f);
    pr(f, { state: "OPEN" });
    const r = task(f, ["resume"], REPO, io);
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      `Session task miroshnik/elves#49: PR #77 is open — a background wait dies with the app's process; restart it as a background command: bash ${WAIT} pr 77`,
    );
    expect(f.mutations).toEqual([]);
  });

  it("возобновлённая сессия с влитым PR и открытой задачей получает команду закрыть задачу", () => {
    const f = new FakeGitHub(REC);
    const io = pinnedSession(f);
    pr(f, { merged: true });
    const r = task(f, ["resume"], REPO, io);
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      `Session task miroshnik/elves#49: PR #77 is merged, the task is open — where the merge deploys, the deploy wait as a background command: bash ${WAIT} merged 77; then close the task: bun --no-env-file ${GITHUB} task close 49`,
    );
    expect(f.mutations).toEqual([]);
  });

  it("сессия без закреплённой задачи подсказки не получает — и в GitHub не ходит", () => {
    const f = new FakeGitHub(REC);
    let calls = 0;
    const gh = (args: string[], stdin?: string) => (calls++, f.gh(args, stdin));
    expect(task(f, ["resume"], REPO, { ...inSession(scratch()), gh })).toEqual({
      code: 0,
      out: "",
      err: "",
    });
    expect(task(f, ["resume"], REPO, { gh })).toEqual({
      code: 0,
      out: "",
      err: "",
    });
    expect(calls).toBe(0);
  });

  it("PR, который GitHub не связал с задачей, находится по ветке задачи", () => {
    const f = new FakeGitHub(REC);
    const io = pinnedSession(f);
    pr(f, { closes: [], state: "OPEN" });
    expect(task(f, ["resume"], REPO, io).out).toContain(
      `PR #77 is open — a background wait dies with the app's process; restart it as a background command: bash ${WAIT} pr 77`,
    );
  });

  it("открытый PR — ожидание его чеков, даже если у задачи уже есть влитый", () => {
    const f = new FakeGitHub(REC);
    const io = pinnedSession(f);
    pr(f, { merged: true });
    f.prs[78] = {
      files: [],
      closes: [49],
      head: "fix/49-y",
      base: "main",
      model: null,
      state: "OPEN",
    };
    expect(task(f, ["resume"], REPO, io).out).toBe(
      `Session task miroshnik/elves#49: PR #78 is open — a background wait dies with the app's process; restart it as a background command: bash ${WAIT} pr 78`,
    );
  });

  it("у задачи нет PR или она закрыта — ждать нечего, строка ○", () => {
    const f = new FakeGitHub(REC);
    const io = pinnedSession(f);
    expect(task(f, ["resume"], REPO, io)).toMatchObject({
      code: 0,
      out: "○ session task miroshnik/elves#49: no PR — no wait to restart",
    });
    pr(f, { state: "CLOSED" });
    expect(task(f, ["resume"], REPO, io).out).toBe(
      "○ session task miroshnik/elves#49: no PR — no wait to restart",
    );
    f.closed(49);
    expect(task(f, ["resume"], REPO, io)).toMatchObject({
      code: 0,
      out: "○ session task miroshnik/elves#49 is closed — no wait to restart",
    });
  });

  // как в actuals: строка не по форме — не закрепление (tests/standards/scripts/session-pin); путь файла — человеку
  it("закрепление не по форме owner/repo#N — у сессии нет задачи: строка ○ с путём файла, код 0, без запросов", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    mkdirSync(path.join(config, "sessions"), { recursive: true });
    writeFileSync(pinFile(config), "49\n");
    let calls = 0;
    const gh = (args: string[], stdin?: string) => (calls++, f.gh(args, stdin));
    const r = task(f, ["resume"], REPO, { ...inSession(config), gh });
    expect(r).toEqual({
      code: 0,
      out: `○ the session pin ${pinFile(config)} — «49», not owner/repo#N: the session has no task`,
      err: "",
    });
    expect(calls).toBe(0);
  });
});

/**
 * Задачи — на языке проекта (`language` в `.agents/elves.json` чекаута, канон, «Language»): каркас описания, статусы,
 * тип, задание субагенту и комментарии пишутся названиями словаря `skills/github/locales/<язык>.json`, а разбирается
 * название любого его языка. Доска не на языке проекта (язык сменили без fix, скрипт позван из чекаута другого проекта)
 * — задача ведётся на языке доски: язык сверяет `project check`. Без манифеста язык неизвестен — команды, что пишут
 * имена, отказывают (ниже).
 */
describe("Задачи — на языке проекта из .agents/elves.json чекаута", () => {
  /** Чекаут проекта с манифестом (null — без манифеста). */
  function checkoutWith(manifest: string | null): string {
    const dir = scratch();
    mkdirSync(path.join(dir, ".git"));
    if (manifest !== null) {
      mkdirSync(path.join(dir, ".agents"));
      writeFileSync(path.join(dir, ".agents/elves.json"), manifest);
    }
    return dir;
  }
  const EN = '{ "language": "en" }\n';
  /** Доска проекта Elves на английском — как после project fix в проекте на en. */
  function englishBoard(f: FakeGitHub): FakeGitHub {
    const ru: Record<string, string> = {
      Бэклог: "Backlog",
      "В работе": "In progress",
      Готово: "Done",
    };
    for (const o of f.field("Status").options) o.name = ru[o.name];
    for (const it of f.items())
      if (it.status) it.status = { name: ru[it.status.name] };
    return f;
  }

  it("проект на en: task new пишет раздел ## Questions", () => {
    const f = englishBoard(new FakeGitHub(REC));
    const r = task(f, ["new", "--title", "Export"], REPO, {
      cwd: checkoutWith(EN),
    });
    expect(r.code).toBe(0);
    const body: string = byOp(f, "CreateIssue")[0].body;
    expect(body).toBe("## Scenarios\n\n## Questions\n");
    expect(statusSet(f)).toEqual([[561, "Backlog"]]);
    expect(r.out).toContain("+ project «elves»: Status «Backlog»");
  });

  it("проект на en: task answer пишет ответ «**Answer:**»", () => {
    const f = new FakeGitHub(REC);
    const body = "## Scenarios\n\n## Questions\n\n1. Format?\n";
    f.issue(47).body = body;
    expect(
      task(f, ["answer", "47", "1", "PDF."], REPO, { cwd: checkoutWith(EN) })
        .code,
    ).toBe(0);
    const answered: string = byOp(f, "UpdateIssue")[0].body;
    expect(answered).toBe(
      "## Scenarios\n\n## Questions\n\n1. ✅ Format? **Answer:** PDF.\n",
    );
  });

  it("эпик без --body — каркас только с разделом вопросов: эпик без кода, сценариев у него нет", () => {
    const f = new FakeGitHub(REC);
    task(f, ["new", "--title", "Экспорт", "--type", "Эпик"]);
    expect(byOp(f, "CreateIssue")[0].body).toBe("## Вопросы\n");
  });

  it("тело дано — пишется как есть, без каркаса", () => {
    const f = new FakeGitHub(REC);
    task(f, ["new", "--title", "Экспорт", "--body", "Что сделать"]);
    expect(byOp(f, "CreateIssue")[0].body).toBe("Что сделать");
  });

  it("тип и статус — название любого языка словаря: --type Epic и task status Done в проекте на русском", () => {
    const f = new FakeGitHub(REC);
    expect(
      task(f, ["new", "--title", "Экспорт", "--type", "Epic"]).out,
    ).toContain("+ label «epic» — the type in a personal account");
    task(f, ["status", "47", "Done"]);
    expect(statusSet(f).at(-1)).toEqual([47, "Готово"]);
  });

  it("доска на русском, а язык проекта en — сменили без project fix: задача ведётся на языке доски", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["status", "47", "Done"], REPO, {
      cwd: checkoutWith(EN),
    });
    expect(r.code).toBe(0);
    expect(statusSet(f)).toEqual([[47, "Готово"]]);
  });

  it("задание субагенту в проекте на en начинается с «Task #N (epic #M)» — по нему actuals привязывает работу к задаче", () => {
    const f = englishBoard(new FakeGitHub(REC));
    f.prs[77] = {
      files: [],
      closes: [46],
      head: "feat/46-project-check",
      base: "main",
      model: null,
      merged: true,
    };
    const prompt = epicRefresh(f, ["46"], REPO, {
      cwd: checkoutWith(EN),
    }).out.split("\n");
    expect(prompt.at(-2)).toBe(
      "Task #46 (epic #45): epic refresh after the merge — bring the epic's open tasks in line with what shipped.",
    );
    const lines = epicRefresh(f, ["46", "--assignment"], REPO, {
      cwd: checkoutWith(EN),
    }).out.split("\n");
    expect(lines[0]).toBe(
      "Task #46 (epic #45): epic refresh after the merge — bring the epic's open tasks in line with what shipped.",
    );
    expect(lines).toContain(
      "## Epic #45 «GitHub · Скилл github: проект и задачи по канону одной командой»",
    );
    expect(lines).toContain(
      "Status «In progress» — the task is already going: a repeat finding of the same kind isn't appended here but filed as a new task.",
    );
    expect(lines.at(-1)).toBe(
      "Answer — fixes one per line with task numbers (a repeat finding — «appended to #N» or «filed #M») and questions to the owner, if any; otherwise «The block is current».",
    );
  });

  it("проект на en: правки скрипта в комментарии к эпику — по-английски", () => {
    const f = englishBoard(new FakeGitHub(REC));
    f.prs[77] = {
      files: [],
      closes: [46],
      head: "feat/46-project-check",
      base: "main",
      model: null,
      merged: true,
    };
    f.blockedBy[47] = [46];
    epicRefresh(f, ["46"], REPO, { cwd: checkoutWith(EN) });
    expect(byOp(f, "AddComment").map((c) => c.body)).toEqual([
      "Refresh after #46, script: #47: blocked by done #46 removed.",
    ]);
  });

  it("проект на en: комментарий о PR, с которым GitHub не связал задачу, — по-английски", () => {
    const f = englishBoard(new FakeGitHub(REC));
    f.prs[77] = {
      files: [],
      closes: [],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    };
    const noActuals = () => ({ status: 0, stdout: "Actual: …\n", stderr: "" });
    const r = task(f, ["close", "49", "--no-git"], REPO, {
      run: noActuals,
      cwd: checkoutWith(EN),
    });
    expect(r.code).toBe(0);
    expect(byOp(f, "AddComment").map((c) => c.body)).toEqual([
      "Closed by PR #77: GitHub didn't link the PR to the task",
    ]);
    expect(statusSet(f)).toEqual([[49, "Done"]]);
    expect(r.out.split("\n").at(-1)).toContain(
      "«All done. The session can be closed.»",
    );
  });
});

/**
 * Без манифеста `.agents/elves.json` язык проекта неизвестен (#681, вопрос 1): команды, что пишут имена канона в GitHub
 * или сверяют с ними проект, отказывают кодом 2 до первого запроса — иначе задача проекта на ru получала бы английские
 * разделы, статусы и комментарии, метка решения — английский маркер, PR выпуска — английский заголовок. Чтение
 * разбирает имена любого языка словаря и идёт, как прежде.
 */
describe("Без манифеста команды, что пишут имена в GitHub, отказывают до первого запроса", () => {
  /** Чекаут без манифеста — свежий worktree проекта, чей `.agents/` не в git. */
  function bare(): string {
    const dir = scratch();
    mkdirSync(path.join(dir, ".git"));
    return dir;
  }

  it("task new без манифеста — отказ до создания задачи", () => {
    const f = new FakeGitHub(REC);
    let calls = 0;
    const gh = (args: string[], stdin?: string) => (calls++, f.gh(args, stdin));
    const dir = bare();
    const r = task(f, ["new", "--title", "Экспорт"], REPO, { cwd: dir, gh });
    expect(r.code).toBe(2);
    expect(r.err).toStartWith(
      `task new writes or checks the canon's names in the project language — no .agents/elves.json in ${dir} — the project language is unknown`,
    );
    expect(byOp(f, "CreateIssue")).toEqual([]);
    expect(calls).toBe(0);
  });

  it("каждая команда, что пишет имена канона или сверяет с ними проект, без манифеста — код 2 до первого запроса к GitHub", () => {
    const commands = [
      ["project", "check"],
      ["project", "fix", "--confirm"],
      ["task", "new", "--title", "Экспорт"],
      ["task", "answer", "47", "1", "PDF."],
      ["task", "status", "47", "Готово"],
      ["epic", "refresh", "46"],
      ["task", "close", "49"],
      ["pr", "labels", "77"],
      ["batch", "release", "batch/2026-10-22-1"],
    ];
    const refused = commands.map((args) => {
      const f = new FakeGitHub(REC);
      const err: string[] = [];
      let calls = 0;
      const gh = (a: string[], stdin?: string) => (calls++, f.gh(a, stdin));
      const code = main([...args, "--repo", REPO], {
        gh,
        out: () => {},
        err: (l) => err.push(l),
        env: {},
        run: silentActuals,
        cwd: bare(),
      });
      return {
        command: args.slice(0, 2).join(" "),
        code,
        calls,
        refusal: err
          .join("\n")
          .startsWith(
            `${args.slice(0, 2).join(" ")} writes or checks the canon's names`,
          ),
      };
    });
    expect(refused).toEqual(
      commands.map((args) => ({
        command: args.slice(0, 2).join(" "),
        code: 2,
        calls: 0,
        refusal: true,
      })),
    );
  });

  it("чтение без манифеста — как прежде: task show разбирает имена любого языка", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["show", "47"], REPO, { cwd: bare() });
    expect(r.code).toBe(0);
    expect(r.out).toStartWith("#47 ");
  });
});

/**
 * Сессия-диспетчер берёт не задачу, а очередь: «сделай все задачи эпика», «поправь все баги High». Готовые задачи уходят
 * фоновым исполнителям-субагентам по K сразу, после каждого ответа очередь читается заново — так подхватываются новые.
 */
describe("task queue раздаёт задачи эпика или фильтра исполнителям", () => {
  const created = (r: { out: string }) =>
    Number(/^Created #(\d+)/.exec(r.out)![1]);
  const subtask = (
    f: FakeGitHub,
    repo: string,
    title: string,
    ...more: string[]
  ) =>
    created(task(f, ["new", "--title", title, "--epic", "45", ...more], repo));
  /** Строки вывода без промптов исполнителей (у них отступ). */
  const heads = (out: string) =>
    out.split("\n").filter((l) => !l.startsWith("  "));
  /**
   * Сессия диспетчера: без id сессии скрипт не пометил бы её диспетчером и сказал бы об этом строкой ○. Каталог — не
   * чекаут: в чекауте очередь убирает worktree агентов, а тест не трогает worktree репозитория, где его запустили.
   */
  const dispatcherIo = (config = scratch(), id = SESSION): Partial<Io> => ({
    ...inSession(config, id),
    cwd: projectDir(),
  });
  const queue = (f: FakeGitHub, args: string[], repo = REPO) =>
    task(f, ["queue", ...args], repo, dispatcherIo());

  it("готовые задачи эпика — по Priority, затем по номеру, у каждой — промпт исполнителя «Задача #N»", () => {
    const f = new FakeGitHub(asOrg(REC));
    f.status(47, "Бэклог");
    f.setPriority(47, "High");
    const low = subtask(f, ORG, "Низкая", "--priority", "Low");
    const urgent = subtask(f, ORG, "Срочная", "--priority", "Urgent");
    const medium = subtask(f, ORG, "Обычная");
    const r = queue(f, ["--epic", "45"], ORG);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toBe(
      "Queue acme/elves (epic #45): ready 4, «В работе» 0, not ready 0",
    );
    expect(
      lines
        .filter((l) => l.startsWith("+ "))
        .map((l) => Number(/^\+ #(\d+)/.exec(l)![1])),
    ).toEqual([urgent, 47, medium, low]);
    expect(lines[1]).toBe(`+ #${urgent} «GitHub · Срочная» (Urgent)`);
    expect(lines[2]).toStartWith(
      `  Задача #${urgent} в acme/elves (эпик #45): ты исполнитель сессии-диспетчера. Задание целиком печатает \`bun --no-env-file `,
    );
    expect(lines[2]).toContain(
      `task queue --assignment ${urgent} --repo acme/elves\``,
    );
    expect(lines.at(-1)).toStartWith(
      `Next: each ready task above — ${EXECUTOR_AGENT} while fewer than 3 run`,
    );
  });

  it("task queue называет число исполнителей машины и откуда оно", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    writeFileSync(
      path.join(config, "machine.json"),
      JSON.stringify({ executors: 5 }),
    );
    const io = dispatcherIo(config);
    // slot --capacity — настоящий процесс со своим конфигом машины, actuals молчит
    const run: Io["run"] = (cmd, args, cwd, env) =>
      args.includes("--capacity")
        ? realRun(cmd, args, cwd, env)
        : silentActuals(cmd, args, cwd);
    const r = task(f, ["queue", "--epic", "45"], REPO, {
      ...io,
      run,
      env: { ...io.env, ELVES_SLOT_SCRIPT: SLOT_SCRIPT },
    });
    expect(r.code).toBe(0);
    expect(r.out.split("\n").at(-1)).toStartWith(
      `Next: each ready task above — ${EXECUTOR_AGENT} while fewer than 5 run (the machine's capacity: machine.json; a number from the request replaces it)`,
    );
  });

  it("не готовые — строкой ○ с причиной: blocked by открытой задачей, эпик; «В работе» — отдельной строкой", () => {
    const f = new FakeGitHub(REC);
    f.status(42, "Бэклог");
    f.status(47, "В работе");
    f.status(49, "Готово");
    const blocked = subtask(f, REPO, "Заблокирована", "--blocked-by", "47");
    const ready = subtask(f, REPO, "Готова");
    const r = queue(f, []);
    expect(r.code).toBe(0);
    expect(heads(r.out)).toEqual([
      "Queue miroshnik/elves (open tasks): ready 2, «В работе» 1, not ready 3",
      `+ #42 «${f.issue(42).title}»`,
      `+ #${ready} «GitHub · Готова»`,
      `= #47 «${f.issue(47).title}» — «В работе»`,
      `○ #45 «${f.issue(45).title}» — an epic: its tasks — task queue --epic 45`,
      `○ #49 «${f.issue(49).title}» — Status «Готово», but the task is open`,
      `○ #${blocked} «GitHub · Заблокирована» — blocked by #47`,
      expect.stringMatching(/^Next: each ready task above/),
    ]);
  });

  /**
   * В пилоте #471 задача с открытым PR, пока исполнитель ждал CI, была строкой ○ среди не готовых — ни `+`, ни `=` (#513):
   * работа по ней идёт, и строка `=` называет PR ссылкой — открытый PR находится связью или веткой задачи и «Closes #N».
   */
  it("задача с открытым PR в очереди — строка `=` со ссылкой на PR, а не пропадает", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "В работе");
    const linked = subtask(f, REPO, "С PR");
    const branch = subtask(f, REPO, "С веткой");
    f.prs[200] = {
      files: [],
      closes: [linked],
      head: `feat/${linked}-pr`,
      model: null,
      state: "OPEN",
    };
    f.prs[201] = {
      files: [],
      closes: [],
      head: `fix/${branch}-branch`,
      model: null,
      state: "OPEN",
    };
    f.prs[202] = {
      files: [],
      closes: [47],
      head: "feat/47-export",
      model: null,
      state: "OPEN",
    };
    const r = queue(f, ["--epic", "45"]);
    expect(r.code).toBe(0);
    expect(heads(r.out)).toEqual([
      "Queue miroshnik/elves (epic #45): ready 0, «В работе» 3, not ready 0",
      `= #47 «${f.issue(47).title}» — «В работе», open PR #202 https://github.com/miroshnik/elves/pull/202`,
      `= #${linked} «GitHub · С PR» — open PR #200 https://github.com/miroshnik/elves/pull/200`,
      `= #${branch} «GitHub · С веткой» — open PR #201 https://github.com/miroshnik/elves/pull/201`,
      expect.stringMatching(
        /^Next: no ready tasks — wait for the executors' answers; after each — task queue again; /,
      ),
    ]);
  });

  /**
   * Исполнитель печатает задание первым вызовом (`--assignment`), а «В работе» ставит позже — после вопросов задачи; до
   * того очередь выдавала задачу готовой (#484 сразу после запуска, #513). Выдачу помнит сессия-диспетчер — субагент
   * делит её id: пока исполнитель не ответил, задача у него. Ответ «влито» закрывает задачу, после «вопрос» он ждёт ответа
   * владельца, после «сломалось» задачу не перезапускают — ни в одном случае она не готова для этой сессии.
   */
  it("задача, выданная исполнителю этой сессии-диспетчера, не среди готовых, пока он не ответил", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    expect(
      heads(
        task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config)).out,
      )[1],
    ).toBe(`+ #47 «${f.issue(47).title}»`);
    // задание исполнитель печатает из своего worktree; каталог не чекаут — веток задачи скрипт не ищет
    expect(
      task(f, ["queue", "--assignment", "47"], REPO, {
        ...inSession(config),
        cwd: scratch(),
      }).code,
    ).toBe(0);
    expect(
      heads(task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config)).out),
    ).toEqual([
      "Queue miroshnik/elves (epic #45): ready 0, «В работе» 1, not ready 0",
      `= #47 «${f.issue(47).title}» — handed out to an executor of this session`,
      expect.stringMatching(
        /^Next: no ready tasks — wait for the executors' answers; after each — task queue again; /,
      ),
    ]);
    // выдача — этой сессии: у другого диспетчера задача готова
    expect(
      heads(
        task(
          f,
          ["queue", "--epic", "45"],
          REPO,
          dispatcherIo(config, "5e1d0c9a-2b7f-4c3e-8a6d-1f0e9b8c7a65"),
        ).out,
      )[1],
    ).toBe(`+ #47 «${f.issue(47).title}»`);
    expect(f.mutations).toEqual([]);
  });

  /**
   * На «да» владельца исполнителя запускает и сессия без очереди (#546) — с закреплённой задачей или ещё без неё.
   * Субагент делит id сессии: без выдачи его «В работе» отказала бы закреплённая задача, а в сессии без задачи — его
   * задача закрепилась бы за сессией, и следующего исполнителя и задачу самой сессии отказало бы уже оно.
   */
  it("задание исполнителя в сессии с закреплённой задачей пишет выдачу: его «В работе» не закрепляется и не отказывает, закрепление сессии остаётся", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    task(f, ["status", "49", "В работе"], REPO, inSession(config));
    expect(
      task(f, ["queue", "--assignment", "47"], REPO, {
        ...inSession(config),
        cwd: scratch(),
      }).code,
    ).toBe(0);
    const r = task(f, ["status", "47", "В работе"], REPO, inSession(config));
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "○ #47 is handed out to an executor of this session — not pinned: the executor is a subagent with the session's id, actuals links the work by «Задача #47» in the assignment",
    );
    expect(statusSet(f)).toEqual([
      [49, "В работе"],
      [47, "В работе"],
    ]);
    expect(pinned(config)).toBe("miroshnik/elves#49");
    // не выданная задача — по-прежнему отказ
    expect(
      task(f, ["status", "42", "В работе"], REPO, inSession(config)).code,
    ).toBe(2);
  });

  it("задание исполнителя в сессии без задачи пишет выдачу: его «В работе» не закрепляет сессию, и она потом берёт свою задачу", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    expect(
      task(f, ["queue", "--assignment", "47"], REPO, {
        ...inSession(config),
        cwd: scratch(),
      }).code,
    ).toBe(0);
    expect(
      task(f, ["status", "47", "В работе"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(existsSync(pinFile(config))).toBe(false);
    expect(
      task(f, ["status", "49", "В работе"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(pinned(config)).toBe("miroshnik/elves#49");
  });

  // без перегиба: сессия, закреплённая за этой же задачей, — её задача, а не выдача исполнителю
  it("задание в сессии, закреплённой за этой же задачей, выдачу не пишет", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    task(f, ["status", "47", "В работе"], REPO, inSession(config));
    expect(
      task(f, ["queue", "--assignment", "47"], REPO, {
        ...inSession(config),
        cwd: scratch(),
      }).code,
    ).toBe(0);
    expect(
      existsSync(path.join(config, "dispatchers", `${SESSION}.tasks`)),
    ).toBe(false);
  });

  /**
   * Внешний блокер (#512): issue другого репозитория — связью blocked by, GitHub даёт её и между организациями; блокер не
   * issue (релиз, PR, чужой трекер) — меткой «внешний блокер», причина — последний комментарий «Внешний блокер: …».
   * Иначе блокер жил в тексте описания, и очередь до конца сессии выдавала задачу готовой.
   */
  it("задача с внешним блокером — строка `○` с причиной, а не среди готовых", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const linked = subtask(f, REPO, "Ждёт релиза");
    const labeled = subtask(f, REPO, "Ждёт поставщика");
    const silent = subtask(f, REPO, "Без причины");
    // номер блокера совпадает с задачей этого репозитория — строка называет репозиторий
    f.blockedBy[linked] = [
      {
        repo: "acme/runtime",
        number: 47,
        state: "OPEN",
        title: "Падает при старте",
        id: "I_ext47",
      },
    ];
    f.labelIssue(labeled, "внешний блокер");
    f.comments[labeled] = [
      { body: "Внешний блокер: старая причина", url: "c1" },
      {
        body: "Внешний блокер: ответ поставщика по лицензии\nподробности — в письме",
        url: "c2",
      },
      { body: "Состояние: ждём", url: "c3" },
    ];
    f.labelIssue(silent, "внешний блокер");
    const r = queue(f, ["--epic", "45"]);
    expect(r.code).toBe(0);
    expect(heads(r.out)).toEqual([
      "Queue miroshnik/elves (epic #45): ready 1, «В работе» 0, not ready 3",
      `+ #47 «${f.issue(47).title}»`,
      `○ #${linked} «GitHub · Ждёт релиза» — blocked by acme/runtime#47`,
      `○ #${labeled} «GitHub · Ждёт поставщика» — label «внешний блокер»: ответ поставщика по лицензии`,
      `○ #${silent} «GitHub · Без причины» — label «внешний блокер», no comment «Внешний блокер: <reason>»`,
      expect.stringMatching(/^Next: each ready task above/),
    ]);
  });

  // без перегиба: до #512 зелёный — красный, если очередь держит задачу по закрытому блокеру или по комментарию без метки
  it("блокер снят — задача снова среди готовых", () => {
    const f = new FakeGitHub(REC);
    f.closed(47);
    const linked = subtask(f, REPO, "Ждала релиза");
    const labeled = subtask(f, REPO, "Ждала поставщика");
    f.blockedBy[linked] = [
      {
        repo: "acme/runtime",
        number: 7,
        state: "CLOSED",
        title: "Падает при старте",
        id: "I_ext7",
      },
    ];
    // метку сняли, комментарий с причиной остался — он сам задачу не держит
    f.comments[labeled] = [
      { body: "Внешний блокер: ответ поставщика по лицензии", url: "c1" },
    ];
    const r = queue(f, ["--epic", "45"]);
    expect(heads(r.out).slice(0, 3)).toEqual([
      "Queue miroshnik/elves (epic #45): ready 2, «В работе» 0, not ready 0",
      `+ #${linked} «GitHub · Ждала релиза»`,
      `+ #${labeled} «GitHub · Ждала поставщика»`,
    ]);
  });

  it("--type и --priority отбирают задачи в организации; в личном аккаунте — ошибка до чтения задач", () => {
    const f = new FakeGitHub(asOrg(REC));
    f.status(47, "Бэклог");
    const bug = created(
      task(
        f,
        ["new", "--title", "Падает", "--type", "Баг", "--priority", "High"],
        ORG,
      ),
    );
    created(
      task(
        f,
        ["new", "--title", "Мелочь", "--type", "Баг", "--priority", "Low"],
        ORG,
      ),
    );
    created(
      task(f, ["new", "--title", "Срочная фича", "--priority", "Urgent"], ORG),
    );
    const r = queue(f, ["--type", "bug", "--priority", "Urgent,High"], ORG);
    expect(r.code).toBe(0);
    expect(heads(r.out).slice(0, 2)).toEqual([
      "Queue acme/elves (open tasks, type «Баг», Priority Urgent|High): ready 1, «В работе» 0, not ready 1",
      `+ #${bug} «Падает» (High)`,
    ]);
    const personal = task(
      new FakeGitHub(REC),
      ["queue", "--type", "Bug"],
      REPO,
      dispatcherIo(),
    );
    expect(personal.code).toBe(2);
    expect(personal.err).toBe(
      "error: --type and --priority — only in an organization: a personal account has no issue types and no Priority",
    );
    expect(
      task(f, ["queue", "--priority", "P1"], ORG, dispatcherIo()).err,
    ).toBe("error: --priority: Urgent, High, Medium, Low, not P1");
  });

  /** Каталог с языком проекта, но не чекаут: ветки задачи скрипт не ищет — тест не зависит от веток репозитория, где его запустили. */
  const projectDir = () => {
    const dir = scratch();
    mkdirSync(path.join(dir, ".agents"));
    writeFileSync(
      path.join(dir, ".agents/elves.json"),
      '{ "language": "ru" }\n',
    );
    return dir;
  };

  it("--assignment N — задание исполнителю: первая строка «Задача #N», отличия субагента, форма ответа", () => {
    const f = new FakeGitHub(REC);
    const r = task(f, ["queue", "--assignment", "47"], REPO, {
      cwd: projectDir(),
    });
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toStartWith(
      "Задача #47 «GitHub · Задача одной командой — github task» в miroshnik/elves (эпик #45): ты исполнитель сессии-диспетчера — сделай задачу целиком по канону",
    );
    expect(lines).toContain("Ты субагент, а не сессия:");
    expect(r.out).toContain(
      "последнюю строку («Всё сделано. Сессию можно закрывать.») не пиши",
    );
    expect(r.out).toContain("pr <PR> --timeout 540");
    expect(lines.at(-1)).toBe(
      "Ответ диспетчеру — одной строкой: `влито #<PR>` · `вопрос: <вопрос, варианты, рекомендация>` · `ждёт субагентов: <какие и что делают>` · `сломалось: <что и где остановилось>`.",
    );
    expect(f.mutations).toEqual([]);
  });

  /**
   * Исполнитель #545 ответил «сломалось», пока два его фоновых субагента ещё работали (#565): их ответы разбудили его, и он
   * довёл задачу до мержа, а владелец по отчёту уже решил её перезапустить — диспетчер запустил второго исполнителя на ту
   * же ветку, и CI, `pr premerge` и `project fix` прогнали оба. Ответ при живых субагентах выглядит провалом: задание
   * велит ждать их, а если ждать нельзя — ответить «ждёт субагентов», и это не «сломалось».
   */
  it("задание исполнителя запрещает ответ, пока его субагенты работают", () => {
    const r = task(new FakeGitHub(REC), ["queue", "--assignment", "47"], REPO, {
      cwd: projectDir(),
    });
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines).toContain(
      "- пока работает хоть один твой субагент, ответ не отдавай: жди их ответов — фоновый субагент будит тебя своим ответом; " +
        "ответ при живых субагентах выглядит провалом, и диспетчер отдал бы задачу второму исполнителю рядом с тобой. " +
        "Ждать нельзя — ответь `ждёт субагентов: <какие и что делают>`: это не «сломалось», второго исполнителя не будет;",
    );
    expect(lines.at(-1)).toContain(
      "· `ждёт субагентов: <какие и что делают>` ·",
    );
  });

  /**
   * Исполнитель задачи без коммитов (правка данных в базе) запустил актуализацию фоновым субагентом и ответил «ждёт
   * субагентов» (#628): worktree без изменений среда убрала через минуту, субагент остался без каталога, итога на эпике
   * нет, и `task close` отказывал; без PR он отказывал ещё и из-за открытой задачи. Задание велит дождаться актуализации
   * в том же ходе, закрыть задачу и только потом отвечать, а задачу без PR — сначала закрыть как выполненную.
   */
  it("задание исполнителя: актуализация эпика — в том же ходе, до ответа диспетчеру", () => {
    const r = task(new FakeGitHub(REC), ["queue", "--assignment", "47"], REPO, {
      cwd: projectDir(),
    });
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    const refresh = lines.findIndex((l) =>
      l.startsWith("- актуализация эпика"),
    );
    expect(lines[refresh]).toMatch(
      /^- актуализация эпика — субагент, которого печатает `epic refresh`, без своего worktree \(в твоём\) и не в фоне \(`run_in_background: false`\): его ответ — в том же ходе, затем `bun --no-env-file \S+github\.ts task close 47`, и только потом ответ диспетчеру: /,
    );
    expect(lines[refresh]).toContain(
      "у задачи без PR (правка данных, сверка, исследование) — сначала закрой issue как выполненную с итоговым комментарием: " +
        `\`gh issue close 47 --repo ${REPO} --reason completed --comment "<итог>"\`;`,
    );
    expect(refresh).toBeLessThan(lines.length - 1);
  });

  /**
   * Повторы в файлах, которые задача и так правит, исполнитель до PR не смотрел (#636): их находила актуализация уже после
   * мержа, когда дописать в задачу нельзя, и заводила новую — с её PR, CI, деплоем и своей актуализацией. Задание любого
   * исполнителя — субагента и сессии приложения — велит исправить их в том же PR.
   */
  it("задание исполнителя: повторы в файлах задачи — исправить в том же PR, а не заводить задачу", () => {
    const line =
      "- перед PR — повторы в файлах, которые задача и так правит: исправь в том же PR, новую задачу на них не заводи; повтор вне файлов задачи — дело актуализации эпика;";
    for (const kind of [[], ["--session"]]) {
      const r = task(
        new FakeGitHub(REC),
        ["queue", "--assignment", "47", ...kind],
        REPO,
        { ...inSession(scratch()), cwd: projectDir() },
      );
      expect(r.code).toBe(0);
      expect(r.out.split("\n")).toContain(line);
    }
  });

  /**
   * Репозиторий переименовали (#560): подсказки печатали имя из --repo или origin как есть — прежнее, и команда по
   * подсказке шла по прежнему имени, где запись получает редирект 307. Скрипт берёт нынешнее имя у GitHub.
   */
  it("подсказки скриптов называют каноническое имя переименованного репозитория", () => {
    const f = new FakeGitHub(REC);
    f.formerNames = ["miroshnik/old-name"];
    f.status(47, "Бэклог");
    const epic = task(
      f,
      ["new", "--title", "Импорт · Импорт задач из CSV", "--type", "Эпик"],
      "miroshnik/old-name",
    );
    const queued = queue(f, ["--epic", "45"], "miroshnik/old-name");
    const assignment = task(
      f,
      ["queue", "--assignment", "47"],
      "miroshnik/old-name",
      { cwd: projectDir() },
    );
    for (const r of [epic, queued, assignment]) {
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("old-name");
    }
    expect(epic.out).toContain(
      `task queue --epic ${created(epic)} --repo ${REPO} in this session`,
    );
    expect(queued.out.split("\n")[0]).toStartWith(`Queue ${REPO} (epic #45)`);
    expect(queued.out).toContain(`task queue --assignment 47 --repo ${REPO}\``);
    expect(assignment.out.split("\n")[0]).toContain(`в ${REPO} (эпик #45)`);
  });

  // лимит «не больше трёх» — на исполнителей диспетчера; о своих субагентах задание молчало, и исполнитель #439 гадал (#516)
  it("задание исполнителя говорит, можно ли ему запускать пишущих субагентов", () => {
    const r = task(new FakeGitHub(REC), ["queue", "--assignment", "47"], REPO, {
      cwd: projectDir(),
    });
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toContain(
      "- пишущих субагентов запускай по необходимости, без лимита: каждому — свой worktree и «Задача #47» в начале промпта (по нему `actuals` привяжет его работу); " +
        "их коммиты перенеси в свою ветку, их worktree и ветки после мержа убери сам — что не убралось, назови в ответе;",
    );
  });

  /**
   * Задание велело взять задачу через `task status --branch`, а вопросы и `task show` — отдельными ходами (#709): после
   * #666 это один вызов `task start --branch` — вопросы и проверка параллельной работы внутри него.
   */
  it("задание исполнителя велит взять задачу через task start", () => {
    const batch = scratch();
    writeTree(batch, {
      [`dispatchers/${SESSION}`]: `bun --no-env-file github.ts task queue --epic 45 --repo ${REPO}\nbatch ${REPO} batch/2026-10-22-1\n`,
    });
    for (const [io, more] of [
      [inSession(scratch()), []],
      [inSession(scratch()), ["--session"]],
      [inSession(batch), []],
      [inSession(batch), ["--session"]],
    ] as [Partial<Io>, string[]][]) {
      const r = task(
        new FakeGitHub(REC),
        ["queue", "--assignment", "47", ...more],
        REPO,
        { ...io, cwd: projectDir() },
      );
      expect(r.code).toBe(0);
      const lead = r.out.split("\n")[0]!;
      expect(lead).toMatch(
        /`bun --no-env-file \S+github\.ts task start 47 --branch (?:exec\/)?<тип>\/47-<slug>` \(вопросы задачи и её параллельная работа — в нём\)/,
      );
      expect(lead).not.toContain("task status 47");
    }
  });

  /**
   * Справку исполнители звали до первого вызова, а не после ошибки (#933, транскрипты 17 ноября — 14 декабря): `task
   * finish --help` — сразу после коммита, `spec-diff --help` — чтобы собрать тело PR руками: задание велело `gh pr
   * create --base <пачка>`, а `task start` — `task finish`, и исполнитель сверял, что из двух. Теперь хвост в задании —
   * готовой командой `task finish` с номером задачи: PR с телом из spec-diff, premerge и команду мержа она делает сама.
   */
  it("задание исполнителя ведёт хвост готовой командой task finish с номером задачи, а не gh pr create", () => {
    const batch = scratch();
    writeTree(batch, {
      [`dispatchers/${SESSION}`]: `bun --no-env-file github.ts task queue --epic 45 --repo ${REPO}\nbatch ${REPO} batch/2026-10-22-1\n`,
    });
    for (const [io, more] of [
      [inSession(scratch()), []],
      [inSession(scratch()), ["--session"]],
      [inSession(batch), []],
      [inSession(batch), ["--session"]],
    ] as [Partial<Io>, string[]][]) {
      const lead = task(
        new FakeGitHub(REC),
        ["queue", "--assignment", "47", ...more],
        REPO,
        { ...io, cwd: projectDir() },
      ).out.split("\n")[0]!;
      expect(lead).toContain(`\`${RUN}task finish 47 --repo ${REPO}\``);
      expect(lead).toContain("делай, что печатает его `Next:`");
      expect(lead).not.toContain("gh pr create");
    }
  });

  /**
   * `task new --help` и `task edit --help` исполнители звали перед первым вызовом (#933): задание давало `task new …`
   * без опций и «в «## Вопросы» задачи» без команды. Теперь обе — готовой формой с репозиторием и номером задачи.
   */
  it("задание исполнителя называет форму вызова task new и task edit с номером задачи и репозиторием", () => {
    const fresh = `\`${RUN}task new --title "…" --body-file <файл> [--epic <M>] [--type Bug] [--blocked-by <N>] --repo ${REPO}\``;
    const question = `\`${RUN}task edit 47 --add "## Вопросы" "<вопрос — варианты, рекомендация>" --repo ${REPO}\``;
    for (const more of [[], ["--session"]]) {
      const lines = task(
        new FakeGitHub(REC),
        ["queue", "--assignment", "47", ...more],
        REPO,
        { ...inSession(scratch()), cwd: projectDir() },
      ).out.split("\n");
      expect(
        lines.find((l) => l.startsWith("- найденная работа вне задачи")),
      ).toContain(fresh);
      expect(
        lines.find((l) => l.startsWith("- вопрос без ясной рекомендации")),
      ).toContain(question);
      expect(lines.filter((l) => l.includes("task new …"))).toEqual([]);
    }
  });

  // строка о перезапуске — факт о задаче, а не напоминание всем: исполнитель задачи из «Бэклога» разбирал, что она неправда (#511)
  it("задание исполнителю по задаче в «Бэклоге» без ветки не говорит, что задача уже в работе", () => {
    const { work, cleanup } = checkout("feat/48-other", { merged: false });
    try {
      const f = new FakeGitHub(REC);
      f.status(49, "Бэклог");
      const r = task(f, ["queue", "--assignment", "49"], REPO, {
        run: noActuals,
        cwd: work,
      });
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("«В работе» и у неё есть ветка");
      expect(r.out).not.toContain("перезапуск");
      expect(r.out.split("\n")[1]).toBe("Ты субагент, а не сессия:");
    } finally {
      cleanup();
    }
  });

  // новый исполнитель получает свой worktree, а ветку задачи git ему не отдаст, пока она взята в старом, — там и
  // незакоммиченная работа прежнего (#528): продолжать её надо там, а не в своём
  it("задание исполнителю по задаче «В работе» с веткой `*/N-*` велит продолжить её работу в worktree ветки, а не в новом", () => {
    const { work, cleanup } = checkout("feat/47-export", { merged: false });
    const resume = (branch: string) =>
      new RegExp(
        `^Задача уже «В работе» и у неё есть ветка \`${branch}\` — это перезапуск: бери её \`bun --no-env-file \\S+github\\.ts task start 47 --resume\`, а не \`--branch\`, и продолжи её работу\\. ` +
          "Ветка взята в другом worktree \\(`git worktree list`\\) — работай в нём, а не в своём новом: в Claude Code — `EnterWorktree` с его путём; " +
          "незакоммиченное — `git status` там\\. Ни в одном worktree её нет — возьми её в свой\\.$",
      );
    try {
      const f = new FakeGitHub(REC);
      f.status(47, "В работе");
      const assignment = () =>
        task(f, ["queue", "--assignment", "47"], REPO, {
          run: noActuals,
          cwd: work,
        }).out.split("\n");
      // прежний исполнитель запушил ветку, его worktree убран: локальной ветки нет, она есть на origin
      git(work, "switch", "-q", "main");
      git(work, "branch", "-q", "-D", "feat/47-export");
      expect(assignment()[1]).toMatch(resume("feat/47-export"));
      // прежний исполнитель не успел запушить: ветка только локальная
      git(work, "push", "-q", "origin", "--delete", "feat/47-export");
      git(work, "branch", "fix/47-local");
      expect(assignment()[1]).toMatch(resume("fix/47-local"));
    } finally {
      cleanup();
    }
  });

  it("сессия-диспетчер: task status «В работе» в ней задачу не закрепляет — исполнители-субагенты делят id сессии", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    expect(
      task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config)).code,
    ).toBe(0);
    expect(
      readFileSync(path.join(config, "dispatchers", SESSION), "utf8"),
    ).toMatch(/ task queue --epic 45 --repo miroshnik\/elves\n$/);
    const r = task(f, ["status", "47", "В работе"], REPO, inSession(config));
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      "○ dispatcher session: #47 isn't pinned — its executor is a subagent with the session's id, actuals links the work by «Задача #47» in the assignment",
    );
    expect(
      task(f, ["status", "49", "В работе"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(statusSet(f).filter(([n]) => n !== 45)).toEqual([
      [47, "В работе"],
      [49, "В работе"],
    ]);
    expect(existsSync(pinFile(config))).toBe(false);
  });

  // «да» владельца диспетчеру эпика — сразу работа в этой сессии, без новой (#546): её задача остаётся за ней
  it("сессия с закреплённой задачей ведёт очередь: её задача — строкой `=`, закрепление остаётся, вторую задачу она не берёт", () => {
    const f = new FakeGitHub(REC);
    f.status(42, "Бэклог");
    const config = scratch();
    task(f, ["status", "47", "В работе"], REPO, inSession(config));
    const r = task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config));
    expect(r.code).toBe(0);
    expect(heads(r.out)).toContain(`= #47 «${f.issue(47).title}» — «В работе»`);
    expect(existsSync(path.join(config, "dispatchers", SESSION))).toBe(true);
    expect(
      task(f, ["status", "47", "В работе"], REPO, inSession(config)).code,
    ).toBe(0);
    expect(pinned(config)).toBe("miroshnik/elves#47");
    expect(
      task(f, ["status", "42", "В работе"], REPO, inSession(config)).code,
    ).toBe(2);
  });

  // после перезапуска приложения сессия с задачей продолжает и своих исполнителей, и ожидание своей задачи
  it("строка возобновления сессии с закреплённой задачей и исполнителями велит продолжить их сообщением, а затем — ожидание её задачи", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    task(f, ["status", "49", "В работе"], REPO, inSession(config));
    task(f, ["queue", "--assignment", "47"], REPO, {
      ...inSession(config),
      cwd: scratch(),
    });
    const lines = task(f, ["resume"], REPO, inSession(config)).out.split("\n");
    expect(lines[0]).toBe(
      "Dispatcher session: its executors (background subagents) stopped with the app's process, their transcripts are intact — " +
        "continue each with SendMessage by its id from the app's notification, not a new executor: it goes on with its context in its own worktree",
    );
    expect(lines[1]).toStartWith(
      "Dispatcher session: a new executor — only for one that can't be continued",
    );
    expect(lines.slice(2).join("\n")).toMatch(
      /session task miroshnik\/elves#49/i,
    );
  });

  /**
   * Перезапуск приложения останавливает фоновых исполнителей, но их транскрипты целы, и приложение называет их в
   * уведомлении (#528). В пилоте #471 трое остановленных (#513, #515, #518) держали ветки задач в своих worktree с
   * незакоммиченными правками: новый исполнитель получил бы свежий worktree, ветку задачи git ему не отдал бы, а работа
   * осталась бы в старом. Диспетчер продолжил всех троих через `SendMessage` — каждый с целым контекстом в своём worktree.
   */
  it("строка возобновления сессии-диспетчера велит продолжить остановленных исполнителей сообщением, а не запускать новых", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config));
    const r = task(f, ["resume"], REPO, inSession(config));
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toMatch(
      /^Dispatcher session: its executors \(background subagents\) stopped with the app's process, their transcripts are intact — continue each with SendMessage by its id from the app's notification, not a new executor: it goes on with its context in its own worktree; then re-read the queue: bun --no-env-file \S+github\.ts task queue --epic 45 --repo miroshnik\/elves — their tasks stay = in it$/,
    );
  });

  it("нового исполнителя задачи «В работе» строка отправляет в worktree её ветки", () => {
    const f = new FakeGitHub(REC);
    const config = scratch();
    task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config));
    const r = task(f, ["resume"], REPO, inSession(config));
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[1]).toBe(
      "Dispatcher session: a new executor — only for one that can't be continued, with the same prompt; " +
        "a task «В работе» it continues in the worktree of the task's branch (`git worktree list`), not in a new one — its assignment says so: " +
        "git won't give the branch to a second worktree, and uncommitted work stays in the old one",
    );
  });

  // остановленного исполнителя продолжают сообщением, и выдача ему живёт: снятая, она вернула бы задачу в готовые, пока
  // он её ещё не взял «В работе», и диспетчер выдал бы её второму исполнителю
  it("после перезапуска приложения задача, выданная остановленному исполнителю, остаётся в работе: его продолжают сообщением", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config));
    task(f, ["queue", "--assignment", "47"], REPO, {
      ...inSession(config),
      cwd: scratch(),
    });
    expect(task(f, ["resume"], REPO, inSession(config)).code).toBe(0);
    expect(
      heads(task(f, ["queue", "--epic", "45"], REPO, dispatcherIo(config)).out),
    ).toContain(
      `= #47 «${f.issue(47).title}» — handed out to an executor of this session`,
    );
  });

  it("очередь пуста и в работе ничего — строка с последним шагом диспетчера", () => {
    const f = new FakeGitHub(REC);
    f.closed(47);
    const r = queue(f, ["--epic", "45"]);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")).toEqual([
      "Queue miroshnik/elves (epic #45): ready 0, «В работе» 0, not ready 0",
      expect.stringMatching(
        /^Queue is empty: nothing ready, nothing «В работе»; .+\. Then the dispatcher's summary \(merged, questions, the not ready ones above\) and the last line; a session with its own task — after it\.$/,
      ),
    ]);
  });
});

/**
 * Пачка (эпик #645): диспетчер проекта с `"batch": true` собирает задачи своей группы в ветку пачки — исполнители
 * ветвятся от неё и вливают в неё после проверок перед коммитом, без CI (#676), а полный прогон, деплой и актуализация
 * эпиков — один раз на пачку, у её выпуска. Задача,
 * влитая в пачку, до выпуска открыта и «В работе» (вопрос 1 эпика); GitHub не связывает с задачей PR не в ветку по
 * умолчанию, поэтому PR пачки скрипт находит сам — по ветке задачи и «Closes #N».
 */
// Пачка диспетчера (эпик #645) — общее для её очереди и выпуска
const OTHER_SESSION = "5e1d0c9a-2b7f-4c3e-8a6d-1f0e9b8c7a65";
/** День в имени ветки пачки — по часам машины, как у скрипта. */
const day = () => {
  const d = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};
const createdIn = (r: { out: string }) =>
  Number(/^Created #(\d+)/.exec(r.out)![1]);
const subtaskOf45 = (f: FakeGitHub, title: string, ...more: string[]) =>
  createdIn(task(f, ["new", "--title", title, "--epic", "45", ...more]));
/** Строки вывода без промптов исполнителей (у них отступ). */
const headLines = (out: string) =>
  out.split("\n").filter((l) => !l.startsWith("  "));
const marker = (config: string, id = SESSION) =>
  path.join(config, "dispatchers", id);
/** Папка проекта диспетчера — чекаут на main с origin репозитория; `batch` — настройка проекта в .agents/elves.json. */
function batchProjectDir(batch: boolean, auto = false) {
  const c = checkout("fix/49-x", { merged: false });
  temp.push(c.cleanup);
  git(c.work, "switch", "-q", "main");
  writeTree(c.work, {
    ".agents/elves.json":
      JSON.stringify({
        language: "ru",
        ...(batch ? { batch: true } : {}),
        ...(auto ? { auto } : {}),
      }) + "\n",
  });
  return c.work;
}
const remoteBatches = (work: string) =>
  git(work, "ls-remote", "--heads", "origin")
    .split("\n")
    .map((l) => l.split("\t")[1] ?? "")
    .filter((r) => r.startsWith("refs/heads/batch/"))
    .map((r) => r.slice("refs/heads/".length));
const queueIn = (f: FakeGitHub, work: string, config: string, id = SESSION) =>
  task(f, ["queue", "--epic", "45"], REPO, {
    ...inSession(config, id),
    cwd: work,
    run: noActuals,
  });
const NO_NEW_BATCH =
  "○ no new batch branch: nothing ready to hand out — a queue with a ready task starts it";
/** Очередь, заводящая пачку: ей есть что раздать (#787) — #47 на её время готова, затем снова «В работе», как в записи. */
function startBatch(f: FakeGitHub, work: string, config: string) {
  f.status(47, "Бэклог");
  const r = queueIn(f, work, config);
  f.status(47, "В работе");
  return r;
}
/** PR задачи, влитый в ветку пачки: GitHub его с задачей не связывает — только ветка и «Closes #N» в теле. */
const batchPr = (number: number, head: string, base: string) => ({
  files: [],
  closes: [],
  body: `Closes #${number}`,
  head,
  base,
  model: null,
  merged: true,
});

describe("task queue собирает задачи диспетчера в ветку пачки", () => {
  /** Каталог с языком проекта, но не чекаут: задание исполнителя не ищет веток задачи. */
  const projectDir = () => {
    const dir = scratch();
    writeTree(dir, { ".agents/elves.json": '{ "language": "ru" }\n' });
    return dir;
  };
  /** Маркер диспетчера с веткой пачки — как его оставляет очередь проекта с пачками. */
  function batchSession(branch: string): string {
    const config = scratch();
    writeTree(config, {
      [`dispatchers/${SESSION}`]: `bun --no-env-file github.ts task queue --epic 45 --repo ${REPO}\nbatch ${REPO} ${branch}\n`,
    });
    return config;
  }

  it("первый запуск создаёт ветку пачки от origin/main, следующий берёт ту же", () => {
    const work = batchProjectDir(true);
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    const name = `batch/${day()}-1`;
    const main = git(work, "rev-parse", "origin/main");
    const first = queueIn(f, work, config);
    expect(first.code).toBe(0);
    expect(first.out.split("\n")[0]).toBe(
      `+ batch branch ${name} from origin/main (${main.slice(0, 7)}) pushed: the executors branch from it and merge into it`,
    );
    expect(git(work, "ls-remote", "--heads", "origin", name)).toBe(
      `${main}\trefs/heads/${name}`,
    );
    // ветка — только на origin: чекаут диспетчера остаётся на своей ветке
    expect(git(work, "branch", "--show-current")).toBe("main");
    expect(git(work, "branch", "--list", "batch/*")).toBe("");
    expect(readFileSync(marker(config), "utf8")).toEndWith(
      ` task queue --epic 45 --repo ${REPO}\nbatch ${REPO} ${name}\n`,
    );
    // main ушёл вперёд — следующий запуск берёт ту же ветку, а не заводит новую
    gitRepo(work, { init: false }).commit({ "b.txt": "b\n" }, "next");
    git(work, "push", "-q", "origin", "main");
    const second = queueIn(f, work, config);
    expect(second.out.split("\n")[0]).toBe(
      `○ batch branch ${name} — the dispatcher's batch, 0 commits past origin/main of GitHub's rebase-merge limit of 100: the executors branch from it and merge into it`,
    );
    expect(remoteBatches(work)).toEqual([name]);
    // перезапуск приложения: очередь — первой строкой маркера, строка пачки в команду не попадает
    expect(
      task(f, ["resume"], REPO, inSession(config)).out.split("\n")[0],
    ).toMatch(
      /re-read the queue: bun --no-env-file \S+github\.ts task queue --epic 45 --repo miroshnik\/elves — their tasks stay = in it$/,
    );
    // другой диспетчер в тот же день — следующий номер
    expect(
      queueIn(f, work, scratch(), OTHER_SESSION).out.split("\n")[0],
    ).toStartWith(`+ batch branch batch/${day()}-2 from origin/main`);
    // пачку выпустили, её ветку удалили — продолжающий диспетчер заводит новую от свежего main
    git(work, "push", "-q", "origin", "--delete", name);
    const third = queueIn(f, work, config);
    expect(third.out.split("\n")[0]).toBe(
      `+ batch branch batch/${day()}-3 from origin/main (${git(work, "rev-parse", "origin/main").slice(0, 7)}) pushed — ${name} is gone from origin (released): the executors branch from it and merge into it`,
    );
  });

  /**
   * Пустая ветка пачки (#787): очередь без пачки в маркере считала себя первой и пушила ветку до проверки готовности —
   * на origin оставалась ветка на SHA `main` без PR, её не убирает и `dropReleased`: выпуска у неё нет.
   */
  it("Первая очередь диспетчера без готовых задач не создаёт ветку пачки на origin", () => {
    const work = batchProjectDir(true);
    const f = new FakeGitHub(REC);
    f.status(47, "В работе");
    const config = scratch();
    const r = queueIn(f, work, config);
    expect(r.code).toBe(0);
    expect(r.out).toContain("ready 0");
    expect(headLines(r.out)).toContain(NO_NEW_BATCH);
    expect(remoteBatches(work)).toEqual([]);
    expect(readFileSync(marker(config), "utf8")).not.toContain("\nbatch ");
  });

  // блокер из #648: в отложенной пачке читается как в заведённой сразу — блокер, влитый в неё, задачу не держит
  it("Очередь с готовой задачей после очереди без готовых создаёт ветку пачки и выдаёт задачу в неё", () => {
    const work = batchProjectDir(true);
    const f = new FakeGitHub(REC);
    f.status(47, "В работе");
    const dependent = subtaskOf45(f, "Ждёт #47", "--blocked-by", "47");
    const config = scratch();
    expect(headLines(queueIn(f, work, config).out)).toContain(
      `○ #${dependent} «GitHub · Ждёт #47» — blocked by #47`,
    );
    expect(remoteBatches(work)).toEqual([]);
    f.status(47, "Бэклог");
    const name = `batch/${day()}-1`;
    const main = git(work, "rev-parse", "origin/main");
    const second = queueIn(f, work, config);
    const lines = headLines(second.out);
    expect(lines[0]).toBe(
      `+ batch branch ${name} from origin/main (${main.slice(0, 7)}) pushed: the executors branch from it and merge into it`,
    );
    expect(lines).toContain(`+ #47 «${f.issue(47).title}»`);
    expect(lines).toContain(
      `○ #${dependent} «GitHub · Ждёт #47» — blocked by #47`,
    );
    expect(second.out).not.toContain("no new batch branch");
    expect(git(work, "ls-remote", "--heads", "origin", name)).toBe(
      `${main}\trefs/heads/${name}`,
    );
    expect(readFileSync(marker(config), "utf8")).toEndWith(
      `\nbatch ${REPO} ${name}\n`,
    );
    const assignment = task(f, ["queue", "--assignment", "47"], REPO, {
      ...inSession(config),
      cwd: projectDir(),
    }).out.split("\n")[0];
    expect(assignment).toContain(`задача идёт в пачку \`${name}\``);
    f.prs[300] = batchPr(47, "feat/47-export", name);
    expect(headLines(queueIn(f, work, config).out)).toContain(
      `+ #${dependent} «GitHub · Ждёт #47»`,
    );
    expect(remoteBatches(work)).toEqual([name]);
  });

  it("задание исполнителя ведёт ветку задачи от ветки пачки и PR в неё", () => {
    const name = `batch/${day()}-1`;
    const config = batchSession(name);
    const f = new FakeGitHub(REC);
    const lines = task(f, ["queue", "--assignment", "47"], REPO, {
      ...inSession(config),
      cwd: projectDir(),
    }).out.split("\n");
    expect(lines[0]).toStartWith(
      `Задача #47 «${f.issue(47).title}» в ${REPO} (эпик #45): ты исполнитель сессии-диспетчера, задача идёт в пачку \`${name}\` — `,
    );
    expect(lines[0]).toContain(
      `ветка от свежего origin/${name}, а не от main (\`git fetch origin ${name}\`, затем ветка задачи на \`origin/${name}\`)`,
    );
    expect(lines[0]).toContain(
      `проверки перед коммитом, коммиты, затем хвост — ${tail(47, name)}`,
    );
    expect(lines.at(-1)).toStartWith(
      "Ответ диспетчеру — одной строкой: `влито #<PR>`",
    );
    expect(lines.join("\n")).toMatch(
      /после мержа ждать нечего, но до ответа сними стеки задачи \(`bun --no-env-file \S+skills\/task-env\/scripts\/task-env\.ts down 47`\)/,
    );
    // сессия-исполнитель приложения — то же: ветка от пачки, PR в неё, без деплоя
    const session = task(
      f,
      ["queue", "--assignment", "47", "--session"],
      REPO,
      { ...inSession(config), cwd: projectDir() },
    ).out.split("\n");
    expect(session[0]).toContain(
      `ты сессия-исполнитель сессии-диспетчера, задача идёт в пачку \`${name}\``,
    );
    expect(session[0]).toContain(`затем хвост — ${tail(47, name)}`);
    // пачка — репозитория диспетчера: задача другого проекта идёт в свой main
    const other = task(
      new FakeGitHub(asOrg(REC)),
      ["queue", "--assignment", "47", "--session"],
      ORG,
      { ...inSession(config), cwd: projectDir() },
    ).out.split("\n");
    expect(other[0]).toContain(
      "ветка от свежего origin/main, код и тесты, PR, зелёный CI",
    );
  });

  /**
   * Пилот пачки (#676): исполнитель держал слот ещё на двух шагах после проверок перед коммитом — ожидании лёгкого CI на
   * PR в пачку, который повторял те же проверки в чистом окружении, и актуализации эпика после каждого мержа в пачку.
   * Теперь задача вливается в пачку сразу после проверок перед коммитом и `pr premerge`: CI — один полный прогон у
   * выпуска, актуализация — одна на эпик, тоже у выпуска.
   */
  it("задание исполнителя пачки — мерж в пачку после проверок перед коммитом и pr premerge, без ожидания CI и без актуализации эпика", () => {
    const name = `batch/${day()}-1`;
    const config = batchSession(name);
    const f = new FakeGitHub(REC);
    const assignment = (...more: string[]) =>
      task(f, ["queue", "--assignment", "47", ...more], REPO, {
        ...inSession(config),
        cwd: projectDir(),
      }).out.split("\n");
    const lines = assignment();
    expect(lines[0]).toContain(
      `код и тесты, проверки перед коммитом, коммиты, затем хвост — ${tail(47, name)}`,
    );
    expect(lines[0]).toEndWith(
      "Ожидания CI, деплоя, актуализации эпика и `task close` нет: задача — «В работе» до выпуска пачки, его делает диспетчер — с одним полным прогоном CI и одной актуализацией на эпик.",
    );
    expect(lines[0]).not.toContain("зелёный CI");
    // CI не ждать: PR в пачку его не запускает — ворота у него проверки перед коммитом и pr premerge
    const wait = lines.find((l) => l.startsWith("- CI не жди"))!;
    expect(wait).toContain(
      "проверки перед коммитом по канону (`elves precommit --base origin/<ветка пачки>`: `lint`, `typecheck`, `test:standards`, затронутые тесты — `docs/testing.md`) и `pr premerge`",
    );
    expect(wait).toContain(
      "после его кода 0 — `gh pr merge <PR> --rebase` без ожидания CI",
    );
    // ни ожидания CI, ни актуализации, ни task close — кроме задачи без PR: она не в пачке, её закрывает исполнитель
    expect(lines.filter((l) => l.includes("ci-wait.sh"))).toEqual([]);
    const refresh = lines.find((l) =>
      l.startsWith("- актуализация эпика и `task close` — не твои"),
    )!;
    expect(refresh).toContain(
      "обе — у выпуска пачки, одна актуализация на каждый эпик её задач, затем `task close` каждой, их делает диспетчер;",
    );
    expect(refresh.slice(0, refresh.indexOf("без PR"))).not.toMatch(
      /epic refresh|task close 47/,
    );
    expect(
      lines.filter(
        (l) => l !== refresh && /epic refresh|task close 47/.test(l),
      ),
    ).toEqual([]);
    // сессия-исполнитель приложения — так же: CI не ждёт, актуализации нет
    const session = assignment("--session");
    expect(session[0]).toContain(
      `код и тесты, проверки перед коммитом, коммиты, затем хвост — ${tail(47, name)} Ожидания CI, деплоя, актуализации эпика`,
    );
    expect(session).toContain(wait);
    expect(
      session.filter((l) => /ci-wait\.sh|epic refresh|task close 47/.test(l)),
    ).toEqual([]);
  });

  it("блокер, влитый в ветку пачки, не держит задачу той же пачки; блокер вне пачки держит", () => {
    const work = batchProjectDir(true);
    const f = new FakeGitHub(REC);
    const config = scratch();
    startBatch(f, work, config);
    const name = `batch/${day()}-1`;
    f.status(47, "В работе");
    const inside = subtaskOf45(f, "Ждёт влитую в пачку", "--blocked-by", "47");
    const outside = subtaskOf45(
      f,
      "Ждёт влитую в другую пачку",
      "--blocked-by",
      "49",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    f.prs[301] = batchPr(49, "fix/49-x", "batch/2026-10-01-1");
    const lines = headLines(queueIn(f, work, config).out);
    expect(lines).toContain(`+ #${inside} «GitHub · Ждёт влитую в пачку»`);
    expect(lines).toContain(
      `○ #${outside} «GitHub · Ждёт влитую в другую пачку» — blocked by #49`,
    );
  });

  it("в проекте без пачек очередь и задания — как раньше", () => {
    const work = batchProjectDir(false);
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const blocked = subtaskOf45(
      f,
      "Ждёт влитую в ветку пачки",
      "--blocked-by",
      "49",
    );
    f.prs[301] = batchPr(49, "fix/49-x", `batch/${day()}-1`);
    const config = scratch();
    const r = queueIn(f, work, config);
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toStartWith(
      "Queue miroshnik/elves (epic #45): ",
    );
    expect(headLines(r.out)).toContain(
      `○ #${blocked} «GitHub · Ждёт влитую в ветку пачки» — blocked by #49`,
    );
    expect(remoteBatches(work)).toEqual([]);
    expect(readFileSync(marker(config), "utf8")).toMatch(
      /^bun --no-env-file \S+ task queue --epic 45 --repo miroshnik\/elves\n$/,
    );
    const lead = task(f, ["queue", "--assignment", "47"], REPO, {
      ...inSession(config),
      cwd: projectDir(),
    }).out.split("\n")[0];
    expect(lead).toContain(
      "ветка от свежего origin/main, код и тесты, PR, зелёный CI, `pr premerge`, мерж, деплой, актуализация эпика",
    );
    expect(lead).not.toContain("пачк");
  });

  it("задача, влитая в ветку пачки, — `=` в очереди, task close её до выпуска не закрывает", () => {
    const work = batchProjectDir(true);
    const f = new FakeGitHub(REC);
    const config = scratch();
    startBatch(f, work, config);
    const name = `batch/${day()}-1`;
    f.prs[300] = batchPr(47, "feat/47-export", name);
    const merged = `PR #300 merged into ${name} — the task closes with the batch's release`;
    // «В работе» до выпуска; статус сбили — влитая в пачку задача всё равно не готова: второй исполнитель сделал бы её заново
    f.status(47, "В работе");
    expect(headLines(queueIn(f, work, config).out)).toContain(
      `= #47 «${f.issue(47).title}» — «В работе», ${merged}`,
    );
    f.status(47, "Бэклог");
    expect(headLines(queueIn(f, work, config).out)).toContain(
      `= #47 «${f.issue(47).title}» — ${merged}`,
    );
    const close = task(f, ["close", "47", "--no-git"], REPO, {
      run: noActuals,
      cwd: work,
    });
    expect(close.code).toBe(2);
    expect(close.err).toBe(
      `error: #47 is too early to close: PR #300 merged into ${name}, not into main — the task closes with the batch's release (Closes #47 in the release PR); till then it stays «В работе»`,
    );
    expect(byOp(f, "CloseIssue")).toEqual([]);
    expect(f.issue(47).state).toBe("OPEN");
  });

  it("task queue снимает стеки задачи, влитой в пачку, чей исполнитель закончил, — строкой +, уже снятый молча", () => {
    const work = batchProjectDir(true);
    const f = new FakeGitHub(REC);
    const config = scratch();
    startBatch(f, work, config);
    const name = `batch/${day()}-1`;
    f.prs[300] = batchPr(47, "feat/47-export", name);
    f.status(47, "В работе");
    const calls: string[][] = [];
    const queue = (answer: string) =>
      task(f, ["queue", "--epic", "45"], REPO, {
        ...inSession(config),
        cwd: work,
        run: (cmd: string, args: string[], cwd?: string) =>
          cmd === "bun" && isTaskEnv(args)
            ? (calls.push(taskEnvArgs(args)),
              { status: 0, stdout: answer, stderr: "" })
            : noActuals(cmd, args, cwd),
      });
    const DOWN = "+ stack elves-47: down, with its volumes";
    const first = queue(`${DOWN}\n`);
    expect(first.code).toBe(0);
    expect(calls).toEqual([["--no-env-file", "down", "47"]]);
    expect(headLines(first.out)).toContain(DOWN);
    // следующая очередь: стека уже нет — task-env говорит ○, очередь об этом молчит
    const gone = "○ stacks elves-47, elves-47-e2e: none on the machine";
    const second = queue(`${gone}\n`);
    expect(calls).toHaveLength(2);
    expect(second.out).not.toContain(gone);
    // у задачи открыт PR в пачку — исполнитель ещё работает: стек не трогают
    f.prs[301] = {
      ...batchPr(47, "fix/47-more", name),
      merged: false,
      state: "OPEN",
    };
    calls.length = 0;
    queue(`${DOWN}\n`);
    expect(calls).toEqual([]);
  });

  it("актуализация эпика видит PR, влитый в ветку пачки, и blocked by до выпуска не снимает", () => {
    const f = new FakeGitHub(REC);
    const name = `batch/${day()}-1`;
    f.prs[300] = {
      ...batchPr(47, "feat/47-export", name),
      files: ["skills/github/scripts/github.ts"],
    };
    // задача той же пачки её blocked by не ждёт (task queue), а вне пачки — ждёт до выпуска: связь остаётся
    subtaskOf45(f, "Ждёт влитую в пачку", "--blocked-by", "47");
    const r = epicRefresh(f, ["47"], REPO);
    expect(r.code).toBe(0);
    expect(byOp(f, "RemoveBlockedBy")).toEqual([]);
    const assignment = epicRefresh(f, ["47", "--assignment"], REPO).out;
    expect(assignment).toContain(
      `Выкачено: #47 «${f.issue(47).title}», PR #300, дифф — \`git log -p -E --grep '#47([^0-9]|$)' origin/${name}\`.`,
    );
    expect(assignment).toContain(
      "Файлы PR #300:\n- skills/github/scripts/github.ts",
    );
    // задача без эпика: строка после актуализации не зовёт task close — задача закроется выпуском пачки
    const lone = createdIn(task(f, ["new", "--title", "Без эпика"]));
    f.prs[301] = batchPr(lone, `feat/${lone}-x`, name);
    expect(epicRefresh(f, [String(lone)], REPO).out).toBe(
      `○ refresh not needed: #${lone} has no epic. Next: no task close — #${lone} is merged into ${name}: it closes with the batch's release.`,
    );
  });

  /**
   * Пилот пачки (#697): владелец вёл #676 мимо пачки — PR в main с полным CI, пока пачка собиралась; задание вело её в
   * пачку, решение пришлось вписать в промпт руками. `--main` — задание проекта без пачек, выдача с пометкой.
   */
  it("task queue --assignment N --main ведёт задачу мимо пачки: ветка от origin/main, PR в main, деплой и task close", () => {
    const name = `batch/${day()}-1`;
    const config = batchSession(name);
    const f = new FakeGitHub(REC);
    const assignment = (...more: string[]) =>
      task(f, ["queue", "--assignment", "47", ...more], REPO, {
        ...inSession(config),
        cwd: projectDir(),
      }).out.split("\n");
    const lines = assignment("--main");
    expect(lines[0]).toContain(
      "ветка от свежего origin/main, код и тесты, PR, зелёный CI, `pr premerge`, мерж, деплой, актуализация эпика",
    );
    expect(lines[0]).not.toContain("пачк");
    expect(lines[1]).toBe(
      `- задача идёт мимо пачки диспетчера \`${name}\` — слово владельца: ветка задачи от свежего origin/main, а не от пачки, PR в ветку по умолчанию (не \`--base ${name}\`) с полным CI, деплой, актуализация эпика и \`task close\` — твои, как в проекте без пачек; выпуск пачки тебя не ждёт;`,
    );
    expect(lines.some((l) => l.includes("ci-wait.sh"))).toBe(true);
    expect(lines.find((l) => l.startsWith("- актуализация эпика —"))).toContain(
      "task close 47",
    );
    expect(
      readFileSync(
        path.join(config, "dispatchers", `${SESSION}.tasks`),
        "utf8",
      ),
    ).toBe(`${REPO}#47 @main\n`);
    // перезапуск исполнителя — тем же заданием без --main: выдача помнит путь мимо пачки
    expect(assignment()[1]).toBe(lines[1]);
    // сессия-исполнитель приложения — так же
    const session = assignment("--session", "--main");
    expect(session[0]).toContain("ветка от свежего origin/main");
    expect(session[1]).toBe(lines[1]);
    // без --assignment флаг не принимается
    expect(
      task(f, ["queue", "--epic", "45", "--main"], REPO, inSession(config)).err,
    ).toBe(
      "error: --main — only with --assignment <N>: one task's assignment past the batch",
    );
  });

  /**
   * Хост превью (Vercel) собирает каждую запушенную ветку и комментирует её PR — письмо владельцу на каждую задачу пачки
   * (#785). Решает он по имени ветки, не по базе PR: ветка исполнителя пачки — в области `exec`, правило хоста
   * `"git": {"deploymentEnabled": {"exec/**": false}}` её пропускает; превью остаётся у PR выпуска.
   */
  it("задание исполнителя пачки называет ветку задачи в области exec — превью хоста её пропускает", () => {
    const config = batchSession(`batch/${day()}-1`);
    const f = new FakeGitHub(REC);
    const lead = (...more: string[]) =>
      task(f, ["queue", "--assignment", "47", ...more], REPO, {
        ...inSession(config),
        cwd: projectDir(),
      }).out.split("\n")[0]!;
    for (const line of [lead(), lead("--session")])
      expect(line).toContain("task start 47 --branch exec/<тип>/47-<slug>`");
  });

  it("задание мимо пачки и вне пачки называет ветку задачи без области", () => {
    const f = new FakeGitHub(REC);
    const lead = (io: Partial<Io>, ...more: string[]) =>
      task(f, ["queue", "--assignment", "47", ...more], REPO, {
        ...io,
        cwd: projectDir(),
      }).out.split("\n")[0]!;
    const past = inSession(batchSession(`batch/${day()}-1`));
    for (const line of [
      lead({}),
      lead({}, "--session"),
      lead(past, "--main"),
      lead(past, "--session", "--main"),
    ]) {
      expect(line).toContain("task start 47 --branch <тип>/47-<slug>`");
      expect(line).not.toContain("exec/");
    }
  });

  /**
   * Пачка знает свой размер (#928): выпуск больше 100 коммитов GitHub не вливает rebase-мержем — очередь называет число
   * коммитов пачки и у предела придерживает готовые задачи: сначала выпуск.
   */
  it("task queue печатает число коммитов пачки и называет выпуск, когда до предела остаётся меньше порога", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    const next = subtaskOf45(f, "Следующая");
    const small = headLines(queueIn(f, work, config).out);
    expect(small[0]).toBe(
      `○ batch branch ${name} — the dispatcher's batch, 1 commit past origin/main of GitHub's rebase-merge limit of 100: the executors branch from it and merge into it`,
    );
    expect(small).toContain(`+ #${next} «GitHub · Следующая»`);
    // 81 коммит — до предела меньше 20: готовая задача ждёт выпуска
    growBatch(work, name, 80);
    const r = queueIn(f, work, config);
    const lines = headLines(r.out);
    expect(lines[0]).toBe(
      `○ batch branch ${name} — the dispatcher's batch, 81 commits past origin/main of GitHub's rebase-merge limit of 100: the executors branch from it and merge into it`,
    );
    expect(lines).toContain(
      `! ${name} has 81 commits past main — fewer than 20 left to GitHub's rebase-merge limit of 100: no new hand-outs into it, its release first — batch release once the batch's executors answered; a release past the limit doesn't merge`,
    );
    expect(lines).toContain(
      `○ #${next} «GitHub · Следующая» — ready, held: ${name} is near GitHub's rebase-merge limit of 100 commits — its release first, no new executors till its merge`,
    );
    expect(lines.at(-1)).toStartWith(
      `Next: the batch ${name} is complete — nothing ready, every task of the batch is merged into it: its release — `,
    );
  });

  it("задача, выданная с --main, в очереди — «мимо пачки» и выпуск пачки не держит", () => {
    const { work, f, config, name } = started();
    f.prs[300] = batchPr(47, "feat/47-export", name);
    const past = subtaskOf45(f, "Мимо пачки");
    task(f, ["queue", "--assignment", String(past), "--main"], REPO, {
      ...inSession(config),
      cwd: projectDir(),
    });
    f.status(past, "В работе");
    const r = queueIn(f, work, config);
    expect(headLines(r.out)).toContain(
      `= #${past} «GitHub · Мимо пачки» — «В работе», past the batch ${name} (--main): its PR goes into main with the full CI — the release doesn't wait for it`,
    );
    expect(r.out.split("\n").at(-1)).toMatch(
      new RegExp(
        `^Next: the batch ${name} is complete — nothing ready, every task of the batch is merged into it: its release — bun --no-env-file \\S+github\\.ts batch release --repo miroshnik/elves, once no executor of the batch is still at work; past the batch — #${past}: they don't hold the release; `,
      ),
    );
    // задача пачки ещё в работе — выпуск ждёт её, а не задачу мимо пачки
    const live = subtaskOf45(f, "Живой исполнитель");
    task(f, ["queue", "--assignment", String(live)], REPO, {
      ...inSession(config),
      cwd: projectDir(),
    });
    f.status(live, "В работе");
    expect(queueIn(f, work, config).out.split("\n").at(-1)).toStartWith(
      "Next: no ready tasks — wait for the executors' answers",
    );
  });
});

/**
 * Исполнитель диспетчера убрать свой worktree не может — он в нём работает, а `task close` ставит его на origin/main
 * (#515). В пилоте #471 диспетчер 16 раз проверял `git status` и убирал worktree руками, ещё 4 worktree с ветками
 * `worktree-agent-*` оставили субагенты исполнителя. Их убирает следующий `task queue` диспетчера — только worktree
 * агентов (`.claude/worktrees/agent-*`, как их заводит Claude Code) на origin/main или на ветке `worktree-agent-*`.
 */
/**
 * Выпуск пачки (#649, эпик #645): влитое в ветку пачки уходит в main одним PR — один полный прогон и один деплой на
 * пачку. Диспетчер выпускает, когда задачи группы влиты и исполнителей нет или по слову владельца «релизим» — тогда
 * живые исполнители не останавливаются (вопрос 2 эпика): их PR в пачку ждут выпуска и уходят в следующую пачку
 * диспетчера, а без неё — в main. git — настоящий во временном репозитории, spec-diff — подменённый процесс.
 */
// Выпуск пачки — общее для выпуска и его красного прогона (#650)
const SPEC_SECTION =
  "## Спека (тесты)\n\n### Добавлено (1)\n\n- `capabilities/export` · экспорт › выгружает задачи";
/** Коммит одного файла: правка манифеста проекта с пачками (.agents/elves.json) в чекауте не закоммичена. */
function commitFile(work: string, file: string, message: string): string {
  writeTree(work, { [file]: `${message}\n` });
  git(work, "add", file);
  git(
    work,
    "-c",
    "user.email=spec@example.test",
    "-c",
    "user.name=spec",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
  );
  return git(work, "rev-parse", "HEAD");
}
/** Задача влита в ветку пачки: её коммит поверх пачки — в ветке задачи и в ветке пачки на origin, как rebase-мерж её PR. */
function mergeIntoBatch(
  work: string,
  batch: string,
  branch: string,
  file: string,
  message: string,
): void {
  git(work, "fetch", "-q", "origin");
  git(work, "switch", "-q", "-c", branch, `origin/${batch}`);
  commitFile(work, file, message);
  git(
    work,
    "push",
    "-q",
    "origin",
    `HEAD:refs/heads/${branch}`,
    `HEAD:refs/heads/${batch}`,
  );
  git(work, "switch", "-q", "main");
}
/** Ещё `n` коммитов задачи поверх ветки пачки на origin — пачка растёт к пределу rebase-мержа GitHub (#928). */
function growBatch(work: string, batch: string, n: number): void {
  git(work, "fetch", "-q", "origin");
  git(work, "switch", "-q", "--detach", `origin/${batch}`);
  for (let i = 1; i <= n; i++)
    git(
      work,
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      `feat(github): шаг экспорта ${i}\n\nRefs #47`,
    );
  git(work, "push", "-q", "origin", `HEAD:refs/heads/${batch}`);
  git(work, "switch", "-q", "main");
}
/** Процессы выпуска: git — настоящий, origin — репозиторий GitHub; spec-diff — раздел спеки, вызовы — в `calls`. */
const releaseRun = (calls: string[][]) =>
  githubOrigin((cmd: string, args: string[], cwd?: string) => {
    if (cmd === "bun" && args[1] === OUTSIDE_SPEC)
      return (
        calls.push(args),
        { status: 0, stdout: `${SPEC_SECTION}\n`, stderr: "" }
      );
    return cmd !== "bun"
      ? realRun(cmd, args, cwd)
      : { status: 0, stdout: "", stderr: "" };
  });
function release(
  f: FakeGitHub,
  work: string,
  config: string,
  calls: string[][] = [],
  run: Io["run"] = releaseRun(calls),
) {
  const out: string[] = [];
  const err: string[] = [];
  const env = {
    ELVES_ACTUALS: OUTSIDE_ACTUALS,
    ELVES_SPEC_DIFF: OUTSIDE_SPEC,
    ...inSession(config).env,
  };
  const code = main(["batch", "release", "--repo", REPO], {
    gh: f.gh,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    run,
    cwd: work,
    env,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
/**
 * pr premerge исполнителя — в той же сессии: маркер диспетчера называет его пачку. `next` — последняя строка, шаг автомата
 * (#842); `out` — вывод до неё, вердикт.
 */
function premergeIn(
  f: FakeGitHub,
  work: string,
  config: string,
  pr: number,
  run: Io["run"] = noActuals,
) {
  const out: string[] = [];
  const code = main(["pr", "premerge", String(pr), "--repo", REPO], {
    gh: f.gh,
    out: (l) => out.push(l),
    err: (l) => out.push(l),
    run,
    cwd: work,
    env: inSession(config).env!,
  });
  const next = out.at(-1)?.startsWith("Next: ") ? out.pop()! : null;
  return { code, out: out.join("\n"), next };
}
const posted = (f: FakeGitHub) =>
  f.rest
    .filter((r) => r.method === "POST" && r.route === `repos/${REPO}/pulls`)
    .map((r) => r.payload);
const pull = (n: number) => `#${n} https://github.com/${REPO}/pull/${n}`;
/** Проект с пачками и первый запуск очереди: ветка пачки на origin — `batch/<день>-1`; `files` — коммит в main до неё. */
function started(files: Record<string, string> = {}, auto = false) {
  const work = batchProjectDir(true, auto);
  if (Object.keys(files).length) {
    writeTree(work, files);
    git(work, "add", ...Object.keys(files));
    git(
      work,
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "chore: проект",
    );
    git(work, "push", "-q", "origin", "main");
  }
  const f = new FakeGitHub(REC);
  const config = scratch();
  startBatch(f, work, config);
  return { work, f, config, name: `batch/${day()}-1` };
}

describe("Выпуск пачки — один PR в main", () => {
  it("PR выпуска несёт spec-diff пачки и Closes каждой влитой задачи", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    mergeIntoBatch(work, name, "fix/49-y", "fix.txt", "fix(github): поправка");
    f.prs[300] = batchPr(47, "feat/47-export", name);
    f.prs[301] = batchPr(49, "fix/49-y", name);
    // живой исполнитель: его PR в пачку открыт — в выпуск он не идёт
    const live = subtaskOf45(f, "Живой исполнитель");
    f.prs[302] = { ...batchPr(live, `feat/${live}-live`, name), merged: false };
    const calls: string[][] = [];
    const r = release(f, work, config, calls);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const head = git(work, "rev-parse", `origin/${name}`);
    expect(calls).toEqual([
      ["--no-env-file", OUTSIDE_SPEC, "--base", "origin/main", "--head", head],
    ]);
    const lead = `Выпуск пачки \`${name}\` одним PR: полный CI и деплой — один раз на пачку. PR задач, влитые в неё: #300 (#47), #301 (#49).`;
    // заголовок — conventional commit по самому тяжёлому типу задач пачки
    expect(posted(f)).toEqual([
      {
        title: `feat: выпуск пачки ${name} — #47, #49`,
        head: name,
        base: "main",
        body: `${lead}\n\n${SPEC_SECTION}\n\nCloses #47\nCloses #49\n`,
      },
    ]);
    const lines = r.out.split("\n");
    expect(lines).toContain(
      `○ PR #302 (#${live}) into ${name} is open — not in the release: its executor goes on, its pr premerge holds the merge till the release, then moves the PR to the next batch or main`,
    );
    expect(lines).toContain(
      `+ the release PR ${pull(303)}: feat: выпуск пачки ${name} — #47, #49`,
    );
    const next = lines.at(-1)!;
    // проект без auto — мерж выпуска по «да» владельца (#667)
    expect(next).toMatch(
      new RegExp(
        `^Next: the release PR #303 \\S+ — its checks: bash \\S+ci-wait\\.sh pr 303 as a background command; PASS — bun --no-env-file \\S+github\\.ts pr premerge 303, code 0 — the owner's «yes» \\(the project is without auto\\) — then gh pr merge 303 --rebase as a separate call\\. `,
      ),
    );
    expect(next).toMatch(
      /after the deploy and the refreshes' reports — task close of each task of the batch, GitHub closed them by the release's «Closes»: bun --no-env-file \S+github\.ts task close 47; bun --no-env-file \S+github\.ts task close 49 — /,
    );
    // spec-diff нет — PR выпуска без раздела спеки, строка об этом
    const bare = new FakeGitHub(REC);
    bare.prs[300] = batchPr(47, "feat/47-export", name);
    const out: string[] = [];
    const env = {
      ELVES_SPEC_DIFF: path.join(OUTSIDE_GIT, "нет.ts"),
      ...inSession(config).env,
    };
    expect(
      main(["batch", "release", "--repo", REPO], {
        gh: bare.gh,
        out: (l) => out.push(l),
        err: (l) => out.push(l),
        run: releaseRun([]),
        cwd: work,
        env,
      }),
    ).toBe(0);
    expect(out).toContain(
      `○ spec-diff is not installed (${path.join(OUTSIDE_GIT, "нет.ts")}) — the release PR without the spec section`,
    );
    expect(posted(bare)[0].body).toBe(
      `Выпуск пачки \`${name}\` одним PR: полный CI и деплой — один раз на пачку. PR задач, влитые в неё: #300 (#47).\n\nCloses #47\n`,
    );
  });

  it("batch release без влитых в пачку задач отказывает: выпускать нечего", () => {
    const { work, f, config, name } = started();
    const r = release(f, work, config);
    expect(r.code).toBe(2);
    expect(r.err).toBe(
      `error: nothing is merged into ${name} — nothing to release`,
    );
    expect(posted(f)).toEqual([]);
  });

  /**
   * Выпуск из 108 коммитов (#928) прошёл CI и premerge, а GitHub не влил его rebase-мержем: предел — 100 коммитов.
   * batch release считает коммиты пачки до PR выпуска: за пределом PR не открывается.
   */
  it("batch release отказывает пачке, в которой коммитов больше предела rebase-мержа, и называет шаг", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    growBatch(work, name, 100);
    const before = git(work, "rev-parse", `origin/${name}`);
    const r = release(f, work, config);
    expect(r.code).toBe(1);
    expect(r.out.split("\n").at(-1)).toBe(
      `! ${name} has 101 commits past origin/main — more than GitHub's rebase-merge limit of 100: its release PR wouldn't merge, no release PR. ` +
        `squash adjacent commits of one task in ${name} keeping its tree (reference.md, "A batch past the rebase-merge limit": the old and the new head's trees equal), ` +
        "push --force-with-lease, then batch release again; no direct push into main",
    );
    expect(posted(f)).toEqual([]);
    expect(
      git(work, "ls-remote", "origin", `refs/heads/${name}`).split("\t")[0],
    ).toBe(before);
  });

  it("ветка пачки перед PR ребейзится на origin/main", () => {
    const { work, f, config, name } = started({}, true);
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    // после старта пачки в main влит хотфикс мимо неё
    const main = commitFile(work, "hotfix.txt", "fix: хотфикс");
    git(work, "push", "-q", "origin", "main");
    const before = git(work, "rev-parse", `origin/${name}`);
    const calls: string[][] = [];
    const r = release(f, work, config, calls);
    expect(r.code).toBe(0);
    const after = git(work, "ls-remote", "origin", `refs/heads/${name}`).split(
      "\t",
    )[0]!;
    expect(after).not.toBe(before);
    expect(git(work, "rev-parse", `${after}~1`)).toBe(main);
    expect(git(work, "log", "--format=%s", `${main}..${after}`)).toBe(
      "feat(github): экспорт",
    );
    expect(r.out).toContain(
      `+ ${name} rebased onto origin/main (${main.slice(0, 7)}): ${before.slice(0, 7)} → ${after.slice(0, 7)}, pushed`,
    );
    // spec-diff — по ребейзнутой пачке; временный worktree убран
    expect(calls[0]!.at(-1)).toBe(after);
    expect(
      git(work, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")),
    ).toHaveLength(1);
    // повторный запуск: PR выпуска открыт — его шаги, второго PR нет
    const again = release(f, work, config);
    expect(again.out.split("\n")[0]).toBe(
      `= the release PR ${pull(301)} of ${name} is open`,
    );
    expect(posted(f)).toHaveLength(1);
  });

  /**
   * #1008: ребейз пачки — коммиты с новыми SHA, а их push изнутри скрипта правило `Bash(git push *)` проекта без auto не
   * видит. Поэтому push — отдельной командой; ветку пачки от main (`task queue`) и уборку влитых веток скрипт пушит сам.
   */
  it("В проекте без `auto` `batch release` не пушит ребейзнутую пачку сам: печатает `git push`, а после него открывает PR выпуска", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    const main = commitFile(work, "hotfix.txt", "fix: хотфикс");
    git(work, "push", "-q", "origin", "main");
    const before = git(work, "rev-parse", `origin/${name}`);
    const onOrigin = () =>
      git(work, "ls-remote", "origin", `refs/heads/${name}`).split("\t")[0]!;
    const r = release(f, work, config);
    expect(r.err).toBe("");
    expect(r.code).toBe(1);
    expect(onOrigin()).toBe(before);
    expect(posted(f)).toEqual([]);
    expect(r.out).toContain(
      `○ ${name} rebased onto origin/main (${main.slice(0, 7)}), not pushed: ${before.slice(0, 7)} → `,
    );
    const step = new RegExp(
      `^Next: (git push --force-with-lease=refs/heads/${name}:${before} origin ([0-9a-f]{40}):refs/heads/${name}) — a separate call: the project is without auto, Claude Code asks the owner by its text; then bun --no-env-file \\S+github\\.ts batch release ${name} --repo miroshnik/elves$`,
    ).exec(r.out.split("\n").at(-1)!);
    expect(step).not.toBeNull();
    git(work, ...step![1]!.split(" ").slice(1));
    expect(onOrigin()).toBe(step![2]!);
    expect(git(work, "rev-parse", `${step![2]!}~1`)).toBe(main);
    // повтор: пачка уже на main — PR выпуска
    const again = release(f, work, config);
    expect(again.code).toBe(0);
    expect(again.out).toContain(`= ${name} is on origin/main`);
    expect(posted(f)).toHaveLength(1);
    expect(onOrigin()).toBe(step![2]!);
  });

  it("конфликт ребейза ветки пачки на origin/main — ветка не меняется, PR выпуска нет", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "same.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    commitFile(work, "same.txt", "fix: хотфикс");
    git(work, "push", "-q", "origin", "main");
    const before = git(work, "rev-parse", `origin/${name}`);
    const r = release(f, work, config);
    expect(r.code).toBe(1);
    expect(r.out.split("\n").at(-1)).toStartWith(
      `! ${name} doesn't rebase onto origin/main: a conflict — same.txt — the branch is unchanged, no release PR. Rebase it by hand in the checkout:`,
    );
    expect(
      git(work, "ls-remote", "origin", `refs/heads/${name}`).split("\t")[0],
    ).toBe(before);
    expect(posted(f)).toEqual([]);
    expect(
      git(work, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")),
    ).toHaveLength(1);
  });

  it("задачи группы влиты в пачку и исполнителей нет — последняя строка task queue называет выпуск", () => {
    const { work, f, config, name } = started();
    f.prs[300] = batchPr(47, "feat/47-export", name);
    const r = queueIn(f, work, config);
    expect(headLines(r.out)).toContain(
      `= #47 «${f.issue(47).title}» — «В работе», PR #300 merged into ${name} — the task closes with the batch's release`,
    );
    expect(r.out.split("\n").at(-1)).toMatch(
      new RegExp(
        `^Next: the batch ${name} is complete — nothing ready, every task of the batch is merged into it: its release — bun --no-env-file \\S+github\\.ts batch release --repo miroshnik/elves, once no executor of the batch is still at work; `,
      ),
    );
    // живой исполнитель — ждать его; выпуск — словом владельца
    const live = subtaskOf45(f, "Живой исполнитель");
    f.status(live, "В работе");
    f.prs[301] = { ...batchPr(live, `feat/${live}-live`, name), merged: false };
    const last = queueIn(f, work, config).out.split("\n").at(-1)!;
    expect(last).toStartWith(
      "Next: no ready tasks — wait for the executors' answers; after each — task queue again; ",
    );
    expect(last).toMatch(
      new RegExp(
        `; the owner's word to release now — bun --no-env-file \\S+github\\.ts batch release --repo miroshnik/elves: what is merged into ${name} goes, the live executors go on, no new ones till its merge\\.$`,
      ),
    );
  });

  it("task queue называет выпуск, когда задачи пачки влиты, а задача мимо пачки ещё в работе", () => {
    const { work, f, config, name } = started();
    f.prs[300] = batchPr(47, "feat/47-export", name);
    // мимо пачки: PR в main открыт
    const hotfix = subtaskOf45(f, "Хотфикс мимо пачки");
    f.status(hotfix, "В работе");
    f.prs[301] = {
      ...batchPr(hotfix, `fix/${hotfix}-hotfix`, "main"),
      merged: false,
    };
    const r = queueIn(f, work, config);
    expect(headLines(r.out)).toContain(
      `= #${hotfix} «${f.issue(hotfix).title}» — «В работе», open PR #301 https://github.com/${REPO}/pull/301`,
    );
    expect(r.out.split("\n").at(-1)).toMatch(
      new RegExp(
        `^Next: the batch ${name} is complete — nothing ready, every task of the batch is merged into it: its release — bun --no-env-file \\S+github\\.ts batch release --repo miroshnik/elves, once no executor of the batch is still at work; past the batch — #${hotfix}: they don't hold the release; `,
      ),
    );
  });

  it("task queue не называет выпуск, пока исполнитель пачки работает", () => {
    const { work, f, config, name } = started();
    f.prs[300] = batchPr(47, "feat/47-export", name);
    // выдан субагенту, PR ещё нет — исполнитель пачки
    const live = subtaskOf45(f, "Исполнитель пачки");
    expect(
      task(f, ["queue", "--assignment", String(live)], REPO, {
        ...inSession(config),
        cwd: work,
        run: noActuals,
      }).code,
    ).toBe(0);
    const last = queueIn(f, work, config).out.split("\n").at(-1)!;
    expect(last).toStartWith(
      "Next: no ready tasks — wait for the executors' answers; after each — task queue again; ",
    );
    expect(last).not.toContain("is complete");
  });

  it("выпуск по слову владельца при живых исполнителях не запускает новых", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    const live = subtaskOf45(f, "Живой исполнитель");
    f.status(live, "В работе");
    f.prs[301] = { ...batchPr(live, `feat/${live}-live`, name), merged: false };
    const waiting = subtaskOf45(f, "Ждёт в очереди");
    expect(headLines(queueIn(f, work, config).out)).toContain(
      `+ #${waiting} «GitHub · Ждёт в очереди»`,
    );
    // «релизим»: влитое в пачку уходит, живой исполнитель работает дальше
    const r = release(f, work, config);
    expect(r.code).toBe(0);
    expect(posted(f)[0].body).toEndWith("\n\nCloses #47\n");
    const lines = headLines(queueIn(f, work, config).out);
    expect(lines.filter((l) => l.startsWith("+ #"))).toEqual([]);
    expect(lines).toContain(
      `○ #${waiting} «GitHub · Ждёт в очереди» — ready, held: the release of ${name} is open (PR #302) — no new executors till its merge`,
    );
    expect(lines).toContain(
      `= #${live} «GitHub · Живой исполнитель» — «В работе», open PR ${pull(301)}`,
    );
    expect(lines.at(-1)).toStartWith(
      `Next: the release of ${name} is open — PR ${pull(302)}: no new executors till its merge, the live executors' PRs into ${name} wait for it (pr premerge refuses the merge); `,
    );
    // PR живого исполнителя в пачку, пока выпуск открыт, не вливается: выпуск проверен без него
    const held = premergeIn(f, work, config, 301);
    expect(held.code).toBe(1);
    expect(held.out).toMatch(
      new RegExp(
        `^❌ don't merge: ${name} is being released — PR #302 into main: a merge into the batch now would change the release its CI checked\\. Wait for the release to close — bash \\S+ci-wait\\.sh issue 302 `,
      ),
    );
  });

  /**
   * Круг #886: на последнем коммите main упала плановая проверка версий, `pr premerge` выпуска ждёт закрытия бага
   * «main красный…», а очередь держала этот баг до мержа того же выпуска. Обход был руками: «мимо пачки» владельца и
   * промпт с `--main`, собранный диспетчером, — у задержанной задачи строки промпта нет.
   */
  it("очередь при открытом выпуске выдаёт баг на красный main мимо пачки — промпт с --main, PR в main с полным CI", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    expect(release(f, work, config).code).toBe(0);
    // баг, заведённый по строке pr premerge выпуска, и задача, пришедшая в группу после выпуска
    const bug = createdIn(
      task(f, ["new", "--title", "main красный: чек deps"]),
    );
    const waiting = subtaskOf45(f, "Ждёт в очереди");
    const queue = () =>
      task(f, ["queue", "--tasks", `${waiting},${bug}`], REPO, {
        ...inSession(config),
        cwd: work,
        run: noActuals,
      }).out.split("\n");
    const lines = queue();
    const row = `+ #${bug} «main красный: чек deps» — a bug on red main: the release of ${name} (PR #301) waits for its close — past the batch (--main): its PR goes into main with the full CI`;
    expect(lines).toContain(row);
    expect(lines[lines.indexOf(row) + 1]).toMatch(
      new RegExp(
        `^  Задача #${bug} в ${REPO}: ты исполнитель сессии-диспетчера\\. Задание целиком печатает \`bun --no-env-file \\S+github\\.ts task queue --assignment ${bug} --main --repo ${REPO}\``,
      ),
    );
    expect(lines).toContain(
      `○ #${waiting} «GitHub · Ждёт в очереди» — ready, held: the release of ${name} is open (PR #301) — no new executors till its merge`,
    );
    expect(lines.at(-1)).toStartWith(
      `Next: each bug on red main above — ${EXECUTOR_AGENT} now, past the batch: the indented line is its whole prompt (--main: its PR goes into main with the full CI, into ${name} its merge would wait for the release); ` +
        `the release of ${name} — PR ${pull(301)} — waits for its close: pr premerge refuses the release while main is red; no other new executors till its merge, its steps — `,
    );
    // задание с --main из строки очереди: мимо пачки — по багу на красный main, а не по слову владельца
    const assignment = task(
      f,
      ["queue", "--assignment", String(bug), "--main"],
      REPO,
      { ...inSession(config), cwd: work, run: noActuals },
    ).out.split("\n");
    expect(assignment[0]).toContain(
      "ветка от свежего origin/main, код и тесты, PR, зелёный CI, `pr premerge`, мерж, деплой, актуализация эпика",
    );
    expect(assignment[1]).toBe(
      `- задача — баг на красный main и идёт мимо пачки диспетчера \`${name}\`: выпуск пачки ждёт её закрытия (\`pr premerge\` не вливает выпуск на красном main), а мерж в пачку ждал бы выпуска — ` +
        `ветка задачи от свежего origin/main, а не от пачки, PR в ветку по умолчанию (не \`--base ${name}\`) с полным CI, деплой, актуализация эпика и \`task close\` — твои, как в проекте без пачек;`,
    );
    // выдан — в работе мимо пачки: шаг диспетчера — снова шаги выпуска, второго исполнителя бага нет
    const after = queue();
    expect(after.filter((l) => l.startsWith("+ #"))).toEqual([]);
    expect(after).toContain(
      `= #${bug} «main красный: чек deps» — handed out to an executor of this session, past the batch ${name} (--main): its PR goes into main with the full CI — the release PR #301 waits for its close`,
    );
    expect(after.at(-1)).toStartWith(
      `Next: the release of ${name} is open — PR ${pull(301)}: no new executors till its merge, `,
    );
  });

  it("диспетчер продолжает — открытые PR задач в ветку пачки до её удаления уходят на новую ветку пачки", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    const live = subtaskOf45(f, "Живой исполнитель");
    f.status(live, "В работе");
    f.prs[301] = { ...batchPr(live, `feat/${live}-live`, name), merged: false };
    expect(release(f, work, config).code).toBe(0);
    // выпуск влит, GitHub закрыл его задачи по «Closes»; у диспетчера — следующая задача: очередь заводит новую пачку,
    // а выпущенная остаётся, пока в неё открыт PR живого исполнителя
    Object.assign(f.prs[302]!, { merged: true, state: "MERGED" });
    f.closed(47);
    subtaskOf45(f, "Следующая задача");
    const next = `batch/${day()}-2`;
    const q = queueIn(f, work, config);
    expect(q.out).toContain(
      `○ batch branch ${name} kept: released by PR #302, open PR #301 into it — its executor moves it to the next batch or main first (pr premerge says where)`,
    );
    expect(q.out).toContain(
      `+ batch branch ${next} from origin/main (${git(work, "rev-parse", "--short=7", "origin/main")}) pushed — ${name} is released by PR #302: the executors branch from it and merge into it`,
    );
    expect(readFileSync(marker(config), "utf8")).toEndWith(
      `\nbatch ${REPO} ${next}\n`,
    );
    // task close задачи выпуска ветку пачки с открытым PR в неё не удаляет; актуализация эпика #47 — у выпуска, её отчёт есть
    f.comments[45] = [
      {
        body: "Актуализация после #47, итог: блок актуален",
        url: "https://github.com/miroshnik/elves/issues/45#issuecomment-47",
      },
    ];
    const close = task(f, ["close", "47"], REPO, { run: noActuals, cwd: work });
    expect(close.code).toBe(0);
    expect(close.out).toContain(
      `○ batch branch ${name} kept: open PR #301 into it — its executor moves it to the next batch or main first (pr premerge says where); then the dispatcher's task queue deletes the branch`,
    );
    expect(remoteBatches(work).sort()).toEqual([name, next]);
    // pr premerge исполнителя переводит его PR в новую пачку диспетчера
    const moved = premergeIn(f, work, config, 301);
    expect(moved.code).toBe(1);
    expect(moved.out).toBe(
      `❌ don't merge: ${name} is released by PR #302 — the PR moves to ${next}: gh pr edit 301 --base ${next}, then git fetch origin ${next}, git rebase origin/${next} (the batch's commits are in it already — the rebase drops them), git push --force-with-lease, pr premerge 301 again; in the batch ${next} the task waits for its release, as before: no CI wait, no deploy wait, no epic refresh and no task close`,
    );
    // PR переведён — следующая очередь удаляет выпущенную ветку
    f.prs[301]!.base = next;
    expect(queueIn(f, work, config).out).toContain(
      `+ batch branch ${name} deleted: released by PR #302, no open PR into it`,
    );
    expect(remoteBatches(work)).toEqual([next]);
  });

  /**
   * Круг с другого входа (#889, после #886): баг на красный main выдан в пачку, пока выпуска не было, а выпуск открылся,
   * пока его исполнитель работал. PR бага в пачку ждал выпуска, а выпуск — закрытия бага: «Closes» выпуска его не
   * называет, и влить его в пачку выпуск не может.
   */
  it("PR бага на красный main в пачку при открытом выпуске уходит в main, а не ждёт выпуска", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    // main покраснел, пока пачка собиралась: баг выдан исполнителю пачки, его PR — в пачку
    f.mainChecks = { deploy: "FAILURE" };
    const bug = subtaskOf45(f, "Красный деплой");
    f.issue(bug).title = "main красный: чек deploy";
    const assignment = () =>
      task(f, ["queue", "--assignment", String(bug)], REPO, {
        ...inSession(config),
        cwd: work,
        run: noActuals,
      }).out.split("\n");
    expect(assignment()[0]).toContain(`ветка от свежего origin/${name}`);
    f.status(bug, "В работе");
    f.prs[301] = {
      ...batchPr(bug, `exec/fix/${bug}-deploy`, name),
      merged: false,
    };
    // выпуск открылся, пока исполнитель бага работал
    expect(release(f, work, config).code).toBe(0);
    const moved = premergeIn(f, work, config, 301);
    expect(moved.code).toBe(1);
    expect(moved.out.split("\n")).toEqual([
      `+ #${bug}: the hand-out goes past the batch ${name} now (@main) — task finish, a restart and task queue lead it into main, not as a task of the release`,
      `❌ don't merge: ${name} is being released — PR #302 into main, and PR #301 closes bug #${bug} «main красный: чек deploy» on red main, whose close the release waits for: held, the bug would wait for the release — ` +
        `the PR moves to main: gh pr edit 301 --base main, then git fetch origin main, git rebase --onto origin/main origin/${name} (only the task's commits: the batch's go with its release), git push --force-with-lease, ` +
        `ci-wait, pr premerge 301 again; into main the task leaves the batch: the full CI, after the merge — the deploy wait (bash ${path.resolve(import.meta.dir, "../../../skills/ci-wait/scripts/ci-wait.sh")} merged 301), the epic refresh and task close ${bug}, as outside a batch`,
    ]);
    // worktree исполнителя — как его называет git: путь без симлинков
    const top = realpathSync(work);
    expect(readFileSync(`${marker(config)}.tasks`, "utf8")).toBe(
      `${REPO}#${bug} ${top}\n${REPO}#${bug} ${top} @main\n`,
    );
    // помечено один раз: premerge снова — без второй строки
    premergeIn(f, work, config, 301);
    expect(
      readFileSync(`${marker(config)}.tasks`, "utf8")
        .split("\n")
        .filter((l) => l.endsWith("@main")),
    ).toHaveLength(1);
    // перезапуск исполнителя — мимо пачки, как с --main; очередь — «мимо пачки»: выпуск ждёт закрытия бага, а не его мержа в пачку
    expect(assignment()[1]).toStartWith(
      `- задача — баг на красный main и идёт мимо пачки диспетчера \`${name}\``,
    );
    f.prs[301]!.base = "main";
    expect(headLines(queueIn(f, work, config).out)).toContain(
      `= #${bug} «main красный: чек deploy» — «В работе», open PR ${pull(301)}, past the batch ${name} (--main): its PR goes into main with the full CI — the release PR #302 waits for its close`,
    );
  });

  it("после мержа выпуска и деплоя task close закрывает каждую задачу пачки, ветка пачки и ветки её задач удаляются", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    mergeIntoBatch(work, name, "fix/49-y", "fix.txt", "fix(github): поправка");
    f.prs[300] = batchPr(47, "feat/47-export", name);
    f.prs[301] = batchPr(49, "fix/49-y", name);
    expect(release(f, work, config).code).toBe(0);
    Object.assign(f.prs[302]!, { merged: true, state: "MERGED" });
    f.closed(47);
    f.closed(49);
    // в группе осталась задача, которой ещё рано: эпик открыт, раздавать нечего
    const blocked = subtaskOf45(f, "Ждёт блокера", "--blocked-by", "42");
    f.comments[45] = [
      {
        body: "Актуализация после #47, итог: блок актуален",
        url: "https://github.com/miroshnik/elves/issues/45#issuecomment-47",
      },
    ];
    const first = task(f, ["close", "47"], REPO, { run: noActuals, cwd: work });
    expect(first.code).toBe(0);
    expect(first.out).toContain(`+ remote branch ${name} deleted`);
    expect(first.out).toContain("+ local branch feat/47-export deleted");
    expect(first.out).toContain("+ remote branch feat/47-export deleted");
    const second = task(f, ["close", "49"], REPO, {
      run: noActuals,
      cwd: work,
    });
    expect(second.code).toBe(0);
    expect(second.out).toContain(`○ remote branch ${name} is already gone`);
    expect(second.out).toContain("+ remote branch fix/49-y deleted");
    // задачи закрыл GitHub по «Closes» выпуска — close ставит «Готово» и факт
    expect(byOp(f, "CloseIssue").map((m) => m.issueId)).not.toContain(
      f.issue(47).id,
    );
    expect(byOp(f, "CloseIssue").map((m) => m.issueId)).not.toContain(
      f.issue(49).id,
    );
    expect(statusSet(f)).toContainEqual([47, "Готово"]);
    expect(statusSet(f)).toContainEqual([49, "Готово"]);
    expect(remoteBatches(work)).toEqual([]);
    expect(
      git(work, "ls-remote", "--heads", "origin", "feat/47-export", "fix/49-y"),
    ).toBe("");
    // диспетчеру раздавать нечего — пустой новой пачки на origin он не оставляет
    const q = queueIn(f, work, config);
    expect(headLines(q.out)).toContain(
      `○ #${blocked} «GitHub · Ждёт блокера» — blocked by #42`,
    );
    expect(q.out).toContain(NO_NEW_BATCH);
    expect(remoteBatches(work)).toEqual([]);
    expect(readFileSync(marker(config), "utf8")).not.toContain("\nbatch ");
  });

  /**
   * Актуализация эпика — у выпуска, а не у каждого мержа в пачку (#676): исполнитель пачки её не зовёт. Выпуск выкатил
   * задачи нескольких эпиков — по одной актуализации на эпик: её задание называет задачи эпика и их PR в пачку (PR
   * выпуска несёт файлы всей пачки), один отчёт на эпике закрывает каждую из них.
   */
  it("batch release после мержа выпуска — одна актуализация на эпик задач пачки, затем task close каждой задачи", () => {
    const { work, f, config, name } = started();
    // задачи пачки: #47 и третья — эпика #45, #49 — без эпика; в эпике остаётся открытая задача — актуализировать есть что
    const third = subtaskOf45(f, "Третья задача пачки");
    const waiting = subtaskOf45(f, "Ждёт следующей пачки");
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    mergeIntoBatch(work, name, "fix/49-y", "fix.txt", "fix(github): поправка");
    mergeIntoBatch(
      work,
      name,
      `feat/${third}-third`,
      "third.txt",
      "feat(github): третья",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    f.prs[301] = batchPr(49, "fix/49-y", name);
    f.prs[302] = batchPr(third, `feat/${third}-third`, name);
    expect(release(f, work, config).code).toBe(0);
    Object.assign(f.prs[303]!, { merged: true, state: "MERGED" });
    for (const n of [47, 49, third]) f.closed(n);
    // шаги после мержа: ожидание деплоя и в том же ходе — одна команда актуализации на все задачи выпуска, затем task close
    const next = release(f, work, config).out.split("\n").at(-1)!;
    expect(next).toMatch(
      new RegExp(
        `in the same turn — the epic refresh, one per epic of the batch's tasks: bun --no-env-file \\S+github\\.ts epic refresh 47 49 ${third} — it groups them by epic`,
      ),
    );
    expect(next.indexOf("epic refresh")).toBeLessThan(
      next.indexOf("task close 47"),
    );
    // актуализация группирует по эпикам: эпик #45 — один субагент на #47 и третью, у #49 эпика нет
    const r = epicRefresh(f, ["47", "49", String(third)], REPO);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines.filter((l) => l.startsWith("Next: a subagent"))).toHaveLength(
      1,
    );
    expect(lines).toContain(
      `Задача #47, #${third} (эпик #45): актуализация блока после мержа — открытые задачи эпика привести в соответствие с выкаченным.`,
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        ` epic refresh 47 ${third} --assignment --repo ${REPO}\``,
      ),
    );
    expect(lines).toContain(
      "○ refresh not needed: #49 has no epic. Next: task close 49 — after the deploy, where the merge deploys.",
    );
    // задание: что выкатила каждая задача — её PR в пачку, а не PR выпуска; одна строка отчёта на обе
    const assignment = epicRefresh(
      f,
      ["47", String(third), "--assignment"],
      REPO,
    ).out;
    expect(assignment).toContain(
      `Выкачено: #47 «${f.issue(47).title}», PR #300, дифф — \`git log -p -E --grep '#47([^0-9]|$)' origin/main\`; #${third} «${f.issue(third).title}», PR #302, дифф — \`git log -p -E --grep '#${third}([^0-9]|$)' origin/main\`.`,
    );
    expect(assignment).not.toContain("PR #303");
    expect(assignment).toContain(
      `### #${waiting} «GitHub · Ждёт следующей пачки»`,
    );
    expect(assignment).toContain(
      `комментарием к эпику #45 — «Актуализация после #47, #${third}, итог: …»`,
    );
    expect(assignment).toContain(
      `По нему \`task close 47\`, \`task close ${third}\` видит, что актуализация закончена`,
    );
    expect(epicRefresh(f, ["47", "49", "--assignment"], REPO).err).toBe(
      "error: --assignment — the tasks of one epic, as its refresh prompt names them: #47 — epic #45; #49 — no epic",
    );
    // до отчёта task close отказывает — по эпику: называет задачи эпика из выпуска и их актуализацию
    const early = task(f, ["close", String(third)], REPO, {
      run: noActuals,
      cwd: work,
    });
    expect(early.code).toBe(2);
    expect(early.err).toStartWith(
      `error: #${third} is too early to close: the epic refresh hasn't reported — epic #45 has open tasks besides #47, #${third} (1), and no comment «Актуализация после #47, #${third}, итог: …» on it. ` +
        `The release PR #303 shipped #47, #${third} of the epic — one refresh for them. The refresh subagent is at work — `,
    );
    expect(early.err).toContain(
      `it wasn't launched — epic refresh 47 ${third} and the subagent with its prompt;`,
    );
    expect(byOp(f, "CloseIssue")).toEqual([]);
    // один отчёт на эпике — task close каждой задачи эпика его принимает
    f.comments[45] = [
      {
        body: `Актуализация после #47, #${third}, итог: блок актуален`,
        url: "https://github.com/miroshnik/elves/issues/45#issuecomment-676",
      },
    ];
    for (const n of [47, third, 49])
      expect(
        task(f, ["close", String(n)], REPO, { run: noActuals, cwd: work }).code,
      ).toBe(0);
    expect(statusSet(f)).toEqual(
      expect.arrayContaining([
        [47, "Готово"],
        [third, "Готово"],
        [49, "Готово"],
      ]),
    );
  });

  /**
   * Запасной путь (#819): «Closes» задачи не попал в тело выпуска — PR починки с ним влит в пачку после открытия выпуска,
   * а выпуск влит без повторного batch release. GitHub задачу не закрыл, а task close отказывал: «PR влит в ветку пачки,
   * не в main» — задачу закрывали руками, факт — «недоступен».
   */
  it("`task close` задачи из уже выпущенной пачки закрывает её, а не отказывает", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    expect(release(f, work, config).code).toBe(0);
    const second = subtaskOf45(f, "Задача из починки");
    mergeIntoBatch(
      work,
      name,
      "fix/47-red-release",
      "export-fix.txt",
      "fix(github): починка экспорта\n\nRefs #47",
    );
    f.prs[302] = {
      files: [],
      closes: [],
      body: `Refs #47\nCloses #${second}`,
      head: "fix/47-red-release",
      base: name,
      model: null,
      merged: true,
      state: "MERGED",
    };
    Object.assign(f.prs[301]!, { merged: true, state: "MERGED" });
    f.closed(47);
    // шаги после мержа выпуска — и по задачам, влитым в пачку мимо его «Closes»
    const next = release(f, work, config).out.split("\n").at(-1)!;
    expect(next).toMatch(
      new RegExp(
        `the epic refresh, one per epic of the batch's tasks: bun --no-env-file \\S+github\\.ts epic refresh 47 ${second} — `,
      ),
    );
    expect(next).toMatch(
      new RegExp(
        `task close 47; bun --no-env-file \\S+github\\.ts task close ${second} — `,
      ),
    );
    f.comments[45] = [
      {
        body: `Актуализация после #47, #${second}, итог: блок актуален`,
        url: "https://github.com/miroshnik/elves/issues/45#issuecomment-819",
      },
    ];
    const close = task(f, ["close", String(second)], REPO, {
      run: noActuals,
      cwd: work,
    });
    expect(close.err).toBe("");
    expect(close.code).toBe(0);
    const lines = close.out.split("\n");
    expect(lines).toContain(
      `+ #${second} closed by PR #301 (the release of ${name}, PR #302 merged into it): GitHub didn't link the PR to the task`,
    );
    expect(byOp(f, "AddComment")).toContainEqual({
      subjectId: f.issue(second).id,
      body: "Закрыта по PR #301: GitHub не связал PR с задачей",
    });
    expect(byOp(f, "CloseIssue").map((m) => m.issueId)).toContain(
      f.issue(second).id,
    );
    expect(statusSet(f)).toContainEqual([second, "Готово"]);
    // работа шла в сессии исполнителя #47 — task close называет, у какой задачи факт
    expect(lines).toContain(
      `○ #${second} was done in PR #302 on the branch of #47 (fix/47-red-release): the work went in #47's session — an actual unavailable above is in #47's`,
    );
    // выпуска нет — отказ, как раньше: задача закрывается выпуском пачки
    const early = started();
    const third = subtaskOf45(early.f, "Ещё в пачке");
    early.f.prs[300] = batchPr(third, `feat/${third}-z`, early.name);
    const refused = task(early.f, ["close", String(third)], REPO, {
      run: noActuals,
      cwd: early.work,
    });
    expect(refused.code).toBe(2);
    expect(refused.err).toStartWith(
      `error: #${third} is too early to close: PR #300 merged into ${early.name}, not into main — the task closes with the batch's release`,
    );
  });
});

/**
 * Группа диспетчера (#698): в пилоте пачки владелец выбрал пять задач и запретил брать новые, а очередь по эпику этого
 * не знала — после выпуска она завела бы новую пачку из любых готовых задач, и диспетчер остановился, только не
 * запуская её; worktree исполнителей пачки ждали следующего запуска очереди, которого не было.
 */
/**
 * Метки решений задач пачки (#733): в пачке четыре исполнителя влили PR без `pr labels`, диспетчер заметил это после
 * выпуска. Шаг не зависит от памяти исполнителя: `pr premerge` не вливает PR без меток решений, которые он меняет, а
 * выпуск сверяет метки задач пачки с файлами их PR и ставит недостающие до PR выпуска.
 */
describe("PR в пачку вливается только с метками решений, выпуск ставит недостающие", () => {
  const EXPORT_TEST = "tests/capabilities/export/export.test.ts";

  it("PR задачи в пачку меняет файл решения без pr labels — pr premerge отказывает с кодом 1 и называет команду pr labels", () => {
    const { work, f, config, name } = started();
    f.prs[300] = {
      ...batchPr(47, "feat/47-export", name),
      merged: false,
      files: [EXPORT_TEST],
    };
    const held = premergeIn(f, work, config, 300);
    expect(held.code).toBe(1);
    expect(held.out).toMatch(
      /^❌ don't merge: PR #300 changes decisions without their labels — #47: export; epic #45: export: bun --no-env-file \S+github\.ts pr labels 300, then pr premerge 300 again$/,
    );
    expect(prLabels(f, 300).code).toBe(0);
    expect(issueLabels(f, 47)).toContain("export");
    expect(premergeIn(f, work, config, 300).out).not.toContain(
      "without their labels",
    );
  });

  it("batch release: у задачи пачки нет метки решения, которое менял её PR, — метка ставится задаче и эпику, строка +", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    mergeIntoBatch(work, name, "fix/49-y", "fix.txt", "fix(github): поправка");
    f.prs[300] = {
      ...batchPr(47, "feat/47-export", name),
      files: [EXPORT_TEST],
    };
    f.prs[301] = batchPr(49, "fix/49-y", name);
    const r = release(f, work, config);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines).toContain("+ #47: export");
    expect(lines).toContain("+ epic #45: export");
    expect(issueLabels(f, 47)).toContain("export");
    expect(issueLabels(f, 49)).not.toContain("export");
    // метки — до PR выпуска
    expect(lines.indexOf("+ #47: export")).toBeLessThan(
      lines.findIndex((l) => l.startsWith("+ the release PR")),
    );
    // метки уже стоят — выпуск их не трогает
    const again = started();
    mergeIntoBatch(
      again.work,
      again.name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    again.f.prs[300] = {
      ...batchPr(47, "feat/47-export", again.name),
      files: [EXPORT_TEST],
    };
    expect(prLabels(again.f, 300).code).toBe(0);
    const before = again.f.mutations.length;
    const quiet = release(again.f, again.work, again.config);
    expect(quiet.out.split("\n").filter((l) => /^\+ (#|epic)/.test(l))).toEqual(
      [],
    );
    expect(again.f.mutations.length).toBe(before);
  });
});

describe("Группа диспетчера — пачки только из выбранных задач", () => {
  /** Проект с пачками и группа из двух задач эпика; третья задача эпика готова, но вне группы. */
  function grouped() {
    const work = batchProjectDir(true);
    const f = new FakeGitHub(REC);
    const config = scratch();
    const a = subtaskOf45(f, "Первая группы");
    const b = subtaskOf45(f, "Вторая группы");
    const outside = subtaskOf45(f, "Вне группы");
    const queue = () =>
      task(f, ["queue", "--tasks", `${a},${b}`], REPO, {
        ...inSession(config),
        cwd: work,
        run: noActuals,
      });
    /** Задача влита в пачку, выпуск влит в main: GitHub закрыл задачу по «Closes». */
    const shipped = (n: number, batch: string, pr: number) => {
      mergeIntoBatch(
        work,
        batch,
        `feat/${n}-x`,
        `${n}.txt`,
        `feat(github): #${n}`,
      );
      f.prs[pr] = batchPr(n, `feat/${n}-x`, batch);
      expect(release(f, work, config).code).toBe(0);
      Object.assign(f.prs[pr + 1]!, { merged: true, state: "MERGED" });
      f.closed(n);
    };
    return { work, f, config, a, b, outside, queue, shipped };
  }

  it("task queue с группой задач раздаёт только её и после выпуска новую пачку заводит только из её оставшихся задач", () => {
    const { config, f, a, b, outside, queue, shipped } = grouped();
    const first = queue();
    expect(first.code).toBe(0);
    const lines = headLines(first.out);
    expect(lines).toContain(
      `Queue ${REPO} (tasks #${a}, #${b}): ready 2, «В работе» 0, not ready 0`,
    );
    expect(lines.filter((l) => l.startsWith("+ #"))).toEqual([
      `+ #${a} «GitHub · Первая группы»`,
      `+ #${b} «GitHub · Вторая группы»`,
    ]);
    expect(first.out).not.toContain(`#${outside} `);
    // группа — в команде очереди маркера: её перечитывает каждый запуск и task resume
    expect(readFileSync(marker(config), "utf8").split("\n")[0]).toMatch(
      new RegExp(` task queue --tasks ${a},${b} --repo ${REPO}$`),
    );
    // первая задача выпущена — новая пачка только из второй, задача вне группы в неё не идёт
    shipped(a, `batch/${day()}-1`, 300);
    const next = queue();
    expect(
      headLines(next.out).filter((l) =>
        l.startsWith("+ batch branch batch/"),
      )[1],
    ).toStartWith(`+ batch branch batch/${day()}-2 from origin/main`);
    expect(headLines(next.out).filter((l) => l.startsWith("+ #"))).toEqual([
      `+ #${b} «GitHub · Вторая группы»`,
    ]);
    expect(next.out).not.toContain(`#${outside} `);
    expect(f.issue(outside).state).toBe("OPEN");
  });

  it("группа пуста после выпуска — последняя строка без новой пачки", () => {
    const { work, a, b, outside, queue, shipped } = grouped();
    queue();
    shipped(a, `batch/${day()}-1`, 300);
    queue();
    shipped(b, `batch/${day()}-2`, 302);
    const r = queue();
    expect(r.code).toBe(0);
    expect(r.out).toContain(NO_NEW_BATCH);
    expect(r.out).not.toContain(`#${outside} `);
    expect(r.out.split("\n").at(-1)).toContain(
      `The group (tasks #${a}, #${b}) has nothing left — no new batch: a task outside it joins only by the owner's word, task queue --tasks with it.`,
    );
    expect(remoteBatches(work).filter((b) => b === `batch/${day()}-3`)).toEqual(
      [],
    );
  });

  /**
   * Наблюдалось на настоящем диспетчере (#787): очередь группы после выпуска убрала строку пачки из маркера, поэтому
   * следующая очередь — по эпику, в той же сессии — не нашла пачку и завела новую, хотя раздавать ей было нечего.
   */
  it("После выпуска очередь группы, затем очередь эпика без готовых задач не создают ветку пачки на origin", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    expect(release(f, work, config).code).toBe(0);
    Object.assign(f.prs[301]!, { merged: true, state: "MERGED" });
    f.closed(47);
    const blocked = subtaskOf45(f, "Ждёт блокера", "--blocked-by", "42");
    const closed = task(f, ["queue", "--tasks", "47"], REPO, {
      ...inSession(config),
      cwd: work,
      run: noActuals,
    });
    expect(closed.code).toBe(0);
    expect(closed.out).toContain(
      `+ batch branch ${name} deleted: released by PR #301, no open PR into it`,
    );
    expect(closed.out).toContain(NO_NEW_BATCH);
    expect(readFileSync(marker(config), "utf8")).not.toContain("\nbatch ");
    const epic = queueIn(f, work, config);
    expect(epic.code).toBe(0);
    expect(headLines(epic.out)).toContain(
      `○ #${blocked} «GitHub · Ждёт блокера» — blocked by #42`,
    );
    expect(epic.out).toContain("ready 0");
    expect(epic.out).toContain(NO_NEW_BATCH);
    expect(remoteBatches(work)).toEqual([]);
    expect(readFileSync(marker(config), "utf8")).not.toContain("\nbatch ");
  });

  // без перегиба: группа задаётся либо эпиком, либо списком
  it("--tasks и --epic вместе — отказ", () => {
    const r = task(
      new FakeGitHub(REC),
      ["queue", "--tasks", "47", "--epic", "45"],
      REPO,
      { ...inSession(scratch()), cwd: scratch(), run: noActuals },
    );
    expect(r.code).toBe(2);
    expect(r.err).toBe(
      "error: --epic or --tasks, not both: the group is the epic's open tasks or the ones named",
    );
  });

  it("выпуск убирает worktree и ветки исполнителей пачки", () => {
    const { work, f, config, name } = started();
    const AUTHOR = [
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "-c",
      "commit.gpgsign=false",
    ];
    /** Исполнитель пачки: worktree агента на ветке задачи от пачки, выдача в сессии диспетчера. */
    const executor = (n: number, id: string) => {
      const dir = path.join(
        realpathSync(work),
        ".claude/worktrees",
        `agent-${id}`,
      );
      git(work, "fetch", "-q", "origin");
      git(
        work,
        "worktree",
        "add",
        "-q",
        "-b",
        `feat/${n}-x`,
        dir,
        `origin/${name}`,
      );
      expect(
        task(f, ["queue", "--assignment", String(n)], REPO, {
          ...inSession(config),
          cwd: dir,
          run: noActuals,
        }).code,
      ).toBe(0);
      return dir;
    };
    const done = executor(47, "a1");
    writeTree(done, { "export.txt": "export\n" });
    git(done, "add", "-A");
    git(done, ...AUTHOR, "commit", "-q", "-m", "feat(github): экспорт");
    git(
      done,
      "push",
      "-q",
      "origin",
      `HEAD:refs/heads/${name}`,
      "HEAD:refs/heads/feat/47-x",
    );
    f.prs[300] = batchPr(47, "feat/47-x", name);
    // живой исполнитель: задача открыта, его worktree выпуск не трогает
    const live = subtaskOf45(f, "Живой исполнитель");
    const alive = executor(live, "a2");
    expect(release(f, work, config).code).toBe(0);
    // GitHub влил выпуск rebase-мержем и закрыл задачу по «Closes»
    git(work, "fetch", "-q", "origin");
    git(
      work,
      "push",
      "-q",
      "origin",
      `refs/remotes/origin/${name}:refs/heads/main`,
    );
    Object.assign(f.prs[301]!, { merged: true, state: "MERGED" });
    f.closed(47);
    const r = release(f, work, config);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines).toContain(
      `+ worktree ${done} removed with branch feat/47-x: clean, nothing outside origin/main`,
    );
    expect(lines.at(-1)).toStartWith("Next: where the merge deploys");
    const worktrees = git(work, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .map((l) => l.slice("worktree ".length));
    expect(worktrees.sort()).toEqual([realpathSync(work), alive].sort());
    expect(git(work, "branch", "--list", "feat/47-x")).toBe("");
    expect(
      git(
        work,
        "branch",
        "--list",
        `feat/${live}-x`,
        "--format=%(refname:short)",
      ),
    ).toBe(`feat/${live}-x`);
  });
});

/**
 * Красный выпуск (#650, вопрос 3 эпика #645): полный набор впервые идёт на выпуске, и его красный называет виновную
 * задачу — по меткам решений упавших тестов, иначе бисектом по границам задач на машине; чинит её она же — PR в ветку
 * пачки с «Refs #N» после проверок перед коммитом, без CI, затем полный прогон выпуска заново на том же PR, без revert'а. Остальные задачи
 * пачки ждут выпуска. git — настоящий во временном репозитории; чеки выпуска и лог его упавшей джобы — фейка GitHub.
 */
describe("Красный выпуск чинится в пачке", () => {
  const EXPORT_TEST = "tests/capabilities/export/export.test.ts";
  /** Лог упавшей джобы, как его пишет bun test в Actions: время у каждой строки, заголовок файла, строка падения без пути. */
  const bunLog = (file: string) =>
    [
      `${file}:`,
      "(pass) экспорт > пустой список [0.10ms]",
      "(fail) экспорт > выгружает задачи [1.00ms]",
      "",
      " 1 pass",
      " 1 fail",
    ]
      .map((l) => `2026-10-22T10:00:00.1234567Z ${l}`)
      .join("\n");
  /** Задачи пачки по умолчанию: #47 меняет решение export, #49 — другое. */
  const TASKS: [number, string, string][] = [
    [47, "feat/47-export", "export.txt"],
    [49, "fix/49-y", "fix.txt"],
  ];
  /**
   * Выпуск пачки: задачи влиты в неё коммитами с «Refs #N» (PR — с 300-го, решение каждого — export у файла export.txt,
   * иначе своё), выпуск — следующим PR, его чек tests красный: упал тест решения export. `labels` — метки задачам ставит
   * pr labels их PR в пачку; без них PR задач решений не меняют (только свой файл): недостающие метки решений выпуск
   * ставит сам (#733); `files` — проект в main до пачки.
   */
  function redRelease(
    o: {
      labels?: boolean;
      files?: Record<string, string>;
      tasks?: [number, string, string][];
      prFiles?: string[][];
      failed?: string;
    } = {},
  ) {
    const s = started(o.files);
    const tasks = o.tasks ?? TASKS;
    tasks.forEach(([n, branch, file], k) => {
      mergeIntoBatch(
        s.work,
        s.name,
        branch,
        file,
        `feat(github): задача ${n}\n\nRefs #${n}`,
      );
      s.f.prs[300 + k] = {
        ...batchPr(n, branch, s.name),
        files:
          o.prFiles?.[k] ??
          (o.labels
            ? [
                file === "export.txt"
                  ? EXPORT_TEST
                  : `tests/capabilities/t${n}/t${n}.test.ts`,
              ]
            : [file]),
      };
    });
    if (o.labels)
      tasks.forEach((_, k) => expect(prLabels(s.f, 300 + k).code).toBe(0));
    expect(release(s.f, s.work, s.config).code).toBe(0);
    const pr = 300 + tasks.length;
    Object.assign(s.f.prs[pr]!, {
      checks: { tests: "FAILURE" },
      logs: { tests: bunLog(o.failed ?? EXPORT_TEST) },
    });
    return { ...s, pr };
  }

  it("упавший тест решения с меткой одной задачи пачки называет её виновной", () => {
    const { work, f, config, name, pr } = redRelease({ labels: true });
    // метки задачам — от их PR в пачку; PR выпуска их не ставит: каждой задаче достались бы метки всей пачки
    expect(issueLabels(f, 47)).toContain("export");
    expect(issueLabels(f, 49)).not.toContain("export");
    const before = f.mutations.length;
    const labels = prLabels(f, pr);
    expect(labels.code).toBe(0);
    expect(labels.out).toBe(
      `○ PR #${pr} is the release of the batch ${name}: its tasks got their decision labels from their PRs into the batch — ` +
        "the release's diff would give each task the whole batch's, and a red release names its guilty task by them: no labels",
    );
    expect(f.mutations.length).toBe(before);
    const r = release(f, work, config);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toBe(
      `! the release PR ${pull(pr)} of ${name} is red: tests`,
    );
    expect(lines).toContain(`○ the failed checks' logs name ${EXPORT_TEST}`);
    expect(lines).toContain(
      `guilty: #47 «${f.issue(47).title}» — the label export — the failed files' decision export`,
    );
    // ни бисекта, ни второго PR выпуска
    expect(lines.filter((l) => l.startsWith("bisect"))).toEqual([]);
    expect(posted(f)).toHaveLength(1);
  });

  it("batch release называет виноватую задачу по логу job, в котором есть escape-последовательности терминала", () => {
    const { work, f, config, pr } = redRelease({ labels: true });
    // bun в Actions красит строки и стирает строку прогресса (CSI K), ссылки на файлы — OSC 8: gh без флага такой лог не печатает
    const esc = "\u001b";
    f.prs[pr]!.logs = {
      tests: [
        `${esc}[2K${esc}[1m${esc}]8;;file://${EXPORT_TEST}${esc}\\${EXPORT_TEST}${esc}]8;;${esc}\\:${esc}[0m`,
        `${esc}[32m(pass)${esc}[0m экспорт > пустой список ${esc}[2m[0.10ms]${esc}[0m`,
        `${esc}[31m(fail)${esc}[0m экспорт > выгружает задачи ${esc}[2m[1.00ms]${esc}[0m`,
        "",
        ` ${esc}[32m1 pass${esc}[0m`,
        ` ${esc}[31m1 fail${esc}[0m`,
      ]
        .map((l) => `2026-10-22T10:00:00.1234567Z ${l}`)
        .join("\n"),
    };
    const lines = release(f, work, config).out.split("\n");
    expect(lines.filter((l) => l.startsWith("○ the log of"))).toEqual([]);
    expect(lines).toContain(`○ the failed checks' logs name ${EXPORT_TEST}`);
    expect(lines).toContain(
      `guilty: #47 «${f.issue(47).title}» — the label export — the failed files' decision export`,
    );
  });

  /** Тема export с разделами (#689): метка — у темы, раздел своей не имеет; упал тест раздела csv. */
  const CSV_TEST = "tests/capabilities/export/csv.test.ts";

  it("batch release: из двух задач с лейблом темы упавшего теста виновна та, чей PR менял файлы его раздела", () => {
    // обе задачи меняют тему export — обе с её меткой; раздел csv — только #49
    const { work, f, config } = redRelease({
      labels: true,
      failed: CSV_TEST,
      prFiles: [
        ["tests/capabilities/export/json.test.ts"],
        ["tests/capabilities/export/csv.md", CSV_TEST],
      ],
    });
    expect(issueLabels(f, 47)).toContain("export");
    expect(issueLabels(f, 49)).toContain("export");
    const lines = release(f, work, config).out.split("\n");
    expect(lines).toContain(
      `guilty: #49 «${f.issue(49).title}» — the label export — the failed files' decision export; of #47, #49 only its PR #301 into the batch changed the section's files tests/capabilities/export/csv.*`,
    );
    expect(
      lines.filter((l) => l.startsWith("bisect") || l.startsWith("! bisect")),
    ).toEqual([]);
  });

  it("batch release: файлы раздела не меняла ни одна задача — бисект по границам задач, как сейчас", () => {
    const { work, f, config } = redRelease({
      labels: true,
      failed: CSV_TEST,
      prFiles: [
        ["tests/capabilities/export/json.test.ts"],
        ["tests/capabilities/export/export.md"],
      ],
    });
    const lines = release(f, work, config).out.split("\n");
    expect(lines).toContain(
      "○ the section's files tests/capabilities/export/csv.* — no PR into the batch of #47, #49 changed them",
    );
    expect(lines).toContain(
      "○ the failed files' decision export — the labels of #47, #49: not one task — no guilty task by the labels",
    );
    expect(lines).toContainEqual(
      expect.stringMatching(
        /^bisect: \S+ over origin\/main \([0-9a-f]{7}\) — 2 task blocks: #47 \(1 commit\), #49 \(1 commit\)$/,
      ),
    );
    expect(lines.filter((l) => l.startsWith("guilty"))).toEqual([]);
  });

  it("без однозначной метки бисект по границам задач называет первую красную", () => {
    // проект: test — проверка, которую ломает broken.txt; её ломает #49, средняя из трёх задач пачки
    const files = {
      "package.json":
        JSON.stringify({
          name: "x",
          private: true,
          scripts: { test: "sh check.sh" },
        }) + "\n",
      "bun.lock": "{}\n",
      "check.sh":
        '[ ! -e broken.txt ] || { echo "(fail) экспорт > выгружает задачи" >&2; exit 1; }\n',
      [EXPORT_TEST]: "// экспорт\n",
    };
    const tasks: [number, string, string][] = [
      [47, "feat/47-export", "export.txt"],
      [49, "fix/49-y", "broken.txt"],
      [42, "feat/42-z", "other.txt"],
    ];
    const { work, f, config, name, pr } = redRelease({ files, tasks });
    /** Процессы: git — настоящий, установка — подменена, скрипт проекта — настоящий sh в worktree бисекта; прогоны — в `runs`. */
    const runs: string[] = [];
    const run = githubOrigin((cmd: string, args: string[], cwd?: string) => {
      if (cmd === "bun" && args[0] === "install")
        return { status: 0, stdout: "", stderr: "" };
      if (cmd === "bun" && args[0] === "run") {
        runs.push(
          `${git(cwd!, "log", "-1", "--format=%s")}: ${args.slice(2).join(" ")}`,
        );
        const script = JSON.parse(
          readFileSync(path.join(cwd!, "package.json"), "utf8"),
        ).scripts[args[1]!];
        return realRun(
          "sh",
          ["-c", `${script} "$@"`, "sh", ...args.slice(2)],
          cwd,
        );
      }
      return cmd !== "bun"
        ? realRun(cmd, args, cwd)
        : { status: 0, stdout: "", stderr: "" };
    });
    const r = release(f, work, config, [], run);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    // меток решения export у задач нет — бисект
    expect(lines).toContain(
      "○ the failed files' decision export — no task of the release has the label — no guilty task by the labels",
    );
    expect(lines).toContain(
      `bisect: the check — bun run test ${EXPORT_TEST}; the head, the base, then 2 runs`,
    );
    // голова красная, база зелёная, затем ⌈log₂3⌉ = 2 прогона: после #47 — зелёный, после #49 — красный
    expect(runs).toEqual(
      [
        "feat(github): задача 42",
        "chore: проект",
        "feat(github): задача 47",
        "feat(github): задача 49",
      ].map((s) => `${s}: ${EXPORT_TEST}`),
    );
    const probes = lines
      .filter((l) =>
        /^○ ([0-9a-f]{7} — after #\d+|the base [0-9a-f]{7}): /.test(l),
      )
      .map((l) => l.replace(/^○ [0-9a-f]{7} — |^○ the base [0-9a-f]{7}/, ""));
    expect(probes).toEqual([
      "after #42: red",
      ": green",
      "after #47: green",
      "after #49: red",
    ]);
    expect(lines).toContainEqual(
      expect.stringMatching(
        new RegExp(
          `^guilty: #49 «${f.issue(49).title}» — the first red task block of the bisect \\([0-9a-f]{7}\\)$`,
        ),
      ),
    );
    expect(lines.at(-2)).toStartWith(
      `Next: the release PR ${pull(pr)} of ${name} is red (tests) — the guilty task #49 «${f.issue(49).title}» fixes it in the batch: `,
    );
    // временный worktree бисекта убран
    expect(
      git(work, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree ")),
    ).toHaveLength(1);
  });

  it("починка — PR виновной задачи в ветку пачки с Refs #N, затем полный прогон выпуска заново", () => {
    const { work, f, config, name, pr } = redRelease({ labels: true });
    // исполнитель #47 открыл PR починки в пачку: новая ветка задачи, в теле — Refs #47
    f.prs[pr + 1] = {
      files: [EXPORT_TEST],
      closes: [],
      body: "Починка красного выпуска.\n\nRefs #47",
      head: "fix/47-red-release",
      base: name,
      model: null,
      merged: false,
    };
    // метки PR починки — задаче по её ветке: «Closes #N» в теле нет
    expect(prLabels(f, pr + 1).out.split("\n")[0]).toBe(
      `PR #${pr + 1} → #47: export`,
    );
    const fixing = release(f, work, config).out.split("\n");
    expect(fixing).toContain(
      `○ the fix PR #${pr + 1} (#47) into ${name} is open — its executor goes on; after its merge the release's full run goes again on PR #${pr}`,
    );
    expect(
      fixing.filter((l) => l.startsWith("guilty") || l.startsWith("bisect")),
    ).toEqual([]);
    expect(fixing.at(-1)).toStartWith(
      `Next: the release PR ${pull(pr)} of ${name} is red (tests): its fix PR #${pr + 1} into ${name} is open — wait for its executor's answer; ` +
        `after its merge into ${name} — the release's full run again on the same PR #${pr}: batch release prints its steps; the other tasks of the batch wait — no new executors till the release's merge; `,
    );
    // починка влита в пачку: голова выпуска сдвинулась — полный прогон заново на том же PR, второго PR выпуска нет
    mergeIntoBatch(
      work,
      name,
      "fix/47-red-release",
      "export-fix.txt",
      "fix(github): починка экспорта\n\nRefs #47",
    );
    Object.assign(f.prs[pr + 1]!, { merged: true, state: "MERGED" });
    for (const tests of ["IN_PROGRESS", "SUCCESS"]) {
      f.prs[pr]!.checks = { tests };
      const again = release(f, work, config).out.split("\n");
      expect(again[0]).toBe(`= the release PR ${pull(pr)} of ${name} is open`);
      expect(again.at(-1)).toStartWith(
        `Next: the release PR ${pull(pr)} — its checks: bash `,
      );
    }
    expect(posted(f)).toHaveLength(1);
    expect(f.prs[pr]!.body).toEndWith("Closes #47\nCloses #49\n");
  });

  /**
   * Тело выпуска собиралось один раз, при открытии PR (#819): владелец закрыл красный выпуск, сделав в починке задачу,
   * которую ждал тест-напоминание, — «Closes» второй задачи в теле PR починки; в тело выпуска он не попал, и мерж выпуска
   * её не закрыл.
   */
  it("Задача, закрытая фикс-PR красного выпуска, закрывается выпуском пачки, как остальные", () => {
    const { work, f, config, name, pr } = redRelease({ labels: true });
    const second = subtaskOf45(f, "Задача из починки");
    mergeIntoBatch(
      work,
      name,
      "fix/47-red-release",
      "export-fix.txt",
      "fix(github): починка экспорта\n\nRefs #47",
    );
    f.prs[pr + 1] = {
      files: [EXPORT_TEST],
      closes: [],
      body: `Починка красного выпуска.\n\nRefs #47\nCloses #${second}`,
      head: "fix/47-red-release",
      base: name,
      model: null,
      merged: true,
      state: "MERGED",
    };
    // починка влита — полный прогон выпуска заново; повтор batch release пересобирает тело по всем PR, влитым в пачку сейчас
    f.prs[pr]!.checks = { tests: "IN_PROGRESS" };
    const r = release(f, work, config);
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    expect(lines[0]).toBe(`= the release PR ${pull(pr)} of ${name} is open`);
    expect(lines).toContain(
      `+ the release PR #${pr}: the title and body rebuilt by the PRs merged into ${name} now — Closes #${second} added`,
    );
    expect(f.prs[pr]!.title).toBe(
      `feat: выпуск пачки ${name} — #47, #49, #${second}`,
    );
    expect(f.prs[pr]!.body).toBe(
      `Выпуск пачки \`${name}\` одним PR: полный CI и деплой — один раз на пачку. PR задач, влитые в неё: #300 (#47), #301 (#49), #${pr + 1} (#47, #${second}).\n\n${SPEC_SECTION}\n\nCloses #47\nCloses #49\nCloses #${second}\n`,
    );
    expect(lines.at(-1)).toMatch(
      new RegExp(
        `task close 49; bun --no-env-file \\S+github\\.ts task close ${second} — `,
      ),
    );
    expect(posted(f)).toHaveLength(1);
    // тело уже по влитому — повтор его не правит
    const edits = f.rest.filter((x) => x.method === "PATCH").length;
    expect(release(f, work, config).out.split("\n")).toContain(
      `= the release PR #${pr}: the body is current`,
    );
    expect(f.rest.filter((x) => x.method === "PATCH")).toHaveLength(edits);
    // выпуск влит — GitHub закрыл по его «Closes» и вторую задачу; task close закрывает её, как остальные
    Object.assign(f.prs[pr]!, { merged: true, state: "MERGED" });
    for (const n of [47, 49, second]) f.closed(n);
    f.comments[45] = [
      {
        body: `Актуализация после #47, #${second}, итог: блок актуален`,
        url: "https://github.com/miroshnik/elves/issues/45#issuecomment-819",
      },
    ];
    const close = task(f, ["close", String(second)], REPO, {
      run: noActuals,
      cwd: work,
    });
    expect(close.err).toBe("");
    expect(close.code).toBe(0);
    expect(byOp(f, "CloseIssue").map((m) => m.issueId)).not.toContain(
      f.issue(second).id,
    );
    expect(statusSet(f)).toContainEqual([second, "Готово"]);
  });

  it("задание починки называет PR выпуска и упавшие проверки, ветка — от ветки пачки, а не прежняя ветка задачи", () => {
    const { work, f, config, name, pr } = redRelease({ labels: true });
    // задача влита в пачку и «В работе», её ветка feat/47-export есть: без красного выпуска это был бы перезапуск
    f.status(47, "В работе");
    const assignment = (...more: string[]) =>
      task(f, ["queue", "--assignment", "47", ...more], REPO, {
        ...inSession(config),
        cwd: work,
        run: noActuals,
      });
    const lines = assignment().out.split("\n");
    expect(lines[0]).toStartWith(
      `Задача #47 «${f.issue(47).title}» в ${REPO} (эпик #45): ты исполнитель сессии-диспетчера — починка в пачке \`${name}\`: её PR выпуска #${pr} красный (tests), а задача, уже влитая в пачку, названа виновной — `,
    );
    expect(lines[0]).toContain(
      `task status 47 "В работе" --branch exec/fix/47-<slug>\`, новая ветка от свежего origin/${name} (\`git fetch origin ${name}\`, затем ветка на \`origin/${name}\`), а не от прежней ветки задачи \`feat/47-export\` — она уже в пачке, влита rebase-мержем, причина — по упавшим проверкам (\`gh pr checks ${pr}\`, их логи)`,
    );
    expect(lines[0]).toContain(
      `коммиты с \`Refs #47\`, проверки перед коммитом, PR в пачку (\`gh pr create --base ${name}\`, в теле \`Refs #47\`)`,
    );
    expect(lines[0]).toEndWith(
      `Ожидания CI, деплоя, актуализации эпика и \`task close\` нет: после мержа диспетчер гонит выпуск заново — полный прогон на том же PR #${pr}.`,
    );
    // строки перезапуска «продолжи её работу» на влитой ветке нет; CI на PR починки в пачку не идёт — не ждать
    expect(lines.filter((l) => l.startsWith("Задача уже «В работе»"))).toEqual(
      [],
    );
    expect(lines.find((l) => l.startsWith("- CI не жди"))).toBeDefined();
    expect(lines.filter((l) => l.includes("ci-wait.sh"))).toEqual([]);
    // сессия-исполнитель приложения — та же починка; мимо пачки починку не увести — отказ
    expect(assignment("--session").out.split("\n")[0]).toContain(
      `ты сессия-исполнитель сессии-диспетчера — починка в пачке \`${name}\`: её PR выпуска #${pr} красный (tests)`,
    );
    const past = assignment("--main");
    expect(past.code).toBe(2);
    expect(past.err).toBe(
      `error: #47 is in the red release PR #${pr} of ${name}: its fix goes into the batch, and --main takes it past the batch — the assignment without --main`,
    );
    // выпуск позеленел — задание обычное для пачки
    f.prs[pr]!.checks = { tests: "SUCCESS" };
    expect(assignment().out.split("\n")[0]).toContain(
      `задача идёт в пачку \`${name}\``,
    );
  });

  it("Next: очереди и шаги batch release на красном выпуске называют виновную задачу и её починку", () => {
    const { work, f, config, name, pr } = redRelease({ labels: true });
    const title = f.issue(47).title;
    const queue = queueIn(f, work, config).out.split("\n");
    expect(queue).toContain(
      `guilty: #47 «${title}» — the label export — the failed files' decision export`,
    );
    const next = queue.at(-2)!;
    expect(next).toStartWith(
      `Next: the release PR ${pull(pr)} of ${name} is red (tests) — the guilty task #47 «${title}» fixes it in the batch: its executor — continued with SendMessage, the indented line its message; `,
    );
    expect(next).toContain(
      `Its assignment (task queue --assignment 47) names the red release: a new task branch from origin/${name}, the PR into ${name} with Refs #47, the checks before a commit, no CI; `,
    );
    expect(next).toContain(
      `after its merge into ${name} — the release's full run again on the same PR #${pr}: batch release prints its steps; the other tasks of the batch wait — no new executors till the release's merge; `,
    );
    // отступ — промпт её исполнителя, как у готовой задачи очереди
    expect(queue.at(-1)).toMatch(
      /^ {2}Задача #47 в miroshnik\/elves \(эпик #45\): ты исполнитель сессии-диспетчера\. Задание целиком печатает `bun --no-env-file \S+github\.ts task queue --assignment 47 --repo miroshnik\/elves`/,
    );
    // batch release называет то же — одним текстом
    expect(release(f, work, config).out.split("\n").slice(-2)).toEqual(
      queue.slice(-2),
    );
    // меток нет — очередь называет batch release: бисект — его
    const bare = redRelease();
    const last = queueIn(bare.f, bare.work, bare.config)
      .out.split("\n")
      .at(-1)!;
    expect(last).toMatch(
      new RegExp(
        `^Next: the release PR #${bare.pr} \\S+ of ${bare.name} is red \\(tests\\) — the guilty task: bun --no-env-file \\S+github\\.ts batch release --repo miroshnik/elves names it \\(the labels of the failed tests' decisions, otherwise a bisect by the task boundaries on the machine — a background command\\) and prints its fix; `,
      ),
    );
  });

  /**
   * Красный по одному `pr premerge` (#884): исполнитель #47 поставил тесту экспорта пометку «существующее поведение» —
   * в пачке поведение уже было, — а против main тест новый: CI выпуска зелёный, test-red на premerge выпуска — ❌.
   * Модель считала выпуск красным только по чекам: он оставался открытым, `pr premerge` PR починки держал его до
   * закрытия выпуска, а выпуск был красным именно из-за неё — круг; обход владельца — закрыть выпуск и выпустить заново.
   */
  it("Выпуск пачки с зелёным CI и красным test-red — красный выпуск: правка виновной задачи проходит в пачку", () => {
    const { work, f, config, name, pr } = redRelease({ labels: true });
    git(work, "fetch", "-q", "origin");
    // CI выпуска зелёный; PR выпуска добавляет тест экспорта, его голова — настоящий коммит пачки на origin
    Object.assign(f.prs[pr]!, {
      checks: { tests: "SUCCESS" },
      logs: {},
      files: [EXPORT_TEST],
      sha: git(work, "rev-parse", `origin/${name}`),
    });
    expect(release(f, work, config).out.split("\n")[0]).toBe(
      `= the release PR ${pull(pr)} of ${name} is open`,
    );
    // pr premerge выпуска: test-red против main — ❌ у пометки, верной против пачки
    const TEST_RED = fileURLToPath(
      new URL("../../../skills/spec/scripts/test-red.ts", import.meta.url),
    );
    const mark = `❌ red on base, yet marked existing behavior (${EXPORT_TEST}:3) — the mark isn't needed, remove it: ${EXPORT_TEST}: экспорт › выгружает задачи`;
    const testRed = githubOrigin(
      (cmd: string, args: string[], cwd?: string) => {
        if (cmd === "bun" && args[1] === TEST_RED)
          return { status: 1, stdout: `${mark}\ntest-red: 1 ❌\n`, stderr: "" };
        return cmd !== "bun"
          ? realRun(cmd, args, cwd)
          : { status: 0, stdout: "", stderr: "" };
      },
    );
    const premerged = premergeIn(f, work, config, pr, testRed);
    expect(premerged.code).toBe(1);
    expect(premerged.out).toContain(mark);
    expect(premerged.next).toMatch(
      /^Next: bun --no-env-file \S+github\.ts batch release --repo miroshnik\/elves again — the release is red by pr premerge /,
    );
    // очередь: выпуск красный, виновная — по файлу теста из строки ❌ и метке его решения, как по логам упавших джобов
    const queue = queueIn(f, work, config).out.split("\n");
    expect(queue).toContain(
      `○ the ❌ lines of pr premerge ${pr} name ${EXPORT_TEST}`,
    );
    expect(queue).toContain(
      `guilty: #47 «${f.issue(47).title}» — the label export — the failed files' decision export`,
    );
    expect(queue.at(-2)).toStartWith(
      `Next: the release PR ${pull(pr)} of ${name} is red (pr premerge) — the guilty task #47 «${f.issue(47).title}» fixes it in the batch: `,
    );
    // batch release называет то же, без логов чеков и без бисекта: чеки зелёные, воспроизводить на машине нечего
    const red = release(f, work, config).out.split("\n");
    expect(red[0]).toBe(
      `! the release PR ${pull(pr)} of ${name} is red: pr premerge`,
    );
    expect(
      red.filter(
        (l) =>
          l.startsWith("bisect") || l.startsWith("○ the failed checks' logs"),
      ),
    ).toEqual([]);
    expect(red.slice(-2)).toEqual(queue.slice(-2));
    // задание виновной — починка в пачке, причина — в строках ❌ pr premerge, а не в логах чеков
    f.status(47, "В работе");
    const lead = task(f, ["queue", "--assignment", "47"], REPO, {
      ...inSession(config),
      cwd: work,
      run: noActuals,
    }).out.split("\n")[0]!;
    expect(lead).toContain(
      `починка в пачке \`${name}\`: её PR выпуска #${pr} красный (pr premerge)`,
    );
    expect(lead).toContain(`причина — по строкам ❌ \`pr premerge ${pr}\` (`);
    expect(lead).not.toContain("gh pr checks");
    // PR починки — снять пометку — в пачку: pr premerge пропускает его при таком выпуске, как при красных чеках
    git(
      work,
      "switch",
      "-q",
      "-c",
      "exec/fix/47-existing-mark",
      `origin/${name}`,
    );
    const fix = commitFile(
      work,
      "export-fix.txt",
      "fix(github): пометка теста экспорта\n\nRefs #47",
    );
    git(
      work,
      "push",
      "-q",
      "origin",
      "HEAD:refs/heads/exec/fix/47-existing-mark",
    );
    git(work, "switch", "-q", "main");
    f.prs[pr + 1] = {
      files: [EXPORT_TEST],
      closes: [],
      body: "Починка красного выпуска.\n\nRefs #47",
      head: "exec/fix/47-existing-mark",
      base: name,
      model: null,
      merged: false,
      sha: fix,
    };
    const fixing = premergeIn(f, work, config, pr + 1);
    expect(fixing.code).toBe(0);
    expect(fixing.out.split("\n")[0]).toBe(
      `○ ${name} is being released — PR #${pr} into main is red (pr premerge), and PR #${pr + 1} is of its task #47: the guilty task's fix goes into the batch — checking the PR as usual; after its merge the release's full run goes again on PR #${pr}`,
    );
    // живой исполнитель — его задачи в выпуске нет: ждёт выпуска, как раньше
    const live = subtaskOf45(f, "Живой исполнитель");
    f.prs[pr + 2] = {
      ...batchPr(live, `exec/feat/${live}-live`, name),
      merged: false,
    };
    expect(premergeIn(f, work, config, pr + 2).out).toStartWith(
      `❌ don't merge: ${name} is being released — PR #${pr} into main: `,
    );
    // починка влита: голова выпуска сдвинулась, ❌ был у прежней — выпуск снова открыт, полный прогон на том же PR
    git(work, "push", "-q", "origin", `${fix}:refs/heads/${name}`);
    Object.assign(f.prs[pr + 1]!, { merged: true, state: "MERGED" });
    Object.assign(f.prs[pr]!, { sha: fix, checks: { tests: "IN_PROGRESS" } });
    const again = release(f, work, config).out.split("\n");
    expect(again[0]).toBe(`= the release PR ${pull(pr)} of ${name} is open`);
    expect(again.at(-1)).toStartWith(
      `Next: the release PR ${pull(pr)} — its checks: bash `,
    );
    expect(posted(f)).toHaveLength(1);
  });
});

describe("task queue убирает worktree исполнителей закрытых задач", () => {
  const AUTHOR = ["-c", "user.email=spec@example.test", "-c", "user.name=spec"];
  /** Чекаут диспетчера на main; worktree агентов — в его `.claude/worktrees`, как их заводит Claude Code (`isolation: "worktree"`). */
  function dispatcher() {
    const c = checkout("fix/49-x");
    temp.push(c.cleanup);
    // путь — как его называет git: без симлинков временного каталога (/var → /private/var на macOS)
    const work = realpathSync(c.work);
    git(work, "switch", "-q", "main");
    const add = (
      name: string,
      opts: string[] = ["--detach"],
      from = "origin/main",
    ) => {
      const dir = path.join(work, ".claude/worktrees", name);
      git(work, "worktree", "add", "-q", ...opts, dir, from);
      return dir;
    };
    const commit = (dir: string, file: string) => {
      writeTree(dir, { [file]: `${file}\n` });
      git(dir, "add", "-A");
      git(dir, ...AUTHOR, "commit", "-q", "-m", file);
      return git(dir, "rev-parse", "HEAD");
    };
    /** PR влит rebase-мержем, как на GitHub: в main — копия коммита с другим SHA. */
    const rebaseMerged = (sha: string) => {
      git(work, ...AUTHOR, "cherry-pick", sha);
      git(work, "push", "-q", "origin", "main");
    };
    /** Очередь диспетчера; его выдачи исполнителям — в каталоге конфигурации `config`, задачи — в `f`, его субагенты — в `claude`. */
    const queue = (
      f = new FakeGitHub(REC),
      config = scratch(),
      claude = scratch(),
    ) =>
      task(f, ["queue", "--epic", "45"], REPO, {
        env: { ...inSession(config).env, CLAUDE_CONFIG_DIR: claude },
        run: noActuals,
        cwd: work,
      }).out.split("\n");
    /** Строки о worktree и ветках агентов — до заголовка очереди. */
    const cleanupLines = (out: string[]) =>
      out.slice(
        0,
        out.findIndex((l) => l.startsWith("Queue ")),
      );
    const worktrees = () =>
      git(work, "worktree", "list", "--porcelain")
        .split("\n")
        .filter((l) => l.startsWith("worktree "))
        .map((l) => l.slice("worktree ".length))
        .sort();
    const branches = () =>
      git(
        work,
        "branch",
        "--list",
        "worktree-agent-*",
        "--format=%(refname:short)",
      )
        .split("\n")
        .filter(Boolean);
    return {
      work,
      add,
      commit,
      rebaseMerged,
      queue,
      cleanupLines,
      worktrees,
      branches,
    };
  }

  it("чистый worktree исполнителя закрытой задачи убирается со строкой о нём", () => {
    const d = dispatcher();
    // исполнитель закрыл задачу: task close поставил его worktree на origin/main
    const closed = d.add("agent-a0008f7e219bfb5c5");
    // субагент исполнителя: коммит на ветке worktree-agent-*, исполнитель перенёс его в свой PR, PR влит
    const sub = d.add(
      "agent-af17f6db7baf535f7",
      ["-b", "worktree-agent-af17f6db7baf535f7"],
      "main",
    );
    d.rebaseMerged(d.commit(sub, "budget.md"));
    const out = d.queue();
    expect(d.cleanupLines(out)).toEqual([
      `+ worktree ${closed} removed: clean, nothing outside origin/main`,
      `+ worktree ${sub} removed with branch worktree-agent-af17f6db7baf535f7: clean, nothing outside origin/main`,
    ]);
    expect(out[2]).toStartWith("Queue miroshnik/elves (epic #45): ");
    expect(d.worktrees()).toEqual([d.work]);
    expect(d.branches()).toEqual([]);
  });

  it("worktree с незакоммиченными изменениями или невлитыми коммитами остаётся, строка называет причину", () => {
    const d = dispatcher();
    const dirty = d.add("agent-a1");
    writeTree(dirty, { "draft.md": "черновик\n" });
    const ahead = d.add("agent-a2", ["-b", "worktree-agent-a2"], "main");
    d.commit(ahead, "work.md");
    d.commit(ahead, "more.md");
    const both = d.add("agent-a3", ["-b", "worktree-agent-a3"], "main");
    d.commit(both, "work.md");
    writeTree(both, { "README.md": "правка\n", "draft.md": "черновик\n" });
    expect(d.cleanupLines(d.queue())).toEqual([
      `○ worktree ${dirty} left: 1 uncommitted file`,
      `○ worktree ${ahead} left: 2 commits not in origin/main`,
      `○ worktree ${both} left: 2 uncommitted files, 1 commit not in origin/main`,
    ]);
    expect(d.worktrees()).toEqual([d.work, dirty, ahead, both].sort());
    expect(readFileSync(path.join(dirty, "draft.md"), "utf8")).toBe(
      "черновик\n",
    );
    expect(d.branches()).toEqual(["worktree-agent-a2", "worktree-agent-a3"]);
  });

  /**
   * Claude Code блокирует worktree работающего агента (`git worktree lock`, причина — `claude agent … (pid N …)`) и
   * снимает блокировку, когда агент закончил; после перезапуска приложения блокировку держит процесс, которого нет.
   * Worktree сессии и worktree агента на ветке задачи — чужая работа: задача не закрыта, их очередь не трогает.
   */
  it("worktree работающего агента, сессии и агента на ветке задачи не трогаются; блокировка процесса, которого нет, не держит", () => {
    const d = dispatcher();
    const running = d.add(
      "agent-a1",
      [
        "--lock",
        "--reason",
        `claude agent agent-a1 (pid ${process.pid} start Wed Oct 14 11:43:51 2026)`,
        "-b",
        "worktree-agent-a1",
      ],
      "main",
    );
    const orphan = d.add("agent-a2", [
      "--detach",
      "--lock",
      "--reason",
      "claude agent agent-a2 (pid 99999999 start Wed Oct 14 11:43:51 2026)",
    ]);
    const session = d.add("bold-raman-12428f");
    const taskBranch = d.add("agent-a3", ["-b", "feat/50-export"], "main");
    expect(d.cleanupLines(d.queue())).toEqual([
      `+ worktree ${orphan} removed: clean, nothing outside origin/main`,
    ]);
    expect(d.worktrees()).toEqual(
      [d.work, running, session, taskBranch].sort(),
    );
    expect(d.branches()).toEqual(["worktree-agent-a1"]);
  });

  /**
   * Исполнитель, которого диспетчер ещё продолжит через `SendMessage`, держит чистый worktree на ветке `worktree-agent-*`
   * без блокировки (#533): ответив «вопрос» до «В работе» — блокировку Claude Code снял, когда он закончил ответ; на шаге
   * вопросов после перезапуска приложения — продолженному сообщением блокировку не ставят. Очередь убрала бы worktree с
   * веткой, а ответ владельца пришёл бы исполнителю без каталога. Выдача (`--assignment` в сессии-диспетчере) помнит
   * worktree исполнителя — каталог, где он позвал задание.
   */
  function handedOutTo(d: ReturnType<typeof dispatcher>) {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    // очередь пометила сессию диспетчером; исполнитель позвал задание из своего worktree и ответил — блокировки нет
    d.queue(f, config);
    const executor = d.add("agent-a1", ["-b", "worktree-agent-a1"], "main");
    expect(
      task(f, ["queue", "--assignment", "47"], REPO, {
        ...inSession(config),
        run: noActuals,
        cwd: executor,
      }).code,
    ).toBe(0);
    return { f, config, executor };
  }

  it("task queue не убирает чистый worktree исполнителя, чья выданная задача открыта", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const out = d.queue(f, config);
    expect(d.cleanupLines(out)).toEqual([]);
    expect(out).toContain(
      `= #47 «${f.issue(47).title}» — handed out to an executor of this session`,
    );
    expect(d.worktrees()).toEqual([d.work, executor].sort());
    expect(d.branches()).toEqual(["worktree-agent-a1"]);
  });

  // без перегиба: выдача держит worktree, пока задача открыта, — закрыл её исполнитель, worktree уходит
  it("worktree исполнителя закрытой задачи task queue убирает, как прежде", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    f.closed(47);
    expect(d.cleanupLines(d.queue(f, config))).toEqual([
      `+ worktree ${executor} removed with branch worktree-agent-a1: clean, nothing outside origin/main`,
    ]);
    expect(d.worktrees()).toEqual([d.work]);
    expect(d.branches()).toEqual([]);
  });

  /**
   * #769: исполнитель мимо пачки мержит PR с `Closes #N` — GitHub закрывает задачу в момент мержа, а исполнитель ещё ждёт
   * деплой, гоняет актуализацию эпика и `task close`. Очередь убрала его worktree и отдала зависимые задачи до деплоя
   * блокера. Раздача живёт до `task close` — до того, что он оставляет: Status «Готово» и записанный факт.
   */
  function closedByMerge(d: ReturnType<typeof dispatcher>) {
    const h = handedOutTo(d);
    // #46 ждёт #47 — блокер закрывает тот же мерж
    Object.assign(h.f.issue(46), { state: "OPEN", stateReason: null });
    h.f
      .issue(45)
      .subIssues.nodes.find((x: { number: number }) => x.number === 46).state =
      "OPEN";
    h.f.status(46, "Бэклог");
    h.f.blockedBy[46] = [47];
    h.f.prs[77] = {
      files: [],
      closes: [47],
      head: "fix/47-x",
      base: "main",
      model: null,
      merged: true,
    };
    h.f.closed(47);
    return h;
  }

  it("Очередь не удаляет worktree исполнителя, чья задача закрыта мержем, пока не прошёл task close", () => {
    const d = dispatcher();
    const { f, config, executor } = closedByMerge(d);
    const out = d.queue(f, config);
    expect(d.cleanupLines(out)).toEqual([]);
    expect(out).toContain(
      `= #47 «${f.issue(47).title}» — PR #77 merged and closed the issue — waits for the deploy and task close`,
    );
    expect(d.worktrees()).toEqual([d.work, executor].sort());
    expect(d.branches()).toEqual(["worktree-agent-a1"]);
  });

  it("Задача, закрытая мержем без task close, держит зависимые задачи", () => {
    const d = dispatcher();
    const { f, config } = closedByMerge(d);
    const out = d.queue(f, config);
    expect(out).toContain(
      `○ #46 «${f.issue(46).title}» — blocked by #47 (merged, not closed by task close)`,
    );
    expect(out.filter((l) => l.startsWith("+ #"))).toEqual([]);
  });

  // без перегиба: task close прошёл — worktree уходит, зависимые готовы
  it("после task close задача, закрытая мержем, worktree не держит и зависимые не блокирует", () => {
    const d = dispatcher();
    const { f, config, executor } = closedByMerge(d);
    f.status(47, "Готово");
    f.numbers[47] = { "Оценка, ч": 0.5, "Факт, ч": 0.4 };
    const out = d.queue(f, config);
    expect(d.cleanupLines(out)).toEqual([
      `+ worktree ${executor} removed with branch worktree-agent-a1: clean, nothing outside origin/main`,
    ]);
    expect(out).toContain(`+ #46 «${f.issue(46).title}»`);
    expect(out.some((l) => l.startsWith("= #47"))).toBe(false);
  });

  it("ветка worktree-agent-* без worktree: без невлитых коммитов удаляется, с невлитыми — остаётся строкой ○", () => {
    const d = dispatcher();
    // исполнитель завёл ветку задачи от свежего origin/main, ветка worktree-agent-* осталась без worktree
    git(d.work, "branch", "worktree-agent-a1", "main");
    const left = d.add("agent-a2", ["-b", "worktree-agent-a2"], "main");
    d.commit(left, "work.md");
    git(d.work, "worktree", "remove", left);
    expect(d.cleanupLines(d.queue())).toEqual([
      "+ branch worktree-agent-a1 deleted: nothing outside origin/main",
      "○ branch worktree-agent-a2 left: 1 commit not in origin/main",
    ]);
    expect(d.branches()).toEqual(["worktree-agent-a2"]);
  });

  /**
   * #816: коммит задачи пачки доходит до main дважды переписанным — rebase-мерж PR в ветку пачки и rebase пачки на свежий
   * main при выпуске. Соседние строки меняли другие задачи и хотфиксы — у двойника в main та же тема и другой patch-id,
   * `git cherry` даёт `+`, и worktree исполнителя закрытой задачи копились с каждой пачкой. Слито — по PR: GitHub
   * называет PR коммита (`commits/<sha>/pulls`).
   */
  const BATCH = "batch/2026-11-10-1";
  function releasedTask(d: ReturnType<typeof dispatcher>, prs = true) {
    const f = new FakeGitHub(REC);
    f.closed(47);
    // исполнитель пачки кончает на ветке задачи: её закрывает выпуск
    const executor = d.add("agent-a1", ["-b", "fix/47-x"], "main");
    const head = d.commit(executor, "work.md");
    // двойник в main после выпуска: та же тема, другой контекст
    writeTree(d.work, { "work.md": "work.md\nстрока соседней задачи\n" });
    git(d.work, "add", "work.md");
    git(d.work, ...AUTHOR, "commit", "-q", "-m", "work.md");
    git(d.work, "push", "-q", "origin", "main");
    if (prs) {
      f.prs[77] = {
        files: [],
        closes: [47],
        head: "fix/47-x",
        base: BATCH,
        model: null,
        merged: true,
        sha: head,
      };
      f.prs[80] = {
        files: [],
        closes: [47],
        head: BATCH,
        base: "main",
        model: null,
        merged: true,
      };
    }
    return { f, executor, head };
  }

  it("Worktree исполнителя, чей HEAD — голова смерженного PR закрытой задачи, убирается, даже если выпуск пачки переписал его коммиты", () => {
    const d = dispatcher();
    const { f, executor } = releasedTask(d);
    expect(d.cleanupLines(d.queue(f))).toEqual([
      `+ worktree ${executor} removed with branch fix/47-x: clean, its HEAD is in PR #77 merged into ${BATCH} (released by PR #80), #47 closed`,
    ]);
    expect(d.worktrees()).toEqual([d.work]);
    expect(git(d.work, "branch", "--list", "fix/47-x")).toBe("");
  });

  it("Worktree, чей HEAD — предок головы смерженного PR закрытой задачи в main, убирается", () => {
    const d = dispatcher();
    const { f, executor, head } = releasedTask(d, false);
    // в PR ушёл ещё коммит поверх HEAD worktree
    const tip = d.commit(executor, "more.md");
    git(executor, "reset", "-q", "--hard", head);
    f.prs[77] = {
      files: [],
      closes: [47],
      head: "fix/47-x",
      base: "main",
      model: null,
      merged: true,
      sha: tip,
      commits: [head, tip],
    };
    expect(d.cleanupLines(d.queue(f))).toEqual([
      `+ worktree ${executor} removed with branch fix/47-x: clean, its HEAD is in PR #77 merged into main, #47 closed`,
    ]);
    expect(d.worktrees()).toEqual([d.work]);
  });

  // без перегиба: слитый PR задачи не уносит коммит, которого в нём нет, — судит голова worktree, а не задача
  it("Worktree с коммитом поверх головы смерженного PR остаётся", () => {
    const d = dispatcher();
    const { f, executor } = releasedTask(d);
    d.commit(executor, "more.md");
    expect(d.cleanupLines(d.queue(f))).toEqual([
      `○ worktree ${executor} left: 2 commits not in origin/main`,
    ]);
    expect(d.worktrees()).toEqual([d.work, executor].sort());
  });

  // без перегиба: GitHub связывает с PR и коммит, который force-push из него выкинул, — его правок в PR нет
  it("Worktree, чей HEAD выпал из PR при force-push, остаётся", () => {
    const d = dispatcher();
    const { f, executor, head } = releasedTask(d, false);
    git(
      executor,
      ...AUTHOR,
      "commit",
      "-q",
      "--amend",
      "-m",
      "work.md, переписан",
    );
    const amended = git(executor, "rev-parse", "HEAD");
    git(executor, "reset", "-q", "--hard", head);
    f.prs[77] = {
      files: [],
      closes: [47],
      head: "fix/47-x",
      base: "main",
      model: null,
      merged: true,
      sha: amended,
      commits: [head, amended],
    };
    expect(d.cleanupLines(d.queue(f))).toEqual([
      `○ worktree ${executor} left: 1 commit not in origin/main`,
    ]);
    expect(d.worktrees()).toEqual([d.work, executor].sort());
  });

  // без перегиба: PR влит в пачку, которую не выпустили, — её коммитов в main нет, worktree остаётся
  it("Worktree, чей HEAD — голова PR в невыпущенную пачку, остаётся", () => {
    const d = dispatcher();
    const { f, executor } = releasedTask(d);
    f.prs[80]!.merged = false;
    expect(d.cleanupLines(d.queue(f))).toEqual([
      `○ worktree ${executor} left: 1 commit not in origin/main`,
    ]);
    expect(d.worktrees()).toEqual([d.work, executor].sort());
  });

  // без перегиба: без PR тот же переписанный коммит — `+` по git cherry, worktree остаётся
  it("Worktree без PR задачи судится по git cherry, как раньше", () => {
    const d = dispatcher();
    const { f, executor } = releasedTask(d, false);
    // соседний worktree: его коммит влит rebase-мержем, patch тот же
    const merged = d.add("agent-a2");
    d.rebaseMerged(d.commit(merged, "budget.md"));
    expect(d.cleanupLines(d.queue(f))).toEqual([
      `○ worktree ${executor} left: 1 commit not in origin/main`,
      `+ worktree ${merged} removed: clean, nothing outside origin/main`,
    ]);
    expect(d.worktrees()).toEqual([d.work, executor].sort());
  });

  /**
   * Субагент без своего worktree работает в каталоге того, кто его запустил (#571): исполнитель закрыл задачу и ответил,
   * а его актуализация эпика ещё шла в его worktree — блокировки нет, HEAD на origin/main, правок нет, и очередь убрала
   * worktree: субагент остался без каталога, Bash отказывал в любой команде. Такого субагента называют метаданные
   * субагентов сессии — `parentAgentId` без своего `worktreePath`, на любую глубину, — а работает он, пока пишется его
   * транскрипт.
   */
  /** Субагент сессии-диспетчера в каталоге Claude Code `claude`: метаданные и транскрипт, записанный `minutes` минут назад. */
  function subagentIn(
    claude: string,
    id: string,
    fields: Record<string, unknown>,
    minutes: number,
  ) {
    const subagents = `projects/-work/${SESSION}/subagents`;
    writeTree(claude, {
      [`${subagents}/agent-${id}.meta.json`]: JSON.stringify({
        agentType: "general-purpose",
        ...fields,
      }),
      [`${subagents}/agent-${id}.jsonl`]: "{}\n",
    });
    const at = new Date(Date.now() - minutes * 60_000);
    utimesSync(path.join(claude, subagents, `agent-${id}.jsonl`), at, at);
  }
  function executorWithSubagents(d: ReturnType<typeof dispatcher>) {
    // исполнитель закрыл задачу: task close поставил его worktree на origin/main
    const executor = d.add("agent-a1");
    const claude = scratch();
    const subagent = (
      id: string,
      fields: Record<string, unknown>,
      minutes: number,
    ) => subagentIn(claude, id, fields, minutes);
    subagent("a1", { worktreePath: executor, spawnDepth: 1 }, 0);
    return { executor, claude, subagent };
  }

  it("worktree исполнителя, в котором работает его субагент, не удаляется", () => {
    const d = dispatcher();
    const { executor, claude, subagent } = executorWithSubagents(d);
    // актуализация эпика — без своего worktree, её транскрипт пишется
    subagent("a7", { parentAgentId: "a1", spawnDepth: 2 }, 2);
    expect(d.cleanupLines(d.queue(undefined, undefined, claude))).toEqual([
      `○ worktree ${executor} left: subagent agent-a7 works in it without a worktree of its own — its transcript written 2 min ago, quiet after 15`,
    ]);
    expect(d.worktrees()).toEqual([d.work, executor].sort());
    // субагент актуализации затих, а работает его субагент — тоже без своего worktree, в том же каталоге
    subagent("a7", { parentAgentId: "a1", spawnDepth: 2 }, 30);
    subagent("a8", { parentAgentId: "a7", spawnDepth: 3 }, 0);
    expect(d.cleanupLines(d.queue(undefined, undefined, claude))).toEqual([
      `○ worktree ${executor} left: subagent agent-a8 works in it without a worktree of its own — its transcript written 0 min ago, quiet after 15`,
    ]);
  });

  // без перегиба: затихший субагент и субагент в своём worktree каталог исполнителя не держат
  it("субагент исполнителя затих или работает в своём worktree — worktree исполнителя убирается, как прежде", () => {
    const d = dispatcher();
    const { executor, claude, subagent } = executorWithSubagents(d);
    subagent("a7", { parentAgentId: "a1", spawnDepth: 2 }, 15);
    subagent(
      "a9",
      {
        parentAgentId: "a1",
        worktreePath: path.join(d.work, ".claude/worktrees/agent-a9"),
        spawnDepth: 2,
      },
      0,
    );
    expect(d.cleanupLines(d.queue(undefined, undefined, claude))).toEqual([
      `+ worktree ${executor} removed: clean, nothing outside origin/main`,
    ]);
    expect(d.worktrees()).toEqual([d.work]);
  });

  /**
   * #927: исполнитель послал вызов встроенного браузера и не получил ответа 5 ч 20 мин — у вызова инструмента нет предела
   * времени, а диспетчер узнаёт о конце исполнителя только из его ответа и всё это время считал его работающим. Строка
   * `=` выдачи называет, сколько молчит транскрипт исполнителя; вызов без ответа дольше предела — `!` со снятием и
   * продолжением; сторож `task queue --watch N` — фоновая команда диспетчера, её конец будит сессию.
   */
  const BROWSER = "mcp__Claude_Browser__browser_batch";
  const toolCall = (id: string, name: string, input: unknown) => ({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input }],
    },
  });
  const toolResult = (id: string) => ({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
    },
  });
  const said = (text: string) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  /** Транскрипт исполнителя agent-a1 сессии-диспетчера — записи `entries`, последняя запись `minutes` минут назад. */
  function transcriptOf(
    claude: string,
    executor: string,
    entries: unknown[],
    minutes: number,
  ) {
    subagentIn(
      claude,
      "a1",
      { agentType: "elves:executor", worktreePath: executor, spawnDepth: 1 },
      minutes,
    );
    const file = path.join(
      claude,
      `projects/-work/${SESSION}/subagents/agent-a1.jsonl`,
    );
    writeFileSync(
      file,
      entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );
    const at = new Date(Date.now() - minutes * 60_000);
    utimesSync(file, at, at);
  }
  const hungBrowser = [
    toolCall("t1", "Bash", { command: "elves precommit" }),
    toolResult("t1"),
    toolCall("t2", BROWSER, {
      actions: [
        {
          name: "navigate",
          input: { url: "https://spec:secret@staging.example.test/" },
        },
      ],
    }),
  ];
  const watch = (
    f: FakeGitHub,
    config: string,
    claude: string,
    work: string,
    sleep: () => void = () => {},
  ) =>
    task(f, ["queue", "--watch", "47"], REPO, {
      env: { ...inSession(config).env, CLAUDE_CONFIG_DIR: claude },
      run: noActuals,
      cwd: work,
      sleep,
    });

  it("Очередь называет исполнителя, чей транскрипт молчит дольше предела", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    transcriptOf(claude, executor, hungBrowser, 320);
    const out = d.queue(f, config, claude);
    const call = `${BROWSER} {"actions":[{"name":"navigate","input":{"url":"https://***:***@staging.example.test/"}}]}`;
    expect(out).toContain(
      `= #47 «${f.issue(47).title}» — handed out to an executor of this session; its executor agent-a1 hangs: its transcript quiet 320 min in a tool call, over the limit of 30 — ${call}`,
    );
    expect(out).toContain(
      `! #47: its executor agent-a1 hangs — TaskStop it, then SendMessage to it: the call and its worktree's state — ${RUN}task queue --watch 47 --repo ${REPO} prints them`,
    );
    // пароль из адреса в выводе не повторяется
    expect(out.join("\n")).not.toContain("secret");
  });

  // без перегиба: вызов до предела, ответивший исполнитель — без «!»: молчание ответившего — не зависание
  it("Строка выдачи называет молчание работающего и ответившего исполнителя без пометки зависания", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    transcriptOf(claude, executor, hungBrowser, 29);
    const working = d.queue(f, config, claude);
    expect(working).toContain(
      `= #47 «${f.issue(47).title}» — handed out to an executor of this session; its executor agent-a1: its transcript quiet 29 min`,
    );
    expect(working.filter((l) => l.startsWith("! "))).toEqual([]);
    transcriptOf(
      claude,
      executor,
      [...hungBrowser, toolResult("t2"), said("влито #99")],
      300,
    );
    const answered = d.queue(f, config, claude);
    expect(answered).toContain(
      `= #47 «${f.issue(47).title}» — handed out to an executor of this session; its executor agent-a1 answered, its transcript quiet 300 min`,
    );
    expect(answered.filter((l) => l.startsWith("! "))).toEqual([]);
  });

  it("Сторож исполнителя завершается, когда вызов инструмента молчит дольше предела, — с вызовом и состоянием worktree", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    transcriptOf(
      claude,
      executor,
      [toolCall("t1", "Bash", { command: "elves precommit" })],
      5,
    );
    let polls = 0;
    // минута сторожа: исполнитель так и не получил ответа — следующее чтение видит молчание дольше предела
    const r = watch(f, config, claude, d.work, () => {
      polls++;
      transcriptOf(claude, executor, hungBrowser, 31);
    });
    expect(r.code).toBe(1);
    expect(polls).toBe(1);
    const out = r.out.split("\n");
    expect(out[0]).toStartWith(
      `! #47: its executor agent-a1 hangs — its transcript quiet 31 min in a tool call, over the limit of 30 — ${BROWSER} `,
    );
    expect(out[1]).toBe(
      `  its worktree ${executor}: branch worktree-agent-a1, HEAD ${git(executor, "log", "-1", "--format=%h %s")}, nothing uncommitted`,
    );
    expect(out.at(-1)).toStartWith(
      "Next: TaskStop agent-a1, then SendMessage to agent-a1: the call above got no result in 31 min and was stopped",
    );
    expect(out.at(-1)).toEndWith(
      `then ${RUN}task queue --watch 47 --repo ${REPO} in the background again.`,
    );
  });

  it("Сторож исполнителя завершается с его ответом — фоновая команда не остаётся жить", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    transcriptOf(
      claude,
      executor,
      [toolCall("t1", "Bash", { command: "elves precommit" })],
      1,
    );
    const r = watch(f, config, claude, d.work, () =>
      transcriptOf(
        claude,
        executor,
        [toolCall("t1", "Bash", {}), toolResult("t1"), said("влито #99")],
        0,
      ),
    );
    expect(r.code).toBe(0);
    expect(r.out.split("\n")[0]).toBe(
      "= #47: its executor agent-a1 answered — the watch ends",
    );
    // продолженный сообщением после ответа — снова работает: сторож его не отпускает
    transcriptOf(
      claude,
      executor,
      [
        said("влито #99"),
        {
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: "продолжай" }],
          },
        },
        toolCall("t3", "Bash", {}),
      ],
      31,
    );
    expect(watch(f, config, claude, d.work).out).toStartWith(
      "! #47: its executor agent-a1 hangs",
    );
  });

  /**
   * #948: четыре исполнителя подряд ответили и влили PR, а сторож через 30 минут поднимал «hangs». Записи
   * `api-request-blob` повторяют историю разговора: вызов из неё ложился в ожидающие уже после своего результата. И отчёт
   * исполнитель отдаёт вызовом `SubagentHandback` — текстового ответа после него нет.
   */
  const blob = (...content: unknown[]) => ({
    type: "api-request-blob",
    role: "assistant",
    message: { role: "assistant", content },
  });
  const bashUse = {
    type: "tool_use",
    id: "t1",
    name: "Bash",
    input: { command: "elves precommit" },
  };
  const bashDone = [
    toolCall("t1", "Bash", { command: "elves precommit" }),
    toolResult("t1"),
  ];
  const handback = [
    toolCall("h1", "SubagentHandback", { message: "влито #99" }),
    toolResult("h1"),
  ];
  const ANSWERED = "= #47: its executor agent-a1 answered — the watch ends";

  it("task queue --watch: tool_use из api-request-blob после его tool_result — не вызов без ответа", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    transcriptOf(
      claude,
      executor,
      [...bashDone, said("влито #99"), blob(bashUse)],
      31,
    );
    const r = watch(f, config, claude, d.work);
    expect(r.out.split("\n")[0]).toBe(ANSWERED);
    expect(r.code).toBe(0);
  });

  it("task queue --watch: исполнитель ответил вызовом SubagentHandback — answered, сторож кончается кодом 0", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    // предел чтений: неузнанный ответ — это бесконечный опрос, а не падение
    const bounded = () => {
      throw new Error("the watch polls on");
    };
    transcriptOf(
      claude,
      executor,
      [...bashDone, ...handback, blob(bashUse)],
      31,
    );
    const r = watch(f, config, claude, d.work, bounded);
    expect(r.out.split("\n")[0]).toBe(ANSWERED);
    expect(r.code).toBe(0);
    const queue = d.queue(f, config, claude);
    expect(queue).toContain(
      `= #47 «${f.issue(47).title}» — handed out to an executor of this session; its executor agent-a1 answered, its transcript quiet 31 min`,
    );
    expect(queue.filter((l) => l.startsWith("! "))).toEqual([]);
    // результат вызова, посланного рядом с отчётом, ответа не отменяет
    transcriptOf(
      claude,
      executor,
      [handback[0], toolCall("t2", "Bash", {}), handback[1], toolResult("t2")],
      31,
    );
    expect(watch(f, config, claude, d.work, bounded).out.split("\n")[0]).toBe(
      ANSWERED,
    );
  });

  // без перегиба: непринятый отчёт и сообщение после ответа — исполнитель ещё работает
  it("Отказанный SubagentHandback и сообщение строкой после ответа — исполнитель не ответил", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    const refused = {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "h1",
            content: "no",
            is_error: true,
          },
        ],
      },
    };
    const message = {
      type: "user",
      message: { role: "user", content: "Ответ владельца: вариант А" },
    };
    const quiet = `= #47 «${f.issue(47).title}» — handed out to an executor of this session; its executor agent-a1: its transcript quiet 31 min`;
    for (const entries of [
      [handback[0], refused],
      [...handback, message],
      [said("вопрос: А или Б"), message],
    ]) {
      transcriptOf(claude, executor, entries, 31);
      expect(d.queue(f, config, claude)).toContain(quiet);
    }
  });

  it("task queue --watch: вызов без tool_result в записи разговора дольше SILENT_MINUTES — hangs, как прежде", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    const claude = scratch();
    // история в блобе не подменяет и не закрывает настоящий вызов без ответа
    transcriptOf(claude, executor, [...hungBrowser, blob(bashUse)], 31);
    const r = watch(f, config, claude, d.work);
    expect(r.code).toBe(1);
    expect(r.out).toStartWith(
      `! #47: its executor agent-a1 hangs — its transcript quiet 31 min in a tool call, over the limit of 30 — ${BROWSER} `,
    );
  });

  /**
   * #899: Claude Code блокирует worktree агента с pid своего процесса — процесса приложения, а не агента: он жив всю
   * сессию. Два исполнителя пачки ответили промежуточным «жду свою фоновую работу», итоговым — позже, и блокировку
   * приложение не сняло: `lockHolds` видел живой pid, ни выпуск, ни очередь, ни `task close` их worktree не убрали, а
   * `git branch -D` ветки задачи отказывал — на ней стоял worktree. Блокировка приложения устарела, когда задача
   * исполнителя закрыта (по ветке задачи или по выдаче), worktree чистый и влитый, а транскрипт агента не писался 15
   * минут: закрытая задача говорит, что работы больше нет, тишина транскрипта — что агент не пишет прямо сейчас.
   */
  const appLock = (id: string) =>
    `claude agent agent-${id} (pid ${process.pid} start Sat Nov 21 10:10:30 2026)`;
  const STALE =
    "the app's lock is stale — #47 closed, agent-a1's transcript quiet 20 min";
  /** Исполнитель agent-a1 в метаданных сессии-диспетчера, его транскрипт записан `minutes` минут назад. */
  const executorIn = (claude: string, worktreePath: string, minutes: number) =>
    subagentIn(
      claude,
      "a1",
      { agentType: "elves:executor", worktreePath, spawnDepth: 1 },
      minutes,
    );
  /** Worktree исполнителя пачки agent-a1 на ветке задачи, под блокировкой приложения; его транскрипт — `minutes` минут назад. */
  function lockedByApp(
    d: ReturnType<typeof dispatcher>,
    minutes: number,
    opts = ["-b", "exec/fix/47-x"],
    from = "main",
  ) {
    const executor = d.add(
      "agent-a1",
      ["--lock", "--reason", appLock("a1"), ...opts],
      from,
    );
    const claude = scratch();
    executorIn(claude, executor, minutes);
    return { executor, claude };
  }
  const closed47 = () => {
    const f = new FakeGitHub(REC);
    f.closed(47);
    return f;
  };

  it("worktree исполнителя закрытой задачи, заблокированный процессом приложения, чистый и влитый, без записи транскрипта агента 15 минут — очередь снимает блокировку и убирает его с веткой", () => {
    const d = dispatcher();
    const { executor, claude } = lockedByApp(d, 20);
    expect(d.cleanupLines(d.queue(closed47(), undefined, claude))).toEqual([
      `+ worktree ${executor} removed with branch exec/fix/47-x: clean, nothing outside origin/main; ${STALE}`,
    ]);
    expect(d.worktrees()).toEqual([d.work]);
    expect(git(d.work, "branch", "--list", "exec/fix/47-x")).toBe("");
  });

  // задачу worktree без ветки задачи называет выдача: исполнитель позвал задание из этого worktree
  it("worktree исполнителя без ветки задачи под блокировкой приложения: задача его выдачи закрыта, транскрипт затих — убирается", () => {
    const d = dispatcher();
    const { f, config, executor } = handedOutTo(d);
    git(d.work, "worktree", "lock", "--reason", appLock("a1"), executor);
    const claude = scratch();
    executorIn(claude, executor, 20);
    f.closed(47);
    expect(d.cleanupLines(d.queue(f, config, claude))).toEqual([
      `+ worktree ${executor} removed with branch worktree-agent-a1: clean, nothing outside origin/main; ${STALE}`,
    ]);
    expect(d.worktrees()).toEqual([d.work]);
  });

  // spec-existing #899: страховка от перекоррекции — живой агент под блокировкой приложения не тронут и до PR, и после
  it("worktree, заблокированный процессом приложения, у агента которого транскрипт пишется — очередь его не трогает", () => {
    const d = dispatcher();
    const { executor, claude } = lockedByApp(d, 2);
    expect(d.cleanupLines(d.queue(closed47(), undefined, claude))).toEqual([]);
    expect(d.worktrees()).toEqual([d.work, executor].sort());
    expect(git(d.work, "branch", "--list", "exec/fix/47-x")).toContain(
      "exec/fix/47-x",
    );
  });

  // без перегиба: живой pid приложения держит worktree открытой задачи, как бы давно ни писался транскрипт, и worktree
  // агента, о транскрипте которого метаданных нет: тишину не по чему мерить
  // spec-existing #899: страховка от перекоррекции — такую блокировку очередь держала и до PR
  it("блокировка приложения держит worktree открытой задачи и worktree агента без метаданных о транскрипте", () => {
    const d = dispatcher();
    const { executor, claude } = lockedByApp(d, 30);
    expect(
      d.cleanupLines(d.queue(new FakeGitHub(REC), undefined, claude)),
    ).toEqual([]);
    expect(d.cleanupLines(d.queue(closed47(), undefined, scratch()))).toEqual(
      [],
    );
    expect(d.worktrees()).toEqual([d.work, executor].sort());
  });

  it("worktree, заблокированный процессом приложения, с изменениями вне коммита или невлитыми коммитами — остаётся, `○`-строка с причиной", () => {
    const d = dispatcher();
    const { executor, claude } = lockedByApp(d, 20);
    writeTree(executor, { "draft.md": "черновик\n" });
    expect(d.cleanupLines(d.queue(closed47(), undefined, claude))).toEqual([
      `○ worktree ${executor} left: 1 uncommitted file; ${STALE}`,
    ]);
    d.commit(executor, "draft.md");
    expect(d.cleanupLines(d.queue(closed47(), undefined, claude))).toEqual([
      `○ worktree ${executor} left: 1 commit not in origin/main; ${STALE}`,
    ]);
    expect(d.worktrees()).toEqual([d.work, executor].sort());
    // невлитая работа держит и блокировку: её снимают только перед удалением
    expect(git(d.work, "worktree", "list", "--porcelain")).toContain(
      `locked ${appLock("a1")}`,
    );
  });

  it("`task close` задачи, чей worktree исполнителя заблокирован процессом приложения, чистый и влитый, — убирает и worktree, и локальную ветку", () => {
    const d = dispatcher();
    // исполнитель кончил на ветке задачи fix/49-x, её PR влит в main
    const { executor, claude } = lockedByApp(d, 20, [], "fix/49-x");
    const f = new FakeGitHub(REC);
    f.prs[77] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    };
    const r = task(f, ["close", "49"], REPO, {
      env: { ...inSession(scratch()).env, CLAUDE_CONFIG_DIR: claude },
      run: noActuals,
      cwd: d.work,
    });
    expect(r.code).toBe(0);
    const out = r.out.split("\n");
    expect(out).toContain(
      `+ worktree ${executor} removed with branch fix/49-x: clean, nothing outside origin/main; the app's lock is stale — #49 closed, agent-a1's transcript quiet 20 min`,
    );
    expect(out).toContain("+ remote branch fix/49-x deleted");
    expect(out.filter((l) => l.startsWith("! "))).toEqual([]);
    expect(d.worktrees()).toEqual([d.work]);
    expect(git(d.work, "branch", "--list", "fix/49-x")).toBe("");
  });
});

/**
 * Владелец по ответу «сломалось» исполнителя #545 решил перезапустить задачу, а прежний исполнитель был жив: его разбудили
 * ответы двух его фоновых субагентов (#565). Диспетчер запустил второго, задание отправило его в worktree ветки задачи —
 * и два исполнителя шли параллельно. Прежний исполнитель мёртв, только когда ни один его worktree и ни один worktree его
 * субагентов не заблокирован живым процессом и не получает коммитов: продолженного агента Claude Code не блокирует
 * (#533), живым его видно по коммитам. Его субагентов называют метаданные субагентов Claude Code (`parentAgentId`).
 */
describe("task queue не выдаёт задачу второму исполнителю при живом прежнем", () => {
  /** Давнее время коммитов и переключений: worktree, которого с тех пор не трогали, затих. */
  const LONG_AGO = "2026-01-01T00:00:00Z";
  const quietGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_COMMITTER_DATE: LONG_AGO },
    }).trim();
  /** Блокировка, которую Claude Code ставит на worktree работающего агента. */
  const lock = (pid: number, agent: string) =>
    `claude agent ${agent} (pid ${pid} start Thu Oct 15 10:10:30 2026)`;
  /** pid процесса, которого нет: блокировка осталась от приложения до перезапуска. */
  const DEAD = 99999999;

  /**
   * Задача #47 «В работе»: прежний исполнитель (agent-a1) взял её на ветку feat/47-export в своём worktree и позвал задание
   * оттуда, его субагент (agent-a2) и субагент субагента (agent-a5) — в своих worktree, о них — метаданные Claude Code;
   * новый исполнитель — agent-a3. Все затихли давно и без блокировок — живое каждый тест задаёт сам.
   */
  function restart() {
    const c = checkout("fix/49-x");
    temp.push(c.cleanup);
    // путь — как его называет git: без симлинков временного каталога (/var → /private/var на macOS)
    const work = realpathSync(c.work);
    git(work, "switch", "-q", "main");
    const add = (name: string, branch: string) => {
      const dir = path.join(work, ".claude/worktrees", name);
      quietGit(work, "worktree", "add", "-q", "-b", branch, dir, "main");
      return dir;
    };
    const f = new FakeGitHub(REC);
    f.status(47, "В работе");
    const config = scratch();
    const claude = scratch();
    const env = { ...inSession(config).env, CLAUDE_CONFIG_DIR: claude };
    const assignment = (cwd: string) =>
      task(f, ["queue", "--assignment", "47"], REPO, {
        env,
        run: noActuals,
        cwd,
      });
    const previous = add("agent-a1", "feat/47-export");
    // без перегиба: первая выдача проходит
    expect(assignment(previous).code).toBe(0);
    const sub = add("agent-a2", "worktree-agent-a2");
    const deeper = add("agent-a5", "worktree-agent-a5");
    const meta = (
      worktreePath: string,
      parentAgentId: string,
      spawnDepth: number,
    ) =>
      JSON.stringify({
        agentType: "general-purpose",
        worktreePath,
        parentAgentId,
        spawnDepth,
      });
    writeTree(claude, {
      [`projects/-work/${SESSION}/subagents/agent-a2.meta.json`]: meta(
        sub,
        "a1",
        2,
      ),
      [`projects/-work/${SESSION}/subagents/agent-a5.meta.json`]: meta(
        deeper,
        "a2",
        3,
      ),
    });
    const next = add("agent-a3", "worktree-agent-a3");
    const handOuts = () =>
      readFileSync(path.join(config, "dispatchers", `${SESSION}.tasks`), "utf8")
        .trim()
        .split("\n");
    return {
      work,
      add,
      previous,
      sub,
      deeper,
      next,
      claude,
      again: () => assignment(next),
      handOuts,
    };
  }

  it("task queue не выдаёт задачу повторно, пока жив worktree её прежнего исполнителя или его субагентов", () => {
    const r = restart();
    const refused = (line: (l: string) => boolean) => {
      const a = r.again();
      expect(a.code).toBe(1);
      const lines = a.out.split("\n");
      expect(lines.filter((l) => l.startsWith("! "))).toEqual([
        expect.anything(),
      ]);
      expect(line(lines[0]!)).toBe(true);
      expect(lines.slice(1)).toEqual([
        "Задача #47 в miroshnik/elves: у задачи жив прежний исполнитель или его субагент — строки `!` выше. Задачу не бери и ничего не меняй: " +
          "ответь диспетчеру одной строкой `ждёт прежнего исполнителя: <worktree и почему он жив>` — диспетчер перезапускает задачу, только когда " +
          "ни один worktree прежнего исполнителя и его субагентов не заблокирован живым процессом и не получает коммитов.",
      ]);
      // отказ выдачу не пишет: worktree нового исполнителя очередь уберёт, как любой затихший
      expect(r.handOuts()).toEqual([`miroshnik/elves#47 ${r.previous}`]);
    };
    // прежний исполнитель работает: Claude Code держит блокировку его worktree
    git(
      r.work,
      "worktree",
      "lock",
      "--reason",
      lock(process.pid, "agent-a1"),
      r.previous,
    );
    refused(
      (l) =>
        l ===
        `! worktree ${r.previous} (the previous executor): locked by a live process — ${lock(process.pid, "agent-a1")}`,
    );
    // он ответил «сломалось» — блокировку сняли, — а его субагент ещё работает
    git(r.work, "worktree", "unlock", r.previous);
    git(
      r.work,
      "worktree",
      "lock",
      "--reason",
      lock(process.pid, "agent-a2"),
      r.sub,
    );
    refused(
      (l) =>
        l ===
        `! worktree ${r.sub} (a subagent of agent-a1): locked by a live process — ${lock(process.pid, "agent-a2")}`,
    );
    // субагент ждёт своего субагента
    git(r.work, "worktree", "unlock", r.sub);
    git(
      r.work,
      "worktree",
      "lock",
      "--reason",
      lock(process.pid, "agent-a5"),
      r.deeper,
    );
    refused(
      (l) =>
        l ===
        `! worktree ${r.deeper} (a subagent of agent-a2): locked by a live process — ${lock(process.pid, "agent-a5")}`,
    );
    // субагенты ответили и разбудили исполнителя: продолженного Claude Code не блокирует, а коммиты в его worktree идут
    git(r.work, "worktree", "unlock", r.deeper);
    git(
      r.previous,
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "work",
    );
    refused(
      (l) =>
        l ===
        `! worktree ${r.previous} (the previous executor): HEAD moved 0 min ago (a commit or a switch), quiet after 15`,
    );
  });

  // субагент без своего worktree работает в каталоге прежнего исполнителя (#571): ни блокировки, ни коммитов — пишется его транскрипт
  it("прежний исполнитель затих, а его субагент без своего worktree работает в его каталоге — задание не выдаётся", () => {
    const r = restart();
    const subagents = path.join(
      r.claude,
      `projects/-work/${SESSION}/subagents`,
    );
    writeTree(subagents, {
      "agent-a6.meta.json": JSON.stringify({
        agentType: "general-purpose",
        parentAgentId: "a1",
        spawnDepth: 2,
      }),
      "agent-a6.jsonl": "{}\n",
    });
    const a = r.again();
    expect(a.code).toBe(1);
    expect(a.out.split("\n").filter((l) => l.startsWith("! "))).toEqual([
      `! worktree ${r.previous} (the previous executor): subagent agent-a6 works in it without a worktree of its own — its transcript written 0 min ago, quiet after 15`,
    ]);
    expect(r.handOuts()).toEqual([`miroshnik/elves#47 ${r.previous}`]);
  });

  // без перегиба: перезапуск, ради которого задание его и печатает, — прежний исполнитель затих; живые агенты других задач не держат
  it("прежний исполнитель и его субагенты затихли — задание выдаётся снова, живые агенты других задач его не держат", () => {
    const r = restart();
    // приложение перезапустилось: блокировку держит процесс, которого нет
    git(
      r.work,
      "worktree",
      "lock",
      "--reason",
      lock(DEAD, "agent-a1"),
      r.previous,
    );
    git(r.work, "worktree", "lock", "--reason", lock(DEAD, "agent-a2"), r.sub);
    git(
      r.work,
      "worktree",
      "lock",
      "--reason",
      lock(DEAD, "agent-a5"),
      r.deeper,
    );
    // исполнитель другой задачи работает
    const other = r.add("agent-a4", "feat/48-other");
    git(
      r.work,
      "worktree",
      "lock",
      "--reason",
      lock(process.pid, "agent-a4"),
      other,
    );
    const a = r.again();
    expect(a.code).toBe(0);
    expect(a.out.split("\n").filter((l) => l.startsWith("! "))).toEqual([]);
    expect(a.out.split("\n")[1]).toStartWith(
      "Задача уже «В работе» и у неё есть ветка `feat/47-export` — это перезапуск",
    );
    expect(r.handOuts()).toEqual([
      `miroshnik/elves#47 ${r.previous}`,
      `miroshnik/elves#47 ${r.next}`,
    ]);
  });
});

/**
 * Облачные сессии Claude Code владелец убрал из флоу (#837): их ветка жила почти в каждой команде, а работали в них
 * вполсилы — без GraphQL, доски и локального `task close`. Исполнитель диспетчера — субагент или сессия приложения;
 * облачного у очереди нет, и `--cloud` — неизвестный флаг: отказ парсера кодом 2 до выдачи, а не бриф, по которому
 * облачная сессия упёрлась бы в отказ скриптов флоу.
 */
describe("Исполнитель диспетчера — субагент или сессия приложения", () => {
  it("`task queue` не знает исполнителя `--cloud`", () => {
    const config = scratch();
    const r = task(
      new FakeGitHub(REC),
      ["queue", "--assignment", "47", "--cloud"],
      REPO,
      { ...inSession(config), cwd: elsewhere() },
    );
    expect(r.code).toBe(2);
    expect(r.err.split("\n")[0]).toBe(
      "error: task queue: no option --cloud; its options: --epic, --tasks, --type, --priority, --repo, --assignment, --session, --main, --watch",
    );
    expect(r.out).toBe("");
    // выдачи нет: очередь не ждёт исполнителя, которого не будет
    expect(
      existsSync(path.join(config, "dispatchers", `${SESSION}.tasks`)),
    ).toBe(false);
  });

  /**
   * Исполнитель — агент плагина Elves `elves:executor` (#860): свой worktree и фон держит его определение
   * (`agents/executor.md`), а не параметры, которые диспетчер повторял в каждом вызове `Agent`. Это форма вызова, не
   * новая возможность диспетчера (#843): строка `Next:` очереди и вопрос «queue #N?» называют агента, справка и канон —
   * тоже, без прежних параметров вызова.
   */
  it("Задание исполнителя называет агента плагина", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    // каталог с языком проекта, но не чекаут: очередь не трогает worktree репозитория, где идёт тест
    const dir = scratch();
    writeTree(dir, { ".agents/elves.json": '{ "language": "ru" }\n' });
    const r = task(f, ["queue", "--epic", "45"], REPO, {
      ...inSession(scratch()),
      cwd: dir,
    });
    expect(r.code).toBe(0);
    expect(r.out.split("\n").at(-1)).toStartWith(
      `Next: each ready task above — ${EXECUTOR_AGENT} while fewer than`,
    );
    const agent = readFileSync(path.join(ROOT, "agents/executor.md"), "utf8");
    const front = /^---\n([\s\S]*?)\n---\n/.exec(agent)![1]!;
    expect(
      front
        .split("\n")
        .filter((l) => /^(?:name|isolation|background):/.test(l)),
    ).toEqual(["name: executor", "isolation: worktree", "background: true"]);
    for (const file of ["claude/CLAUDE.md", "skills/github/SKILL.md"]) {
      expect({
        file,
        agent: flowText(file).includes("elves:executor"),
      }).toEqual({ file, agent: true });
      expect({
        file,
        params: /`Agent` with `isolation: "worktree"`/.test(flowText(file)),
      }).toEqual({ file, params: false });
    }
  });

  /**
   * #1012: без `tools` агент наследовал всё, что подключено к сессии, — имена инструментов каждого коннектора и список
   * скиллов, — и они шли в каждый его ход. Из MCP-серверов исполнителю нужен один — встроенный браузер приложения.
   */
  it("у агента elves:executor есть список tools, и в нём нет инструментов коннекторов", () => {
    const tools = executorTools();
    expect(tools.filter((t) => t.startsWith("mcp__"))).toEqual([
      "mcp__Claude_Browser__*",
    ]);
    const own = tools.filter((t) => !t.startsWith("mcp__"));
    expect(own).toContain("Bash");
    // имя целиком: шаблон вроде `*` вернул бы и коннекторы
    expect(own.filter((t) => !/^[A-Z][A-Za-z]+$/.test(t))).toEqual([]);
    // список скиллов дороже остального — скилл исполнитель читает файлом, и об этом говорит тело агента
    expect(own).not.toContain("Skill");
    expect(flowText("agents/executor.md")).toContain(
      "`~/.claude/skills/elves/skills/<name>/SKILL.md`",
    );
  });
});

/** Инструменты агента исполнителя — поле `tools` его frontmatter, имена через запятую; поля нет — пусто. */
const executorTools = (): string[] => {
  const agent = readFileSync(path.join(ROOT, "agents/executor.md"), "utf8");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(agent)![1]!;
  const { tools = "" } = Bun.YAML.parse(front) as { tools?: string };
  return tools
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
};

/** Корень клона: канон, скиллы и их скрипты — то, что читает агент и что печатают команды. */
const ROOT = path.resolve(import.meta.dir, "../../..");
/** Текст файла клона в одну строку: фраза канона, перенесённая по строкам, ищется целиком. */
const flowText = (file: string) =>
  readFileSync(path.join(ROOT, file), "utf8").replace(/\s+/g, " ");
/**
 * Файлы флоу — корневые документы и всё в каталогах канона, скиллов и установщика — пути от корня клона, те, что
 * попадают в коммит: страницы `docs/spec` после локального `spec:doc` называют фразы из названий тестов.
 */
const flowFiles = () =>
  committedFiles(ROOT, [
    "AGENTS.md",
    "README.md",
    "claude",
    "docs",
    "skills",
    "bin",
  ]);

/**
 * Другую задачу сессия отдавала карточкой новой сессии: её запускал владелец кликом, и сессия о ней больше не знала
 * (#546). Канон, скиллы и их скрипты — источник всего, что агент читает и что печатают команды, — её больше не
 * предлагают: только вопрос владельцу, ставить ли задачу в очередь (на новый эпик — запускать ли диспетчера), а «да» —
 * исполнитель, фоновый субагент этой же сессии. Вопрос печатает скрипт — отказ `task start` и строка `task new` в сессии
 * с задачей, — канон называет его механизм (#846).
 */
describe("Другая задача — вопрос о постановке в очередь, а не карточка новой сессии", () => {
  it("канон, скиллы и вывод скриптов не предлагают чип — только вопрос о постановке в очередь", () => {
    const files = flowFiles();
    expect(files.length).toBeGreaterThan(40);
    expect(files.filter((f) => /\bchips?\b|чип/i.test(flowText(f)))).toEqual(
      [],
    );
    expect(flowText("AGENTS.md")).toContain(
      "`github task start` pins the task to the session and refuses another one with the question «queue #N?»",
    );
    const script = flowText("skills/github/scripts/github.ts");
    expect(script).toContain("the question to the owner «queue #${number}?»");
    expect(script).toContain(
      "the question to the owner «run the dispatcher on epic #${number}?»",
    );
  });
});

/**
 * Предел исполнителей держит машину (#611): они делят её процессор, память, порты и очередь `slot`. Сколько их —
 * мощность машины (#779: `machine.json`, иначе по ядрам и памяти; `task queue` называет число), а не зашитое «три»;
 * облачных исполнителей с их пределом нет (#837). Число из запроса владельца заменяет предел. Фраза — в одном доме, в
 * `SKILL.md` скилла `github` (#964): справочник её не повторяет, канон называет `github task queue` (#846).
 */
describe("Предел исполнителей диспетчера — мощность машины", () => {
  const LIMIT =
    "at most as many executors as the machine allows; a number from the owner replaces this limit";

  it("предел исполнителей диспетчера — мощность машины — называет SKILL.md скилла github, справочник его не повторяет", () => {
    expect(
      ["skills/github/SKILL.md", "skills/github/reference.md"].filter((f) =>
        flowText(f).includes(LIMIT),
      ),
    ).toEqual(["skills/github/SKILL.md"]);
  });
});

/**
 * Перед каждым запуском исполнителя диспетчер читает `get_usage` (#815). Правило проверяло пятичасовое окно, а у тарифа
 * его больше нет: `get_usage` отдаёт недельные окна — общее и по моделям — и extra usage, так что диспетчер либо не
 * останавливался никогда, либо читал порог по-своему. Владелец решил 2026-11-12: стоп — любое окно на 85% и выше, кроме
 * окна модели, на которой исполнители не идут (в замере окно другой модели стояло на 99%, а общее — на 73%); порог по темпу
 * недели — отдельной задачей, если 85% окажется поздно. Extra usage стоп не снимает: деньги сверх тарифа — решение
 * владельца, после его «да» запуски идут до 85% месячного лимита. Без лимитов тарифа (`not_applicable`: API-ключ, Bedrock,
 * Vertex, шлюз) — по ёмкости машины; лимиты не прочитались (`unavailable`) и повтор не помог — новых нет: запуск мог бы
 * пройти по исчерпанному окну. Правило — в справочнике `github` («The plan limit before a launch»), скилл ссылается на него; окно в правиле не
 * названо по длине — так окно, которое тариф добавит, тоже останавливает запуск.
 */
describe("Диспетчер · лимит перед запуском исполнителя — по окнам get_usage", () => {
  /** Правило лимита в справочнике — от «Before each launch call `get_usage`» до следующего раздела. */
  const RULE =
    /Before each launch call `get_usage`.*?(?= ## )/.exec(
      flowText("skills/github/reference.md"),
    )?.[0] ?? "";

  it("Диспетчер не запускает нового исполнителя, когда общее недельное окно на пороге или выше", () => {
    expect(RULE).toContain(
      "**A window is at 85% or more:** start no new executors and let the running ones finish.",
    );
    expect(flowText("skills/github/SKILL.md")).toContain(
      'Check the limits of the plan first: `reference.md`, "The plan limit before a launch"',
    );
  });

  it("Окно модели, на которой исполнители не идут, запуск не останавливает", () => {
    expect(RULE).toContain(
      "The window of a model that the executors don't run on (`Weekly · <model>`) doesn't count. They run on the dispatcher's model unless the launch names another.",
    );
  });

  it("Исчерпанные окна при включённом extra usage останавливают запуск; после «да» владельца на extra usage — по порогу месячного лимита", () => {
    expect(RULE).toContain(
      "**Extra usage doesn't lift the stop,** because money past the plan is the owner's decision.",
    );
    expect(RULE).toContain(
      "After the owner's «yes» launch until `plan.extraUsage.percentUsed` is at 85%",
    );
  });

  it("Без данных о лимитах (`not_applicable`) диспетчер запускает исполнителей по ёмкости машины", () => {
    expect(RULE).toContain(
      "**`not_applicable`** (an API key, Bedrock, Vertex, a gateway) means that the plan has no limits; the machine's capacity sets the number of executors.",
    );
  });

  it("Без данных о лимитах (`unavailable`, повтор не помог) диспетчер новых исполнителей не запускает", () => {
    expect(RULE).toContain(
      "**`unavailable`:** ask again if its note says that this helps. Otherwise start no new executors, let the running ones finish and write `Remaining: N tasks, limits unavailable`.",
    );
  });

  it("Строка Remaining называет сработавшее окно и остаток extra usage", () => {
    expect(RULE).toContain(
      "`Remaining: N tasks, the limit: <its label> <percent>%, extra usage <percent>% of <monthly limit>`",
    );
    expect(RULE).toContain(
      "`Remaining: N tasks, the limit: extra usage <percent>%`",
    );
  });

  it("Пятичасовое окно нигде во флоу не упоминается", () => {
    const flow = flowFiles();
    expect(flow).toContain("skills/github/reference.md");
    expect(flow.filter((f) => /\b(5|five)[- ]hour/i.test(flowText(f)))).toEqual(
      [],
    );
  });
});

/**
 * Задачу другого проекта диспетчер выдаёт сессией приложения (`start_session`) в папке проекта: субагент работает в
 * worktree репозитория диспетчера. Сессия-исполнитель в режиме auto архивирует себя сама после «Всё сделано. Сессию можно
 * закрывать.», но не всегда (#621): кончила вопросом владельцу, а ответ ушёл диспетчеру; последний ход — ожидание деплоя,
 * после которого строка не дошла до архивации. Завершённые сессии копились в списке, пока владелец не закрывал их руками.
 * Владелец решил: диспетчер архивирует их сам, если проект сессии в режиме auto. Сессию с живой фоновой работой — нет
 * (архивация ей отказала бы), с вопросом владельцу без ответа — тоже нет: архивная уходит из списка, и вопрос в её
 * последнем ответе владелец не прочтёт. Правило — одной фразой в `SKILL.md` скилла `github`; шаг называет `Next:` очереди — её диспетчер читает после каждого ответа исполнителя, а канон
 * называет `github task queue` (#846).
 */
describe("Диспетчер архивирует свои завершённые сессии-исполнители в режиме auto", () => {
  /** Правило — предложениями в `SKILL.md`, те же три части печатает шаг очереди. */
  const RULE = {
    archive:
      "In an auto project the dispatcher archives an executor session whose task is closed",
    busy: "unless it still works in the background or waits for the owner's answer",
    owner: "Outside auto the owner closes it",
  };
  const ARCHIVE =
    "an executor session whose task closed — the dispatcher archives it in an auto project";
  const BUSY =
    "not one still working in the background or awaiting the owner's answer";
  const OWNER = "outside auto the owner closes it";
  const skill = flowText("skills/github/SKILL.md");
  /** Каталог с языком проекта, но не чекаут: очередь не трогает worktree репозитория, где запущен тест. */
  const projectDir = () => {
    const dir = scratch();
    mkdirSync(path.join(dir, ".agents"));
    writeFileSync(
      path.join(dir, ".agents/elves.json"),
      '{ "language": "ru" }\n',
    );
    return dir;
  };
  /** Последний шаг очереди диспетчера при каждом её исходе: есть готовые, только в работе, пусто. */
  const steps = () =>
    (["Бэклог", "В работе", null] as const).map((status) => {
      const f = new FakeGitHub(REC);
      if (status) f.status(47, status);
      else f.closed(47);
      const r = task(f, ["queue", "--epic", "45"], REPO, {
        ...inSession(scratch()),
        cwd: projectDir(),
      });
      expect(r.code).toBe(0);
      return r.out.split("\n").at(-1)!;
    });

  it("Диспетчер в режиме auto архивирует сессию-исполнителя, чья задача закрыта, а сессия осталась в списке", () => {
    expect(skill).toContain(RULE.archive);
    const [ready, running, empty] = steps();
    expect(ready).toStartWith("Next: each ready task above");
    expect(running).toStartWith("Next: no ready tasks");
    expect(empty).toStartWith("Queue is empty");
    expect(
      [ready, running, empty].filter((l) => !l!.includes(ARCHIVE)),
    ).toEqual([]);
    // пустая очередь: сначала сессии-исполнители, потом итог диспетчера и его последняя строка
    expect(empty!.indexOf(ARCHIVE)).toBeLessThan(
      empty!.indexOf("the dispatcher's summary"),
    );
  });

  it("Сессию-исполнителя проекта не в режиме auto диспетчер не архивирует — её закрывает владелец", () => {
    expect(skill).toContain(RULE.owner);
    expect(steps().filter((l) => !l.includes(OWNER))).toEqual([]);
  });

  it("Сессию, которая ждёт ответа владельца или ещё работает в фоне, диспетчер не архивирует", () => {
    expect(skill).toContain(RULE.busy);
    expect(steps().filter((l) => !l.includes(BUSY))).toEqual([]);
  });

  it("канон называет исполнителя задачи другого проекта — сессию приложения, а не пишет, что её ещё не выдают", () => {
    const files = flowFiles().filter((f) => f.endsWith(".md"));
    expect(files.length).toBeGreaterThan(10);
    expect(
      files.filter((f) =>
        /aren't given out yet|a server flag/.test(flowText(f)),
      ),
    ).toEqual([]);
    // ядро канона — в бюджете слов: исполнителей диспетчера по видам называет скилл `github`
    expect(flowText("skills/github/SKILL.md")).toContain(
      "**A task of another project** gets an app session in that project's folder",
    );
  });

  it("claude/CLAUDE.md: сессию-исполнителя диспетчер архивирует archive_session по её id, отказ не повторяет", () => {
    expect(flowText("claude/CLAUDE.md")).toContain(
      'in auto mode `archive_session` with `self` is the last action after the "can be closed" line, once `TaskStop` stopped my own ' +
        "background tasks, and a dispatcher archives an executor session with its id; a refused archive is left to the owner.",
    );
  });
});

/**
 * Задачу другого проекта диспетчер выдаёт сессией приложения (`start_session`) в папке проекта (#621), а задания для неё у
 * скриптов не было (#624): `--assignment N` печатает задание субагента — сессию не называть, CI ждать обычным вызовом,
 * последнюю строку не писать, — а сессии нужно обратное. При переезде четырёх проектов на тонкий флоу диспетчер писал
 * промпты сессий руками. `--assignment N --session` печатает диспетчер: промпт сессии — строки задания как есть, `Next:` —
 * как её запустить; выдача записана у диспетчера, и очередь не отдаёт задачу второму исполнителю.
 */
describe("task queue --assignment N --session — задание сессии-исполнителя приложения", () => {
  const projectDir = () => {
    const dir = scratch();
    mkdirSync(path.join(dir, ".agents"));
    writeFileSync(
      path.join(dir, ".agents/elves.json"),
      '{ "language": "ru" }\n',
    );
    return dir;
  };
  /** Промпт сессии-исполнителя — строки до `Next:`; `Next:` — как диспетчеру её запустить. */
  const prompt = (f: FakeGitHub, config = scratch()) => {
    const r = task(f, ["queue", "--assignment", "47", "--session"], REPO, {
      ...inSession(config),
      cwd: projectDir(),
    });
    expect(r.code).toBe(0);
    const lines = r.out.split("\n");
    return {
      lines: lines.filter((l) => !l.startsWith("Next:")),
      next: lines.filter((l) => l.startsWith("Next:")).join("\n"),
    };
  };

  it("Задание сессии-исполнителя велит назвать сессию по задаче, ждать CI фоновой командой и закончить последней строкой по режиму проекта", () => {
    const f = new FakeGitHub(REC);
    const { lines } = prompt(f);
    expect(lines[0]).toStartWith(
      "Задача #47 «GitHub · Задача одной командой — github task» в miroshnik/elves (эпик #45): ты сессия-исполнитель сессии-диспетчера — " +
        "сделай задачу целиком по канону этого проекта, в его режиме (его печатает `check`; не в auto — коммит, пуш и мерж по «да» владельца):",
    );
    expect(lines).toContain("Ты сессия, а не субагент:");
    expect(lines).toContain(
      "- назови сессию `#47 GitHub · Задача одной командой — github task` (`set_session_title`), как только взял задачу, — по имени `actuals` привяжет сессию к задаче;",
    );
    expect(lines.find((l) => l.startsWith("- CI и деплой"))).toMatch(
      /^- CI и деплой жди фоновой командой — `bash \S+\/skills\/ci-wait\/scripts\/ci-wait\.sh pr <PR>` \(после мержа — `merged <PR>`\): её завершение будит сессию;/,
    );
    expect(lines.at(-1)).toBe(
      "- конец — последняя строка канона («Всё сделано. Сессию можно закрывать.» · «Всё сделано, но есть вопросы: …» · «Осталось: …»), " +
        "в режиме auto после «Всё сделано. Сессию можно закрывать.» — архивация сессии по канону: конец каждого твоего хода диспетчер читает как твой ответ.",
    );
    // строки субагента говорят сессии обратное: не называть, не в фоне, без последней строки, ответ одной строкой
    const text = lines.join("\n");
    for (const subagent of [
      "Ты субагент, а не сессия:",
      "не в фоне",
      "--timeout 540",
      "не пиши — это делает диспетчер",
      "Ответ диспетчеру — одной строкой",
    ])
      expect(text).not.toContain(subagent);
    expect(f.mutations).toEqual([]);
  });

  it("Задача, выданная сессии-исполнителю, в очереди диспетчера — в работе, а не готовая", () => {
    const f = new FakeGitHub(REC);
    f.status(47, "Бэклог");
    const config = scratch();
    const queue = () =>
      task(f, ["queue", "--epic", "45"], REPO, {
        ...inSession(config),
        cwd: projectDir(),
      })
        .out.split("\n")
        .filter((l) => !l.startsWith("  "));
    expect(queue()[1]).toBe(`+ #47 «${f.issue(47).title}»`);
    prompt(f, config);
    expect(
      readFileSync(
        path.join(config, "dispatchers", `${SESSION}.tasks`),
        "utf8",
      ),
    ).toBe("miroshnik/elves#47 @session\n");
    expect(queue().slice(0, 2)).toEqual([
      "Queue miroshnik/elves (epic #45): ready 0, «В работе» 1, not ready 0",
      `= #47 «${f.issue(47).title}» — handed out to an app executor session of this session (start_session) — the end of each of its turns comes as the app's note`,
    ]);
    expect(f.mutations).toEqual([]);
  });

  it("Next: задания сессии — start_session в папке проекта со своим worktree, промпт — строки задания как есть, по концу её хода — очередь", () => {
    const { lines, next } = prompt(new FakeGitHub(REC));
    expect(next).toStartWith(
      'Next: the lines above — the executor session\'s prompt as is: start_session, initiation "user_asked", cwd — the folder of the miroshnik/elves checkout on this machine (not a worktree), ' +
        "use_worktree true, background — the first line above; keep the session's id it returns. " +
        "The end of each of its turns comes as the app's note, like an executor's answer — task queue again: in a queue of miroshnik/elves the task is =; ",
    );
    expect(next).toContain(
      "an executor session whose task closed — the dispatcher archives it in an auto project",
    );
    // промпт сессии — без путей и шагов диспетчера
    expect(lines.filter((l) => /start_session|use_worktree/.test(l))).toEqual(
      [],
    );
  });

  it("--session — только с --assignment", () => {
    const alone = task(
      new FakeGitHub(REC),
      ["queue", "--epic", "45", "--session"],
      REPO,
      { cwd: projectDir() },
    );
    expect(alone.code).toBe(2);
    expect(alone.err).toBe(
      "error: --session — only with --assignment <N>: the prompt of one task's app executor session",
    );
  });
});

/**
 * В проекте без auto исполнитель диспетчера мержил PR задачи сам на зелёных проверках (#667): задание велело «как сессия
 * в режиме auto», и владелец, не говоривший «да» этому мержу, узнавал о нём постфактум — из ответа исполнителя
 * диспетчеру. Владелец решил: режим проекта — его явное решение, а «сделай эпик» — просьба про объём работы, не согласие
 * на каждый мерж. Исполнитель сам ведёт коммиты, push в ветку задачи, PR, CI и `pr premerge`; перед `gh pr merge`
 * отвечает «вопрос: мерж PR #N?» с итогом premerge и мержит по «да» владельца, пересланному диспетчером; мерж выпуска
 * пачки — тоже по «да».
 */
describe("Исполнитель диспетчера в проекте без auto мержит по «да» владельца", () => {
  const MERGE =
    "- проект без auto: коммиты, push в ветку задачи, PR, CI и `pr premerge` — сам; перед `gh pr merge` остановись и ответь диспетчеру `вопрос: мерж PR #<PR>? <итог pr premerge>`; " +
    "«да» владельца пришлёт сюда же диспетчер — тогда снова `pr premerge` (база могла уйти), мерж и шаги после него;";
  const ASK =
    "the project is without auto: each executor's merge waits for the owner's «yes» — its answer «question: merge PR #N? …» goes to the owner, the «yes» to the same executor with SendMessage";
  /** Каталог проекта, но не чекаут: режим — в его .agents/elves.json. */
  const projectIn = (auto: boolean) => {
    const dir = scratch();
    writeTree(dir, {
      ".agents/elves.json":
        JSON.stringify({ language: "ru", ...(auto ? { auto: true } : {}) }) +
        "\n",
    });
    return dir;
  };
  /** Задания исполнителей проекта: субагента и субагента пачки (маркер диспетчера с её веткой). */
  const assignments = (auto: boolean) => {
    const cwd = projectIn(auto);
    const batch = scratch();
    writeTree(batch, {
      [`dispatchers/${SESSION}`]: `bun --no-env-file github.ts task queue --epic 45 --repo ${REPO}\nbatch ${REPO} batch/2026-10-22-1\n`,
    });
    const lines = (io: Partial<Io>, ...more: string[]) => {
      const r = task(
        new FakeGitHub(REC),
        ["queue", "--assignment", "47", ...more],
        REPO,
        { ...io, cwd },
      );
      expect(r.code).toBe(0);
      return r.out.split("\n");
    };
    return { plain: lines({}), batched: lines(inSession(batch)) };
  };

  it("задание исполнителя в проекте без auto останавливает его перед мержем вопросом диспетчеру", () => {
    const { plain, batched } = assignments(false);
    expect(batched[0]).toContain("задача идёт в пачку `batch/2026-10-22-1`");
    for (const lines of [plain, batched]) {
      expect(lines[0]).toContain(
        "по канону, в режиме проекта, без auto — мерж по «да» владельца: `",
      );
      expect(lines[0]).not.toContain("в режиме auto");
      // вопрос о мерже — сразу за ожиданием CI, до строк о шагах после мержа
      expect(lines.indexOf(MERGE)).toBe(
        lines.findIndex((l) => l.startsWith("- CI ")) + 1,
      );
    }
  });

  it("задание исполнителя в auto-проекте мержит задачу на зелёных проверках без вопроса", () => {
    const { plain, batched } = assignments(true);
    for (const lines of [plain, batched]) {
      expect(lines[0]).toContain("по канону, как сессия в режиме auto: ");
      expect(lines.filter((l) => l.includes("по «да» владельца"))).toEqual([]);
    }
    expect(plain[0]).toContain(
      "зелёный CI, `pr premerge`, мерж, деплой, актуализация эпика",
    );
  });

  it("`task queue` в проекте без auto сообщает диспетчеру, что мерж каждой задачи ждёт «да» владельца", () => {
    /** Последний шаг очереди при каждом её исходе: есть готовые, только в работе, пусто. */
    const step = (auto: boolean, status: string | null) => {
      const f = new FakeGitHub(REC);
      if (status) f.status(47, status);
      else f.closed(47);
      const r = task(f, ["queue", "--epic", "45"], REPO, {
        ...inSession(scratch()),
        cwd: projectIn(auto),
      });
      expect(r.code).toBe(0);
      return r.out.split("\n").at(-1)!;
    };
    const steps = (auto: boolean) =>
      [step(auto, "Бэклог"), step(auto, "В работе"), step(auto, null)] as const;
    const [ready, running, empty] = steps(false);
    expect(ready).toContain(
      `After each executor's answer — task queue again: new tasks get in; ${ASK}; `,
    );
    expect(running).toContain(
      `wait for the executors' answers; after each — task queue again; ${ASK}; `,
    );
    // очередь пуста — ничей мерж не ждёт
    expect(empty).not.toContain(ASK);
    expect(steps(true).filter((l) => l.includes("without auto"))).toEqual([]);
  });

  it("`batch release` в проекте без auto мержит выпуск по «да» владельца", () => {
    const { work, f, config, name } = started();
    mergeIntoBatch(
      work,
      name,
      "feat/47-export",
      "export.txt",
      "feat(github): экспорт",
    );
    f.prs[300] = batchPr(47, "feat/47-export", name);
    /** Что стоит в шагах выпуска между `pr premerge` с кодом 0 и мержем. */
    const before = (r: { code: number; out: string }) => {
      expect(r.code).toBe(0);
      return / code 0 — (.*)gh pr merge \d+ --rebase as a separate call\. /.exec(
        r.out.split("\n").at(-1)!,
      )?.[1];
    };
    expect(before(release(f, work, config))).toBe(
      "the owner's «yes» (the project is without auto) — then ",
    );
    // проект в режиме auto: PR выпуска открыт — те же шаги, мерж на зелёных проверках без вопроса
    writeTree(work, {
      ".agents/elves.json":
        JSON.stringify({ language: "ru", batch: true, auto: true }) + "\n",
    });
    expect(before(release(f, work, config))).toBe("");
  });
});

/**
 * #668: хвост задачи от `gh pr create` до конца — медиана 18 ходов на пиковом контексте, ≈19 из них — механика флоу:
 * push, PR со spec-diff и `pr labels`, ожидание CI, `pr premerge`, мерж, ожидание деплоя, `epic refresh`, субагент,
 * `task close`. `task finish` делает её одной возобновляемой командой: каждый вызов — что готово, затем состояние и
 * следующий шаг; мерж остаётся отдельным вызовом `gh pr merge` — на него опирается правило разрешений владельца.
 */
describe("task finish доводит задачу от ветки до закрытия одной возобновляемой командой", () => {
  const SPEC = "## Спецификация\n\n+ экспорт счёта в PDF";
  const RESULT = [
    "RESULT: PASS",
    "RESULT: FAIL tests",
    "RESULT: TIMEOUT 3/5 done",
    "RESULT: ERROR conflict with main",
  ];
  /** Участок `task finish` в теле PR (#1008) — между его строками, на GitHub они не видны. */
  const own = (text: string) =>
    `<!-- elves:task-finish -->\n${text}\n<!-- /elves:task-finish -->`;
  /** Чекаут на ветке задачи с одним коммитом, как после проверок перед коммитом; push в нём делает `task finish` (`auto`). */
  function onBranch(
    branch = "feat/49-invoice-export",
    subject = "feat(github): экспорт счёта в PDF",
    auto = true,
    at?: string,
  ) {
    const { work, main } = worktree(REPO, auto, at);
    git(work, "switch", "-q", "-c", branch, "--no-track", "origin/main");
    gitRepo(work, { init: false }).commit({ "export.txt": "pdf\n" }, subject);
    return { work, main };
  }
  /**
   * Вызов `task finish`: ci-wait — подпроцесс bash, его коды по очереди (`ci` — PR, `deploy` — мерж; кончились — PASS),
   * spec-diff и actuals — подпроцессы bun, git — настоящий.
   */
  function finish(
    f: FakeGitHub,
    args: string[],
    o: {
      cwd: string;
      ci?: number[];
      deploy?: number[];
      config?: string;
      env?: Record<string, string>;
      spec?: string;
    },
  ) {
    const waits: string[][] = [];
    const actuals: string[][] = [];
    const stacks: string[][] = [];
    const run = githubOrigin((cmd: string, a: string[], cwd?: string) => {
      if (cmd === "bash") {
        waits.push(a.slice(1));
        const code = (a[1] === "pr" ? o.ci : o.deploy)?.shift() ?? 0;
        return {
          status: code,
          stdout: `12:00:00 +1m checks: 3/5 done\n${RESULT[code]}\n`,
          stderr: "",
        };
      }
      if (cmd === "bun")
        return a.some((x) => x.endsWith("spec-diff.ts"))
          ? { status: 0, stdout: `${o.spec ?? SPEC}\n`, stderr: "" }
          : (isTaskEnv(a) ? stacks.push(taskEnvArgs(a)) : actuals.push(a),
            { status: 0, stdout: "", stderr: "" });
      return realRun(cmd, a, cwd);
    });
    const config = o.config ?? scratch();
    const r = task(f, ["finish", ...args], REPO, {
      run,
      cwd: o.cwd,
      env: {
        ELVES_CONFIG_DIR: config,
        ELVES_SPEC_DIFF: OUTSIDE_SPEC,
        ...o.env,
      },
    });
    return {
      ...r,
      waits,
      actuals,
      stacks,
      config,
      last: r.out.split("\n").at(-1)!,
    };
  }
  const created = (f: FakeGitHub) =>
    f.rest
      .filter((x) => x.method === "POST" && x.route.endsWith("/pulls"))
      .map((x) => x.payload);
  const merge = (f: FakeGitHub, pr: number) =>
    Object.assign(f.prs[pr]!, { merged: true, state: "MERGED" });

  it("task finish от готовой ветки доводит задачу до команды мержа за один вызов при зелёном CI", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    const r = finish(f, ["49"], { cwd: work });
    expect(r.err).toBe("");
    expect(r.code).toBe(1);
    expect(created(f)).toEqual([
      {
        title: "feat(github): экспорт счёта в PDF",
        head: "feat/49-invoice-export",
        base: "main",
        body: `${own(`${SPEC}\n\nCloses #49`)}\n`,
      },
    ]);
    expect(
      git(work, "ls-remote", "--heads", "origin", "feat/49-invoice-export"),
    ).toStartWith(git(work, "rev-parse", "HEAD"));
    expect(r.out).toContain("PR #1 → #49: no decisions in the diff");
    expect(r.waits).toHaveLength(1);
    expect(r.waits[0]!.slice(0, 4)).toEqual(["pr", "1", "--repo", REPO]);
    expect(r.out).toContain(
      "✅ merge: main hasn't moved since the CI of PR #1",
    );
    expect(r.last).toStartWith(
      "Next: gh pr merge 1 --rebase — a separate call, no cd or pipeline",
    );
  });

  /**
   * #1008: команду за хвост зовут несколько раз, и каждый вызов заменял тело PR своим — абзац «что меняется и зачем»,
   * дописанный между вызовами, исполнитель возвращал дважды. Своё `task finish` держит отдельным участком тела.
   */
  it("Повторный `task finish` сохраняет текст, который дописан в описание PR, и обновляет в нём только раздел спеки и `Closes #N`", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    finish(f, ["49"], { cwd: work, ci: [2] });
    const patched = () => f.rest.filter((x) => x.method === "PATCH").length;
    // текст — до участка и после него; веб-форма GitHub отдаёт тело с CRLF
    const why = "Счёт выгружают в PDF: его ждёт бухгалтерия.";
    const signed = "Проверено на счёте за ноябрь.";
    f.prs[1]!.body = `${why}\n\n${f.prs[1]!.body}\n${signed}\n`.replaceAll(
      "\n",
      "\r\n",
    );
    const same = finish(f, ["49"], { cwd: work, ci: [2] });
    expect(same.out).toContain("= PR #1 into main: the body is current");
    expect(patched()).toBe(0);
    // спека PR сменилась — меняется только участок
    const spec = `${SPEC}\n+ экспорт счёта в CSV`;
    const r = finish(f, ["49"], { cwd: work, spec });
    expect(r.out).toContain(
      "+ PR #1 into main: the body updated — spec-diff and Closes #49, the rest of its text as it was",
    );
    expect(f.prs[1]!.body).toBe(
      `${why}\n\n${own(`${spec}\n\nCloses #49`)}\n\n${signed}\n`,
    );
    expect(patched()).toBe(1);
    // тело заменили целиком, без участка: он встаёт после текста, Closes #N — снова в теле
    f.prs[1]!.body = why;
    finish(f, ["49"], { cwd: work, spec });
    expect(f.prs[1]!.body).toBe(`${why}\n\n${own(`${spec}\n\nCloses #49`)}\n`);
    // PR, открытый до участков: то же самое своё в теле становится участком на месте, а не вторым разделом спеки
    f.prs[1]!.body = `${spec}\n\nCloses #49\n\n${signed}\n`;
    finish(f, ["49"], { cwd: work, spec });
    expect(f.prs[1]!.body).toBe(
      `${own(`${spec}\n\nCloses #49`)}\n\n${signed}\n`,
    );
  });

  it("участок `task finish` без одной из своих строк — текст вокруг него не пропадает", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    finish(f, ["49"], { cwd: work, ci: [2] });
    const [start, end] = own("\n").split(/\n+/) as [string, string];
    const section = own(`${SPEC}\n\nCloses #49`);
    for (const torn of [
      `${start}\nтекст под началом`,
      `текст над концом\n${end}`,
      `${end}\nтекст между\n${start}`,
    ]) {
      f.prs[1]!.body = torn;
      finish(f, ["49"], { cwd: work, ci: [2] });
      expect(f.prs[1]!.body).toBe(`${torn}\n\n${section}\n`);
      // и дальше обновляется он, а не всё от уцелевшей строки
      const spec = `${SPEC}\n+ ещё`;
      finish(f, ["49"], { cwd: work, ci: [2], spec });
      expect(f.prs[1]!.body).toBe(
        `${torn}\n\n${own(`${spec}\n\nCloses #49`)}\n`,
      );
    }
  });

  /**
   * #1008: в проекте без auto Claude Code спрашивает владельца правилом `Bash(git push *)` — по тексту команды, а push
   * изнутри скрипта ей не виден: ветка уходила на origin без вопроса. Поэтому push — отдельная команда агента, как мерж.
   */
  const onOrigin = (work: string, branch = "feat/49-invoice-export") =>
    git(work, "ls-remote", "--heads", "origin", branch).split("\t")[0]!;
  it("В проекте без `auto` `task finish` с незапушенными коммитами останавливается с командой `git push` и сам ветку не пушит", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch(undefined, undefined, false);
    const r = finish(f, ["49"], { cwd: work });
    expect(r.err).toBe("");
    expect(r.code).toBe(1);
    const head = git(work, "rev-parse", "HEAD");
    expect(r.out).toContain(
      `○ branch feat/49-invoice-export isn't on origin: ${head.slice(0, 7)}`,
    );
    const push = "git push origin HEAD:refs/heads/feat/49-invoice-export";
    expect(r.last).toBe(
      `Next: ${push} — a separate call: the project is without auto, Claude Code asks the owner by its text; then ${RUN}task finish 49`,
    );
    expect(onOrigin(work)).toBe("");
    expect(created(f)).toEqual([]);
    expect(r.waits).toEqual([]);
    // владелец разрешил, команда прошла — следующий вызов продолжает с PR до мержа по его «да»
    git(work, ...push.split(" ").slice(1));
    const after = finish(f, ["49"], { cwd: work });
    expect(after.out).toContain("= branch feat/49-invoice-export is on origin");
    expect(created(f)).toHaveLength(1);
    expect(after.last).toStartWith(
      "Next: waits for the owner — the «yes» to the merge of PR #1 (the project is without auto), then gh pr merge 1 --rebase — a separate call",
    );
    // правка по красному CI — снова отдельный push
    commitFile(work, "fix.txt", "fix(github): поправка");
    const fixed = finish(f, ["49"], { cwd: work });
    expect(fixed.out).toContain(
      `○ branch feat/49-invoice-export is behind on origin: ${head.slice(0, 7)} → ${git(work, "rev-parse", "HEAD").slice(0, 7)}`,
    );
    expect(fixed.last).toStartWith(`Next: ${push} — a separate call`);
    expect(onOrigin(work)).toBe(head);
  });

  it("в проекте без `auto` после ребейза команда `git push` — с `--force-with-lease` на голову ветки на origin", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch(undefined, undefined, false);
    git(work, "push", "-q", "origin", "HEAD");
    const before = git(work, "rev-parse", "HEAD");
    // тот же коммит с другим SHA, как после ребейза
    git(
      work,
      "-c",
      "user.email=rebase@example.test",
      "-c",
      "user.name=rebase",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--amend",
      "--reset-author",
      "--no-edit",
    );
    const r = finish(f, ["49"], { cwd: work });
    expect(r.code).toBe(1);
    const push = `git push --force-with-lease=refs/heads/feat/49-invoice-export:${before} origin HEAD:refs/heads/feat/49-invoice-export`;
    expect(r.last).toStartWith(`Next: ${push} — a separate call`);
    expect(onOrigin(work)).toBe(before);
    git(work, ...push.split(" ").slice(1));
    expect(onOrigin(work)).toBe(git(work, "rev-parse", "HEAD"));
  });

  // spec-existing #1008: с auto push внутри task finish остаётся — его держал тест о хвосте целиком, теперь и своё имя
  it("В проекте с `auto` `task finish` пушит ветку сам", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    const r = finish(f, ["49"], { cwd: work });
    expect(r.out).toContain("+ branch feat/49-invoice-export pushed: ");
    expect(r.out).not.toContain("git push");
    expect(onOrigin(work)).toBe(git(work, "rev-parse", "HEAD"));
  });

  /**
   * #866: приложение Claude Code привязывает новый PR к монитору CI с Auto-fix, а его событие о конфликте велит влить базу
   * в ветку — мерж только rebase ломается. Правило держала только строка канона; теперь `task finish` останавливается на
   * шаге `set_monitor` до ожидания CI: событие о красном CI или конфликте пришло бы раньше, чем ожидание кончится.
   */
  it("task finish после создания PR в Claude Code печатает шаг set_monitor с auto_fix false и url PR", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    const claude = { CLAUDECODE: "1" };
    const r = finish(f, ["49"], { cwd: work, env: claude });
    expect(r.code).toBe(1);
    expect(created(f)).toHaveLength(1);
    expect(r.out).toContain("PR #1 → #49: no decisions in the diff");
    expect(r.waits).toEqual([]);
    expect(r.out).toContain(
      "○ PR #1 is new: the Claude Code app binds it to its CI monitor with Auto-fix on",
    );
    expect(r.last).toBe(
      "Next: set_monitor with auto_fix: false and the PR's url https://github.com/miroshnik/elves/pull/1 — Auto-fix's conflict event wants the base merged in; " +
        `then ${RUN}task finish 49 in the background — it waits for the CI, then runs pr premerge`,
    );
    // повтор находит PR открытым — шаг не повторяется, дальше ожидание CI и premerge
    const again = finish(f, ["49"], { cwd: work, env: claude });
    expect(again.out).not.toContain("set_monitor");
    expect(again.waits).toHaveLength(1);
    expect(again.last).toContain("gh pr merge 1 --rebase");
    // PR в ветку пачки CI не ждёт: следующий шаг после set_monitor — premerge
    const live = worktree(REPO, true).work;
    const config = releasedBatch(live, { released: false });
    taskOn(live, `origin/${BATCH}`);
    const batched = finishIn(new FakeGitHub(REC), live, config, claude);
    expect(batched.code).toBe(1);
    expect(batched.out.split("\n").at(-1)).toBe(
      "Next: set_monitor with auto_fix: false and the PR's url https://github.com/miroshnik/elves/pull/1 — Auto-fix's conflict event wants the base merged in; " +
        `then ${RUN}task finish 49 — it runs pr premerge`,
    );
  });

  /**
   * #1011: PR исполнителя к сессии не привязан — `set_monitor` отвечал ему отказом, а стоил лишнего вызова `task finish`.
   * Исполнителя отличает его worktree: переменные окружения Claude Code у него те же, что у сессии.
   */
  it("task finish исполнителя после создания PR не печатает set_monitor и ведёт сразу к ожиданию CI", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch(undefined, undefined, true, EXECUTOR);
    const r = finish(f, ["49"], { cwd: work, env: { CLAUDECODE: "1" } });
    expect(r.err).toBe("");
    expect(created(f)).toHaveLength(1);
    expect(r.out).not.toContain("set_monitor");
    expect(r.out).not.toContain("Auto-fix");
    expect(r.waits.map((w) => w.slice(0, 2))).toEqual([["pr", "1"]]);
    expect(r.last).toContain("gh pr merge 1 --rebase");
  });

  it("task finish исполнителя после создания PR в ветку пачки ведёт сразу к premerge", () => {
    const { work } = worktree(REPO, true, EXECUTOR);
    const config = releasedBatch(work, { released: false });
    taskOn(work, `origin/${BATCH}`);
    const f = new FakeGitHub(REC);
    f.createdSha = git(work, "rev-parse", "HEAD");
    const r = finishIn(f, work, config, { CLAUDECODE: "1" });
    expect(created(f).map((p) => p.base)).toEqual([BATCH]);
    expect(r.out).not.toContain("set_monitor");
    // CI у PR в пачку нет: его ворота — premerge, и он уже пройден
    expect(r.out).toContain("✅ PR #1 is ready to merge");
    expect(r.out.split("\n").at(-1)).toContain("gh pr merge 1 --rebase");
  });

  /**
   * #1012: у исполнителя короткий список `tools` — шаг с инструментом вне его исполнитель не выполнит. Имена берём из
   * того, что он читает: строк задания на обоих языках (во всех видах, перезапуск и починка пачки тоже) и вывода
   * `task start` и `task finish` в его worktree.
   */
  it("в списке tools исполнителя есть каждый инструмент, который называют его задание и шаги Next", () => {
    const env = { CLAUDECODE: "1" };
    const texts = ["ru", "en"].flatMap((language) => {
      const { queue } = JSON.parse(
        readFileSync(
          path.join(ROOT, `skills/github/locales/${language}.json`),
          "utf8",
        ),
      ) as { queue: Record<string, string> };
      // `session…` — задание сессии-исполнителя: у неё весь набор инструментов приложения
      return Object.entries(queue)
        .filter(([key]) => !/^session[A-Z]/.test(key))
        .map(([, text]) => text);
    });
    const { work } = onBranch(undefined, undefined, true, EXECUTOR);
    const f = new FakeGitHub(REC);
    texts.push(
      task(new FakeGitHub(REC), ["start", "49"], REPO, { cwd: work, env }).out,
      finish(f, ["49"], { cwd: work, env }).out,
      finish(f, ["49"], { cwd: work, ci: [1], env }).out,
      finish(mergedInEpic(), ["47"], { cwd: work, env }).out,
    );
    const text = texts.join("\n");
    expect(text.match(/^Next: /gm)).toHaveLength(4);
    // имена инструментов — CamelCase и snake_case; run_in_background — параметр Bash и Agent, а не инструмент
    const named = new Set(
      [
        ...text.matchAll(
          /\b(?:mcp__\w+|[A-Z][a-z]+(?:[A-Z][a-z]+)+|[a-z]+(?:_[a-z]+)+)\b/g,
        ),
      ]
        .map(([name]) => name)
        .filter((name) => name !== "run_in_background")
        .map((name) =>
          name.startsWith("browser_") ? `mcp__Claude_Browser__${name}` : name,
        ),
    );
    // названо словами: команда, свой субагент, браузер, ответ диспетчеру
    for (const [words, tool] of [
      [/`(?:\{script\}|git|gh) /, "Bash"],
      [/the subagent in the background/, "Agent"],
      [/the built-in browser/, "mcp__Claude_Browser__navigate"],
      [/The answer to the dispatcher/, "SubagentHandback"],
    ] as const)
      if (words.test(text)) named.add(tool);
    expect([...named].sort()).toEqual([
      "Agent",
      "Bash",
      "EnterWorktree",
      "SubagentHandback",
      "mcp__Claude_Browser__browser_batch",
      "mcp__Claude_Browser__navigate",
    ]);
    const tools = executorTools();
    expect(
      [...named].filter(
        (name) =>
          !tools.some((t) =>
            t.endsWith("*") ? name.startsWith(t.slice(0, -1)) : t === name,
          ),
      ),
    ).toEqual([]);
  });

  it("повторный task finish продолжает с шага, на котором остановился", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    const first = finish(f, ["49"], { cwd: work, ci: [2] });
    expect(first.code).toBe(1);
    expect(first.out).toContain(
      "○ out of time (--timeout 3600) — the CI of PR #1 is still running (RESULT: TIMEOUT 3/5 done)",
    );
    const again = finish(f, ["49"], { cwd: work });
    expect(again.code).toBe(1);
    expect(created(f)).toHaveLength(1);
    expect(again.out).toContain("= branch feat/49-invoice-export is on origin");
    expect(again.out).toContain("= PR #1 into main: the body is current");
    // после мержа — деплой, и задача без эпика закрывается
    merge(f, 1);
    const after = finish(f, ["49"], { cwd: work });
    expect(after.code).toBe(0);
    expect(after.waits.map((w) => w.slice(0, 2))).toEqual([["merged", "1"]]);
    expect(statusSet(f)).toEqual([[49, "Готово"]]);
    expect(after.out).not.toContain("Next: task close");
  });

  it("task finish при красном CI останавливается с проверкой, которая упала", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    const r = finish(f, ["49"], { cwd: work, ci: [1] });
    expect(r.code).toBe(1);
    expect(r.out).toContain("❌ the CI of PR #1 is red — RESULT: FAIL tests");
    expect(r.last).toContain(
      "the root cause fixed, the checks before a commit (elves precommit), git commit, then ",
    );
    expect(r.out).not.toContain("gh pr merge");
    const conflict = finish(f, ["49"], { cwd: work, ci: [3] });
    expect(conflict.code).toBe(1);
    expect(conflict.last).toContain(
      "a conflict with main — git fetch origin main, git rebase origin/main, resolve",
    );
  });

  it("task finish при красном main останавливается без мержа и называет баг main", () => {
    const f = new FakeGitHub(REC);
    f.mainChecks = { tests: "FAILURE" };
    f.issue(42).title = "main красный: чек tests";
    const { work } = onBranch();
    const r = finish(f, ["49"], { cwd: work });
    expect(r.code).toBe(1);
    expect(r.out).toContain("bug on red main — #42 «main красный: чек tests»");
    expect(r.out).toContain("⛔ PR #1 isn't merged: main is red by itself");
    expect(r.out).not.toContain("gh pr merge");
  });

  /** #47 влит, в эпике #45 открыта и #46 — актуализация нужна. */
  function mergedInEpic(): FakeGitHub {
    const f = new FakeGitHub(REC);
    Object.assign(f.issue(46), { state: "OPEN", stateReason: null });
    f
      .issue(45)
      .subIssues.nodes.find((x: { number: number }) => x.number === 46).state =
      "OPEN";
    f.prs[77] = {
      files: [],
      closes: [47],
      head: "feat/47-x",
      base: "main",
      model: null,
      merged: true,
    };
    return f;
  }
  /** Итог актуализации эпика #45 после задачи — комментарий субагента к эпику. */
  const reported = (f: FakeGitHub, number: number) =>
    (f.comments[45] = [
      ...(f.comments[45] ?? []),
      {
        body: `Актуализация после #${number}, итог: блок актуален`,
        url: `https://github.com/miroshnik/elves/issues/45#issuecomment-${number}`,
      },
    ]);

  it("task finish после мержа ждёт деплой на SHA мержа и печатает промпт обновления эпика", () => {
    const f = mergedInEpic();
    const { work } = worktree(REPO, true);
    const config = scratch();
    const r = finish(f, ["47"], { cwd: work, config });
    expect(r.code).toBe(1);
    expect(r.waits.map((w) => w.slice(0, 2))).toEqual([["merged", "77"]]);
    expect(r.out).toContain(
      "✅ the checks and the deploy of the merge of PR #77 passed",
    );
    expect(r.out).toContain(
      "The epic refresh's subagent — the two lines below are its whole prompt, pass them as is:",
    );
    expect(r.last).toStartWith(
      "Next: the subagent in the background with that prompt; after its answer — ",
    );
    expect(byOp(f, "CloseIssue")).toEqual([]);
    // повтор до итога: деплой не ждёт снова, второго промпта нет
    const again = finish(f, ["47"], { cwd: work, config });
    expect(again.code).toBe(1);
    expect(again.waits).toEqual([]);
    expect(again.out).not.toContain("The epic refresh's subagent");
    expect(again.out).toContain(
      "○ the epic refresh hasn't reported — no comment «Актуализация после #47, итог: …» on epic #45",
    );
  });

  it("task finish закрывает задачу, когда комментарий обновления эпика на месте", () => {
    const f = mergedInEpic();
    const { work } = worktree(REPO, true);
    const config = scratch();
    expect(finish(f, ["47"], { cwd: work, config }).code).toBe(1);
    reported(f, 47);
    const r = finish(f, ["47"], { cwd: work, config });
    expect(r.code).toBe(0);
    expect(byOp(f, "CloseIssue")).toEqual([
      { issueId: f.issue(47).id, stateReason: "COMPLETED" },
    ]);
    expect(statusSet(f)).toEqual([[47, "Готово"]]);
    expect(r.actuals.map((a) => a.slice(2, 4))).toEqual([["fact", "47"]]);
    expect(r.last).toStartWith(
      "Next: none — the task's steps are over; the last line of the answer is one of three",
    );
    expect(
      existsSync(path.join(config, "finishes", "miroshnik__elves__47.json")),
    ).toBe(false);
  });

  /**
   * #761: PR, который открыл `task finish`, несёт `Closes #N` — GitHub закрывает задачу в момент мержа, и второй вызов
   * видел закрытую задачу. Хвост завершён по тому, что ставит `task close`: Status «Готово» и записанный факт.
   */
  it("task finish задачи, которую закрыл Closes #N при мерже, продолжает хвост: деплой, актуализация эпика, task close", () => {
    const f = mergedInEpic();
    f.closed(47);
    const { work } = worktree(REPO, true);
    const config = scratch();
    const r = finish(f, ["47"], { cwd: work, config });
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "○ #47 is closed by the merge of PR #77, the tail isn't over (no «Готово» with the actual) — going on",
    );
    expect(r.waits.map((w) => w.slice(0, 2))).toEqual([["merged", "77"]]);
    expect(r.out).toContain(
      "The epic refresh's subagent — the two lines below are its whole prompt, pass them as is:",
    );
    reported(f, 47);
    const after = finish(f, ["47"], { cwd: work, config });
    expect(after.code).toBe(0);
    expect(statusSet(f)).toEqual([[47, "Готово"]]);
    expect(after.actuals.map((a) => a.slice(2, 4))).toEqual([["fact", "47"]]);
    // задачу уже закрыл GitHub — повторно её не закрывают
    expect(byOp(f, "CloseIssue")).toEqual([]);
  });

  it("task finish задачи, которую закрыл task close, — «nothing to finish» с кодом 0", () => {
    const f = mergedInEpic();
    f.closed(47);
    f.status(47, "Готово");
    f.numbers[47] = { "Оценка, ч": 0.5, "Факт, ч": 0.4 };
    const r = finish(f, ["47"], { cwd: worktree(REPO, true).work });
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      "= #47 is closed — nothing to finish\nNext: none — the task has no steps left",
    );
    expect(r.waits).toEqual([]);
    expect(f.mutations).toEqual([]);
  });

  it("task finish задачи, закрытой без PR, хвост мержа не начинает", () => {
    for (const reason of ["COMPLETED", "NOT_PLANNED"]) {
      const f = new FakeGitHub(REC);
      f.closed(49, reason);
      const r = finish(f, ["49"], { cwd: worktree(REPO, true).work });
      expect(r.code).toBe(0);
      expect(r.out).toBe(
        "= #49 is closed — nothing to finish\nNext: none — the task has no steps left",
      );
      expect(r.waits).toEqual([]);
      expect(f.mutations).toEqual([]);
    }
    // отменённая задача со смерженным PR — тоже не хвост мержа
    const dropped = mergedInEpic();
    dropped.closed(47, "NOT_PLANNED");
    const r = finish(dropped, ["47"], { cwd: worktree(REPO, true).work });
    expect(r.out).toBe(
      "= #47 is closed — nothing to finish\nNext: none — the task has no steps left",
    );
    expect(r.waits).toEqual([]);
  });

  it("task finish с таймаутом возвращается до таймаута с состоянием и следующим шагом", () => {
    const f = new FakeGitHub(REC);
    const { work } = onBranch();
    const short = finish(f, ["49", "--timeout", "240"], { cwd: work, ci: [2] });
    expect(short.code).toBe(1);
    // ожидание CI — не дольше остатка вызова
    const waited = Number(
      short.waits[0]![short.waits[0]!.indexOf("--timeout") + 1],
    );
    expect(waited).toBeLessThanOrEqual(240);
    expect(waited).toBeGreaterThan(200);
    expect(short.last).toMatch(
      /^Next: bun --no-env-file \S+github\.ts task finish 49 --timeout 240 — it goes on from here$/,
    );
    const none = finish(f, ["49", "--timeout", "0"], { cwd: work });
    expect(none.code).toBe(1);
    expect(none.waits).toEqual([]);
    expect(none.out).toContain(
      "○ out of time (--timeout 0) — PR #1 is up, its CI isn't awaited yet",
    );
  });

  it("task finish после мержа в ветку пачки — ничего не ждёт, снимает стеки задачи: остальное делает выпуск", () => {
    const f = new FakeGitHub(REC);
    f.prs[80] = {
      files: [],
      closes: [],
      body: "Closes #49",
      head: "feat/49-invoice-export",
      base: "batch/2026-10-26-1",
      model: null,
      merged: true,
    };
    const r = finish(f, ["49"], { cwd: worktree(REPO, true).work });
    expect(r.code).toBe(0);
    expect(r.waits).toEqual([]);
    // задача ждёт выпуска, а её стек — нет (#765)
    expect(r.stacks).toEqual([["--no-env-file", "down", "49"]]);
    expect(r.out).toContain(
      "✅ PR #80 is merged into batch/2026-10-26-1 — #49 stays «В работе» till the batch's release",
    );
    expect(f.mutations).toEqual([]);
  });

  /**
   * #768: после выпуска пачки маркер диспетчера ещё называл её ветку — `task finish` задачи, ушедшей в main, открыл PR в
   * выпущенную пачку: заголовок — от коммита пачки, метки решений — по диффу всей пачки. Выпуск ребейзит пачку в main —
   * её коммиты в main с другими SHA.
   */
  const BATCH = "batch/2026-10-27-1";
  /** Пачка с коммитом чужой задачи на origin и её выпуск в main ребейзом (другой SHA); маркер диспетчера её ещё называет. */
  function releasedBatch(work: string, o: { released: boolean }) {
    git(work, "push", "-q", "origin", `origin/main:refs/heads/${BATCH}`);
    git(work, "fetch", "-q", "origin");
    git(
      work,
      "switch",
      "-q",
      "-c",
      "feat/47-export",
      "--no-track",
      `origin/${BATCH}`,
    );
    commitFile(work, "export.txt", "feat(github): экспорт пачки");
    git(work, "push", "-q", "origin", `HEAD:refs/heads/${BATCH}`);
    git(work, "switch", "-q", "--detach", "origin/main");
    if (o.released) {
      git(
        work,
        "-c",
        "user.email=release@example.test",
        "-c",
        "user.name=release",
        "-c",
        "commit.gpgsign=false",
        "cherry-pick",
        `origin/${BATCH}`,
      );
      git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    }
    git(work, "fetch", "-q", "origin");
    const config = scratch();
    writeTree(config, {
      [`dispatchers/${SESSION}`]: `bun --no-env-file github.ts task queue --epic 45 --repo ${REPO}\nbatch ${REPO} ${BATCH}\n`,
    });
    return config;
  }
  /** Ветка задачи #49 с её коммитом от `from`. */
  function taskOn(work: string, from: string) {
    git(work, "switch", "-q", "-c", "fix/49-after-release", "--no-track", from);
    commitFile(work, "fix.txt", "fix(github): задача после выпуска");
  }
  const inBatchSession = (config: string) => ({
    ...inSession(config).env!,
    ELVES_SPEC_DIFF: OUTSIDE_SPEC,
  });
  function finishIn(
    f: FakeGitHub,
    work: string,
    config: string,
    env: Record<string, string> = {},
  ) {
    const out: string[] = [];
    const run = githubOrigin((cmd: string, a: string[], cwd?: string) =>
      cmd === "bash"
        ? { status: 0, stdout: "RESULT: PASS\n", stderr: "" }
        : cmd === "bun"
          ? { status: 0, stdout: "", stderr: "" }
          : realRun(cmd, a, cwd),
    );
    const code = main(["task", "finish", "49", "--repo", REPO], {
      gh: f.gh,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      run,
      cwd: work,
      env: { ...inBatchSession(config), ...env },
    });
    return { code, out: out.join("\n") };
  }
  const labelled = (f: FakeGitHub) =>
    f.rest.filter((x) => x.method === "POST" && x.route.endsWith("/labels"));

  it("task finish задачи после выпуска пачки открывает PR в ветку по умолчанию, а не в выпущенную пачку", () => {
    const { work } = worktree(REPO, true);
    const config = releasedBatch(work, { released: true });
    const f = new FakeGitHub(REC);
    f.prs[90] = {
      files: [],
      closes: [],
      body: "Closes #47",
      head: BATCH,
      base: "main",
      model: null,
      merged: true,
    };
    taskOn(work, "origin/main");
    const r = finishIn(f, work, config);
    expect(r.out).toContain(
      `○ ${BATCH} is released by PR #90 — the PR goes into main`,
    );
    expect(created(f)).toEqual([
      {
        title: "fix(github): задача после выпуска",
        head: "fix/49-after-release",
        base: "main",
        body: `${own("Closes #49")}\n`,
      },
    ]);
    // ветка пачки удалена с origin, PR выпуска среди последних нет — тоже выпущена
    const gone = worktree(REPO, true).work;
    const goneConfig = releasedBatch(gone, { released: true });
    git(gone, "push", "-q", "origin", "--delete", BATCH);
    taskOn(gone, "origin/main");
    const g = new FakeGitHub(REC);
    expect(finishIn(g, gone, goneConfig).out).toContain(
      `○ ${BATCH} is gone from origin (released) — the PR goes into main`,
    );
    expect(created(g).map((p) => p.base)).toEqual(["main"]);
    // пачка не выпущена — PR задачи в неё, как раньше
    const live = worktree(REPO, true).work;
    const liveConfig = releasedBatch(live, { released: false });
    taskOn(live, `origin/${BATCH}`);
    const l = new FakeGitHub(REC);
    expect(finishIn(l, live, liveConfig).out).not.toContain("is released");
    expect(created(l)).toEqual([
      {
        title: "fix(github): задача после выпуска",
        head: "fix/49-after-release",
        base: BATCH,
        body: `${own("Closes #49")}\n`,
      },
    ]);
  });

  it("заголовок и метки решений PR задачи — по её коммитам, а не по диффу пачки", () => {
    const { work } = worktree(REPO, true);
    const config = releasedBatch(work, { released: true });
    const f = new FakeGitHub(REC);
    f.prs[90] = {
      files: [],
      closes: [],
      body: "Closes #47",
      head: BATCH,
      base: "main",
      model: null,
      merged: true,
    };
    // ветка задачи — от пачки до её выпуска: коммит пачки в ней со старым SHA, в main — с другим
    taskOn(work, `origin/${BATCH}`);
    const r = finishIn(f, work, config);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "! 1 commit of fix/49-after-release is in origin/main already by the changes (a released batch's, a merged PR's) — the PR would take its title and decision labels from them",
    );
    expect(r.out.split("\n").at(-1)).toStartWith(
      "Next: git rebase origin/main (it drops them), then ",
    );
    expect(created(f)).toEqual([]);
    expect(labelled(f)).toEqual([]);
    expect(
      git(work, "ls-remote", "--heads", "origin", "fix/49-after-release"),
    ).toBe("");
    // после ребейза — PR в main с заголовком коммита задачи
    git(
      work,
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "-c",
      "commit.gpgsign=false",
      "rebase",
      "-q",
      "origin/main",
    );
    finishIn(f, work, config);
    expect(created(f)).toEqual([
      {
        title: "fix(github): задача после выпуска",
        head: "fix/49-after-release",
        base: "main",
        body: `${own("Closes #49")}\n`,
      },
    ]);
  });

  it("task finish не на ветке задачи и с незакоммиченной правкой — отказ до изменений", () => {
    const f = new FakeGitHub(REC);
    const other = finish(f, ["49"], { cwd: worktree(REPO, true).work });
    expect(other.code).toBe(2);
    expect(other.err).toContain(
      "the checkout is on «claude/x-1», not on a branch of #49",
    );
    const { work } = onBranch();
    writeFileSync(path.join(work, "README.md"), "changed\n");
    const dirty = finish(f, ["49"], { cwd: work });
    expect(dirty.code).toBe(1);
    expect(dirty.out).toContain("! uncommitted changes in the checkout");
    expect(created(f)).toEqual([]);
  });

  /**
   * #813: задачу доделывают вторым PR после мержа первого — переоткрыта, новая ветка от свежего main. `task finish`
   * брал влитый PR A: снова закрывал задачу, новую ветку не отправлял, а после мержа PR B — «nothing to finish».
   */
  const REDO = "fix/49-redo-export";
  /** #49 закрыта мержем PR #77 (ветка удалена), хвост тогда завершён; чекаут — на новой ветке задачи с коммитом. */
  function reopened(o: { closed: boolean }) {
    const f = new FakeGitHub(REC);
    f.prs[77] = {
      files: [],
      closes: [49],
      head: "feat/49-invoice-export",
      base: "main",
      model: null,
      merged: true,
      state: "MERGED",
    };
    if (o.closed) {
      f.closed(49);
      f.status(49, "Готово");
      f.numbers[49] = { "Оценка, ч": 0.5, "Факт, ч": 0.4 };
    }
    const { work } = onBranch(REDO, "fix(github): переделка экспорта");
    return { f, work };
  }
  /** Мерж ребейзом: коммиты ветки — в main с другими SHA, ветка на origin остаётся. */
  function rebaseMerged(f: FakeGitHub, work: string, pr: number) {
    git(work, "switch", "-q", "--detach", "origin/main");
    git(
      work,
      "-c",
      "user.email=merge@example.test",
      "-c",
      "user.name=merge",
      "-c",
      "commit.gpgsign=false",
      "cherry-pick",
      REDO,
    );
    git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
    git(work, "switch", "-q", REDO);
    merge(f, pr);
    f.closed(49);
  }

  it("task finish на переоткрытой задаче с невлитой веткой отправляет эту ветку и открывает её PR, а не ведёт влитый раньше PR", () => {
    const { f, work } = reopened({ closed: false });
    const r = finish(f, ["49"], { cwd: work });
    expect(r.code).toBe(1);
    expect(created(f)).toEqual([
      {
        title: "fix(github): переделка экспорта",
        head: REDO,
        base: "main",
        body: `${own(`${SPEC}\n\nCloses #49`)}\n`,
      },
    ]);
    expect(git(work, "ls-remote", "--heads", "origin", REDO)).toStartWith(
      git(work, "rev-parse", "HEAD"),
    );
    expect(r.waits.map((w) => w.slice(0, 2))).toEqual([["pr", "78"]]);
    expect(byOp(f, "CloseIssue")).toEqual([]);
  });

  it("task finish не закрывает задачу, пока её открытый PR не влит", () => {
    const { f, work } = reopened({ closed: false });
    expect(finish(f, ["49"], { cwd: work, ci: [2] }).code).toBe(1);
    // PR #78 открыт, его CI идёт — повтор ведёт его, влитый #77 не трогает
    const again = finish(f, ["49"], { cwd: work });
    expect(again.code).toBe(1);
    expect(again.out).toContain("= PR #78 into main: the body is current");
    expect(again.waits.map((w) => w.slice(0, 2))).toEqual([["pr", "78"]]);
    expect(byOp(f, "CloseIssue")).toEqual([]);
    expect(statusSet(f)).toEqual([]);
    // задачу с открытым PR закрыли раньше — finish её переоткрывает и ведёт PR
    f.closed(49);
    const closed = finish(f, ["49"], { cwd: work });
    expect(closed.code).toBe(1);
    expect(closed.out).toContain(
      "+ #49 reopened, Status «В работе»: its PR #78 is open — the task's merged PR isn't its finish",
    );
    expect(byOp(f, "CloseIssue")).toEqual([]);
  });

  it("task finish закрытой задачи с невлитой веткой задачи не печатает «nothing to finish»", () => {
    const { f, work } = reopened({ closed: true });
    const r = finish(f, ["49"], { cwd: work });
    expect(r.out).not.toContain("nothing to finish");
    expect(r.out).toContain(
      `+ #49 reopened, Status «В работе»: branch ${REDO} has commits that aren't in origin/main — the task's merged PR isn't its finish`,
    );
    expect(byOp(f, "ReopenIssue")).toEqual([{ issueId: f.issue(49).id }]);
    expect(statusSet(f)).toEqual([[49, "В работе"]]);
    expect(r.code).toBe(1);
    expect(created(f).map((p) => p.head)).toEqual([REDO]);
    // отменённая задача не переоткрывается сама — отказ с командой
    const dropped = reopened({ closed: false });
    dropped.f.closed(49, "NOT_PLANNED");
    const d = finish(dropped.f, ["49"], { cwd: dropped.work });
    expect(d.code).toBe(1);
    expect(d.last).toStartWith(
      `Next: gh issue reopen 49 --repo ${REPO}, then `,
    );
    expect(dropped.f.mutations).toEqual([]);
  });

  it("после мержа второго PR task finish ждёт выкатку его мержа и убирает его ветку", () => {
    const { f, work } = reopened({ closed: true });
    expect(finish(f, ["49"], { cwd: work }).code).toBe(1);
    rebaseMerged(f, work, 78);
    const r = finish(f, ["49"], { cwd: work });
    expect(r.out).not.toContain("nothing to finish");
    expect(r.out).toContain(
      "○ #49 is closed by the merge of PR #78, the tail isn't over",
    );
    expect(r.waits.map((w) => w.slice(0, 2))).toEqual([["merged", "78"]]);
    expect(r.code).toBe(0);
    expect(statusSet(f).at(-1)).toEqual([49, "Готово"]);
    expect(git(work, "ls-remote", "--heads", "origin", REDO)).toBe("");
    expect(git(work, "branch", "--list", REDO)).toBe("");
  });
});

/**
 * Доска GitHub Projects — по желанию проекта (#847): без неё задачу ведут те же команды, шаги доски пропускаются строкой
 * `○`, а статус — из фактов: открыта без ветки и PR — бэклог; ветка `*\/N-*` на origin, открытый PR или пин сессии — в
 * работе; закрыта как выполненная — готово. Отменённая («не будем делать», дубль) — не готова.
 */
describe("Доска GitHub Projects — по желанию проекта: статус задачи из фактов", () => {
  const BOARD = ["AddItem", "SetItemStatus", "DeleteItem"];
  const boardOps = (f: FakeGitHub) =>
    f.mutations.filter((m) => BOARD.includes(m.op));
  /** Репозиторий без доски: к нему не привязан ни один проект. */
  const noBoard = () => {
    const f = new FakeGitHub(REC);
    f.unlinkAll();
    return f;
  };

  it("`task new` без проекта создаёт задачу и не пишет на доску", () => {
    const f = noBoard();
    const r = task(f, ["new", "--title", "Экспорт", "--epic", "45"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(byOp(f, "CreateIssue")).toHaveLength(1);
    expect(byOp(f, "CreateIssue")[0]).not.toHaveProperty("projectV2Ids");
    expect(boardOps(f)).toEqual([]);
    expect(r.out).toMatch(
      /^○ #\d+: Status «Бэклог» isn't set — no board \(GitHub Projects\)/m,
    );
    expect(r.out).toContain("+ subtask of epic #45");
  });

  it("`task start` без проекта берёт задачу в работу по ветке и пину сессии", () => {
    const f = noBoard();
    f.issue(49).body =
      "Что сделать.\n\n## Сценарии\n\n1. экспорт в PDF\n\n## Вопросы\n";
    const { work } = worktree();
    const config = scratch();
    const run = githubOrigin((cmd: string, a: string[], cwd?: string) =>
      cmd === "bun"
        ? { status: 0, stdout: "", stderr: "" }
        : realRun(cmd, a, cwd),
    );
    const r = task(
      f,
      ["start", "49", "--branch", "fix/49-invoice-export"],
      REPO,
      {
        run,
        cwd: work,
        env: { CLAUDE_CODE_SESSION_ID: SESSION, ELVES_CONFIG_DIR: config },
      },
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(boardOps(f)).toEqual([]);
    expect(pinned(config)).toBe("miroshnik/elves#49");
    expect(git(work, "branch", "--show-current")).toBe("fix/49-invoice-export");
    expect(r.out).toContain(
      "○ #49: Status «В работе» isn't set — no board (GitHub Projects)",
    );
    // статус задачи — из фактов: пин этой сессии на машине, затем ветка задачи на origin
    expect(
      task(f, ["show", "49"], REPO, {
        env: { ELVES_CONFIG_DIR: config },
      }).out.split("\n")[1],
    ).toContain("no board — «В работе» by the facts: a session pin");
    f.branches.push("fix/49-invoice-export");
    expect(
      task(f, ["show", "49"], REPO, {
        env: { ELVES_CONFIG_DIR: scratch() },
      }).out.split("\n")[1],
    ).toContain(
      "no board — «В работе» by the facts: branch fix/49-invoice-export on origin",
    );
  });

  it("`task queue` без проекта считает задачу с открытым PR или веткой задачи в работе", () => {
    const f = noBoard();
    f.prs[200] = {
      files: [],
      closes: [47],
      head: "feat/47-export",
      model: null,
      state: "OPEN",
    };
    // ветка другой задачи с тем же хвостом номера — не ветка #49
    f.branches.push("fix/49-invoice-export", "fix/149-other");
    const r = task(f, ["queue", "--tasks", "42,47,49"], REPO, {
      ...inSession(scratch()),
      cwd: elsewhere(),
    });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(
      r.out
        .split("\n")
        .filter((l) => !l.startsWith("  "))
        .slice(0, 4),
    ).toEqual([
      "Queue miroshnik/elves (tasks #42, #47, #49): ready 1, «В работе» 2, not ready 0",
      `+ #42 «${f.issue(42).title}»`,
      `= #47 «${f.issue(47).title}» — open PR #200 https://github.com/miroshnik/elves/pull/200`,
      `= #49 «${f.issue(49).title}» — «В работе» by the facts: branch fix/49-invoice-export on origin`,
    ]);
  });

  it("`task close` без проекта пишет факт комментарием и не ставит полей", () => {
    const f = noBoard();
    f.prs[77] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    };
    const calls: string[][] = [];
    const run = (cmd: string, args: string[], cwd?: string) =>
      cmd !== "bun"
        ? realRun(cmd, args, cwd)
        : isTaskEnv(args)
          ? { status: 0, stdout: "", stderr: "" }
          : (calls.push(args), { status: 0, stdout: "", stderr: "" });
    const r = task(f, ["close", "49", "--no-git"], REPO, { run });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(byOp(f, "CloseIssue")).toEqual([
      { issueId: f.issue(49).id, stateReason: "COMPLETED" },
    ]);
    // факт — actuals: без доски он пишет только комментарий (тест actuals), task close полей и Status не ставит
    expect(calls.map((a) => a.slice(-5))).toEqual([
      ["fact", "49", "--repo", REPO, "--write"],
    ]);
    expect(boardOps(f)).toEqual([]);
    expect(r.out).toContain(
      "○ #49: Status «Готово» isn't set — no board (GitHub Projects)",
    );
  });

  it("Задача, закрытая как «не будем делать», без доски не считается готовой", () => {
    const f = noBoard();
    const drop = task(f, ["drop", "49"]);
    expect(drop.err).toBe("");
    expect(drop.code).toBe(0);
    expect(byOp(f, "CloseIssue")).toEqual([
      { issueId: f.issue(49).id, stateReason: "NOT_PLANNED" },
    ]);
    expect(boardOps(f)).toEqual([]);
    const dropped = task(f, ["show", "49"]).out.split("\n")[1];
    expect(dropped).toContain("closed: not planned · no board — not done");
    expect(dropped).not.toContain("«Готово»");
    f.closed(42);
    expect(task(f, ["show", "42"]).out.split("\n")[1]).toContain(
      "closed · no board — «Готово» by the facts: closed as completed",
    );
  });
});

/**
 * Один вход (#842): чтобы провести задачу, агент выбирал из 17 команд по таблицам «когда что звать» и помнил коды выхода
 * — у `task finish` 0…5, у `pr premerge` 0…3. `task next` по фактам — задача, вопросы, ветка, PR и его чеки, premerge,
 * пачка, деплой, актуализация, закрытие — печатает состояние одной строкой и ровно один шаг готовой командой; шаг
 * владельца или диспетчера так и назван. Остальные команды задачи кончаются тем же шагом, коды — «сделано / шаг /
 * ошибка».
 */
describe("task next — состояние задачи одной строкой и ровно один следующий шаг", () => {
  /** Каталог проекта в режиме auto, не чекаут: шаги, которые вне auto ждут владельца, делает агент. */
  function autoDir(): string {
    const dir = scratch();
    writeTree(dir, {
      ".agents/elves.json": '{ "language": "ru", "auto": true }\n',
    });
    return dir;
  }
  function next(
    f: FakeGitHub,
    args: string[],
    o: { cwd?: string; config?: string } = {},
  ) {
    const run = githubOrigin((cmd: string, a: string[], cwd?: string) =>
      cmd === "bun"
        ? { status: 0, stdout: "", stderr: "" }
        : realRun(cmd, a, cwd),
    );
    const r = task(f, ["next", ...args], REPO, {
      run,
      cwd: o.cwd ?? elsewhere(),
      env: { ELVES_CONFIG_DIR: o.config ?? scratch() },
    });
    const lines = r.out.split("\n");
    return { ...r, lines, state: lines[0]!, step: lines.at(-1)! };
  }
  /** Метка пройденного premerge на голове PR — как её оставляет `pr premerge` с кодом 0. */
  const premerged = (config: string, pr: number, head = `sha${pr}`) =>
    writeTree(config, {
      [`premerges/miroshnik__elves__${pr}.json`]: `${JSON.stringify({ head, at: new Date().toISOString() })}\n`,
    });
  /** Метки `task finish`: деплой мержа прошёл, промпт актуализации напечатан. */
  const finished = (
    config: string,
    number: number,
    marks: Record<string, unknown>,
  ) =>
    writeTree(config, {
      [`finishes/miroshnik__elves__${number}.json`]: `${JSON.stringify(marks)}\n`,
    });

  it("`task next` для задачи с открытыми вопросами называет вопросы и команду ответа", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body =
      "Что сделать.\n\n## Вопросы\n\n1. ✅ Формат? **Ответ:** PDF.\n2. Кодировка?\n3. Разделитель?\n";
    const r = next(f, ["49"], { cwd: autoDir() });
    expect(r.err).toBe("");
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      `#49 «${f.issue(49).title}»: open questions — #49: 2, 3`,
      `Next: each open question answered by its recommendation — ${RUN}task answer 49 2 '<answer>' --auto --repo miroshnik/elves; one without a clear recommendation — the owner's`,
    ]);
    // вопрос эпика — тоже вопрос задачи
    const epic = new FakeGitHub(REC);
    epic.issue(47).body = "Что сделать.\n";
    epic.issue(45).body = "## Вопросы\n\n1. Сроки?\n";
    expect(next(epic, ["47"], { cwd: autoDir() }).state).toEndWith(
      ": open questions — epic #45: 1",
    );
    expect(f.mutations).toEqual([]);
  });

  it("`task next` для шага, который ждёт владельца, называет, чего он ждёт", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body = "## Вопросы\n\n1. Кодировка?\n";
    // вне auto ответы на вопросы — владельца
    const asked = next(f, ["49"]);
    expect(asked.code).toBe(1);
    expect(asked.step).toBe(
      `Next: waits for the owner — the answers to the open questions — asked in one message, each with options and a recommendation; each answer — ${RUN}task answer 49 1 '<answer>' --repo miroshnik/elves`,
    );
    // и мерж зелёного PR — по его «да»
    const green = new FakeGitHub(REC);
    green.prs[80] = {
      files: [],
      closes: [49],
      head: "fix/49-invoice-export",
      base: "main",
      model: null,
      checks: { tests: "SUCCESS" },
    };
    const config = scratch();
    premerged(config, 80);
    expect(next(green, ["49"], { config }).step).toStartWith(
      "Next: waits for the owner — the «yes» to the merge of PR #80 (the project is without auto), then gh pr merge 80 --rebase — a separate call",
    );
    // эпик в работу не берут: его шаг — вопрос владельцу о диспетчере
    const epic = next(new FakeGitHub(REC), ["45"]);
    expect(epic.state).toEndWith(": an epic — it isn't taken into work");
    expect(epic.step).toBe(
      `Next: waits for the owner — the question «run the dispatcher on epic #45?»; «yes» — ${RUN}task queue --epic 45 --repo miroshnik/elves`,
    );
  });

  it("`task next` для ветки с коммитами без PR называет `task finish`", () => {
    const f = new FakeGitHub(REC);
    // не взята — шаг: взять
    expect(next(f, ["49"]).step).toBe(
      `Next: ${RUN}task start 49 --branch '<type>/49-<slug>' --repo miroshnik/elves`,
    );
    const { work } = worktree(REPO, true);
    git(
      work,
      "switch",
      "-q",
      "-c",
      "fix/49-invoice-export",
      "--no-track",
      "origin/main",
    );
    // ветка задачи без коммитов — работа задачи; номер — из ветки чекаута, без аргумента
    const empty = next(f, [], { cwd: work });
    expect(empty.state).toBe(
      `#49 «${f.issue(49).title}»: branch fix/49-invoice-export: no commits past origin/main yet`,
    );
    expect(empty.step).toBe(
      `Next: the task's code and tests — the scenarios are their it names; the checks before a commit (elves precommit), git commit; then ${RUN}task finish 49 --repo miroshnik/elves`,
    );
    writeFileSync(path.join(work, "README.md"), "changed\n");
    expect(next(f, [], { cwd: work }).step).toBe(
      `Next: the checks before a commit (elves precommit), git commit, then ${RUN}task finish 49 --repo miroshnik/elves`,
    );
    git(
      work,
      "-c",
      "user.email=spec@example.test",
      "-c",
      "user.name=spec",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-am",
      "fix(github): экспорт счёта",
    );
    const r = next(f, [], { cwd: work });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      `#49 «${f.issue(49).title}»: branch fix/49-invoice-export: 1 commit past origin/main, no PR`,
      `Next: ${RUN}task finish 49 --repo miroshnik/elves in the background — it pushes the branch, opens the PR, waits for its CI and runs pr premerge`,
    ]);
    // ветка задачи есть, но не в этом чекауте — продолжать там, а не брать второй раз
    const other = new FakeGitHub(REC);
    other.branches.push("fix/49-invoice-export");
    expect(next(other, ["49"]).step).toStartWith(
      "Next: continue on fix/49-invoice-export — in its worktree (git worktree list)",
    );
    expect(f.mutations).toEqual([]);
  });

  it("в проекте без `auto` `task next` для незапушенной ветки называет `git push`, для запушенной — `task finish`", () => {
    const f = new FakeGitHub(REC);
    const { work } = worktree();
    const branch = "fix/49-invoice-export";
    git(work, "switch", "-q", "-c", branch, "--no-track", "origin/main");
    commitFile(work, "export.txt", "fix(github): экспорт счёта");
    const r = next(f, [], { cwd: work });
    expect(r.code).toBe(1);
    expect(r.state).toEndWith(
      `branch ${branch}: 1 commit past origin/main, no PR`,
    );
    const push = `git push origin HEAD:refs/heads/${branch}`;
    expect(r.step).toBe(
      `Next: ${push} — a separate call: the project is without auto, Claude Code asks the owner by its text; then ${RUN}task finish 49 --repo miroshnik/elves`,
    );
    expect(git(work, "ls-remote", "--heads", "origin", branch)).toBe("");
    git(work, ...push.split(" ").slice(1));
    expect(next(f, [], { cwd: work }).step).toBe(
      `Next: ${RUN}task finish 49 --repo miroshnik/elves in the background — it opens the PR, waits for its CI and runs pr premerge`,
    );
  });

  it("`task next` для зелёного PR называет мерж одной командой", () => {
    const f = new FakeGitHub(REC);
    f.prs[80] = {
      files: [],
      closes: [49],
      head: "fix/49-invoice-export",
      base: "main",
      model: null,
      checks: { tests: "IN_PROGRESS" },
    };
    const cwd = autoDir();
    const config = scratch();
    // CI идёт — его ждёт task finish; красный — починка
    expect(next(f, ["49"], { cwd, config }).step).toBe(
      `Next: ${RUN}task finish 49 --repo miroshnik/elves in the background — it waits for the CI, then runs pr premerge`,
    );
    f.prs[80]!.checks = { tests: "FAILURE" };
    expect(next(f, ["49"], { cwd, config }).state).toEndWith(
      ": PR #80 into main: CI red — tests",
    );
    // зелёный без premerge на его голове — premerge
    f.prs[80]!.checks = { tests: "SUCCESS" };
    expect(next(f, ["49"], { cwd, config }).step).toBe(
      `Next: ${RUN}pr premerge 80 --repo miroshnik/elves — a separate call: the checks on the merge with the base`,
    );
    // premerge прошёл на этой голове — мерж отдельным вызовом
    premerged(config, 80);
    const r = next(f, ["49"], { cwd, config });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      `#49 «${f.issue(49).title}»: PR #80 into main: CI green, pr premerge passed on its head`,
      `Next: gh pr merge 80 --rebase — a separate call, no cd or pipeline (the owner's permission rule matches it); then ${RUN}task finish 49 --repo miroshnik/elves in the background — it waits for the deploy`,
    ]);
    // голова сменилась после premerge — premerge снова; база ушла после него — тоже
    premerged(config, 80, "sha-old");
    expect(next(f, ["49"], { cwd, config }).step).toStartWith(
      `Next: ${RUN}pr premerge 80`,
    );
    premerged(config, 80);
    f.mainMovedAt = new Date(Date.now() + 60_000).toISOString();
    expect(next(f, ["49"], { cwd, config }).step).toStartWith(
      `Next: ${RUN}pr premerge 80`,
    );
    expect(f.mutations).toEqual([]);
  });

  it("`task next` для влитого PR называет ожидание деплоя и закрытие", () => {
    const f = new FakeGitHub(REC);
    f.prs[77] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    };
    const config = scratch();
    const r = next(f, ["49"], { config });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      `#49 «${f.issue(49).title}»: PR #77 merged into main, its deploy isn't awaited yet`,
      `Next: ${RUN}task finish 49 --repo miroshnik/elves in the background — it waits for the deploy of the merge, then the epic refresh and task close`,
    ]);
    // деплой прошёл — закрытие
    finished(config, 49, { deployed: 77 });
    expect(next(f, ["49"], { config }).step).toBe(
      `Next: ${RUN}task close 49 --repo miroshnik/elves`,
    );
    // в эпике другие открытые задачи — сначала актуализация, её итог, затем закрытие
    const epic = new FakeGitHub(REC);
    Object.assign(epic.issue(46), { state: "OPEN", stateReason: null });
    epic
      .issue(45)
      .subIssues.nodes.find((x: { number: number }) => x.number === 46).state =
      "OPEN";
    epic.prs[77] = {
      files: [],
      closes: [47],
      head: "feat/47-x",
      base: "main",
      model: null,
      merged: true,
    };
    const ec = scratch();
    finished(ec, 47, { deployed: 77 });
    expect(next(epic, ["47"], { config: ec }).step).toBe(
      `Next: ${RUN}task finish 47 --repo miroshnik/elves — it does the epic refresh's mechanics and prints its subagent's prompt`,
    );
    finished(ec, 47, { deployed: 77, actualized: "2026-11-17T10:00:00Z" });
    expect(next(epic, ["47"], { config: ec }).step).toStartWith(
      "Next: the subagent is at work — wait for its answer, then ",
    );
    epic.comments[45] = [
      { body: "Актуализация после #47, итог: блок актуален", url: "c1" },
    ];
    expect(next(epic, ["47"], { config: ec }).step).toBe(
      `Next: ${RUN}task close 47 --repo miroshnik/elves`,
    );
    // влит в ветку пачки — дальше выпуск диспетчера: для задачи шагов нет, код 0
    const batch = new FakeGitHub(REC);
    batch.prs[80] = {
      files: [],
      closes: [],
      body: "Closes #49",
      head: "fix/49-invoice-export",
      base: "batch/2026-10-26-1",
      model: null,
      merged: true,
    };
    const b = next(batch, ["49"]);
    expect(b.code).toBe(0);
    expect(b.step).toBe(
      "Next: waits for the dispatcher — the release of batch/2026-10-26-1 (batch release): the CI, the deploy, the epic refresh and task close are the release's — nothing more for the task",
    );
  });

  it("`task next` для закрытой задачи говорит, что шагов нет", () => {
    const f = new FakeGitHub(REC);
    f.prs[77] = {
      files: [],
      closes: [47],
      head: "feat/47-x",
      base: "main",
      model: null,
      merged: true,
    };
    f.closed(47);
    f.status(47, "Готово");
    f.numbers[47] = { "Факт, ч": 0.4 };
    const r = next(f, ["47"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      `#47 «${f.issue(47).title}»: closed, its tail is over — done, the actual written`,
      "Next: none — the task has no steps left",
    ]);
    f.closed(49, "NOT_PLANNED");
    expect(next(f, ["49"]).lines).toEqual([
      `#49 «${f.issue(49).title}»: closed as not planned — not done`,
      "Next: none — the task has no steps left",
    ]);
    // закрыта мержем, хвост не закончен (нет «Готово» и факта) — его шаги
    const tail = new FakeGitHub(REC);
    tail.prs[77] = {
      files: [],
      closes: [49],
      head: "fix/49-x",
      base: "main",
      model: null,
      merged: true,
    };
    tail.closed(49);
    expect(next(tail, ["49"]).state).toEndWith(
      ": closed by the merge of PR #77 into main, its deploy isn't awaited yet",
    );
    // задачи нет — ошибка, а не шаг
    const none = next(f, ["999"]);
    expect(none.code).toBe(2);
    expect(none.err).toContain("no issue #999 in miroshnik/elves");
  });

  it("Каждая команда задачи заканчивается строкой `Next:` от того же автомата", () => {
    const f = new FakeGitHub(REC);
    f.issue(49).body =
      "Что сделать.\n\n## Сценарии\n\n1. экспорт в PDF\n\n## Вопросы\n\n1. Кодировка?\n2. Разделитель?\n";
    const cwd = elsewhere();
    const step = () => next(f, ["49"], { cwd }).step;
    const last = (args: string[]) =>
      task(f, args, REPO, { cwd }).out.split("\n").at(-1);
    expect(last(["show", "49"])).toBe(step());
    expect(last(["answer", "49", "1", "UTF-8"])).toBe(step());
    expect(
      last(["edit", "49", "--add", "## Сценарии", "экспорт пустого счёта"]),
    ).toBe(step());
    expect(last(["answer", "49", "2", "запятая"])).toBe(step());
    expect(step()).toBe(
      `Next: ${RUN}task start 49 --branch '<type>/49-<slug>' --repo miroshnik/elves`,
    );
    expect(last(["status", "49", "Бэклог"])).toBe(step());
    // команды без строки Next нет: каждая кончается шагом автомата
    for (const args of [
      ["show", "47"],
      ["status", "47", "В работе"],
      ["drop", "42"],
    ])
      expect(last(args)).toStartWith("Next: ");
  });
});
