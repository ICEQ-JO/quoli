---
target: "Quoli app UX V2, Phase 1.5 #111"
total_score: 25
max_score: 40
na_heuristics: 
p0_count: 0
p1_count: 4
timestamp: 2026-11-30T15-49-36Z
slug: web-src-pages-board-tsx
---
Method: dual-agent (A: independent source + synthetic Orca design review · B: independent detector + synthetic Orca DOM/browser evidence), supplemented by primary-agent visual inspection of owner-authorized local app and supplied screenshots.

# Quoli app UX V2 assessment — Phase 1.5, #111

Status: proposed direction for owner discussion; no production UI changes. Landing/README, startup and multiplayer excluded.

## Verdict

Quoli has product-specific evidence and useful investigation primitives. Its composition exposes the storage/graph model before a user's task. The largest opportunity is one stable shell and a clear path from activity to change review to supporting evidence. Preserve functionality and recorded/derived/inferred distinctions while replacing the hierarchy.

## Heuristic assessment

Heuristic judgment, not a human comprehension study. 0 severe to 4 excellent.

| # | Heuristic | Score | Main gap |
|---|---|---:|---|
| 1 | System status | 3 | Capture readiness, fresh activity and provider connection are easy to confuse. |
| 2 | Real-world language | 2 | Hops, matched symbols and reach mechanics precede the user's question. |
| 3 | Control and freedom | 3 | URL navigation and filtering are useful; exploration context remains complex. |
| 4 | Consistency | 2 | Changing header controls reflow and clip lens navigation. |
| 5 | Error prevention | 3 | Guarded actions; heuristic risk/review state can still be overinterpreted. |
| 6 | Recognition | 2 | Users must remember which view contains each piece of evidence. |
| 7 | Efficiency | 3 | Filters/shortcuts exist; ordinary review still requires cross-view hunting. |
| 8 | Minimalism | 2 | Technical panels and raw records dominate decision surfaces. |
| 9 | Recovery | 3 | Retry and missing-data states exist; the next useful action is uneven. |
| 10 | Help | 2 | Many caveats, little guided explanation of the review workflow. |
| | Total | 25/40 | Mixed usability; substantial structural redesign warranted. |

## Evidence and method limits

Primary walkthrough covered Dashboard, Sessions/filtering, Summary, Review, Agents Steps/Time chart, Code Explore/Routes/Database, Git/commit selection, Infra, project context without a session, Usage Spend/Trends, Projects, all Settings sections and global search. Actual local app at 1315x731 dark; supplied screenshots show wider light mode. Workers used isolated synthetic data only. No private captured text is reproduced here.

The actual 26-prompt, 327-call session had a Summary scroll region 610px high with 9659px content. The review section began around y4889 and changed files y5161, while the opening prompt section began y213. Review detail had only264px vertical space while a zero-result reach panel occupied about255px. Synthetic B independently measured Review detail276px and Code content199px with a256px reach panel. Navigation changed from two rows to three, with negative tab y positions confirmed visually by the primary agent.

Static detector: no findings in pages/lenses/components; one broad-source warning at web/src/redesign.css:1644 for a side accent border. Treat as design-choice-dependent, not a confirmed defect. Regex scanning cannot establish usability. B injected the detector and found overlay DOM nodes but could not validate visual correctness or extract reliable console detail. Its tab and script server were closed, so no persistent overlay remains. Browser screenshot timeouts/crashes limited B's capture and narrow checks; root had successful screenshots plus DOM inspection. These failures are tool evidence limitations, not attributed app defects.

## Strengths to preserve

- Recorded activity, code, diff and Git evidence can be linked rather than merely summarized.
- Missing usage, estimated prices and inferred relationships are represented honestly.
- Review file navigation, activity filters, keyboard primitives, source reader and graph engines already exist; reuse them rather than rebuild ingestion.

## Primary findings

### P1 — Unstable navigation and mixed context

Project/branch selection, variable hints, tabs, search/replay/details compete in one header. Session/project views change available destinations. Sidebar combines global navigation, privacy status, projects and worktrees.

Proposal: one persistent sidebar and fixed context header, with a separate stable navigation row. Project/session context must be explicit. Opening evidence changes the body only. Worktrees stay inside their project behind deliberate expansion; privacy/sync status becomes a concise accessible status with details. Settings retains administrative actions. Suggested command: /impeccable layout.

### P1 — Session summaries bury the decision

Raw prompt history and long command lists precede the information a returning developer needs.

Proposal: compact Overview first: recorded changes, items needing attention, recorded validation and cost/coverage. One Review files action. Review presents changed-file list, readable diff and relevant evidence. Conversation and full command history are expandable drill-ins in Activity. A local checklist remains explicitly local and does not become approval or QA certification. Suggested command: /impeccable distill.

