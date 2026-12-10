import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parse } from '../../lib/http.js'
import { RESOURCE_CLASSES, WorkspaceService, toWorkspaceDto } from './service.js'
import type { EventBus } from '../../platform/events.js'
import type { WorkspaceAction } from './lifecycle.js'

const Params = z.object({ id: z.string().uuid() })

const CreateBody = z.object({
  name: z.string().min(1).max(80),
  source: z
    .union([
      z.object({ kind: z.literal('empty') }),
      z.object({ kind: z.literal('template'), id: z.string() }),
      z.object({
        kind: z.literal('git'),
        connectionId: z.string(),
        repo: z.string(),
        ref: z.string().optional(),
        depth: z.number().int().positive().optional(),
      }),
      z.object({ kind: z.literal('upload'), uploadId: z.string() }),
    ])
    .optional(),
  class: z.enum(['lite', 'standard', 'heavy', 'custom']).optional(),
  pool: z.enum(['shared', 'dedicated', 'external']).optional(),
  nodeId: z.string().uuid().optional(),
  startNow: z.boolean().optional(),
})

const PatchBody = z.object({
  name: z.string().min(1).max(80).optional(),
  class: z.enum(['lite', 'standard', 'heavy', 'custom']).optional(),
  wakePolicy: z.enum(['auto', 'manual']).optional(),
})

const ListQuery = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
  phase: z.string().optional(),
  pool: z.enum(['shared', 'dedicated', 'external']).optional(),
})

const EventsQuery = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
})

const ACTIONS: WorkspaceAction[] = ['start', 'suspend', 'stop', 'restore', 'reprovision']

export function workspaceRoutes(
  app: FastifyInstance,
  deps: { workspaces: WorkspaceService; bus: EventBus },
): void {
  const { workspaces, bus } = deps

  app.get('/v1/resource-classes', async () => ({
    classes: Object.entries(RESOURCE_CLASSES).map(([id, r]) => ({ id, ...r })),
  }))

  app.post('/v1/workspaces', { preHandler: app.authenticate }, async (request, reply) => {
    const body = parse(CreateBody, request.body)
    const workspace = await workspaces.create(request.user!.id, body)
    return reply.code(201).send(workspace)
  })

  app.get('/v1/workspaces', { preHandler: app.authenticate }, async (request) => {
    const query = parse(ListQuery, request.query)
    return workspaces.list(request.user!.id, query)
  })

  app.get('/v1/workspaces/:id', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    return workspaces.get(request.user!.id, id)
  })

  app.patch('/v1/workspaces/:id', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    const body = parse(PatchBody, request.body)
    const ifMatch = request.headers['if-match']
    return workspaces.patch(request.user!.id, id, body, ifMatch)
  })

  app.delete('/v1/workspaces/:id', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(Params, request.params)
    const ifMatch = request.headers['if-match']
    await workspaces.remove(request.user!.id, id, ifMatch)
    return reply.code(204).send()
  })

  for (const action of ACTIONS) {
    app.post(`/v1/workspaces/:id/${action}`, { preHandler: app.authenticate }, async (request) => {
      const { id } = parse(Params, request.params)
      const ifMatch = request.headers['if-match']
      return workspaces.action(request.user!.id, id, action, ifMatch)
    })
  }

  app.get('/v1/workspaces/:id/events', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    const query = parse(EventsQuery, request.query)
    return workspaces.events(request.user!.id, id, query)
  })

  app.post('/v1/workspaces/:id/socket-tickets', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(Params, request.params)
    const ticket = await workspaces.createSocketTicket(request.user!.id, id)
    return reply.code(201).send(ticket)
  })

  app.get('/v1/workspaces/:id/events/stream', async (request, reply) => {
    const { id } = parse(Params, request.params)
    const query = parse(z.object({ ticket: z.string().optional() }), request.query)
    let userId: string
    if (query.ticket) {
      userId = await workspaces.consumeSocketTicket(id, query.ticket)
    } else {
      await app.authenticate(request, reply)
      userId = request.user!.id
    }
    const workspace = await workspaces.getRow(userId, id)
    reply.hijack()
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    const send = (event: string, data: unknown): void => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    send('workspace.snapshot', toWorkspaceDto(workspace))
    const unsubscribe = bus.subscribe((event) => {
      if (event.subjectId === id) send(event.type, event.payload)
    })
    const keepAlive = setInterval(() => reply.raw.write(': ping\n\n'), 15_000)
    request.raw.on('close', () => {
      clearInterval(keepAlive)
      unsubscribe()
    })
  })
}
