import { Array, Effect, Option, Predicate, pipe, Record } from 'effect'
import { type SqlClient, SqlError, type Statement } from 'effect/sql'
import type { Dialect } from './dialect'
import { adapterError, type EffectSqlAdapterError } from './errors'

/** Keyed by physical column names, as the factory expects. */
export type Row = Record<string, unknown>

type Fragment = Statement.Fragment
type Operation<A> = Effect.Effect<A, SqlError.SqlError | EffectSqlAdapterError>

export interface Sort {
  readonly column: string
  readonly direction: 'asc' | 'desc'
}

export interface Read {
  readonly table: string
  /** Physical names; empty selects all. */
  readonly columns: ReadonlyArray<string>
  readonly where: Option.Option<Fragment>
}

export interface Page {
  readonly sort: Option.Option<Sort>
  readonly limit: number
  readonly offset: Option.Option<number>
}

const empty = (sql: SqlClient.SqlClient): Fragment => sql.literal('')

const whereSql = (sql: SqlClient.SqlClient, where: Option.Option<Fragment>): Fragment =>
  Option.match(where, { onNone: () => empty(sql), onSome: (condition) => sql`WHERE ${condition}` })

const columnsSql = (sql: SqlClient.SqlClient, columns: ReadonlyArray<string>): Fragment =>
  Array.match(columns, {
    onEmpty: () => sql.literal('*'),
    onNonEmpty: (names) => sql.join(', ', false)(Array.map(names, (name) => sql`${sql(name)}`)),
  })

const orderBySql = (sql: SqlClient.SqlClient, sort: Option.Option<Sort>): Fragment =>
  Option.match(sort, {
    onNone: () => empty(sql),
    onSome: ({ column, direction }) =>
      sql`ORDER BY ${sql(column)} ${sql.literal(direction === 'desc' ? 'DESC' : 'ASC')}`,
  })

const nonNegativeInteger = (name: string, value: number): Effect.Effect<number, EffectSqlAdapterError> =>
  Effect.succeed(value).pipe(
    Effect.filterOrFail(
      (n) => Number.isSafeInteger(n) && n >= 0,
      () => adapterError(`${name} must be a non-negative integer, got ${value}`),
    ),
  )

/**
 * mysql2 can't bind LIMIT/OFFSET, so MySQL gets validated literals. Elsewhere they stay parameters:
 * a literal per page would make each page a new prepared statement.
 */
const pageNumber: Record<Dialect, (sql: SqlClient.SqlClient, n: number) => Fragment> = {
  sqlite: (sql, n) => sql`${n}`,
  pg: (sql, n) => sql`${n}`,
  mysql: (sql, n) => sql.literal(String(n)),
}

const pageSql = (
  sql: SqlClient.SqlClient,
  dialect: Dialect,
  { sort, limit, offset }: Page,
): Effect.Effect<Fragment, EffectSqlAdapterError> =>
  Effect.gen(function* () {
    const rows = yield* nonNegativeInteger('limit', limit)
    const skip = yield* Option.match(offset, {
      onNone: () => Effect.succeed(empty(sql)),
      onSome: (n) =>
        Effect.map(nonNegativeInteger('offset', n), (valid) => sql`OFFSET ${pageNumber[dialect](sql, valid)}`),
    })
    return sql`${orderBySql(sql, sort)} LIMIT ${pageNumber[dialect](sql, rows)} ${skip}`
  })

/** `.raw` skips `transformQueryNames`, so compile first. */
const executeRaw = (sql: SqlClient.SqlClient, statement: Statement.Statement<Row>) =>
  Effect.flatMap(
    Effect.sync(() => statement.compile()),
    ([query, params]) => sql.unsafe(query, params).raw,
  )

/** mysql2's result header for a write. */
export const affectedRows = (raw: unknown): Effect.Effect<number, EffectSqlAdapterError> =>
  pipe(
    Option.liftPredicate(raw, Predicate.hasProperty('affectedRows')),
    Option.map((result) => result.affectedRows),
    Option.filter((count) => Predicate.isNumber(count) || Predicate.isBigInt(count)),
    Option.map(Number),
    Effect.fromOption,
    Effect.mapError(() => adapterError('The mysql driver did not report affected rows')),
  )

