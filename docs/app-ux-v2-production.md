# Production V2 rebuild

The owner authorized implementation of the connected redesign in the real app on 2026-12-01, superseding the prototype-only boundary of #118. This is a production React migration using existing APIs. No synthetic prototype data is imported into production.

| Increment | Delivered behavior |
| --- | --- |
| #119: Workspace and Home | Stable navigation, quieter repository/worktree controls, review queue first, estimated usage trend alongside, compact spend/live sections, retry and unknown-price states |
| #120: Session workflow | Compact session identity; review action, attention and checks before transcript details; narrow file selector and review controls; optional source-reach details |
| #121: Code, Git and Infrastructure | Source-first file reading and optional relationship graph; selected commit files in Git; service/config details and optional infrastructure map |
| #122: Supporting workflows | Real project overview and Sessions entry; scoped project navigation; mobile session list; consistent Analytics and Settings composition |

## Preserved behavior

Pairing, recording, redaction, retention, setup, project connect/disconnect/delete, optional team summary sync, session search/filter URLs, replay, recorded agent/subagent steps, code catalogs/search, Git pagination/branch reveal and manual service/layout controls remain. Recorded session context remains separate from current source, Git and config. Costs are estimates; unsupported values remain unknown.

The landing page and root README are owner-owned and unchanged. Startup, multiplayer, hosted provider metrics and GitHub PR/CI connectors remain outside this redesign. An inferred deployment relationship in config is not evidence that a deployment happened. A successful recorded command does not establish feature correctness.

## Reproducible browser check

Run the actual app with `--demo` using a fresh temporary `QUOLI_HOME` and isolated HOME/XDG/CODEX/PI config directories. Set `livePrices: false` in that temporary Store before starting. Do not use `--input-type=module` to launch the server: code-index workers inherit Node execution options and require a regular entrypoint.

With the isolated demo running on port 4792:

```sh
QUOLI_HOME=/tmp/your-demo-home QUOLI_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/check-v2.mjs
```

`QUOLI_TEST_URL` and `QUOLI_CHROME` may override loopback URL and Chrome executable. `QUOLI_CAPTURE=1` saves screenshots beside results in a fresh temporary output folder; it never overwrites repository screenshots by default. All projects must be inside the supplied temporary home, all sessions must be demo sessions, and live pricing must be disabled. Browser requests outside the demo origin are blocked and fail the check.

`QUOLI_AXE=1` also checks WCAG A/AA rules with the installed axe-core on each visited page. Automated checks do not replace screen-reader or human usability testing.

## Validation limits

Full local checks pass: 332 tests, typecheck, lint and production build. Chromium route checks cover desktop dark and phone light, project Back, search, session identity and external-request boundaries. Expanded checks exercise per-session review persistence, first diff/source evidence, selected commit and service-config actions. Final confirmation passed 38 route/viewport and 10 action geometry checks, with zero automated WCAG A/AA findings on the tested pages. Release-package construction also passed; no new version was published. Details are in [migration status](v2-production.md).

No real screen-reader, physical-device, non-Chromium or first-time-human comprehension study is claimed. Visual review is a bounded desktop/phone screenshot pass with a correction/confirmation batch, not accessibility certification.
