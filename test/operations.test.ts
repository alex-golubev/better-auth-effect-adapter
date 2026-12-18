/**
 * Guards must hold under concurrency: Better Auth's database rate limiter relies on `incrementOne`
 * refusing a row that a concurrent request has just changed. The first call holds its row lock
 * in a transaction while the second one waits on it.
 */
import { isUniqueViolation } from '@better-auth/core/db/internal'
import { describe, expect } from '@effect/vitest'
import type { BetterAuthOptions } from 'better-auth'
import { Array, DateTime, Deferred, Effect, Fiber } from 'effect'
import { SqlClient, SqlError } from 'effect/sql'
import { make, run } from '../src/adapter'
import { type Database, mysqlDatabase, postgresDatabase, resetSchema, sqliteDatabase, withDatabase } from './harness'

const options: BetterAuthOptions = { rateLimit: { enabled: true, storage: 'database' } }

/** A nullable counter, like two-factor's `failedVerificationCount` on rows that predate it. */
const counterOptions: BetterAuthOptions = {
  plugins: [
    {
      id: 'counter',
      schema: { counter: { fields: { name: { type: 'string' }, hits: { type: 'number', required: false } } } },
    },
  ],
}

/** Ids come from the database: on MySQL, from a default that isn't AUTO_INCREMENT. */
const databaseIdOptions: BetterAuthOptions = { ...counterOptions, advanced: { database: { generateId: false } } }

/** Verification values under one id, as better-auth 1.7.28+ derives it from the identifier. */
const conflicting = Effect.map(DateTime.now, (now) => (value: string) => ({
  model: 'verification',
  data: { id: 'taken', identifier: 'taken', value, expiresAt: DateTime.toDateUtc(now) },
  forceAllowId: true,
}))

/** Runs `first` in a transaction held open while `second` runs, and returns what `second` got. */
const whileLocked = <A, B>(first: () => Promise<A>, second: () => Promise<B>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const locked = yield* Deferred.make<void>()
    const holder = yield* Effect.forkChild(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* run(first)
          yield* Deferred.succeed(locked, undefined)
          yield* Effect.sleep('300 millis')
        }),
      ),
    )
    yield* Deferred.await(locked)
    const result = yield* run(second)
    yield* Fiber.join(holder)
    return result
  })

const databases: ReadonlyArray<readonly [string, Database]> = [
  ['sqlite', sqliteDatabase()],
  ['pg', postgresDatabase()],
  ['mysql', mysqlDatabase()],
]

