# V2 production migration

The owner authorized the complete production redesign on 2026-12-01 after reviewing the connected synthetic prototype (#118). The prototype establishes direction; production uses the existing local APIs and recorded evidence. It is not embedded as the app and its synthetic fixture records are not migrated.

The implementation builds on the reviewed foundation in PR #115. Work is divided by surface, then validated as a connected product:

| Increment | User outcome | Tracking |
| --- | --- | --- |
| Shared shell and Home | Stable workspace navigation; completed-work review leads, trends and live work alongside | #119 |
| Session review | Short Overview, readable Changes and Activity, evidence before secondary details | #120 |
| Project lenses | Guided Code, relevant Git and service/configuration inspection | #121 |
| Supporting workflows | Project overview and sessions, workspace collections, Analytics and Settings | #122 |

## Navigation and evidence

A bare project URL opens its overview. The project has Overview, Sessions, Code, Git and Infrastructure destinations. Existing explicit lens and selection bookmarks retain their destination. The Sessions destination is local to the selected project; workspace Sessions retains its persistent URL filters. Session navigation retains Overview, Changes and Activity alongside the project lenses so source, commit and service links keep the selected session context.

Opening another session remounts the board with that session's identity. This prevents the previous session's fetched data, review component state or replay cursor from appearing under a new session heading. Personal review marks remain browser-local and session-scoped. Repository-now information stays distinct from recorded session evidence.

## Boundaries

No parser expansion, new ingestion contract, deployment provider, GitHub PR/CI integration, startup redesign or multiplayer work is part of this migration. Existing pairing, redaction, retention, project lifecycle controls, optional team summary sync and local evidence boundaries remain. Unknown usage and prices do not become zero. Config declarations do not prove deployed state or an effective database schema.

The owner maintains the landing page and root README separately.

## Validation status

All four increments are integrated in the production branch. Full local validation passes: 332 tests, lint, typecheck and production build. The expanded browser pass verifies 38 routes/viewports and 10 action geometry checks, plus project Back, search, session identity, per-session review persistence and external-request checks. The action pass found insufficient mobile source space; the correction compresses stack/secondary session metadata, shows graph controls only in graph mode, and offers full session identity as a disclosure while exploring project evidence. First diff/source evidence and commit/service actions are hit-tested against overlays. Final accessibility confirmation is in progress. No release, screen-reader certification or human comprehension study is claimed here.

The final Chromium confirmation passed all 38 route/viewport and 10 action geometry checks with zero automated WCAG A/AA findings across the tested pages (axe-core 4.11.0). Corrections include mobile source containment, explicit names for compact navigation controls, readable diff/Git timestamps, locally scrolling Prices tables and setup actions outside the disclosure trigger. `pnpm pack:release` also passed; this verifies packaging without publishing a new version.
