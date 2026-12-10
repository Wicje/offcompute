import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Config } from '../../config.js'
import { parse } from '../../lib/http.js'
import { problems } from '../../lib/errors.js'
import { IdentityService, type AuthResult } from './service.js'

const RegisterBody = z.object({
  email: z.string().email(),
  password: z.string().min(10).max(200),
  displayName: z.string().min(1).max(80).optional(),
})

const LoginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(200),
})

const RefreshBody = z.object({ refreshToken: z.string().min(1).optional() }).optional()
const LogoutBody = z.object({ refreshToken: z.string().min(1).optional() }).optional()

function deviceFrom(request: FastifyRequest): { label?: string; platform?: string } {
  const ua = request.headers['user-agent']
  return ua ? { label: ua.slice(0, 120) } : {}
}

export function identityRoutes(app: FastifyInstance, deps: { identity: IdentityService; config: Config }): void {
  const { identity, config } = deps
  const cookieBase = { httpOnly: true, sameSite: 'lax' as const, secure: config.cookieSecure, path: '/' }
  const authLimit = { rateLimit: { max: config.authRateLimitMax, timeWindow: config.rateLimitWindowSec * 1000 } }

  function setAuthCookies(reply: FastifyReply, result: AuthResult): void {
    reply.setCookie('zut_at', result.accessToken, { ...cookieBase, maxAge: config.accessTokenTtlSec })
    reply.setCookie('zut_rt', result.refreshToken, { ...cookieBase, maxAge: config.refreshTokenTtlSec })
  }

  app.post('/v1/auth/register', { config: authLimit }, async (request, reply) => {
    const body = parse(RegisterBody, request.body)
    const result = await identity.register(body, deviceFrom(request))
    setAuthCookies(reply, result)
    return reply.code(201).send(result)
  })

  app.post('/v1/auth/login', { config: authLimit }, async (request, reply) => {
    const body = parse(LoginBody, request.body)
    const result = await identity.login(body, deviceFrom(request))
    setAuthCookies(reply, result)
    return reply.send(result)
  })

  app.post('/v1/auth/refresh', { config: authLimit }, async (request, reply) => {
    const body = parse(RefreshBody, request.body ?? {})
    const token = body?.refreshToken ?? request.cookies?.zut_rt
    if (!token) throw problems.authRequired('No refresh token supplied')
    const result = await identity.refresh(token)
    setAuthCookies(reply, result)
    return reply.send(result)
  })

  app.post('/v1/auth/logout', { config: authLimit }, async (request, reply) => {
    const body = parse(LogoutBody, request.body ?? {})
    const token = body?.refreshToken ?? request.cookies?.zut_rt
    await identity.logout(token)
    reply.clearCookie('zut_at', { path: '/' })
    reply.clearCookie('zut_rt', { path: '/' })
    return reply.code(204).send()
  })

  app.get('/v1/me', { preHandler: app.authenticate }, async (request) => {
    return identity.me(request.user!.id)
  })

  app.get('/v1/sessions', { preHandler: app.authenticate }, async (request) => {
    const sessions = await identity.listSessions(request.user!.id)
    return { sessions: sessions.map((s) => ({ ...s, current: s.id === request.user!.sessionId })) }
  })

  app.delete('/v1/sessions/:id', { preHandler: app.authenticate }, async (request, reply) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), request.params)
    await identity.revokeSession(request.user!.id, id)
    return reply.code(204).send()
  })

  app.delete('/v1/account', { preHandler: app.authenticate }, async (request, reply) => {
    await identity.deleteAccount(request.user!.id)
    reply.clearCookie('zut_at', { path: '/' })
    reply.clearCookie('zut_rt', { path: '/' })
    return reply.code(202).send({ status: 'deleting' })
  })
}
