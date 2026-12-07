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

Executed in `/tmp/opencode/quoli-hosted-sessions` on `ICEQ-JO/saas-hosted-sessions`
(from `origin/ICEQ-JO/saas-gateway-reviewed`, 948194e):

- `/home/iceq/.nvm/versions/node/v24.16.0/bin/node --import tsx --test tests/hosted-sessions.test.ts tests/hosted-projects.test.ts` pass (13/13).
- `pnpm typecheck` pass (tsc --noEmit).
- `pnpm exec biome check web/src/class/HostedProjects.tsx web/src/class/HostedSessions.tsx web/src/class/hosted-sessions.ts tests/hosted-sessions.test.ts scripts/check-hosted-sessions.mjs web/src/class/class.css` pass.
- `pnpm build` pass.
- `QUOLI_PLAYWRIGHT_MODULE=/home/iceq/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.mjs QUOLI_CHROME=/usr/bin/google-chrome-stable QUOLI_SCREENSHOT_DIR=/tmp/opencode/quoli-hosted-projects-screens2 node scripts/check-hosted-projects.mjs` pass (55 results / 45 asserted checks) — existing onboarding harness unchanged.
- `QUOLI_PLAYWRIGHT_MODULE=/home/iceq/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.mjs QUOLI_CHROME=/usr/bin/google-chrome-stable QUOLI_SCREENSHOT_DIR=/tmp/opencode/quoli-hosted-sessions-screens node scripts/check-hosted-sessions.mjs` pass (15 milestones / 14 required). Screenshots: `desktop-sessions.png`, `mobile-sessions.png`.

Harness coverage (synthetic): source/agent same-session-id collisions, list/event paging + refresh, encoded hostile session id safe URL/back/reload, selected-project A-B-A delayed old replies ignored, account switch/signout clearing, rejected request recovery, malformed/mismatched envelope rejection, untrusted markup rendered inert, empty/revoked history, keyboard controls, desktop/mobile overflow and scoped axe.

## Remaining limits

- No full real Supabase/PostgREST auth/runtime proof; routes and RPCs were synthetic.
- Backend #164 contract was read from `e218510:docs/project-sessions.md` (no backend edit/cherry-pick); any contract drift is a follow-up.
- No Overview/Changes/lens integration and no durable review buttons (#166 contract not ready).
- No live sync/liveness, no cost/token/model claims, no export/download, no command replay.
- Design inspection was bounded to automated overflow/axe plus screenshot capture (desktop/mobile). Pixel-level visual confirmation was not possible in this text-only runtime.
