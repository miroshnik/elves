import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";

import {
  groupOf,
  leftLines,
  processes,
} from "../../../skills/slot/scripts/leftovers.ts";
import { exitHandlers } from "../../../skills/spec/scripts/exit-handlers.ts";
import { BIN, elves, sandbox } from "../../lib/elves.ts";
import { NO_LOAD_WAIT, SPAWN_TIMEOUT } from "../../lib/spawn.ts";
import {
  gitRepo,
  runScript,
  SCRIPTS,
  tmpDir,
  writeTree,
} from "../../lib/spec.ts";

setDefaultTimeout(SPAWN_TIMEOUT);

const SLOT = fileURLToPath(
  new URL("../../../skills/slot/scripts/slot.ts", import.meta.url),
);
/** Ждать события дольше этого — ошибка с объяснением, а не таймаут теста без него. */
const PATIENCE = 30_000;

let dir: string;
let cleanup: () => void;
let running: ChildProcess[];
/** Шим очереди, какой ставит установщик в проект: один раз на файл. */
let shim: string;

beforeAll(() => {
  const sb = sandbox();
  try {
    expect(elves(sb, ["install"]).code).toBe(0);
    shim = readFileSync(path.join(sb.proj, ".agents/slot.sh"), "utf8");
  } finally {
    sb.cleanup();
  }
});

beforeEach(() => {
  ({ dir, cleanup } = tmpDir());
  running = [];
  mkdirSync(path.join(dir, "tmp"));
  mkdirSync(path.join(dir, "node_modules/.bin"), { recursive: true });
  symlinkSync(BIN, path.join(dir, "node_modules/.bin/elves"));
  writeTree(dir, {
    ".agents/slot.sh": shim,
    "config/machine.json": JSON.stringify({ slots: 2 }),
    // сервер теста: пишет свой pid и живёт, пока не погасят; минута — чтобы красный прогон не копил процессы сам
    "serve.ts": `import { writeFileSync } from "node:fs";
Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
setTimeout(() => process.exit(0), 60_000);
writeFileSync(process.argv[2] + ".tmp", String(process.pid));
require("node:fs").renameSync(process.argv[2] + ".tmp", process.argv[2]);
`,
  });
});
afterEach(() => {
  for (const p of running) p.kill("SIGKILL");
  // сервер, который остался, если код его не погасил: по pid, который он записал сам
  for (const name of ["server", "server2", "before", "neighbor"])
    if (existsSync(path.join(dir, name)) && alive(name))
      process.kill(pidOf(name), "SIGKILL");
  cleanup();
});

const pidOf = (name: string) =>
  Number(readFileSync(path.join(dir, name), "utf8"));
/** Сервер, записавший pid в файл `name`, ещё работает. */
function alive(name: string): boolean {
  return processes().some(
    (p) => p.pid === pidOf(name) && p.command.includes("serve.ts"),
  );
}
async function until(cond: () => boolean, what: string) {
  for (const t0 = Date.now(); !cond(); await Bun.sleep(20))
    if (Date.now() - t0 > PATIENCE) throw new Error(`не дождался: ${what}`);
}

/** Окружение прогона: своя очередь в каталоге теста; прогон самого теста может идти в CI или в слоте — не в счёт. */
function envOf(extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ELVES_CONFIG_DIR: path.join(dir, "config"),
    TMPDIR: path.join(dir, "tmp"),
    ...NO_LOAD_WAIT,
    ...extra,
  };
  for (const k of ["CI", "ELVES_SLOT", "ELVES_SLOT_CPUS", "CLAUDE_TMPDIR"])
    if (!(k in extra)) delete env[k];
  return env;
}

/** Тест проекта: запускает сервер и не гасит его; `then` — что ещё, до конца теста. */
const LEAK = (name = "server", options = "", then = "") => `
import { it } from "bun:test";
import { existsSync } from "node:fs";
it("ходит на сервер", async () => {
  Bun.spawn([process.execPath, "serve.ts", "${name}"], { stderr: "inherit", ${options} });
  while (!existsSync("${name}")) await Bun.sleep(10);
  ${then}
}, 60_000);
`;
/** Проект со скриптом `test` через шим очереди, как его ставит флоу. */
const project = (
  tests: Record<string, string>,
  scripts: Record<string, string> = {},
) =>
  writeTree(dir, {
    "package.json": JSON.stringify({
      name: "app",
      type: "module",
      packageManager: `bun@${Bun.version}`,
      scripts: { test: ". .agents/slot.sh && bun test", ...scripts },
    }),
    ...tests,
  });
