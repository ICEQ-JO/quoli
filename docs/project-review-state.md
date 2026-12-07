# Project session review state (Phase 1.5 / Phase 5, #166)

This document describes the owner-only durable review-state slice added by
`supabase/migrations/20261207130000_project_review_state.sql`. It records a
personal owner decision ("reviewed at this evidence revision") for one stored
session identity. It is not browser UI, not per-file review, not analytics, not
team sharing, and not feature-correctness proof.

## Scope

- Owner-only read/finish/undo RPCs for one session identity.
- Durable state keyed by `project_id`, `source_id`, `agent`, `session_id`.
- Exact evidence revision anchoring so new or late-arriving accepted evidence
  reopens review.
- No event-history mutation, no source snapshots, no session rename, no
  automatic "session ended" inference.

## RPCs

All RPCs are `SECURITY DEFINER` with `search_path=''`, fully qualified names,
and `authenticated` execute only (`anon`/`public` revoked).

Owner identity comes from `auth.uid()` (caller-supplied owner IDs are not
trusted). Missing/foreign project or source fails with the same generic
`project not found` error. Source credentials confer no read/write authority.

### `project_session_review_get(p_project_id uuid, p_source_id uuid, p_agent text, p_session_id text) -> jsonb`

Read-only. Returns a single-statement snapshot (statement-consistent; concurrent
ingest/finish may still race across separate calls, so callers refresh before
mutating).

### `project_session_review_finish(p_project_id uuid, p_source_id uuid, p_agent text, p_session_id text, p_expected_state_version bigint, p_expected_event_count bigint, p_expected_max_source_sequence bigint) -> jsonb`

Marks the session reviewed at the current exact evidence revision. Requires:

- existing session evidence for the identity (`session not found` when current
  event count is 0);
- `p_expected_state_version` equal to the current state version (0 for first
  decision on an absent row);
- `p_expected_event_count` / `p_expected_max_source_sequence` equal to the
  current evidence revision.

Stale state version => `stale review state` (SQLSTATE `PT409`).
Stale evidence revision => `stale evidence revision` (SQLSTATE `PT409`).

Both return HTTP 409 through PostgREST. Phase 1.5/5 #174 replaces the earlier
application-raised `40001`: it denotes a retryable database serialization failure,
and older gateways can repeatedly retry a deterministic stale request. `PT409`
keeps the same version/evidence checks while requiring a new deliberate client
action. This migration is still unpublished; no live state was changed.
References: [Supabase troubleshooting](https://supabase.com/kb/troubleshooting/high-cpu-and-infinite-transaction-retries-when-using-custom-error-codes-in-rpc-functions-77326b),
[PostgREST custom HTTP errors](https://docs.postgrest.org/en/v12/references/errors.html#raise-errors-with-http-status-codes).

### `project_session_review_undo(p_project_id uuid, p_source_id uuid, p_agent text, p_session_id text, p_expected_state_version bigint) -> jsonb`

Clears the reviewed decision but keeps a tombstone row and increments
`state_version` (prevents ABA/version reset to 0). Requires a matching current
state version for an existing row; missing row => `review state not found`.

## Response shape

```json
{
  "schema_version": 1,
  "project_id": "<uuid>",
  "source_id": "<uuid>",
  "agent": "codex",
  "session_id": "s1",
  "state_version": 0,
  "current_event_count": 2,
  "current_max_source_sequence": 10,
  "reviewed_event_count": null,
  "reviewed_max_source_sequence": null,
  "reviewed_at": null,
  "is_reviewed": false
}
```

- `current_*` is the evidence revision computed from stored `project_events` for
  the identity (`payload ->> 'session_id'` match, same project/source/agent).
- `current_max_source_sequence` is `null` only when `current_event_count` is 0.
- `reviewed_*` / `reviewed_at` are the saved decision anchor; `null` means no
  active reviewed decision (absent or undone tombstone).
- `is_reviewed` is derived: true only when saved revision is present and exactly
  equals the current revision. It is a user decision anchored to observed
  evidence, not feature correctness.

## Evidence revision / concurrency semantics

- Revision = (`event_count`, `max_source_sequence`) over accepted events for the
  identity. Both are required because append-only evidence may arrive late with a
  lower `source_sequence` than already-reviewed rows; `max` alone would miss it,
  while `count` changes.
- Idempotent ingest replay does not insert a new row, so revision is unchanged.
- Any newly accepted append (higher or lower sequence) changes revision; `get`
  then reports `is_reviewed=false` until the owner finishes at the new revision.
- Finish/undo serialize on the owning project row (`FOR UPDATE`) before revision
  validation/state mutation, matching `project_ingest` project-lock order. This
  makes ingest-before-finish reject a stale snapshot, and finish-before-ingest
  commit a decision only for the observed revision (later append invalidates on
  next read).
- Concurrent finish/undo with the same expected state version yields at most one
  successful mutation; the other gets `stale review state`.
- Read is statement-consistent and does not take the project lock.

## Validation / limits

- `agent`: `claude-code|codex|opencode|pi`.
- `session_id`: 1..256 chars.
- state version / counts / sequences: integers in safe JS range
  (`0 <= state_version <= 9007199254740991`; expected/current counts and max
  sequences for finish are `>= 1`).
- No direct table grants; RLS enabled on `project_session_reviews`.
- Revoked source retained history remains reviewable by the owner.
- `project_events_session_read_page` (same name/definition as #164) indexes the
  session lookup narrowly by `(project_id, source_id, agent, (payload ->> 'session_id'),
  source_sequence, event_id)`; this migration uses `IF NOT EXISTS` so standalone
  review tests work and ordered combined migrations keep one index.

## Validation

`scripts/test-project-review-state.sh` creates a fresh disposable local Postgres
DB in the configured container (default `quoli-saas-review-db`), applies grant +
ingest + read + review migrations, runs pgTAP, runs canary failure checks
(missing-finish, SQL error, and no-ERROR nonzero child failure), and exercises
real bounded two-session races with project-row lock/transaction barriers:
the holder tx takes the project row lock, executes ingest/finish, exposes an
advisory ready marker, then waits (bounded DO loop, pg_stat_clear_snapshot)
until `pg_blocking_pids(waiter_pid)` contains the holder backend pid for the
named waiter application; the shell starts the waiter only after the ready
marker, and the holder commits only after observing that block (missing
lock/blocking times out and fails). Every child process exit is asserted;
expected SQL-error sessions use `ON_ERROR_STOP=0` and must exit 0 with the
exact expected error. It validates
`QUOLI_TEST_DB` (`quoli_project_test_[a-z0-9_]+`, <= 63 chars) before any
Docker/SQL mutation, uses process/statement/lock timeouts on every psql call,
fails on any pgTAP/SQL/harness mismatch, and drops only the disposable DB it
created.

## Not claimed / not included

Coordinator verification reran the final harness after reviewing the lock tests:
76/76 SQL assertions, all three failure canaries, observed blocking in both
ingest/finish orders, replay stability and concurrent finish/undo passed.
Every child exit and expected SQL error was asserted. Evidence remains synthetic
disposable-local Postgres; no browser or deployed service was used.

- No browser UI, per-file marks, analytics, session rename, team sharing, or
  source snapshots.
- No deployment, real Supabase/PostgREST verification, or real private session
  data.
- No live-refresh protocol beyond the documented statement-consistent read.
- Session index #164 is parallel and not required by this slice; this migration
  reuses #164's session-read index name/definition with `IF NOT EXISTS` to avoid
  duplicate-prefix indexes when migrations are combined later.
