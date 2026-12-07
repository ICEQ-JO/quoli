# Hosted project connection service (#138)

This document describes the additive hosted project/grant schema and RPCs added by
`supabase/migrations/20261207090000_project_connections.sql`. It covers the
project-connection foundation only. Evidence ingest, a public read credential, and
legacy summary/team sync changes are out of scope.

## Scope

- Owner-scoped hosted projects with stable UUIDs (independent of local paths).
- Project sources with hashed write credentials and owner revocation.
- Hashed, short-lived, one-use setup codes bound to project + owner + consent.
- Existing team/class/link request/sync-key objects remain unchanged and grant no
  project-detail authority.

## Tables (private)

All tables have RLS enabled and no direct grants to `anon` or `authenticated`.
Secrets are stored only as SHA-256 hex hashes.

- `public.projects`: `id`, `owner_id`, trimmed `name` (1..120 chars, no control chars),
  `consent` (`full-project-v1`), `created_at`.
- `public.project_setup_codes`: `code_hash` (PK), `project_id`, `owner_id`, `consent`,
  `created_at`, `expires_at`. No plaintext code.
- `public.project_sources`: `id`, `project_id`, `credential_hash` (unique), `created_at`,
  `revoked_at`, `last_seen_at`. No plaintext credential.

## RPCs

All functions are `SECURITY DEFINER` with empty `search_path` and fully qualified
relations. Caller-supplied owner IDs are not trusted; owner identity is `auth.uid()`.

### `project_create(p_name text, p_consent text)` (authenticated)

Creates a project owned by `auth.uid()`.

- Consent must be `full-project-v1`.
- Name is trimmed; 1..120 chars; control characters rejected.
- Returns table row: `{ project_id uuid, name text, consent text, created_at timestamptz }`.

### `project_setup_start(p_project_id uuid, p_consent text)` (authenticated, owner only)

Creates a pending setup code for an owner-owned project.

- Consent must match the project's `full-project-v1` consent.
- Expires in 10 minutes.
- Serialized by locking the owning project row before cleanup/count/insert.
- Expired-code cleanup is project-local.
- Bounds: max 3 pending unexpired codes per project; max 25 active (not revoked) sources.
- Returns one JSON object:

```json
{ "code": "qc_<48 lowercase hex>", "expires_at": "<timestamptz>" }
```

Only the SHA-256 hash is stored. The plaintext code is returned once.

### `project_setup_cancel(p_project_id uuid)` (authenticated, owner only)

Deletes pending (unconsumed) setup codes for the project. Returns deleted row count.

### `project_exchange(p_project_id uuid, p_code text, p_consent text)` (anon, authenticated)

Exchanges a valid setup code for a new source-scoped write credential. No account login
is required because the one-time code conveys the approved grant.

Request:

```json
{ "p_project_id": "<uuid>", "p_code": "qc_<48 lowercase hex>", "p_consent": "full-project-v1" }
```

Success returns exactly one JSON object:

```json
{
  "project_id": "<uuid>",
  "source_id": "<uuid>",
  "project_name": "<1-120 chars>",
  "credential": "qp_<64 lowercase hex>"
}
```

Rules:

- Verifies a matching live code before taking a project lock, so wrong/guessed codes do not lock unrelated projects.
- Locks the owning project row, then atomically consumes the code by
  `code_hash + project_id + consent` (`DELETE ... RETURNING`); replay/concurrency cannot both succeed.
- Wrong project, wrong/missing consent, invalid/expired/cancelled/replayed code, or
  missing project raises an error and creates no source.
- Enforces active-source cap (25) and total source-record cap (100, including revoked) under the project lock.
- Only the credential hash is stored. The plaintext credential is returned once.
- No service URLs or local paths are returned.
- New sources are `connected` only (not capturing/ready).

Lost-response recovery: revoke the source and mint a fresh code. Do not retry a one-time
exchange automatically.

### `project_source_revoke(p_project_id uuid, p_source_id uuid)` (authenticated, owner only)

Sets `revoked_at` for an active source. Returns `true` when revoked, `false` when already
revoked. Raises if project/source is not found for the owner. Revokes future ingest
authority only; no evidence deletion.

### `project_list()` (authenticated)

Returns owner-visible project rows with nonsecret counts:

`{ project_id, name, created_at, source_count, active_source_count, last_source_connected_at }`.

No codes, hashes, or credentials.

### `project_status(p_project_id uuid)` (authenticated, owner only)

Returns one JSON object:

```json
{
  "project_id": "<uuid>",
  "name": "<name>",
  "created_at": "<timestamptz>",
  "sources": [
    {
      "source_id": "<uuid>",
      "state": "connected | revoked",
      "created_at": "<timestamptz>",
      "revoked_at": "<timestamptz|null>",
      "last_seen_at": "<timestamptz|null>"
    }
  ]
}
```

No codes, hashes, or credentials.

## Limits / notes

- Projects per owner: 20 (serialized by owner advisory transaction lock on create).
- Pending setup codes per project: 3.
- Active sources per project: 25.
- Total source records per project (including revoked): 100.
- Setup code lifetime: 10 minutes.
- `project_setup_start`/`project_exchange`/`project_setup_cancel`/`project_source_revoke`
  serialize on the owning project row (`FOR UPDATE`) before count/admission.
- `project_exchange` checks for a matching live code before taking the project lock.
- Expired setup-code cleanup is project-local in `project_setup_start`.
- The exchange is safe against replay by atomic consume. Reproducible local verification:
  `scripts/test-project-connections.sh` (requires `docker`, `timeout`, and an explicitly
  disposable local Postgres container with `pgcrypto` + `pgtap` such as `quoli-saas-review-db`;
  not a production/linked-Supabase test). Defaults: `QUOLI_PG_CONTAINER=quoli-saas-review-db`,
  `QUOLI_TEST_DB=quoli_project_test_<epoch>_<pid>`. `QUOLI_TEST_DB` is validated before any
  Docker/SQL mutation (must match `^quoli_project_test_[a-z0-9_]+$`, length <= 63).
  The script creates a fresh disposable DB, bootstraps minimal auth/extensions shims (not a
  full Supabase stack), applies the migration, runs the full 43-assertion pgTAP file (fails on
  not-ok/bail/plan mismatch), then runs three real two-session races with quiet tuple-only
  captures, bounded statement/lock timeouts, and explicit assertions (same-code double exchange:
  1 success/1 expected failure, 1 source row; concurrent mint near limit: 1 success/1 expected
  failure, 3 pending codes; different-code exchange near source cap: 1 success/1 expected
  failure, 25 active sources). It exits nonzero on any mismatch and drops only the test DB and
  temp files it created; it does not create/drop/alter any existing user database.
- A source credential is intended for future write-only ingest authorization by matching
  project + source + credential hash + not revoked. No credential-based read RPC is added.
