# Project gateway check (Phase 1.5/3/5, #160, #170)

Reproducible disposable-local check that exercises the packaged project connection/capture/delivery path, and owner session-read/review-state RPCs, through a **real local PostgREST gateway** over HTTP. This is synthetic acceptance evidence only; it is not a hosted deployment or production proof.

## What it covers

`scripts/check-project-gateway.mjs`:

- creates only uniquely named disposable Docker resources (one network, one Postgres 15 container, one PostgREST container) with loopback-only ephemeral host port publishing for PostgREST;
- bootstraps a minimal synthetic auth schema (`auth.users`, `auth.uid()` reading `request.jwt.claims.sub`) and local roles; this is **not** full Supabase Auth;
- applies the real migrations:
  - `supabase/migrations/20261207090000_project_connections.sql`
  - `supabase/migrations/20261207100000_project_ingest.sql`
  - `supabase/migrations/20261207110000_project_evidence_read.sql`
  - `supabase/migrations/20261207120000_project_sessions.sql` (inside `psql --single-transaction`; the migration's first `LOCK TABLE public.project_events IN SHARE ROW EXCLUSIVE MODE` fails outside an explicit transaction by design)
  - `supabase/migrations/20261207130000_project_review_state.sql`
- through real gateway HTTP (PostgREST RPC): owner `project_create` + `project_setup_start` succeed; foreign owner and anon owner-RPC calls are denied;
- runs the actual copied release `project link` CLI against the loopback gateway with an explicit `QUOLI_PROJECT_SERVICE_URL` and synthetic public `apikey`; replay of the one-use setup code is rejected by the gateway;
- installs `project setup --delivery` with the actual copied CLI in an isolated synthetic Git checkout/HOME/QUOLI_HOME;
- pauses only the owned gateway container, invokes the real generated hook command with a synthetic Claude hook payload, verifies a queued stable UUID and redacted payload with fixed `claude-code` source;
- brings the owned gateway back online, runs actual `project flush`, verifies the acknowledged batch clears the queue and the corresponding SQL row exists exactly once with the same stable UUID;
- replays the identical batch through HTTP and verifies idempotent acknowledgement with no duplicate row;
- revokes the source as owner via gateway HTTP, verifies a new local admission is retained and direct ingest/flush fail with authorization block (no leaked credentials);
- verifies owner HTTP reads after packaged admission/flush: `project_read_events`, `project_list_sessions`, and `project_read_session_events` return exact namespaced identity and recorded/received/stored-redacted evidence for the revoked source's session (revoked history stays readable);
- denies foreign owner and anonymous callers for read/review RPCs and direct table access with asserted HTTP status + SQLSTATE (`project not found`/`P0002` for foreign owner, `401`/`42501` for anon RPCs, `401`/`42501` for anon direct table reads, `403`/`42501` for authenticated direct table reads);
- exercises a real HTTP review-state roundtrip (`get` -> `finish` -> `get` -> stale `finish` -> `undo` -> `finish`) and asserts version/revision contracts, stale-state rejection (`40001`), new accepted evidence invalidation, and idempotent replay not dirtying review;
- exercises bounded cursor traversal with synthetic HTTP fixtures: session list (`p_limit=1`, two sessions, two pages + terminal null cursor) and session events (`p_limit=2`, three events, two pages + terminal null cursor), asserting exact IDs/counts/cursors.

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

Run: 2026-12-08 (Linux, Node v24.16.0, Docker 29.9.2). Commands run with `/home/iceq/.nvm/versions/node/v24.16.0/bin/node` on `PATH`.

Commands:

```sh
pnpm pack:release
node scripts/check-project-gateway.mjs
QUOLI_GWCHECK_FAIL_AFTER=start-postgres node scripts/check-project-gateway.mjs
```

Observed (nonsecret):

- `pnpm pack:release` exited 0 (release built).
- Full harness exited 0 and printed cleanup verified.
- Gateway ready on loopback ephemeral port (proxy exposes Supabase `/rest/v1/*` to PostgREST; harness RPC assertions use direct PostgREST HTTP).
- Unsafe-override refusal and raw-secret canary self-tests passed.
- Project created / setup code minted via gateway (value not logged).
- Foreign owner denied (500, P0002 `project not found`), anon owner RPC denied (401, 42501 privilege denied).
- `project link` via copied release ok; replay rejected (500, P0002).
- `project setup --delivery` ok; generated hook command found.
- Gateway paused (postgres still running), offline hook invocation completed; queued event verified (stable UUID, seq 1, agent `claude-code`, redacted payload).
- Manual flush acked and cleared queue; SQL row present exactly once with stable UUID; identical replay acknowledged idempotently (no duplicate row).
- Source revoked via gateway; revoked direct ingest denied (403, 28000); post-revoke flush blocked (authorization), queue retained; original source row count remained 1.
- Owner raw/session-list/scoped-session reads returned exact namespaced identity and recorded/received/stored-redacted evidence after packaged admission/flush, including revoked-source history.
- Foreign/anon read+review RPCs denied with exact status/SQLSTATE (500/P0002, 401/42501). Direct table reads denied (anon 401/42501, authenticated 403/42501).
- Session-list cursor traversal: 2 pages + terminal null cursor (limit 1, 2 sessions). Session-event cursor traversal: 2 pages + terminal null cursor (limit 2, 3 events). Exact IDs/counts/cursors asserted.
- Review roundtrip over HTTP: get/finish/get/stale-finish/undo/finish/get passed. Stale mutation was rejected (HTTP connection dropped by PostgREST on SQLSTATE 40001 in this local gateway; SQL contract confirmed `stale review state` / 40001 and no state mutation). New accepted evidence invalidated review; idempotent replay did not dirty reviewed state.
- Final JSON report: `"ok": true` with asserted counts/IDs/terminal-pagination flags; cleanup verified (owned resources removed).
- Deliberate `QUOLI_GWCHECK_FAIL_AFTER=start-postgres` run exited nonzero (`deliberate fail-after:start-postgres`), no cleanup error/leftover lines, and no `quoli.gwcheck.run` Docker resources remained.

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

- **Synthetic JWT/auth schema, not full Supabase Auth.** The bootstrap creates only minimal `auth.users`/`auth.uid()` and local roles. It does not provide Supabase Auth API, sessions, refresh tokens, providers, RLS policies beyond what migrations define, Storage, Realtime, or managed Supabase behavior.
- **No hosted service/deploy.** Everything runs on disposable local containers and loopback HTTP.
- **Real Claude/session UI/read API still unverified.** The hook payload and HTTP-ingested events are synthetic; no real Claude Code runtime, no real user session, and no project read UI is exercised.
- **No production PostgREST/Supabase hardening proof.** TLS, external network policy, rate limits, managed secrets, backups, observability, and multi-tenant operations are out of scope.
- **Postgres image is `15-alpine` (floating minor within 15).** PostgREST is pinned to `v12.2.12`.
- **Cursor traversal is bounded/synthetic.** The harness proves keyset/cursor mechanics with small limits (1/2) and a few synthetic sessions/events; it does not prove large-volume paging, real concurrent mutation behavior, or browser-session refresh behavior.
- **Review-state evidence is synthetic.** Finish/undo/reopen behavior is verified through real HTTP RPCs against the disposable gateway, not through a hosted UI or real private sessions.
- **Stale-review HTTP shape is local-gateway evidence.** In this disposable PostgREST gateway the stale review finish returned a dropped HTTP connection while the SQL contract raised `stale review state` (40001) and left state unchanged; the harness asserts rejection/no-mutation via SQL in that case. Managed Supabase/PostgREST error-shape behavior is not claimed.

## Safety / diagnostics

- Resource names are generated per run; the script refuses override env vars that could target existing resources.
- Docker resources are labeled with the run id; cleanup deletes only resources whose run label matches this run (exact names are inspection only), verifies removal, and exits nonzero on cleanup failure.
- Output/report must not contain `qp_`/`qc_` credentials/codes or bearer JWTs; raw captured CLI/HTTP outputs are checked before safe diagnostic formatting.
- Privileged DB access (`docker exec psql`) is harness-only local inspection, not a production/self-host deployment path.