interface Total {
  readonly total: unknown
}

const totalOf = (rows: ReadonlyArray<Total>): number =>
  pipe(
    Array.head(rows),
    Option.map((row) => Number(row.total)),
    Option.getOrElse(() => 0),
  )

/**
 * Counted in SQL, which every driver of a dialect runs alike: their raw results differ, and
 * `@effect/sql-sqlite-bun`'s has no count at all. MySQL has no RETURNING; mysql2 is its only driver.
 */
const writtenRows: Record<Dialect, (sql: SqlClient.SqlClient, write: Statement.Statement<Row>) => Operation<number>> = {
  sqlite: (sql, write) => Effect.map(sql`${write} RETURNING 1`, (rows) => rows.length),
  // One row back, however many were written.
  pg: (sql, write) =>
    Effect.map(
      sql<Total>`WITH ${sql('written')} AS (${write} RETURNING 1) SELECT COUNT(*) AS ${sql('total')} FROM ${sql('written')}`,
      totalOf,
    ),
  mysql: (sql, write) => Effect.flatMap(executeRaw(sql, write), affectedRows),
}

export const firstOrNull = (rows: ReadonlyArray<Row>): Row | null => Option.getOrNull(Array.head(rows))

const firstRow = (rows: ReadonlyArray<Row>, message: string): Effect.Effect<Row, EffectSqlAdapterError> =>
  Effect.mapError(Effect.fromOption(Array.head(rows)), () => adapterError(message))

interface Returning {
  readonly insert: (sql: SqlClient.SqlClient, table: string, data: Row) => Operation<Row>
  readonly update: (
    sql: SqlClient.SqlClient,
    table: string,
    where: Option.Option<Fragment>,
    data: Row,
  ) => Operation<Row | null>
  /** Deletes at most one matching row. */
  readonly consume: (sql: SqlClient.SqlClient, table: string, where: Option.Option<Fragment>) => Operation<Row | null>
  readonly modifyOne: (
    sql: SqlClient.SqlClient,
    table: string,
    where: Option.Option<Fragment>,
    assignments: Fragment,
  ) => Operation<Row | null>
}

/**
 * At most one row, atomically, in a single statement. PostgreSQL re-checks only the outer
 * condition on a row a concurrent write changed, not the subquery, hence the condition twice.
 */
const firstMatch = (sql: SqlClient.SqlClient, table: string, where: Option.Option<Fragment>): Fragment => {
  const first = sql`${sql('id')} IN (SELECT ${sql('id')} FROM ${sql(table)} ${whereSql(sql, where)} LIMIT 1)`
  return Option.match(where, { onNone: () => first, onSome: (condition) => sql`${first} AND (${condition})` })
}

const nativeReturning: Returning = {
  insert: (sql, table, data) =>
    Effect.flatMap(sql<Row>`INSERT INTO ${sql(table)} ${sql.insert(data).returning('*')}`, (rows) =>
      firstRow(rows, `INSERT into "${table}" returned no row`),
    ),
  update: (sql, table, where, data) =>
    Effect.map(sql<Row>`UPDATE ${sql(table)} SET ${sql.update(data)} ${whereSql(sql, where)} RETURNING *`, firstOrNull),
  consume: (sql, table, where) =>
    Effect.map(sql<Row>`DELETE FROM ${sql(table)} WHERE ${firstMatch(sql, table, where)} RETURNING *`, firstOrNull),
  modifyOne: (sql, table, where, assignments) =>
    Effect.map(
      sql<Row>`UPDATE ${sql(table)} SET ${assignments} WHERE ${firstMatch(sql, table, where)} RETURNING *`,
      firstOrNull,
    ),
}

const selectById = (sql: SqlClient.SqlClient, table: string, id: unknown) =>
  sql<Row>`SELECT * FROM ${sql(table)} WHERE ${sql('id')} = ${id} LIMIT 1`

const lockMatching = (
  sql: SqlClient.SqlClient,
  table: string,
  where: Option.Option<Fragment>,
  { columns, limit }: { readonly columns: Fragment; readonly limit: Fragment },
) => sql<Row>`SELECT ${columns} FROM ${sql(table)} ${whereSql(sql, where)} ${limit} FOR UPDATE`

