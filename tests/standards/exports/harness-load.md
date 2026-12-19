Модули пакета `@miroshnik/elves` — харнесс, модель архитектуры, фрагмент правил линта и `github` — грузит только Bun: тест
проекта импортирует их в `bun test` и в Playwright под `bun --bun` (`docs/bun.md`, #917), из пакета в devDependencies
(#556) или из копии скиллов.

Флоу держит Bun, GitHub и Claude Code, совместимость с остальным ему не нужна (эпик #953): ни один проект на флоу не
грузил эти модули под Node. Поэтому пакет отдаёт исходники, а не то, что из них собрано:

- `exports` ведут каждый модуль на исходник `.ts` одной строкой, без условий: Bun и тайпчекер проекта берут его как
  есть (строгие опции проекта — стандарт `exports#consumer-typecheck`). `elves pack` ставит версию и ничего не
  собирает, `npm publish` публикует те же файлы, что лежат в репозитории (`tests/capabilities/elves/release`).
- Модули — обычные модули Bun: `import.meta`, `await` на верхнем уровне и API Bun в них разрешены, путь к соседнему
  файлу — значение при загрузке модуля.
- Своего `scripts/package.json` с `"type": "module"` у скиллов нет: формат модуля Bun берёт из самого файла, и копия
  скилла грузится в проекте с `"type": "commonjs"` без него.
- Репортёр knip `spec/knip-hints` — такой же модуль `.ts` (#999): его грузит сам knip, и `deadCode` запускает knip под
  Bun, мимо шебанга его bin. Под Node он был файлом `.cjs` с типами рядом: Node типы в `node_modules` не снимает.
- Под Node модуль пакета не грузится: проект получает ошибку самого Node о типах в `node_modules`
  (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), своей проверки рантайма у модулей нет. Проект не на Bun и Playwright
  под Node раньше называет `elves check` (`tests/capabilities/elves/update`).
- Типы Node приходят с `@types/bun` — своей строки `@types/node` в devDependencies Elves нет; Node CI Elves не
  ставит (стандарт `workflows#setup-node`).

Проверка — настоящие раннеры во временном проекте: `bun test` и Playwright под Bun, с копией скиллов и с пакетом,
поставленным `bun install` из tarball `npm pack`, как из реестра. Имитация загрузки своими средствами — не тот
загрузчик, что ломается у проектов (#303).
