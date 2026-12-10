import type { Database, Queryable } from '../../db/database.js'
import { sha256Hex } from '../../lib/crypto.js'
import { problems } from '../../lib/errors.js'
import { uuidv7 } from '../../lib/ids.js'
import { emitEvent, type EventBus } from '../../platform/events.js'
import type { BlobStore } from './blob-store.js'

interface EntryRow {
  workspace_id: string
  path: string
  rev_from: string | number
  rev_to: string | number | null
  kind: 'file' | 'symlink'
  blob_hash: string | null
  size: string | number | null
  mode: number | null
  link_target: string | null
  device_id: string
}

interface BlobRow {
  hash: string
  size: string | number
  object_key: string
}

export interface StoredFile {
  path: string
  rev: number
  hash: string
  size: number
  kind: 'file' | 'symlink'
}

type ConflictKind = 'both_modified' | 'both_created' | 'modified_deleted' | 'deleted_modified'

const MAX_PATH_LENGTH = 1024

function assertPath(value: string | undefined, opts: { allowEmpty?: boolean } = {}): string {
  const path = value ?? ''
  if (!path && opts.allowEmpty) return ''
  if (!path) throw problems.validation([{ path: 'path', message: 'path is required' }])
  if (path.length > MAX_PATH_LENGTH) throw problems.validation([{ path: 'path', message: 'path is too long' }])
  if (path.includes('\0') || path.includes('\\')) {
    throw problems.validation([{ path: 'path', message: 'path contains an illegal character' }])
  }
  if (path.startsWith('/')) throw problems.validation([{ path: 'path', message: 'path must be relative' }])
  for (const segment of path.split('/')) {
    if (segment === '.' || segment === '..') {
      throw problems.validation([{ path: 'path', message: 'path traversal is not allowed' }])
    }
  }
  return path
}

export class StoreService {
  constructor(
    private readonly db: Database,
    private readonly blobs: BlobStore,
    private readonly bus?: EventBus,
  ) {}

  private async assertOwner(workspaceId: string, ownerId: string): Promise<void> {
    const row = await this.db.one('SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL', [
      workspaceId,
      ownerId,
    ])
    if (!row) throw problems.notFound('Workspace')
  }

  private async lockWorkspace(q: Queryable, ownerId: string, workspaceId: string): Promise<number> {
    const result = await q.query<{ head_rev: string | number }>(
      'UPDATE workspaces SET updated_at = updated_at WHERE id = $1 AND owner_id = $2 AND deleted_at IS NULL RETURNING head_rev',
      [workspaceId, ownerId],
    )
    const row = result.rows[0]
    if (!row) throw problems.notFound('Workspace')
    return Number(row.head_rev)
  }

  private async currentEntry(q: Queryable, workspaceId: string, path: string): Promise<EntryRow | undefined> {
    return q
      .query<EntryRow>('SELECT * FROM store_entries WHERE workspace_id = $1 AND path = $2 AND rev_to IS NULL LIMIT 1', [
        workspaceId,
        path,
      ])
      .then((r) => r.rows[0])
  }

  private async entryAtRev(q: Queryable, workspaceId: string, path: string, rev: number): Promise<EntryRow | undefined> {
    return q
      .query<EntryRow>(
        `SELECT * FROM store_entries
         WHERE workspace_id = $1 AND path = $2 AND rev_from <= $3 AND (rev_to IS NULL OR rev_to > $3)
         ORDER BY rev_from DESC LIMIT 1`,
        [workspaceId, path, rev],
      )
      .then((r) => r.rows[0])
  }