const bunRun = (script: string, extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["run", script], {
    cwd: dir,
    env: envOf(extra),
    encoding: "utf8",
    timeout: PATIENCE,
  });
/** Процесс в своей группе — как прогон из терминала или из Bash агента; `node_modules/.bin` на PATH — как у `bun run`. */
function start(cmd: string, args: string[]) {
  const p = spawn(cmd, args, {
    cwd: dir,
    env: envOf({
      PATH: `${dir}/node_modules/.bin${path.delimiter}${process.env.PATH}`,
    }),
    detached: true,
    stdio: "ignore",
  });
  running.push(p);
  return new Promise<number | string | null>((resolve) =>
    p.on("exit", (code, signal) => resolve(code ?? signal)),
  );
}

const STOPPED = (by: string, name = "server") =>
  new RegExp(
    `^ *${by}: stopped what the run left running — (?:.*; )?${pidOf(name)} [^;]*serve\\.ts ${name}\\b.*A test stops what it started in afterAll`,
    "m",
  );

/**
 * Стенд теста гасил сервер в `process.on("exit")`, а под `bun test` этот обработчик не зовётся: за несколько дней на
 * машине набралось 190 серверов, около 12 ГБ памяти и сотня занятых портов.
 */
describe("Прогон, который запустили Эльфы, не оставляет после себя процессов", () => {
  it("Тест, который запустил сервер и не погасил его, после прогона через slot не оставляет процесса", () => {
    project({ "a.test.ts": LEAK() });
    const script = bunRun("test");
    expect(script.stderr).toContain(" 1 pass");
    expect(alive("server")).toBe(false);
    expect(script.stderr).toMatch(STOPPED("slot"));
    // прогон зелёный — и остался зелёным: код выхода команды
    expect(script.status).toBe(0);

    // команда строкой — `slot '<команда>'`; красный прогон остаётся красным
    rmSync(path.join(dir, "server"));
    writeTree(dir, {
      "a.test.ts": LEAK("server", "", 'throw new Error("красный");'),
    });
    const direct = spawnSync(process.execPath, [SLOT, "bun test"], {
      cwd: dir,
      env: envOf(),
      encoding: "utf8",
      timeout: PATIENCE,
    });
    expect(direct.stderr).toContain(" 1 fail");
    expect(alive("server")).toBe(false);
    expect(direct.stderr).toMatch(STOPPED("slot"));
    expect(direct.status).toBe(1);
  });

  it("Временная копия test-red удалена — процессов из неё нет", () => {
    const repo = gitRepo(dir);
    repo.commit({ "src/a.ts": "export const a = 1;\n" }, "base");
    repo.git("switch", "-q", "-c", "feat/1-a");
    // pid — в каталог теста, а не копии: копии после прогона нет
    const server = path.join(dir, "server");
    repo.commit(
      {
        "src/a.ts": "export const a = 2;\n",
        "tests/lib/serve.ts": readFileSync(path.join(dir, "serve.ts"), "utf8"),
        "tests/capabilities/a/a.test.ts": `import { expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { a } from "../../../src/a.ts";
it("два", async () => {
  Bun.spawn([process.execPath, "tests/lib/serve.ts", ${JSON.stringify(server)}]);
  while (!existsSync(${JSON.stringify(server)})) await Bun.sleep(10);
  expect(a).toBe(2);
});
`,
      },
      "pr",
    );
    const r = runScript("test-red", ["--base", "main"], dir);
    expect(r.stdout).toContain("✅ 1 added test is red on base");
    expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(processes().some((p) => p.pid === pidOf("server"))).toBe(false);
    expect(r.stdout).toMatch(
      /^test-red: stopped what the run left running — .*serve\.ts/m,
    );
  });

  /** SIGKILL не даёт shell скрипта сделать ничего: за него останавливает процесс, который пишет журнал прогонов. */
  it("Прерванный прогон не оставляет процессов", async () => {
    project({ "a.test.ts": LEAK("server", "", "await Bun.sleep(50_000);") });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"] as const) {
      const done = start("sh", ["-c", ". .agents/slot.sh && bun test"]);
      const shell = running.at(-1)!.pid!;
      await until(() => existsSync(path.join(dir, "server")), "сервер теста");
      const group = () =>
        processes().filter((p) => p.pgid === shell && p.pid !== shell);
      expect(group().length).toBeGreaterThan(1);
      // Ctrl-C и закрытая сессия — всей группе, `kill` и таймаут инструмента — одному shell
      if (signal === "SIGINT") process.kill(-shell, signal);
      else process.kill(shell, signal);
      expect(await done).not.toBe(0);
      await until(() => !group().length, `группа прогона пуста (${signal})`);
      expect(alive("server")).toBe(false);
      rmSync(path.join(dir, "server"));
    }
  });

  it("Прерванный прогон `slot '<команда>'` и `precommit` не оставляет процессов", async () => {
    project(
      {
        "a.test.ts": LEAK("server", "", "await Bun.sleep(50_000);"),
        "b.test.ts": "",
      },
      // без очереди: скрипт, который проект не обернул
      { "test:standards": "bun test a.test.ts" },
    );
    gitRepo(dir);
    for (const args of [
      [SLOT, "bun test a.test.ts; true"],
      [path.join(SCRIPTS, "precommit.ts")],
    ]) {
      const done = start(process.execPath, args);
      const run = running.at(-1)!.pid!;
      await until(() => existsSync(path.join(dir, "server")), "сервер теста");
      process.kill(run, "SIGTERM");
      expect(await done).toBe(143);
      expect(processes().filter((p) => p.pgid === run)).toEqual([]);
      expect(alive("server")).toBe(false);
      rmSync(path.join(dir, "server"));
    }
  });

  it("`precommit` и `test-break` останавливают то, что оставила проверка, и говорят об этом и при зелёном прогоне", () => {
    gitRepo(dir);
    project(
      { "a.test.ts": LEAK(), "b.test.ts": LEAK("server2") },
      {
        // своя команда мимо очереди и скрипт в очереди — его строка приходит из вывода проверки
        "test:standards": "bun test a.test.ts",
        test: ". .agents/slot.sh && bun test b.test.ts; true",
      },
    );
    const r = spawnSync(
      process.execPath,
      [path.join(SCRIPTS, "precommit.ts")],
      { cwd: dir, env: envOf(), encoding: "utf8", timeout: PATIENCE },
    );
    expect(r.stdout).toContain("✅ test:standards — 1 passed");
    expect([alive("server"), alive("server2")]).toEqual([false, false]);
    expect(r.stdout).toMatch(STOPPED("precommit"));
    expect(r.stdout).toMatch(STOPPED("slot", "server2"));

    rmSync(path.join(dir, "server"));
    const broken = runScript(
      "test-break",
      [
        "--no-baseline",
        ...["--file", "serve.ts", "--find", '"ok"', "--replace", '"no"'],
        "--",
        ...["bun", "test", "a.test.ts"],
      ],
      dir,
    );
    expect(broken.stdout).toContain("❌ didn't fail");
    expect(alive("server")).toBe(false);
    expect(broken.stdout).toMatch(STOPPED("test-break"));
  });
});