### P1 — Code exploration is mixed with session diagnostics

Session reach dominates Code/Routes/Database even when matching yields no useful symbols. The empty expert canvas asks users to invent a starting point.

Hops mean relationship steps in the static source graph: one is a direct connection, two includes a connection through another symbol. They are not elapsed time or network latency. This is an advanced graph control.

Proposal: project code exploration starts with changed files in session context, or searchable files/routes/tables in project context. Possible connections are shown beside a selected change, in plain groups, with evidence and limits. Advanced graph depth is optional. Zero matches produces a concise useful alternative (inspect file/diff), not a large diagnostics report. Do not invent High/Medium confidence labels without a defined evidence contract. Suggested command: /impeccable clarify.

### P1 — Home needs operational overview and a clear attention queue

Dashboard duplicates lists and exposes counts/barcodes without a strong decision hierarchy. Long duration alone sends weak signals into review. Graphs exist deeper in Usage but are absent from the daily overview.

Proposal: Home combines active/recent activity, prioritized attention with explicit reasons, a short recorded change feed, and a small number of drillable trend charts for estimated spend/tokens, recorded activity and failed tool calls. Project/time context is shared. Differentiate capture configured from an agent active now; display freshness. Failed calls are not proof of bugs; missing data is not zero. PR/CI status needs separately scoped, opt-in GitHub API access; local git cannot supply it. Suggested command: /impeccable shape.

### P2 — Git/Infra offer inspection without enough direction

Git initially shows a repository-wide branch graph, including many irrelevant local worktrees. Infra is configuration evidence with disconnected providers, but the layout invites runtime-health expectations.

Proposal: Git opens to current branch changes and relevant commits with file/diff/session drill-ins; full history remains available. Infra starts with declared services/relationships and available local runtime data, labels remote status unavailable, and links each service back to config/code. Keep derived relationships distinct from deployed state. Suggested command: /impeccable shape.

## Proposed information architecture

Global: Home, Sessions, Projects, Analytics; Settings in footer. Project area: Overview, Sessions, Code, Git, Infrastructure. Session area: Overview, Changes, Activity, with contextual links into project Code/Git/Infrastructure that preserve session context. These names/topology are proposed, not accepted or shipped. Existing six lens capabilities remain reachable; the proposal changes their grouping and hierarchy.

Home answers what is happening/needs attention. Session Overview answers what was requested/recorded and what to inspect next. Changes supports review. Activity supplies the recorded timeline. Project surfaces explain repository context without pretending it belongs exclusively to a session.

## Persona walkthroughs

- Returning developer: Home attention item → compact session brief → first flagged changed file → diff and relevant recorded check → next file. Current interruption: long prompts, repeated reach diagnostics, evidence split across views.
- First-time developer: select project → useful overview/start point → open one recorded session. Current interruption: worktree/project duplication and jargon before a useful first action.
- Reviewer/QA: inspect change → see checks recorded after the edit and any failures/missing evidence → follow related files → record local review progress. Current interruption: risk/graph/checklist labels can appear more authoritative than their evidence; no guided progression.

## Smaller observations

Session names copied from greetings are weak scanning labels; naming improvements need an explicit source/derived contract. Prices headings are overloaded with provenance text. Project management actions sit beside navigation. Tool-category barcodes need a clear purpose or less prominence. Preserve keyboard focus, reduced motion, readable empty/error states and visible material evidence limits; tooltips alone are insufficient.

## Proposed delivery and validation

1. Stable app shell + compact session Overview/Changes, with long-session fixtures and realistic branches/paths. Reuse components/data APIs. No new UI framework required.
2. Home observability and useful activity feed from available local data; GitHub PR/CI connector is a separate scoped dependency.
3. Code/Git/Infra task flows using the same evidence drawer and context conventions.

Before implementation settle the principal daily task: reviewing completed agent work versus monitoring ongoing work. Do not choose a theme to decide product hierarchy. tweakcn can help explore theme tokens but does not resolve information architecture; current app uses React/custom CSS, so wholesale framework migration needs separate justification.

Acceptance targets: stable header/tab placement across views and inspector states at supported widths; essential session outcome/attention visible before raw transcript; useful diff space; explicit next action in empty/partial states; keyboard-complete review flow; responsive 1440/1280/768/390 checks; realistic long-session and empty fixtures. Ask real developers to identify what changed, what recorded checks failed and what they would inspect next, then validate comprehension. No screen-reader, real-device, non-Chromium or human comprehension pass was completed in this assessment.

Owner decision after assessment: Review completed agent work first, with live monitoring alongside. Home attention and session landing actions should prioritize the completed-work review journey; live monitoring remains visible and directly reachable. Other structural/visual proposals above remain recommendations rather than shipped behavior.

