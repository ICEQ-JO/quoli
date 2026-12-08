# Hosted session workspace (#167, #200)

Phase 1.5/5 follow-up on top of hosted project onboarding (#139/#166). The signed-in
Projects preview can list stored sessions for a selected hosted project and show a
selected-session workspace. This is a hosted read preview, not full hosted Quoli parity.

## What exists

- `web/src/class/hosted-sessions.ts`: pure URL/session identity helpers and strict
  validators for the fixed `project_list_sessions` / `project_read_session_events`
  response envelopes.
- `web/src/class/hosted-session-projection.ts`: pure whole-session projection over
  recorded events (prompts, commands, failures, Edit/Write change evidence) and
  bounded-traversal status helpers.
- `web/src/class/hosted-review.ts`: pure validator/helpers for `project_session_review_get` /
  `project_session_review_finish` / `project_session_review_undo` responses.
- `web/src/class/HostedSessions.tsx`: selected-project "Recorded sessions" list and
  selected-session workspace with Overview/Changes/Activity tabs, durable review
  status/actions, and raw activity paging.
- `web/src/class/HostedProjects.tsx`: targeted mount inside the existing selected-project
  detail (keyed by account + project) and URL cleanup when switching projects.
- `tests/hosted-sessions.test.ts`: pure parser/identity/URL/summary checks.
- `tests/hosted-session-workspace.test.ts`: pure projection fixtures (correlation by
  tool_use_id, missing starts/results, out-of-order outcomes, source separation,
  hostile strings, partial-status truthfulness).
- `tests/hosted-review.test.ts`: pure review-state parser/anchor/action checks.
- `scripts/check-hosted-sessions.mjs`: synthetic browser harness (loopback Vite dev,
  intercepted Supabase routes only, fresh contexts, no real auth/mutation).

## Behavior

- Uses only `project_list_sessions(p_project_id, p_limit<=50, p_cursor)` and
  `project_read_session_events(p_project_id, p_source_id, p_agent, p_session_id, p_limit<=5, p_cursor)`.
- Review uses only `project_session_review_get/finish/undo` for the selected session identity.
- Session identity is namespaced by `source_id + agent + session_id` (same session id
  from different source/agent does not merge).
- Selected project stays in `?project=`; selected session uses encoded URL params
  (`source`, `agent`, `session`). Optional `tab=changes|activity` selects a workspace
  tab (default Overview). Back/forward/reload restore; invalid params are cleared.
- List uses explicit Previous/Next paging (page replacement, not unbounded
  accumulation). Refresh restarts from the first page and refreshes review status.
- The workspace loads a bounded whole-session projection from start for Overview/Changes:
  max 100 requests, 500 events, and 8 MiB retained payload (stops at either limit).
  Partial/error/gap states are shown explicitly and the UI does not claim a complete view.
- Activity retains the existing raw recorded-event list with independent manual
  Previous/Next paging and full recorded details. Refresh restarts from start with stable
  event-ID dedupe; it does not treat timestamp cursor as a lossless incremental watermark.
- Opaque cursor timestamps/sequences are preserved as returned (no JS Date roundtrip).
- Responses are validated before apply (schema, identity, order, cursor/page shape, limits,
  review anchor/state consistency). Mismatched/unusable responses show a generic recoverable error.
- Mark reviewed / Undo are explicit. The UI refreshes review state before mutation; if evidence/state
  changed, it shows the updated status and requires a fresh deliberate action (no silent review, no auto-retry).

## Truthful boundaries

- This is recorded stored evidence, not live status. No tokens/cost/model/liveness/
  completeness/ready claims.
- Overview/Changes are derived from recorded evidence loaded by the bounded traversal.
  When bounded, errored, or gapped, the view is partial and says so.
- Changes shows recorded Edit/Write tool evidence only: inert source text/diff with
  provenance, explicitly distinct from current repository state. No file reads, no
  command execution, no current repo comparison.
- Review is a personal decision at a stored evidence revision, not correctness proof and not proof
  that every page was loaded.
- Tool outcomes are correlated by recorded `tool_use_id` when available. Missing
  starts/results or unknown status remain explicit (not success/running invented).
- Event rows show recorded time and received time when present/different. Unknown event
  kinds are shown as plain text with expandable details.
- Captured text is rendered as escaped React text only; no HTML/Markdown rendering and no
  command replay.
- Revoked-source history may still be readable by design; the UI does not hide it.
- No global event scan, no direct tables, no localhost receiver APIs, no filesystem read,
  no full-history auto-download, no Git/infra lens.

## Verification

Run targeted checks from repo root:

- `node --import tsx --test tests/hosted-sessions.test.ts tests/hosted-session-workspace.test.ts tests/hosted-review.test.ts`
- `npx tsc --noEmit`
- `npx biome check web/src/class/HostedSessions.tsx web/src/class/hosted-session-projection.ts tests/hosted-session-workspace.test.ts scripts/check-hosted-sessions.mjs`
- `npm run build`
- Browser harness (synthetic, local): `QUOLI_PLAYWRIGHT_MODULE=<playwright-core> QUOLI_CHROME=<chrome> node scripts/check-hosted-sessions.mjs`

## Remaining limits

- Browser auth/RPC tests use intercepted synthetic fixtures, not real Supabase.
  Real owner-read HTTP acceptance is tracked separately.
- No full Code/Git/Infra parity, per-file review, auto-review, or team/shared review.
- Refresh restarts traversal; stable-dataset pagination is not lossless live sync.
- No cost/token/model/completeness claims, source snapshots or command replay.

## #200 validation and owner-test deployment

Primary Node 24.16 validation passed 46 hosted pure tests, typecheck, touched-file
Biome and build. The primary synthetic session browser matrix passed 42 milestones
(35 required), including partial reader state, stale selection and the new tabs.
Desktop/mobile Overview/Changes screenshots were inspected. The isolated Vercel
deployment `quoli-owner-preview-102d5tkgr-iceq-jos-projects.vercel.app` (source
`e0b33a4`) also passed managed-Supabase synthetic-account checks for all three
views on desktop/mobile and review/undo on desktop, with no page errors or overflow.
No real owner evidence was used as a fixture or modified by this check.
