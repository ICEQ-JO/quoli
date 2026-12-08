# Project gateway check (Phase 1.5/3/5 + Phase 2/5 context, #160, #170, #182, #192)

Reproducible disposable-local check that exercises the packaged project connection/capture/delivery path, owner session-read/review-state RPCs, packaged `project context publish` manifest metadata flow, and source-text file admission/read RPCs through a **real local PostgREST gateway** over HTTP. This is synthetic acceptance evidence only; it is not a hosted deployment or production proof.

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
  - `supabase/migrations/20261207140000_project_context_manifest.sql`
  - `supabase/migrations/20261208100000_project_context_file_blobs.sql`
- through real gateway HTTP (PostgREST RPC): owner `project_create` + `project_setup_start` succeed; foreign owner and anon owner-RPC calls are denied;
- runs the actual copied release `project link` CLI against the loopback gateway with an explicit `QUOLI_PROJECT_SERVICE_URL` and synthetic public `apikey`; replay of the one-use setup code is rejected by the gateway;
- installs `project setup --delivery` with the actual copied CLI in an isolated synthetic Git checkout/HOME/QUOLI_HOME;
- pauses only the owned gateway container, invokes the real generated hook command with a synthetic Claude hook payload, verifies a queued stable UUID and redacted payload with fixed `claude-code` source;
- brings the owned gateway back online, runs actual `project flush`, verifies the acknowledged batch clears the queue and the corresponding SQL row exists exactly once with the same stable UUID;
- replays the identical batch through HTTP and verifies idempotent acknowledgement with no duplicate row;
- runs packaged `project context publish <repo>` through the real gateway against a synthetic dirty/untracked checkout: `.env.local` and `id_rsa` are present locally but omitted by sensitive-name handling before manifest persistence/upload; first publish commits at the gateway but the proxy drops the downstream HTTP response, so the packaged CLI reports pending/failure; SQL shows one committed `inventory_ready` revision; the retained pending row keeps the same sequence/time/manifest; after the persisted backoff window a public packaged retry acknowledges the same sequence/digest and no second revision is created;
- runs packaged `project context publish-file <repo> <path>` through the real gateway for one tiny synthetic eligible file (async CLI invocation, loopback gateway still serving): asserts exit 0/delivered with exact revision/digest/path, owner HTTP read returns exact content/hash/manifest identity, and SQL shows the expected manifest/file rows with no leaked secrets;
- verifies owner HTTP `project_context_read_manifest` returns expected source/revision/inventory_ready status and server digest; denies foreign owner (500/P0002), anon read RPC (401/42501), and anon/authenticated direct `project_context_revisions` table reads (401/403 + 42501/PGRST301);
- exercises real gateway source-text admission/read (`project_context_publish_file` / `project_context_read_file`): exact envelope/hash/revision/path provenance, synthetic secret redacted before stored/read response (canary never returned), literal backslash-000 and empty text round-trip, dropped-response commit then identical retry returns duplicate with one immutable row, conflicting content (including different received content that redacts to identical stored bytes) returns HTTP 409/PT409 with unchanged owner read, foreign/anon owner-read and anon/authenticated direct `project_context_file_blobs` table access denied with exact HTTP/SQLSTATE, invalid path/hash/digest rejected with no insert;
- revokes the source as owner via gateway HTTP, verifies a new local admission is retained and direct ingest/flush fail with authorization block (no leaked credentials);
- attempts packaged `project context publish` after revoke and asserts nonzero/auth failure with pending retained and no new context revision; verifies revoked source file publish is denied (403/28000) while retained owner file read still succeeds;
- verifies owner HTTP reads after packaged admission/flush: `project_read_events`, `project_list_sessions`, and `project_read_session_events` return exact namespaced identity and recorded/received/stored-redacted evidence for the revoked source's session (revoked history stays readable);
- denies foreign owner and anonymous callers for read/review RPCs and direct table access with asserted HTTP status + SQLSTATE (`project not found`/`P0002` for foreign owner, `401`/`42501` for anon RPCs, `401`/`42501` for anon direct table reads, `403`/`42501` for authenticated direct table reads);
- exercises a real HTTP review-state roundtrip (`get` -> `finish` -> `get` -> stale `finish` -> `undo` -> `finish`) and asserts version/revision contracts, stale-state rejection (409/PT409), new accepted evidence invalidation, and idempotent replay not dirtying review;
- exercises bounded cursor traversal with synthetic HTTP fixtures: session list (`p_limit=1`, two sessions, two pages + terminal null cursor) and session events (`p_limit=2`, three events, two pages + terminal null cursor), asserting exact IDs/counts/cursors.

