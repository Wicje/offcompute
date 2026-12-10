import type { Config } from '../../config.js'
import type { Database, Queryable } from '../../db/database.js'
import { etagFor, toIso } from '../../lib/http.js'
import { problems } from '../../lib/errors.js'
import { clampLimit, decodeCursor, encodeCursor } from '../../lib/pagination.js'
import { randomToken, sha256Hex } from '../../lib/crypto.js'
import { randomSuffix, slugify, uuidv7 } from '../../lib/ids.js'
import { emitEvent, type EventBus } from '../../platform/events.js'
import { planAction, type DesiredState, type Phase, type WakePolicy, type WorkspaceAction } from './lifecycle.js'

export const RESOURCE_CLASSES: Record<string, { vcpu: number; memMib: number; diskGib: number }> = {
  lite: { vcpu: 0.5, memMib: 1024, diskGib: 10 },
  standard: { vcpu: 2, memMib: 4096, diskGib: 40 },
  heavy: { vcpu: 4, memMib: 8192, diskGib: 80 },
}

export interface WorkspaceRow {
  id: string
  owner_id: string
  name: string
  slug: string
  region: string
  class: string
  pool: string
  desired_state: DesiredState
  phase: Phase
  wake_policy: WakePolicy
  epoch: string | number
  head_rev: string | number
  profile: unknown
  failure: unknown
  last_active_at: Date | string | null
  created_at: Date | string
  updated_at: Date | string
  deleted_at: Date | string | null
}

export interface WorkspaceDto {
  id: string
  name: string
  slug: string
  region: string
  class: string
  pool: string
  desiredState: DesiredState
  phase: Phase
  wakePolicy: WakePolicy
  headRev: number
  profile?: unknown
  failure?: unknown
  lastActiveAt?: string
  createdAt?: string
  updatedAt?: string
  etag: string
}

export interface CreateWorkspaceInput {
  name: string
  source?: { kind: 'empty' } | { kind: 'template'; id: string } | { kind: 'git'; connectionId: string; repo: string; ref?: string } | { kind: 'upload'; uploadId: string }
  class?: string
  pool?: 'shared' | 'dedicated' | 'external'
  nodeId?: string
  startNow?: boolean
}

function parseJson<T>(value: unknown): T | undefined {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T
    } catch {
      return undefined
    }
  }
  return value as T
}

function etagForRow(row: {
  id: string
  phase: string
  desired_state: string
  wake_policy: string
  updated_at: Date | string
}): string {
  return etagFor({
    id: row.id,
    phase: row.phase,
    desiredState: row.desired_state,
    wakePolicy: row.wake_policy,
    updatedAt: toIso(row.updated_at),
  })
}

export function toWorkspaceDto(row: WorkspaceRow): WorkspaceDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    region: row.region,
    class: row.class,
    pool: row.pool,
    desiredState: row.desired_state,
    phase: row.phase,
    wakePolicy: row.wake_policy,
    headRev: Number(row.head_rev),
    profile: parseJson(row.profile),
    failure: parseJson(row.failure),
    lastActiveAt: toIso(row.last_active_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    etag: etagForRow(row),
  }
}

function checkEtag(row: WorkspaceRow, ifMatch: string | undefined): void {
  if (!ifMatch || ifMatch.trim() === '*') return
  const current = etagForRow(row)
  const provided = ifMatch.trim()
  if (provided !== current) throw problems.preconditionFailed()
}

interface NodeRow {
  id: string
  pool: string
  state: string
  allocatable: unknown
  capacity: unknown
  last_heartbeat_at: Date | string | null
}

interface Allocation {
  vcpu: number
  memMib: number
  diskGib?: number
}

export class WorkspaceService {
  constructor(
    private readonly db: Database,
    private readonly config: Config,
    private readonly bus?: EventBus,
  ) {}

  private async appendEvent(q: Queryable, workspaceId: string, kind: string, detail: Record<string, unknown>): Promise<void> {
    await q.query('INSERT INTO workspace_events (workspace_id, kind, detail) VALUES ($1, $2, $3)', [
      workspaceId,
      kind,
      JSON.stringify(detail),
    ])
  }

