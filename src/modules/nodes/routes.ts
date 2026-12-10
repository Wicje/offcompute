import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parse } from '../../lib/http.js'
import { NodeService } from './service.js'

const Params = z.object({ id: z.string().uuid() })

const EnrollmentBody = z.object({ pool: z.enum(['dedicated', 'external']).default('external') })

const RegisterBody = z.object({
  token: z.string().min(1),
  pool: z.enum(['dedicated', 'external']).default('external'),
  region: z.string().optional(),
  capacity: z.record(z.string(), z.unknown()).optional(),
})

export function nodeRoutes(app: FastifyInstance, deps: { nodes: NodeService }): void {
  const { nodes } = deps

  app.post('/v1/nodes/enrollments', { preHandler: app.authenticate }, async (request, reply) => {
    const body = parse(EnrollmentBody, request.body ?? {})
    return reply.code(201).send(await nodes.createEnrollment(request.user!.id, body.pool))
  })

  app.post('/v1/nodes/register', { preHandler: app.authenticate }, async (request, reply) => {
    const body = parse(RegisterBody, request.body)
    return reply.code(201).send(await nodes.register(request.user!.id, body))
  })

  app.get('/v1/nodes', { preHandler: app.authenticate }, async (request) => {
    return { nodes: await nodes.list(request.user!.id) }
  })

  app.get('/v1/nodes/:id', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    return nodes.get(request.user!.id, id)
  })

  app.delete('/v1/nodes/:id', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(Params, request.params)
    await nodes.revoke(request.user!.id, id)
    return reply.code(204).send()
  })
}
