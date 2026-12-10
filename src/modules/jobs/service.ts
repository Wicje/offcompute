import type { Database } from '../../db/database.js'
import { problems } from '../../lib/errors.js'
import { toIso } from '../../lib/http.js'
import { clampLimit, decodeCursor, encodeCursor } from '../../lib/pagination.js'
import { uuidv7 } from '../../lib/ids.js'

export interface JobRow {
  id: string
  kind: string
  subject_id: string | null
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  attempt: number
  run_at: Date | string
  locked_by: string | null
  locked_until: Date | string | null
  payload: unknown
  error: unknown
  created_at: Date | string
  updated_at: Date | string
}

export function toJobDto(row: JobRow): Record<string, unknown> {
  const parse = (value: unknown): unknown => {
    if (typeof value !== 'string') return value ?? undefined
    try {
      return JSON.parse(value)
    } catch {
      return value
    }
  }
  return {
    id: row.id,
    kind: row.kind,
    subjectId: row.subject_id ?? undefined,
    state: row.state,
    attempt: row.attempt,
    runAt: toIso(row.run_at),
    payload: parse(row.payload),
    error: parse(row.error),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export class JobService {
  constructor(private readonly db: Database) {}

  private async assertWorkspace(workspaceId: string, ownerId: string): Promise<void> {
    const row = await this.db.one('SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2', [workspaceId, ownerId])
    if (!row) throw problems.notFound('Workspace')
  }

  async assertAccess(ownerId: string, workspaceId: string): Promise<void> {
    await this.assertWorkspace(workspaceId, ownerId)
  }

  async enqueue(kind: string, subjectId: string | null, payload: Record<string, unknown> = {}): Promise<JobRow> {
    const id = uuidv7()
    const row = await this.db.one<JobRow>(
      'INSERT INTO jobs (id, kind, subject_id, payload) VALUES ($1, $2, $3, $4) RETURNING *',
      [id, kind, subjectId, JSON.stringify(payload)],
    )
    if (!row) throw new Error('failed to enqueue job')
    return row
  }

  async listForWorkspace(
    ownerId: string,
    workspaceId: string,
    opts: { cursor?: string; limit?: number } = {},
  ): Promise<{ items: Array<Record<string, unknown>>; nextCursor?: string }> {
    await this.assertWorkspace(workspaceId, ownerId)
    const limit = clampLimit(opts.limit)
    const params: unknown[] = [workspaceId]
    let cursorClause = ''
    if (opts.cursor) {
      const cursor = decodeCursor(opts.cursor)
      params.push(cursor.createdAt, cursor.id)
      cursorClause = ` AND (created_at > $2 OR (created_at = $2 AND id > $3))`
    }
    params.push(limit + 1)
    const rows = await this.db.many<JobRow>(
      `SELECT * FROM jobs WHERE subject_id = $1${cursorClause} ORDER BY created_at ASC, id ASC LIMIT $${params.length}`,
      params,
    )
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map(toJobDto),
      nextCursor:
        rows.length > limit && last
          ? encodeCursor({ createdAt: String(toIso(last.created_at)), id: last.id })
          : undefined,
    }
  }

  async get(ownerId: string, workspaceId: string, jobId: string): Promise<Record<string, unknown>> {
    await this.assertWorkspace(workspaceId, ownerId)
    const row = await this.db.one<JobRow>('SELECT * FROM jobs WHERE id = $1 AND subject_id = $2', [jobId, workspaceId])
    if (!row) throw problems.notFound('Job')
    return toJobDto(row)
  }

  async cancel(ownerId: string, workspaceId: string, jobId: string): Promise<void> {
    await this.assertWorkspace(workspaceId, ownerId)
    const result = await this.db.query(
      "UPDATE jobs SET state = 'cancelled', updated_at = now() WHERE id = $1 AND subject_id = $2 AND state IN ('queued','running')",
      [jobId, workspaceId],
    )
    if (result.rowCount === 0) throw problems.notFound('Job')
  }

  async claim(workerId: string, kinds: string[]): Promise<JobRow | undefined> {
    const placeholders = kinds.map((_, i) => `$${i + 1}`).join(', ')
    const candidate = await this.db.one<{ id: string }>(
      `SELECT id FROM jobs WHERE state = 'queued' AND run_at <= now() AND kind IN (${placeholders}) ORDER BY run_at ASC LIMIT 1`,
      kinds,
    )
    if (!candidate) return undefined
    const lockedUntil = new Date(Date.now() + 5 * 60 * 1000)
    return this.db.one<JobRow>(
      `UPDATE jobs SET state = 'running', locked_by = $2, locked_until = $3, attempt = attempt + 1, updated_at = now()
       WHERE id = $1 AND state = 'queued' RETURNING *`,
      [candidate.id, workerId, lockedUntil],
    )
  }

  async complete(jobId: string): Promise<void> {
    await this.db.query(
      "UPDATE jobs SET state = 'succeeded', locked_by = NULL, locked_until = NULL, updated_at = now() WHERE id = $1",
      [jobId],
    )
  }

  async fail(jobId: string, error: unknown): Promise<void> {
    const row = await this.db.one<{ attempt: number }>('SELECT attempt FROM jobs WHERE id = $1', [jobId])
    const retry = (row?.attempt ?? 1) < 3
    const message = error instanceof Error ? error.message : String(error)
    await this.db.query(
      `UPDATE jobs SET state = $2, locked_by = NULL, locked_until = NULL, error = $3, updated_at = now() WHERE id = $1`,
      [jobId, retry ? 'queued' : 'failed', JSON.stringify({ message })],
    )
  }
}
