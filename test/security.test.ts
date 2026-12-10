import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Runtime } from '../src/app.js'
import { auth, makeRuntime, registerUser, type TestUser } from './helpers.js'

let runtime: Runtime
let owner: TestUser
let workspaceId: string

before(async () => {
  runtime = await makeRuntime()
  owner = await registerUser(runtime, 'sec-owner@example.com')
  const created = await runtime.app.inject({
    method: 'POST',
    url: '/v1/workspaces',
    headers: auth(owner),
    payload: { name: 'secured', startNow: false },
  })
  assert.equal(created.statusCode, 201)
  workspaceId = (created.json() as { id: string }).id
})

after(async () => {
  await runtime.app.close()
})

describe('endpoint protection', () => {
  it('requires authentication on every private endpoint', async () => {
    const cases: Array<[string, string]> = [
      ['GET', '/v1/workspaces'],
      ['GET', `/v1/workspaces/${workspaceId}`],
      ['POST', `/v1/workspaces/${workspaceId}/suspend`],
      ['GET', `/v1/workspaces/${workspaceId}/events`],
      ['POST', `/v1/workspaces/${workspaceId}/socket-tickets`],
      ['GET', `/v1/workspaces/${workspaceId}/files`],
      ['GET', `/v1/workspaces/${workspaceId}/files/content?path=a.txt`],
      ['PUT', `/v1/workspaces/${workspaceId}/files/content?path=a.txt`],
      ['GET', `/v1/workspaces/${workspaceId}/conflicts`],
      ['GET', '/v1/nodes'],
      ['GET', `/v1/workspaces/${workspaceId}/jobs`],
      ['POST', '/v1/usage/events'],
      ['GET', '/v1/usage'],
      ['GET', '/v1/entitlements'],
      ['GET', `/v1/workspaces/${workspaceId}/agent-sessions`],
      ['POST', '/v1/provider-credentials'],
      ['GET', '/v1/provider-credentials'],
      ['GET', '/v1/connections'],
      ['GET', `/v1/workspaces/${workspaceId}/env`],
      ['PATCH', `/v1/workspaces/${workspaceId}`],
      ['DELETE', `/v1/workspaces/${workspaceId}`],
      ['POST', '/v1/connections:begin'],
    ]
    for (const [method, url] of cases) {
      const response = await runtime.app.inject({ method: method as 'GET', url })
      assert.equal(response.statusCode, 401, `${method} ${url} should require auth`)
      assert.equal(response.headers['www-authenticate'], 'Bearer')
    }
  })

  it('rejects invalid and tampered access tokens', async () => {
    const tampered = `${owner.accessToken.slice(0, -3)}abc`
    for (const token of ['not-a-token', tampered]) {
      const response = await runtime.app.inject({
        method: 'GET',
        url: '/v1/workspaces',
        headers: { authorization: `Bearer ${token}` },
      })
      assert.equal(response.statusCode, 401)
    }
  })

  it('does not leak other tenants resources', async () => {
    const other = await registerUser(runtime, 'sec-other@example.com')
    const headers = auth(other)
    const attempts = [
      { method: 'GET' as const, url: `/v1/workspaces/${workspaceId}` },
      { method: 'PATCH' as const, url: `/v1/workspaces/${workspaceId}`, payload: { name: 'pwned' } },
      { method: 'POST' as const, url: `/v1/workspaces/${workspaceId}/suspend` },
      { method: 'GET' as const, url: `/v1/workspaces/${workspaceId}/events` },
      { method: 'GET' as const, url: `/v1/workspaces/${workspaceId}/files` },
      { method: 'PUT' as const, url: `/v1/workspaces/${workspaceId}/files/content?path=x`, payload: { content: 'x' } },
      { method: 'GET' as const, url: `/v1/workspaces/${workspaceId}/env` },
      { method: 'GET' as const, url: `/v1/workspaces/${workspaceId}/jobs` },
    ]
    for (const attempt of attempts) {
      const response = await runtime.app.inject({ ...attempt, headers })
      assert.equal(response.statusCode, 404, `${attempt.method} ${attempt.url} leaked`)
    }
  })

  it('invalidates access tokens as soon as the session is revoked', async () => {
    const user = await registerUser(runtime, 'revoke@example.com')
    const revoked = await runtime.app.inject({
      method: 'DELETE',
      url: `/v1/sessions/${user.sessionId}`,
      headers: auth(user),
    })
    assert.equal(revoked.statusCode, 204)
    const me = await runtime.app.inject({ method: 'GET', url: '/v1/me', headers: auth(user) })
    assert.equal(me.statusCode, 401)
  })

  it('rejects path traversal in the store', async () => {
    const response = await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/files/content?path=${encodeURIComponent('../../etc/passwd')}`,
      headers: auth(owner),
      payload: { content: 'root:x:0:0' },
    })
    assert.equal(response.statusCode, 422)
  })

  it('sets defensive response headers', async () => {
    const response = await runtime.app.inject({ method: 'GET', url: '/v1/status' })
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
    assert.equal(response.headers['x-powered-by'], undefined)
    assert.equal(response.headers['cache-control'], 'no-store')
  })

  it('only reflects allowed CORS origins', async () => {
    const evil = await runtime.app.inject({
      method: 'OPTIONS',
      url: '/v1/workspaces',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'GET' },
    })
    assert.equal(evil.headers['access-control-allow-origin'], undefined)

    const allowed = await runtime.app.inject({
      method: 'OPTIONS',
      url: '/v1/workspaces',
      headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'GET' },
    })
    assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:5173')
  })
})

describe('cookie and ticket security', () => {
  it('blocks cookie-authenticated mutations without a valid Origin', async () => {
    const user = await registerUser(runtime, 'csrf@example.com')
    const registered = await runtime.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'csrf@example.com', password: 'correct horse battery' },
    })
    const cookie = registered.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    assert.ok(cookie.includes('zut_at='))

    const noOrigin = await runtime.app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      headers: { cookie },
      payload: { name: 'csrf', startNow: false },
    })
    assert.equal(noOrigin.statusCode, 403)

    const evilOrigin = await runtime.app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      headers: { cookie, origin: 'https://evil.example' },
      payload: { name: 'csrf', startNow: false },
    })
    assert.equal(evilOrigin.statusCode, 403)

    const goodOrigin = await runtime.app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      headers: { cookie, origin: 'http://localhost:5173' },
      payload: { name: 'csrf', startNow: false },
    })
    assert.equal(goodOrigin.statusCode, 201)
    void user
  })

  it('makes socket tickets single use', async () => {
    const ticketResponse = await runtime.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/socket-tickets`,
      headers: auth(owner),
    })
    assert.equal(ticketResponse.statusCode, 201)
    const { ticket } = ticketResponse.json() as { ticket: string }
    const userId = await runtime.services.workspaces.consumeSocketTicket(workspaceId, ticket)
    assert.equal(userId, owner.userId)
    await assert.rejects(() => runtime.services.workspaces.consumeSocketTicket(workspaceId, ticket))
  })
})

describe('rate limiting', () => {
  it('limits repeated auth attempts', async () => {
    const limited = await makeRuntime({ AUTH_RATE_LIMIT_MAX: '3' })
    try {
      await registerUser(limited, 'limited@example.com')
      let last = 0
      for (let i = 0; i < 4; i += 1) {
        const response = await limited.app.inject({
          method: 'POST',
          url: '/v1/auth/login',
          payload: { email: 'limited@example.com', password: 'wrong-password' },
        })
        last = response.statusCode
        if (last === 429) {
          assert.equal((response.json() as { code: string }).code, 'E_RATE_LIMITED')
          break
        }
      }
      assert.equal(last, 429)
    } finally {
      await limited.app.close()
    }
  })
})
