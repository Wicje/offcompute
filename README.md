# offcompute

Zut control-plane backend. Built from `Zut PRD v1.0` and `Zut Technical Architecture
Specification v0.1` in `/home/zk3/Zut`.

Zut is a portable, compute-integrated development environment. This repository implements the
control plane (`api`, `worker`) as one TypeScript modular monolith with enforced module
boundaries, plus the Store's file/revision API. It never executes user code: execution belongs
to `zut-node`/`zutd` on the execution plane.

## Stack

- Node.js 22+, TypeScript (strict), ESM
- Fastify 5 (HTTP, cookies, CORS)
- PostgreSQL 16 (schema in `migrations/`)
- Zod for request validation
- `node:test` + `tsx` for tests
- In-memory Postgres (`pg-mem`) for tests and for `npm run dev` without a database

## Layout

```
src/
  app.ts                 runtime wiring (services, plugins, routes)
  index.ts               api entrypoint
  worker.ts              worker entrypoint
  worker-loop.ts         job polling loop
  config.ts              env parsing
  lib/                   ids, crypto, errors, http, pagination
  db/                    pool wrapper, migration runner, dev memory db
  platform/              outbox events, hash-chained audit log
  modules/
    identity/            users, devices, sessions, refresh rotation
    workspaces/          desired-state/phase machine, lifecycle actions, placements
    store/               content-addressed files, revision log, conflicts
    nodes/               enrolment, registration, revocation
    jobs/                durable job queue and workspace saga runner
    metering/            usage ingest, idempotency, rollups, entitlements
    agents/              agent registry, sessions, provider credentials
    integrations/        connectors, OAuth connections, env secrets
migrations/
  0001_init.sql          portable MVP schema (TAS §9.2 subset)
  production/            RLS + hardening, applied only to real Postgres
test/                    unit and API integration tests
```

## Quick start

Without any database (in-memory Postgres, data lost on exit, inline worker):

```bash
npm install
npm run dev
```

With PostgreSQL:

```bash
docker compose up -d postgres
cp .env.example .env
npm run migrate
npm run dev
```

Then in another shell, for background job processing:

```bash
npm run worker
```

Health and status:

```bash
curl localhost:8080/healthz
curl localhost:8080/v1/status
```

## API surface

All routes are under `/v1`, JSON, authenticated with `Authorization: Bearer <access token>`
or the `zut_at` httpOnly cookie. Errors use RFC 9457 problem details with a `code` field.

| Area | Routes |
| --- | --- |
| Identity | `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /me`, `GET /sessions`, `DELETE /sessions/:id`, `DELETE /account` |
| Workspaces | `GET /resource-classes`, `POST/GET /workspaces`, `GET/PATCH/DELETE /workspaces/:id`, `POST /workspaces/:id/{start,suspend,stop,restore,reprovision}`, `GET /workspaces/:id/events`, `GET /workspaces/:id/events/stream` (SSE), `POST /workspaces/:id/socket-tickets` |
| Store | `GET /workspaces/:id/files`, `GET/PUT/DELETE /workspaces/:id/files/content`, `POST /workspaces/:id/files/rename`, `GET /workspaces/:id/search`, `GET /workspaces/:id/conflicts`, `POST /workspaces/:id/conflicts/:cid/resolve` |
| Nodes | `POST /nodes/enrollments`, `POST /nodes/register`, `GET /nodes`, `GET/DELETE /nodes/:id` |
| Jobs | `GET/POST /workspaces/:id/jobs`, `GET/DELETE /workspaces/:id/jobs/:jid` |
| Metering | `POST /usage/events`, `GET /usage`, `GET /workspaces/:id/usage`, `GET /entitlements` |
| Agents | `GET /agent-registry`, `GET/POST /workspaces/:id/agent-sessions`, `POST /agent-sessions/:sid/messages`, `POST /agent-sessions/:sid/cancel`, `GET /agent-sessions/:sid/changes`, `POST /agent-sessions/:sid/changes/:decision`, `PUT /workspaces/:id/agent-policies/:agent`, `GET/POST /provider-credentials`, `DELETE /provider-credentials/:id` |
| Integrations | `GET /connectors`, `POST /connections:begin`, `GET /connections/callback`, `GET /connections`, `DELETE /connections/:id`, `PUT /connections/:id/grants/:workspaceId`, `GET/PUT/DELETE /workspaces/:id/env` |

