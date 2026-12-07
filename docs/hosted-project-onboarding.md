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

Executed in `/home/iceq/orca/workspaces/quoli/saas-project-capture` on
`ICEQ-JO/saas-account-scope` (from `origin/ICEQ-JO/saas-onboarding-reviewed`, e2fe4de):

- `pnpm typecheck` pass.
- `node --import tsx --test tests/hosted-projects.test.ts` pass (7/7).
- `pnpm exec biome check web/src/class/ClassApp.tsx scripts/check-hosted-projects.mjs` pass (touched owned files).
- `QUOLI_PLAYWRIGHT_MODULE=/home/iceq/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.mjs QUOLI_SCREENSHOT_DIR=/tmp/quoli-hosted-projects-acct-scope-895384 node scripts/check-hosted-projects.mjs` pass (**55 results / 45 asserted checks**; screenshot/overflow/axe-scope milestones reported separately). Synthetic loopback Vite dev server, intercepted Supabase only, fresh browser contexts, no real auth/mutation/private browser profile.

Focused acceptance cases added and asserted in the same harness:

- **Clipboard rejection (asserted):** denied `navigator.clipboard.writeText` in an isolated browser context; real Copy click with setup prompt visible shows the manual-selection fallback (`Copy failed. Select the text manually.`), leaves the setup code and instruction text present/selectable, and produces no secret leak/uncaught page error. No clipboard write succeeds.
- **Keyboard (asserted):** Tab/Space/Enter flow accepts disclosure (Space toggle, `:focus-visible` on focused checkbox), types project name, creates project (Enter), mints setup code (Enter), cancels pending codes (Space) with focus moving to interactive controls and actions taking effect; no mouse-click substitution.
- **Same-app account switch (asserted):** visible setup prompt plus a second delayed old-account mint pending; fixture switched to a user-2 with no projects/codes and `/auth/v1/` returning user-2; a synthetic `BroadcastChannel` `SIGNED_IN` message on the installed SDK storageKey channel (`sb-xjmuqwertdohaqlljyhw-auth-token`) plus matching localStorage session update triggers the real client `onAuthStateChange` path. `ClassApp` now keys the whole `SignedIn` subtree by `session.user.id`, so account-owned children/state/forms remount on account replacement. Prompt disappears, user-2/no-old-projects state is shown, and the released delayed old mint response cannot restore the prompt. Limitation: this uses the SDK broadcast transport, not `auth.setSession()` (no real `setSession`/`getUser` network round trip); auth/RPC remain synthetic/intercepted.
- **Account-scope stale-state regression (asserted, this fix):** seeded a synthetic joined class owned by a different user (private old name) and a synthetic stale Joined invite-form value before switch. The full harness failed before the key fix with the old team name still present after switch (`1 !== 0` at the old-team absence assertion), then passed after adding `key={session.user.id}` on `SignedIn`. After switch the old joined team name and stale form value are absent/reset, the new user/no-old-project state is shown, and class/account/project-list refetches occur under user-2 (counted requests). Existing delayed-mint no-restoration assertion remains green.

Existing coverage remains green in the same run: StrictMode mount/create, create/select/reload/back-forward, mint/copy/cancel, cancel-after-reload without in-memory code, delayed stale mint/cancel/revoke/status guards, rejected RPC + 500 mutation errors with no stuck busy state, sign-out delayed-mint no-restore, missing/mutable package config disabled states, expiry, scoped axe (`axe-scoped.json` = `[]`), desktop/mobile rich+expired overflow screenshots.

## Remaining limits

Coordinator verification on Node 24.16: the integrated account-scope fix passed
the same browser harness (55 milestones / 45 functional assertions), the seven
pure onboarding tests, typecheck, lint and build. The existing 361-test application
baseline passed before this focused remount change. Browser artifacts:
`/tmp/quoli-onboarding-account-primary`; the evidence remains synthetic.

- No full real Claude/Supabase/runtime proof; routes and Supabase RPCs were synthetic/intercepted.
- Connected source status is grant-only evidence; no hook capture, delivery, indexing, or ready proof.
- The separate queue and SQL receiver components are reviewed (#152/#153), but this
  default onboarding instruction does not enable delivery. Hook activation and
  background draining remain #140/#156 work.
- Account-switch coverage is synthetic: it exercises the real `onAuthStateChange` consumer path via the SDK BroadcastChannel transport in an isolated browser context, including SignedIn subtree remount (joined team/form + hosted project prompt). It is not real Supabase auth/session-refresh/user-fetch behavior.
- No production auth/real-Claude/Supabase readiness claim. This is preview evidence only.
