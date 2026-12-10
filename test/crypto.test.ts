import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from '../src/lib/crypto.js'
import { uuidv7 } from '../src/lib/ids.js'

const SECRET = 'a-test-secret-that-is-long-enough'

describe('crypto', () => {
  it('hashes and verifies passwords', () => {
    const hash = hashPassword('correct horse battery')
    assert.equal(verifyPassword('correct horse battery', hash), true)
    assert.equal(verifyPassword('wrong password', hash), false)
  })

  it('signs and verifies access tokens', () => {
    const token = signAccessToken({ sub: 'user-1', sid: 'session-1' }, SECRET, 60)
    const claims = verifyAccessToken(token, SECRET)
    assert.equal(claims?.sub, 'user-1')
    assert.equal(claims?.sid, 'session-1')
    assert.equal(verifyAccessToken(token, 'another-secret-that-is-long'), null)
  })

  it('rejects expired access tokens', () => {
    const token = signAccessToken({ sub: 'user-1', sid: 'session-1' }, SECRET, 1, Date.now() - 10_000)
    assert.equal(verifyAccessToken(token, SECRET), null)
  })

  it('encrypts and decrypts secrets', () => {
    const payload = encryptSecret('sk-live-123', SECRET)
    assert.notEqual(payload, 'sk-live-123')
    assert.equal(decryptSecret(payload, SECRET), 'sk-live-123')
    assert.throws(() => decryptSecret(payload, 'wrong-secret-but-long-enough'))
  })
})

describe('uuidv7', () => {
  it('is time ordered and well formed', () => {
    const a = uuidv7(1000)
    const b = uuidv7(2000)
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(a < b, true)
  })
})
