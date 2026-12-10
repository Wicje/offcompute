import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parse } from '../../lib/http.js'
import { StoreService } from './service.js'

const Params = z.object({ id: z.string().uuid() })

const ListQuery = z.object({
  path: z.string().optional(),
  rev: z.coerce.number().int().nonnegative().optional(),
})

const ContentQuery = z.object({
  path: z.string().min(1),
  rev: z.coerce.number().int().nonnegative().optional(),
})

const WriteQuery = z.object({
  path: z.string().min(1),
  force: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => v === true || v === 'true'),
})

const DeleteQuery = z.object({ path: z.string().min(1) })

const RenameBody = z.object({ from: z.string().min(1), to: z.string().min(1) })

const JsonContent = z.object({
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
})

const SearchQuery = z.object({
  q: z.string().min(1),
  path: z.string().optional(),
})

function baseHashFrom(ifMatch: string | undefined): string | undefined {
  if (!ifMatch) return undefined
  return ifMatch.trim().replace(/^W\//, '').replace(/^"|"$/g, '')
}

export function storeRoutes(app: FastifyInstance, deps: { store: StoreService; maxFileBytes: number }): void {
  const { store, maxFileBytes } = deps

  app.get('/v1/workspaces/:id/files', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    const query = parse(ListQuery, request.query)
    const entries = await store.list(request.user!.id, id, query)
    return { entries }
  })

  app.get('/v1/workspaces/:id/files/content', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(Params, request.params)
    const query = parse(ContentQuery, request.query)
    const { content, entry } = await store.read(request.user!.id, id, query.path, query.rev)
    reply.header('etag', entry.hash)
    reply.header('x-zut-rev', String(entry.rev))
    reply.header('content-length', String(content.length))
    reply.type('application/octet-stream')
    return reply.send(content)
  })

  app.put('/v1/workspaces/:id/files/content', { preHandler: app.authenticate, bodyLimit: maxFileBytes }, async (request, reply) => {
    const { id } = parse(Params, request.params)
    const query = parse(WriteQuery, request.query)
    let content: Buffer
    if (Buffer.isBuffer(request.body)) {
      content = request.body
    } else {
      const body = parse(JsonContent, request.body)
      content = body.encoding === 'base64' ? Buffer.from(body.content, 'base64') : Buffer.from(body.content, 'utf8')
    }
    const baseHash = baseHashFrom(request.headers['if-match'])
    const { file, created } = await store.write(request.user!.id, id, query.path, content, {
      baseHash,
      force: query.force,
      deviceId: 'web',
    })
    reply.header('etag', file.hash)
    return reply.code(created ? 201 : 200).send(file)
  })

  app.delete('/v1/workspaces/:id/files/content', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(Params, request.params)
    const query = parse(DeleteQuery, request.query)
    const baseHash = baseHashFrom(request.headers['if-match'])
    await store.remove(request.user!.id, id, query.path, { baseHash, deviceId: 'web' })
    return reply.code(204).send()
  })

  app.post('/v1/workspaces/:id/files/rename', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    const body = parse(RenameBody, request.body)
    return store.rename(request.user!.id, id, body.from, body.to, { deviceId: 'web' })
  })

  app.get('/v1/workspaces/:id/search', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    const query = parse(SearchQuery, request.query)
    return store.search(request.user!.id, id, query.q, { path: query.path })
  })

  app.get('/v1/workspaces/:id/conflicts', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    return { conflicts: await store.listConflicts(request.user!.id, id) }
  })

  app.post('/v1/workspaces/:id/conflicts/:cid/resolve', { preHandler: app.authenticate }, async (request, reply) => {
    const { id, cid } = parse(
      z.object({ id: z.string().uuid(), cid: z.string().uuid() }),
      request.params,
    )
    const body = parse(z.object({ resolution: z.string().min(1).max(200) }), request.body)
    await store.resolveConflict(request.user!.id, id, cid, body.resolution)
    return reply.code(204).send()
  })
}
