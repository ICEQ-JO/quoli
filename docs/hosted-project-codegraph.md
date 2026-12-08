# Hosted project code graph endpoint (Phase 2 / #211)

Date: 2026-12-08. Status: bounded endpoint tested on an isolated Vercel preview with managed Supabase synthetic fixtures; no production or stable-alias change.

Issue: [#211](https://github.com/ICEQ-JO/quoli/issues/211) (Phase 2/5, M). Depends on #209 artifact adapter and existing owner-only `project_context_read_manifest` / `project_context_read_file` RPCs.

## Endpoint

`POST /api/project-codegraph` (Vercel Node function, Web Request/Response).

Request (JSON, same-origin, `Authorization: Bearer <Supabase user session access token>`):

```json
{
  "project_id": "<uuid>",
  "source_id": "<uuid>",
  "revision_id": "<uuid>",
  "paths": ["repo/relative/path.ts"]
}
```

Rules:
- exact keys only; 1-32 unique safe manifest paths; no client-supplied service URL/key/source bytes.
- caller bearer is forwarded to Supabase RPCs; owner auth is enforced by existing RPCs. No JWT payload trust, no service-role secret.
- fixed service config from env: `SUPABASE_URL` (or `VITE_SUPABASE_URL`) + `SUPABASE_ANON_KEY` / `SUPABASE_PUBLISHABLE_KEY` (or VITE equivalents).
- 1 manifest read + up to 32 file reads. Request/response bodies are byte-bounded and UTF-8 decoded with stream cancellation on cap/timeout; `redirect:error`; no-store responses.
- one shared network deadline (below function limit) across all RPC and body reads; stalled bodies time out; aggregate admitted file bytes are capped at 8MiB before further reads/build.

Response (200): `ArtifactCodeGraph` JSON (scoped source identity + graph + explicit coverage).

Missing-file classification: only an exact file-read `P0002` with message `file not found` (after successful manifest authorization) becomes a coverage gap (`missingEligibleFiles`). HTTP 401/403, project/source/revision not-found, malformed envelopes, identity/digest/hash mismatch, oversized/timeout/redirect/network/stream errors fail closed with generic JSON errors (no source/credential leakage).

Errors (generic): 400 invalid request/rejected/aborted, 401 sign-in required, 403 not authorized/same-origin, 404 requested context not found, 413 too large, 405 method, 502 context service unavailable/invalid/timeout, 503 not configured. Client abort returns 400; deadline/stream/upstream failures return 502/413 as bounded.

## Limits / boundaries

- Reuses #209 artifact adapter: admitted manifest + admitted file envelopes only; no local checkout/Git/source fallback, no source execution, no mutable cross-user graph/source cache or disk persistence.
- Preserves 32 files / 512KiB per file / 8MiB aggregate admitted text caps and bounds serialized graph response (UTF-8 byte length).
- Caller selects explicit paths; no arbitrary inventory scan. Paths must be eligible text files in the requested manifest revision.
- Packaged runtime needs tree-sitter WASM assets (`node_modules/@vscode/tree-sitter-wasm/wasm/**`, `node_modules/web-tree-sitter/web-tree-sitter.wasm`) included by Vercel function config. Official Vercel config reference (checked 2026-12-08): `functions`/`includeFiles`/`maxDuration` in `vercel.json` — https://vercel.com/docs/project-configuration/vercel-json#functions.
- Not included: graph UI, migrations, jobs, graph storage/cache, whole-repo snapshots, Git/Infra parity, automatic upload, managed deployment.

## Isolated managed verification

Primary validation passed 18 endpoint tests on Node 24 and the packaged function
smoke (two files, two function symbols, two import/call edges). Worker typecheck,
Biome and build passed. The actual Vercel deployment
`https://quoli-owner-preview-kamn06v8x-iceq-jos-projects.vercel.app`
also returned HTTP 200/no-store for the synthetic owner's two stored source files,
with exact project/source/revision identity. Managed foreign-owner, missing auth,
invalid auth, wrong origin, GET and oversized-request checks returned errors with
no graph output. Foreign-owner P0002 currently becomes generic HTTP 502; no RPC
error body or graph data is returned. These checks used existing synthetic source
and synthetic Auth users, without private source, new uploads or SQL fallbacks.

Runtime service variables must be set for the server function as well as frontend
build variables. An initial isolated deployment with build variables only returned
503; configuring runtime variables resolved it. The stable owner preview alias
remains unchanged until dashboard integration is ready. This is a bounded runtime
check, not volume/load proof or complete hosted-board parity.

Vercel's official [Node function runtime](https://vercel.com/docs/functions/runtimes/node-js)
supports the exported HTTP-method/Web Request pattern; function asset includes and
duration use its [static configuration](https://vercel.com/docs/project-configuration/vercel-json).
