# Project delivery preview (Phase 3 / Phase 5)

[#152](https://github.com/ICEQ-JO/quoli/issues/152) provides a durable outbox for
new project events. It does not scan prior history. [#156](https://github.com/ICEQ-JO/quoli/issues/156)
adds an explicit `project setup <repo> --delivery` opt-in that admits new Claude hook
events into this outbox after a valid matching full-project-v1 project binding exists.
The hook schedules one detached bounded flush after durable admission; if no new events
occur while offline, run `quoli project flush <repo>` manually, keep the explicit
[foreground delivery runner](project-delivery-runner.md) running, or wait for a later event.
This is not an end-to-end SaaS claim and does not enable periodic/autostart retries.

`quoli project delivery <absolute-repo-path>` prints structured queue status.
`quoli project flush <absolute-repo-path>` attempts one bounded batch. Neither
command installs global hooks or falls back to legacy team credentials.

## Storage and failure behavior

The queue is a per-canonical-checkout SQLite database beside its private project
binding under `QUOLI_HOME/project-connections`. POSIX directories/files are 0700 /
0600; Windows ACLs need platform validation. Only an explicitly linked project's
events with an exact Git checkout match are admitted. Payloads omit local
transcript pointers and replace the selected root with `[project]`; common secret
patterns, including Quoli credentials/codes, are masked before persistence.
Masking cannot guarantee removal of arbitrary secrets or paths embedded in text.

Stable UUIDs and increasing source sequences survive restart. Admission stops at
10,000 pending records, 50 MiB of payloads, or 256 KiB per payload; existing records
are retained and oversize/full admissions increment `gaps`. `pending` includes
held records from old sources; `pendingForSource` counts only the current binding.
A changed binding cannot transmit an earlier source's backlog. There is no
automatic reassignment or deletion of that backlog.

A flush leases one source for 30 seconds, sends at most 100 events / 512 KiB and
uses a 10-second request timeout. Network/service/protocol failures retain records
and persist exponential retry delays with jitter, capped near five minutes.
Authorization or unsupported-schema failures block further delivery/admission;
reconnection requires an explicit source lifecycle action. Concurrent producers
can append while a batch is in flight. Only a complete matching acknowledgement
removes that batch in one transaction; an expired lease cannot delete a newer
consumer's records. Replays after a lost response require service idempotency.

The CLI exits nonzero for blocked/failed delivery and never prints credentials or
raw service errors. Disk-full/read-only failures can prevent recording a gap as
well as an event; storage exceptions propagate. Counters cannot prove complete
capture. SQLite uses WAL and FULL synchronous durability; catastrophic disk loss
is outside local retry guarantees.

## Version 1 receiver contract

`shared/project-delivery.ts` defines the batch envelope. POST
`/rest/v1/rpc/project_ingest` with the destination's public `apikey`, no redirects:

```json
{
  "p_project_id": "<uuid>",
  "p_source_id": "<uuid>",
  "p_credential": "qp_<64 lowercase hex>",
  "p_batch": {
    "schema_version": 1,
    "events": [{
      "event_id": "<uuid>",
      "source_sequence": 1,
      "recorded_at": "2026-12-07T00:00:00.000Z",
      "agent": "claude-code",
      "payload": {"session_id": "example", "hook_event_name": "UserPromptSubmit", "cwd": "."}
    }]
  }
}
```

Success returns `{schema_version:1,project_id,source_id,acknowledged:[event UUIDs]}`
for the entire batch, including already accepted identical replays. No partial
acknowledgement is accepted. The receiver must verify an active matching hashed
credential, enforce bounds, atomically append records, and reject conflicting
event IDs or source sequences. Client `recorded_at` and server receipt time are
distinct provenance. Server masking remains necessary at its trust boundary.
SQLSTATE `28000` denotes invalid/revoked authorization and `22023` unsupported
schema/input. Credentials authorize writes, never cross-project reads.

## Validation

Synthetic tests exercise restart, redaction, stable replay after commit/response
loss, malformed/partial responses, source changes, bounded admission, concurrent
consumers/producers and unrelated/nested checkout rejection. These fake-transport
tests do not establish receiver idempotency alone; the SQL checks below verify the
receiver separately against Postgres. No real sessions are uploaded. Explicit Claude
hook admission is available through `project setup <repo> --delivery`; an explicit
foreground `project watch <repo>` retries while idle. Managed background lifecycle,
source recovery UI and full Supabase/runtime acceptance remain open.

## Project receiver (Phase 5 #153)

`supabase/migrations/20261207100000_project_ingest.sql` adds `public.project_ingest`,
an additive RPC for source-scoped batch append. It exists in the migration but is
not deployed or verified against the complete Supabase stack. The real PostgREST
gateway and authentication behavior remain unverified.

The function validates an active matching project/source/hashed `qp_` credential
(28000 on auth failure), enforces schema/shape/bounds and rejects transcript pointer
fields (22023). Required batch/event/payload fields must be present with the expected
types (missing/JSON-null/wrong-type keys are rejected). `recorded_at` must be a
complete ISO timestamp with explicit `Z` or numeric timezone offset (the client's
`.toISOString()` shape is accepted); bare/local timestamps, zone names, trailing
garbage and overflow-normalized values are rejected. The server redacts common
secret shapes in string values before persistence as defense in depth; masking is
best-effort and cannot prove arbitrary secrets were removed.

Accepted batches are atomic. Identical normalized replays (same IDs and same
redacted content/timestamp/agent) are acknowledged without duplicate rows;
conflicting event ID or source-sequence reuse is rejected. Client `recorded_at`
and server `received_at` are stored separately. `last_seen_at` updates only after
acceptance. The receiver adds no read API or browser table grants. Runtime admission
is the separate opt-in hook integration described above.

Server bounds are conservative canonical limits (1 MiB batch / 512 KiB payload in
`jsonb::text`) because PostgreSQL JSON formatting can add whitespace over compact
client JSON; valid compact max-size client batches must not be rejected by that
formatting difference. `scripts/test-project-ingest.sh` verifies the migration on a
disposable local Postgres/pgTAP container (including bounded-lock two-session races)
but not the full hosted Supabase stack, PostgREST, or end-to-end runtime delivery.

Coordinator review reran all 97 SQL assertions and the harness failure canaries,
concurrent identical/conflicting delivery, and both ingest/revoke lock orders.
Independent malformed-input probes now reject missing schema versions, missing
required payload fields and timezone-free timestamps without storing any records.