All checks use synthetic files/IDs only. The harness asserts no `qp_`/`qc_`/JWT values in outputs and avoids comparing/printing whole credential-bearing bodies in assertion failures.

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

## Exact results (local synthetic run)

Run: 2026-12-08 (Linux, Node v24.16.0, Docker 29.9.2). Commands run with `/home/iceq/.nvm/versions/node/v24.16.0/bin/node` on `PATH`.

This #182 verification run is on branch `ICEQ-JO/saas-context-gateway` (from `origin/ICEQ-JO/saas-context-client-reviewed`). Earlier dependency-cherry-pick history noted in prior logs (`0ad1b2f` from `origin/ICEQ-JO/saas-review-conflicts`, review SQL/test/doc contract only) is not a change made by this run.

Commands:

```sh
pnpm pack:release
/home/iceq/.nvm/versions/node/v24.16.0/bin/node --check scripts/check-project-gateway.mjs
npx biome check scripts/check-project-gateway.mjs docs/project-gateway-check.md
/home/iceq/.nvm/versions/node/v24.16.0/bin/node scripts/check-project-gateway.mjs
QUOLI_GWCHECK_FAIL_AFTER=start-postgres /home/iceq/.nvm/versions/node/v24.16.0/bin/node scripts/check-project-gateway.mjs
```

Observed (nonsecret, this run):

- `node --check scripts/check-project-gateway.mjs` exited 0.
- `npx biome check scripts/check-project-gateway.mjs docs/project-gateway-check.md` exited 0.
- `pnpm pack:release` exited 0 (release built).
- Full harness exited 0 and printed cleanup verified (`gateway-check: cleanup verified (owned resources removed)`).
- Coordinator rerun initially hit a transient SQLite lock while inspecting the detached offline flush. The read-only inspection now uses a 500ms busy timeout and retries only SQLITE_BUSY/SQLITE_LOCKED within the existing 25s deadline, always closing its connection. The coordinator rerun passed the entire gateway matrix and cleanup. Error diagnostics retain the original failing phase.
- `QUOLI_GWCHECK_FAIL_AFTER=start-postgres ... node scripts/check-project-gateway.mjs` exited 1 with `deliberate fail-after:start-postgres`; no `quoli.gwcheck.run` Docker containers/networks remained after the run.
- Gateway ready on loopback proxy; unsafe-override/canary self-tests passed.
- Owner create/start over HTTP; foreign/anon owner RPC denials (500/P0002, 401/42501); copied-release `project link`; replay rejected (500/P0002); copied-release `project setup --delivery`.
- Paused-gateway hook capture; queued redacted event (stable UUID, seq 1, `claude-code`); manual flush ack/clear; SQL row present once; idempotent HTTP replay.
- Packaged `project context publish` (synthetic dirty/untracked checkout, `.env.local`/`id_rsa` present locally): first publish committed manifest at gateway but lost downstream HTTP response; CLI reported pending/failure; SQL showed one committed `inventory_ready` revision; pending row retained same sequence/time/manifest; retry waited for persisted `retry_at` (finite, within bounded cap) and observed one upstream HTTP ACK with `duplicate=true`, same revision/digest/sequence; no second SQL revision.
- Owner `project_context_read_manifest` returned expected source/revision/inventory_ready status and server digest. Manifest denials asserted: foreign 500/P0002, anon RPC 401/42501, anon direct table 401/42501, authenticated direct table 403/42501.
- Revoke + retained queue; revoked direct ingest denied (403/28000) and flush blocked (authorization) with row count still 1. Packaged context publish after revoke failed nonzero/auth-blocked with pending retained and no new context revision.
- Owner `project_read_events`/`project_list_sessions`/`project_read_session_events` returned exact namespaced identity and recorded/received/stored-redacted evidence after packaged admission/flush, including revoked-source history.
- Foreign/anon read+review RPCs denied with exact status/SQLSTATE (500/P0002, 401/42501). Direct table reads denied (anon 401/42501, authenticated 403/42501).
- Session-list cursor traversal (limit 1, 2 sessions) and session-event cursor traversal (limit 2, 3 events) passed with exact IDs/counts/cursors and terminal null cursors.
- Review roundtrip over real HTTP passed: get/finish/get; stale state finish rejected (409/PT409 `stale review state`); stale evidence finish rejected (409/PT409 `stale evidence revision`); stale undo rejected (409/PT409 `stale review state`); unchanged snapshot confirmed by HTTP get; undo/finish-again; new accepted evidence invalidated review; idempotent replay did not dirty reviewed state.
- Final JSON report: `"ok": true` with asserted counts/IDs/terminal-pagination/review flags; cleanup verified (owned resources removed).

