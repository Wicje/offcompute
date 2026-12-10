import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { Database, type DbPool } from './database.js'
import { MIGRATIONS_DIR } from './migrate.js'

export async function createMemoryDatabase(): Promise<Database> {
  const { newDb } = await import('pg-mem')
  const memory = newDb({ autoCreateForeignKeyIndices: true })
  const adapter = memory.adapters.createPg()
  const db = new Database(new adapter.Pool() as unknown as DbPool)
  const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith('.sql')).sort()
  for (const file of files) {
    await db.query(await readFile(path.join(MIGRATIONS_DIR, file), 'utf8'))
  }
  return db
}
