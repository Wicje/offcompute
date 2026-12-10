import type { Config } from '../../config.js'
import type { Database } from '../../db/database.js'
import { decryptSecret, encryptSecret, randomToken, sha256Hex } from '../../lib/crypto.js'
import { problems } from '../../lib/errors.js'
import { toIso } from '../../lib/http.js'
import { uuidv7 } from '../../lib/ids.js'

export interface ConnectorDefinition {
  id: string
  name: string
  kind: 'oauth' | 'token'
  scopes: string[]
  priority: 'P0' | 'P1' | 'P2'
}

export const CONNECTORS: ConnectorDefinition[] = [
  { id: 'github', name: 'GitHub', kind: 'oauth', scopes: ['repo', 'workflow', 'read:user'], priority: 'P0' },
  { id: 'supabase', name: 'Supabase', kind: 'oauth', scopes: ['projects:read', 'database:write'], priority: 'P1' },
  { id: 'vercel', name: 'Vercel', kind: 'oauth', scopes: ['deployments:read', 'deployments:write'], priority: 'P1' },
]

interface ConnectionRow {
  id: string
  connector: string
  external_account: string
  state: string
  scopes: string[] | string
  expires_at: Date | string | null
  created_at: Date | string
}

function toConnectionDto(row: ConnectionRow): Record<string, unknown> {
  return {
    id: row.id,
    connector: row.connector,
    externalAccount: row.external_account,
    state: row.state,
    scopes: Array.isArray(row.scopes) ? row.scopes : String(row.scopes).replace(/[{}]/g, '').split(',').filter(Boolean),
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
  }
}

export class IntegrationService {
  private readonly pending = new Map<string, { ownerId: string; connector: string; createdAt: number }>()

  constructor(
    private readonly db: Database,
    private readonly config: Config,
  ) {}

  connectors(): ConnectorDefinition[] {
    return CONNECTORS
  }

  begin(ownerId: string, connectorId: string): { authorizationUrl: string; state: string } {
    const connector = CONNECTORS.find((c) => c.id === connectorId)
    if (!connector) throw problems.notFound('Connector')
    const state = randomToken(24)
    this.pending.set(state, { ownerId, connector: connector.id, createdAt: Date.now() })
    const url = new URL(`https://${connector.id}.example.com/oauth/authorize`)
    url.searchParams.set('client_id', `zut-${connector.id}`)
    url.searchParams.set('redirect_uri', `https://api.${this.config.appDomain}/v1/connections/callback`)
    url.searchParams.set('scope', connector.scopes.join(' '))
    url.searchParams.set('state', state)
    return { authorizationUrl: url.toString(), state }
  }

  async callback(input: { state: string; code: string; account?: string }): Promise<Record<string, unknown>> {
    const pending = this.pending.get(input.state)
    if (!pending) throw problems.authRequired('Unknown or expired OAuth state')
    this.pending.delete(input.state)
    const connector = CONNECTORS.find((c) => c.id === pending.connector)
    if (!connector) throw problems.notFound('Connector')
    const id = uuidv7()
    const externalAccount = input.account ?? `${connector.id}-${sha256Hex(input.code).slice(0, 8)}`
    await this.db.query(
      `INSERT INTO connections (id, owner_id, connector, external_account, state, scopes, token_ct, dek_ref, expires_at)
       VALUES ($1, $2, $3, $4, 'active', $5, $6, 'local-kms', $7)`,
      [
        id,
        pending.ownerId,
        connector.id,
        externalAccount,
        `{${connector.scopes.join(',')}}`,
        encryptSecret(input.code, this.config.accessTokenSecret),
        new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      ],
    )
    return this.get(pending.ownerId, id)
  }

  private async row(ownerId: string, id: string): Promise<ConnectionRow & { token_ct: string }> {
    const row = await this.db.one<ConnectionRow & { token_ct: string }>(
      'SELECT * FROM connections WHERE id = $1 AND owner_id = $2',
      [id, ownerId],
    )
    if (!row) throw problems.notFound('Connection')
    return row
  }

  async get(ownerId: string, id: string): Promise<Record<string, unknown>> {
    return toConnectionDto(await this.row(ownerId, id))
  }

  async list(ownerId: string): Promise<Array<Record<string, unknown>>> {
    const rows = await this.db.many<ConnectionRow>(
      "SELECT * FROM connections WHERE owner_id = $1 AND state <> 'revoked' ORDER BY created_at DESC",
      [ownerId],
    )
    return rows.map(toConnectionDto)
  }

