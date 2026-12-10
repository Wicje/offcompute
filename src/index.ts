import { createRuntime } from './app.js'
import { loadConfig } from './config.js'
import { createPool, Database } from './db/database.js'
import { migrate } from './db/migrate.js'
import { createMemoryDatabase } from './db/dev-memory.js'
import { runWorkerLoop } from './worker-loop.js'

async function main(): Promise<void> {
  const config = loadConfig()
  let db: Database
  let ephemeral = false
  if (config.databaseUrl) {
    db = new Database(createPool(config.databaseUrl))
    await migrate(db)
  } else if (config.env !== 'production') {
    db = await createMemoryDatabase()
    ephemeral = true
  } else {
    throw new Error('DATABASE_URL is required in production')
  }

  const runtime = await createRuntime({ db, config, logger: true })
  const controller = new AbortController()
  if (ephemeral) {
    runtime.app.log.warn('no DATABASE_URL: using an in-memory database (data is lost on exit)')
    void runWorkerLoop(runtime, { signal: controller.signal })
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      controller.abort()
      void runtime.app.close().finally(() => process.exit(0))
    })
  }
  await runtime.app.listen({ host: config.host, port: config.port })
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exitCode = 1
})
