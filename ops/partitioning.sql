-- Production-only: convert append-only tables to monthly partitions (TAS §9.1).
-- Apply after migrations/0001_init.sql, during a maintenance window.
--
-- A partitioned table's primary key must include the partition key, so the
-- legacy single-column primary keys are replaced. Repeat this pattern for
-- agent_events, usage_events (partition by period_start) and audit_events.
--
-- Create future partitions ahead of time (cron or pg_partman).

BEGIN;

ALTER TABLE workspace_events RENAME TO workspace_events_legacy;

CREATE TABLE workspace_events (
  id bigserial,
  workspace_id uuid NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);

CREATE TABLE workspace_events_2026_12 PARTITION OF workspace_events
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
CREATE TABLE workspace_events_2027_01 PARTITION OF workspace_events
  FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');

INSERT INTO workspace_events (id, workspace_id, at, kind, detail)
  SELECT id, workspace_id, at, kind, detail FROM workspace_events_legacy;

CREATE INDEX workspace_events_ws ON workspace_events (workspace_id, id);

DROP TABLE workspace_events_legacy;

COMMIT;
