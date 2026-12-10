import type { Queryable } from '../db/database.js'
import { sha256Hex } from '../lib/crypto.js'

export interface AuditInput {
  actorId?: string | null
  actorKind: 'user' | 'operator' | 'system' | 'agent'
  action: string
  resource: string
  result: 'success' | 'failure' | 'denied'
  detail?: Record<string, unknown>
  ipHash?: string | null
  uaHash?: string | null
}

export async function recordAudit(q: Queryable, input: AuditInput): Promise<void> {
  const last = await q.query('SELECT hash FROM audit_events ORDER BY id DESC LIMIT 1')
  const prev = last.rows[0] ? String((last.rows[0] as { hash: unknown }).hash) : ''
  const detail = input.detail ?? {}
  const hash = sha256Hex(
    `${prev}|${input.actorId ?? ''}|${input.action}|${input.resource}|${input.result}|${JSON.stringify(detail)}`,
  )
  await q.query(
    `INSERT INTO audit_events
       (actor_id, actor_kind, action, resource, result, ip_hash, ua_hash, detail, prev_hash, hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      input.actorId ?? null,
      input.actorKind,
      input.action,
      input.resource,
      input.result,
      input.ipHash ?? null,
      input.uaHash ?? null,
      JSON.stringify(detail),
      prev || null,
      hash,
    ],
  )
}
