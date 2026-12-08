# Hosted project code graph endpoint (Phase 2 / #211)

Date: 2026-12-08. Status: bounded endpoint + synthetic tests (not deployed, no production config change).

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
- 1 manifest read + up to 32 file reads, bounded timeout/response size, `redirect:error`, no cache, no-store responses.

Response (200): `ArtifactCodeGraph` JSON (scoped source identity + graph + explicit coverage). Missing stored file bodies for requested eligible paths become coverage gaps (`missingEligibleFiles`), not partial success with fabricated facts. Malformed envelopes, auth/foreign denial, identity/digest/hash mismatch, oversized/timeout/redirect/network errors fail closed with generic JSON errors.

Errors (generic, no credentials/source/error bodies): 400 invalid request/rejected, 401 sign-in required, 403 not authorized/same-origin, 404 requested context not found, 413 too large, 405 method, 502 context service unavailable/invalid, 503 not configured.

## Limits / boundaries

- Reuses #209 artifact adapter: admitted manifest + admitted file envelopes only; no local checkout/Git/source fallback, no source execution, no mutable cross-user graph/source cache or disk persistence.
- Preserves 32 files / 512KiB per file / 8MiB aggregate admitted text caps and bounds serialized graph response.
- Caller selects explicit paths; no arbitrary inventory scan. Paths must be eligible text files in the requested manifest revision.
- Packaged runtime needs tree-sitter WASM assets (`node_modules/@vscode/tree-sitter-wasm/wasm/**`, `node_modules/web-tree-sitter/web-tree-sitter.wasm`) included by Vercel function config.
- Not included: graph UI, migrations, jobs, graph storage/cache, whole-repo snapshots, Git/Infra parity, automatic upload, managed deployment.
