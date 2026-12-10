import type { Database } from '../../db/database.js'
import { problems } from '../../lib/errors.js'
import { uuidv7 } from '../../lib/ids.js'

export const USAGE_KINDS = [
  'cpu_seconds',
  'mem_gib_seconds',
  'alloc_seconds',
  'net_bytes',
  'storage_gib_hours',
  'agent_tokens',
] as const

export type UsageKind = (typeof USAGE_KINDS)[number]

export interface UsageInput {
  kind: UsageKind
  quantity: number
  periodStart: string
  periodEnd: string
  workspaceId: string
  class?: string
  pool?: string
  idempotencyKey: string
}

export class MeteringService {
  constructor(private readonly db: Database) {}

  private async assertWorkspace(ownerId: string, workspaceId: string): Promise<void> {
    const row = await this.db.one('SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2', [workspaceId, ownerId])
    if (!row) throw problems.notFound('Workspace')
  }

  async ingest(ownerId: string, events: UsageInput[]): Promise<{ accepted: number; duplicates: number }> {
    let accepted = 0
    let duplicates = 0
    for (const event of events) {
      await this.assertWorkspace(ownerId, event.workspaceId)
      const start = new Date(event.periodStart)
      const end = new Date(event.periodEnd)
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
        throw problems.validation([{ path: 'period', message: 'periodEnd must be after periodStart' }])
      }
      const day = start.toISOString().slice(0, 10)
      const inserted = await this.db.tx(async (q) => {
        const existing = await q.query(
          'SELECT 1 FROM usage_events WHERE idempotency_key = $1 AND period_start = $2',
          [event.idempotencyKey, start],
        )
        if (existing.rows.length) return false
        await q.query(
          `INSERT INTO usage_events (id, owner_id, workspace_id, kind, quantity, class, pool, period_start, period_end, idempotency_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            uuidv7(),
            ownerId,
            event.workspaceId,
            event.kind,
            event.quantity,
            event.class ?? null,
            event.pool ?? null,
            start,
            end,
            event.idempotencyKey,
          ],
        )
        const rollup = await q.query(
          'SELECT quantity FROM usage_rollups WHERE owner_id = $1 AND workspace_id = $2 AND day = $3 AND kind = $4',
          [ownerId, event.workspaceId, day, event.kind],
        )
        if (rollup.rows.length) {
          await q.query(
            'UPDATE usage_rollups SET quantity = quantity + $5 WHERE owner_id = $1 AND workspace_id = $2 AND day = $3 AND kind = $4',
            [ownerId, event.workspaceId, day, event.kind, event.quantity],
          )
        } else {
          await q.query(
            'INSERT INTO usage_rollups (owner_id, workspace_id, day, kind, quantity) VALUES ($1, $2, $3, $4, $5)',
            [ownerId, event.workspaceId, day, event.kind, event.quantity],
          )
        }
        return true
      })
      if (inserted) accepted += 1
      else duplicates += 1
    }
    return { accepted, duplicates }
  }

  async query(
    ownerId: string,
    opts: { from?: string; to?: string; groupBy?: 'kind' | 'workspace' | 'day'; workspaceId?: string } = {},
  ): Promise<{ items: Array<{ key: string; quantity: number }>; total: number }> {
    const params: unknown[] = [ownerId]
    const conditions = ['owner_id = $1']
    if (opts.from) {
      params.push(opts.from)
      conditions.push(`day >= $${params.length}`)
    }
    if (opts.to) {
      params.push(opts.to)
      conditions.push(`day <= $${params.length}`)
    }
    if (opts.workspaceId) {
      params.push(opts.workspaceId)
      conditions.push(`workspace_id = $${params.length}`)
    }
    const rows = await this.db.many<{ workspace_id: string; day: Date | string; kind: string; quantity: string | number }>(
      `SELECT workspace_id, day, kind, quantity FROM usage_rollups WHERE ${conditions.join(' AND ')}`,
      params,
    )
    const groupBy = opts.groupBy ?? 'kind'
    const buckets = new Map<string, number>()
    let total = 0
    for (const row of rows) {
      const key =
        groupBy === 'kind' ? row.kind : groupBy === 'workspace' ? row.workspace_id : String(row.day).slice(0, 10)
      const quantity = Number(row.quantity)
      buckets.set(key, (buckets.get(key) ?? 0) + quantity)
      total += quantity
    }
    return {
      items: [...buckets.entries()].map(([key, quantity]) => ({ key, quantity })),
      total,
    }
  }

  async entitlements(ownerId: string): Promise<Record<string, unknown>> {
    const row = await this.db.one<{ plan_id: string; entitlements: unknown }>(
      'SELECT u.plan_id, p.entitlements FROM users u JOIN plans p ON p.id = u.plan_id WHERE u.id = $1',
      [ownerId],
    )
    if (!row) throw problems.notFound('User')
    const entitlements = typeof row.entitlements === 'string' ? JSON.parse(row.entitlements) : row.entitlements
    return { plan: row.plan_id, entitlements }
  }
}
