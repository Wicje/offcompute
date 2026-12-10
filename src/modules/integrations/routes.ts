import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parse } from '../../lib/http.js'
import { IntegrationService } from './service.js'

const ConnectorBody = z.object({ connector: z.string().min(1) })

const CallbackQuery = z.object({
  state: z.string().min(1),
  code: z.string().min(1),
  account: z.string().optional(),
})

const IdParams = z.object({ id: z.string().uuid() })

const GrantParams = z.object({ id: z.string().uuid(), workspaceId: z.string().uuid() })
const GrantBody = z.object({
  scopes: z.array(z.string().regex(/^[A-Za-z0-9:_-]{1,100}$/)).max(50).default([]),
})

const EnvParams = z.object({
  id: z.string().uuid(),
  key: z.string().min(1).max(200).regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
})
const EnvBody = z.object({ value: z.string().max(100_000), isSecret: z.boolean().optional() })

export function integrationRoutes(app: FastifyInstance, deps: { integrations: IntegrationService }): void {
  const { integrations } = deps

  app.get('/v1/connectors', async () => ({ connectors: integrations.connectors() }))

  app.post('/v1/connections:begin', { preHandler: app.authenticate }, async (request) => {
    const body = parse(ConnectorBody, request.body)
    return integrations.begin(request.user!.id, body.connector)
  })

  app.get('/v1/connections/callback', async (request, reply) => {
    const query = parse(CallbackQuery, request.query)
    const connection = await integrations.callback(query)
    return reply.send({ connection })
  })

  app.get('/v1/connections', { preHandler: app.authenticate }, async (request) => {
    return { connections: await integrations.list(request.user!.id) }
  })

  app.delete('/v1/connections/:id', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(IdParams, request.params)
    await integrations.revoke(request.user!.id, id)
    return reply.code(204).send()
  })

  app.put('/v1/connections/:id/grants/:workspaceId', { preHandler: app.authenticate }, async (request, reply) => {
    const { id, workspaceId } = parse(GrantParams, request.params)
    const body = parse(GrantBody, request.body)
    await integrations.grant(request.user!.id, id, workspaceId, body.scopes)
    return reply.code(204).send()
  })

  app.get('/v1/workspaces/:id/env', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params)
    return { env: await integrations.listEnv(request.user!.id, id) }
  })

  app.put('/v1/workspaces/:id/env/:key', { preHandler: app.authenticate }, async (request) => {
    const { id, key } = parse(EnvParams, request.params)
    const body = parse(EnvBody, request.body)
    return integrations.putEnv(request.user!.id, id, key, body)
  })

  app.delete('/v1/workspaces/:id/env/:key', { preHandler: app.authenticate }, async (request, reply) => {
    const { id, key } = parse(EnvParams, request.params)
    await integrations.deleteEnv(request.user!.id, id, key)
    return reply.code(204).send()
  })
}