  async revoke(ownerId: string, id: string): Promise<void> {
    const result = await this.db.query(
      "UPDATE connections SET state = 'revoked' WHERE id = $1 AND owner_id = $2 AND state <> 'revoked'",
      [id, ownerId],
    )
    if (result.rowCount === 0) throw problems.notFound('Connection')
  }

  async grant(ownerId: string, connectionId: string, workspaceId: string, scopes: string[]): Promise<void> {
    await this.row(ownerId, connectionId)
    const workspace = await this.db.one('SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2', [workspaceId, ownerId])
    if (!workspace) throw problems.notFound('Workspace')
    const existing = await this.db.one('SELECT 1 FROM connection_grants WHERE connection_id = $1 AND workspace_id = $2', [
      connectionId,
      workspaceId,
    ])
    const arrayLiteral = `{${scopes.join(',')}}`
    if (existing) {
      await this.db.query('UPDATE connection_grants SET scopes = $3 WHERE connection_id = $1 AND workspace_id = $2', [
        connectionId,
        workspaceId,
        arrayLiteral,
      ])
    } else {
      await this.db.query('INSERT INTO connection_grants (connection_id, workspace_id, scopes) VALUES ($1, $2, $3)', [
        connectionId,
        workspaceId,
        arrayLiteral,
      ])
    }
  }

  revealToken(ownerId: string, connectionId: string): Promise<string> {
    return this.row(ownerId, connectionId).then((row) => decryptSecret(row.token_ct, this.config.accessTokenSecret))
  }

  private async assertWorkspace(ownerId: string, workspaceId: string): Promise<void> {
    const row = await this.db.one('SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2', [workspaceId, ownerId])
    if (!row) throw problems.notFound('Workspace')
  }

  async listEnv(ownerId: string, workspaceId: string): Promise<Array<Record<string, unknown>>> {
    await this.assertWorkspace(ownerId, workspaceId)
    const rows = await this.db.many<{ name: string; kind: string; is_secret: boolean; scope: string[] | string; fingerprint: string; created_at: Date | string }>(
      'SELECT name, kind, is_secret, scope, fingerprint, created_at FROM secrets WHERE workspace_id = $1 ORDER BY name',
      [workspaceId],
    )
    return rows.map((row) => ({
      name: row.name,
      kind: row.kind,
      isSecret: row.is_secret,
      scope: Array.isArray(row.scope) ? row.scope : String(row.scope).replace(/[{}]/g, '').split(',').filter(Boolean),
      fingerprint: row.fingerprint,
      createdAt: toIso(row.created_at),
    }))
  }

  async putEnv(ownerId: string, workspaceId: string, key: string, input: { value: string; isSecret?: boolean }): Promise<Record<string, unknown>> {
    await this.assertWorkspace(ownerId, workspaceId)
    const fingerprint = sha256Hex(input.value).slice(0, 16)
    const ciphertext = encryptSecret(input.value, this.config.accessTokenSecret)
    const existing = await this.db.one<{ id: string }>('SELECT id FROM secrets WHERE workspace_id = $1 AND name = $2', [
      workspaceId,
      key,
    ])
    if (existing) {
      await this.db.query('UPDATE secrets SET ciphertext = $2, fingerprint = $3, is_secret = $4 WHERE id = $1', [
        existing.id,
        ciphertext,
        fingerprint,
        input.isSecret !== false,
      ])
    } else {
      await this.db.query(
        `INSERT INTO secrets (id, owner_id, workspace_id, name, kind, is_secret, ciphertext, dek_ref, fingerprint)
         VALUES ($1, $2, $3, $4, 'env', $5, $6, 'local-kms', $7)`,
        [uuidv7(), ownerId, workspaceId, key, input.isSecret !== false, ciphertext, fingerprint],
      )
    }
    return { name: key, isSecret: input.isSecret !== false, fingerprint }
  }

  async deleteEnv(ownerId: string, workspaceId: string, key: string): Promise<void> {
    await this.assertWorkspace(ownerId, workspaceId)
    const result = await this.db.query('DELETE FROM secrets WHERE workspace_id = $1 AND name = $2', [workspaceId, key])
    if (result.rowCount === 0) throw problems.notFound('Environment variable')
  }
}
