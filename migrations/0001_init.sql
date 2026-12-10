-- offcompute / Zut control-plane schema (MVP subset of TAS v0.1 §9.2)
-- Portable dialect: runs on PostgreSQL 16+ and on pg-mem for tests.
-- Production-only hardening (RLS, monthly partitions, pgcrypto) lives in migrations/production/.

CREATE TABLE plans (
  id text PRIMARY KEY,
  entitlements jsonb NOT NULL
);

INSERT INTO plans (id, entitlements) VALUES
  ('free', '{"maxWorkspaces":2,"maxConcurrent":1,"maxStorageGib":5,"idleAfterSec":300,"suspendAfterSec":900}'),
  ('pro', '{"maxWorkspaces":20,"maxConcurrent":4,"maxStorageGib":100,"idleAfterSec":900,"suspendAfterSec":3600}'),
  ('team', '{"maxWorkspaces":100,"maxConcurrent":10,"maxStorageGib":500,"idleAfterSec":1800,"suspendAfterSec":14400}');

-- Identity ---------------------------------------------------------------

CREATE TABLE users (
  id uuid PRIMARY KEY,
  email text NOT NULL,
  display_name text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','deleting')),
  plan_id text NOT NULL DEFAULT 'free' REFERENCES plans(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE auth_credentials (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('passkey','password','oauth')),
  provider text,
  external_id text,
  secret_hash text,
  public_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  UNIQUE (provider, external_id)
);

CREATE TABLE devices (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  label text,
  platform text,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz
);

CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  device_id uuid NOT NULL REFERENCES devices(id),
  refresh_hash text NOT NULL,
  prev_refresh_hash text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
CREATE UNIQUE INDEX sessions_refresh_key ON sessions (refresh_hash);

-- Fleet ------------------------------------------------------------------

CREATE TABLE nodes (
  id uuid PRIMARY KEY,
  pool text NOT NULL CHECK (pool IN ('shared','dedicated','external')),
  owner_id uuid REFERENCES users(id),
  provider text,
  provider_ref text,
  region text NOT NULL,
  state text NOT NULL CHECK (state IN ('provisioning','ready','cordoned','draining','retired','unreachable','quarantined')),
  cert_fingerprint text,
  capacity jsonb NOT NULL,
  allocatable jsonb NOT NULL,
  version text,
  first_seen_ip inet,
  last_heartbeat_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE node_enrollments (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  pool text NOT NULL CHECK (pool IN ('dedicated','external')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  node_id uuid REFERENCES nodes(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Workspaces -------------------------------------------------------------

CREATE TABLE workspaces (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  org_id uuid,
  name text NOT NULL,
  slug text NOT NULL,
  region text NOT NULL,
  class text NOT NULL CHECK (class IN ('lite','standard','heavy','custom')),
  pool text NOT NULL CHECK (pool IN ('shared','dedicated','external')),
  desired_state text NOT NULL DEFAULT 'running' CHECK (desired_state IN ('running','suspended','archived','deleted')),
  phase text NOT NULL DEFAULT 'Creating',
  wake_policy text NOT NULL DEFAULT 'auto' CHECK (wake_policy IN ('auto','manual')),
  epoch bigint NOT NULL DEFAULT 0,
  head_rev bigint NOT NULL DEFAULT 0,
  profile jsonb,
  plan_hash text,
  failure jsonb,
  last_active_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (owner_id, slug)
);

CREATE TABLE placements (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  node_id uuid NOT NULL REFERENCES nodes(id),
  epoch bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('reserved','active','released','lost')),
  hot_volume boolean NOT NULL DEFAULT true,
  reserved_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  UNIQUE (workspace_id, epoch)
);

CREATE TABLE workspace_events (
  id bigserial,
  workspace_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (id)
);
CREATE INDEX workspace_events_ws ON workspace_events (workspace_id, id);

CREATE TABLE services (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  workspace_id uuid REFERENCES workspaces(id),
  pinned_rev bigint NOT NULL,
  class text NOT NULL,
  node_id uuid REFERENCES nodes(id),
  command text NOT NULL,
  env_secret_ids uuid[] NOT NULL DEFAULT '{}',
  desired_state text NOT NULL CHECK (desired_state IN ('running','stopped','deleted')),
  phase text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  kind text NOT NULL,
  subject_id uuid,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  attempt int NOT NULL DEFAULT 0,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_until timestamptz,
  payload jsonb NOT NULL,
  error jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready ON jobs (run_at);

-- Workspace Store --------------------------------------------------------

CREATE TABLE store_entries (
  workspace_id uuid NOT NULL,
  path text NOT NULL,
  rev_from bigint NOT NULL,
  rev_to bigint,
  kind text NOT NULL CHECK (kind IN ('file','symlink')),
  blob_hash text,
  size bigint,
  mode int,
  link_target text,
  chunks jsonb,
  device_id text NOT NULL,
  PRIMARY KEY (workspace_id, path, rev_from)
);
CREATE INDEX store_current ON store_entries (workspace_id, path);
CREATE INDEX store_delta ON store_entries (workspace_id, rev_from);

CREATE TABLE store_revisions (
  workspace_id uuid NOT NULL,
  rev bigint NOT NULL,
  device_id text NOT NULL,
  op_count int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, rev)
);

CREATE TABLE store_ops (
  workspace_id uuid NOT NULL,
  op_id text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, op_id)
);

CREATE TABLE store_blobs (
  workspace_id uuid NOT NULL,
  hash text NOT NULL,
  size bigint NOT NULL,
  object_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, hash)
);

CREATE TABLE store_conflicts (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  path text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('both_modified','both_created','modified_deleted','deleted_modified')),
  base_hash text,
  server_hash text,
  client_hash text,
  device_id text NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','resolved')),
  resolution text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE TABLE snapshots (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  tier text NOT NULL CHECK (tier IN ('G','R')),
  object_key text NOT NULL,
  size bigint NOT NULL,
  base_rev bigint,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Integrations, secrets, credentials -------------------------------------

CREATE TABLE connections (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  connector text NOT NULL,
  external_account text NOT NULL,
  state text NOT NULL CHECK (state IN ('active','needs_reauth','revoked')),
  scopes text[] NOT NULL,
  token_ct text NOT NULL,
  dek_ref text NOT NULL,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE connection_grants (
  connection_id uuid NOT NULL REFERENCES connections(id),
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  scopes text[] NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, workspace_id)
);

CREATE TABLE secrets (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  workspace_id uuid REFERENCES workspaces(id),
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('env','registry')),
  is_secret boolean NOT NULL DEFAULT true,
  scope text[] NOT NULL DEFAULT '{process}',
  ciphertext text NOT NULL,
  dek_ref text NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name)
);

CREATE TABLE provider_credentials (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id),
  provider text NOT NULL,
  label text,
  ciphertext text NOT NULL,
  dek_ref text NOT NULL,
  fingerprint text NOT NULL,
  validated_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Agents -----------------------------------------------------------------

CREATE TABLE agent_sessions (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  agent_id text NOT NULL,
  provider_credential_id uuid REFERENCES provider_credentials(id),
  model text,
  state text NOT NULL CHECK (state IN ('starting','active','waiting_permission','idle','dormant','ended','failed')),
  native_session_id text,
  last_seq bigint NOT NULL DEFAULT 0,
  baseline_checkpoint text,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);

CREATE TABLE agent_events (
  id bigserial,
  session_id uuid NOT NULL,
  seq bigint NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (session_id, seq)
);

CREATE TABLE agent_policies (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  agent_id text NOT NULL,
  policy jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, agent_id)
);

