import type { Config } from '../../config.js'
import type { Database, Queryable } from '../../db/database.js'
import { hashPassword, randomToken, sha256Hex, signAccessToken, verifyPassword } from '../../lib/crypto.js'
import { problems } from '../../lib/errors.js'
import { toIso, etagFor } from '../../lib/http.js'
import { uuidv7 } from '../../lib/ids.js'
import { recordAudit } from '../../platform/audit.js'

export interface PublicUser {
  id: string
  email: string
  displayName?: string
  status: string
  planId: string
  createdAt?: string
}

export interface IssuedSession {
  accessToken: string
  refreshToken: string
  sessionId: string
  expiresAt: string
}

export interface AuthResult extends IssuedSession {
  user: PublicUser
}

interface UserRow {
  id: string
  email: string
  display_name: string | null
  status: string
  plan_id: string
  created_at: Date | string
}

interface SessionRow {
  id: string
  user_id: string
  device_id: string
  refresh_hash: string
  prev_refresh_hash: string | null
  expires_at: Date | string
  revoked_at: Date | string | null
  created_at: Date | string
  last_used_at: Date | string | null
}

export interface DeviceInfo {
  label?: string
  platform?: string
}

function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name ?? undefined,
    status: row.status,
    planId: row.plan_id,
    createdAt: toIso(row.created_at),
  }
}

export class IdentityService {
  constructor(
    private readonly db: Database,
    private readonly config: Config,
  ) {}

  private async issueSession(q: Queryable, userId: string, device: DeviceInfo): Promise<IssuedSession> {
    const deviceId = uuidv7()
    const sessionId = uuidv7()
    const refreshToken = randomToken(32)
    const expiresAt = new Date(Date.now() + this.config.refreshTokenTtlSec * 1000)
    await q.query('INSERT INTO devices (id, user_id, label, platform, last_seen_at) VALUES ($1, $2, $3, $4, now())', [
      deviceId,
      userId,
      device.label ?? null,
      device.platform ?? null,
    ])
    await q.query(
      'INSERT INTO sessions (id, user_id, device_id, refresh_hash, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [sessionId, userId, deviceId, sha256Hex(refreshToken), expiresAt],
    )
    const accessToken = signAccessToken({ sub: userId, sid: sessionId }, this.config.accessTokenSecret, this.config.accessTokenTtlSec)
    return { accessToken, refreshToken, sessionId, expiresAt: expiresAt.toISOString() }
  }

  async register(input: { email: string; password: string; displayName?: string }, device: DeviceInfo = {}): Promise<AuthResult> {
    const email = input.email.trim().toLowerCase()
    const existing = await this.db.one('SELECT id FROM users WHERE lower(email) = $1', [email])
    if (existing) throw problems.conflict('An account with that email already exists')
    const userId = uuidv7()
    const issued = await this.db.tx(async (q) => {
      await q.query('INSERT INTO users (id, email, display_name) VALUES ($1, $2, $3)', [
        userId,
        email,
        input.displayName ?? null,
      ])
      await q.query('INSERT INTO auth_credentials (id, user_id, kind, secret_hash) VALUES ($1, $2, $3, $4)', [
        uuidv7(),
        userId,
        'password',
        hashPassword(input.password),
      ])
      const session = await this.issueSession(q, userId, device)
      await recordAudit(q, {
        actorId: userId,
        actorKind: 'user',
        action: 'identity.register',
        resource: `user:${userId}`,
        result: 'success',
      })
      return session
    })
    return { ...issued, user: await this.me(userId) }
  }

  async login(input: { email: string; password: string }, device: DeviceInfo = {}): Promise<AuthResult> {
    const email = input.email.trim().toLowerCase()
    const user = await this.db.one<UserRow & { secret_hash: string | null }>(
      `SELECT u.*, c.secret_hash FROM users u
       JOIN auth_credentials c ON c.user_id = u.id AND c.kind = 'password'
       WHERE lower(u.email) = $1 AND u.deleted_at IS NULL`,
      [email],
    )
    if (!user || !user.secret_hash || !verifyPassword(input.password, user.secret_hash)) {
      throw problems.authRequired('Invalid email or password')
    }
    if (user.status !== 'active') throw problems.forbidden('Account is not active')
    const issued = await this.db.tx(async (q) => {
      await q.query('UPDATE auth_credentials SET last_used_at = now() WHERE user_id = $1 AND kind = $2', [user.id, 'password'])
      const session = await this.issueSession(q, user.id, device)
      await recordAudit(q, {
        actorId: user.id,
        actorKind: 'user',
        action: 'identity.login',
        resource: `user:${user.id}`,
        result: 'success',
      })
      return session
    })
    return { ...issued, user: toPublicUser(user) }
  }

