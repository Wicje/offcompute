-- Production hardening. Not applied by the MVP migration runner in tests.
-- Requires PostgreSQL 16+ with pgcrypto available.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;

-- Row-level security as defence in depth (TAS §9.1). The API sets app.user_id
-- per transaction via set_config('app.user_id', $1, true).

ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspaces_owner ON workspaces
  USING (owner_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (owner_id = current_setting('app.user_id', true)::uuid);

ALTER TABLE connections ENABLE ROW LEVEL SECURITY;
CREATE POLICY connections_owner ON connections
  USING (owner_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (owner_id = current_setting('app.user_id', true)::uuid);

ALTER TABLE secrets ENABLE ROW LEVEL SECURITY;
CREATE POLICY secrets_owner ON secrets
  USING (owner_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (owner_id = current_setting('app.user_id', true)::uuid);

ALTER TABLE provider_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY provider_credentials_owner ON provider_credentials
  USING (owner_id = current_setting('app.user_id', true)::uuid)
  WITH CHECK (owner_id = current_setting('app.user_id', true)::uuid);

-- Monthly partitions for high-volume append-only tables (TAS §9.1).
-- The base tables from 0001 are converted to partitioned parents.
-- Apply during a maintenance window.

-- workspace_events, agent_events, usage_events, audit_events:
-- see ops/partitioning.sql for the rotation procedure.
