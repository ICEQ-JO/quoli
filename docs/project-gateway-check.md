# Project gateway check (Phase 3/5, #160)

Reproducible disposable-local check that exercises the packaged project connection/capture/delivery path through a **real local PostgREST gateway** over HTTP. This is synthetic acceptance evidence only; it is not a hosted deployment or production proof.

## What it covers

`scripts/check-project-gateway.mjs`:

- creates only uniquely named disposable Docker resources (one network, one Postgres 15 container, one PostgREST container) with loopback-only ephemeral host port publishing for PostgREST;
- bootstraps a minimal synthetic auth schema (`auth.users`, `auth.uid()` reading `request.jwt.claims.sub`) and local roles; this is **not** full Supabase Auth;
- applies the real migrations:
  - `supabase/migrations/20261207090000_project_connections.sql`
  - `supabase/migrations/20261207100000_project_ingest.sql`
- through real gateway HTTP (PostgREST RPC): owner `project_create` + `project_setup_start` succeed; foreign owner and anon owner-RPC calls are denied;
- runs the actual copied release `project link` CLI against the loopback gateway with an explicit `QUOLI_PROJECT_SERVICE_URL` and synthetic public `apikey`; replay of the one-use setup code is rejected by the gateway;
- installs `project setup --delivery` with the actual copied CLI in an isolated synthetic Git checkout/HOME/QUOLI_HOME;
- pauses only the owned gateway container, invokes the real generated hook command with a synthetic Claude hook payload, verifies a queued stable UUID and redacted payload with fixed `claude-code` source;
- brings the owned gateway back online, runs actual `project flush`, verifies the acknowledged batch clears the queue and the corresponding SQL row exists exactly once with the same stable UUID;
- replays the identical batch through HTTP and verifies idempotent acknowledgement with no duplicate row;
- revokes the source as owner via gateway HTTP, verifies a new local admission is retained and direct ingest/flush fail with authorization block (no leaked credentials).

The script refuses unsafe resource-name overrides, never touches existing DB/container state, never reads existing user data or real captured history, executes only synthetic canaries, and cleans up only resources it created (on success/failure/signals). No `docker prune`.

## Prerequisites

- Linux shell environment with `node`, `git`, `docker` on PATH.
- Docker daemon access.
- Built release package present at `release/server/cli.mjs` (`pnpm pack:release`).
- No running process needs the disposable containers; the script publishes PostgREST on an ephemeral loopback port only.

## Invocation

```sh
pnpm pack:release
node scripts/check-project-gateway.mjs
```

Exit code is nonzero on missing prerequisites, unexpected HTTP/SQL/ack/persistence results, or cleanup/resource failures.

## Exact results (this run)

Run: 2026-12-07 (Linux container, Node v22.22.3, Docker 29.9.2).

Command:

```sh
node scripts/check-project-gateway.mjs
```

Observed output (nonsecret fields):

- gateway ready on loopback ephemeral port (local proxy exposes Supabase `/rest/v1/*` path to PostgREST)
- unsafe-override refusal and raw-secret canary self-tests passed
- project created / setup code minted via gateway (value not logged)
- foreign owner denied (500, P0002 `project not found`), anon owner RPC denied (401, 42501 privilege denied)
- project link via copied release ok
- replay rejected (500, P0002 already-used/invalid code)
- project setup --delivery ok / generated hook command found
- gateway paused (postgres still running), offline hook invocation completed
- offline event queued and flush failure recorded (network, not blocked)
- queued event verified (stable UUID, seq 1, agent `claude-code`, redacted payload)
- manual flush acked and cleared queue
- SQL row present exactly once with stable UUID
- identical replay acknowledged idempotently (no duplicate row)
- source revoked via gateway; revoked direct ingest denied (403, 28000); flush after revoke blocked (authorization), queue retained
- final JSON report: `"ok": true`
- cleanup verified (owned resources removed)

Pinned images:

- Postgres: `postgres:15-alpine` (local Postgres 15)
- PostgREST: `postgrest/postgrest:v12.2.12` (pinned)

## PostgREST contract notes (primary docs)

PostgREST configuration/JWT behavior used by this harness follows official docs:

- Configuration (`db-uri`, `db-anon-role`, `db-schemas`, `jwt-secret`, server port/env vars): https://docs.postgrest.org/en/v12/references/configuration.html
- Auth / JWT role claim and user impersonation (`role` claim, anon/authenticated role switching, `Authorization: Bearer`): https://docs.postgrest.org/en/v12/references/auth.html

The harness configures `PGRST_DB_URI` (authenticator role), `PGRST_DB_ANON_ROLE=anon`, `PGRST_DB_SCHEMAS=public`, and `PGRST_JWT_SECRET` (HS256, >=32 chars). Authenticated requests carry a synthetic JWT with `role=authenticated` and `sub=<synthetic owner uuid>`; anon requests carry no bearer token. This matches role switching; it is not a Supabase Auth stack.

The real client calls Supabase-style `/rest/v1/rpc/*` paths. The harness keeps that path contract by running a small loopback-only Node proxy that forwards `/rest/v1/*` to the PostgREST container (no new dependency, no external exposure).

## Limits / not verified

Coordinator validation on Node 24.16 reran the final committed harness, syntax and
Biome checks. The full copied-package HTTP grant/capture/offline/replay/revocation
flow passed, including verified cleanup. A separate deliberate failure after
Postgres creation exited nonzero without cleanup errors or retained run-labelled
resources. This is local PostgREST evidence with synthetic auth, not managed
Supabase Auth or real Claude runtime proof.

- **Synthetic JWT/auth schema, not full Supabase Auth.** The bootstrap creates only minimal `auth.users`/`auth.uid()` and local roles. It does not provide Supabase Auth API, sessions, refresh tokens, providers, RLS policies beyond what migrations define, Storage, Realtime, or managed Supabase behavior.
- **No hosted service/deploy.** Everything runs on disposable local containers and loopback HTTP.
- **Real Claude/session UI/read API still unverified.** The hook payload is synthetic; no real Claude Code runtime, no real user session, and no project read UI/API path is exercised.
- **No production PostgREST/Supabase hardening proof.** TLS, external network policy, rate limits, managed secrets, backups, observability, and multi-tenant operations are out of scope.
- **Postgres image is `15-alpine` (floating minor within 15).** PostgREST is pinned to `v12.2.12`.
- **New owner-read migration (#159) is intentionally out of scope** and not applied by this harness.

## Safety / diagnostics

- Resource names are generated per run; the script refuses override env vars that could target existing resources.
- Docker resources are labeled with the run id; cleanup deletes only resources whose run label matches this run (exact names are inspection only), verifies removal, and exits nonzero on cleanup failure.
- Output/report must not contain `qp_`/`qc_` credentials/codes or bearer JWTs; raw captured CLI/HTTP outputs are checked before safe diagnostic formatting.
- Privileged DB access (`docker exec psql`) is harness-only local inspection, not a production/self-host deployment path.
