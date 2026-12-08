# Hosted owner preview — Phase 1.5/3/5 #197

Deployed 2026-12-08 for the owner's requested test. This is a partial product preview, not the complete SaaS or a production release.

App: https://quoli-owner-preview.vercel.app/app/

Workspace deployment: `quoli-owner-preview-1dijp2zkv-iceq-jos-projects.vercel.app` (source `a0d2052`, #207; includes #196/#203).

Infrastructure is separate: Vercel project `quoli-owner-preview`, Node 24.x; Supabase project `hrdqyrvinozsynmdgjrl` (`quoli-owner-preview`, Frankfurt, free organization/nano). The existing Quoli project, its database and production aliases were not changed. Only the new test project’s own `quoli-owner-preview.vercel.app` alias was advanced to the workspace preview. This is a stable test address, not a promotion of the existing Quoli production service. Auth redirects preserve earlier preview URLs and add the stable test address.

The CLI artifact is pinned to an immutable deployment containing `publish-file`:
https://quoli-owner-preview-9jc8lpplg-iceq-jos-projects.vercel.app/quoli-0.3.10.tgz

No administrative credentials or test-account sign-in links belong in this document. Temporary owner sign-in access is supplied privately. Test credentials are held outside the repository with private permissions.

## Test without connecting a repository

1. Sign in using the private one-time test-account link. This is a synthetic preview account, not your production account.
2. Select **Preview example — synthetic activity**.
3. Open the recorded session. Overview groups its recorded work; Changes shows the recorded Write input and marks its missing start event. Activity retains the raw events. Its prompt, file-write result, test-command result and stop event were generated as synthetic data; the recorded commands were never executed.
4. In Activity, expand recorded details, mark the session reviewed, refresh/reload and undo the review.
5. The example source is deliberately revoked. History should remain readable even though it can no longer publish new events.

## Test a real connection deliberately

Use a disposable Git checkout first. Install Node **24.16 or newer within Node 24**; the project package currently requires `>=24.16.0 <25`.

1. Open **Project settings**, read and check the cloud-storage disclosure, enter a name and create a new project.
2. Generate a setup code and copy the generated instruction. Run it through your agent in that exact checkout. Replace the `cd <your-git-checkout>` placeholder with the checkout path.
3. The instruction links the checkout, installs project-only Claude Code delivery hooks, and runs doctor. A connected grant is not proof that an event arrived.
4. Start a new Claude Code session there and make a small harmless change. Refresh sessions in the hosted project to look for stored activity. One native Claude Code owner test has now delivered five events in one hosted session, also visible in the owner’s screenshot. This verifies that bounded test, not every hook, agent, offline condition or complete capture.
5. If necessary, use the displayed **flush** command to retry queued events. The displayed **watch** command runs in a separate terminal for idle retries; it is a foreground runner, not an installed background service.
6. Review recorded evidence in the hosted page, then revoke the source to stop future publication. Remove the project hooks with the same versioned package's `project remove <repo>` command. Stop a foreground watch with Ctrl+C.

The hosted project workspace uses Activity, Code and Project settings. Legacy local/team onboarding is hidden in this mode. Use Node 24.16 above for the package.

## Verification performed

- Supabase CLI applied the reviewed migrations to the new isolated managed database. Its normal push rejected session migration `20261207120000` because `LOCK TABLE` requires an explicit transaction. That migration was then applied using the Postgres client with `--single-transaction`; only after success was its exact version marked applied with `supabase migration repair`. The remaining migrations pushed successfully. No prior production migration was rewritten. The CLI emitted a nonfatal pg-delta certificate/cache warning after applying the remaining schema.
- Actual managed Auth password sessions for synthetic users, project create/setup/exchange, ingest/replay, session reads, foreign-owner denial, finish/undo, HTTP409/PT409 stale rejection, revocation denial and retained history passed. No synthetic JWT/auth schema shim was used for these checks.
- The deployed browser used real managed sessions/RPCs: desktop/mobile project and activity display passed with zero page errors and no horizontal overflow; desktop mark/undo passed through the UI.
- The existing synthetic onboarding matrix passed 55 milestones / 45 assertions. Hosted project/session/review pure tests passed 25/25. Typecheck and both Vercel builds passed. The pinned tarball returned HTTP200.
- Auth and generated project instructions now use one URL/key configuration module, fixing divergent defaults and environment-variable aliases. Project-mode sign-in copy describes full-project storage; explicitly disabled OAuth providers are hidden.

## Remaining limits and cleanup

No complete codegraph/Git/Infrastructure/analytics parity, bulk source upload, comprehensive native-agent acceptance, production operations/load/restore proof or general-user release is claimed. The selected-file command under #196 and bounded Code reader under #203 are included in this test deployment. Redaction is best-effort; project consent is explicit; old local history is not imported.

## Explicit source-file test (#196/#203)

Code shows published source snapshots; it does not automatically upload the repository. In an already linked test checkout, explicitly publish one non-sensitive text file:

```sh
npx --yes 'https://quoli-owner-preview-9jc8lpplg-iceq-jos-projects.vercel.app/quoli-0.3.10.tgz' project context publish-file . src/example.ts
```

Replace `src/example.ts` with the selected repo-relative path. This publishes inventory metadata and that file's redacted text; other inventory entries may not have stored bytes for the new revision. Open Code, select the source and file, and use Refresh code after another publication. Existing links need no new setup code.

Primary validation: 118 integrated Node24 tests, typecheck, touched-file Biome and release packaging passed. Copied-release CLI publication to managed Supabase returned delivered and owner reads matched the exact synthetic content/hash/revision. Desktop/mobile managed Code reads, hash verification, collapsed details and reload passed with zero page errors/overflow; existing Overview/Changes/Activity and desktop review/undo passed too. Only synthetic fixtures were used. PRs #204/#205 remain reviewable; no main merge was performed. The unrelated preexisting SQL test edit is excluded from commits.

## Publish several selected files as one snapshot (#207)

Use the current versioned package in an already linked test checkout:

```sh
npx --yes 'https://quoli-owner-preview-9jc8lpplg-iceq-jos-projects.vercel.app/quoli-0.3.10.tgz' project context publish-files . src/a.ts src/b.ts
```

Replace those paths with the explicitly selected non-sensitive files. Limits are
32 paths, 8 MiB aggregate redacted text and 512 KiB per file. Retry the same command
after offline/interrupted delivery; queued bytes and revision remain unchanged.
Different selected sets do not replace pending work. No reconnect is required.
Hooks/watch do not retry source snapshots; use this explicit command.

The full Node24 suite passed 487/487; eleven batch acceptance tests include real
process exits, concurrent requests and corrupt-state rejection. Typecheck, Biome,
packaging, copied/downloaded package checks and actual managed publication/read-back
passed. Desktop/mobile Code opened both synthetic files under one revision, verified
hashes and retained selection on reload with zero errors/overflow. PR #208 records
the change. Only the isolated owner-test alias was advanced; no main merge or
production promotion occurred. Whole-repository/graph/Git/Infrastructure parity
is still incomplete.

The sign-in email provider is the new Supabase project's default setup; external-user email delivery/custom SMTP and GitHub OAuth have not been configured. Use the private one-time test-account access for the owner test. A sign-in link is a bearer credential; do not publish it.

Revoke sources in the project before ending a connection test. The isolated Supabase project and Vercel test project can be paused/deleted when testing ends; deleting the database destroys this preview's test records. No automatic teardown is scheduled. The organization was verified as free before creation; no paid plan or upgrade was selected. Normal free-tier quotas and inactivity behavior still apply.

## Workspace entry (#199)

The connected-project URL now opens recorded Activity. Use Project settings for
connection setup, another project or source management. The local-app link and
legacy computer/team onboarding are omitted in hosted mode. Back/Forward and reload
preserve the Activity/settings destination; leaving settings clears the setup code.
This is a navigation improvement, not full hosted lens parity.

Validation for this increment: 25 hosted pure tests, typecheck, build, onboarding
browser matrix (57 milestones / 47 assertions), and session/review browser matrix
(38 milestones / 31 required) passed. Synthetic desktop/mobile screenshots were
inspected; scoped axe and overflow checks passed. Native owner capture had already
produced five hosted events in one session; no private content was used as a fixture.

Review follow-up: workspace tabs stay disabled during a connection mutation, so
switching views cannot clear the busy guard and resubmit that request. The delayed
mint browser case verifies both tabs stay disabled until selection changes or the
request finishes. Independent read-only review found no blocking safety or layout
issue; the primary inspected the synthetic desktop/mobile PNGs.

The workspace preview was verified on the stable alias against managed Supabase
using the synthetic preview account: desktop/mobile project entry, settings/back
navigation, recorded activity, and desktop review/undo passed with zero page errors
and zero horizontal overflow. Existing real-owner project data was not used as a
fixture or modified by this browser check. No extra agent install is required for
the navigation update; signing in on the stable origin may be necessary once.
