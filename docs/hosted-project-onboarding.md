# Hosted project onboarding preview (#139)

Phase 1.5/5. The signed-in account page can create/select a hosted project and mint a
one-time setup code. This is connection onboarding preview, not proof of capture,
delivery, indexing, or hosted review.

## What exists

- `web/src/class/HostedProjects.tsx` + `web/src/class/projects.ts`: project list/create,
  stable `/app/?project=<uuid>` links (reload/back/forward), source status, revocation,
  and one self-contained agent instruction.
- `tests/hosted-projects.test.ts`: pure parser/command/expiry checks.
- `scripts/check-hosted-projects.mjs`: synthetic browser harness (loopback Vite dev,
  intercepted Supabase routes, no real auth/mutation).

## Enablement

The surface is off by default.

- `VITE_PROJECTS_ENABLED=1` shows the Projects preview in the signed-in account page.
- `VITE_PROJECT_PACKAGE_URL` must be a plain https, version-pinned `.tgz` URL for a
  Quoli package that contains the project commands. The mutable live `quoli.tgz` is not
  accepted.
- Project service destination comes from the existing app Supabase config
  (`VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY`). Non-default destinations are
  included in the generated instruction as quoted env values.

When the package URL is missing/mutable, code minting and the instruction are unavailable
with an explicit message.

## Truthful boundaries

- The instruction runs `project link ... --accept-project-storage`, then
  `project setup .` and `project doctor .` in the selected Git checkout.
- It does not run legacy `quoli connect` and does not start a receiver.
- A "connected" source means a project grant was exchanged. It does not prove native hook
  installation, real capture, indexing, or ready state.
- Queue/receiver components exist in the codebase, but default onboarding does not enable
  delivery and real capture/readiness is not established by this preview.
- No project delivery/offline outbox is provided by this onboarding flow (#140). Existing
  local history is not automatically imported.
- Setup codes are short-lived secrets kept in React memory only (not URL/storage/logs).
  "Cancel pending codes" cancels pending codes for the project.
- The instruction is POSIX sh/bash/zsh oriented; shell quoting is applied to values.

## Verification

Executed in `/home/iceq/orca/workspaces/quoli/saas-project-capture`:

- `pnpm typecheck` pass.
- `node --import tsx --test tests/hosted-projects.test.ts` pass (7/7).
- `pnpm exec biome check web/src/class/HostedProjects.tsx web/src/class/ClassApp.tsx web/src/class/class.css tests/hosted-projects.test.ts scripts/check-hosted-projects.mjs` pass (0 errors).
- `QUOLI_PLAYWRIGHT_MODULE=/home/iceq/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.mjs QUOLI_SCREENSHOT_DIR=/tmp/quoli-hosted-projects-shots-final node scripts/check-hosted-projects.mjs` pass (46 checks). Synthetic loopback Vite dev server, intercepted Supabase only, no real auth/mutation/private browser profile. Covered: StrictMode mount/create, create/select/reload/back-forward, mint/copy/cancel, cancel-after-reload without in-memory code (consent reset asserted), delayed stale mint/cancel/revoke/status epoch guards with request/release barriers, rejected RPC + 500 mutation errors with no stuck busy state, actual sign-out UI with delayed mint released after sign-out (no prompt restored), missing/mutable package config actionable disabled states, expiry, scoped axe, desktop/mobile rich+expired overflow screenshots.
- Confirmation screenshots (same harness run, `/tmp/quoli-hosted-projects-shots-final`): `desktop.png`, `desktop-expired.png`, `mobile-rich.png`, `mobile-expired.png`; axe `axe-scoped.json` = `[]`.

## Remaining limits

- No full real Claude/Supabase/runtime proof; routes and Supabase RPCs were synthetic/intercepted.
- Connected source status is grant-only evidence; no hook capture, delivery, indexing, or ready proof.
- The separate queue and SQL receiver components are reviewed (#152/#153), but this
  default onboarding instruction does not enable delivery. Hook activation and
  background draining remain #140/#156 work.
- In-session account switching is not browser-proven (sign-out delayed-response case is covered; account-switch case is marked unverified in harness).

Coordinator reran the browser harness on the integrated branch, inspected the
desktop/mobile confirmation screenshots, and verified zero scoped axe violations.
The harness records 46 milestones, including an explicit unverified account-switch
marker; this is not 46 independently asserted acceptance tests. All 361 application
tests and typecheck passed. Real authentication and production readiness remain
unverified.
