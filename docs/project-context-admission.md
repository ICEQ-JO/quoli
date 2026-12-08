# Project context admission contract (Phase 2 / #184)

Date: 2026-12-08. Status: **B1 implemented on the review stack in #189; not deployed. B2/B3 remain proposed.**
Issue: [#184](https://github.com/ICEQ-JO/quoli/issues/184) under [#142](https://github.com/ICEQ-JO/quoli/issues/142). Depends on delivered/contracted #138/#153/#156/#159 and Slice A manifest metadata (#177).

## Boundary

Delivered (repo): project/source credential control plane, durable ingest, evidence read, review state, Slice A manifest publish/read (`project_context_publish_manifest` / `project_context_read_manifest`, `project_context_revisions`).

Implemented in [#189](https://github.com/ICEQ-JO/quoli/issues/189): bounded source-text admission/read RPCs described in [project context files](project-context-files.md). Client upload, coverage/export, graph/UI and deployment remain separate work.

Policy fixed by owner direction: client redaction before transmission and server verification/redaction before persistence are mandatory; redacted stored content is acceptable when `redaction_applied`/coverage/provenance are explicit; exact original source is not promised. Conservative byte caps are engineering guards for local/synthetic validation, not paid-plan promises. Managed credentials/capabilities are deployment gates, not local design/test blockers.

## Evidence inspected

`docs/project-context-contract.md`, `docs/project-first-saas-plan.md` (`origin/ICEQ-JO/project-saas-research`), `docs/saas-implementation.md`, `docs/architecture.md`; `server/project-link.ts` (service URL/key validation, credentialed POST, no body reflection), `server/redact.ts` (`project_redact_text` best-effort), `shared/project-delivery.ts` (types/contracts only; not a redaction implementation), `server/project-outbox.ts`, `server/project-capture.ts`; migrations `20261207090000_project_connections.sql` (credential hash/revoke/project-row lock), `20261207100000_project_ingest.sql`, `20261207140000_project_context_manifest.sql` (manifest/path/sensitive/redaction checks, quotas, PT409). No captured sessions/credentials/real source files read.

## Official references (checked 2026-12-08, paraphrased)

- Supabase Storage downloads: signed URL creation is server-side (`createSignedUrl`); signed URLs are bearer URLs until expiry; individual signed URLs cannot be revoked (rotate signing key to revoke broadly); object delete/move/rename invalidates a URL. https://supabase.com/docs/guides/storage/serving/downloads
- Storage access control: `storage.objects` RLS governs upload/download/etc.; signed upload/download URLs bypass normal policy checks because policy is checked at URL creation; service key bypasses RLS. https://supabase.com/docs/guides/storage/security/access-control
- Edge Function auth: `verify_jwt` is on by default and rejects missing/invalid JWT before handler code; turn off for non-user credentials and authenticate in handler; use `apikey` for API keys and `Authorization` for user JWTs (not API keys as bearer JWT). https://supabase.com/docs/guides/functions/auth , https://supabase.com/docs/guides/functions/auth-headers
- Edge Function limits (relevant): request idle timeout 150s; wall clock 150s/400s; 256MB memory. https://supabase.com/docs/guides/functions/limits
- Vercel Functions limits (relevant only as alternative): default body 4.5MB, 20MiB beta opt-in; max duration configurable. https://vercel.com/docs/functions/limitations

## Smallest complete recommendation (bounded pilot)

**Recommend B1 first: bounded redacted text stored in Postgres via a SECURITY DEFINER RPC, no new trusted runtime and no object Storage.**

Why smallest/complete now:
- Reuses delivered seams: source credential hash auth (`project_sources`), project-row serialization/lock order, manifest path/sensitive/redaction validation, `project_redact_text`, `pgcrypto` digest, owner-read RPC posture.
- Atomic in one Postgres transaction: verify credential/revocation/manifest membership -> server redact -> compute stored hash -> insert metadata+bytes row. No Storage+DB distributed transaction, no orphan-object lifecycle, no signed URL, no service-role storage key.
- Fully MIT/self-hostable with existing Postgres-only stack.
- Sufficient for bounded admitted text (512 KiB/file, conservative project cap) and synthetic/local validation.

Tradeoffs (unmeasured; not benchmark claims): bytes in Postgres increase row/WAL/backup size and table bloat pressure; large exports/reads are heavier than object storage; vacuum/autovacuum tuning may be needed at scale. Mitigations: strict caps, one row per admitted file, no binary, no unadmitted bytes, owner read returns one file at a time.

**Defer object Storage to an evidence-triggered later increment** only if measured pilot evidence shows Postgres byte storage is the limiting bottleneck (backup/restore time, WAL volume, read latency, or row size pressure) under real bounded workloads. Do not add Edge+Storage machinery before that evidence.

## B1 proposed contract (Postgres-only, exact)

### Schema (proposed)

`public.project_context_file_blobs` (private, RLS enabled, no direct grants):
- PK/unique `(project_id, source_id, revision_id, path)`
- FK `(project_id, source_id, revision_id)` -> `project_context_revisions`, adding the matching unique index in the new migration if needed (do not rewrite older migrations)
- `revision_digest text not null` check `^sha256:[0-9a-f]{64}$` (must equal revision row digest)
- `client_content_sha256 text not null` check `^[0-9a-f]{64}$` (hash of UTF-8 bytes client sent as `content_text`)
- `stored_sha256 text not null` check `^[0-9a-f]{64}$` (hash of UTF-8 bytes stored after server redaction)
- `redaction_applied boolean not null`
- `size_bytes integer not null` check 0..524288 (octet_length of stored bytes)
- `content_text text not null` (server-redacted UTF-8; no NUL)
- `admitted_at timestamptz not null default now()`

No client "verified" flag, no storage URL/key columns.

### RPC: `project_context_publish_file` (proposed)

`project_context_publish_file(p_project_id uuid, p_source_id uuid, p_credential text, p_revision_id uuid, p_revision_digest text, p_path text, p_content_text text, p_client_content_sha256 text) returns jsonb`

Auth: source credential path (`qp_` hash match), same as manifest publish; callable by anon/authenticated only for this credential-bound function; SECURITY DEFINER `search_path=''`; no owner id from client.

Validation (same transaction):
- shape/non-null checks (`22023`); reject empty/missing required identifiers/hashes. Empty `p_content_text` is valid for an empty text file. PostgREST/Postgres may reject invalid JSON, Unicode or unknown RPC arguments before the function runs; do not promise the function's SQLSTATE for those transport/input-codec failures.
- `p_credential` format/hash match against active source for project/source (`28000` generic on missing/mismatch/revoked).
- lock the owning project row, then recheck source credential/revocation under that lock, matching existing manifest/ingest/revoke serialization. No network I/O inside the transaction.
- revision exists for `(project_id,source_id,revision_id)` (`P0002` if absent); `revision_digest` matches row (`PT409` if a well-formed digest differs).
- `p_path` is a manifest `files[]` entry for that revision (not omission). Entry must be eligible: `text=true`, `kind != 'deleted'`, `size_bytes` within 0..524288. Reject missing/non-eligible path (`22023`).
- Both client-sent and server-redacted content must be <=524288 UTF-8 bytes. Equality with the manifest's pre-redaction `size_bytes` is not required, because masking can change length. Record actual stored size. Oversize input/stored content => `22023`.
- Reject NUL, invalid UTF-8 and unpaired surrogates at the input boundary (the JSON/Postgres codec may reject these before RPC execution). This matches the inventory probe's NUL/invalid-UTF8 definition; it is not a general binary detector.
- `p_client_content_sha256` = lowercase hex SHA-256 of `p_content_text` as received (`22023` on mismatch). This binds the upload to bytes sent now, **not** to the manifest's `blob_sha` (blob_sha is client-recorded Git provenance or null, not a redacted-content digest).
- compute `v_redacted := public.project_redact_text(p_content_text)`, `v_stored_sha256 := encode(extensions.digest(v_redacted,'sha256'),'hex')`, `v_redaction_applied := v_redacted <> p_content_text`.

Admission/idempotency (same transaction):
- if row exists for same `(project_id,source_id,revision_id,path)` and same `stored_sha256`: return duplicate ACK (idempotent). If existing row's `client_content_sha256` differs, return conflict (`PT409`) and do not overwrite (preserve original provenance; do not silently discard).
- if row exists with different `stored_sha256`: conflict (`PT409`), no overwrite.
- enforce project byte cap (conservative guard, proposed default 64 MiB sum of stored `size_bytes` for project) before insert (`54000`).
- enforce at most 10000 admitted file rows per project (`54000`) so empty files also consume bounded capacity. Check duplicate/conflict before quota; replay consumes no additional bytes/rows. These fixed pilot guards can change later with measured workloads.
- insert row; commit.

Success:

```json
{"schema_version":1,"project_id":"<uuid>","source_id":"<uuid>","revision_id":"<uuid>","path":"src/a.ts","status":"admitted","duplicate":false,"stored_sha256":"<64hex>","client_content_sha256":"<64hex>","redaction_applied":false,"size_bytes":123}
```

Errors: 28000 invalid credential/revoked; 22023 malformed input, ineligible path, hash mismatch or size/text rejection inside the function; P0002 missing revision after source authorization; PT409 well-formed revision-digest mismatch or immutable replay conflict; 54000 quota. Deterministic conflicts never use 40001. Input codecs can reject invalid JSON/Unicode before the function executes.

### RPC: `project_context_read_file` (proposed)

Exact signature: `project_context_read_file(p_project_id uuid, p_source_id uuid, p_revision_id uuid, p_path text) returns jsonb`. Owner-only authenticated RPC (`auth.uid()` owns project), SECURITY DEFINER with empty search path. No source credential or direct table access. Missing/foreign identity or absent file returns generic `P0002`; invalid argument shape returns `22023` after owner authorization. Anon EXECUTE is denied.

Success has exact keys `schema_version:1, project_id, source_id, revision_id, revision_digest, path, client_content_sha256, stored_sha256, redaction_applied, size_bytes, admitted_at, content_text`. One file per read, encoded JSON <=4MiB (fail with `54000`, never truncate). No storage URL or optional content mode.

`redaction_applied` records whether **server** masking changed the received text. False does not prove original source was unredacted: the client must already redact before transmission. Pattern masking is best-effort, not a complete secret-removal guarantee. SQL parameter/HTTP operational logging must exclude bodies; application code cannot promise zero infrastructure-log exposure.

### Capture/upload consistency

Manifest is inventory/provenance; file admission is a separate step. A file is readable only when its admitted row exists for that exact revision/path. Missing admitted rows mean incomplete coverage (explicit). Clients may upload a subset; UI/readers must show admitted vs missing counts from manifest-vs-admitted rows, never "complete" by implication.

## Later object-Storage path (only evidence-triggered)

If Postgres limits are measured as blocking, move to private object Storage with these constraints fixed (no implementation now):

1. **Read:** do not make a plain SQL RPC sign Storage URLs. Use owner-auth Edge Function that checks owner/metadata then creates short-lived signed URL, or streams bytes. Signed URLs are bearer URLs until expiry; deletion/move/rename invalidates object URL; broad revocation requires signing-key rotation (operationally heavy). Prefer short TTL (<=300s) and proxy/stream for sensitive reads.
2. **No DB lock across network I/O:** split into (a) preflight SQL/RPC: validate credential/revocation/revision/path/quotas and insert a pending admission reservation with unique attempt id + expiry (atomic, short tx); (b) runtime uploads object to unique attempt key; (c) final service-role-only SQL publish transaction verifies reservation+source still valid and marks admitted atomically. No project-row lock held while awaiting Storage.
3. **Function auth:** source credential is not a Supabase user JWT. Edge Function must set `verify_jwt=false` for this endpoint and authenticate `qp_` credential itself (custom auth). Keep platform `apikey` handling per Supabase auth-headers; never expose service role key. Final publish helper callable only by service role / internal role, never anon/authenticated with self-claimed hashes.
4. **Lifecycle/race:** do not use shared stored-hash-only object key when different provenance may map to same stored bytes. Use unique attempt object key (`.../attempts/<attempt_id>` or content key plus reservation ownership). Publish pointer/row atomically in DB; cleanup deletes only unreferenced expired attempt objects after grace, never admitted objects. Account pending bytes in quota/caps (reservation counts) and rate-limit attempts to prevent retry abuse.

## M slices (proposed)

1. **B1 schema + publish/read RPCs (M):** migration + pgTAP for auth/revocation/binding/hash/redaction/idempotency/conflict/quota/NUL-UTF8/deleted-path rejection; disposable DB only.
2. **B2 local capture client (M):** reads admitted manifest entries, enforces client pre-redaction/exclusion/size/UTF-8, uploads via RPC, records explicit incomplete coverage; synthetic fixtures only.
3. **B3 coverage/export surface (M):** export manifest of admitted/missing files and coverage derived from manifest versus B1 rows; no second file-read implementation or Storage.

## Open external gates (not design blockers)

Managed Supabase deploy credentials/capability enablement for any future Edge/Storage slice; production key management; pilot cost measurement. Local/synthetic validation can proceed without them.
