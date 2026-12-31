---
paths:
  - "**/package.json"
---

# Bun's built-in tools instead of packages

Claude Code loads this rule with `package.json` files. Don't add a package of
the first column to the project, use the built-in tool of the second one.
`elves check` reads this table and prints a `❌` line for every such package.
Moving the code to the built-in tool is a task of its own: don't do it in the
session that saw the line.

- **Playwright runs under Bun:** `bun --bun playwright test`. Without `--bun`
  its shebang starts Node. The package needs `"type": "module"`: in a CommonJS
  one Playwright under Bun loads `.ts` specs as JavaScript and fails with «N
  errors building …». Its config, fixtures and factories use the built-in tools
  too.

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
