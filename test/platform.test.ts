import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Runtime } from '../src/app.js'
import { auth, makeRuntime, registerUser } from './helpers.js'

let runtime: Runtime

before(async () => {
  runtime = await makeRuntime()
})

after(async () => {
  await runtime.app.close()
})

async function newWorkspace(email: string): Promise<{ headers: Record<string, string>; workspaceId: string }> {
  const user = await registerUser(runtime, email)
  const created = await runtime.app.inject({
    method: 'POST',
    url: '/v1/workspaces',
    headers: auth(user),
    payload: { name: 'platform test', startNow: false },
  })
  assert.equal(created.statusCode, 201)
  return { headers: auth(user), workspaceId: (created.json() as { id: string }).id }
}

describe('nodes', () => {
  it('enrolls, registers, lists and revokes a node', async () => {
    const user = await registerUser(runtime, 'node@example.com')
    const enrollment = await runtime.app.inject({
      method: 'POST',
      url: '/v1/nodes/enrollments',
      headers: auth(user),
      payload: { pool: 'external' },
    })
    assert.equal(enrollment.statusCode, 201)
    const { installCommand } = enrollment.json() as { installCommand: string }
    const token = /--token (\S+)/.exec(installCommand)?.[1]
    assert.ok(token)

    const registered = await runtime.app.inject({
      method: 'POST',
      url: '/v1/nodes/register',
      headers: auth(user),
      payload: { token, pool: 'external', capacity: { vcpu: 2, memMib: 2048, diskGib: 20 } },
    })
    assert.equal(registered.statusCode, 201)
    const nodeId = (registered.json() as { id: string }).id

    const list = await runtime.app.inject({ method: 'GET', url: '/v1/nodes', headers: auth(user) })
    assert.equal((list.json() as { nodes: unknown[] }).nodes.length, 1)

    const revoked = await runtime.app.inject({ method: 'DELETE', url: `/v1/nodes/${nodeId}`, headers: auth(user) })
    assert.equal(revoked.statusCode, 204)
    const after = await runtime.app.inject({ method: 'GET', url: `/v1/nodes/${nodeId}`, headers: auth(user) })
    assert.equal((after.json() as { state: string }).state, 'retired')
  })
})

describe('jobs', () => {
  it('enqueues, lists, reads and cancels a job', async () => {
    const { headers, workspaceId } = await newWorkspace('jobs@example.com')
    const created = await runtime.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/jobs`,
      headers,
      payload: { kind: 'build', payload: { command: 'npm run build' } },
    })
    assert.equal(created.statusCode, 202)
    const jobId = (created.json() as { id: string }).id

    const listed = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${workspaceId}/jobs`, headers })
    assert.equal((listed.json() as { items: unknown[] }).items.length, 1)

    const read = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${workspaceId}/jobs/${jobId}`, headers })
    assert.equal((read.json() as { kind: string }).kind, 'build')

    const cancelled = await runtime.app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${workspaceId}/jobs/${jobId}`,
      headers,
    })
    assert.equal(cancelled.statusCode, 204)
    const after = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${workspaceId}/jobs/${jobId}`, headers })
    assert.equal((after.json() as { state: string }).state, 'cancelled')
  })
})

describe('metering', () => {
  it('ingests usage idempotently and aggregates it', async () => {
    const { headers, workspaceId } = await newWorkspace('usage@example.com')
    const event = {
      kind: 'cpu_seconds',
      quantity: 42,
      periodStart: '2026-12-07T10:00:00.000Z',
      periodEnd: '2026-12-07T10:05:00.000Z',
      workspaceId,
      idempotencyKey: 'sample-1',
    }
    const first = await runtime.app.inject({ method: 'POST', url: '/v1/usage/events', headers, payload: { events: [event] } })
    assert.equal(first.statusCode, 202)
    assert.equal((first.json() as { accepted: number }).accepted, 1)
    const second = await runtime.app.inject({ method: 'POST', url: '/v1/usage/events', headers, payload: { events: [event] } })
    assert.equal((second.json() as { duplicates: number }).duplicates, 1)

    const usage = await runtime.app.inject({ method: 'GET', url: '/v1/usage?group_by=kind', headers })
    const body = usage.json() as { items: Array<{ key: string; quantity: number }>; total: number }
    assert.equal(body.total, 42)
    assert.equal(body.items[0]!.key, 'cpu_seconds')

    const entitlements = await runtime.app.inject({ method: 'GET', url: '/v1/entitlements', headers })
    assert.equal((entitlements.json() as { plan: string }).plan, 'free')
  })
})

describe('agents', () => {
  it('runs the session and credential lifecycle', async () => {
    const { headers, workspaceId } = await newWorkspace('agent@example.com')
    const registry = await runtime.app.inject({ method: 'GET', url: '/v1/agent-registry' })
    assert.ok((registry.json() as { agents: unknown[] }).agents.length >= 1)

    const session = await runtime.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/agent-sessions`,
      headers,
      payload: { agentId: 'opencode', model: 'balanced' },
    })
    assert.equal(session.statusCode, 201)
    const sid = (session.json() as { id: string }).id

    const message = await runtime.app.inject({
      method: 'POST',
      url: `/v1/agent-sessions/${sid}/messages`,
      headers,
      payload: { content: 'add a health check' },
    })
    assert.equal((message.json() as { seq: number }).seq, 1)

    const cancelled = await runtime.app.inject({ method: 'POST', url: `/v1/agent-sessions/${sid}/cancel`, headers })
    assert.equal(cancelled.statusCode, 202)

    const credential = await runtime.app.inject({
      method: 'POST',
      url: '/v1/provider-credentials',
      headers,
      payload: { provider: 'anthropic', apiKey: 'sk-ant-test-key', label: 'personal' },
    })
    assert.equal(credential.statusCode, 201)
    const credentialId = (credential.json() as { id: string }).id
    const listed = await runtime.app.inject({ method: 'GET', url: '/v1/provider-credentials', headers })
    assert.equal((listed.json() as { credentials: unknown[] }).credentials.length, 1)
    const revoked = await runtime.app.inject({ method: 'DELETE', url: `/v1/provider-credentials/${credentialId}`, headers })
    assert.equal(revoked.statusCode, 204)
  })
})

