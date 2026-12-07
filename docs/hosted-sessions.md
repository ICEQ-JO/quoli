# Hosted session browser preview (#167)

Phase 1.5/5 follow-up on top of hosted project onboarding (#139/#166). The signed-in
Projects preview can list stored sessions for a selected hosted project and show a
bounded recorded-activity view for one selected session. This is a hosted read
preview, not full hosted Quoli parity.

## What exists

- `web/src/class/hosted-sessions.ts`: pure URL/session identity helpers and strict
  validators for the fixed `project_list_sessions` / `project_read_session_events`
  response envelopes.
- `web/src/class/hosted-review.ts`: pure validator/helpers for `project_session_review_get` /
  `project_session_review_finish` / `project_session_review_undo` responses.
- `web/src/class/HostedSessions.tsx`: selected-project "Recorded sessions" list,
  selected-session "Recorded activity" reader, and durable review status/actions.
- `web/src/class/HostedProjects.tsx`: targeted mount inside the existing selected-project
  detail (keyed by account + project) and URL cleanup when switching projects.
- `tests/hosted-sessions.test.ts`: pure parser/identity/URL/summary checks.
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
  (`source`, `agent`, `session`). Back/forward/reload restore; invalid params are cleared.
- List and activity use explicit Previous/Next paging (page replacement, not unbounded
  accumulation). Refresh restarts from the first page and refreshes review status.
- Opaque cursor timestamps/sequences are preserved as returned (no JS Date roundtrip).
- Responses are validated before apply (schema, identity, order, cursor/page shape, limits,
  review anchor/state consistency). Mismatched/unusable responses show a generic recoverable error.
- Mark reviewed / Undo are explicit. The UI refreshes review state before mutation; if evidence/state
  changed, it shows the updated status and requires a fresh deliberate action (no silent review, no auto-retry).

## Truthful boundaries

- This is recorded stored evidence, not live status. No tokens/cost/model/liveness/
  completeness/ready claims.
- Review is a personal decision at a stored evidence revision, not correctness proof and not proof
  that every page was loaded.
- Event rows show recorded time and received time when present/different. Unknown event
  kinds are shown as plain text with expandable details.
- Captured text is rendered as escaped React text only; no HTML/Markdown rendering and no
  command replay.
- Revoked-source history may still be readable by design; the UI does not hide it.
- No global event scan, no direct tables, no localhost receiver APIs, no filesystem read,
  no full-history auto-download.

## Verification

Coordinator validation on Node 24.16 passed all 24 pure session/review/onboarding
tests, typecheck, touched-file Biome (three test warnings, no errors) and build.

The coordinator reran `scripts/check-hosted-sessions.mjs`: 37 milestones (31
required) passed, including paging/history/recovery, review finish/reload/undo,
fresh and late evidence reopening, replay stability, stale 40001 no-auto-retry,
malformed review recovery and keyboard controls. Delayed finish/undo/preflight
A → B → A, no write after stale preflight, refresh exclusion during mutation and
sign-out safety passed. The worker's onboarding harness also passed 55 milestones
/ 45 asserted checks.

Coordinator inspection of the worker's batched desktop/mobile screenshots
confirmed review status/actions with selected activity and expanded recorded
details. No unrelated visual redesign was made.

## Remaining limits

- Browser auth/RPC tests use intercepted synthetic fixtures, not real Supabase.
  Real owner-read HTTP acceptance is tracked in #170.
- No Overview/Changes/lens parity, per-file review, auto-review, or team/shared review.
- Refresh restarts traversal; stable-dataset pagination is not lossless live sync.
- No cost/token/model/completeness claims, source snapshots or command replay.
