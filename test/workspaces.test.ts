import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Runtime } from '../src/app.js'
import { uuidv7 } from '../src/lib/ids.js'
import { auth, makeRuntime, registerUser } from './helpers.js'

let runtime: Runtime

before(async () => {
  runtime = await makeRuntime()
})

after(async () => {
  await runtime.app.close()
})

async function createWorkspace(
  headers: Record<string, string>,
  payload: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await runtime.app.inject({
    method: 'POST',
    url: '/v1/workspaces',
    headers,
    payload: { name: 'my project', ...payload },
  })
  return { status: response.statusCode, body: response.json() as Record<string, unknown> }
}

describe('workspaces', () => {
  it('returns 503 when no node can host the workspace', async () => {
    const user = await registerUser(runtime, 'nocap@example.com')
    const result = await createWorkspace(auth(user))
    assert.equal(result.status, 503)
    assert.equal((result.body as { code: string }).code, 'E_NO_CAPACITY')
  })

  it('provisions, suspends and resumes through the worker', async () => {
    const user = await registerUser(runtime, 'owner@example.com')
    await runtime.db.query(
      `INSERT INTO nodes (id, pool, region, state, capacity, allocatable, last_heartbeat_at)
       VALUES ($1, 'shared', 'local-1', 'ready', $2, $2, now())`,
      [uuidv7(), JSON.stringify({ vcpu: 8, memMib: 16384, diskGib: 100 })],
    )
    const created = await createWorkspace(auth(user))
    assert.equal(created.status, 201)
    assert.equal(created.body.phase, 'Creating')
    const id = created.body.id as string

    assert.equal(await runtime.services.runner.runOnce(), true)
    let current = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${id}`, headers: auth(user) })
    assert.equal((current.json() as { phase: string }).phase, 'Running')

    const suspended = await runtime.app.inject({ method: 'POST', url: `/v1/workspaces/${id}/suspend`, headers: auth(user) })
    assert.equal((suspended.json() as { phase: string }).phase, 'Suspending')
    assert.equal(await runtime.services.runner.runOnce(), true)
    current = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${id}`, headers: auth(user) })
    assert.equal((current.json() as { phase: string }).phase, 'Suspended')

    const resumed = await runtime.app.inject({ method: 'POST', url: `/v1/workspaces/${id}/start`, headers: auth(user) })
    assert.equal((resumed.json() as { phase: string }).phase, 'Resuming')
    assert.equal(await runtime.services.runner.runOnce(), true)
    current = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${id}`, headers: auth(user) })
    assert.equal((current.json() as { phase: string }).phase, 'Running')
  })

  it('enforces ownership and ETags', async () => {
    const owner = await registerUser(runtime, 'etag-owner@example.com')
    const other = await registerUser(runtime, 'etag-other@example.com')
    const created = await createWorkspace(auth(owner), { startNow: false })
    const id = created.body.id as string
    const etag = created.body.etag as string

    const forbidden = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${id}`, headers: auth(other) })
    assert.equal(forbidden.statusCode, 404)

    const patched = await runtime.app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${id}`,
      headers: { ...auth(owner), 'if-match': etag },
      payload: { name: 'renamed' },
    })
    assert.equal(patched.statusCode, 200)
    assert.equal((patched.json() as { name: string }).name, 'renamed')

    const stale = await runtime.app.inject({
      method: 'PATCH',
      url: `/v1/workspaces/${id}`,
      headers: { ...auth(owner), 'if-match': etag },
      payload: { name: 'again' },
    })
    assert.equal(stale.statusCode, 412)
  })

  it('lists workspaces with pagination', async () => {
    const user = await registerUser(runtime, 'list@example.com')
    for (const name of ['alpha', 'beta']) {
      const result = await createWorkspace(auth(user), { name, startNow: false })
      assert.equal(result.status, 201)
    }
    const first = await runtime.app.inject({ method: 'GET', url: '/v1/workspaces?limit=1', headers: auth(user) })
    const page = first.json() as { items: Array<{ id: string }>; nextCursor?: string }
    assert.equal(page.items.length, 1)
    assert.ok(page.nextCursor)
    const second = await runtime.app.inject({
      method: 'GET',
      url: `/v1/workspaces?limit=1&cursor=${encodeURIComponent(page.nextCursor!)}`,
      headers: auth(user),
    })
    const nextPage = second.json() as { items: Array<{ id: string }> }
    assert.equal(nextPage.items.length, 1)
    assert.notEqual(nextPage.items[0]!.id, page.items[0]!.id)
  })
})
