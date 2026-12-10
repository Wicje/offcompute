import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parse } from '../../lib/http.js'
import { JobService } from './service.js'

const Params = z.object({ id: z.string().uuid() })
const JobParams = z.object({ id: z.string().uuid(), jid: z.string().uuid() })

const ListQuery = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().positive().max(100).optional(),
})

const CreateBody = z.object({
  kind: z.enum(['build', 'test', 'command']),
  payload: z.record(z.string(), z.unknown()).optional(),
})

export function jobRoutes(app: FastifyInstance, deps: { jobs: JobService }): void {
  const { jobs } = deps

  app.get('/v1/workspaces/:id/jobs', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(Params, request.params)
    const query = parse(ListQuery, request.query)
    return jobs.listForWorkspace(request.user!.id, id, query)
  })

  app.post('/v1/workspaces/:id/jobs', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(Params, request.params)
    const body = parse(CreateBody, request.body)
    await jobs.assertAccess(request.user!.id, id)
    const job = await jobs.enqueue(body.kind, id, body.payload ?? {})
    return reply.code(202).send(job)
  })

  app.get('/v1/workspaces/:id/jobs/:jid', { preHandler: app.authenticate }, async (request) => {
    const { id, jid } = parse(JobParams, request.params)
    return jobs.get(request.user!.id, id, jid)
  })

  app.delete('/v1/workspaces/:id/jobs/:jid', { preHandler: app.authenticate }, async (request, reply) => {
    const { id, jid } = parse(JobParams, request.params)
    await jobs.cancel(request.user!.id, id, jid)
    return reply.code(204).send()
  })
}
