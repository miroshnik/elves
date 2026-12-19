Job workflow Elves и фрагмента CI, который копируют проекты, ставит Node (`actions/setup-node`) только ради команды
`npm`: флоу и проекты на нём идут под Bun (эпик #953), рантайм job — шаг `oven-sh/setup-bun`.

`ci.yml` ставил Node 24 тестам, которые грузили харнесс под Node — Playwright, загрузчик Node, `node:test`. Модули флоу
грузит только Bun (#954, стандарт `exports#harness-load`): тесты ушли, шаг — с ними. В `npm.yml` шаг остаётся:
`bun publish` не умеет provenance, а trusted publishing требует npm CLI ≥ 11.5.1 — линию Node 24
(`tests/capabilities/elves/release`).

## Правило

Реестр — job из `.github/workflows/*.yml` Elves и YAML-фрагментов `skills/**/*.md` и `docs/*.md` (общий реестр
`tests/lib/yaml-fragments.ts`); фрагмент — список шагов без `jobs:` — одна job `steps`. Job с шагом
`actions/setup-node` держит и шаг, чей `run` начинает команду `npm`; `npm_config_cache=…` и npm в прозе — не команда.

Инструменты под Node, которые тесты Elves зовут как внешние, — knip по шебангу своего bin и `npm pack` — берут Node из
образа раннера: его версию они не задают.
