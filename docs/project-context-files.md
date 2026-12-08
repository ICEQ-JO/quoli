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
- Received text: must be present, UTF-8 text, NUL-free, `octet_length <= 524288` (512 KiB). Empty string is valid. Invalid Unicode/NUL may be rejected by Postgres/JSON codecs before the function body with a Postgres SQLSTATE (not normalized to 22023 by this function).
- `client_content_sha256` is lowercase hex sha256 of the exact received text; mismatch rejected (`22023`).
- Server computes `stored = project_redact_text(received)` before INSERT and stores only `stored`. `redaction_applied = stored is distinct from received`. `stored_sha256` is sha256 of stored bytes.
- Immutable namespace `(project_id, source_id, revision_id, path)`. Exact duplicate (`same stored_sha256` and same `client_content_sha256`) returns the admitted envelope with `duplicate=true`. Any other replay for an existing row is conflict (`PT409`), including different received content that redacts to identical stored bytes.
- Quotas (serialized under project-row lock): max 10000 rows/project, max 67108864 stored bytes/project. Duplicate is checked before quota; new rows fail with `54000`.
- No raw unredacted content is stored. The function does not return content.

Envelope (`schema_version=1`): `project_id, source_id, revision_id, path, status='admitted', duplicate, stored_sha256, client_content_sha256, redaction_applied, size_bytes` (stored bytes).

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

## Validation

- `scripts/test-project-context-file-blobs.sh` (disposable `quoli_project_test_*` DB, required prior migrations applied transactionally, pgTAP plan/exact-count canaries, NUL/codec rejection observed, duplicate/conflict/revoke/quota two-session races with observed `pg_blocking_pids` barrier).
- Regressions: `scripts/test-project-connections.sh`, `scripts/test-project-ingest.sh`, `scripts/test-project-context-manifest.sh`.