/**
 * На машине одновременно идут прогоны других сессий, прокси и стеки: остановить чужое хуже, чем оставить своё. Свой процесс
 * — тот, у кого в окружении метка этого прогона; ни группа, ни родитель не отличают его от соседа.
 */
describe("Прогон не трогает чужих процессов", () => {
  it("Процесс, который жил до прогона, после него работает", async () => {
    project({ "a.test.ts": LEAK() });
    // та же группа процессов, что у прогона, и к концу прогона — такой же сирота
    const done = start("sh", [
      "-c",
      `(bun serve.ts before &) ; while [ ! -f before ]; do sleep 0.02; done; . .agents/slot.sh && bun test`,
    ]);
    const shell = running.at(-1)!.pid!;
    expect(await done).toBe(0);
    expect(alive("server")).toBe(false);
    expect(alive("before")).toBe(true);
    expect(groupOf(pidOf("before"))).toBe(shell);
  });

  it("Процесс соседнего прогона той же группы работает, пока идёт его прогон", async () => {
    project(
      {
        "a.test.ts": LEAK(),
        "b.test.ts": LEAK(
          "neighbor",
          "",
          'while (!existsSync("release")) await Bun.sleep(10);',
        ),
      },
      {
        "test:a": ". .agents/slot.sh && bun test a.test.ts",
        "test:b": ". .agents/slot.sh && bun test b.test.ts",
      },
    );
    // два скрипта разом в одной группе — как проверки `precommit`
    const done = start("sh", [
      "-c",
      "bun run test:b & while [ ! -f neighbor ]; do sleep 0.02; done; bun run test:a; touch a-done; wait",
    ]);
    await until(() => existsSync(path.join(dir, "a-done")), "первый прогон");
    expect(alive("server")).toBe(false);
    expect(alive("neighbor")).toBe(true);
    writeFileSync(path.join(dir, "release"), "");
    expect(await done).toBe(0);
    expect(alive("neighbor")).toBe(false);
  });

  /** Так уходит в фон демон, который уже может служить другим: ssh-мастер, gpg-agent, демон сборки. */
  it("Процесс, который сам ушёл в свою группу, работает, а строка называет его и команду, которая его остановит", () => {
    // свой вывод: унаследованный он держал бы открытым, и тест ждал бы его, а не прогона
    project({
      "a.test.ts": LEAK("server", 'detached: true, stderr: "ignore"'),
    });
    const r = bunRun("test");
    expect(r.status).toBe(0);
    expect(alive("server")).toBe(true);
    const pid = pidOf("server");
    expect(r.stderr).toMatch(
      new RegExp(
        `^slot: left running, in a process group of its own — ${pid} .*serve\\.ts server\\. Not needed — kill ${pid}$`,
        "m",
      ),
    );
    expect(r.stderr).not.toContain("slot: stopped");
  });

  it("Прогон, который всё погасил сам, строк об остановленном не печатает", () => {
    project({
      "a.test.ts": `import { afterAll, it } from "bun:test";
import { existsSync } from "node:fs";
const s = Bun.spawn([process.execPath, "serve.ts", "server"]);
afterAll(() => s.kill());
it("ходит на сервер", async () => { while (!existsSync("server")) await Bun.sleep(10); });
`,
    });
    const r = bunRun("test");
    expect(r.status).toBe(0);
    expect(alive("server")).toBe(false);
    expect(r.stderr).not.toContain("slot:");
  });
});

