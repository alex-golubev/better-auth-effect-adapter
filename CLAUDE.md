# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status: full rewrite in progress (branch `rewrite`)

`better-auth-effect` is a [Better Auth](https://better-auth.com) database adapter for Effect SQL (`effect/sql`). Version 1.0 is being rewritten from scratch for **effect 4.1+** and **better-auth 1.7+**. The old 0.4.x code (effect 3, better-auth 1.5) lives on `main` only. Both libraries changed a lot, so verify APIs against the installed packages rather than memory.

## Commands

```bash
pnpm build              # tsdown, ESM only → dist/index.mjs + index.d.mts (declarations from tsconfig.build.json: src only)
pnpm typecheck          # tsc (TypeScript 7, patched by @effect/tsgo for Effect diagnostics)
pnpm check              # Biome lint + format check (pnpm check:fix to apply)
pnpm test               # vitest project "unit"        (src/**/*.test.ts)
pnpm test:integration   # vitest project "integration" (test/**/*.test.ts; PG/MySQL need Docker)
pnpm test:all           # both
pnpm test:bun           # smoke test under Bun (test/bun-smoke.ts, needs bun; or `pnpm dlx bun@1 test/bun-smoke.ts`)
```

To run a single file: `pnpm vitest run src/where.test.ts` or `pnpm vitest run test/sqlite.test.ts`.

## Layout

- `src/` holds the library. Unit tests sit next to the code as `*.test.ts`.
- `test/` holds integration tests. They run against SQLite (in-memory), plus PostgreSQL and MySQL via testcontainers (`test/harness.ts`).
  - `sqlite.test.ts`, `postgres.test.ts`, `mysql.test.ts` run every official `@better-auth/test-utils` suite through `runOfficialSuites` (`test/suites.ts`).
  - `sqlite-snake-case.test.ts` runs them again with the client's name transforms (`camelToSnake` / `snakeToCamel`).
  - `bun-smoke.ts` (not a Vitest file) calls every adapter method once and checks the transaction bridge and `AuthCallError` under Bun with `@effect/sql-sqlite-bun`. It imports from `src/`, not the harness, whose Node drivers Bun may not load.
  - `schema.test.ts` checks the generated DDL, `issue-4.test.ts` the app-transaction bridge on all three databases, `operations.test.ts` the guards of `incrementOne`/`consumeOne` under concurrent writes, bigint results, conflicting creates and pages under prepared statements, `pool.test.ts` that auth shares the app's PostgreSQL pool, `values.test.ts` binary columns and trailing spaces, and `qualified-names.test.ts` model names such as `auth.user` (MySQL connects as root, via the harness option `root`, to create a database).
- Tests are written with `@effect/vitest`.
  - Test bodies are effects: `it.effect(name, () => Effect.gen(...))`.
  - Shared services come from `layer(...)` blocks. In `src/`, use `buildPerTest: true` when each test needs a fresh SQLite.
  - In `test/`, databases are layers (`sqliteDatabase()`, `postgresDatabase()`, `mysqlDatabase()`: a `Layer<SqlClient>` whose testcontainer stops with the layer). Share them through `withDatabase(layer)`, which is `layer(...)` with `excludeTestServices: true`. Integration tests need the live clock: `TestClock` would freeze the issue #4 deadlock guard (`Effect.timeout`) and the drivers' timers.
  - `test/auth.ts` holds the `Auth` service the integration tests build better-auth with, from `make()`.
  - Each test starts with `yield* resetSchema(options)`. `@effect/vitest`'s `beforeEach` can't require services.
  - Better-auth calls go through `run` / `bind` (inside transactions) or `Effect.promise` (outside them).
  - The official suites are the exception: `@better-auth/test-utils` drives Vitest through a Promise API, so `runOfficialSuites` runs the database layer on a `ManagedRuntime`.

## CI and releases

- `.github/workflows/ci.yml` runs on pushes and PRs to `main`:
  - typecheck, Biome, unit tests and build on Node 22/24/26;
  - integration tests with Docker;
  - the Bun smoke test on the latest Bun.
- `compat.yml` runs the full suite weekly on the latest `effect` and `better-auth` releases, since the peer ranges let users upgrade before we do. Dependabot (`.github/dependabot.yml`) groups effect, better-auth and tooling updates.
- `main` is protected by a ruleset.
  - Changes go through a PR, which needs the five CI jobs green and an up-to-date branch.
  - No force pushes or deletion.
  - The admin can bypass only through a PR, so direct pushes fail, including mine.
  - Work on a branch, `gh pr create`, wait for the checks, then merge (rebase keeps the commits).
- Release tags `v*` can't be moved or deleted (ruleset "release tags").
- `release.yml` publishes on a pushed `vX.Y.Z` tag.
  - npm trusted publishing (OIDC): no token is stored, and the package gets provenance.
  - It creates the GitHub release from the version's `CHANGELOG.md` section.
  - To release: merge a PR with the `X.Y.Z` commit, then tag the merged commit and push the tag. Details are in `CONTRIBUTING.md`.
  - Trusted publishing must be set up on npmjs.com, under the package's Settings → Trusted Publisher → GitHub Actions, with direct `npm publish` allowed. Do it right before a release: an unused setup expires after 2 days.
- Commits must use the GitHub noreply email; this repo's local git config sets it. GitHub rejects pushes that expose the private one.

## Code style

- **Write functional, declarative Effect code.** Imperative code is not acceptable in `src/` or `test/`:
  - Don't use `throw`, `try`/`catch`, `let`, loops (`for`/`while`), `switch`, mutation (`push`/`splice`/assignment), or `if` statements.
  - `Effect.try` is allowed only to wrap third-party code that throws (for example better-auth's `getFieldName`), mapping the failure to a typed error. Never use it around our own code; make our code fail as a value instead.
  - Errors are values. Fail with typed errors (`Effect.fail`, `Effect.filterOrFail`, `Effect.fromOption` + `mapError`), and keep the error type in the signature.
  - Use `Option` instead of null/undefined checks for values that drive logic. `x ?? default` for a parameter's default value is fine.
  - Branch on a dialect (or another closed set) with lookup tables like `Record<Dialect, …>`. Use `Match` for multi-way branching on values or types. Ternaries are fine for simple two-way expressions.
  - Use `effect`'s `Array`/`Option`/`Order`/`Predicate` and `pipe`. Use `Effect.forEach`/`Effect.all` instead of looping with `yield*`.
  - Escape hatches exist only at the boundaries:
    - better-auth's Promise interface: run effects with `Effect.runPromiseWith`;
    - the synchronous `fromContext`: `Effect.runSync` on top of the Effect-based `make`.
- `pnpm typecheck` enforces the rules of `@effect/tsgo`'s `effect-native` and `antipattern` presets as errors (`diagnosticSeverity` in `tsconfig.json`), in `src/` and `test/` alike:
  - no `async` functions, `new Promise`, or `Promise.all`/`Promise.race` inside effects;
  - Effect's `Array`, `String` and `Record` instead of native methods (`.map`, `.join`, `.replace`, `Object.entries`, …), and `Number` instead of hand-written numeric helpers (`Math.min`/`Math.max` clamps, sums, rounding, …);
  - `DateTime`/`Clock` instead of `new Date()`/`Date.now()`;
  - Schema instead of `JSON`;
  - no global `console`, `fetch`, `Math.random`, timers or `process.env`;
  - `Effect.try`/`tryPromise` always with a `catch` that maps to a typed error, no `try`/`catch` in generators;
  - `Effect.provide(layer)` only at entry points. In tests, share layers through `layer(...)` blocks, and build a local one with `Layer.build` + `Effect.provideContext`.
- Import Effect modules by their own names from the barrel: `import { Array, Option, Record, String } from 'effect'`, with no aliases such as `Arr` or `Str`.
  - `preferBarrelImport` (with `barrelImportPackages: ["effect"]`) rejects `effect/Array`-style module imports.
  - Shadowing the globals `Array` and `String` is intended, since the rules above forbid the natives anyway, so Biome's `noShadowRestrictedNames` is off.
  - Type positions still resolve to the global types (`Record<K, V>`, `Array<T>`).
  - Where `String` is imported, convert values with a template literal instead of `String(x)`.
- Biome (`biome.json`): 2-space indent, 120 columns, single quotes, no semicolons, trailing commas.
- Use `import type` for type-only imports.
- Unused variables are errors.
- TypeScript is strict, with `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`.
- Peer dependencies are `effect` and `better-auth`. Drivers are dev-only.

## Key facts

- effect 4 has no `Runtime`. Capture a `Context` (`Effect.context()`) and run it with `Effect.runPromiseWith(ctx)`. A rejected promise carries the original error instance.
- Detect the dialect with `sql.onDialectOrElse`; don't ask the user for it.
- `.raw` skips `transformQueryNames`. Compile first, then run `sql.unsafe(q, p).raw` to get row counts.
- `sql('col')` is an Identifier, not a Fragment, so wrap it as `` sql`${sql('col')}` `` inside `sql.and`/`sql.or`. Note that `sql.or([])` compiles to `1=1`.
- In better-auth 1.7, `select` and `sortBy` arrive as logical names; map them with `getFieldName({ model: modelKey, field })`. `in`/`not_in` arrays are never value-converted by the factory.
- Inside an app transaction, adapter calls must run on the caller's context via the ALS bridge. On the root context they deadlock on SQLite and escape the transaction on PG/MySQL. This is GitHub issue #4.
  - `src/context.ts` holds the bridge. `run(() => promise)` and `bind(auth).use/handler` put the caller's Effect context into an `AsyncLocalStorage`.
  - The adapter's runner uses that context only when it carries the adapter's own `SqlClient` (`ambientContext`); otherwise it uses the root context.
  - `config.transaction` runs better-auth's callback inside `sql.withTransaction` on that ambient context, so inside an app transaction it becomes a savepoint.
  - `test/issue-4.test.ts` is the regression test.
- MySQL:
  - `LIMIT` and `OFFSET` are parameters, as on the other dialects, so each page doesn't become a new prepared statement. mysql2 binds them since 3.24 by taking the integer type MySQL reports for the placeholder; before, they failed with `Incorrect arguments to mysqld_stmt_execute`. Every `@effect/sql-mysql2` 4 requires mysql2 3.24.4 or later. `operations.test.ts` counts the session's `Com_stmt_prepare` to check that pages share a statement.
  - There is no `RETURNING` (`returning.mysql` in `src/operations.ts`). Inserts read the row back by id: the one better-auth generated, else `insertId`. The latter runs in a transaction, so an unreadable id rolls the insert back. `update`, `consumeOne` and `incrementOne` lock the matching rows with `SELECT … FOR UPDATE` inside `sql.withTransaction`, then write and read back by id. MySQL can't `LIMIT` an `IN` subquery.
  - Default collations ignore case, so `sensitive` string comparisons bind the value with `COLLATE utf8mb4_0900_bin` (`src/where.ts`). It is NO PAD; `utf8mb4_bin` pads, so `'abc'` would equal `'abc '`. `=` and `IN` keep the plain comparison too, so the lookup stays an exact index lookup. This works on any schema, including `_ci` columns.
  - mysql2 reads and writes `Date` in the process's local time zone by default. Apps need `timezone: 'Z'`; with a `url`, `MysqlClient` ignores `poolConfig`, so it goes into the URL (`?timezone=Z`). The adapter can't fix this, since the driver parses dates.
- `effect/sql`, the `@effect/sql-*` drivers and `@effect/vitest` are marked `@stability unstable`, so they may break between minor versions. They are allow-listed in `tsconfig.json` (`allowedUnstableApis`).
- Both `@effect/sql-pg` and `@effect/sql-mysql2` use server-side prepared statements by default, cached per connection by SQL text. A cached statement outlives a table recreated with different column types on a live pool.
  - PostgreSQL fails loudly: `operator does not exist: uuid = text`.
  - MySQL 8.4 fails intermittently, depending on which pooled connection still holds the old statement. Inserts fail with "Data too long", updates with "Truncated incorrect DOUBLE value", and reads silently match nothing.
  - The harness option `preparedStatements: false` (PG `prepare: false`, MySQL `disablePreparedStatements: true`) is used by the tests that recreate tables with different column types: the official suites, `schema.test.ts` and `values.test.ts`. The others keep the drivers' default.
- The DDL generator (`src/schema.ts`) is also what integration tests use to build schemas. In `test/harness.ts`, the effect `resetSchema(options)` drops all tables and recreates them.
  - `SchemaConfig.rename` maps better-auth's names to physical ones before index names are computed. `createSchema` and the harness pass `clientNames(sql, dialect)`, the client's own rendering of an identifier, so the DDL follows `transformQueryNames` exactly as queries do.
- Driver name transforms (`transformQueryNames` / `transformResultNames`) work with the adapter, with three caveats:
  - better-auth's own `fields` names must stay round-trip safe (camelCase), since results come back through `transformResultNames`;
  - PostgreSQL needs `transformJson: false`, or keys inside jsonb are renamed on read;
  - MySQL has no such option.
- `README.md` documents user-facing behavior and `CHANGELOG.md` the 0.4 → 1.0 migration. Keep both in sync with behavior changes.
- SQLite (`node:sqlite`): `Date` and plain objects can't be bound as parameters.
- effect 4's `Equal` (and `Array.contains`, `dedupe`, …) compares structurally and throws on the prototype of a Buffer or Uint8Array. Compare values from rows by reference.
- Read records keyed by data (or by user-supplied names) with `Record.get`, which checks own keys: `byKey['constructor']` is `Object`.
- Every client escapes identifiers with `Statement.defaultEscape`, which reads a dot as a qualifier: `sql('auth.user')` is `"auth"."user"`. The DDL quotes with the same function, and `clientNames` parses the compiled path back. Generated index names use the bare table name. SQLite takes the schema on the index name (`CREATE INDEX "auth"."i" ON "user"`) and only a bare name in `REFERENCES`, and rejects `"auth"."t".*`, so the join subquery selects through an alias.
- PostgreSQL re-checks only a statement's outer conditions on a row that a concurrent write changed, not a subquery's. `firstMatch` (`consumeOne` / `incrementOne`) therefore repeats the condition outside its `id IN (SELECT … LIMIT 1)`.
- `@effect/sql-pg` returns int8 as a JS BigInt. The adapter turns BigInts in result rows into numbers (`withNumbers` in `src/adapter.ts`).
- Drivers of one dialect shape raw results differently, and `@effect/sql-sqlite-bun`'s `.raw` returns rows with no count. So `updateMany`/`deleteMany` count in SQL (`writtenRows` in `src/operations.ts`): `RETURNING 1` on SQLite, a CTE with `COUNT(*)` on PostgreSQL, mysql2's `affectedRows` on MySQL.
- `incrementOne` compiles to `COALESCE(col, 0) + n`. better-auth's own fallback treats a NULL counter as 0, and two-factor relies on that.
- `make()` drops `sql.transactionService` and `Tracer.ParentSpan` from the context it keeps. A transaction or span open around it has ended by the time queries run.
- A failed statement aborts a PostgreSQL transaction (25P02 afterwards), yet better-auth carries on after a unique violation on `create`. Since 1.7.28 it reads verification values back (their ids derive from the identifier), and the organization plugin reads team members back inside its own transaction.
  - So PG inserts are `ON CONFLICT DO NOTHING RETURNING *` (`pgReturning` in `src/operations.ts`). No row back fails with a `SqlError`/`UniqueViolation` the adapter builds, with SQLSTATE 23505 in its cause, which is what better-auth's `isUniqueViolation` looks for.
  - Savepoints were rejected: they cost two extra round trips per insert.
  - PostgreSQL rejects `ON CONFLICT` on a table with a `DEFERRABLE` unique constraint.
  - effect classifies only `SQLITE_CONSTRAINT_UNIQUE` as `UniqueViolation`, so a duplicate primary key on SQLite is a `ConstraintError`. better-auth recognizes both.
- `in`/`not_in` give null list elements their own `IS [NOT] NULL` clause. SQL's `NOT IN (…, NULL)` matches nothing.
- `delete` with an empty `where` deletes nothing. `deleteMany` with an empty `where` clears the table, as the official suites require.
