/**
 * Issue #4: auth calls inside an app's `sql.withTransaction` froze SQLite and escaped the
 * transaction on pooled databases, where only the rollback tests catch it.
 */
import { SqliteClient } from '@effect/sql-sqlite-node'
import { describe, expect } from '@effect/vitest'
import { DateTime, Effect, Exit, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { bind, run } from '../src/adapter'
import { dialectOf, dialectProfiles } from '../src/dialect'
import { toSqlValue } from '../src/where'
import { Auth, authOptions, signUpBody } from './auth'
import { type Database, mysqlDatabase, postgresDatabase, resetSchema, sqliteDatabase, withDatabase } from './harness'

const rowsIn = (table: string, where: { readonly column: string; readonly value: string }) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ n: number }>`SELECT COUNT(*) AS n FROM ${sql(table)} WHERE ${sql(where.column)} = ${where.value}`,
      ([row]) => Number(row?.n),
    ),
  )

const usersWith = (email: string) => rowsIn('user', { column: 'email', value: email })

const appWrite = (identifier: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const now = toSqlValue(dialectProfiles[yield* dialectOf])(DateTime.toDateUtc(yield* DateTime.now))
    yield* sql`INSERT INTO ${sql('verification')} ${sql.insert({
      id: identifier,
      identifier,
      value: 'app',
      expiresAt: now,
      createdAt: now,
      updatedAt: now,
    })}`
  })

/** If the deadlock comes back, this fails instead of hanging. */
const inAppTransaction = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.exit(
    Effect.timeout(
      Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(body)),
      '5 seconds',
    ),
  )

const databases: ReadonlyArray<readonly [string, Database]> = [
  ['sqlite', sqliteDatabase()],
  ['pg', postgresDatabase()],
  ['mysql', mysqlDatabase()],
]

describe.each(databases)('issue #4: auth calls inside an app transaction (%s)', (_, database) => {
  withDatabase(Layer.provideMerge(Auth.layer, database))((it) => {
    it.effect('commits auth writes together with the app transaction', () =>
      Effect.gen(function* () {
        yield* resetSchema(authOptions)
        const auth = yield* Auth
        const email = 'commit@example.com'
        const exit = yield* inAppTransaction(
          Effect.gen(function* () {
            yield* appWrite('app-commit')
            yield* run(() => auth.api.signUpEmail({ body: signUpBody(email) }))
            return yield* usersWith(email)
          }),
        )
        expect(exit).toEqual(Exit.succeed(1))
        expect(yield* usersWith(email)).toBe(1)
        expect(yield* rowsIn('verification', { column: 'id', value: 'app-commit' })).toBe(1)
      }),
    )

    it.effect('rolls auth writes back together with the app transaction', () =>
      Effect.gen(function* () {
        yield* resetSchema(authOptions)
        const auth = yield* Auth
        const email = 'rollback@example.com'
        const exit = yield* inAppTransaction(
          Effect.gen(function* () {
            yield* appWrite('app-rollback')
            const { user } = yield* run(() => auth.api.signUpEmail({ body: signUpBody(email) }))
            return yield* Effect.fail({ reason: 'app failure', userId: user.id })
          }),
        )
        expect(Exit.isFailure(exit)).toBe(true)
        expect(yield* usersWith(email)).toBe(0)
        expect(yield* rowsIn('verification', { column: 'id', value: 'app-rollback' })).toBe(0)
      }),
    )

    it.effect('carries the transaction through bind(auth).use and bind(auth).handler', () =>
      Effect.gen(function* () {
        yield* resetSchema(authOptions)
        const bound = bind(yield* Auth)
        const exit = yield* inAppTransaction(
          Effect.gen(function* () {
            yield* bound.use((api) => api.signUpEmail({ body: signUpBody('use@example.com') }))
            const body = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
              signUpBody('handler@example.com'),
            )
            const response = yield* bound.handler(
              new Request('http://localhost:3000/api/auth/sign-up/email', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body,
              }),
            )
            const visible = yield* usersWith('handler@example.com')
            return yield* Effect.fail({ status: response.status, visible })
          }),
        )
        expect(exit).toEqual(Exit.fail({ status: 200, visible: 1 }))
        expect(yield* usersWith('use@example.com')).toBe(0)
        expect(yield* usersWith('handler@example.com')).toBe(0)
      }),
    )

    // better-auth 1.7.28+ derives a verification id from its identifier; when a concurrent request
    // stored it first, the insert fails and better-auth reads that row back.
    it.effect('keeps the app transaction usable after a failed auth insert', () =>
      Effect.gen(function* () {
        yield* resetSchema(authOptions)
        const auth = yield* Auth
        const { adapter } = yield* Effect.promise(() => auth.$context)
        const expiresAt = DateTime.toDateUtc(yield* DateTime.now)
        const insert = (value: string) =>
          run(() =>
            adapter.create({
              model: 'verification',
              data: { id: 'taken', identifier: 'taken', value, expiresAt },
              forceAllowId: true,
            }),
          )
        const exit = yield* inAppTransaction(
          Effect.gen(function* () {
            yield* insert('first')
            yield* Effect.flip(insert('second'))
            const stored = yield* run(() =>
              adapter.findOne<{ readonly value: string }>({
                model: 'verification',
                where: [{ field: 'id', value: 'taken' }],
              }),
            )
            return stored?.value
          }),
        )
        expect(exit).toEqual(Exit.succeed('first'))
        expect(yield* rowsIn('verification', { column: 'id', value: 'taken' })).toBe(1)
      }),
    )

    it.effect('ignores a bridged context backed by another SqlClient', () =>
      Effect.gen(function* () {
        yield* resetSchema(authOptions)
        const auth = yield* Auth
        // Another database, without auth tables: auth queries must not go there.
        const other = yield* Layer.build(SqliteClient.layer({ filename: ':memory:' }))
        yield* run(() => auth.api.signUpEmail({ body: signUpBody('other@example.com') })).pipe(
          Effect.provideContext(other),
        )
        expect(yield* usersWith('other@example.com')).toBe(1)
      }),
    )
  })
})
