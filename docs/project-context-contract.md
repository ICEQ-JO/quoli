# Project context contract (Phase 2 / #142)

Date: 2026-12-07. Status: **implementation contract proposal (no code landed)**.
Issue: [#142](https://github.com/ICEQ-JO/quoli/issues/142). Depends on delivered
control plane #138 and delivery #152/#153/#156; follows accepted direction in
`docs/project-first-saas-plan.md` (read from `origin/ICEQ-JO/project-saas-research`).

This defines the next durable hosted source/context artifact boundary before
storage code is written. It is project-only, evidence-first, and bounded. It
does not claim hosted Code/Routes/Database/Infra parity, real-provider deploy
state, or that redacted source equals the original source.

## Evidence inspected (this checkout)

- Product/plan: `docs/vision.md`, `docs/mvp.md`, `docs/architecture.md`,
  `docs/project-first-saas-plan.md` (accepted research branch, artifact sections),
  `docs/project-service.md`, `docs/project-capture.md`, `docs/project-delivery.md`,
  `docs/project-evidence-read.md`.
- Delivery/control plane: `shared/project-delivery.ts`, `server/project-capture.ts`,
  `server/project-outbox.ts`, `server/project-link.ts`, `supabase/migrations/20261207090000_project_connections.sql`,
  `supabase/migrations/20261207100000_project_ingest.sql`,
  `supabase/migrations/20261207110000_project_evidence_read.sql`.
- Local source readers (filesystem/Git dependent): `server/codegraph/build.ts`,
  `server/codegraph/index.ts`, `server/codegraph/extract.ts`,
  `server/codegraph/resolve.ts`, `server/codegraph/schema.ts`,
  `server/codegraph/sql.ts`, `server/codegraph/stack.ts`,
  `server/code.ts`, `server/infra.ts`, `server/gitstate.ts`, `server/codegraph.ts`.
- Privacy boundary: `server/redact.ts` (secret-pattern mask; best effort).

No captured sessions, credential files, real user sources, or private fixtures were read.

## 1) Revision identity (proposed)

Every admitted source/context artifact set is identified by an immutable
**Source Revision** owned by one project source.

Required identity fields:

| Field | Meaning |
| --- | --- |
| `project_id`, `source_id` | Authorization scope (derived from verified source grant, never client-selected cross-project). |
| `revision_id` | Server-stored UUID for this admitted revision record. |
| `root_kind` | `git-checkout` (v1). |
| `head_commit` | `git rev-parse HEAD` or `null` (no commits/unborn HEAD). |
| `merge_base` | Optional; for later PR/compare use, `null` in v1. |
| `tracked_manifest_hash` | SHA-256 over canonical tracked-file manifest (below). |
| `worktree_hash` | SHA-256 over canonical worktree-state manifest including dirty/untracked/rename/delete state. |
| `revision_digest` | SHA-256 over canonical revision envelope (`root_kind`, `head_commit`, `tracked_manifest_hash`, `worktree_hash`, policy version). Stable dedupe key candidate. |
| `recorded_at` | Client capture time (ISO tz). |
| `received_at` | Server receipt time. |
| `policy_version` | Capture/redaction/exclusion policy version used. |

Canonical tracked manifest entry (sorted by repo-relative POSIX path):

```json
{"path":"src/a.ts","kind":"tracked","blob_sha":"<git blob sha>","size_bytes":123,"mode":"100644"}
```

Canonical worktree manifest entry:

```json
{"path":"src/a.ts","state":"modified|added|deleted|renamed|untracked|typechange|conflicted","tracked_blob_sha":"...|null","content_sha256":"sha256:...|null","size_bytes":123,"old_path":"...|null"}
```

Rules:
- **Committed clean file** identity is `head_commit + blob_sha + path`.
- **Dirty tracked file** is not identified by `head_commit` alone; `content_sha256`
  and `worktree_hash` change. The artifact references the dirty content object.
- **Untracked file** has `tracked_blob_sha=null`, `state=untracked`, content hash/object.
- **Rename** keeps `old_path` and new `path`; do not count as delete+add without rename fact.
- **Delete** is a manifest tombstone (`state=deleted`, no content object unless
  deleted-content snapshot is explicitly included by policy; v1 records absence).
- **Missing/unreadable/excluded/oversized** files are explicit manifest entries with
  `state=excluded|missing|oversized|unreadable` and no fabricated content hash.
- Hash is **dedupe/integrity**, not authorization. A hash match never grants read/write
  across projects/sources. Storage keys are scoped by `project_id/source_id/revision_id`.

## 2) Artifact classes (proposed, versioned)

All artifacts are immutable objects addressed by content hash and scoped by project/source.

| Artifact | Purpose | Produced from |
| --- | --- | --- |
| `source.manifest.v1` | Canonical file inventory + revision identity + coverage/counters. | Git status/ls-files + bounded file stats. |
| `source.file.v1` | Redacted text content for admitted files (or explicit omission marker object). | Local file bytes after policy/redaction. |
| `codegraph.facts.v1` | Normalized graph facts (files/symbols/edges/routes/tables/stack/coverage). | Existing `server/codegraph/*` pure extract/resolve logic over admitted file set. |
| `infra.facts.v1` | Config-derived services/links/checks evidence (no live metrics). | Existing `server/infra.ts` detectors over admitted config files. |
| `git.context.v1` | Bounded branch/remotes/commit metadata and selected commit/file diffs needed by Git lens. | Existing `server/gitstate.ts`-shaped data, captured at revision. |

`codegraph.facts.v1` / `infra.facts.v1` may be omitted until their source artifacts exist.
No artifact may claim completeness when manifest coverage is partial.

## 3) Manifest, provenance, and fact basis

Manifest (required) fields:

```json
{
  "schema_version": 1,
  "project_id": "uuid",
  "source_id": "uuid",
  "revision": { "revision_id": "uuid", "revision_digest": "sha256:...", "head_commit": "...|null", "worktree_hash": "sha256:..." },
  "policy_version": "project-context-v1",
  "files": [/* entries */],
  "coverage": {
    "file_count": 0, "admitted_count": 0, "excluded_count": 0, "oversized_count": 0,
    "missing_count": 0, "unreadable_count": 0, "total_bytes": 0, "admitted_bytes": 0
  },
  "omissions": [{"path":"...","reason":"sensitive|oversized|binary|symlink|outside-root|unreadable"}],
  "artifacts": [{"kind":"source.file.v1","path":"...","content_sha256":"sha256:...","storage_ref":"...","redacted":true}]
}
```

Provenance rules:
- Every derived fact carries `basis=derived`, `revision_id`, `revision_digest`, and
  source `path`/line evidence where available.
- Source text artifacts carry `basis=recorded` (captured file content) plus redaction
  metadata (`redacted=true`, `policy_version`).
- Missing/unknown remains `null`/omitted; never coerce to empty graph/file.
- UI/API responses must label revision and coverage (`complete`/`partial`/`omitted`).

## 4) Authorization and private storage references

- **Authority** is the existing project-source grant model (#138): hashed `qp_`
  credential, project/source bound, revocable, server-side verified. Content hashes
  and object keys do not authorize access.
- **Upload/read** uses owner/source-scoped server endpoints (RPC or edge function)
  that mint short-lived signed upload/download URLs for Supabase private object
  storage buckets. Clients never get broad bucket list/read rights.
- **Storage ref** is an opaque server-issued reference (`bucket + project/source/revision/object key`)
  stored in Postgres metadata; never a public URL. Refs are project-scoped.
- **Revocation**: revoked source cannot upload new artifacts; existing artifacts remain
  owner-readable unless explicitly deleted by owner action.
- **No new credentials in payloads**. Source credential only authenticates transport.

## 5) Atomic publication / read consistency

Use a two-phase publish:

1. Upload immutable objects (content-addressed). Re-uploads of identical scoped objects are idempotent.
2. Call `project_context_publish` (name TBD) with manifest metadata + object refs +
   expected `revision_digest`/source identity. Server validates auth/bounds, inserts
   revision row + manifest/object rows in one transaction, then marks revision `ready`.

Visibility rules:
- Readers see only `ready` revisions.
- A failed/partial upload leaves no visible `ready` revision.
- `latest_ready` pointer for `(project_id, source_id)` advances atomically after ready insert.
- Reads resolve by explicit `revision_id` or `latest_ready`; never mix objects from
  different revisions in one response.
- Concurrent publishes: same digest => idempotent success; different digest => new
  revision (append-only history), `latest_ready` moves to the committed publish.

## 6) Retry / replay / revoke / retention / size / coverage

- **Retry/replay**: object uploads keyed by scoped content hash are safe to retry.
  Publish RPC is idempotent by `(project_id, source_id, revision_digest)`.
- **Stale client**: publish with unknown/expired upload refs or missing objects fails
  with a recoverable error; no partial ready state.
- **Revoke**: after revoke, publish/read-upload-url endpoints deny new writes; already
  admitted revisions remain readable by owner until deleted.
- **Retention**: v1 keeps latest N ready revisions per source (suggest 20) and
  revisions referenced by review/session evidence; deletion removes manifest rows then
  unreferenced objects. (Exact N/GC job is implementation detail.)
- **Size bounds (initial, conservative)**: max admitted file 512 KiB (matches codegraph
  scan bound), max manifest entries 5,000 code files / 50,000 listed paths metadata,
  max artifact payload per object 4 MiB, max publish request body small (refs/metadata only).
  Oversized => omission record, not truncation-in-place.
- **Coverage failure**: if limits are hit, publish can still succeed as `partial` with
  explicit counters/omissions; downstream lenses show partial coverage and disable
  claims requiring missing data.

## 7) Redaction, exclusion, and boundary rules

Before persistence/transmission (client side) and again at server trust boundary:

- **Never admit**: `.env*`, private keys/certs (`*.pem`, `*.key`, `id_rsa*`), credential
  files, secret stores, `.git` internals, binary blobs, files outside selected root,
  symlink targets resolving outside root.
- **Redact text** with existing `redact()` patterns before object upload as best-effort
  defense; record `redacted=true`. Redaction may change bytes.
- **Hash meaning**: `content_sha256` is the hash of the admitted/redacted bytes actually
  stored (or of raw bytes only when policy explicitly marks `redacted=false`; default
  is redacted). It is for dedupe/integrity/audit of stored artifact, **not** proof of
  equality to original workspace file.
- **No silent downgrade**: excluded/redacted/missing/oversized files cannot appear as
  empty successful parses. Graph facts from partial input carry `truncated/coverage`.
- **Selected root only**: reuse project-capture root validation (`validateRepo`, realpath,
  git top-level). Nested independent repos/worktrees require explicit separate binding.

## 8) Reuse map (existing code)

### Reusable now (pure/deterministic or contract-reusable)

| Existing | Reuse | Notes |
| --- | --- | --- |
| `server/project-link.ts` (`loadProjectLink`, `projectService`, `readProjectReply`) | Authenticated source/project binding and service endpoint resolution. | Already used by outbox/flush. |
| `shared/project-delivery.ts` envelope style / `server/project-outbox.ts` patterns | Stable IDs, redaction-before-persist, root masking, bounded payloads, idempotent replay/audit fields. | Reuse patterns; do not overload event ingest table for source blobs. |
| `server/redact.ts` | Best-effort secret masking for text artifacts. | Keep best-effort wording. |
| `server/codegraph/extract.ts`, `resolve.ts`, `schema.ts`, `sql.ts`, `stack.ts` | Pure graph extraction/resolution from in-memory file text. | Can run over admitted artifact contents. |
| `server/infra.ts` detectors (`parseCompose`, dockerfile/terraform/github-actions/package/ci parsing) | Reusable detection logic after file-content adapter. | Needs a content reader abstraction; current `files()` reads disk. |
| `server/gitstate.ts` pure helpers (`describeRemote`, `reportedCommits`, `parseLimit`) | Reusable parsing/normalization. | Command execution parts need artifact input. |
| `server/code.ts` pure helpers (`resolveImports`, status/diff parsing shapes) | Reusable for compatibility projections. | File listing/reading is local. |
| Supabase migration/RPC conventions (#138/#153/#159) | SECURITY DEFINER, project lock/order, fail-closed validation, idempotent ack style. | Apply to publish/read RPCs. |

### Filesystem/Git-dependent (need artifact adapters)

| Existing | Local assumption | Adapter needed |
| --- | --- | --- |
| `server/codegraph/build.ts` (`git`, `dirtyPaths`, `statSync`, `readText`, `realpathSync`, cache on disk) | Live checkout, git CLI, local cache files. | `RevisionSource` adapter providing manifest entries + file bytes + revision metadata; cache keyed by `revision_digest`. |
| `server/codegraph/index.ts` (`locations`, worker) | Local grammar/runtime files and worker. | Same worker can run if fed artifact content; runtime/grammar packaging unchanged. |
| `server/code.ts` (`codeMap`, `gitStatus`, `diffStat`) | `git ls-files/status/diff`, local reads. | Build from manifest + file artifacts; status/diff from `git.context.v1`. |
| `server/infra.ts` (`files()`, `dockerMetrics`) | Walk/read local repo, run Docker CLI. | Config artifacts only; Docker metrics remain local-only/unavailable in hosted view. |
| `server/gitstate.ts` (`git`, `commitDetail`, `lastFetch`) | Git CLI over checkout. | Read from `git.context.v1`/commit artifacts; no live git on hosted server. |
| `server/ingest.ts` (`git()`, repo root/transcript discovery) | Local git/transcript paths. | Not used for source artifact publication; keep capture boundary separate. |

## 9) Small synthetic measurement (feasible)

Temporary local repo generated from synthetic text only (no private project copy),
measured 2026-12-07 on this Linux container with Node 22 using existing
`buildCodeGraph` and repo WASM grammars:

- Fixture: 80 TS modules + 1 route + 1 query + 1 SQL schema + 1 dirty tracked edit +
  1 untracked TS file, plus excluded `node_modules/pkg/index.ts`, an outside-root
  symlink, and a `.env` file.
- Result: 84 files, 82 symbols, 161 edges, 2 tables, 0 routes detected, truncated=false.
- Serialized graph JSON: 35,672 bytes.
- Timing: first build 188 ms (`parsed=83,cached=0,skipped=1`); second build 58 ms.
- Boundary observations: `node_modules` excluded, outside symlink not included, `.env`
  not included by codegraph scan (extension not selected) — confirms need for explicit
  sensitive-path exclusion in source-manifest policy, not reliance on graph file filters.

This is a tiny synthetic bound, not a real-repo performance claim. It supports that
manifest/graph facts for a small revision are compact and that cache/revision identity
must distinguish dirty/untracked state.

## 10) Proposed M-sized implementation slices

### Slice A (first, smallest durable artifact read/write) — "Project context manifest publish/read"

User value: a connected project can durably publish one admitted source manifest for a
selected checkout revision and read it back by owner auth; no hosted lens behavior yet.

Owned files (exact):
- `supabase/migrations/<ts>_project_context_manifest.sql`
- `supabase/tests/project_context_manifest.test.sql`
- `scripts/test-project-context-manifest.sh`
- `docs/project-context-contract.md` (update delivered behavior/limits)

RPC contracts (proposed):
- `project_context_publish_manifest(p_project_id uuid, p_source_id uuid, p_credential text, p_manifest jsonb)`
  - auth: source credential (same as ingest) for write; project/source bound.
  - validates schema/policy, revision digest, bounds, path safety, omission metadata.
  - idempotent on same `(project_id,source_id,revision_digest)`.
  - returns `{schema_version:1,project_id,source_id,revision_id,revision_digest,status:"ready"|"duplicate"}`.
- `project_context_read_manifest(p_project_id uuid, p_revision_id uuid default null)`
  - auth: owner (`auth.uid()`), no source credential.
  - returns latest ready or specific revision manifest metadata (no raw file bytes yet).

Dependencies: #138, #152 contract conventions.
Non-goals: object storage upload, file bytes, graph facts, UI, git diff artifacts.
Acceptance/tests: pgTAP for owner isolation, credential auth, bad paths/symlink/outside-root
markers rejected as admitted content, idempotent replay, conflict on same digest with
different manifest, ready-only reads, revoked source cannot publish.
Privacy: no secrets/paths outside root admitted; manifest stores omission reasons, not
excluded file contents.

### Slice B — "Bounded source file artifact admission"

User value: admitted redacted source/config files for a ready manifest revision can be
uploaded and read back consistently for hosted analysis.

Owned files:
- `supabase/migrations/<ts>_project_context_objects.sql`
- `supabase/tests/project_context_objects.test.sql`
- `scripts/test-project-context-objects.sh`
- `server/project-context.ts` (client-side packer/uploader; bounded)
- `server/project-context-cli.ts` (explicit `project context publish <repo>` command)
- `tests/project-context.test.ts`
- `docs/project-context.md`

Contracts:
- `project_context_begin_upload(p_project_id uuid, p_source_id uuid, p_credential text, p_revision_digest text, p_objects jsonb)`
  - returns signed upload refs for missing objects only.
- `project_context_publish_revision(p_project_id uuid, p_source_id uuid, p_credential text, p_revision jsonb)`
  - verifies objects exist, manifest/object refs match digest/bounds, atomically marks ready.
- `project_context_read_file(p_project_id uuid, p_revision_id uuid, p_path text)` (owner-only)
  - returns admitted redacted text or explicit omission/not-admitted status.

Dependencies: Slice A.
Non-goals: codegraph/infra facts, UI lenses, background daemon, automatic full-repo scan.
Acceptance/tests: synthetic repo fixture upload; dirty/untracked/delete/rename represented;
outside-root/symlink/sensitive paths excluded; redaction before upload; replay safe;
partial-manifest publish allowed with explicit omissions; revoked source blocked.
Privacy: private bucket, scoped refs, no public URLs, no credential in logs.

### Slice C — "Code graph facts from admitted artifacts"

User value: hosted Code lens can load a bounded graph for an admitted ready revision
without local filesystem access.

Owned files:
- `server/codegraph/artifact-source.ts` (adapter implementing manifest+content reads)
- `server/codegraph/build.ts` (accept source adapter / revision digest cache key)
- `server/codegraph/index.ts` / `worker.ts` (wire adapter mode)
- `server/routes/project-codegraph.ts` or existing route wiring (owner-auth, revision id)
- `web/src/api.ts` + `web/src/lenses/code/*` (read hosted artifact graph when in hosted mode)
- `tests/codegraph-artifact.test.ts`
- `docs/code-journey.md` (limits/provenance update)

Dependencies: Slices A+B.
Non-goals: Infra live metrics, Git PR/CI, real-time reindex daemon, SQL execution.
Acceptance/tests: same synthetic fixture graph produced from artifacts equals local
fixture graph for admitted files; omitted files produce partial coverage, not empty
success; revision id stable; no local path reads in hosted mode.
Privacy: graph facts derived only from admitted redacted artifacts.

## Boundaries / remaining parity

- This contract does **not** make hosted Code/Routes/Database/Infra complete. It defines
  how source/context becomes durable input.
- Docker/runtime metrics remain local-only until an explicit runtime-ingest contract exists.
- Git lens needs `git.context.v1` artifacts (branch/commit/diff snapshots) before hosted parity.
- Search/index freshness, large-repo chunking, binary/generated asset policy, and deletion GC
  need follow-up issues after Slice A proves the storage contract.