/** Песочница агента на macOS не запускает `ps`: таблица читается без него, иначе остановка молча не работала бы там. */
describe("Таблица процессов", () => {
  it("называет команду, каталог, группу и окружение процесса на этой системе", () => {
    const p = spawn(process.execPath, ["serve.ts", "server"], {
      cwd: dir,
      env: { ...process.env, LEFTOVERS_MARK: "x 1" },
      stdio: "ignore",
    });
    running.push(p);
    const me = processes().find((q) => q.pid === process.pid);
    const found = processes().find((q) => q.pid === p.pid);
    expect(found).toMatchObject({
      ppid: process.pid,
      pgid: me!.pgid,
      cwd: realpathSync(dir),
    });
    expect(found!.command).toEndWith("serve.ts server");
    // начало значения — не то же значение: метка соседа не должна сойти за свою
    expect(
      ["x 1", "x", "x 11"].map((v) => found!.has(`LEFTOVERS_MARK=${v}`)),
    ).toEqual([true, false, false]);
  });

  it("не прочиталась — строка с причиной, а не молчание", () => {
    expect(
      leftLines("slot", { stopped: [], away: [], unread: "ps: not permitted" }),
    ).toEqual([
      "slot: what the run left running isn't checked — ps: not permitted",
    ]);
  });
});

