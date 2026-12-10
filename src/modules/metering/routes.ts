import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parse } from '../../lib/http.js'
import { MeteringService, USAGE_KINDS } from './service.js'

const IngestBody = z.object({
  events: z
    .array(
      z.object({
        kind: z.enum(USAGE_KINDS),
        quantity: z.number().nonnegative(),
        periodStart: z.string().datetime(),
        periodEnd: z.string().datetime(),
        workspaceId: z.string().uuid(),
        class: z.string().optional(),
        pool: z.string().optional(),
        idempotencyKey: z.string().min(1).max(200),
      }),
    )
    .min(1)
    .max(500),
})

const Query = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  group_by: z.enum(['kind', 'workspace', 'day']).optional(),
})

const Params = z.object({ id: z.string().uuid() })

export function meteringRoutes(app: FastifyInstance, deps: { metering: MeteringService }): void {
  const { metering } = deps

  app.post('/v1/usage/events', { preHandler: app.authenticate }, async (request, reply) => {
    const body = parse(IngestBody, request.body)
    return reply.code(202).send(await metering.ingest(request.user!.id, body.events))
  })

  app.get('/v1/usage', { preHandler: app.authenticate }, async (request) => {
    const query = parse(Query, request.query)
    return metering.query(request.user!.id, { from: query.from, to: query.to, groupBy: query.group_by })
  })

  app.get('/v1/workspaces/:id/usage', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    const query = parse(Query, request.query)
    return metering.query(request.user!.id, {
      from: query.from,
      to: query.to,
      groupBy: query.group_by,
      workspaceId: id,
    })
  })

  app.get('/v1/entitlements', { preHandler: app.authenticate }, async (request) => {
    return metering.entitlements(request.user!.id)
  })
}
