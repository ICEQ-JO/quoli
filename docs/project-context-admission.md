# Project context admission contract (Phase 2 / #184)

Date: 2026-12-08. Status: **proposed design contract (docs only)**.
Issue: [#184](https://github.com/ICEQ-JO/quoli/issues/184), under [#142](https://github.com/ICEQ-JO/quoli/issues/142). Depends on delivered/contracted #138/#153/#156/#159 and Slice A manifest metadata (#177, `project_context_publish_manifest` / `project_context_read_manifest`).

This resolves how already-redacted source bytes are admitted into trusted project context before any hosted lens reads bytes. It does not implement endpoints, migrations, storage, UI, deploy, or billing.

## Status boundary

| Area | Status | Meaning |
| --- | --- | --- |
| Project control plane, delivery/ingest, evidence read, review state | Delivered/contracted in repo | Reuse patterns; no new trust model. |
| Slice A manifest metadata (`project_context_revisions`, publish/read manifest RPCs) | Delivered in migration/tests on this branch line | Inventory metadata only; no bytes/UI. |
| Source-byte admission runtime, private object storage, verified file metadata/read API | **Proposed (this doc)** | Requires implementation issues/review before code. |
| Hosted Code/Routes/Database/Infra byte-backed parity, graph/UI, deploy state | Not delivered | Out of scope. |

Nothing below is deployed, merged, or runtime-verified against managed Supabase/Vercel.

## Evidence inspected (this checkout)

- Contract/plan: `docs/project-context-contract.md`, `docs/project-first-saas-plan.md` (`origin/ICEQ-JO/project-saas-research`), `docs/saas-implementation.md`, `docs/architecture.md`, `docs/project-capture.md`, `docs/project-delivery.md`, `docs/project-service.md`.
- Delivered seams: `server/project-link.ts` (service URL/key validation, credentialed POST pattern, no body reflection), `server/redact.ts` (best-effort secret masking), `shared/project-delivery.ts` (bounded ids/redaction/stable event id), `server/project-outbox.ts` (durable queue/idempotent flush), `server/project-capture.ts` (explicit delivery-mode admission), `supabase/migrations/20261207090000_project_connections.sql` (credential hash/revoke/lock order), `supabase/migrations/20261207140000_project_context_manifest.sql` (manifest publish/read, path/sensitive/redaction checks, quotas, PT409 conflicts), `api/waitlist.ts` (only Vercel function present).
- No captured sessions, credentials, real source files, or private fixtures were read.

## Official references (checked 2026-12-08)

Verified facts (official docs):

| Topic | Verified fact | Source |
| --- | --- | --- |
| Standard Storage upload | Standard upload uses `multipart/form-data`; docs state "ideal for small files that are not larger than 6MB" and "up to 5GB files using the standard upload method" but recommend TUS for >6MB. | https://supabase.com/docs/guides/storage/uploads/standard-uploads |
| Signed upload URL | `createSignedUploadUrl` returns a token; client uploads with `uploadToSignedUrl`. Signed URL handling bypasses normal object policy check at upload/download time because Storage checked policy at URL creation (signed URLs). | https://supabase.com/docs/guides/storage/uploads/standard-uploads , https://supabase.com/docs/guides/storage/security/access-control |
| Signed URL revocation | "You can't revoke individual signed URLs. To revoke all signed URLs, rotate your project's URL signing key..." | https://supabase.com/docs/guides/storage/uploads/standard-uploads |
| Storage RLS | `storage.objects` RLS policies control upload/download/list/move/copy/update/delete and creating signed URLs; service key bypasses RLS. | https://supabase.com/docs/guides/storage/security/access-control |
| Edge Function limits | 256MB memory; wall clock 150s free / 400s paid; 2s CPU per request (does not include async I/O); request idle timeout 150s; function size 20MB bundled locally / 5MB server-side; no static-file deploy via API flag. | https://supabase.com/docs/guides/functions/limits |
| Vercel Functions limits | Default max duration 300s (Hobby/Pro/Enterprise default), Pro/Enterprise can configure higher (800s GA, 1800s beta with constraints); request body 4.5MB default, 20MiB public beta for Node/Python/Bun with fluid compute + 4GB memory + env opt-in; response body 4.5MB except streamed; memory default 2GB/1vCPU, max 4GB/2vCPU Pro/Ent; bundle 250MB (500MB Python). | https://vercel.com/docs/functions/limitations |

Inferences (from verified facts + repo constraints):

- A browser/client-signed Storage upload cannot satisfy "server verified before persistence" for redaction/size/hash/path binding by itself: the signed URL is a bearer upload capability and object bytes are stored before any trusted verification step.
- A SQL RPC cannot write Storage object bytes and cannot mint/verify Storage uploads as a trusted storage admission gate.
- Vercel Functions can host an HTTP endpoint, but using Vercel as the byte-admission runtime would add a second trusted runtime, require service-role/Storage credentials outside Supabase, and complicate MIT self-host parity. It is not the smallest complete choice for this slice.
- Supabase Edge Function + Postgres + private Storage keeps the trusted runtime in the same Supabase project model already used for RPCs/Auth/DB and is portable to self-hosted Supabase.

## Recommended choice (proposed)

**Choose:** Supabase Edge Function (`project-context-admit`) as the trusted admission runtime, Postgres as the metadata authority, and a private Supabase Storage bucket for admitted redacted text bytes. Client calls the Edge Function over HTTPS with bounded JSON; no direct client Storage upload in v1.

Why this is smallest/complete:

- Reuses existing project/source credential model (`qp_` credential hash, `project_sources.revoked_at`, project row lock pattern) and Slice A manifest membership checks.
- Puts verification and metadata publish in trusted infrastructure the service already owns (Supabase project). No new Vercel byte-handling endpoint, no service-role key in browser, no extra queue.
- Keeps MIT self-host path: same components exist in self-hosted Supabase (Postgres, Storage, Edge Functions). Vercel remains optional web host, not a required byte-admission dependency.
- Avoids signed-upload policy exception and signed-URL revocation gap.

### Alternatives considered

| Option | Verdict | Reason |
| --- | --- | --- |
| Bounded Postgres `bytea`/`text` in table row via RPC | Not recommended for Slice B bytes | Simple atomicity, but stores large source content in DB rows/WAL/backups, increases table bloat and read amplification, and makes export/cleanup/object lifecycle harder. Acceptable only as a tiny emergency fallback, not the default contract. |
| Client signed upload directly to Storage, then RPC "verify" | Reject | Bytes persist before verification; signed URLs are not individually revocable; client cannot self-verify; revocation/expiry race; fails "server verifies before persistence". |
| Quarantine signed upload + server copy/promote | Reject for v1 (explicit policy exception) | Better than direct publish but still persists unverified bytes in private quarantine, needs cleanup/expiry/scan workflow, and contradicts the required before-persistence rule. Only revisit as explicit owner-approved exception. |
| Vercel Function admission endpoint | Reject for v1 | Possible transport/runtime, but adds second trusted runtime and secrets surface; request/response limits are sufficient for 512KiB JSON but operationally unnecessary when Supabase Edge Functions already fit. |

## Proposed Slice B contract (exact)

### Object model (proposed, not migrated)

Private bucket: `project-context` (not public). Object keys are server-generated, immutable, and never client-controlled:

`projects/<project_id>/sources/<source_id>/revisions/<revision_id>/files/<sha256hex>.txt`

`<sha256hex>` is the server-computed SHA-256 hex of the stored admitted UTF-8 bytes after server redaction/normalization rules below.

Metadata table: `public.project_context_file_objects` (private, RLS enabled, no direct grants). One row per admitted manifest file path per revision:

- identity: `project_id`, `source_id`, `revision_id`, `path` (PK or unique on these four)
- binding/provenance: `revision_digest` (must match revision row), `client_content_sha256` (64 lowercase hex, required), `stored_sha256` (64 lowercase hex, server-computed)
- storage: `storage_bucket`, `storage_object` (server-generated key), `size_bytes` (stored bytes), `content_encoding` (`utf8`), `redaction_applied` boolean, `admitted_at`, `admitted_by` (`trusted-runtime-v1`)
- status: `admitted` only visible to readers (no `pending`/`unverified` rows exposed)

Constraints/checks: path shape matches manifest validator; size 0..524288; hashes lowercase hex; FKs to `project_context_revisions(project_id,source_id,revision_id)` and project/source pair. No raw content bytes in Postgres.

### Client responsibilities (before transmission)

- Capture only an explicitly selected git checkout root (existing `validateRepo`/realpath boundary).
- Build manifest first (Slice A). Only files present in manifest `files[]` are eligible.
- Exclude sensitive/binary/outside-root/symlink/git metadata before read/hash/transmit (existing manifest rules). Never transmit omitted paths.
- Read text bytes, enforce UTF-8 and max 512KiB before upload.
- Compute `client_content_sha256` over the exact UTF-8 bytes sent as `content_text` (client-side provenance; server recomputes).
- Send only bounded JSON to trusted endpoint. Do not upload directly to Storage. Do not log/print content.

Client redaction is required before transmission for known secret shapes (`shared/project-delivery.ts` redaction / `server/redact.ts` equivalent policy). Server redaction is still mandatory before persistence.

### Trusted admission endpoint (proposed)

`POST /functions/v1/project-context-admit` (Supabase Edge Function, service-role runtime). Runtime uses service role for Storage/DB operations; it never exposes service role to client.

Request JSON (exact keys):

```json
{
  "project_id":"<uuid>",
  "source_id":"<uuid>",
  "credential":"qp_<64 hex>",
  "revision_id":"<uuid>",
  "revision_digest":"sha256:<64 hex>",
  "path":"src/a.ts",
  "content_text":"...utf8...",
  "client_content_sha256":"<64 lowercase hex>"
}
```

Rules:
- `Content-Type: application/json`; reject unknown fields; max request body 1 MiB (defense in depth under Vercel/Supabase limits).
- `path` must be manifest-safe and must exist in the referenced manifest `files[]` entry; `old_path` is not uploadable content.
- `content_text` must be valid UTF-8 JSON string, <= 524288 bytes UTF-8, no NUL requirement beyond UTF-8/text policy (binary is excluded earlier).
- `client_content_sha256` must equal SHA-256 of `content_text` as received.

Validation/authorization sequence (server-side, in order):

1. Parse/shape/size limits (fail 400/413/415). No secret values echoed.
2. Verify `credential` against `project_sources.credential_hash` for `project_id/source_id`; reject revoked/missing/mismatch as generic auth failure (same posture as existing RPCs).
3. Lock project/source context in existing order (project row then source row) before publish decision; confirm source not revoked.
4. Load exact revision by `(project_id,source_id,revision_id)`; require `revision_digest` match and revision status `inventory_ready`.
5. Confirm `path` is an admitted manifest file entry (not omission, not sensitive, text=true, size bound). Reject if path absent or mismatched.
6. Recompute client hash; mismatch => 409 `content_hash_mismatch`.
7. Apply server redaction to `content_text` (`project_redact_text`/equivalent). Compute `stored_sha256` over stored UTF-8 bytes after redaction. Set `redaction_applied` by equality check.
8. Derive object key from project/source/revision/stored hash (never client key). If metadata row already exists for same path+revision with same stored hash and object exists, return duplicate.
9. Upload object to private bucket with `x-upsert:false` / no overwrite. Content type `text/plain; charset=utf-8`.
10. In a Postgres transaction: recheck revocation/revision/path binding, insert metadata row as `admitted` (or detect unique conflict) and commit.
11. Return success JSON. Do not return storage signed URLs.

Success response:

```json
{"schema_version":1,"project_id":"<uuid>","source_id":"<uuid>","revision_id":"<uuid>","path":"src/a.ts","status":"admitted","duplicate":false,"stored_sha256":"<64 hex>","redaction_applied":false}
```

Duplicate replay (same revision+path+stored hash): `duplicate:true`.

### Failure semantics / atomicity (no distributed transaction)

- **No Storage+Postgres atomic transaction exists.** Possible outcomes:
  - object upload fails before metadata insert: no admission; client may retry.
  - metadata insert fails after object upload (conflict/revoke/timeout): metadata not published; object may be orphaned.
  - metadata commits but response lost: client retry sees duplicate.
- **Readers only see published metadata rows.** No "pending/unverified readable" state.
- Orphan cleanup: trusted cleanup job (service role) deletes objects under owned prefixes that have no matching admitted metadata row and are older than a grace window (e.g. 24h). Cleanup is idempotent and project/source scoped.
- Revocation race: credential validity is checked before upload and rechecked before metadata commit. A revoke that wins before commit prevents publish; any object uploaded after revoke check but before commit becomes an orphan eligible for cleanup and is never exposed by metadata.
- No silent overwrite. Same key + different bytes is impossible because key includes stored hash; same key + same bytes is dedup.

### Owner read contract (proposed)

`project_context_read_file` (SECURITY DEFINER RPC, authenticated owner only, no source credential) returns metadata and a short-lived server-generated download URL only for an admitted row:

- input: `p_project_id`, `p_source_id`, `p_revision_id`, `p_path`.
- auth: `auth.uid()` must own project; missing/foreign => generic not found.
- returns only when admitted metadata row exists and belongs to project/source/revision.
- signed download URL TTL <= 300 seconds; no listing endpoint in v1; no public bucket.

Alternative (later): Edge Function read proxy streams bytes after same owner check; avoids signed URL but costs function bandwidth. Either way, unadmitted objects are never exposed.

### Retention, deletion, export, cleanup

- Retention follows project lifecycle; deleting a project cascades metadata rows (FK) and schedules storage prefix deletion.
- Source revoke blocks new admission immediately (credential check + pre-commit recheck). Existing admitted bytes remain project data until project/source retention policy deletes them.
- Export: owner export includes metadata manifest and admitted bytes by stable object key + stored hash. No unadmitted/orphan objects.
- Delete: deleting a revision/source/project removes metadata first-class; object cleanup job removes matching prefixes; failures are retryable and observable (no silent success claim).
- Orphan cleanup: only server-owned job may delete orphan objects; requires age > grace window and no metadata row. Never delete objects referenced by admitted metadata.

### Limits / quotas (proposed)

| Limit | Value | Enforcement |
| --- | ---: | --- |
| Manifest JSON (Slice A, landed) | 1 MiB | RPC |
| Admitted file size | 512 KiB UTF-8 | client + Edge Function + DB check |
| Request body | <= 1 MiB JSON | Edge Function (before parse/accept) |
| Max files admitted per revision | <= 5000 and only files in manifest | path membership check |
| Max stored bytes per revision | <= 512 MiB (sum of admitted file sizes; same ceiling as manifest accounting) | DB transaction check |
| Max stored bytes per project | 256 MiB initial cap (configurable) | DB transaction check |
| Admission rate | 60 files/min/source initial (token bucket) | trusted runtime / DB counter |
| Download URL TTL | 300s | read RPC/runtime |

All limits fail closed with explicit errors (`413/400/409/429` style mapped by runtime; DB uses 22023/54000/23505 as appropriate). No truncation.

### Redaction and parser effect (honest)

- `redact()` / `project_redact_text` is best-effort pattern masking, not proof of complete secret removal. It may miss unknown secret formats and may false-positive on non-secret tokens.
- Client must still exclude sensitive names/paths before read. Server rejects sensitive-name paths and redaction-masked path strings.
- Because server redaction can replace matched substrings with `[redacted]`, admitted bytes may differ from original source bytes. This is intentional and must be visible in metadata (`redaction_applied`, `stored_sha256`).
- Parser/lens effects: masked content can break parsing, type resolution, route/schema extraction, or line-accurate mapping. Downstream graph/readers must treat admitted content as redacted evidence, not source-of-truth original code. Coverage/omission/redaction counts must remain explicit.
- Hash semantics: `client_content_sha256` = hash of bytes client sent; `stored_sha256` = hash of bytes actually stored after server redaction. Both are recorded.

### Plaintext transport/memory/logging (honest)

- Bytes cross the network as HTTPS request payload to the Edge Function (TLS in transit). They are plaintext to that trusted runtime in memory during validation/redaction.
- Runtime must not log request bodies, file contents, credentials, or signed URLs. Logs may include project/source/revision ids, path hash/prefix, sizes, status, and error class.
- Vercel/Supabase platform logs and infrastructure may retain operational metadata; this design avoids intentional content logging but cannot prove zero platform memory/log exposure beyond configured application behavior.
- No raw unredacted bytes are intentionally persisted. The only persisted bytes are server-redacted admitted objects and their metadata.

### SQL / trusted-runtime responsibilities (proposed)

| Responsibility | Where |
| --- | --- |
| Credential/revocation/project-source binding, manifest/revision existence, path membership, quotas, metadata row atomic publish | Postgres (SECURITY DEFINER helpers / transaction) |
| Request parsing, size/body limit, UTF-8 validation, server redaction, hash computation, Storage put/delete-orphan call, response shaping | Trusted Edge Function runtime |
| Private object bytes at rest, object key namespace | Supabase Storage private bucket |
| Owner read auth + short-lived download URL issuance | Postgres RPC or Edge Function (owner auth) |
| Orphan cleanup | Trusted scheduled job (Edge Function/cron with service role), idempotent |

## Synthetic acceptance / test matrix (proposed)

No real credentials/private source data. Use disposable DB + synthetic fixtures; mock/fake Storage interface for unit tests.

1. Auth: wrong credential, revoked source, wrong project/source pair, missing owner => generic failure; no secret echoed.
2. Binding: revision_id/digest mismatch, path not in manifest, omission/sensitive path, renamed old_path upload attempt => rejected.
3. Validation: oversize body/file, invalid UTF-8, bad hash, unknown fields, non-JSON, NUL/binary policy => 4xx.
4. Redaction: server redacts token-shaped content; `redaction_applied=true`; stored hash differs from client hash when redaction changed bytes.
5. Idempotency: same revision+path+same stored bytes replay => duplicate, no extra object/row.
6. Conflict: same revision+path different stored bytes => conflict, no overwrite.
7. Revoke race: revoke before commit prevents metadata publish; no readable admitted row.
8. Publish/cleanup ordering: simulated metadata failure after upload leaves no published row; cleanup removes orphan only when no metadata and grace elapsed.
9. Reads: owner can read admitted row; other owner/anon cannot; unadmitted object has no metadata/read.
10. Quotas: per-file, per-revision, per-project, rate limit enforced.
11. Manifest/counter integrity: admitted count/bytes reconcile with manifest.

## Demonstrable M implementation slices (proposed)

### Slice B1 — Admission schema + DB publish helpers (M)
User value: DB can atomically publish/deny admitted file metadata for a manifest file with quota/idempotency/revoke checks (no runtime yet).
Deliverables: migration for `project_context_file_objects`, publish/read metadata RPC/helpers, pgTAP tests, doc update.
Acceptance: tests 1,2,5,6,8(metadata side),9(metadata),10 pass on disposable DB.

### Slice B2 — Trusted Edge Function admission (M)
User value: a selected admitted text file can be uploaded through trusted runtime and becomes owner-readable only after verified publish.
Deliverables: `supabase/functions/project-context-admit/index.ts`, storage bucket/policy config, fake-storage unit tests + integration harness, client caller stub, docs.
Acceptance: tests 1-10 pass with synthetic fixtures; no signed client upload; no raw content logs.

### Slice B3 — Owner read + orphan cleanup (M)
User value: owner can read admitted bytes; failed partial admissions are cleaned without exposing orphans.
Deliverables: read endpoint/RPC, cleanup job/function, tests for revoke/read/cleanup/export metadata.
Acceptance: admitted bytes readable by owner only; orphan removed after grace; revoked-source new admission denied.

## Outstanding owner/external choices (only where unavoidable)

1. **Managed Supabase Storage/Edge Functions availability in target deployment** (external): confirm bucket + Edge Function deployment is enabled in the chosen Supabase project/self-host stack. Docs-only decision here assumes standard Supabase project capabilities.
2. **Per-project byte cap** (owner/product): proposed initial 256 MiB/project; adjust with cost evidence before rollout.
3. **Whether redaction-changed content is acceptable for v1 lenses** (owner/product): proposed yes, with explicit `redaction_applied`/coverage caveats; if exact-source bytes are required, that conflicts with pre-persistence redaction.

No other owner choice is required to start B1.

## Non-goals / rejections

- No signed direct-to-Storage client upload in v1.
- No claim of distributed Storage+Postgres atomicity.
- No unredacted quarantine exception.
- No graph/UI/billing/deploy work.
- No new Vercel byte-admission endpoint.
