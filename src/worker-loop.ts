import type { Runtime } from './app.js'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function runWorkerLoop(
  runtime: Runtime,
  options: { pollMs?: number; signal?: AbortSignal; workerId?: string } = {},
): Promise<void> {
  const pollMs = options.pollMs ?? runtime.config.workerPollMs
  const workerId = options.workerId ?? `worker-${process.pid}`
  while (!options.signal?.aborted) {
    const worked = await runtime.services.runner.runOnce(workerId)
    if (!worked) await sleep(pollMs)
  }
}
