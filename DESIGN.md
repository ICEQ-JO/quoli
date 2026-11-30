# Design

The production V2 rebuild (#119–#122) builds on the review-first foundation (#112–#117). It replaces the main workflow composition while retaining real local APIs, pairing and evidence. Tokens live in `web/src/styles.css`; `web/src/app-shell.css` owns shared shell geometry, with scoped Home, session, collection and lens styles. The synthetic prototype (#118) was a design reference; it is not the production app. The owner maintains the landing page separately. Product context is in PRODUCT.md.

## Character

Quoli is a tool for working, not a showcase. Scanning comes first: a developer next to a terminal should get "what changed, what did it cost, what do I review" in under a minute. The look is in the spirit of Linear: quiet, neutral chrome, dense but calm rows, and colour only where it means something.

## Colour

- **The chrome is neutral.** Surfaces go up one step per layer: `--bg` → `--panel` → `--raised` → `--hover`. Dividers are `--line` and `--line-strong`. The accent is near-white on dark and near-black on light, never a brand hue.
- **Hue is reserved for meaning.** The same meanings hold in every lens, in the legend and on the timeline:

  | Token | Meaning |
  | --- | --- |
  | `--read` blue | read a file |
  | `--edit` orange | edited a file; an orange glow or border always means "the agent changed this" |
  | `--run` teal | ran a command |
  | `--search` yellow | searched |
  | `--agent` purple | subagent |
  | `--web` pink | web or MCP |
  | `--fail` red | failed |
  | `--ok` green | succeeded, live |

  `--brand` (orange) appears only in the logo.
- **Text pairs** `--text`, `--text-2`, `--muted` and `--faint` meet WCAG AA on their surfaces in both themes. `tests/theme-contrast.test.ts` enforces this. Tinted surfaces (for example the orange "changed" cards) use `--muted` rather than `--faint` for secondary text.
- **Themes.** Dark is the default, and Light is a full theme rather than an inversion. System follows the OS. The choice is applied before first paint.

## Type

- **Inter Variable** is the UI face. **JetBrains Mono** is used for paths, branches, shas, commands, numbers in tables and code.
- Scale: 11 / 12 / 13 / 15 / 18 / 22px (`--fs-xs` … `--fs-2xl`). Body text is 13px.
- Page titles are 22px at weight ~640 with slight negative tracking. Section titles are 13px semibold. Labels never use all caps, except the small column headers on canvases.
- Numbers use tabular figures (`.num`).

## Space and shape

- **Spacing** uses a 4px base: `--sp-1` … `--sp-6` = 4–32px.
- **Radii** are 6px (`--radius`) for controls and rows, and 10px (`--radius-lg`) for panels.
- **Borders and shadow.** Panels are separated by a 1px line rather than shadow. Only floating things (palette, menus, toasts, canvas legends) carry `--float-shadow`.
- **Shell.** A 232px sidebar offers Home, Sessions, Projects and Analytics. Repository worktrees expand manually; local/team connection information is a footer disclosure, and on narrow screens the “This computer” connection/sync disclosure remains accessible from the compact nav. Board context and view navigation occupy separate 46px and 44px rows. Overview, Changes, Activity, Code, Git and Infrastructure keep the same positions across views; narrow screens scroll the tab strip rather than wrap it. Search, replay and details have reserved slots. A session header identifies the recorded session separately from the current project branch. On phones, primary navigation stays available and board panels stack.

## Components and patterns

- **Session rows.** Each row has a live dot, a title, and a meta line (project, branch, time, calls, failures). Next to them sit the call strip (one bar per tool call, coloured by kind) and the estimated cost. In the meta line, only the branch name truncates.
- **Segmented controls** switch views inside a lens (Steps/Time chart, Changes/All files, This session/Uncommitted, Direct imports/Two steps).
- **Canvases** (React Flow) show a dotted background, fixed-size cards, a legend at the bottom left and zoom controls at the bottom right. Declared edges are solid and inferred edges are dashed.
- **The inspector** is the details panel on the right. In the Agents Steps view, a call's details open in place instead.
- **Empty states** say what is missing and why, plus what makes it appear. Nothing is invented to fill a canvas.
- **Honesty markers.** Values Quoli lacks are shown as missing ("not connected", "No live status", "inferred"), never estimated silently. Hosted providers are always marked not connected until phase 4.
- **Icons** are inline SVG at 16px, using `currentColor`. No glyph icons and no emoji.

## Motion

- Motion is short and functional. Hover backgrounds take 120ms. A call detail settles open in 160ms. The canvas camera moves in 350ms when it fits to a selection. Live dots pulse.
- `prefers-reduced-motion: reduce` turns all CSS motion off and makes canvas camera moves instant.

## Accessibility

- Historical R1–R6 validation reported zero axe-core violations on its synthetic large demo at 1280px and 1600px. This is not certification of the V2 changes; screen-reader and human comprehension checks remain open.
- No page scrolls horizontally at 1280px.
- All controls are keyboard reachable: a skip link, visible focus rings, roving focus on canvas cards, and `?` for the shortcuts.
- Colour is never the only signal: kinds have icons and labels, failures have text, legends name every mark.

## Code lens exploration (#50, #52, #53, #116)

The production Code lens uses the existing neutral surfaces, semantic colours, Inter and
JetBrains Mono. Session context starts with guided changed-file actions and a compact
review brief; project context starts with routes, tables, exported functions and files.
**Find code** searches indexed source. The source reader is read-only; selected-file hints
use inspect/read wording. Browser Back/Forward resets clear stale trail/selection state.
The isolated synthetic prototype remains a design reference, not the production experience.

A deliberate working set stays beside the real source reader. The exploration trail
preserves visited selections; **Who uses this** and **What this uses** show counts of
connections still hidden and reveal a bounded batch. Existing cards keep their positions
when selecting or expanding. Selection does not refit the camera; **Fit exploration** is
explicit. **Project overview** clears the working set. That set persists in memory while
the lens is mounted, rather than promising a saved board.

Cards use neutral selection borders, kind icons and file/line references. Orange remains
reserved for recorded file edits. Relationship arrows carry verbs; possible relationships
are dashed and labelled. **Connections in source** repeats connections as keyboard-reachable
buttons with source locations, providing an alternative to canvas navigation. The source
reader sits alongside on wide screens and below the exploration at 1100px and narrower;
at 700px and narrower, Browse code navigation defaults collapsed so guided actions stay
reachable, and `/` opens/focuses search for keyboard access.

Evidence labels distinguish **File edited · recorded** and **File read · recorded** from
**Edit text matched here · derived**. The legend and status explain that relationships
come from current source. Related tests are labelled as imports, not evidence of a test
run. Preserve these distinctions beside the graph and source, rather than relying on
colour alone.


## Derived session reach

Review and Code share a collapsed native disclosure named **Possible connections in current source**. Loading, missing matches and partial indexing remain visible in its summary. Expanding it reveals the **Connection steps** select, derived summary, retry controls and source-path coverage. Matched edit text keeps
the orange edit meaning; reached nodes use neutral dashed card borders and an
explicit derived label. The legend distinguishes dashed cards from possible-call
edges. Components retain their engine name rather than implying navigable screens.
The panel reflows and uses a focusable keyboard-scroll region when open; its bounded
height preserves room for code and review. Code can start a fresh bounded reach map, with callers
left, matched symbols centered and query tables right, then use normal exploration.

## Review-first hierarchy (#113, #114)

Home leads with at most four ended sessions needing review, each with recorded signals and an Open changes action. Estimated spend, a 14-day trend and live work sit alongside on desktop and follow the review queue on phones. Sections use quiet rules rather than repeated card frames. A review cue is not a correctness assessment.

Session Overview starts with a review brief, a changed-file action, check results and attention items. Changes and classified test/build/lint/typecheck commands precede expandable prompts, replies, all commands and timing. Long lists have local scroll regions; the full recorded request remains in the transcript disclosure. Changes provides the file checklist and diff, while optional static connections remain collapsed. Existing URL lens IDs remain compatible.

Independent finish review led to foundation fixes: mobile “This computer” connection/sync access remains reachable in the compact nav, and the open source-reach panel uses a focusable keyboard-scroll region. Code #116 review/validation added guided starts, Back/Forward reset, read-only hints, default-collapsed mobile Browse code with `/` keyboard access, and a 390x844 recapture confirming the first changed-file action is unobstructed by footer chrome via elementFromPoint hit tests. Git #117 adds a compact session-oriented Git context: recorded session branch/commits are separated from current repository state, entry actions reveal selected commits in virtualized rows and hidden recorded branches through existing popover navigation, and loaded-history limits remain explicit. Validation on clean `c4de526` includes lint, typecheck, 331 tests, production build, and synthetic isolated 1280x800 dark/390x844 light plus forced 120-commit/20-branch Playwright Chromium checks with a corrected Enter-on-commit script caveat. Earlier mobile screenshots were not accepted as synthetic evidence because the fixture/session setup mismatched demo data; later isolated demo-only mobile recaptures corrected that evidence for specific reviewed flows, but no general mobile visual, screen-reader, physical-device, non-Chromium or human comprehension certification is claimed.
