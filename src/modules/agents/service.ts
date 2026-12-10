import type { Config } from '../../config.js'
import type { Database } from '../../db/database.js'
import { encryptSecret, sha256Hex } from '../../lib/crypto.js'
import { problems } from '../../lib/errors.js'
import { toIso } from '../../lib/http.js'
import { uuidv7 } from '../../lib/ids.js'

export interface AgentDefinition {
  id: string
  name: string
  protocol: 'acp' | 'zap'
  capabilities: string[]
  default?: boolean
}

export const AGENT_REGISTRY: AgentDefinition[] = [
  { id: 'opencode', name: 'OpenCode', protocol: 'acp', capabilities: ['chat', 'tools', 'file-edits', 'terminal'], default: true },
  { id: 'claude-code', name: 'Claude Code', protocol: 'acp', capabilities: ['chat', 'tools', 'file-edits'] },
  { id: 'codex', name: 'Codex', protocol: 'acp', capabilities: ['chat', 'tools', 'file-edits'] },
  { id: 'gemini-cli', name: 'Gemini CLI', protocol: 'zap', capabilities: ['chat', 'tools'] },
]

interface SessionRow {
  id: string
  workspace_id: string
  agent_id: string
  provider_credential_id: string | null
  model: string | null
  state: string
  native_session_id: string | null
  last_seq: string | number
  created_at: Date | string
  ended_at: Date | string | null
}

function toSessionDto(row: SessionRow): Record<string, unknown> {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    providerCredentialId: row.provider_credential_id ?? undefined,
    model: row.model ?? undefined,
    state: row.state,
    nativeSessionId: row.native_session_id ?? undefined,
    lastSeq: Number(row.last_seq),
    createdAt: toIso(row.created_at),
    endedAt: toIso(row.ended_at),
  }
}

export class AgentService {
  constructor(
    private readonly db: Database,
    private readonly config: Config,
  ) {}

  registry(): AgentDefinition[] {
    return AGENT_REGISTRY
  }

  private async assertWorkspace(ownerId: string, workspaceId: string): Promise<void> {
    const row = await this.db.one('SELECT 1 FROM workspaces WHERE id = $1 AND owner_id = $2', [workspaceId, ownerId])
    if (!row) throw problems.notFound('Workspace')
  }

  private async session(ownerId: string, sessionId: string): Promise<SessionRow> {
    const row = await this.db.one<SessionRow>(
      `SELECT s.* FROM agent_sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE s.id = $1 AND w.owner_id = $2`,
      [sessionId, ownerId],
    )
    if (!row) throw problems.notFound('Agent session')
    return row
  }

  async createSession(
    ownerId: string,
    workspaceId: string,
    input: { agentId: string; model?: string; providerCredentialId?: string },
  ): Promise<Record<string, unknown>> {
    await this.assertWorkspace(ownerId, workspaceId)
    if (!AGENT_REGISTRY.some((agent) => agent.id === input.agentId)) {
      throw problems.validation([{ path: 'agentId', message: 'unknown agent' }])
    }
    const id = uuidv7()
    const row = await this.db.one<SessionRow>(
      `INSERT INTO agent_sessions (id, workspace_id, agent_id, model, provider_credential_id, state)
       VALUES ($1, $2, $3, $4, $5, 'starting') RETURNING *`,
      [id, workspaceId, input.agentId, input.model ?? null, input.providerCredentialId ?? null],
    )
    return toSessionDto(row!)
  }

  async listSessions(ownerId: string, workspaceId: string): Promise<Array<Record<string, unknown>>> {
    await this.assertWorkspace(ownerId, workspaceId)
    const rows = await this.db.many<SessionRow>(
      'SELECT * FROM agent_sessions WHERE workspace_id = $1 ORDER BY created_at DESC',
      [workspaceId],
    )
    return rows.map(toSessionDto)
  }

