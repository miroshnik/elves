/**
 * Уборка в конце прогона: `bun test` не зовёт `process.on("exit")` (tests/capabilities/slot/leftovers), а хук файла убрал бы
 * общее для файлов раньше времени. Её зовёт `afterAll` preload — `after-run.preload.ts`. Не спека.
 */
const cleanups: (() => void)[] = [];

/** Вызвать в конце прогона; у воркера `--parallel` — в конце его файла. */
export const afterRun = (cleanup: () => void) => void cleanups.push(cleanup);

/** Вызвать накопленное, каждое один раз. */
export function cleanUp() {
  for (const cleanup of cleanups.splice(0)) cleanup();
}
