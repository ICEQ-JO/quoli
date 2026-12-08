# Hosted Code reader (Phase 2 / #203)

Date: 2026-12-08. Status: bounded hosted Code reader in the isolated owner-test preview; not production promotion.

Issue: [#203](https://github.com/ICEQ-JO/quoli/issues/203) (Phase 2/5, M). Depends on #142/#177/#189/#193 and #199/#200.

## What this adds

- A **Code** destination alongside Activity and Project settings in the hosted project workspace.
- Read-only source selection from existing `project_status` sources (connected and revoked retained history are both shown).
- Manifest read via `project_context_read_manifest(p_project_id, p_source_id, p_revision_id=null)` (latest or exact revision).
- File read via `project_context_read_file(p_project_id, p_source_id, p_revision_id, p_path)` for a selected admitted text file.
- Strict client parsing of actual RPC envelopes (schema/IDs/digests/counts/paths/byte sizes/hashes/timestamps). Unexpected responses are rejected.
- Searchable inventory list (capped render) with omissions shown separately; selecting a file binds project/source/revision/path.
- Stored file text rendered inertly (`<pre><code>` text, no HTML execution). Stored bytes/UTF-8 byte length, revision digest, client/stored SHA-256, redaction state, and admission time are shown.
- Browser Web Crypto SHA-256 verification of displayed stored text against the stored hash. If client hash differs after server redaction, the UI labels that difference; it does not claim hashes are equal.

## Boundaries / non-claims

- No local filesystem/API reads, no direct table reads, no capture/upload, no source-bytes publication UI.
- No graph/symbol/route/database claims, no current checkout or deployment completeness claims.
- Inventory metadata is provenance/metadata only; an admitted manifest entry does not prove stored bytes are readable (missing-text is shown separately from empty inventory).
- Redaction is server-side and best-effort. "No redaction recorded" is not proof no secret exists.
- Publishing CLI/package commands are not generated here (#196 is separate).

## Validation

- `tests/hosted-code.test.ts` (Node 24): exact envelope/identity/path/size/hash/redaction/malformed fixtures.
- `scripts/check-hosted-sessions.mjs` bounded browser cases (synthetic loopback Vite + intercepted Supabase only): Code source/file/read/back/reload/stale A-B-A/account isolation pathing, empty inventory vs missing text, malformed response, inert hostile strings, desktop/mobile overflow, scoped axe.
- Existing hosted session/review milestones preserved.

## Evidence / limits

- Primary verified the integrated reader against managed Supabase Auth/RPCs using a synthetic account and explicitly published synthetic file: exact content/hash/revision, collapsed details, reload, desktop/mobile, zero page errors/overflow. No private sessions or captured user source was used. Storage is not used by this bounded Postgres text path.
- Browser check requires local Playwright module + Chrome (`QUOLI_PLAYWRIGHT_MODULE`, `QUOLI_CHROME`).
- Screenshots are synthetic populated Code views (`desktop-code.png`, `mobile-code.png`).