  async refresh(refreshToken: string): Promise<AuthResult> {
    const tokenHash = sha256Hex(refreshToken)
    return this.db.tx(async (q) => {
      const session = await q
        .query<SessionRow>(
          'SELECT * FROM sessions WHERE refresh_hash = $1 OR prev_refresh_hash = $1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE',
          [tokenHash],
        )
        .then((r) => r.rows[0])
      if (!session) throw problems.authRequired('Invalid refresh token')
      if (session.revoked_at) throw problems.authRequired('Session has been revoked')
      const reuse = session.prev_refresh_hash !== null && String(session.prev_refresh_hash) === tokenHash
      if (reuse) {
        await q.query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [session.id])
        throw problems.authRequired('Refresh token reuse detected; session revoked')
      }
      if (new Date(session.expires_at).getTime() <= Date.now()) throw problems.authRequired('Refresh token expired')
      const nextToken = randomToken(32)
      const expiresAt = new Date(Date.now() + this.config.refreshTokenTtlSec * 1000)
      await q.query(
        'UPDATE sessions SET prev_refresh_hash = refresh_hash, refresh_hash = $2, expires_at = $3, last_used_at = now() WHERE id = $1',
        [session.id, sha256Hex(nextToken), expiresAt],
      )
      const accessToken = signAccessToken(
        { sub: session.user_id, sid: session.id },
        this.config.accessTokenSecret,
        this.config.accessTokenTtlSec,
      )
      const user = await q
        .query<UserRow>('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL', [session.user_id])
        .then((r) => r.rows[0])
      if (!user) throw problems.authRequired('User no longer exists')
      return {
        accessToken,
        refreshToken: nextToken,
        sessionId: session.id,
        expiresAt: expiresAt.toISOString(),
        user: toPublicUser(user),
      }
    })
  }

  async logout(refreshToken?: string, sessionId?: string): Promise<void> {
    if (refreshToken) {
      const hash = sha256Hex(refreshToken)
      await this.db.query('UPDATE sessions SET revoked_at = now() WHERE (refresh_hash = $1 OR prev_refresh_hash = $1) AND revoked_at IS NULL', [hash])
      return
    }
    if (sessionId) {
      await this.db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId])
      return
    }
    throw problems.authRequired()
  }

  async listSessions(userId: string): Promise<Array<Record<string, unknown>>> {
    const rows = await this.db.many<{
      id: string
      label: string | null
      platform: string | null
      created_at: Date | string
      last_used_at: Date | string | null
      expires_at: Date | string
      revoked_at: Date | string | null
    }>(
      `SELECT s.id, d.label, d.platform, s.created_at, s.last_used_at, s.expires_at, s.revoked_at
       FROM sessions s JOIN devices d ON d.id = s.device_id
       WHERE s.user_id = $1 ORDER BY s.created_at DESC`,
      [userId],
    )
    return rows.map((row) => ({
      id: row.id,
      device: { label: row.label ?? undefined, platform: row.platform ?? undefined },
      createdAt: toIso(row.created_at),
      lastUsedAt: toIso(row.last_used_at),
      expiresAt: toIso(row.expires_at),
      revokedAt: toIso(row.revoked_at),
      current: false,
    }))
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const session = await this.db.one<{ user_id: string }>('SELECT user_id FROM sessions WHERE id = $1', [sessionId])
    if (!session) throw problems.notFound('Session')
    if (session.user_id !== userId) throw problems.forbidden()
    await this.db.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId])
  }

  async me(userId: string): Promise<PublicUser> {
    const user = await this.db.one<UserRow>('SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL', [userId])
    if (!user) throw problems.authRequired('User no longer exists')
    return toPublicUser(user)
  }

  async accountEtag(userId: string): Promise<string> {
    const user = await this.me(userId)
    return etagFor(user)
  }

  async deleteAccount(userId: string): Promise<void> {
    await this.db.tx(async (q) => {
      await q.query("UPDATE users SET status = 'deleting', deleted_at = now() WHERE id = $1", [userId])
      await q.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId])
      await recordAudit(q, {
        actorId: userId,
        actorKind: 'user',
        action: 'identity.delete_account',
        resource: `user:${userId}`,
        result: 'success',
      })
    })
  }
}
