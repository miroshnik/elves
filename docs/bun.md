---
paths:
  - "**/package.json"
---

# Bun's built-in tools instead of packages

A rule Claude Code loads with `package.json` files. A package of the first
column goes into no `package.json` of the project: the second column is what
to use, the third — Bun's page on it. `elves check` reads this table and gives
a `❌` line for each; moving the code to the built-in is the project's own
task, not an edit in the session that saw the line.

- **Next.js — the only exception:** its server runs under Node, where Bun's
  built-ins don't exist, so a `package.json` with `next` keeps these packages
  (`○` lines).
- **Playwright runs under Bun:** `bun --bun playwright test` — without `--bun`
  the bin goes under Node by its shebang — in a package with `"type": "module"`:
  for a CommonJS one Playwright under Bun loads `.ts` specs as JavaScript and
  fails with «N errors building …». Its config, fixtures and factories use the
  built-ins too.

| Package                               | Bun's built-in       | Bun docs                                                                    |
| ------------------------------------- | -------------------- | --------------------------------------------------------------------------- |
| `pg`, `postgres`, `mysql2`, `mariadb` | `Bun.sql`            | [SQL](https://bun.com/docs/runtime/sql)                                     |
| `better-sqlite3`                      | `bun:sqlite`         | [SQLite](https://bun.com/docs/runtime/sqlite)                               |
| `@aws-sdk/client-s3`                  | `Bun.s3`             | [S3](https://bun.com/docs/runtime/s3)                                       |
| `ioredis`, `redis`                    | `Bun.redis`          | [Redis](https://bun.com/docs/runtime/redis)                                 |
| `dotenv`, `dotenv-expand`             | reading `.env` files | [Environment variables](https://bun.com/docs/runtime/environment-variables) |
| `bcrypt`, `bcryptjs`, `argon2`        | `Bun.password`       | [Hashing](https://bun.com/docs/runtime/hashing)                             |
| `node-fetch`                          | `fetch`              | [Fetch](https://bun.com/docs/runtime/networking/fetch)                      |
| `glob`, `fast-glob`                   | `Bun.Glob`           | [Glob](https://bun.com/docs/runtime/glob)                                   |
| `rimraf`, `cross-env`                 | Bun Shell, `Bun.$`   | [Shell](https://bun.com/docs/runtime/shell)                                 |
| `ts-node`, `tsx`                      | running `.ts` files  | [TypeScript](https://bun.com/docs/typescript)                               |
| `nodemon`                             | `bun --watch`        | [Watch mode](https://bun.com/docs/runtime/watch-mode)                       |