const insertedId = (data: Row, raw: unknown): Effect.Effect<unknown, EffectSqlAdapterError> =>
  pipe(
    Option.fromNullishOr(data.id),
    Option.orElse(() =>
      pipe(
        Option.liftPredicate(raw, Predicate.hasProperty('insertId')),
        Option.map((result) => result.insertId),
        // 0 means no auto-increment column; large ids arrive as strings.
        Option.filter(
          (id) => (Predicate.isNumber(id) || Predicate.isBigInt(id) || Predicate.isString(id)) && Number(id) > 0,
        ),
      ),
    ),
    Effect.fromOption,
    Effect.mapError(() => adapterError('The mysql driver did not report the id of the inserted row')),
  )

/**
 * No RETURNING: rows are read back by id. Rows picked by a condition are locked first (`FOR UPDATE`),
 * so a concurrent call can't take them. MySQL can't `LIMIT` an `IN` subquery, so no `firstMatch`.
 */
const mysqlReturning: Returning = {
  // With a known id the insert is atomic on its own. Without one, the id may turn out unreadable
  // (a database default that isn't AUTO_INCREMENT): the transaction then rolls the insert back.
  insert: (sql, table, data) => {
    const insertAndRead = Effect.gen(function* () {
      const raw = yield* executeRaw(sql, sql<Row>`INSERT INTO ${sql(table)} ${sql.insert(data)}`)
      const id = yield* insertedId(data, raw)
      return yield* firstRow(yield* selectById(sql, table, id), `INSERT into "${table}" left no row to return`)
    })
    return Option.match(Option.fromNullishOr(data.id), {
      onSome: () => insertAndRead,
      onNone: () => sql.withTransaction(insertAndRead),
    })
  },
  update: (sql, table, where, data) =>
    sql.withTransaction(
      Effect.flatMap(lockMatching(sql, table, where, { columns: sql`${sql('id')}`, limit: empty(sql) }), (locked) =>
        Array.match(locked, {
          onEmpty: () => Effect.succeed(null),
          onNonEmpty: (matched) =>
            Effect.andThen(
              sql`UPDATE ${sql(table)} SET ${sql.update(data)} WHERE ${sql.in(
                'id',
                Array.map(matched, (row) => row.id),
              )}`,
              Effect.map(
                selectById(
                  sql,
                  table,
                  Option.getOrElse(Option.fromNullishOr(data.id), () => Array.headNonEmpty(matched).id),
                ),
                firstOrNull,
              ),
            ),
        }),
      ),
    ),
  consume: (sql, table, where) =>
    sql.withTransaction(
      Effect.flatMap(
        lockMatching(sql, table, where, { columns: sql.literal('*'), limit: sql.literal('LIMIT 1') }),
        (locked) =>
          Option.match(Array.head(locked), {
            onNone: () => Effect.succeed(null),
            onSome: (row) => Effect.as(sql`DELETE FROM ${sql(table)} WHERE ${sql('id')} = ${row.id}`, row),
          }),
      ),
    ),
  modifyOne: (sql, table, where, assignments) =>
    sql.withTransaction(
      Effect.flatMap(
        lockMatching(sql, table, where, { columns: sql`${sql('id')}`, limit: sql.literal('LIMIT 1') }),
        (locked) =>
          Option.match(Array.head(locked), {
            onNone: () => Effect.succeed(null),
            onSome: ({ id }) =>
              Effect.andThen(
                sql`UPDATE ${sql(table)} SET ${assignments} WHERE ${sql('id')} = ${id}`,
                Effect.map(selectById(sql, table, id), firstOrNull),
              ),
          }),
      ),
    ),
}

/** Shaped like `@effect/sql-pg`'s own, so better-auth's `isUniqueViolation` finds SQLSTATE 23505 in the cause. */
const uniqueViolation = (table: string): SqlError.SqlError => {
  const message = `duplicate key value violates a unique constraint of "${table}"`
  return new SqlError.SqlError({
    reason: new SqlError.UniqueViolation({
      cause: { code: '23505', message, table },
      message,
      operation: 'query',
      constraint: 'unknown',
    }),
  })
}

/**
 * A failed statement aborts a PostgreSQL transaction (25P02 afterwards), yet better-auth goes on after
 * a conflicting insert: it reads the stored verification or team member back. `ON CONFLICT DO NOTHING`
 * keeps the transaction usable, and the conflict still fails as a unique violation.
 */
