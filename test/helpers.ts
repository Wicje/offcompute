import { createRuntime, type Runtime } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { createMemoryDatabase } from '../src/db/dev-memory.js'
import { MemoryBlobStore } from '../src/modules/store/blob-store.js'

export async function makeRuntime(overrides: Record<string, string> = {}): Promise<Runtime> {
  const db = await createMemoryDatabase()
  const config = loadConfig({
    NODE_ENV: 'test',
    ACCESS_TOKEN_SECRET: 'test-secret-value-1234567890',
    RATE_LIMIT_MAX: '100000',
    AUTH_RATE_LIMIT_MAX: '100000',
    ...overrides,
  } as NodeJS.ProcessEnv)
  return createRuntime({ db, config, blobs: new MemoryBlobStore() })
}

export interface TestUser {
  accessToken: string
  refreshToken: string
  userId: string
  sessionId: string
}

export async function registerUser(runtime: Runtime, email = 'dev@example.com'): Promise<TestUser> {
  const response = await runtime.app.inject({
    method: 'POST',
    url: '/v1/auth/register',
    payload: { email, password: 'correct horse battery', displayName: 'Dev' },
  })
  if (response.statusCode !== 201) throw new Error(`register failed: ${response.statusCode} ${response.body}`)
  const body = response.json() as { accessToken: string; refreshToken: string; sessionId: string; user: { id: string } }
  return { accessToken: body.accessToken, refreshToken: body.refreshToken, userId: body.user.id, sessionId: body.sessionId }
}

export function auth(user: TestUser): Record<string, string> {
  return { authorization: `Bearer ${user.accessToken}` }
}