describe('integrations', () => {
  it('completes an OAuth connection and manages env secrets', async () => {
    const user = await registerUser(runtime, 'integrations@example.com')
    const headers = auth(user)
    const created = await runtime.app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      headers,
      payload: { name: 'integrations', startNow: false },
    })
    const workspaceId = (created.json() as { id: string }).id

    const connectors = await runtime.app.inject({ method: 'GET', url: '/v1/connectors' })
    assert.ok((connectors.json() as { connectors: unknown[] }).connectors.length >= 3)

    const begin = await runtime.app.inject({
      method: 'POST',
      url: '/v1/connections:begin',
      headers,
      payload: { connector: 'github' },
    })
    const { state } = begin.json() as { state: string }
    const callback = await runtime.app.inject({
      method: 'GET',
      url: `/v1/connections/callback?state=${state}&code=gh-code-123`,
    })
    assert.equal(callback.statusCode, 200)
    const connectionId = ((callback.json() as { connection: { id: string } }).connection).id

    const list = await runtime.app.inject({ method: 'GET', url: '/v1/connections', headers })
    assert.equal((list.json() as { connections: unknown[] }).connections.length, 1)

    const grant = await runtime.app.inject({
      method: 'PUT',
      url: `/v1/connections/${connectionId}/grants/${workspaceId}`,
      headers,
      payload: { scopes: ['repo'] },
    })
    assert.equal(grant.statusCode, 204)

    const putEnv = await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/env/API_KEY`,
      headers,
      payload: { value: 'super-secret' },
    })
    assert.equal(putEnv.statusCode, 200)
    const env = await runtime.app.inject({ method: 'GET', url: `/v1/workspaces/${workspaceId}/env`, headers })
    const names = (env.json() as { env: Array<{ name: string }> }).env.map((e) => e.name)
    assert.deepEqual(names, ['API_KEY'])
    assert.equal(JSON.stringify(env.json()).includes('super-secret'), false)

    const removed = await runtime.app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${workspaceId}/env/API_KEY`,
      headers,
    })
    assert.equal(removed.statusCode, 204)

    const revoke = await runtime.app.inject({ method: 'DELETE', url: `/v1/connections/${connectionId}`, headers })
    assert.equal(revoke.statusCode, 204)
  })
})
