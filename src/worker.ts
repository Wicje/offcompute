import { createRuntime } from './app.js'
import { loadConfig } from './config.js'
import { createPool, Database } from './db/database.js'
import { migrate } from './db/migrate.js'
import { createMemoryDatabase } from './db/dev-memory.js'
import { runWorkerLoop } from './worker-loop.js'

async function main(): Promise<void> {
  const config = loadConfig()
  let db: Database
  if (config.databaseUrl) {
    db = new Database(createPool(config.databaseUrl))
    await migrate(db)
  } else if (config.env !== 'production') {
    db = await createMemoryDatabase()
  } else {
    throw new Error('DATABASE_URL is required in production')
  }
  const runtime = await createRuntime({ db, config, logger: true })
  const controller = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => controller.abort())
  }
  runtime.app.log.info('worker started')
  await runWorkerLoop(runtime, { signal: controller.signal })
  await runtime.app.close()
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exitCode = 1
})
