Method: dual-agent (A: `/root/design_assessment` · B: `/root/technical_assessment`), with primary-agent Orca browser testing.

# Quoli V2: product, design and functional audit

2026-12-01 · Roadmap Phase 1.5 usability/trust and Phase 2 presentation · Assessment #111 · Size M.

## Verdict

V2 improves several starting points, but does not yet deliver a coherent review workflow. It is a material workflow migration within the previous visual system, rather than a new visual identity. The valuable parts are the Changes workspace, direct evidence links and honest provenance. Keep them. The next investment should complete the journey from attention to inspection to personal acknowledgement, while recovering space for evidence.

The evidence does not establish that V1 was universally better: there was no matched, timed V1/V2 user study. It does establish concrete V2 defects and incomplete workflows. A third cosmetic pass would leave those problems intact.

## Evidence and coverage

Reviewed V2 commit `5c20652`, subsequently merged by PR #123 as `462cb11`; compared incumbent source at `c3762cd`. Inspected the actual app at `https://app.iceq.best/` read-only. Its first Home item had zero tool calls, was flagged for absent usage, and led from Open changes to No file changes to review. No private session text or screenshots are included here.

Interactive testing used the actual React app in Orca's built-in browser, with a fresh synthetic `--demo --large` store. HOME/XDG/Codex/Pi configuration was isolated, live pricing disabled, and no recorded commands were replayed. The original V2 checkout disappeared during the pass; an independent checkout at the same commit restored the test server. Interrupted captures and captures taken before content loaded were discarded as defect evidence.

| Surface | Coverage | Result and limits |
| --- | --- | --- |
| Home, Sessions, Projects, Analytics, Trends | Desktop dark and narrow light; search/empty state/reload; real Home action | Reachable; no document overflow in measured states. Home triage and completion fail below. |
| Project Overview and Sessions | Both sizes, small and large synthetic projects | Reachable. Older-than-200 retrieval is source-verified, not a 201-record browser test. |
| Session Overview and Changes | Both sizes; diff/recorded edits/source; review persistence; injected 503 | Evidence tabs work. All eight files marked reviewed still leaves Home task. Overview hides review failure. |
| Activity | Both sizes; failed filter, Time chart, replay previous step, shortcut dialog | Failed filter exposes the two recorded failures; replay reports step 24/25. Full playback over long sessions not measured. |
| Code | Both sizes, roughly 2,400-file repository; file/source/graph switching; Routes and Database | Core transitions work. Repeated entry controls and file lists delay source inspection. |
| Git | Both sizes and large history; selected commit | Commit detail works. External GitHub actions were not executed. |
| Infrastructure | Both sizes; service selection and Open config in Code | Selection retains session context. Freshness limitation is source-verified. |
| Settings | All six sections at both sizes; preview; invalid budget; save and restore valid budget | Preview and budget validation work. No private deletion, setup removal, sync enablement or account changes executed. |
| Search/help | Ctrl-K, query returning code and recorded evidence, ? and Escape | Search works. Shortcut help describes obsolete Code controls. |

The completed route pass covers **42 route/viewport combinations at 1280×900 and 390×900**, with actual `innerWidth` checked after navigation. No document overflow or visible error state occurred in those visits. This does not establish readable layout, complete control coverage, or physical-device usability. Nineteen scripted workflow checks passed, followed by four checks reproducing completion/error defects and manual Activity/search/replay checks.

At the audited commit, **332 tests, typecheck, lint and production build passed** in the independent technical pass. The build warns about a 507.40 kB app chunk (156.68 kB gzip); this is not a measured latency regression. No app code changed during the audit.

## Design health

These are editorial heuristic scores, not user-study measurements.

| Heuristic | /4 | Principal evidence |
| --- | ---: | --- |
| Visibility of status | 3 | Good provenance and loading states; Overview failure remains loading. |
| Match with real work | 3 | Strong file/session vocabulary; capture warnings masquerade as code-review tasks. |
| Control and freedom | 2 | Personal file marks have no corresponding task completion. |
| Consistency | 3 | Shared tokens and controls; repeated context and branch scope differ by lens. |
| Error prevention | 2 | Good form validation; retention save has immediate destructive consequences. |
| Recognition over recall | 2 | Full Home queue cannot be reached; navigation vocabulary accumulates. |
| Efficiency | 3 | Search, shortcuts and adjacent diff work; mobile chrome is expensive. |
| Minimalist design | 3 | Restrained styling; too many rows before evidence. |
| Error recovery | 3 | Many Retry paths; Overview drops one important error/retry pair. |
| Help | 3 | Contextual guidance exists; Code shortcuts contain stale instructions. |
| **Total** | **27/40** | **Acceptable foundation; significant workflow work remains.** |

