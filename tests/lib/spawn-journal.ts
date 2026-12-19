import { appendFileSync } from "node:fs";
import path from "node:path";

/**
 * Preload перечня тестов (`spec-diff.parse-source`): каждый запуск процесса пишется строкой в журнал `$SPAWN_JOURNAL` —
 * файл теста от рабочего каталога (`?`, если в стеке его нет: запуск после `await`) и команда — и идёт дальше как обычно.
 * `node:child_process` в Bun запускает процессы через `Bun.spawn` и `Bun.spawnSync`, поэтому обёрнуты только они. Не спека.
 */
type Fn = (...args: unknown[]) => unknown;

const recorded = (fn: Fn): Fn =>
  function (this: unknown, ...args) {
    const [first] = args as [string[] | { cmd: string[] }];
    const file = /(\/[^\s():]+\.test\.ts):\d/.exec(
      new Error().stack ?? "",
    )?.[1];
    const cmd = Array.isArray(first) ? first : first.cmd;
    appendFileSync(
      process.env.SPAWN_JOURNAL!,
      `${file ? path.relative(process.cwd(), file) : "?"}: ${JSON.stringify(cmd.join(" "))}\n`,
    );
    return fn.apply(this, args);
  };

Error.stackTraceLimit = 100;
Object.assign(Bun, {
  spawn: recorded(Bun.spawn as Fn),
  spawnSync: recorded(Bun.spawnSync as Fn),
});