## What is implemented

- **Identity**: password (scrypt) registration and login, short-lived HMAC access tokens,
  rotating refresh tokens with reuse detection and session-family revocation, one session per
  device, session listing/revocation, soft account deletion.
- **Workspaces**: desired-state/observed-phase model, ETag/If-Match optimistic concurrency,
  resource classes, quota enforcement from plan entitlements, placement reservation against
  node allocatable capacity, `E_NO_CAPACITY` with an ETA, cursor pagination, event log, SSE
  phase stream and single-use socket tickets.
- **Jobs/worker**: durable `jobs` table, conditional claim, retry up to three attempts, and the
  workspace start/suspend saga runner.
- **Store**: SHA-256 content-addressed blobs, per-workspace revision log, optimistic
  concurrency with recorded conflicts, historical reads by revision, rename, bounded search,
  and a blob-store interface (memory now, filesystem included).
- **Fleet**: node enrolment tokens (stored hashed), node registration, listing, revocation.
- **Metering**: idempotent usage ingest, daily rollups, grouped queries, entitlements.
- **Agents**: adapter registry, session metadata, message journal, provider (BYOK)
  credentials encrypted with AES-256-GCM.
- **Integrations**: connector registry, OAuth begin/callback, connection grants, encrypted
  workspace environment variables.
- **Audit**: hash-chained append-only audit events for identity actions.

## Security

- Every private `/v1` endpoint requires a bearer access token or the `zut_at` cookie.
  Public routes are limited to `/healthz`, `/v1/status`, `/v1/agent-registry`,
  `/v1/connectors` and the OAuth callback.
- Every resource lookup is scoped by `owner_id`; cross-tenant access returns `404` so the
  API does not reveal whether a resource exists.
- Access tokens are HMAC-signed with issuer, audience and type claims. Each request also
  checks the session row, so revoking a session invalidates its access token immediately.
- Refresh tokens rotate on use; reuse of an old token revokes the whole session.
- Cookie-authenticated unsafe requests require an `Origin` that exactly matches
  `CORS_ORIGINS`. CORS never reflects arbitrary origins, and `*` is ignored when credentials
  are enabled.
- Rate limiting is global and stricter on auth routes (`AUTH_RATE_LIMIT_MAX` per window).
- Helmet security headers, `cache-control: no-store`, request timeouts, a small default JSON
  body limit, and a separate file-upload limit.
- All request bodies are validated with Zod; store paths reject traversal, absolute paths,
  NUL and backslashes; SQL is parameterised; array-literal inputs are validated.
- Secrets and provider keys are encrypted with AES-256-GCM. Only metadata and fingerprints
  are returned; plaintext values are never sent back to clients.
- Socket tickets are single-use and expire after 30 seconds.
- Logs redact authorization headers, cookies, and password/API-key/content fields.

For an isolated proxy deployment: terminate TLS at a proxy you control, keep the API on a
private listener, set `TRUST_PROXY` to that proxy's IP/CIDR (never `true` on a public
listener), set `COOKIE_SECURE=true`, and pin `CORS_ORIGINS` to your exact frontend origins.

## Tests

```bash
npm test        # 38 tests: unit, API integration and security against in-memory Postgres
npm run typecheck
```

## Deviations and next steps

This is an MVP control plane, not the full TAS. Known gaps:

- Hash/token/ciphertext columns are `text` (hex/base64) instead of `bytea`, because `pg-mem`
  cannot round-trip `bytea`. Production hardening can migrate them.
- RLS and monthly partitioning are in `migrations/production/` and are not applied by the MVP
  migration runner.
- NATS is not wired yet: domain events are written to the `outbox_events` table and published
  in-process. The gateway/NodeHub mTLS tunnel, `zut-node`, `zutd`, sandbox isolation (gVisor),
  preview routing and the offline `sync/v1` protocol are execution-plane work for later
  phases.
- The colon-verb convention from the TAS is expressed as path segments (for example
  `/workspaces/:id/suspend`) because Fastify's router does not accept `:id:verb` paths.
- Idempotency-Key replay, passkeys/WebAuthn and real GitHub/OAuth providers are stubbed or
  deferred.