Design specificity: Quoli's semantic activity colors, recorded-versus-current context and cross-lens evidence links are product-specific. The neutral Inter/monospace shell is familiar and useful. Distinctiveness should come from following the agent-to-code thread, rather than more accent colors or ornamental cards.

## Priority findings

P1 is a major task/usability problem; P2 is a real problem with a workaround. No P0 was established.

1. **P1 — The review queue confuses code review with recording health.** A zero-call session missing usage receives Open changes, which opens an empty review. `server/app.ts:721–741` mixes failures, edit signals, missing usage, missing prices and duration; `web/src/pages/Dashboard.tsx:136–145` always offers the same action. Separate change review from capture/pricing attention. Route each item to the evidence capable of resolving it. Otherwise the leading action repeatedly disappoints users. Suggested: `/impeccable shape`.

2. **P1 — Review never reaches a finished state.** Browser reproduction: mark all eight files in the synthetic refund session reviewed; return Home; the same session remains in Work needing review. Marks are browser-local in `web/src/lenses/ReviewLens.tsx:23–37`; Home uses unchanged server signals in `server/app.ts:230–234`. Propose a separate reversible personal acknowledgement of a specific evidence snapshot, with a clear rule for reopening when evidence changes. Preserve the original signals and avoid shared approval/correctness claims. Otherwise Home cannot function as a work queue. Suggested: `/impeccable shape`.

3. **P1 — The rest of the queue has no destination.** Home shows four of N, then links to unfiltered Sessions (`Dashboard.tsx:66`, `151–157`). Sessions has no equivalent review filter. The backend also caps review results at 20, while the UI presents that length as its count. Expose one complete, consistently ordered queue, with truthful pagination/counts. Otherwise reviewers must reconstruct the rules to find item five. Suggested: `/impeccable clarify`.

4. **P1 — Mobile Changes spends the first screen on chrome.** In the fresh 390px capture, diff content begins around y=730. Workspace navigation, project/lens rows, session identity, branch tools, reach disclosure, file navigation, file metadata and diff tabs precede it. Reviewed also appears twice. Consolidate personal review controls and compact session context after entry; keep the file picker and diff mode near the evidence. No horizontal overflow is a necessary but insufficient check. Suggested: `/impeccable adapt` and `/impeccable distill`.

5. **P2 — Code is another landing page before it becomes a reader.** Desktop repeats changed files in the left navigator and central buttons, after project/session rows, stack badges, mode toolbar and reach disclosure (`web/src/lenses/MapLens.tsx:224–251`, `316–354`, `452–467`). The large repository repeats the same composition with longer paths. Keep one starting list, bring the reader into the first content viewport, and disclose graph/index controls when needed. Otherwise the user learns a second dashboard before seeing code. Suggested: `/impeccable distill`.

6. **P2 — Review failure looks like permanent loading in Overview.** Reproduced with a synthetic 503 from `/api/review`: Overview continues Loading change details and offers no error or retry. `Board.tsx:486` omits the existing review error/retry; `Summary.tsx:113–118` treats null as loading. Pass those existing values through and label any recorded-edit fallback. Otherwise transient failure silently blocks understanding. Suggested: `/impeccable harden`.

7. **P2 — Infrastructure has no usable freshness loop.** V2 suppresses the external inspector, removing its Rescan repository action (`Board.tsx:256`), while the live handler refreshes code/Git/graph but not Infrastructure (`151–164`). Add Infrastructure to the existing refresh path and expose an in-lens rescan with last-updated feedback. The stale-after-edit scenario is source-verified; it was not reproduced with a real Docker deployment. Suggested: `/impeccable harden`.

8. **P2 — Git and Infrastructure initially reserve large panes for instructions.** Both open with a sizeable blank inspection area. Service and commit selection work, but the first view contributes little. Show a concise relevant overview or select an explicitly relevant session item, with predictable Back behavior. Never imply a session association absent from the evidence. Suggested: `/impeccable layout`.

9. **P2 — Branch scope depends on a tooltip outside Git.** The shared board shows the repository's current branch (`Board.tsx:300–304`), adjacent to the session's recorded branch. Historical sessions after a branch switch can display different names without visible qualifiers. Reuse Git's Recorded branch / Repository now wording. Suggested: `/impeccable clarify`.

10. **P2 — Project All sessions cannot retrieve the 201st session.** `server/db.ts:149–155` caps the result at 200; `ProjectOverview.tsx:79–89` renders it without a retrieval action. The disclosure is honest, but the destination is incomplete. Add real paging before calling it all sessions. This backend limit predates V2. Suggested: `/impeccable harden`.

11. **P2 — Two accessibility/trust details need targeted work.** Diff additions/deletions rely on aria-hidden signs and visual color (`ReviewLens.tsx:139–151`); provide accessible line kind/number text. Shortening retention is applied immediately by generic Save changes (`Settings.tsx:58–65`, `198–239`); show the concrete deletion consequence and use an explicit destructive checkpoint. Neither screen-reader output nor deletion was exercised. Suggested: `/impeccable audit` and `/impeccable harden`.

