# Hosted session browser preview (#167)

Phase 1.5/5 follow-up on top of hosted project onboarding (#139/#166). The signed-in
Projects preview can list stored sessions for a selected hosted project and show a
bounded recorded-activity view for one selected session. This is a hosted read
preview, not full hosted Quoli parity.

## What exists

- `web/src/class/hosted-sessions.ts`: pure URL/session identity helpers and strict
  validators for the fixed `project_list_sessions` / `project_read_session_events`
  response envelopes.
- `web/src/class/HostedSessions.tsx`: selected-project "Recorded sessions" list and
  selected-session "Recorded activity" reader.
- `web/src/class/HostedProjects.tsx`: targeted mount inside the existing selected-project
  detail (keyed by account + project) and URL cleanup when switching projects.
- `tests/hosted-sessions.test.ts`: pure parser/identity/URL/summary checks.
- `scripts/check-hosted-sessions.mjs`: synthetic browser harness (loopback Vite dev,
  intercepted Supabase routes only, fresh contexts, no real auth/mutation).

## Behavior

- Uses only `project_list_sessions(p_project_id, p_limit<=50, p_cursor)` and
  `project_read_session_events(p_project_id, p_source_id, p_agent, p_session_id, p_limit<=5, p_cursor)`.
- Session identity is namespaced by `source_id + agent + session_id` (same session id
  from different source/agent does not merge).
- Selected project stays in `?project=`; selected session uses encoded URL params
  (`source`, `agent`, `session`). Back/forward/reload restore; invalid params are cleared.
- List and activity use explicit Previous/Next paging (page replacement, not unbounded
  accumulation). Refresh restarts from the first page.
- Opaque cursor timestamps/sequences are preserved as returned (no JS Date roundtrip).
- Responses are validated before apply (schema, identity, order, cursor/page shape, limits).
  Mismatched/unusable responses show a generic recoverable error.

## Truthful boundaries

- This is recorded stored evidence, not live status. No tokens/cost/model/liveness/
  completeness/ready claims.
- Event rows show recorded time and received time when present/different. Unknown event
  kinds are shown as plain text with expandable details.
- Captured text is rendered as escaped React text only; no HTML/Markdown rendering and no
  command replay.
- Revoked-source history may still be readable by design; the UI does not hide it.
- No global event scan, no direct tables, no localhost receiver APIs, no filesystem read,
  no full-history auto-download.

## Verification

Coordinator validation on Node 24.16 integrated the browser with the reviewed
session queries (#164 / PR #169) and review-state backend (#166 / PR #168).
The 21 pure session/onboarding tests, typecheck, touched-file Biome check and
production build passed. Biome reports six non-blocking warnings.

The synthetic browser harness passed 21 milestones (17 required), including real
list and activity Next → Previous → Next navigation, refresh, URL history,
source/agent collisions, stale list/activity replies, account switch/sign-out,
request recovery, malformed/wrong cursor rejection, inert captured markup,
revoked-source history, keyboard controls, scoped axe and desktop/mobile overflow.
Existing onboarding acceptance passed 55 milestones / 45 asserted checks.

The coordinator inspected desktop and mobile screenshots with selected activity
and expanded recorded result/failure details. Long details remain complete;
retained paging IDs grow linearly with visited pages. Timestamp comparison
preserves microseconds and supports the documented explicit timezone forms.

## Remaining limits

- Browser auth/RPC tests use intercepted synthetic fixtures, not real Supabase.
  Real owner-read HTTP acceptance is tracked in #170.
- No Overview/Changes/lens parity or durable review actions yet; the reviewed
  #166 contract supports the separate #171 browser increment.
- Refresh restarts traversal; stable-dataset pagination is not lossless live sync.
- No cost/token/model/completeness claims, source snapshots or command replay.
