import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { ZodType } from 'zod'
import { problems } from './errors.js'
import { sha256Hex, verifyAccessToken } from './crypto.js'

declare module 'fastify' {
  interface FastifyRequest {
    user?: { id: string; sessionId: string }
  }
  interface FastifyInstance {
    authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void>
  }
}

export function parse<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data)
  if (!result.success) {
    throw problems.validation(
      result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    )
  }
  return result.data
}

export function etagFor(value: unknown): string {
  return `"${sha256Hex(JSON.stringify(value)).slice(0, 32)}"`
}

export function toIso(value: unknown): string | undefined {
  if (!value) return undefined
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

export interface AuthOptions {
  isSessionActive: (sessionId: string, userId: string) => Promise<boolean>
}

export function registerAuth(app: FastifyInstance, secret: string, options: AuthOptions): void {
  app.decorateRequest('user', undefined)
  app.decorate('authenticate', async (request: FastifyRequest, _reply: FastifyReply) => {
    const header = request.headers.authorization
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined
    const cookie = request.cookies?.zut_at
    const token = bearer ?? cookie
    if (!token) throw problems.authRequired()
    const claims = verifyAccessToken(token, secret)
    if (!claims) throw problems.authRequired()
    if (!(await options.isSessionActive(claims.sid, claims.sub))) {
      throw problems.authRequired('Session has been revoked')
    }
    request.user = { id: claims.sub, sessionId: claims.sid }
  })
}

export function assertSafeOrigin(request: FastifyRequest, allowedOrigins: string[]): void {
  const origin = request.headers.origin
  if (!origin) throw problems.forbidden('Origin header is required for cookie-authenticated requests')
  if (!allowedOrigins.includes(origin)) throw problems.forbidden('Origin is not allowed')
}
