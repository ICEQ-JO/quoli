# Hosted project onboarding preview (#139)

Phase 1.5/5. This adds a gated account-page surface for creating/selecting a hosted
project and minting a one-time setup code. It is a preview of connection onboarding,
not a claim that project capture, delivery, or hosted review is ready.

## What exists

- `web/src/class/HostedProjects.tsx` + `web/src/class/projects.ts`: project list/create,
  stable `/app/?project=<uuid>` links (reload/back/forward), source status, revocation,
  and one self-contained agent instruction.
- Pure tests in `tests/hosted-projects.test.ts`.

## Enablement

The surface is off by default.

- `VITE_PROJECTS_ENABLED=1` shows the Projects preview in the signed-in account page.
- `VITE_PROJECT_PACKAGE_URL` must be a plain https, version-pinned `.tgz` URL for a
  Quoli package that contains the project commands. The mutable live `quoli.tgz` is not
  accepted because it does not include this flow.
- Project service destination comes from the existing app Supabase config
  (`VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY`). Self-host destinations are
  included in the generated instruction as quoted env values.

The preview can build without these env vars; when the package URL is missing/mutable,
code minting and the instruction are unavailable with an explicit message.

## Truthful boundaries

- The instruction runs `project link ... --accept-project-storage`, then
  `project setup .` and `project doctor .` in the selected Git checkout.
- It does not run legacy `quoli connect` and does not start a receiver.
- A "connected" source means a grant was exchanged. It does not prove native hooks,
  a real event, indexing, or ready state.
- No disk spool/offline project delivery exists yet (#140). Existing local history is not
  automatically imported.
- Setup codes are short-lived secrets kept in React memory only (not URL/storage/logs).
  "Cancel pending codes" cancels all pending codes for the project.
- The instruction is POSIX sh/bash/zsh oriented; shell quoting is applied to values.

## Verification (this increment)

Executed in `/home/iceq/orca/workspaces/quoli/saas-project-capture` (branch
`ICEQ-JO/saas-hosted-onboarding`):

- `node --import tsx --test tests/hosted-projects.test.ts` pass (7/7).
- `pnpm typecheck` pass.
- `pnpm exec biome check web/src/class/HostedProjects.tsx web/src/class/projects.ts tests/hosted-projects.test.ts scripts/check-hosted-projects.mjs` pass (0 errors; warnings only).
- Browser harness executed with the installed Playwright module:
  `QUOLI_PLAYWRIGHT_MODULE=/home/iceq/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.mjs QUOLI_SCREENSHOT_DIR=/tmp/quoli-hosted-projects-shots-final node scripts/check-hosted-projects.mjs`.
  The dev-server StrictMode smoke passed (`strictmode:mounted-loads`, `strictmode:create-selected`), proving the mounted-ref replay fix under real dev StrictMode.
  The full static/dev matrix run in this environment hit a Playwright click flake on the create button after disclosure check (button reported disabled at click time) before completing the remaining cases; the same create/select flow passed in isolated scripted runs and in the smoke.
- Manual synthetic browser capture (same Playwright module, loopback static build, intercepted Supabase only, fresh contexts) produced desktop/mobile/expired screenshots with no page errors: `/tmp/quoli-hosted-projects-shots-final/desktop.png`, `/tmp/quoli-hosted-projects-shots-final/mobile.png`, `/tmp/quoli-hosted-projects-shots-final/desktop-expired.png`, `/tmp/quoli-hosted-projects-shots-final/manual-shots.json`.
- No real auth login, real project service mutation, private session, or deployment was used.

## Remaining limits

- No full real Claude/Supabase/runtime proof; routes were synthetic and Supabase RPCs were intercepted.
- The automated full-matrix harness is not green in this environment because of the Playwright click flake noted above; the smoke and manual scripted evidence cover the mounted/StrictMode and key UI states, but the full requested matrix still needs a stable harness pass.
- Connected source status is still grant-only evidence; no hook capture, delivery, indexing, or ready proof.
- No project delivery/offline outbox yet (#140).