#192 source-text gateway verification (2026-12-08, same local disposable harness, Node v24.16.0): after adding `project_context_file_blobs` migration + file publish/read/drop-retry/conflict/denial/revoked-read checks, `node --check` and `biome check` passed, full `node scripts/check-project-gateway.mjs` exited 0 with cleanup verified (`gateway-check: cleanup verified (owned resources removed)`). Deliberate `QUOLI_GWCHECK_FAIL_AFTER=start-postgres` exited 1 with `deliberate fail-after:start-postgres` and no `quoli.gwcheck.run` containers/networks remained. No managed Supabase Auth/deploy/real credentials were used.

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

Coordinator verification on Node 24.16 reran the integrated release pack, syntax,
Biome and full harness successfully. Actual pinned PostgREST returned HTTP 409 /
`PT409` for stale finish state, stale finish evidence and stale undo, and the HTTP
snapshot remained unchanged. Owner reads, cursor traversal, replay stability,
new-evidence invalidation and labelled-resource cleanup passed. This is a real
local HTTP contract check with synthetic identities, not managed Supabase Auth.
The coordinator also reran the final harness after restoring native `fetch` and
removing the extra transport workaround: the complete flow and cleanup passed.
The demonstrated cause was the application conflict code, not fetch keep-alive.

- **Synthetic JWT/auth schema, not full Supabase Auth.** The bootstrap creates only minimal `auth.users`/`auth.uid()` and local roles plus a local HS256 JWT secret. It does not provide Supabase Auth API, sessions, refresh tokens, providers, RLS policies beyond what migrations define, Storage, Realtime, managed key rotation, or managed Supabase behavior. PostgREST is local/pinned (`postgrest/postgrest:v12.2.12`) behind a loopback Node proxy for `/rest/v1/*` path parity; this is not hosted Supabase gateway/Auth deployment proof.
- **No hosted service/deploy.** Everything runs on disposable local containers and loopback HTTP.
- **Real Claude/session UI/read API still unverified.** The hook payload and HTTP-ingested events are synthetic; no real Claude Code runtime, no real user session, and no project read UI is exercised.
- **No production PostgREST/Supabase hardening proof.** TLS, external network policy, rate limits, managed secrets, backups, observability, and multi-tenant operations are out of scope.
- **Postgres image is `15-alpine` (floating minor within 15).** PostgREST is pinned to `v12.2.12`.
- **Cursor traversal is bounded/synthetic.** The harness proves keyset/cursor mechanics with small limits (1/2) and a few synthetic sessions/events; it does not prove large-volume paging, real concurrent mutation behavior, or browser-session refresh behavior.
- **Review-state evidence is synthetic.** Finish/undo/reopen behavior is verified through real HTTP RPCs against the disposable gateway with the PT409 conflict-code dependency applied; not through a hosted UI or real private sessions.

## Safety / diagnostics

- Resource names are generated per run; the script refuses override env vars that could target existing resources.
- Docker resources are labeled with the run id; cleanup deletes only resources whose run label matches this run (exact names are inspection only), verifies removal, and exits nonzero on cleanup failure.
- Output/report must not contain `qp_`/`qc_` credentials/codes or bearer JWTs; raw captured CLI/HTTP outputs are checked before safe diagnostic formatting.
- Privileged DB access (`docker exec psql`) is harness-only local inspection, not a production/self-host deployment path.