## Foundation implementation validation (#112–#114)

Implemented on the V2 integration branch in draft PR #115 (open, unmerged): stable context/navigation rows; Home with four review actions beside estimated spend/trend/live work; session Overview with changes and classified checks before transcript disclosures; collapsed optional current-source connections. Compatible lens URL IDs and evidence provenance remain intact. Git #117 adds a compact session-oriented Git context and review actions on the same branch; deeper Infrastructure/PR/CI workflow redesign remains future work.

Post-review fixes landed after independent finish review: `de020f4` restored mobile access to the “This computer” connection disclosure and made the open “Possible connections in current source” panel a focusable keyboard-scroll region; `ea4fd8` corrected the mobile disclosure to open below its trigger, kept the panel inside the 390px viewport, and clarified the reach-region accessibility rationale. The foundation was independently reviewed and integrated with these fixes.

## Code guided starts and mobile review validation (#116)

Implemented on the same integration branch (draft PR #115, unmerged): Code shows session/project guided starts, a read-only source reader, and Back/Forward selection reset that clears stale trail/selection state. On narrow viewports the Browse code navigation defaults collapsed so changed-file actions remain reachable; `/` opens/focuses search for keyboard access. Selected-file hint text is read-only (`inspect/read`, not edit). A 390x844 recapture verified the first changed-file action is fully in viewport and unobstructed by the bottom status bar (elementFromPoint center+corner hits on the button, not footer chrome).

Combined validation on clean `efe38e2`: 329 tests passed, lint, typecheck, production build and diff check passed. Orca browser walked all six session views at 1280×800: tabs stayed on one row and document width matched the viewport. Home and Overview screenshots were inspected at desktop and 390px; Changes was inspected at desktop and 390px light with no document overflow. A separate synthetic Chromium check supplied 26 prompts and 327 extra ordinary commands, confirmed three classified checks remained separate, transcript disclosures started closed, all commands remained accessible, Enter activated the review link, and native source-connections disclosure toggled from the keyboard. Code #116 browser checks used isolated demo-only runtime data, verified demo-only session/project APIs before captures, and recorded Back/Forward/Enter, nav keyboard access, and document overflow checks at 1280x800 dark and 390x844 light.

## Git session context and review actions (#117)

Implemented on the integration branch in draft PR #115 (unmerged): Git view adds a compact session-oriented context above the graph with optional native details. It separates recorded session branch from current repository state, and lists recorded session commits only from recorded git-commit command output in loaded history, with explicit load-more/missing-history limits. Entry actions reveal the selected commit in virtualized rows and reveal a hidden recorded branch through the existing BranchList popover; Escape closes and the action can reopen. No new graph rewrite or default data changes.

Validation: combined integration checks on clean `c4de526` (including #117): lint, typecheck, 331 tests, and production build passed. Synthetic isolated Playwright Chromium checks (demo-only API asserted, fresh isolated HOME/QUOLI_HOME/XDG/CODEX/PI, livePrices=false before startup) covered 1280x800 dark and 390x844 light: compact entry kept graph useful, no document overflow, off-screen commit reveal and branch reveal worked, keyboard activation worked. Forced route-interception validation (120 commits, 20 branches) confirmed off-screen session-attributed commit selection made the selected graph row physically visible and not legend-covered, and a non-current hidden recorded branch opened the existing popover with focused fully visible selected option, Escape close, reopen, and no reopen loop after selecting another visible option. The initial automated Enter-on-commit check in that forced run closed `<details>` before focusing the hidden button; a corrected isolated Enter check passed on both viewports. Screenshot evidence: `/tmp/opencode/quoli-v2-git-1280-dark.png`, `/tmp/opencode/quoli-v2-git-390-light.png`, `/tmp/opencode/quoli-v2-git-validate-1280-dark.png`, `/tmp/opencode/quoli-v2-git-validate-390-light.png`.

## Limits and deferred work

Limits: no real screen-reader, physical-device, non-Chromium or human comprehension study. No current whole-app axe certification is claimed. An earlier mobile screenshot pass was invalid as synthetic evidence because the fixture/session setup was mismatched (owner session titles appeared instead of demo data); those screenshots were not accepted. Later isolated demo-only mobile recaptures corrected that evidence for the specific reviewed flows, but no general mobile visual certification is claimed. Independent finish review and Code review/validation were completed on the V2 integration branch; resolved access/mobile review findings were fixed and revalidated. PR #115 remains draft and unmerged. Git #117 is implemented in branch but not merged. Deeper Infra/PR/CI workflow redesign remains deferred; PR/CI awareness requires a separately scoped opt-in GitHub API integration.