const pgReturning: Returning = {
  ...nativeReturning,
  insert: (sql, table, data) =>
    Effect.flatMap(sql<Row>`INSERT INTO ${sql(table)} ${sql.insert(data)} ON CONFLICT DO NOTHING RETURNING *`, (rows) =>
      Effect.mapError(Effect.fromOption(Array.head(rows)), () => uniqueViolation(table)),
    ),
}

const returning: Record<Dialect, Returning> = {
  sqlite: nativeReturning,
  pg: pgReturning,
  mysql: mysqlReturning,
}

export const create = (sql: SqlClient.SqlClient, dialect: Dialect, table: string, data: Row): Operation<Row> =>
  returning[dialect].insert(sql, table, data)

export const findOne = (sql: SqlClient.SqlClient, { table, columns, where }: Read): Operation<Row | null> =>
  Effect.map(
    sql<Row>`SELECT ${columnsSql(sql, columns)} FROM ${sql(table)} ${whereSql(sql, where)} LIMIT 1`,
    firstOrNull,
  )

export const findMany = (
  sql: SqlClient.SqlClient,
  dialect: Dialect,
  { table, columns, where }: Read,
  page: Page,
): Operation<ReadonlyArray<Row>> =>
  Effect.flatMap(
    pageSql(sql, dialect, page),
    (paging) => sql<Row>`SELECT ${columnsSql(sql, columns)} FROM ${sql(table)} ${whereSql(sql, where)} ${paging}`,
  )

export const update = (
  sql: SqlClient.SqlClient,
  dialect: Dialect,
  table: string,
  where: Option.Option<Fragment>,
  data: Row,
): Operation<Row | null> => returning[dialect].update(sql, table, where, data)

export const updateMany = (
  sql: SqlClient.SqlClient,
  dialect: Dialect,
  table: string,
  where: Option.Option<Fragment>,
  data: Row,
): Operation<number> =>
  writtenRows[dialect](sql, sql<Row>`UPDATE ${sql(table)} SET ${sql.update(data)} ${whereSql(sql, where)}`)

/** Without a condition, deletes nothing: `delete` targets one record. `deleteMany` may clear a table. */
export const remove = (sql: SqlClient.SqlClient, table: string, where: Option.Option<Fragment>): Operation<void> =>
  Option.match(where, {
    onNone: () => Effect.void,
    onSome: (condition) => Effect.asVoid(sql`DELETE FROM ${sql(table)} WHERE ${condition}`),
  })

export const removeMany = (
  sql: SqlClient.SqlClient,
  dialect: Dialect,
  table: string,
  where: Option.Option<Fragment>,
): Operation<number> => writtenRows[dialect](sql, sql<Row>`DELETE FROM ${sql(table)} ${whereSql(sql, where)}`)

export const count = (sql: SqlClient.SqlClient, table: string, where: Option.Option<Fragment>): Operation<number> =>
  Effect.map(sql<Total>`SELECT COUNT(*) AS ${sql('total')} FROM ${sql(table)} ${whereSql(sql, where)}`, totalOf)

export const consumeOne = (
  sql: SqlClient.SqlClient,
  dialect: Dialect,
  table: string,
  where: Option.Option<Fragment>,
): Operation<Row | null> => returning[dialect].consume(sql, table, where)

const assignments = (sql: SqlClient.SqlClient, increment: Record<string, number>, set: Row): Fragment =>
  sql.join(
    ', ',
    false,
  )([
    // NULL counts as 0, as in better-auth's own fallback: two-factor relies on it for rows predating the counter.
    ...Array.map(
      Record.toEntries(increment),
      ([column, by]) => sql`${sql(column)} = COALESCE(${sql(column)}, 0) + ${by}`,
    ),
    ...Array.map(Record.toEntries(set), ([column, value]) => sql`${sql(column)} = ${value}`),
  ])

export const incrementOne = (
  sql: SqlClient.SqlClient,
  dialect: Dialect,
  table: string,
  where: Option.Option<Fragment>,
  increment: Record<string, number>,
  set: Row,
): Operation<Row | null> => returning[dialect].modifyOne(sql, table, where, assignments(sql, increment, set))