  async cancelSession(ownerId: string, sessionId: string): Promise<void> {
    await this.session(ownerId, sessionId)
    await this.db.query("UPDATE agent_sessions SET state = 'ended', ended_at = now() WHERE id = $1", [sessionId])
  }

  async postMessage(ownerId: string, sessionId: string, content: string): Promise<{ accepted: boolean; seq: number }> {
    const session = await this.session(ownerId, sessionId)
    const seq = Number(session.last_seq) + 1
    await this.db.tx(async (q) => {
      await q.query(
        'INSERT INTO agent_events (session_id, seq, type, payload) VALUES ($1, $2, $3, $4)',
        [sessionId, seq, 'user.message', JSON.stringify({ content })],
      )
      await q.query('UPDATE agent_sessions SET last_seq = $2 WHERE id = $1', [sessionId, seq])
    })
    return { accepted: true, seq }
  }

  async changes(ownerId: string, sessionId: string): Promise<Array<Record<string, unknown>>> {
    await this.session(ownerId, sessionId)
    return []
  }

  async putPolicy(ownerId: string, workspaceId: string, agentId: string, policy: Record<string, unknown>): Promise<void> {
    await this.assertWorkspace(ownerId, workspaceId)
    const existing = await this.db.one('SELECT 1 FROM agent_policies WHERE workspace_id = $1 AND agent_id = $2', [
      workspaceId,
      agentId,
    ])
    if (existing) {
      await this.db.query('UPDATE agent_policies SET policy = $3, updated_at = now() WHERE workspace_id = $1 AND agent_id = $2', [
        workspaceId,
        agentId,
        JSON.stringify(policy),
      ])
    } else {
      await this.db.query('INSERT INTO agent_policies (workspace_id, agent_id, policy) VALUES ($1, $2, $3)', [
        workspaceId,
        agentId,
        JSON.stringify(policy),
      ])
    }
  }

  async createProviderCredential(
    ownerId: string,
    input: { provider: string; apiKey: string; label?: string },
  ): Promise<Record<string, unknown>> {
    const id = uuidv7()
    const fingerprint = sha256Hex(input.apiKey).slice(0, 16)
    const row = await this.db.one<{ created_at: Date | string; validated_at: Date | string | null }>(
      `INSERT INTO provider_credentials (id, owner_id, provider, label, ciphertext, dek_ref, fingerprint, validated_at)
       VALUES ($1, $2, $3, $4, $5, 'local-kms', $6, now()) RETURNING created_at, validated_at`,
      [id, ownerId, input.provider, input.label ?? null, encryptSecret(input.apiKey, this.config.accessTokenSecret), fingerprint],
    )
    return {
      id,
      provider: input.provider,
      label: input.label,
      fingerprint,
      validatedAt: toIso(row?.validated_at),
      createdAt: toIso(row?.created_at),
    }
  }

  async listProviderCredentials(ownerId: string): Promise<Array<Record<string, unknown>>> {
    const rows = await this.db.many<{
      id: string
      provider: string
      label: string | null
      fingerprint: string
      validated_at: Date | string | null
      last_used_at: Date | string | null
      revoked_at: Date | string | null
      created_at: Date | string
    }>(
      `SELECT id, provider, label, fingerprint, validated_at, last_used_at, revoked_at, created_at
       FROM provider_credentials WHERE owner_id = $1 ORDER BY created_at DESC`,
      [ownerId],
    )
    return rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      label: row.label ?? undefined,
      fingerprint: row.fingerprint,
      validatedAt: toIso(row.validated_at),
      lastUsedAt: toIso(row.last_used_at),
      revokedAt: toIso(row.revoked_at),
      createdAt: toIso(row.created_at),
    }))
  }

  async revokeProviderCredential(ownerId: string, id: string): Promise<void> {
    const result = await this.db.query(
      'UPDATE provider_credentials SET revoked_at = now() WHERE id = $1 AND owner_id = $2 AND revoked_at IS NULL',
      [id, ownerId],
    )
    if (result.rowCount === 0) throw problems.notFound('Provider credential')
  }
}
