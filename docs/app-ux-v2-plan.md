# Post-audit V2 implementation plan

Owner-approved on 2026-12-01 after the [V2 audit](app-ux-v2-audit.md). Roadmap:
Phase 1.5 usability/trust and Phase 2 evidence presentation. All audit findings
are included below. Each increment is size M, lands through its own reviewed PR,
and preserves the local evidence model. This plan supersedes treating the audit's
delivery sequence as unapproved drafts.

| Order | Issue | Audit findings | Deliverable | Status |
| --- | --- | --- | --- | --- |
| 1 | [#125](https://github.com/ICEQ-JO/quoli/issues/125) | 1, 2, 3 | Correct triage actions; separate capture/pricing health; complete seven-day queue; reversible personal snapshot acknowledgement | Implemented in [PR #131](https://github.com/ICEQ-JO/quoli/pull/131), awaiting review/merge |
| 2 | [#126](https://github.com/ICEQ-JO/quoli/issues/126) | 4, 5 | Compact mobile/desktop review workspace; one file navigator; source-first Code without duplicated starting lists | Planned |
| 3 | [#127](https://github.com/ICEQ-JO/quoli/issues/127) | 6, 7, 9 | Overview error/retry; Infrastructure rescan/freshness; explicit recorded/current branch scope | Planned |
| 4 | [#128](https://github.com/ICEQ-JO/quoli/issues/128) | 8, 10 | Useful Git/Infrastructure defaults; retrieval beyond 200 project sessions | Planned |
| 5 | [#129](https://github.com/ICEQ-JO/quoli/issues/129) | 11, 12 | Accessible added/removed diff meaning; explicit retention consequence/confirmation; accurate keyboard help | Planned |
| 6 | [#130](https://github.com/ICEQ-JO/quoli/issues/130) | Cross-cutting | Connected-journey validation with small/large/no-edit/partial/error states; keyboard, narrow layouts and real human/assistive-technology gates | Planned |

## Interaction contract

Home distinguishes work inspection from missing capture/pricing data. Its complete
review queue retains the same reasons and ordering as its preview. A session with
no recorded edits opens Overview rather than an empty Changes screen.

Personal completion acknowledges a recorded event/usage snapshot in this browser.
It is separate from per-file checkmarks, shared approval and feature correctness.
It can be undone; new recorded events or changed reported usage reopen it. Prices
or display-title changes alone do not invalidate it. Append-only evidence remains
unchanged. Repository-now changes remain visibly separate from captured history.

The compact workspace is prototyped as a connected journey before broad production
layout replacement. Existing URLs, Back/Forward, selection, catalogs and replay
remain available. One source/file starting point should lead to useful evidence
in the first content viewport, rather than another screen of duplicated controls.

## Acceptance and validation

Each issue owns concrete acceptance criteria, dependencies, test plans and privacy
constraints. Keep `pnpm demo`, tests, typecheck, lint and build working. Use only
isolated synthetic stores for development/browser changes. Check desktop dark and
narrow light together, keyboard recovery and honest empty/error/partial states.
Human comprehension, physical devices and screen-reader work remain pending until
actually performed; automated checks never count as their completion.

Before rollout, an unfamiliar developer should identify the task, changed files,
latest relevant check and subsequent edits, distinguish recorded from current
state, and reach visible personal closure. Establish a timed baseline before
claiming improvements. Finish visual polish after workflow acceptance.

## Boundaries

No landing/README redesign, new UI framework, parser/ingestion expansion, shared
approval, paid API, GitHub/provider connector, startup or multiplayer changes.
Existing redaction, local-first storage, opt-in sharing and destructive safeguards
remain. No automatic merge or deployment is authorized by this plan.