-- Metering and audit -----------------------------------------------------

CREATE TABLE usage_events (
  id uuid NOT NULL,
  owner_id uuid NOT NULL,
  workspace_id uuid,
  node_id uuid,
  kind text NOT NULL CHECK (kind IN ('cpu_seconds','mem_gib_seconds','alloc_seconds','net_bytes','storage_gib_hours','agent_tokens')),
  quantity numeric NOT NULL,
  class text,
  pool text,
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  idempotency_key text NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (idempotency_key, period_start)
);

CREATE TABLE usage_rollups (
  owner_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  day date NOT NULL,
  kind text NOT NULL,
  quantity numeric NOT NULL,
  PRIMARY KEY (owner_id, workspace_id, day, kind)
);

CREATE TABLE audit_events (
  id bigserial,
  at timestamptz NOT NULL DEFAULT now(),
  actor_id uuid,
  actor_kind text NOT NULL,
  action text NOT NULL,
  resource text NOT NULL,
  result text NOT NULL,
  ip_hash text,
  ua_hash text,
  detail jsonb,
  prev_hash text,
  hash text NOT NULL,
  PRIMARY KEY (id)
);

-- Platform plumbing ------------------------------------------------------

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  aggregate text NOT NULL,
  type text NOT NULL,
  subject_id uuid,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
CREATE INDEX outbox_pending ON outbox_events (created_at);

CREATE TABLE socket_tickets (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  user_id uuid NOT NULL REFERENCES users(id),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_keys (
  owner_id uuid NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  status int NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, key)
);