12. **P2 — Help teaches obsolete Code interactions.** The observed ? dialog still describes an explorer tree and bracket keys for caller/callee hops (`web/src/a11y.ts:69–71`), while the current Code keyboard handler implements slash-search and open-in-editor. Update help with the actual interaction contract and check the advertised keys. Otherwise built-in assistance sends new users toward controls they cannot find. Suggested: `/impeccable clarify`.

## What to preserve

- Changes has a useful grouped file list, adjacent evidence and personal progress. Source, recorded edits and Git differences remain distinct.
- Semantic hue is consistent enough to keep: edited/read/run/failed colors communicate more than an additional brand accent would.
- Search reaches symbols, files, prompts and errors. Session identity survives the tested cross-lens links; the source/graph switch and service-to-config path work.
- Unknown monthly spend remains unknown, not zero. Do not replace qualified evidence with reassuring but unsupported summaries.

## Detector and accessibility evidence

The static Impeccable detector scanned 80 app files under pages/components/lenses and returned **zero findings**. Browser detector overlays were successfully injected on Home, Changes and Code. Runtime warnings included clipped positioning, tiny/cramped text and text occlusion. Hidden disclosure content was falsely classified as overlapping visible content; global stylesheet declarations were also flagged even when inactive. Semantic live-dot animation and edited-line stripes are not defects merely because the generic scanner flags them. These outputs were not promoted into the finding count without verification.

A separate axe-core A/AA scan of the rendered Changes page returned zero violations after detector overlays were removed. The overlay itself introduced a scroll-focus warning. That diagnostic-tool warning is excluded. This single-page scan is not a new app-wide certification. Temporary overlay/test servers and audit tabs were cleaned up; no persistent user-visible overlay is promised.

## Proposed delivery sequence

These are bounded implementation drafts to reconcile with #112–#118, not additional implemented features or automatic reopening of every old issue.

| Order / size | Outcome | Acceptance gate |
| --- | --- | --- |
| 1 — M, Phase 1.5 | Complete triage and personal review | Distinguish code review from capture health; correct CTA for zero-edit work; reach item five and >20 items; acknowledge a snapshot and reopen on a stated evidence change. No shared approval. |
| 2 — M, Phase 1.5/2 | One compact review workspace | Stable project/session identity; Changes as the main review surface; Activity and Code as evidence destinations; one file navigator; contextual replay; useful diff/source in the first viewport at laptop height and 390px. Preserve deep links, Back and keyboard use. |
| 3 — M, Phase 1.5/2 | Reliable evidence exploration | Overview error/retry, Infra rescan/freshness, recorded/current branch qualifiers, paged sessions, accurate help, accessible diff meaning and explicit retention consequences. Preserve trust boundaries and existing parsers. |
| 4 — M, Phase 1.5 | Validate a connected design before rollout | Working prototype with small/large/no-edit/partial/error states. Compare the same tasks against current V2; measure time, wrong turns and ability to explain scope. Test desktop, narrow layout, keyboard and a real screen reader. Finish with `/impeccable polish` only after workflow acceptance. |

Design target: Home identifies the next meaningful action; one selection follows the same session through Changes, Activity, Code, Git and Infrastructure; details explain the evidence without overwhelming it. Analytics remains a destination for spend/trends. Product character comes from that connected thread.

Proposed comprehension gate: an unfamiliar developer can identify the task, the changed files, the latest relevant check and its timing, and the distinction between recorded evidence and repository-now state. Completing personal review produces visible closure. Set timed success thresholds after a baseline rather than inventing benchmark improvements.

## Persona and cognitive-load checks

Alex, reviewing many sessions, loses the queue after four items and cannot clear completed work. Jordan, opening a non-edit session, receives an empty Changes screen as the primary action. Sam, using a screen reader, lacks explicit added/removed meaning in the diff. The emotional valley is at the end: successful inspection gives no relief on Home.

The six lens choices are understandable domains, but several screens add multiple secondary control tiers. Code duplicates recognition work; mobile Changes turns metadata into a long entry toll. Preserve useful capabilities while reducing the controls visible before the primary task.

Questions for the next design brief: what exact evidence snapshot is personally acknowledged, and what reopens it? Which screen should own the user's next action after inspection? These need explicit product answers before implementation; neither requires erasing event history or implying feature correctness.

Not checked: destructive private-data actions, new recording installs, real sync/team permissions, paid integrations, live provider deployments, physical devices, non-Chromium engines, sustained-load performance or a matched first-time-user V1/V2 comparison. No production app/configuration or real session data was changed. Source-only findings are identified above.