describe.each(databases)('operations (%s)', (name, database) => {
  withDatabase(database)((it) => {
    it.effect('incrementOne re-checks its guard on a row a concurrent call changed', () =>
      Effect.gen(function* () {
        yield* resetSchema(options)
        const adapter = (yield* make())(options)
        yield* Effect.promise(() =>
          adapter.create({ model: 'rateLimit', data: { key: 'ip', count: 1, lastRequest: 1 } }),
        )
        const bump = () =>
          adapter.incrementOne<{ count: number }>({
            model: 'rateLimit',
            where: [
              { field: 'key', value: 'ip' },
              { field: 'count', value: 1 },
            ],
            increment: { count: 1 },
          })
        expect(yield* whileLocked(bump, bump)).toBeNull()
        const after = yield* Effect.promise(() =>
          adapter.findOne<{ count: number }>({ model: 'rateLimit', where: [{ field: 'key', value: 'ip' }] }),
        )
        expect(after?.count).toBe(2)
      }),
    )

    it.effect('consumeOne re-checks its condition on a row a concurrent call changed', () =>
      Effect.gen(function* () {
        yield* resetSchema(options)
        const adapter = (yield* make())(options)
        const expiresAt = DateTime.toDateUtc(DateTime.add(yield* DateTime.now, { minutes: 1 }))
        yield* Effect.promise(() =>
          adapter.create({ model: 'verification', data: { identifier: 'otp', value: '1', expiresAt } }),
        )
        const consumed = yield* whileLocked(
          () =>
            adapter.update({
              model: 'verification',
              where: [{ field: 'identifier', value: 'otp' }],
              update: { identifier: 'used' },
            }),
          () => adapter.consumeOne({ model: 'verification', where: [{ field: 'identifier', value: 'otp' }] }),
        )
        expect(consumed).toBeNull()
        expect(yield* Effect.promise(() => adapter.count({ model: 'verification' }))).toBe(1)
      }),
    )

    // @effect/sql-pg decodes int8 as a JS BigInt.
    it.effect('incrementOne counts a NULL counter as 0', () =>
      Effect.gen(function* () {
        yield* resetSchema(counterOptions)
        const adapter = (yield* make())(counterOptions)
        yield* Effect.promise(() => adapter.create({ model: 'counter', data: { name: 'a' } }))
        const bumped = yield* Effect.promise(() =>
          adapter.incrementOne<{ hits: number | null }>({
            model: 'counter',
            where: [{ field: 'name', value: 'a' }],
            increment: { hits: 1 },
          }),
        )
        expect(bumped?.hits).toBe(1)
      }),
    )

    it.effect.runIf(name === 'mysql')('rolls back an insert whose id it cannot read back', () =>
      Effect.gen(function* () {
        yield* resetSchema(databaseIdOptions)
        const sql = yield* SqlClient.SqlClient
        yield* sql`ALTER TABLE ${sql('counter')} MODIFY ${sql('id')} varchar(36) NOT NULL DEFAULT (UUID())`
        const adapter = (yield* make())(databaseIdOptions)
        const exit = yield* Effect.exit(Effect.promise(() => adapter.create({ model: 'counter', data: { name: 'a' } })))
        expect(exit._tag).toBe('Failure')
        expect(yield* Effect.promise(() => adapter.count({ model: 'counter' }))).toBe(0)
      }),
    )

    it.effect('returns bigint columns as numbers', () =>
      Effect.gen(function* () {
        yield* resetSchema(options)
        const adapter = (yield* make())(options)
        const created = yield* Effect.promise(() =>
          adapter.create<{ key: string; count: number; lastRequest: unknown }>({
            model: 'rateLimit',
            data: { key: 'ip', count: 1, lastRequest: 1_700_000_000_000 },
          }),
        )
        const found = yield* Effect.promise(() =>
          adapter.findOne<{ lastRequest: unknown }>({ model: 'rateLimit', where: [{ field: 'key', value: 'ip' }] }),
        )
        expect(created.lastRequest).toBe(1_700_000_000_000)
        expect(found?.lastRequest).toBe(1_700_000_000_000)
      }),
    )

    it.effect('fails a conflicting create as a unique violation that better-auth recognizes', () =>
      Effect.gen(function* () {
        yield* resetSchema(options)
        const adapter = (yield* make())(options)
        const verification = yield* conflicting
        yield* Effect.promise(() => adapter.create(verification('first')))
        const { cause } = yield* Effect.flip(run(() => adapter.create(verification('second'))))
        expect(isUniqueViolation(cause)).toBe(true)
        expect(SqlError.isSqlError(cause)).toBe(true)
      }),
    )

    // The organization plugin reads a team member back after its insert loses a race, in its own transaction.
    it.effect("goes on in better-auth's transaction after a conflicting create", () =>
      Effect.gen(function* () {
        yield* resetSchema(options)
        const adapter = (yield* make())(options)
        const verification = yield* conflicting
        yield* Effect.promise(() => adapter.create(verification('first')))
        const stored = yield* Effect.promise(() =>
          adapter.transaction((trx) =>
            trx.create(verification('second')).then(
              () => undefined,
              () =>
                trx
                  .findOne<{ readonly value: string }>({
                    model: 'verification',
                    where: [{ field: 'id', value: 'taken' }],
                  })
                  .then((row) => row?.value),
            ),
          ),
        )
        expect(stored).toBe('first')
      }),
    )

    // The official suites run without prepared statements, where mysql2 inlines LIMIT and OFFSET itself.
    it.effect('reads pages through LIMIT and OFFSET parameters', () =>
      Effect.gen(function* () {
        yield* resetSchema(options)
        const adapter = (yield* make())(options)
        yield* Effect.forEach(['a', 'b', 'c', 'd', 'e'], (key) =>
          Effect.promise(() => adapter.create({ model: 'rateLimit', data: { key, count: 1, lastRequest: 1 } })),
        )
        const pages = yield* Effect.forEach(
          [
            [2, 0],
            [2, 1],
            [3, 3],
          ] as const,
          ([limit, offset]) =>
            Effect.promise(() =>
              adapter.findMany<{ readonly key: string }>({
                model: 'rateLimit',
                sortBy: { field: 'key', direction: 'asc' },
                limit,
                offset,
              }),
            ),
        )
        expect(
          Array.map(
            pages,
            Array.map((row) => row.key),
          ),
        ).toEqual([
          ['a', 'b'],
          ['b', 'c'],
          ['d', 'e'],
        ])
      }),
    )

    // A transaction holds one connection, whose session counter sees every statement mysql2 prepares on it.
    it.effect.runIf(name === 'mysql')('prepares one statement for all pages', () =>
      Effect.gen(function* () {
        yield* resetSchema(options)
        const sql = yield* SqlClient.SqlClient
        const adapter = (yield* make())(options)
        const page = (offset: number) =>
          run(() =>
            adapter.findMany({ model: 'rateLimit', sortBy: { field: 'key', direction: 'asc' }, limit: 10, offset }),
          )
        const prepared = sql<{ readonly Value: string }>`SHOW SESSION STATUS LIKE 'Com_stmt_prepare'`.pipe(
          Effect.flatMap((rows) => Effect.fromOption(Array.head(rows))),
          Effect.map(({ Value }) => Number(Value)),
        )
        const [first, last] = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* page(0)
            const first = yield* prepared
            yield* Effect.forEach([10, 20, 30], page)
            return [first, yield* prepared] as const
          }),
        )
        expect(last).toBe(first)
      }),
    )
  })
})
