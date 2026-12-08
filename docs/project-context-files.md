# Project context file blobs (Phase 2 / B1, #189)

Date: 2026-12-08. Status: additive migration + pgTAP/harness coverage (not deployed by this change).

Parent: [#142](https://github.com/ICEQ-JO/quoli/issues/142). Depends on manifest contract (#177/#184) and project source control plane.

## Boundary

Adds bounded redacted source-text admission and owner read:

- `public.project_context_file_blobs` (private, RLS enabled, no direct grants to anon/authenticated)
- `public.project_context_publish_file(...)` (SECURITY DEFINER, `search_path=''`, anon/authenticated execute)
- `public.project_context_read_file(...)` (SECURITY DEFINER, `search_path=''`, authenticated owner execute only)

No Edge runtime, no object Storage, no raw bytes table, no UI/client/config changes.

## Publish contract

`project_context_publish_file(p_project_id uuid, p_source_id uuid, p_credential text, p_revision_id uuid, p_revision_digest text, p_path text, p_content_text text, p_client_content_sha256 text) -> jsonb`

- Credential-bound source auth (`qp_` hash lookup) + project/source/revoked revalidation under the same project-row lock used by revoke/ingest/manifest.
- Revision must exist for project/source; `revision_digest` must match (mismatch `PT409`).
- Path is validated by manifest path rules and must exist in the manifest as an eligible admitted text file (`kind` in tracked/untracked/modified/added/renamed/conflicted/typechange, `text=true`, not omission/sensitive/deleted/non-text).
- Received text: must be present and `octet_length <= 524288` (512 KiB). Empty string is valid. Literal backslash escape text such as `\000` is valid UTF-8 text and round-trips unchanged. Actual NUL/invalid UTF-8 bytes are rejected by Postgres codecs before/around RPC execution (observed SQLSTATEs: JSON Unicode NUL `22P05`, invalid UTF-8 `22021`), not normalized to 22023 by this function.
- `client_content_sha256` is lowercase hex sha256 of the exact received text; mismatch rejected (`22023`).
- Server computes `stored = project_redact_text(received)` before INSERT and stores only `stored`. `redaction_applied = stored is distinct from received`. `stored_sha256` is sha256 of stored bytes.
- Immutable namespace `(project_id, source_id, revision_id, path)`. Exact duplicate (`same stored_sha256` and same `client_content_sha256`) returns the admitted envelope with `duplicate=true`. Any other replay for an existing row is conflict (`PT409`), including different received content that redacts to identical stored bytes.
- Quotas (serialized under project-row lock): max 10000 rows/project, max 67108864 stored bytes/project. Duplicate is checked before quota; new rows fail with `54000`. Stored-byte overflow is also guarded after redaction (`stored content too large`, `22023`); current redactor replaces secrets with a fixed short token so expansion past 512KiB was not producible in local tests, but the guard remains.
- No raw unredacted content is stored. The function does not return content.

Envelope (`schema_version=1`): `project_id, source_id, revision_id, path, status='admitted', duplicate, stored_sha256, client_content_sha256, redaction_applied, size_bytes` (stored bytes).

## Batch publish (client, #207)

`quoli project context publish-files <repo> <path>...` publishes 1..32 explicit eligible repo-relative files (max 512 KiB/file, max 8 MiB aggregate redacted bytes) as one immutable captured revision. The client captures once, durably stages manifest identity + redacted file bytes in the local `.context-files.db` journal before the first manifest request, reserves/stages the manifest sequence, binds the exact server ACK revision/digest, then uploads files in deterministic path order. Resume keeps the same staged bytes/sequence and does not reread changed checkout bytes; a different pending batch is reported as mismatch. Server digest is authoritative (may differ from compact client JSON hash).

## Read contract

`project_context_read_file(p_project_id uuid, p_source_id uuid, p_revision_id uuid, p_path text) -> jsonb`

- Authenticated owner only (`auth.uid()` + project ownership). No source-credential read path.
- Generic not-found after owner auth for missing/foreign project/source/revision/path (`P0002`).
- Returns exact stored redacted content only (`content_text`) plus provenance: `schema_version, project_id, source_id, revision_id, revision_digest, path, client_content_sha256, stored_sha256, redaction_applied, size_bytes, admitted_at, content_text`.
- Whole envelope must be <= 4 MiB encoded (`54000` otherwise). No partial/streaming mode.

## Limits / provenance

- Engineering guards only: 512 KiB received/stored text, 64 MiB stored bytes/project, 10000 rows/project, 4 MiB read envelope. Not paid-plan promises.
- `redaction_applied` means server redaction changed received text. False does not guarantee absence of secrets; redaction is conservative.
- Exact original source bytes are not promised or stored. Client hash proves what was received for admission; stored hash proves stored bytes.
- Revoked source cannot publish; owner may still read retained admitted data.
- `project_context_read_file` validates project ownership before detailed path/source/revision argument validation; foreign-owner malformed path returns generic `P0002`.

## Validation

- `scripts/test-project-context-file-blobs.sh` (disposable `quoli_project_test_*` DB, required prior migrations applied transactionally, pgTAP plan/exact-count canaries, precise codec SQLSTATE assertions for JSON Unicode NUL / invalid UTF-8 with no inserted rows, duplicate/conflict/revoke/quota two-session races with named waiter + advisory ready marker + `pg_blocking_pids` observed barrier).
- Regressions: `scripts/test-project-connections.sh`, `scripts/test-project-ingest.sh`, `scripts/test-project-context-manifest.sh`.

## Client delivery component (B2, #193)

Date: 2026-12-08. Status: local component + synthetic tests (not wired into CLI/capture/UI; not deployed).

`server/project-context-files.ts` stages one immutable redacted file request at a time for an explicit admitted revision (`revision_id`, `revision_digest`, `path`, `content_text`). It does not read source files from the filesystem.

- Binding/authority: requires an existing exact-root `full-project-v1` project link and revalidates the full binding (root/project/source/credential/service/public key fingerprint) before DB state access and before HTTP transmit. A changed binding blocks the local delivery state and does not reassign or send old pending content.
- Redaction/persistence: applies `server/redact.ts` before any new SQLite persistence, hash, or transmission. The stored/transmitted hash is sha256 of the exact redacted UTF-8 text sent as `p_content_text`/`p_client_content_sha256`. Redaction is best-effort (known secret shapes only); false negative is possible.
- Journal: private SQLite (`.context-files.db`, WAL, `synchronous=FULL`, busy timeout) stores one pending row per source plus delivery state/lease. No raw credential is stored; the authority fingerprint is a hash.
- Limits/shape: rejects unsafe/sensitive paths, non-well-formed Unicode strings, and content over `PROJECT_CONTEXT_MAX_FILE_BYTES` (512 KiB). One pending total; existing pending is not overwritten. Same request may be staged as reused.
- Transport: POSTs `project_context_publish_file` with bounded 10s timeout and `redirect:"error"`. Only an exact successful ACK (schema/identity/revision/path/status/duplicate/hash/byte shape) clears pending. Server may redact further, so stored hash may differ from client hash. Invalid/network/ambiguous replies keep pending; auth/schema/PT409/quota mark blocked with generic diagnostics.
- Not proven: real repo capture wiring, CLI commands, hook/background upload, hosted UI, managed deployment, or end-user readiness.

### Evidence

- `/home/iceq/.nvm/versions/node/v24.16.0/bin/node --import tsx --test tests/project-context-files.test.ts` (synthetic loopback/isolated homes): pass.
- Targeted regressions: `tests/project-link.test.ts`, `tests/project-context-delivery.test.ts`, `tests/project-outbox.test.ts` pass on Node 24.
- `npm run -s typecheck`, `npm run -s build`, and Biome check on touched files: pass (see worker report for exact output).

Review fixes (#193 follow-up): one-pending-total is enforced across the whole journal (not only current source/project); a different binding cannot stage a second row and cannot send old backlog. Flush revalidates persisted row shape/identity/bytes/hash/redaction stability (and rejects NUL) before transmit and blocks invalid rows with no send. ACKs with `redaction_applied=false` must match client hash and queued UTF-8 size. After a response, binding is revalidated before deleting pending/recording success. Status hides stale delivered fields when binding differs.

Limits remain: no CLI/capture/UI/SQL wiring, no real service/runtime proof, redaction is best-effort (known secret shapes only), and no end-user/production readiness claim.
Follow-up fix: status reports pending/blocked from actual foreign-pending rows (own staged/offline pending is not blocked), filters delivered state by binding_key, classifies non-JSON 401/403 as authorization without parsing body, and the two-process test also proves a concurrent flush cannot send while leased.

## Explicit CLI capture/publish (B2/#196)

Date: 2026-12-08. Status: local CLI wiring + synthetic tests (not deployed).

- `quoli project context publish-file <absolute-repo-path> <repo-relative-path>` publishes one explicitly selected eligible file.
- The command validates the requested path before capture, retries existing queued file delivery unchanged before new filesystem capture, and reports a pending mismatch when a different file is already queued.
- New captures settle prior metadata pending first, then capture manifest + selected file text in the same safe no-follow/mutation-checked pass. Selected file redacted text is held only in memory for that attempt.
- Manifest is staged/flushed first; file bytes are staged only after an exact manifest ACK receipt for that staged sequence. A lost manifest ACK may leave metadata pending with no durably queued file bytes (partial coverage); retry settles metadata then captures a new revision if needed.
- No watcher/hook/bulk upload. Output is generic non-secret JSON; nonzero on pending/blocked/mismatch/incomplete/failure.

## Selected-file snapshots (#207)

`quoli project context publish-files <repo> <path>...` explicitly captures 1..32
eligible selected text files under one inventory revision (8 MiB aggregate redacted
bytes, existing 512 KiB/file cap). Redacted text and a selected-set count/hash are
durable before manifest transmission. The manifest journal retains an exact ACK
receipt in the same SQLite transaction that removes pending metadata; restart
recovers reserved sequence/time/revision rather than recapturing or renumbering.
File ACKs advance one path at a time with bounded leases; only complete selected
coverage returns a successful exit. Missing/corrupt rows, invalid identities and
incompatible selections block without replacing the original capture.

Primary Node24 acceptance passed eleven tests including durable ACK/restart,
sequence-zero reservation recovery, abrupt process exit after a durable file ACK, dropped manifest and mid-file responses,
original-byte retries after checkout mutation, real competing Node processes,
corrupt-row rejection, exact caps and authorization/redaction checks. A copied
release CLI delivered two synthetic files through a loopback receiver using a
server digest different from its local compact hash. Managed Supabase publication
and authenticated reads also returned both synthetic files under one exact
sequence/revision/digest. No private source or sessions were used. The complete Node24 suite passed 487/487, with typecheck, touched-file Biome and release packaging passing.

The server RPC/schema and hosted Code reader are unchanged. No automatic source
publication, filesystem-atomic snapshot, complete repository coverage or general
release readiness is claimed. Project stored-byte/row quotas still apply; server
quota/revoke failures retain partial selected coverage for explicit resolution.
