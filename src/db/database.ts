import pg from 'pg'

export type Row = pg.QueryResultRow

export interface Queryable {
  query<T extends Row = Row>(text: string, values?: unknown[]): Promise<pg.QueryResult<T>>
}

export interface DbClient extends Queryable {
  release(err?: Error | boolean): void
}

export interface DbPool extends Queryable {
  connect(): Promise<DbClient>
  end(): Promise<void>
}

export class Database {
  constructor(readonly pool: DbPool) {}

  query<T extends Row = Row>(text: string, values?: unknown[]): Promise<pg.QueryResult<T>> {
    return this.pool.query<T>(text, values)
  }

  async one<T extends Row = Row>(text: string, values?: unknown[]): Promise<T | undefined> {
    const result = await this.query<T>(text, values)
    return result.rows[0]
  }

  async many<T extends Row = Row>(text: string, values?: unknown[]): Promise<T[]> {
    const result = await this.query<T>(text, values)
    return result.rows
  }

  async tx<T>(fn: (q: DbClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await fn(client)
      await client.query('COMMIT')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        void 0
      }
      throw err
    } finally {
      client.release()
    }
  }
}

export function createPool(connectionString: string): DbPool {
  const pool = new pg.Pool({ connectionString, max: 10 })
  return pool as unknown as DbPool
}
