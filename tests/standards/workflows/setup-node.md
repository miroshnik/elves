Workflow Elves и фрагменты CI, которые копируют проекты, не ставят Node: флоу и проекты на нём идут под Bun (эпик #953),
рантайм job — шаг `oven-sh/setup-bun`.

`ci.yml` ставил Node 24 тестам, которые грузили харнесс под Node; модули флоу грузит только Bun (#954, стандарт
`exports#harness-load`), и тесты ушли. Последним шаг держал `npm.yml` — ради npm CLI, без которого нет trusted publishing
и provenance; npm CLI идёт под Bun (#999), почему не `bun publish` — `tests/capabilities/elves/release`.

## Правило

Реестр — job из `.github/workflows/*.yml` Elves и YAML-фрагментов `skills/**/*.md` и `docs/*.md` (общий реестр
`tests/lib/yaml-fragments.ts`); фрагмент — список шагов без `jobs:` — одна job `steps`.

- Шага `actions/setup-node` нет ни в одной job, без исключений.
- Команда `npm` в `run` — только `bunx --bun npm…`: голый `npm` и `bunx npm` идут под Node образа раннера по шебангу
  своего bin. `npm_config_cache=…` и npm в прозе — не команда.

Тесты Elves зовут `npm pack` как внешний инструмент — тем же упаковщиком, что публикует, — и берут npm из образа раннера:
его версию они не задают.
