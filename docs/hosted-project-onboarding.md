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

- `node --import tsx --test tests/hosted-projects.test.ts` (pass).
- Typecheck/build/lint run recorded in the worker report for this change.
- No real auth login, real project service mutation, private session, or deployment was used.
