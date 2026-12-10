import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import rateLimit from '@fastify/rate-limit'
import type { Config } from './config.js'
import type { Database } from './db/database.js'
import { ProblemError, problemBody, problems } from './lib/errors.js'
import { assertSafeOrigin, registerAuth } from './lib/http.js'
import { EventBus } from './platform/events.js'
import { IdentityService } from './modules/identity/service.js'
import { identityRoutes } from './modules/identity/routes.js'
import { WorkspaceService } from './modules/workspaces/service.js'
import { workspaceRoutes } from './modules/workspaces/routes.js'
import { StoreService } from './modules/store/service.js'
import { storeRoutes } from './modules/store/routes.js'
import { MemoryBlobStore, type BlobStore } from './modules/store/blob-store.js'
import { NodeService } from './modules/nodes/service.js'
import { nodeRoutes } from './modules/nodes/routes.js'
import { JobService } from './modules/jobs/service.js'
import { JobRunner } from './modules/jobs/runner.js'
import { jobRoutes } from './modules/jobs/routes.js'
import { MeteringService } from './modules/metering/service.js'
import { meteringRoutes } from './modules/metering/routes.js'
import { AgentService } from './modules/agents/service.js'
import { agentRoutes } from './modules/agents/routes.js'
import { IntegrationService } from './modules/integrations/service.js'
import { integrationRoutes } from './modules/integrations/routes.js'

export interface Services {
  identity: IdentityService
  workspaces: WorkspaceService
  store: StoreService
  nodes: NodeService
  jobs: JobService
  runner: JobRunner
  metering: MeteringService
  agents: AgentService
  integrations: IntegrationService
}

export interface Runtime {
  app: FastifyInstance
  config: Config
  db: Database
  bus: EventBus
  blobs: BlobStore
  services: Services
}

export interface RuntimeOptions {
  db: Database
  config: Config
  blobs?: BlobStore
  logger?: boolean
}

export async function createRuntime(options: RuntimeOptions): Promise<Runtime> {
  const { db, config } = options
  const app = Fastify({
    logger: options.logger
      ? {
          level: 'info',
          redact: [
            'req.headers.authorization',
            'req.headers.cookie',
            'res.headers["set-cookie"]',
            'body.password',
            'body.apiKey',
            'body.content',
            'body.value',
          ],
        }
      : false,
    bodyLimit: config.maxJsonBodyBytes,
    trustProxy: config.trustProxy,
    requestTimeout: config.requestTimeoutMs,
    connectionTimeout: 10_000,
    keepAliveTimeout: 72_000,
  })

  const allowedOrigins = config.corsOrigins.filter((origin) => origin !== '*')

  await app.register(cookie)
  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-site' },
    strictTransportSecurity:
      config.env === 'production' ? { maxAge: 15_552_000, includeSubDomains: true } : false,
  })
  await app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) return callback(null, true)
      callback(null, allowedOrigins.includes(origin))
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['authorization', 'content-type', 'if-match', 'idempotency-key', 'x-requested-with'],
    exposedHeaders: ['etag', 'x-zut-rev', 'retry-after', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'],
  })
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindowSec * 1000,
    keyGenerator: (request) => request.ip,
    errorResponseBuilder: (_request, context) => problems.rateLimited(Math.ceil(context.ttl / 1000)),
  })

  app.addHook('onRequest', async (request) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return
    const hasAuthCookie = Boolean(request.cookies?.zut_at || request.cookies?.zut_rt)
    if (!hasAuthCookie) return
    assertSafeOrigin(request, allowedOrigins)
  })

  app.addHook('onSend', async (_request, reply, payload) => {
    if (!reply.getHeader('cache-control')) reply.header('cache-control', 'no-store')
    return payload
  })

  app.addContentTypeParser(
    ['application/octet-stream', 'text/plain'],
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  )

  const bus = new EventBus()
  const blobs = options.blobs ?? new MemoryBlobStore()
  const services: Services = {
    identity: new IdentityService(db, config),
    workspaces: new WorkspaceService(db, config, bus),
    store: new StoreService(db, blobs, bus),
    nodes: new NodeService(db, config.appDomain),
    jobs: new JobService(db),
    metering: new MeteringService(db),
    agents: new AgentService(db, config),
    integrations: new IntegrationService(db, config),
    runner: undefined as unknown as JobRunner,
  }
  services.runner = new JobRunner(services.jobs, services.workspaces)

  app.decorate('services', services)
  app.decorate('config', config)
  registerAuth(app, config.accessTokenSecret, {
    isSessionActive: async (sessionId, userId) => {
      const row = await db.one<{ revoked_at: Date | string | null; status: string; deleted_at: Date | string | null }>(
        `SELECT s.revoked_at, u.status, u.deleted_at FROM sessions s
         JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND s.user_id = $2`,
        [sessionId, userId],
      )
      return Boolean(row && row.revoked_at === null && row.status === 'active' && row.deleted_at === null)
    },
  })

  app.setErrorHandler((err, request, reply) => {
    const error = err as import('fastify').FastifyError
    if (error instanceof ProblemError) {
      if (error.status === 401) reply.header('www-authenticate', 'Bearer')
      if (error.options.retryAfterSec !== undefined) reply.header('retry-after', String(error.options.retryAfterSec))
      for (const [name, value] of Object.entries(error.options.headers ?? {})) reply.header(name, value)
      return reply.code(error.status).type('application/problem+json').send(problemBody(error, request.url))
    }
    if (error.validation) {
      return reply.code(422).type('application/problem+json').send({
        type: 'about:blank',
        title: 'Validation failed',
        status: 422,
        code: 'E_VALIDATION',
        detail: error.message,
        fields: error.validation.map((v: { instancePath?: string; keyword?: string; message?: string }) => ({
          path: v.instancePath || v.keyword || 'body',
          message: v.message ?? 'invalid',
        })),
      })
    }
    const statusCode = error.statusCode
    const status = statusCode && statusCode >= 400 && statusCode < 500 ? statusCode : 500
    if (status >= 500) request.log.error({ err: error }, 'unhandled error')
    return reply
      .code(status)
      .type('application/problem+json')
      .send({
        type: 'about:blank',
        title: status >= 500 ? 'Internal server error' : error.message,
        status,
        code: status >= 500 ? 'E_INTERNAL' : 'E_REQUEST',
        detail: status >= 500 ? undefined : error.message,
      })
  })

  app.setNotFoundHandler((request, reply) =>
    reply.code(404).type('application/problem+json').send({
      type: 'about:blank',
      title: 'Not found',
      status: 404,
      code: 'E_NOT_FOUND',
      detail: `Route ${request.method} ${request.url} not found`,
    }),
  )

  app.get('/healthz', async () => ({ status: 'ok' }))
  app.get('/v1/status', async () => ({
    status: 'ok',
    version: '0.1.0',
    region: config.region,
    time: new Date().toISOString(),
  }))

  identityRoutes(app, { identity: services.identity, config })
  workspaceRoutes(app, { workspaces: services.workspaces, bus })
  storeRoutes(app, { store: services.store, maxFileBytes: config.maxFileBytes })
  nodeRoutes(app, { nodes: services.nodes })
  jobRoutes(app, { jobs: services.jobs })
  meteringRoutes(app, { metering: services.metering })
  agentRoutes(app, { agents: services.agents })
  integrationRoutes(app, { integrations: services.integrations })

  return { app, config, db, bus, blobs, services }
}
