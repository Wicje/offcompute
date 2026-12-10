import type { Database } from '../../db/database.js'
import { randomToken, sha256Hex } from '../../lib/crypto.js'
import { problems } from '../../lib/errors.js'
import { toIso } from '../../lib/http.js'
import { uuidv7 } from '../../lib/ids.js'

interface NodeRow {
  id: string
  pool: string
  owner_id: string | null
  region: string
  state: string
  capacity: unknown
  allocatable: unknown
  version: string | null
  last_heartbeat_at: Date | string | null
  created_at: Date | string
}

interface EnrollmentRow {
  id: string
  user_id: string
  pool: string
  token_hash: string
  expires_at: Date | string
  used_at: Date | string | null
  node_id: string | null
  created_at: Date | string
}

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as Record<string, unknown>
    } catch {
      return {}
    }
  }
  return (value as Record<string, unknown>) ?? {}
}

function toNodeDto(row: NodeRow): Record<string, unknown> {
  return {
    id: row.id,
    pool: row.pool,
    region: row.region,
    state: row.state,
    capacity: parseJson(row.capacity),
    allocatable: parseJson(row.allocatable),
    version: row.version ?? undefined,
    lastHeartbeatAt: toIso(row.last_heartbeat_at),
    createdAt: toIso(row.created_at),
  }
}

export class NodeService {
  constructor(
    private readonly db: Database,
    private readonly appDomain: string,
  ) {}

  async createEnrollment(userId: string, pool: 'dedicated' | 'external'): Promise<Record<string, unknown>> {
    const token = randomToken(32)
    const id = uuidv7()
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
    await this.db.query(
      'INSERT INTO node_enrollments (id, user_id, pool, token_hash, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [id, userId, pool, sha256Hex(token), expiresAt],
    )
    return {
      id,
      pool,
      installCommand: `curl -fsSL https://nodes.${this.appDomain}/install.sh | sh -s -- --token ${token}`,
      expiresAt: expiresAt.toISOString(),
    }
  }

  async register(
    userId: string,
    input: { token: string; pool: 'dedicated' | 'external'; region?: string; capacity?: Record<string, unknown> },
  ): Promise<Record<string, unknown>> {
    const enrollment = await this.db.one<EnrollmentRow>(
      'SELECT * FROM node_enrollments WHERE token_hash = $1',
      [sha256Hex(input.token)],
    )
    if (!enrollment || enrollment.user_id !== userId) throw problems.authRequired('Invalid enrollment token')
    if (enrollment.used_at) throw problems.conflict('Enrollment token already used')
    if (new Date(enrollment.expires_at).getTime() <= Date.now()) throw problems.conflict('Enrollment token expired')
    const capacity = input.capacity ?? { vcpu: 4, memMib: 8192, diskGib: 80 }
    const nodeId = uuidv7()
    await this.db.tx(async (q) => {
      await q.query(
        `INSERT INTO nodes (id, pool, owner_id, region, state, capacity, allocatable, version, last_heartbeat_at)
         VALUES ($1, $2, $3, $4, 'ready', $5, $6, 'zut-node/dev', now())`,
        [
          nodeId,
          input.pool,
          userId,
          input.region ?? 'local-1',
          JSON.stringify(capacity),
          JSON.stringify(capacity),
        ],
      )
      await q.query('UPDATE node_enrollments SET used_at = now(), node_id = $2 WHERE id = $1', [enrollment.id, nodeId])
    })
    return this.get(userId, nodeId)
  }

  async list(userId: string): Promise<Array<Record<string, unknown>>> {
    const rows = await this.db.many<NodeRow>(
      'SELECT * FROM nodes WHERE owner_id = $1 ORDER BY created_at DESC',
      [userId],
    )
    return rows.map(toNodeDto)
  }

  async get(userId: string, id: string): Promise<Record<string, unknown>> {
    const row = await this.db.one<NodeRow>('SELECT * FROM nodes WHERE id = $1 AND owner_id = $2', [id, userId])
    if (!row) throw problems.notFound('Node')
    return toNodeDto(row)
  }

  async revoke(userId: string, id: string): Promise<void> {
    const result = await this.db.query(
      "UPDATE nodes SET state = 'retired' WHERE id = $1 AND owner_id = $2 AND state <> 'retired'",
      [id, userId],
    )
    if (result.rowCount === 0) throw problems.notFound('Node')
  }
}
