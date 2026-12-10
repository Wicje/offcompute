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

describe('identity', () => {
  it('registers and returns the current user', async () => {
    const user = await registerUser(runtime, 'me@example.com')
    const response = await runtime.app.inject({ method: 'GET', url: '/v1/me', headers: auth(user) })
    assert.equal(response.statusCode, 200)
    assert.equal((response.json() as { email: string }).email, 'me@example.com')
  })

  it('rejects duplicate registration', async () => {
    await registerUser(runtime, 'dup@example.com')
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'dup@example.com', password: 'correct horse battery' },
    })
    assert.equal(response.statusCode, 409)
    assert.equal((response.json() as { code: string }).code, 'E_STATE_CONFLICT')
  })

  it('rejects a bad password', async () => {
    await registerUser(runtime, 'pw@example.com')
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email: 'pw@example.com', password: 'not-the-password' },
    })
    assert.equal(response.statusCode, 401)
  })

  it('rotates refresh tokens and revokes on reuse', async () => {
    const user = await registerUser(runtime, 'rotate@example.com')
    const first = await runtime.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    })
    assert.equal(first.statusCode, 200)
    const rotated = (first.json() as { refreshToken: string }).refreshToken
    assert.notEqual(rotated, user.refreshToken)

    const reuse = await runtime.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    })
    assert.equal(reuse.statusCode, 401)

    const afterRevoke = await runtime.app.inject({
      method: 'POST',
      url: '/v1/auth/refresh',
      payload: { refreshToken: rotated },
    })
    assert.equal(afterRevoke.statusCode, 401)
  })

  it('requires authentication for sessions', async () => {
    const response = await runtime.app.inject({ method: 'GET', url: '/v1/sessions' })
    assert.equal(response.statusCode, 401)
    assert.equal((response.json() as { code: string }).code, 'E_AUTH_REQUIRED')
  })

  it('validates request bodies', async () => {
    const response = await runtime.app.inject({
      method: 'POST',
      url: '/v1/auth/register',
      payload: { email: 'not-an-email', password: 'short' },
    })
    assert.equal(response.statusCode, 422)
    assert.equal((response.json() as { code: string }).code, 'E_VALIDATION')
  })
})
