# Project evidence reads (Phase 1.5 / Phase 5, #159)

This document describes the additive owner-only RPC for reading stored project
evidence added by
`supabase/migrations/20261207110000_project_evidence_read.sql`. It is a bounded
prerequisite for hosted session review (#141). It is not a hosted session
projection, review UI, sync watermark, or live refresh protocol.

## Scope

- Authenticated owner-only read of one project's stored `project_events`.
- Deterministic keyset pagination with a bounded page size and encoded-size guard.
- Preserves stored event provenance and masked payloads as accepted evidence.
- No source-credential read path, no direct table grants, no write-path changes.

## RPC

`public.project_read_events(p_project_id uuid, p_limit integer default 5, p_cursor jsonb default null)`

- Caller: `authenticated` only (`anon`/`public` execute revoked). Owner identity is
  `auth.uid()`; caller-supplied owner IDs are not trusted.
- Ownership: the project must belong to `auth.uid()`. Missing and foreign project IDs
  fail with the same generic `project not found` error (no project-detail disclosure).
- `p_limit`: integer 1..5 (default 5 when omitted). Null or out-of-range values are rejected.
- `p_cursor`: `null` for the first page, or a JSON object with exactly:

```json
{
  "received_at": "2026-12-07T01:00:00.000001+00",
  "source_id": "uuid",
  "event_id": "uuid"
}
```

All cursor fields are required when a cursor is present; extra keys, null fields,
non-string fields, bad UUIDs, and timestamps without an explicit timezone/strict
ISO shape are rejected. `received_at` is compared as `timestamptz` and returned in a
form that preserves microsecond precision for round-tripping.

## Response

```json
{
  "schema_version": 1,
  "project_id": "<uuid>",
  "events": [
    {
      "project_id": "<uuid>",
      "source_id": "<uuid>",
      "event_id": "<uuid>",
      "source_sequence": 1,
      "recorded_at": "2026-12-07T00:00:00+00",
      "received_at": "2026-12-07T01:00:00.000001+00",
      "agent": "codex",
      "payload": { "session_id": "s1", "hook_event_name": "SessionStart", "cwd": "." }
    }
  ],
  "next_cursor": {
    "received_at": "2026-12-07T01:00:00.000001+00",
    "source_id": "<uuid>",
    "event_id": "<uuid>"
  }
}
```

- `events` contains only these explicit fields. No setup codes, credential hashes,
  plaintext credentials, or source-secret material are returned.
- `next_cursor` is `null` when there is no later page.
- `payload` is the already-stored evidence value (server-masked by ingest before
  persistence). This read path does not execute or reinterpret payload text and does
  not invent metrics/model facts.

## Ordering and bounds

- Stable keyset order: `received_at desc, source_id desc, event_id desc` (newest
  received first), with a matching project-leading index.
- The cursor is the last row returned on the page. The next page uses strict
  row-tuple comparison `< (cursor.received_at, cursor.source_id, cursor.event_id)`.
- No `OFFSET`. Page boundaries are stable for rows present in that order, including
  equal timestamps, multiple sources, and sparse `source_sequence` values.
- Page bound: max/default 5 events. Each stored payload is already bounded by ingest
  (<= 512 KiB canonical JSON limit); 5 payloads plus metadata is conservatively below
  4 MiB. The RPC also checks encoded response size and fails closed above 4 MiB.

## Provenance and revocation

- `recorded_at` is the client-recorded event time carried by ingest. `received_at` is
  the server receipt time stored by ingest. Both are preserved; they are different
  provenance values.
- Revoking a source stops future writes but does not hide its already-accepted
  evidence from the project owner. Revoked-source rows remain readable.

## Concurrent append / refresh semantics (important limit)

This read is a bounded stable-dataset traversal, not a lossless incremental-sync
watermark or cross-request snapshot.

- `project_ingest` stores `received_at` from transaction time (`now()` at ingest
  validation), and a transaction can commit after another reader has already paged
  past that timestamp window. A row can therefore become visible "behind" an older
  cursor (late-visible append).
- A client that keeps using an old cursor may miss such a row. This is expected and
  is documented, not hidden.
- Fresh traversal from the newest page discovers newly committed rows. Clients that
  refresh should restart from the newest page and deduplicate by stable IDs
  (`source_id`, `event_id` / `source_sequence` as stored provenance) rather than
  advancing a permanent timestamp watermark that discards evidence.
- Historical rows are not rewritten by reads. The API does not claim "no skips under
  concurrent mutations".

## Validation

`scripts/test-project-evidence-read.sh` creates a fresh disposable local Postgres
database in the configured local container (default `quoli-saas-review-db`), applies
project grant + ingest + read migrations, runs pgTAP, runs canary failure checks,
and exercises late-visible append / concurrent append refresh behavior. It validates
`QUOLI_TEST_DB` (`quoli_project_test_[a-z0-9_]+`, <= 63 chars) before any Docker/SQL
mutation, uses process/statement/lock timeouts on every psql call, fails on any
pgTAP/SQL/harness mismatch, and drops only the disposable DB/temp files it created.

Covered by the SQL/harness checks: owner isolation, anon/auth/public privilege
boundaries, direct table denial, revoked-source retained history, exact field shape,
masked payload preservation, empty project, malformed/partial cursor and limit
rejection, tied timestamps across sources/events, sparse sequences, stable page
traversal, late-visible append limitation, fresh-traversal discovery, and bounded
near-max payload pages.

## Not claimed / not included

- No real Supabase project deployment, PostgREST endpoint verification, browser
  session wiring, or end-to-end hosted readiness claim.
- No session projection, review checklist state, UI, metrics, or source snapshot read.
- No credential-based read authority and no cross-project/team sharing.
- No destructive cleanup of historical evidence.
