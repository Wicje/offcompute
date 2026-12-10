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

async function setup(): Promise<{ headers: Record<string, string>; workspaceId: string }> {
  const user = await registerUser(runtime, `store-${Date.now()}-${Math.random()}@example.com`)
  const created = await runtime.app.inject({
    method: 'POST',
    url: '/v1/workspaces',
    headers: auth(user),
    payload: { name: 'store test', startNow: false },
  })
  assert.equal(created.statusCode, 201)
  return { headers: auth(user), workspaceId: (created.json() as { id: string }).id }
}

describe('workspace store', () => {
  it('writes, reads, lists and versions files', async () => {
    const { headers, workspaceId } = await setup()
    const put = await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/files/content?path=src/index.ts`,
      headers,
      payload: { content: 'console.log("hi")\n' },
    })
    assert.equal(put.statusCode, 201)
    const first = put.json() as { hash: string; rev: number }
    assert.equal(first.rev, 1)

    const read = await runtime.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/files/content?path=src/index.ts`,
      headers,
    })
    assert.equal(read.statusCode, 200)
    assert.equal(read.rawPayload.toString(), 'console.log("hi")\n')

    const update = await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/files/content?path=src/index.ts`,
      headers: { ...headers, 'if-match': first.hash },
      payload: { content: 'console.log("hello")\n' },
    })
    assert.equal(update.statusCode, 200)
    assert.equal((update.json() as { rev: number }).rev, 2)

    const list = await runtime.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/files?path=src`,
      headers,
    })
    const entries = (list.json() as { entries: Array<{ path: string; size: number }> }).entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0]!.path, 'src/index.ts')

    const old = await runtime.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/files/content?path=src/index.ts&rev=1`,
      headers,
    })
    assert.equal(old.rawPayload.toString(), 'console.log("hi")\n')
  })

  it('records a conflict when the base hash is stale', async () => {
    const { headers, workspaceId } = await setup()
    const put = await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/files/content?path=a.txt`,
      headers,
      payload: { content: 'one' },
    })
    const base = (put.json() as { hash: string }).hash
    await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/files/content?path=a.txt`,
      headers: { ...headers, 'if-match': base },
      payload: { content: 'two' },
    })
    const stale = await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/files/content?path=a.txt`,
      headers: { ...headers, 'if-match': base },
      payload: { content: 'three' },
    })
    assert.equal(stale.statusCode, 409)
    assert.equal((stale.json() as { code: string }).code, 'E_STATE_CONFLICT')
    const conflicts = await runtime.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/conflicts`,
      headers,
    })
    assert.equal((conflicts.json() as { conflicts: unknown[] }).conflicts.length, 1)
  })

  it('renames, searches and deletes files', async () => {
    const { headers, workspaceId } = await setup()
    await runtime.app.inject({
      method: 'PUT',
      url: `/v1/workspaces/${workspaceId}/files/content?path=old.txt`,
      headers,
      payload: { content: 'needle in a haystack' },
    })
    const renamed = await runtime.app.inject({
      method: 'POST',
      url: `/v1/workspaces/${workspaceId}/files/rename`,
      headers,
      payload: { from: 'old.txt', to: 'new.txt' },
    })
    assert.equal(renamed.statusCode, 200)
    const search = await runtime.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/search?q=needle`,
      headers,
    })
    const matches = (search.json() as { matches: Array<{ path: string; line: number }> }).matches
    assert.equal(matches.length, 1)
    assert.equal(matches[0]!.path, 'new.txt')

    const removed = await runtime.app.inject({
      method: 'DELETE',
      url: `/v1/workspaces/${workspaceId}/files/content?path=new.txt`,
      headers,
    })
    assert.equal(removed.statusCode, 204)
    const read = await runtime.app.inject({
      method: 'GET',
      url: `/v1/workspaces/${workspaceId}/files/content?path=new.txt`,
      headers,
    })
    assert.equal(read.statusCode, 404)
  })
})