/** Серверы прежних версий и прогонов, убитых без шанса убрать за собой: их каталога уже нет, а память и порт заняты. */
describe("Остатки прежних прогонов test-red", () => {
  it("`check -g` называет процессы из удалённой копии и команду, которая их остановит; из живой копии — нет", async () => {
    const sb = sandbox();
    try {
      elves(sb, ["install", "-g"]);
      const copies = ["elves-red-1-gone", "elves-red-1-live"].map((name) =>
        path.join(sb.tmp, name),
      );
      const servers = copies.map((cwd, i) => {
        mkdirSync(cwd);
        const p = spawn(
          process.execPath,
          [path.join(dir, "serve.ts"), path.join(dir, `copy${i}`)],
          { cwd, stdio: "ignore" },
        );
        running.push(p);
        return p.pid!;
      });
      await until(
        () => [0, 1].every((i) => existsSync(path.join(dir, `copy${i}`))),
        "серверы копий",
      );
      rmSync(copies[0]!, { recursive: true });
      // каталог процесса без JIT на macOS не узнать (`ps`)
      const r = elves(sb, ["check", "-g"], { env: { BUN_JSC_useJIT: "1" } });
      const line = r.stdout
        .split("\n")
        .find((l) => l.includes("left by test-red"))!;
      expect(line).toContain(`${servers[0]} `);
      expect(line).toMatch(new RegExp(`stop: kill (?:\\d+ )*${servers[0]}\\b`));
      expect(line).not.toContain(String(servers[1]));
    } finally {
      sb.cleanup();
    }
  });
});

/**
 * Проверено на Bun 1.5.0: `exit` и `beforeExit` под `bun test` не зовутся ни в зелёном прогоне, ни в красном, ни в
 * прерванном, а `afterAll` — в том числе из preload — зовётся в первых двух.
 */
describe("Обработчик выхода процесса в тестах", () => {
  const STAND = `export function stand() {
  const s = Bun.spawn(["bun", "serve.ts"]);
  process.on("exit", () => s.kill());
}
`;
  it("Обработчик выхода процесса в тестах — ❌ с заменой", () => {
    const sb = sandbox();
    try {
      elves(sb, ["install"]);
      const before = elves(sb, ["check"]);
      expect(before.stdout).not.toContain("process.on(");
      writeTree(sb.proj, {
        "tests/lib/stand.ts": STAND,
        "tests/capabilities/a/a.test.ts": `import { it } from "bun:test";\nimport { stand } from "../../lib/stand.ts";\nit("a", stand);\n`,
      });
      const r = elves(sb, ["check"]);
      expect(r.code).toBe(1);
      expect(r.stdout).toContain(
        `  ❌ tests/lib/stand.ts:3: process.on("exit") — bun test doesn't call it, and what it cleans up stays after the run; put it into afterAll, for the whole run — afterAll of a preload in bunfig.toml\n`,
      );
    } finally {
      sb.cleanup();
    }
  });

  it("считается только в коде, который идёт в процессе bun test: файлы с bun:test, preload и то, что они импортируют", () => {
    const handler = 'process.once("beforeExit", () => {});\n';
    writeTree(dir, {
      "bunfig.toml": '[test]\npreload = "./tests/lib/setup.ts"\n',
      "tests/lib/setup.ts": handler,
      "tests/lib/deep.ts": handler,
      "tests/lib/alias.ts": `import "./deep";\nexport const a = 1;\n`,
      "tests/capabilities/a/a.test.ts": `import { it } from "bun:test";\nimport { a } from "@/tests/lib/alias";\n// process.on("exit", old);\nconst text = 'process.on("exit", x)';\nit(text, () => a);\n`,
      // скрипт сервера тест запускает процессом, e2e идёт под Playwright: там событие приходит
      "tests/lib/server.ts": handler,
      "tests/e2e/b.e2e.ts": `import { test } from "@playwright/test";\n${handler}`,
    });
    expect(exitHandlers(dir)).toEqual([
      { file: "tests/lib/deep.ts", line: 1, event: "beforeExit" },
      { file: "tests/lib/setup.ts", line: 1, event: "beforeExit" },
    ]);
  });
});
