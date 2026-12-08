# Project context contract (Phase 2 / #142)

Date: 2026-12-07. Status: **Slice A contract + metadata RPC landed in this branch; bytes/UI not landed**.
Issue: [#142](https://github.com/ICEQ-JO/quoli/issues/142), [#177](https://github.com/ICEQ-JO/quoli/issues/177). Depends on delivered
control plane #138 and delivery #152/#153/#156; follows accepted direction in
`docs/project-first-saas-plan.md` (read from `origin/ICEQ-JO/project-saas-research`).

This defines the next durable hosted source/context boundary before storage code.
It is project-only, evidence-first, bounded. It does not claim hosted
Code/Routes/Database/Infra parity, real-provider deploy state, or that redacted
content equals original source.

## Status boundary (required)

| Area | Status | Meaning |
| --- | --- | --- |
| Complete project-scoped Quoli SaaS + same OSS self-host, full project evidence in service | **Approved architecture direction** (owner 2026-12-07, recorded in research/vision) | Target; not delivered. |
| Project control plane, delivery/ingest, evidence read, review state | **Delivered/contracted in repo** (see evidence) | Reuse these patterns; no new trust model. |
| Revision identity vocabulary, artifact classes, redaction/storage principles in this doc | **Proposed** | Needs implementation issues/review before code. |
| Slice A schema/RPC below | **Delivered in migration/tests (this branch)** | Durable manifest metadata publish/read only; no file bytes, no UI. |
| Object storage signed URLs, server-side byte verification, GC, context-ready publication | **Unsolved / explicit decision required** | Must not be implemented by guessing. |

The metadata schema/RPC is implemented and reviewed in this branch. No source-byte
storage, capture client or hosted lens UI is implemented by this slice. Nothing
has been deployed or merged.

## Evidence inspected (this checkout)

- Product/plan: `docs/vision.md`, `docs/mvp.md`, `docs/architecture.md`,
  `docs/project-first-saas-plan.md` (`origin/ICEQ-JO/project-saas-research`),
  `docs/project-service.md`, `docs/project-capture.md`, `docs/project-delivery.md`,
  `docs/project-evidence-read.md`.
- Delivery/control plane: `shared/project-delivery.ts`, `server/project-capture.ts`,
  `server/project-outbox.ts`, `server/project-link.ts`,
  `supabase/migrations/20261207090000_project_connections.sql`,
  `supabase/migrations/20261207100000_project_ingest.sql`,
  `supabase/migrations/20261207110000_project_evidence_read.sql`.
- Local source readers: `server/codegraph/build.ts`, `server/codegraph/index.ts`,
  `server/codegraph/extract.ts`, `server/codegraph/resolve.ts`,
  `server/codegraph/schema.ts`, `server/codegraph/sql.ts`, `server/codegraph/stack.ts`,
  `server/code.ts`, `server/infra.ts`, `server/gitstate.ts`.
- Privacy boundary: `server/redact.ts` (best-effort secret-pattern masking).

No captured sessions, credential files, real user sources, or private fixtures were read.

## 1) Revision identity (proposed vocabulary)

A **source revision** is an immutable metadata record owned by one project source.
It describes one admitted capture attempt for one checkout state.

Required identity/provenance fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `project_id` | uuid | Project scope; server derives authority from verified credential/owner, not client-chosen cross-project access. |
| `source_id` | uuid | Bound source; all reads/writes scoped by project+source. |
| `revision_id` | uuid | Server-generated immutable row id. |
| `revision_digest` | text | `sha256:` + 64 lowercase hex over canonical manifest JSON bytes (defined in Slice A). Dedupe/integrity only, not authorization. |
| `root_kind` | text | `git-checkout` (v1). |
| `head_commit` | text/null | `git rev-parse HEAD` output recorded by client, or null. Client provenance only unless server verifies separately. |
| `worktree_state` | text | `clean`/`dirty`/`unknown` as recorded by client from local git status. |
| `policy_version` | text | `project-context-manifest-v1`. |
| `client_recorded_at` | timestamptz | Client capture time (explicit tz). |
| `received_at` | timestamptz | Server receipt time. |
| `client_sequence` | bigint | Monotonic per source client counter (>=1, safe integer). |

Rules:
- A revision row is **inventory metadata only** until content objects are verified by
  a trusted runtime. It must not be named or treated as "ready for hosted lens parity".
- Replay identity is `(project_id,source_id,client_sequence)`. Repeating the same
  normalized manifest and recorded time returns the original row; changing either
  at that sequence fails with `PT409`. A new sequence creates a new capture even
  when its content digest matches an older capture (for example a reverted tree).
- Digest identifies canonical inventory content, not retry identity or authority.
- Latest selection is per source by highest `client_sequence`; late admission of
  an older capture cannot replace a newer one. Sequence is source-recorded order,
  not proof of current disk state. A future capture client must durably allocate
  this counter; a reset requires a new source binding.
- Cross-source isolation: a revision/read pointer is valid only for its
  `(project_id,source_id)` pair. Project-level "latest" is ambiguous when multiple
  sources exist and must not be exposed without explicit `source_id`.

## 2) First implementation increment (proposed): Slice A manifest metadata

Coordinator verification reran the final harness with all preceding project
evidence/session/review migrations installed: 75 assertions, missing-finish,
SQL-error and nonzero-child canaries, count/project/byte boundaries and all four
observed-blocking races passed. The disposable database was confirmed removed.
Cleanup now fails visibly if its owned database cannot be dropped; isolated
cleanup canaries also confirmed prior failure exit codes remain preserved.
The worker additionally reran the grant, ingest, session and review suites on
separate disposable databases. Managed Supabase/Auth/Storage remains unverified.

**Delivered (Slice A, #177, this branch):** `supabase/migrations/20261207140000_project_context_manifest.sql` adds `public.project_context_revisions` + RPCs `project_context_publish_manifest` / `project_context_read_manifest`; verified by `supabase/tests/project_context_manifest.test.sql` via `scripts/test-project-context-manifest.sh` (disposable DB, no_plan/finish + canaries). Harness evidence: 75 pgTAP assertions pass (no_plan/finish + missing-finish/SQL-error/nonzero-no-ERROR canaries) and overlapping two-session race checks pass with advisory+pg_blocking_pids observed blocking: duplicate same-sequence (both ack inventory_ready, waiter duplicate=true, 1 row), conflicting same-sequence (holder committed, waiter PT409, 1 row), revoke-vs-publish (holder revoke committed, waiter publish denied 28000), quota boundary (holder admitted 200th, waiter 54000, 200 rows). SQL boundary checks cover 5001-entry count, project 500 cap, and 64MiB manifest-bytes cap. No file bytes/storage/UI.

User value: a connected project can durably publish and read back one bounded
source-manifest metadata record for a selected checkout revision (inventory of
admitted paths/omissions/counters), with no file bytes and no hosted lens behavior.

### A.1 Storage (exact schema intent)

Migration: `supabase/migrations/<timestamp>_project_context_manifest.sql`
(one migration; additive).

Table `public.project_context_revisions` (private, RLS enabled, no direct grants):
- `project_id uuid not null references public.projects(id) on delete cascade`
- `source_id uuid not null`
- `revision_id uuid not null default gen_random_uuid()`
- `revision_digest text not null` check `^sha256:[0-9a-f]{64}$`
- `root_kind text not null` check in (`git-checkout`)
- `head_commit text null` check null or full 40/64 lowercase hex characters
- `worktree_state text not null` check in (`clean`,`dirty`,`unknown`)
- `policy_version text not null` check = `project-context-manifest-v1`
- `manifest jsonb not null`
- `file_count integer not null` 0..5000 (files plus omissions combined)
- `admitted_count integer not null` 0..5000
- `omission_count integer not null` 0..5000
- `total_bytes bigint not null` 0..536870912 (512 MiB declared upper bound for inventory accounting)
- `client_recorded_at timestamptz not null`
- `client_sequence bigint not null` check 1..9007199254740991
- `received_at timestamptz not null default now()`
- primary key `(project_id, source_id, revision_id)`
- unique `(project_id, source_id, client_sequence)`
- foreign key `(project_id, source_id)` to `public.project_sources(project_id, id)` (or equivalent enforced pair)
- latest lookup uses the unique source-sequence index in descending order

No source credential hash/plaintext, no file content bytes, no public URLs.

### A.2 Canonical manifest JSON (exact, no ellipsis)

The server computes `revision_digest` as `sha256:` plus lowercase hex SHA-256 of
UTF-8 `p_manifest::jsonb::text` after validation. PostgreSQL JSONB normalization
defines this v1 digest; input key order/whitespace do not matter. Array order is
validated below. Clients use the returned digest, never reproduce a supposed
cross-language canonical encoder. This metadata hash is not a source-byte hash.

Top-level object (required keys only):
```json
{
  "schema_version": 1,
  "policy_version": "project-context-manifest-v1",
  "root_kind": "git-checkout",
  "head_commit": null,
  "worktree_state": "unknown",
  "files": [],
  "omissions": []
}
```

`files[]` entries (sorted lexicographically by `path`, unique `path`), admitted inventory only:
```json
{"path":"src/a.ts","kind":"tracked","blob_sha":null,"size_bytes":123,"text":true,"old_path":null}
```
- `path`: repo-relative POSIX, 1..512 Unicode code points, no backslash, leading
  slash, control characters, colon or empty/`.`/`..` path segments. Whitespace
  and apostrophes in ordinary names remain valid. Sort by PostgreSQL `COLLATE "C"`.
- `kind`: `tracked|untracked|modified|added|deleted|renamed|conflicted|typechange`.
- `blob_sha`: full 40/64 lowercase hex Git object ID or null; client provenance only.
- `size_bytes`: integer 0..524288 (512 KiB admitted-file bound for future content slices; inventory records observed size).
- `text`: true for admitted text inventory; deleted entries require false,
  size_bytes=0 and blob_sha=null. Binary files are omissions in v1.
- `old_path`: non-null safe non-sensitive path only for `renamed`; null otherwise.
  Its meaning is client-recorded rename provenance, not verified Git history.

`omissions[]` entries (sorted lexicographically by `path`, unique `path`):
```json
{"path":".env","reason":"sensitive_name|outside_root|symlink|binary|oversized|unreadable|git_metadata|excluded_policy"}
```
- No content, no content hash, no blob hash for sensitive/excluded entries.
- `outside_root`/`symlink` reasons are **client-recorded provenance** after
  client-side realpath/root checks; server validates path shape and reason enum but
  cannot prove filesystem truth. The server must store these as client assertions.

Bounds/counters:
- Combined files plus omissions <=5000; each path appears once across both arrays.
- `file_count = files.length + omissions.length`; `admitted_count = files.length`; `omission_count = omissions.length`.
- Server derives all counters; clients submit none. `total_bytes` is the sum of
  admitted files.size_bytes only, <=536870912. Omissions have no byte counts.
- `octet_length(p_manifest::text)` <=1 MiB. Count and byte bounds both apply;
  5000 long paths may exceed the byte limit and are rejected, never truncated.
- Initial hard capacity: 200 captures/source, 500 captures/project and 64 MiB total
  normalized manifest bytes/project. Replays do not consume capacity; new captures
  beyond any cap fail with `54000` before insertion. No automatic deletion or GC
  is implied. The project lock serializes quota admission and revocation.

Sensitive-path rule (client capture, before hashing/listing sensitive bytes):
- V1 sensitive policy is case-insensitive: any `.git` segment; any basename
  starting `.env`, `id_rsa` or `id_ed25519`; basename `credentials`,
  `credentials.json`, `secrets` or `secrets.json`; suffix `.pem`, `.key`, `.p12`
  or `.pfx`. Apply it to both path and rename old_path. Matching paths
  are recorded as omission `{path, reason:"sensitive_name"}` only.
- Do not read, hash, upload, or persist raw bytes/blob hashes for sensitive-name
  omissions. (A raw Git blob hash can act as an oracle for excluded content.)
- For non-sensitive admitted files, client may use local git blob metadata as
  provenance; server stores it as client-provided metadata.

### A.3 RPC contracts (exact)

Both follow existing conventions: SECURITY DEFINER, empty search_path, fully
qualified names, explicit EXECUTE grants and no direct table grants. Business
conflicts use PT409, never retryable database serialization code 40001 (#174).

#### `project_context_publish_manifest(p_project_id uuid, p_source_id uuid, p_credential text, p_manifest jsonb, p_client_sequence bigint, p_client_recorded_at timestamptz) -> jsonb`

Auth: source credential path (anon/authenticated execute as existing ingest pattern;
internal auth is credential hash match). Owner id is not accepted from client.

Validation:
- project/source/credential active match; revoked source => 28000.
- `p_manifest` required object, exact allowed keys/shape.
- canonical digest computed server-side from `p_manifest`; client does not supply digest.
- bounds/counters/path uniqueness/sort order/enum checks.
- `p_client_recorded_at` finite timestamptz (not infinity); `p_client_sequence`
  safe positive integer. Original timezone spelling is not retained by this typed RPC.

Behavior:
- lock source/project row in existing order before insert (serialize with revoke/publish).
- insert revision with `received_at=now()`.
- same sequence + same manifest + same recorded instant => original row, duplicate.
- same sequence with changed manifest or recorded instant => PT409, no mutation.
- new sequence is a new row, including identical-content recaptures; older sequences
  can arrive later but cannot move latest backward. Capacity checks precede insert.
- no "latest pointer" table required in Slice A; latest is query by order.

Success response:
```json
{"schema_version":1,"project_id":"<uuid>","source_id":"<uuid>","revision_id":"<uuid>","revision_digest":"sha256:<64>","status":"inventory_ready","duplicate":false}
```
Replay response: same shape with existing `revision_id` and `"duplicate":true`.

Errors: invalid/revoked/mismatched source auth => generic 28000; malformed shape,
bounds, sort or duplicate paths =>22023; replay conflict =>PT409; capacity=>54000.
Sensitive names cannot be admitted in files/old_path. Reuse
`project_redact_text` to reject path strings that would be masked; do not mutate
paths silently or persist secret-shaped path values. This remains best-effort
masking, not a guarantee every possible secret filename is detected.

#### `project_context_read_manifest(p_project_id uuid, p_source_id uuid, p_revision_id uuid default null) -> jsonb`

Auth: authenticated owner only (`auth.uid()` owns project). No source credential.

Behavior:
- missing/foreign project => generic `project not found`.
- source must belong to project; missing/foreign => generic `source not found`.
- if `p_revision_id` null: select highest client_sequence for that project+source.
- if provided: select exact `(project_id,source_id,revision_id)`.

Success response:
```json
{"schema_version":1,"project_id":"<uuid>","source_id":"<uuid>","revision":{"revision_id":"<uuid>","revision_digest":"sha256:<64>","status":"inventory_ready","client_sequence":1,"client_recorded_at":"2026-12-07T00:00:00+00:00","received_at":"2026-12-07T00:00:01+00:00","file_count":0,"admitted_count":0,"omission_count":0,"total_bytes":0},"manifest":{"schema_version":1,"policy_version":"project-context-manifest-v1","root_kind":"git-checkout","head_commit":null,"worktree_state":"unknown","files":[],"omissions":[]}}
```
No rows: `{"schema_version":1,"project_id":"<uuid>","source_id":"<uuid>","revision":null,"manifest":null}`.

No file bytes, no storage refs.

## 3) Future artifact/storage admission (proposed, NOT Slice A)

Slices below are design targets only. They require a trusted admission runtime.

### Storage/admission constraint (unsolved decision)

The owner-approved direction requires redaction/exclusion before persistence/transmission.
A direct browser/client upload to signed object-storage URLs does **not** satisfy
"server verified before persistence" by itself because:
- signed URL does not prove bytes were redacted/size-limited/hash-matched;
- URL may remain usable until expiry even after source revocation;
- object existence does not prove content safety;
- client cannot mark its own object verified.

A SQL RPC cannot mint Supabase Storage signed URLs. Any signed-URL design needs a
trusted runtime with Storage API access (Supabase Edge Function or Quoli-hosted
service role endpoint) and a verification step.

**Smallest complete first slice for bounded pilot (proposed, #184):** store
server-redacted admitted text bytes in Postgres (`text` + hashes/metadata) via a
SECURITY DEFINER RPC that reuses credential hash auth, project-row
serialization, manifest path/sensitive/redaction checks, and `project_redact_text`.
This makes verify/redact/store/metadata one atomic Postgres transaction with no
new trusted runtime, no Storage credentials, and no orphan-object lifecycle.
Tradeoffs (unmeasured): WAL/backup/table-bloat pressure and heavier DB reads at
scale; strict file/project caps and one-row-per-file keep the pilot bounded.

**Deferred (evidence-triggered):** private object Storage + Edge Function only if
measured pilot evidence shows Postgres byte storage is the bottleneck. Any future
Storage design must keep pre-persistence verification, no DB lock across network
I/O (preflight reservation + final service-role publish), owner-auth read/sign or
proxy streaming (no SQL URL signing), `verify_jwt=false` custom source-credential
auth, and no anon/authenticated self-claimed publish helper. See
[project context admission](project-context-admission.md).

**If private quarantine signed uploads are chosen later** (contradiction to strict
before-persistence rule): mark as explicit policy exception, quarantine bucket
private/non-readable, server verifies and copies/promotes to admitted bucket, and
unverified objects are deleted on expiry; never expose unverified bytes. This is not
approved by this doc.

## 4) Redaction, exclusion, and boundary rules

- Client checks selected root with existing `validateRepo`/realpath/git-top-level
  before capture (same boundary as project capture).
- Sensitive/excluded paths are omitted before read/hash/persist; only omission reason
  metadata is recorded.
- `redact()` is best-effort defense for admitted text in future content slices; it
  is not proof of complete secret removal.
- Never admit `.env*`, key/cert/credential files, `.git` internals, binaries outside
  allowlist, outside-root or symlink-escaping paths.
- Manifest `outside_root/symlink` flags are client provenance, not server filesystem proof.
- Unknown/missing/omitted values remain explicit; no empty file/graph masquerading.

## 5) Reuse map (corrected)

### Reusable now (existing seams)

| Existing | Reuse | Evidence |
| --- | --- | --- |
| `server/project-link.ts` (`loadProjectLink`, `projectService`, `readProjectReply`) | project/source service resolution and credentialed requests | existing outbox/flush usage. |
| `shared/project-delivery.ts` + `server/project-outbox.ts` patterns | stable IDs, bounds, idempotent replay, root masking/redaction-before-persist pattern | existing delivery contract. |
| `server/redact.ts` | best-effort secret masking | existing implementation. |
| `server/codegraph/extract.ts`, `resolve.ts`, `schema.ts`, `sql.ts`, `stack.ts` | pure graph extraction/resolution from in-memory file text | codegraph modules. |
| `server/infra.ts` `detectInfra({list,read})` | portable infra detection seam (caller supplies file list/read). | Existing exported `detectInfra` entry point. |
| `server/codegraph/stack.ts` `detectStack(files, read)` | portable stack/manifest detection. | reader argument in API. |
| `server/gitstate.ts` `describeRemote`, `reportedCommits`, `parseLimit` | pure parsing helpers. | exported functions. |
| `server/code.ts` `resolveImports` | pure import resolution helper. | exported function. |
| Supabase RPC conventions from #138/#153/#159 | SECURITY DEFINER, explicit grants, fail-closed validation, idempotent replay. | migrations/docs. |

### Filesystem/Git/command dependent (need adapters)

| Existing | Local assumption | Adapter needed |
| --- | --- | --- |
| `server/codegraph/build.ts` | git CLI, `statSync/readFileSync/realpathSync`, local cache dir. | manifest+content source adapter and digest-keyed cache. |
| `server/code.ts` | git ls-files/status/diff and local reads. | manifest/file artifacts + git-context artifact. |
| `server/infra.ts` `files()` / `dockerMetrics()` | local walk/read, Docker CLI. | `detectInfra` already accepts list/read for config facts; docker metrics remain local runtime only. |
| `server/gitstate.ts` git/commit reads | local git CLI + filesystem. | bounded git-context artifact reader. |
| `server/ingest.ts` | local repo/transcript paths. | out of scope for source artifact publication. |

No generic abstraction is required before Slice A.

## 6) Synthetic measurement (supporting-agent observation, rerunnable)

Status: **supporting-agent observation** from 2026-12-07 in this Linux container;
not independently rerun by primary reviewer in this turn. Tiny codegraph scan
behavior does **not** prove future source-artifact exclusion/redaction safety.

Environment observed:
- Node: `v22.22.3` (`node -v`)
- Repo: `/tmp/opencode/quoli-hosted-sessions` (this checkout)
- Grammar/runtime packages: `node_modules/.pnpm/web-tree-sitter@0.27.1/node_modules/web-tree-sitter/web-tree-sitter.wasm`, `node_modules/.pnpm/@vscode+tree-sitter-wasm@0.3.1/node_modules/@vscode/tree-sitter-wasm/wasm/`

Rerun command (regenerates temp fixtures; no private project copy):

```bash
cd /tmp/opencode/quoli-hosted-sessions
node --import tsx - <<'TS'
import {mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os'; import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {buildCodeGraph} from './server/codegraph/build.ts';
const root = mkdtempSync(join(tmpdir(),'quoli-cg-'));
const outside = mkdtempSync(join(tmpdir(),'quoli-out-'));
const cacheDir = mkdtempSync(join(tmpdir(),'quoli-cg-cache-'));
try {
  const run=(a:string[])=>execFileSync('git',a,{cwd:root,stdio:'ignore'});
  run(['init']); run(['config','user.email','t@example.test']); run(['config','user.name','T']);
  mkdirSync(join(root,'src/api'),{recursive:true}); mkdirSync(join(root,'src/db'),{recursive:true});
  mkdirSync(join(root,'node_modules/pkg'),{recursive:true});
  writeFileSync(join(root,'node_modules/pkg/index.ts'),'export const secret = 1;\n');
  writeFileSync(join(root,'.env'),'SECRET=abc\n');
  writeFileSync(join(root,'src/db/schema.sql'),`CREATE TABLE users(id integer primary key, email text not null);
CREATE TABLE posts(id integer primary key, user_id integer references users(id), title text);\n`);
  for(let i=0;i<80;i++){ const imp=i>0?`import { fn${i-1} } from "./m${i-1}.ts";\n`:''; const call=i>0?`  return fn${i-1}();\n`:'  return 1;\n';
    writeFileSync(join(root,`src/api/m${i}.ts`),`${imp}export function fn${i}(){\n${call}}\n`); }
  writeFileSync(join(root,'src/api/route.ts'),`import { fn79 } from "./m79.ts";\nexport async function handler(req: Request){ const id=req.url; await fetch('/api/users/' + id); return fn79(); }\n`);
  writeFileSync(join(root,'src/db/query.ts'),`export async function load(db:any){ return db.query("select * from users where id = $1"); }\n`);
  writeFileSync(join(outside,'secret.ts'),'export const leaked = "x";\n');
  try{ symlinkSync(join(outside,'secret.ts'), join(root,'src/api/leak.ts')); }catch{}
  run(['add','.']); run(['commit','-m','init']);
  writeFileSync(join(root,'src/api/m0.ts'),`export function fn0(){ return 2; }\n`);
  writeFileSync(join(root,'src/api/untracked.ts'),`export const x = 1;\n`);
  const grammarDir = join(process.cwd(),'node_modules/.pnpm/@vscode+tree-sitter-wasm@0.3.1/node_modules/@vscode/tree-sitter-wasm/wasm');
  const runtimeWasm = join(process.cwd(),'node_modules/.pnpm/web-tree-sitter@0.27.1/node_modules/web-tree-sitter/web-tree-sitter.wasm');
  const t0=Date.now(); const graph=await buildCodeGraph({root,projectId:'p1',cacheDir,grammarDir,runtimeWasm}); const ms=Date.now()-t0;
  const t1=Date.now(); const graph2=await buildCodeGraph({root,projectId:'p1',cacheDir,grammarDir,runtimeWasm}); const ms2=Date.now()-t1;
  console.log(JSON.stringify({ms,ms2,bytes:Buffer.byteLength(JSON.stringify(graph)),files:graph.files.length,symbols:graph.symbols.length,edges:graph.edges.length,tables:graph.tables.length,truncated:graph.truncated,stats:graph.stats,hasNodeModules:graph.files.some((f:any)=>f.path.includes('node_modules')),hasSymlinkLeak:graph.files.some((f:any)=>f.path.includes('leak')),hasEnv:graph.files.some((f:any)=>f.path.endsWith('.env'))}));
} finally { rmSync(root,{recursive:true,force:true}); rmSync(outside,{recursive:true,force:true}); rmSync(cacheDir,{recursive:true,force:true}); }
TS
```

Observed output (supporting agent):

```json
{"ms":188,"ms2":58,"bytes":35672,"files":84,"symbols":82,"edges":161,"tables":2,"truncated":false,"stats":{"files":84,"symbols":82,"imports":80,"calls":80,"possibleCalls":0,"parsed":83,"cached":0,"skipped":1,"ms":187},"hasNodeModules":false,"hasSymlinkLeak":false,"hasEnv":false}
```

Interpretation (bounded): small graph facts are compact; dirty/untracked revision state
must be modeled. The `.env` absence here only shows current codegraph extension
filtering, not a safe source-artifact exclusion policy.

## 7) Bounded implementation slices (proposed)

### Slice A — Manifest metadata publish/read (first)
User value: owner can read a bounded admitted-manifest inventory for a connected
source revision; source can publish idempotently.
Owned files: `supabase/migrations/<ts>_project_context_manifest.sql`,
`supabase/tests/project_context_manifest.test.sql`,
`scripts/test-project-context-manifest.sh`,
`docs/project-context-contract.md` (update delivered behavior).
Contract: A.3 RPCs exactly.
Non-goals: bytes, storage objects, UI, graph, git context.
Acceptance: pgTAP for auth isolation, revoke blocks publish, idempotent replay,
counter/sort/path validation, sensitive omission has no hash/content, same-sequence
conflict, identical-content recapture, late older sequence, hard quota races and
explicit source scope. Latest uses source sequence, not network arrival time.

### Slice B — Trusted redacted text admission (bounded pilot, proposed)
User value: small admitted text files for a manifest revision can be stored and
read back with server-verified redaction/size/hash before durable admission.
Owned files: `supabase/migrations/<ts>_project_context_file_blobs.sql`,
`supabase/tests/project_context_file_blobs.test.sql`,
`scripts/test-project-context-file-blobs.sh`,
`server/project-context.ts` (client caller), `tests/project-context.test.ts`,
`docs/project-context.md`.
Contract (recommended B1): SECURITY DEFINER RPC accepts bounded args `(project_id,source_id,credential,revision_id,revision_digest,path,content_text,client_content_sha256)`; validates credential/revocation/manifest membership, eligible text manifest entry (not deleted/omission/sensitive), UTF-8/size/NUL limits, client hash of sent bytes; server applies `project_redact_text`, computes/stores stored hash + `redaction_applied`, and inserts bytes+metadata atomically in one Postgres transaction. No Storage object, no signed URL, no new trusted runtime.
Dependency: Slice A. Non-goals: UI, graph, binaries, git commits, background daemon, object Storage.
Detailed proposed admission contract: [project context admission](project-context-admission.md) (#184).

### Slice C — Artifact-backed codegraph read (no UI)
User value: server can produce codegraph facts from admitted manifest+file records for
an explicit revision, proving hosted read path without local checkout.
Owned files: `server/codegraph/artifact-source.ts`,
`server/codegraph/build.ts` (adapter input), `server/codegraph/index.ts`,
`tests/codegraph-artifact.test.ts`, `docs/code-journey.md`.
Contract: input is explicit `(project_id,source_id,revision_id)` plus admitted file
contents from DB/storage; output is existing `CodeGraph` shape with
`truncated/coverage` set from manifest omissions. No Docker/Git CLI/filesystem reads.
Dependency: Slices A+B. Non-goals: web UI, Infra/Git lens parity, live metrics.

## 8) Boundaries / remaining parity

- Hosted Code/Routes/Database/Infra lenses remain incomplete until artifact-backed
  read APIs and UI are delivered against admitted revisions.
- Docker/runtime metrics remain local-only until an explicit runtime-ingest contract exists.
- Git lens needs a separate bounded git-context artifact contract.
- Deletion/GC, large-repo chunking, binary policy, and storage runtime choice remain
  unsolved decisions.
