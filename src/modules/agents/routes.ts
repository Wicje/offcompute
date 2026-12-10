import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { parse } from '../../lib/http.js'
import { AgentService } from './service.js'

const WorkspaceParams = z.object({ id: z.string().uuid() })
const SessionParams = z.object({ sid: z.string().uuid() })

const CreateSessionBody = z.object({
  agentId: z.string().min(1),
  model: z.string().optional(),
  providerCredentialId: z.string().uuid().optional(),
})

const MessageBody = z.object({ content: z.string().min(1).max(200_000) })

const PolicyBody = z.object({
  approvalMode: z.enum(['always', 'auto', 'never']).default('always'),
  allowedTools: z.array(z.string()).default([]),
  commandPolicy: z.enum(['allowlist', 'ask', 'deny']).default('ask'),
})

const CredentialBody = z.object({
  provider: z.enum(['openai', 'anthropic', 'google', 'openrouter', 'custom']),
  apiKey: z.string().min(8).max(500),
  label: z.string().max(80).optional(),
})

export function agentRoutes(app: FastifyInstance, deps: { agents: AgentService }): void {
  const { agents } = deps

  app.get('/v1/agent-registry', async () => ({ agents: agents.registry() }))

  app.post('/v1/workspaces/:id/agent-sessions', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(WorkspaceParams, request.params)
    const body = parse(CreateSessionBody, request.body)
    return reply.code(201).send(await agents.createSession(request.user!.id, id, body))
  })

  app.get('/v1/workspaces/:id/agent-sessions', { preHandler: app.authenticate }, async (request) => {
    const { id } = parse(WorkspaceParams, request.params)
    return { sessions: await agents.listSessions(request.user!.id, id) }
  })

  app.post('/v1/agent-sessions/:sid/messages', { preHandler: app.authenticate }, async (request) => {
    const { sid } = parse(SessionParams, request.params)
    const body = parse(MessageBody, request.body)
    return agents.postMessage(request.user!.id, sid, body.content)
  })

  app.post('/v1/agent-sessions/:sid/cancel', { preHandler: app.authenticate }, async (request, reply) => {
    const { sid } = parse(SessionParams, request.params)
    await agents.cancelSession(request.user!.id, sid)
    return reply.code(202).send({ state: 'ended' })
  })

  app.get('/v1/agent-sessions/:sid/changes', { preHandler: app.authenticate }, async (request) => {
    const { sid } = parse(SessionParams, request.params)
    return { changes: await agents.changes(request.user!.id, sid) }
  })

  app.post('/v1/agent-sessions/:sid/changes/:decision', { preHandler: app.authenticate }, async (request, reply) => {
    const { sid, decision } = parse(
      z.object({ sid: z.string().uuid(), decision: z.enum(['accept', 'reject']) }),
      request.params,
    )
    await agents.changes(request.user!.id, sid)
    return reply.code(202).send({ decision })
  })

  app.put('/v1/workspaces/:id/agent-policies/:agent', { preHandler: app.authenticate }, async (request, reply) => {
    const { id, agent } = parse(z.object({ id: z.string().uuid(), agent: z.string() }), request.params)
    const policy = parse(PolicyBody, request.body)
    await agents.putPolicy(request.user!.id, id, agent, policy)
    return reply.code(204).send()
  })

  app.post('/v1/provider-credentials', { preHandler: app.authenticate }, async (request, reply) => {
    const body = parse(CredentialBody, request.body)
    return reply.code(201).send(await agents.createProviderCredential(request.user!.id, body))
  })

  app.get('/v1/provider-credentials', { preHandler: app.authenticate }, async (request) => {
    return { credentials: await agents.listProviderCredentials(request.user!.id) }
  })

  app.delete('/v1/provider-credentials/:id', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params)
    await agents.revokeProviderCredential(request.user!.id, id)
    return reply.code(204).send()
  })
}