  private async emitPhase(q: Queryable, row: WorkspaceRow, extra: Record<string, unknown> = {}): Promise<void> {
    await this.appendEvent(q, row.id, 'phase.changed', { phase: row.phase, desiredState: row.desired_state, ...extra })
    await emitEvent(q, this.bus, {
      aggregate: 'workspace',
      type: 'workspace.phase.changed',
      subjectId: row.id,
      payload: { workspaceId: row.id, ownerId: row.owner_id, phase: row.phase, desiredState: row.desired_state, ...extra },
    })
  }

  private async quota(ownerId: string): Promise<{ maxWorkspaces: number }> {
    const row = await this.db.one<{ entitlements: unknown }>(
      `SELECT p.entitlements FROM users u JOIN plans p ON p.id = u.plan_id WHERE u.id = $1`,
      [ownerId],
    )
    const entitlements = parseJson<{ maxWorkspaces?: number }>(row?.entitlements) ?? {}
    return { maxWorkspaces: entitlements.maxWorkspaces ?? 2 }
  }

  async create(ownerId: string, input: CreateWorkspaceInput): Promise<WorkspaceDto> {
    const { maxWorkspaces } = await this.quota(ownerId)
    const count = await this.db.one<{ n: string }>(
      'SELECT count(*) AS n FROM workspaces WHERE owner_id = $1 AND deleted_at IS NULL',
      [ownerId],
    )
    if (Number(count?.n ?? 0) >= maxWorkspaces) {
      throw problems.quotaExceeded(`Your plan allows ${maxWorkspaces} workspaces`)
    }
    const resourceClass = input.class ?? 'standard'
    if (!RESOURCE_CLASSES[resourceClass]) throw problems.validation([{ path: 'class', message: 'unknown resource class' }])
    const pool = input.pool ?? 'shared'
    const startNow = input.startNow !== false
    const baseSlug = slugify(input.name)

    const id = await this.db.tx(async (q) => {
      const taken = await q.query('SELECT 1 FROM workspaces WHERE owner_id = $1 AND slug = $2', [ownerId, baseSlug])
      const slug = taken.rows.length ? `${baseSlug}-${randomSuffix()}` : baseSlug
      const workspaceId = uuidv7()
      const phase: Phase = startNow ? 'Creating' : 'Suspended'
      const desired: DesiredState = startNow ? 'running' : 'suspended'
      const wake: WakePolicy = startNow ? 'auto' : 'manual'
      await q.query(
        `INSERT INTO workspaces (id, owner_id, name, slug, region, class, pool, desired_state, phase, wake_policy)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [workspaceId, ownerId, input.name, slug, this.config.region, resourceClass, pool, desired, phase, wake],
      )
      const inserted = await q
        .query<WorkspaceRow>('SELECT * FROM workspaces WHERE id = $1', [workspaceId])
        .then((r) => r.rows[0])
      if (!inserted) throw new Error('workspace insert failed')
      if (startNow) {
        await this.reservePlacement(q, inserted, input.nodeId)
        await this.enqueueJob(q, 'workspace.start', workspaceId, { workspaceId })
      }
      await this.emitPhase(q, inserted, { reason: 'created' })
      return workspaceId
    })
    return this.get(ownerId, id)
  }

  private async reservePlacement(q: Queryable, row: WorkspaceRow, nodeId?: string): Promise<string> {
    const existing = await q.query(
      "SELECT id FROM placements WHERE workspace_id = $1 AND state IN ('reserved','active')",
      [row.id],
    )
    if (existing.rows.length) return String((existing.rows[0] as { id: string }).id)
    const need = RESOURCE_CLASSES[row.class] ?? RESOURCE_CLASSES.standard!
    const nodes = await q.query<NodeRow>(
      nodeId
        ? 'SELECT * FROM nodes WHERE id = $1 AND state = $2 FOR UPDATE'
        : 'SELECT * FROM nodes WHERE state = $1 AND pool = $2 ORDER BY last_heartbeat_at DESC NULLS LAST',
      nodeId ? [nodeId, 'ready'] : ['ready', row.pool],
    )
    let chosen: NodeRow | undefined
    let chosenAlloc: Allocation | undefined
    for (const node of nodes.rows) {
      const alloc = parseJson<Allocation>(node.allocatable)
      if (!alloc) continue
      if (alloc.vcpu >= need.vcpu && alloc.memMib >= need.memMib) {
        chosen = node
        chosenAlloc = alloc
        break
      }
    }
    if (!chosen || !chosenAlloc) throw problems.noCapacity(60)
    const next: Allocation = {
      ...chosenAlloc,
      vcpu: chosenAlloc.vcpu - need.vcpu,
      memMib: chosenAlloc.memMib - need.memMib,
      diskGib: (chosenAlloc.diskGib ?? 0) - need.diskGib,
    }
    await q.query('UPDATE nodes SET allocatable = $2 WHERE id = $1', [chosen.id, JSON.stringify(next)])
    const placementId = uuidv7()
    await q.query(
      `INSERT INTO placements (id, workspace_id, node_id, epoch, state)
       VALUES ($1, $2, $3, $4, 'reserved')`,
      [placementId, row.id, chosen.id, Number(row.epoch) + 1],
    )
    await q.query('UPDATE workspaces SET epoch = epoch + 1 WHERE id = $1', [row.id])
    return placementId
  }

  private async releasePlacement(q: Queryable, workspaceId: string): Promise<void> {
    const placement = await q
      .query<{ id: string; node_id: string; state: string }>(
        "SELECT id, node_id, state FROM placements WHERE workspace_id = $1 AND state IN ('reserved','active') FOR UPDATE",
        [workspaceId],
      )
      .then((r) => r.rows[0])
    if (!placement) return
    const ws = await q.query('SELECT class FROM workspaces WHERE id = $1', [workspaceId]).then((r) => r.rows[0] as { class: string } | undefined)
    const need = RESOURCE_CLASSES[ws?.class ?? 'standard'] ?? RESOURCE_CLASSES.standard!
    const node = await q.query<{ allocatable: unknown }>('SELECT allocatable FROM nodes WHERE id = $1 FOR UPDATE', [placement.node_id]).then((r) => r.rows[0])
    const alloc = parseJson<Allocation>(node?.allocatable)
    if (alloc) {
      const next: Allocation = {
        ...alloc,
        vcpu: alloc.vcpu + need.vcpu,
        memMib: alloc.memMib + need.memMib,
        diskGib: (alloc.diskGib ?? 0) + need.diskGib,
      }
      await q.query('UPDATE nodes SET allocatable = $2 WHERE id = $1', [placement.node_id, JSON.stringify(next)])
    }
    await q.query("UPDATE placements SET state = 'released', released_at = now() WHERE id = $1", [placement.id])
  }

  private async enqueueJob(q: Queryable, kind: string, subjectId: string, payload: Record<string, unknown>): Promise<string> {
    const id = uuidv7()
    await q.query('INSERT INTO jobs (id, kind, subject_id, payload) VALUES ($1, $2, $3, $4)', [
      id,
      kind,
      subjectId,
      JSON.stringify(payload),
    ])
    return id
  }

  async list(
    ownerId: string,
    opts: { cursor?: string; limit?: number; phase?: string; pool?: string } = {},
  ): Promise<{ items: WorkspaceDto[]; nextCursor?: string }> {
    const limit = clampLimit(opts.limit)
    const params: unknown[] = [ownerId]
    const conditions = ['owner_id = $1', 'deleted_at IS NULL']
    if (opts.phase) {
      params.push(opts.phase)
      conditions.push(`phase = $${params.length}`)
    }
    if (opts.pool) {
      params.push(opts.pool)
      conditions.push(`pool = $${params.length}`)
    }
    if (opts.cursor) {
      const cursor = decodeCursor(opts.cursor)
      params.push(cursor.createdAt, cursor.id)
      conditions.push(`(created_at > $${params.length - 1} OR (created_at = $${params.length - 1} AND id > $${params.length}))`)
    }
    params.push(limit + 1)
    const rows = await this.db.many<WorkspaceRow>(
      `SELECT * FROM workspaces WHERE ${conditions.join(' AND ')}
       ORDER BY created_at ASC, id ASC LIMIT $${params.length}`,
      params,
    )
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map(toWorkspaceDto),
      nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: String(toIso(last.created_at)), id: last.id }) : undefined,
    }
  }

  async getRow(ownerId: string, id: string): Promise<WorkspaceRow> {
    const row = await this.db.one<WorkspaceRow>('SELECT * FROM workspaces WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL', [id, ownerId])
    if (!row) throw problems.notFound('Workspace')
    return row
  }

  async get(ownerId: string, id: string): Promise<WorkspaceDto> {
    return toWorkspaceDto(await this.getRow(ownerId, id))
  }

  async getById(id: string): Promise<WorkspaceRow | undefined> {
    return this.db.one<WorkspaceRow>('SELECT * FROM workspaces WHERE id = $1', [id])
  }

  async patch(
    ownerId: string,
    id: string,
    input: { name?: string; class?: string; wakePolicy?: WakePolicy; idlePolicy?: unknown },
    ifMatch?: string,
  ): Promise<WorkspaceDto> {
    const row = await this.getRow(ownerId, id)
    checkEtag(row, ifMatch)
    if (input.class && !RESOURCE_CLASSES[input.class]) {
      throw problems.validation([{ path: 'class', message: 'unknown resource class' }])
    }
    await this.db.tx(async (q) => {
      await q.query(
        `UPDATE workspaces SET
           name = COALESCE($2, name),
           class = COALESCE($3, class),
           wake_policy = COALESCE($4, wake_policy),
           updated_at = now()
         WHERE id = $1`,
        [id, input.name ?? null, input.class ?? null, input.wakePolicy ?? null],
      )
      await this.appendEvent(q, id, 'workspace.updated', { fields: Object.keys(input) })
    })
    return this.get(ownerId, id)
  }

  async remove(ownerId: string, id: string, ifMatch?: string): Promise<void> {
    const row = await this.getRow(ownerId, id)
    checkEtag(row, ifMatch)
    await this.db.tx(async (q) => {
      await q.query(
        "UPDATE workspaces SET desired_state = 'deleted', deleted_at = now(), updated_at = now() WHERE id = $1",
        [id],
      )
      await this.releasePlacement(q, id)
      await this.appendEvent(q, id, 'workspace.deleted', {})
      await emitEvent(q, this.bus, {
        aggregate: 'workspace',
        type: 'workspace.deleted',
        subjectId: id,
        payload: { workspaceId: id, ownerId },
      })
    })
  }

  async action(ownerId: string, id: string, action: WorkspaceAction, ifMatch?: string): Promise<WorkspaceDto> {
    const row = await this.getRow(ownerId, id)
    checkEtag(row, ifMatch)
    const plan = planAction(action, { phase: row.phase, desiredState: row.desired_state, wakePolicy: row.wake_policy })
    if (!plan) throw problems.conflict(`Action '${action}' is not valid while the workspace is ${row.phase}`)
    await this.db.tx(async (q) => {
      if (plan.reservePlacement) await this.reservePlacement(q, row)
      if (plan.releasePlacement) await this.releasePlacement(q, id)
      await q.query(
        'UPDATE workspaces SET desired_state = $2, wake_policy = $3, phase = $4, failure = NULL, last_active_at = now(), updated_at = now() WHERE id = $1',
        [id, plan.desiredState, plan.wakePolicy, plan.phase],
      )
      const updated = await q.query<WorkspaceRow>('SELECT * FROM workspaces WHERE id = $1', [id]).then((r) => r.rows[0]!)
      await this.emitPhase(q, updated, { action })
      if (plan.job) await this.enqueueJob(q, plan.job, id, { workspaceId: id })
    })
    return this.get(ownerId, id)
  }

  async events(ownerId: string, id: string, opts: { cursor?: string; limit?: number } = {}): Promise<{ items: Array<Record<string, unknown>>; nextCursor?: string }> {
    await this.getRow(ownerId, id)
    const limit = clampLimit(opts.limit)
    const after = opts.cursor ? Number(opts.cursor) : 0
    if (Number.isNaN(after)) throw problems.validation([{ path: 'cursor', message: 'cursor must be numeric' }])
    const rows = await this.db.many<{ id: string | number; at: Date | string; kind: string; detail: unknown }>(
      'SELECT id, at, kind, detail FROM workspace_events WHERE workspace_id = $1 AND id > $2 ORDER BY id ASC LIMIT $3',
      [id, after, limit + 1],
    )
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map((r) => ({ id: Number(r.id), at: toIso(r.at), kind: r.kind, detail: parseJson(r.detail) ?? {} })),
      nextCursor: rows.length > limit && last ? String(last.id) : undefined,
    }
  }

  async createSocketTicket(ownerId: string, id: string): Promise<{ ticket: string; expiresAt: string; url: string }> {
    await this.getRow(ownerId, id)
    const ticket = randomToken(24)
    const expiresAt = new Date(Date.now() + 30_000)
    await this.db.query(
      'INSERT INTO socket_tickets (id, workspace_id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [uuidv7(), id, ownerId, sha256Hex(ticket), expiresAt],
    )
    return {
      ticket,
      expiresAt: expiresAt.toISOString(),
      url: `wss://gw.${this.config.appDomain}/v1/workspaces/${id}/socket?ticket=${ticket}`,
    }
  }

  async consumeSocketTicket(workspaceId: string, ticket: string): Promise<string> {
    const row = await this.db.one<{ user_id: string }>(
      `UPDATE socket_tickets SET used_at = now()
       WHERE token_hash = $2 AND workspace_id = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING user_id`,
      [workspaceId, sha256Hex(ticket)],
    )
    if (!row) throw problems.authRequired('Invalid or expired socket ticket')
    return row.user_id
  }

  async runStartJob(workspaceId: string): Promise<void> {
    const row = await this.getById(workspaceId)
    if (!row || row.desired_state !== 'running' || row.deleted_at) return
    if (row.phase === 'Running' || row.phase === 'Idle') return
    if (row.phase === 'Creating') {
      await this.setPhase(workspaceId, 'Initialising')
      await this.setPhase(workspaceId, 'InstallingDependencies')
      await this.setPhase(workspaceId, 'Running')
    } else {
      await this.setPhase(workspaceId, 'Running')
    }
    await this.db.query("UPDATE placements SET state = 'active' WHERE workspace_id = $1 AND state = 'reserved'", [workspaceId])
  }

  async runSuspendJob(workspaceId: string): Promise<void> {
    const row = await this.getById(workspaceId)
    if (!row) return
    if (row.desired_state !== 'suspended') return
    await this.db.tx(async (q) => {
      await this.releasePlacement(q, workspaceId)
      await q.query("UPDATE workspaces SET phase = 'Suspended', updated_at = now() WHERE id = $1", [workspaceId])
      const updated = await q.query<WorkspaceRow>('SELECT * FROM workspaces WHERE id = $1', [workspaceId]).then((r) => r.rows[0]!)
      await this.emitPhase(q, updated, { reason: 'suspended' })
    })
  }

  private async setPhase(workspaceId: string, phase: Phase): Promise<void> {
    await this.db.tx(async (q) => {
      await q.query('UPDATE workspaces SET phase = $2, updated_at = now(), last_active_at = now() WHERE id = $1', [workspaceId, phase])
      const updated = await q.query<WorkspaceRow>('SELECT * FROM workspaces WHERE id = $1', [workspaceId]).then((r) => r.rows[0]!)
      await this.emitPhase(q, updated)
    })
  }
}