  private async recordConflict(
    q: Queryable,
    input: {
      workspaceId: string
      path: string
      kind: ConflictKind
      baseHash?: string
      serverHash?: string
      clientHash?: string
      deviceId: string
    },
  ): Promise<string> {
    const id = uuidv7()
    await q.query(
      `INSERT INTO store_conflicts (id, workspace_id, path, kind, base_hash, server_hash, client_hash, device_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        input.workspaceId,
        input.path,
        input.kind,
        input.baseHash ?? null,
        input.serverHash ?? null,
        input.clientHash ?? null,
        input.deviceId,
      ],
    )
    return id
  }

  private async bumpRevision(q: Queryable, workspaceId: string, rev: number, deviceId: string): Promise<void> {
    await q.query('INSERT INTO store_revisions (workspace_id, rev, device_id, op_count) VALUES ($1, $2, $3, 1)', [
      workspaceId,
      rev,
      deviceId,
    ])
    await q.query('UPDATE workspaces SET head_rev = $2, updated_at = now() WHERE id = $1', [workspaceId, rev])
    await emitEvent(q, this.bus, {
      aggregate: 'workspace',
      type: 'workspace.fs.rev',
      subjectId: workspaceId,
      payload: { workspaceId, rev },
    })
  }

  async list(
    ownerId: string,
    workspaceId: string,
    opts: { path?: string; rev?: number } = {},
  ): Promise<Array<{ path: string; kind: string; size: number; hash?: string; rev: number }>> {
    await this.assertOwner(workspaceId, ownerId)
    const listPath = assertPath(opts.path, { allowEmpty: true })
    const prefix = listPath && listPath !== '/' ? `${listPath.replace(/\/+$/, '')}/` : ''
    const params: unknown[] = [workspaceId, `${prefix}%`]
    let revClause = 'rev_to IS NULL'
    if (opts.rev !== undefined) {
      params.push(opts.rev)
      revClause = `rev_from <= $3 AND (rev_to IS NULL OR rev_to > $3)`
    }
    const rows = await this.db.many<EntryRow>(
      `SELECT * FROM store_entries WHERE workspace_id = $1 AND path LIKE $2 AND ${revClause} ORDER BY path ASC`,
      params,
    )
    return rows.map((row) => ({
      path: row.path,
      kind: row.kind,
      size: Number(row.size ?? 0),
      hash: row.blob_hash ?? undefined,
      rev: Number(row.rev_from),
    }))
  }

  async read(
    ownerId: string,
    workspaceId: string,
    path: string,
    rev?: number,
  ): Promise<{ content: Buffer; entry: StoredFile }> {
    assertPath(path)
    await this.assertOwner(workspaceId, ownerId)
    const entry =
      rev !== undefined
        ? await this.entryAtRev(this.db.pool, workspaceId, path, rev)
        : await this.currentEntry(this.db.pool, workspaceId, path)
    if (!entry || !entry.blob_hash) throw problems.notFound('File')
    const blob = await this.db.one<BlobRow>('SELECT * FROM store_blobs WHERE workspace_id = $1 AND hash = $2', [
      workspaceId,
      entry.blob_hash,
    ])
    if (!blob) throw problems.notFound('Blob')
    const content = await this.blobs.get(blob.object_key)
    return {
      content,
      entry: {
        path: entry.path,
        rev: Number(entry.rev_from),
        hash: entry.blob_hash,
        size: Number(entry.size ?? content.length),
        kind: entry.kind,
      },
    }
  }

  async write(
    ownerId: string,
    workspaceId: string,
    path: string,
    content: Buffer,
    opts: { baseHash?: string; deviceId?: string; force?: boolean } = {},
  ): Promise<{ file: StoredFile; created: boolean }> {
    assertPath(path)
    if (path.endsWith('/')) throw problems.validation([{ path: 'path', message: 'a file path is required' }])
    const hash = sha256Hex(content)
    return this.db.tx(async (q) => {
      const head = await this.lockWorkspace(q, ownerId, workspaceId)
      const current = await this.currentEntry(q, workspaceId, path)
      const currentHash = current?.blob_hash ?? undefined
      if (!opts.force && opts.baseHash !== undefined && currentHash !== opts.baseHash) {
        const kind: ConflictKind = !current ? 'modified_deleted' : 'both_modified'
        const conflictId = await this.recordConflict(q, {
          workspaceId,
          path,
          kind,
          baseHash: opts.baseHash,
          serverHash: currentHash,
          clientHash: hash,
          deviceId: opts.deviceId ?? 'web',
        })
        throw problems.conflict(`'${path}' changed on the server since your last revision`, {
          extra: { conflict: { id: conflictId, path, kind } },
        })
      }
      if (current && currentHash === hash) {
        return {
          file: { path, rev: Number(current.rev_from), hash, size: content.length, kind: current.kind },
          created: false,
        }
      }
      const rev = head + 1
      if (current) {
        await q.query('UPDATE store_entries SET rev_to = $3 WHERE workspace_id = $1 AND path = $2 AND rev_to IS NULL', [
          workspaceId,
          path,
          rev,
        ])
      }
      await q.query(
        `INSERT INTO store_entries (workspace_id, path, rev_from, rev_to, kind, blob_hash, size, mode, device_id)
         VALUES ($1, $2, $3, NULL, 'file', $4, $5, $6, $7)`,
        [workspaceId, path, rev, hash, content.length, 0o644, opts.deviceId ?? 'web'],
      )
      const existingBlob = await q.query('SELECT 1 FROM store_blobs WHERE workspace_id = $1 AND hash = $2', [
        workspaceId,
        hash,
      ])
      if (!existingBlob.rows.length) {
        const objectKey = await this.blobs.put(workspaceId, hash, content)
        await q.query('INSERT INTO store_blobs (workspace_id, hash, size, object_key) VALUES ($1, $2, $3, $4)', [
          workspaceId,
          hash,
          content.length,
          objectKey,
        ])
      }
      await this.bumpRevision(q, workspaceId, rev, opts.deviceId ?? 'web')
      return { file: { path, rev, hash, size: content.length, kind: 'file' as const }, created: !current }
    })
  }

  async remove(
    ownerId: string,
    workspaceId: string,
    path: string,
    opts: { baseHash?: string; deviceId?: string } = {},
  ): Promise<void> {
    assertPath(path)
    await this.db.tx(async (q) => {
      const head = await this.lockWorkspace(q, ownerId, workspaceId)
      const current = await this.currentEntry(q, workspaceId, path)
      if (!current) throw problems.notFound('File')
      if (opts.baseHash !== undefined && current.blob_hash !== opts.baseHash) {
        const conflictId = await this.recordConflict(q, {
          workspaceId,
          path,
          kind: 'both_modified',
          baseHash: opts.baseHash,
          serverHash: current.blob_hash ?? undefined,
          deviceId: opts.deviceId ?? 'web',
        })
        throw problems.conflict(`'${path}' changed on the server since your last revision`, {
          extra: { conflict: { id: conflictId, path, kind: 'both_modified' } },
        })
      }
      const rev = head + 1
      await q.query('UPDATE store_entries SET rev_to = $3 WHERE workspace_id = $1 AND path = $2 AND rev_to IS NULL', [
        workspaceId,
        path,
        rev,
      ])
      await this.bumpRevision(q, workspaceId, rev, opts.deviceId ?? 'web')
    })
  }

  async rename(
    ownerId: string,
    workspaceId: string,
    from: string,
    to: string,
    opts: { deviceId?: string } = {},
  ): Promise<StoredFile> {
    assertPath(from)
    assertPath(to)
    if (!from || !to) throw problems.validation([{ path: 'from', message: 'from and to are required' }])
    return this.db.tx(async (q) => {
      const head = await this.lockWorkspace(q, ownerId, workspaceId)
      const source = await this.currentEntry(q, workspaceId, from)
      if (!source || !source.blob_hash) throw problems.notFound('File')
      const target = await this.currentEntry(q, workspaceId, to)
      if (target) throw problems.conflict(`'${to}' already exists`)
      const rev = head + 1
      await q.query('UPDATE store_entries SET rev_to = $3 WHERE workspace_id = $1 AND path = $2 AND rev_to IS NULL', [
        workspaceId,
        from,
        rev,
      ])
      await q.query(
        `INSERT INTO store_entries (workspace_id, path, rev_from, rev_to, kind, blob_hash, size, mode, device_id)
         VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8)`,
        [workspaceId, to, rev, source.kind, source.blob_hash, source.size, source.mode, opts.deviceId ?? 'web'],
      )
      await this.bumpRevision(q, workspaceId, rev, opts.deviceId ?? 'web')
      return {
        path: to,
        rev,
        hash: source.blob_hash,
        size: Number(source.size ?? 0),
        kind: source.kind,
      }
    })
  }

  async search(    ownerId: string,
    workspaceId: string,
    query: string,
    opts: { path?: string; maxResults?: number } = {},
  ): Promise<{ query: string; matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }> {
    if (!query) throw problems.validation([{ path: 'q', message: 'q is required' }])
    await this.assertOwner(workspaceId, ownerId)
    const maxResults = Math.min(opts.maxResults ?? 100, 500)
    const searchPath = assertPath(opts.path, { allowEmpty: true })
    const prefix = searchPath && searchPath !== '/' ? `${searchPath.replace(/\/+$/, '')}/` : ''
    const entries = await this.db.many<EntryRow>(
      "SELECT * FROM store_entries WHERE workspace_id = $1 AND path LIKE $2 AND rev_to IS NULL AND kind = 'file' ORDER BY path LIMIT 500",
      [workspaceId, `${prefix}%`],
    )
    const needle = query.toLowerCase()
    const matches: Array<{ path: string; line: number; text: string }> = []
    let truncated = false
    for (const entry of entries) {
      if (!entry.blob_hash) continue
      const blob = await this.db.one<BlobRow>('SELECT * FROM store_blobs WHERE workspace_id = $1 AND hash = $2', [
        workspaceId,
        entry.blob_hash,
      ])
      if (!blob || Number(blob.size) > 1024 * 1024) continue
      const content = (await this.blobs.get(blob.object_key)).toString('utf8')
      const lines = content.split('\n')
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? ''
        if (line.toLowerCase().includes(needle)) {
          if (matches.length >= maxResults) {
            truncated = true
            break
          }
          matches.push({ path: entry.path, line: i + 1, text: line.slice(0, 400) })
        }
      }
      if (truncated) break
    }
    return { query, matches, truncated }
  }

  async listConflicts(ownerId: string, workspaceId: string): Promise<Array<Record<string, unknown>>> {
    await this.assertOwner(workspaceId, ownerId)
    const rows = await this.db.many<{
      id: string
      path: string
      kind: string
      base_hash: string | null
      server_hash: string | null
      client_hash: string | null
      device_id: string
      created_at: Date | string
    }>(
      "SELECT id, path, kind, base_hash, server_hash, client_hash, device_id, created_at FROM store_conflicts WHERE workspace_id = $1 AND state = 'open' ORDER BY created_at DESC",
      [workspaceId],
    )
    return rows.map((row) => ({
      id: row.id,
      path: row.path,
      kind: row.kind,
      baseHash: row.base_hash ?? undefined,
      serverHash: row.server_hash ?? undefined,
      clientHash: row.client_hash ?? undefined,
      deviceId: row.device_id,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    }))
  }

  async resolveConflict(ownerId: string, workspaceId: string, conflictId: string, resolution: string): Promise<void> {
    await this.assertOwner(workspaceId, ownerId)
    const result = await this.db.query(
      "UPDATE store_conflicts SET state = 'resolved', resolution = $3, resolved_at = now() WHERE id = $1 AND workspace_id = $2 AND state = 'open'",
      [conflictId, workspaceId, resolution],
    )
    if (result.rowCount === 0) throw problems.notFound('Conflict')
  }
}
