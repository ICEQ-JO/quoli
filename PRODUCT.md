# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
Developers and engineering teams building with coding agents. Individuals need to
understand what changed, what it cost and what to review. Team owners need a view
of agent usage across members through opt-in session summaries. Detailed prompts,
source code, commands and tool output remain on each developer's machine.

Quoli is free and open source under the MIT license (owner decision 2026-11-14).
It is for developers and teams building with coding agents, including students and
instructors who want to understand agent work.

## Product Purpose
Quoli is one visual map of what coding agents did. It joins the trail that today is scattered across terminal scrollback, git diffs, cloud consoles and billing pages: prompt → agent → tool calls → files changed → where they sit in the code → which branch/commit → which service runs that code. Success is a developer answering "what changed, what did it cost, what do I review?" without leaving Quoli.

## Positioning
Other tools see one slice: agent tracing sees prompts and tokens but not the codebase; code maps (Sourcegraph, CodeSee) see structure but not who changed it or why; Git clients see commits but not the agent's trail or cost; cloud consoles see services but not which change reached them. Quoli draws all four as lenses on one board with one shared selection, so picking a session lights up its files, its branch and the services those files deploy to.

## Operating Context
Runs locally: `pnpm dev`/`pnpm demo` serves the app on 127.0.0.1:4400. `pnpm connect <repo>` (or Projects → Connect) installs hooks for supported agents; events appear live in the app as the UI polls the local server for changes. Used beside a terminal running a supported agent and an editor. Sessions range from a 2-call question to 500+ tool calls with subagents; repositories range from tens to tens of thousands of files and thousands of commits.

## Capabilities and Constraints
- Agents: Claude Code, Codex, OpenCode and Pi locally.
- Teams: opt-in summary sharing and an account dashboard exist; detailed hosted session review is future work. See docs/teams.md.
- Code: a multi-language code graph from the local repository covering files, symbols, imports and calls, with routes and data tables where supported; framework and symbol coverage continues to deepen in Phase 2.
- Git: reads the local repository with `git` (branches, remote-tracking refs from the last fetch, commits). No GitHub API.
- Infra: detected from config files in the repo, plus live CPU/memory from local Docker. Hosted provider connections (Vercel, AWS, Supabase, …) and their metrics are roadmap Phase 4 and do not exist yet.
- Cost is an estimate from an editable list-price table, never an invoice.
- Terminology: session, prompt, agent/subagent, tool call, lens (Summary, Agents, Code, Git, Infra), project.

## Brand Commitments
Name: Quoli (formerly Traceframe). Owner direction 2026-11-12: the app must feel like a finished product in the spirit of Linear, not an MVP. Fixed color meanings: blue = read, orange = edited, teal = ran a command, yellow = searched, purple = subagent, pink = web/MCP, red = failed; an orange glow always means "the agent changed this".

## Evidence on Hand
Real local sessions recorded from Claude Code; the synthetic demo (`pnpm demo`, `pnpm demo --large`: ~2,400 files, 560+ commits). No users, testimonials, benchmarks or pricing exist; do not invent them.

## Product Principles
- Glanceable first, exact on demand: the map tells the story in two seconds; the code, diff, input and output are one click away.
- Honest: every fact is recorded, derived or inferred, and the UI shows which. Unknown stays unknown; a passing command never means a feature works.
- Local by default: nothing leaves the machine unless the user turns on sync.
- Passive: Quoli observes and never blocks or steers the agent.
- Zero-config: connect a repo and start the agent; infrastructure is read from files already in the repo.

## Accessibility & Inclusion
WCAG AA contrast in dark and light themes (enforced by `tests/theme-contrast.test.ts`), full keyboard operation, screen-reader labels on canvas nodes, no horizontal scroll at 1280 px.

## Landing page (marketing surface)

Mode: Persuade. Audience: developers using coding agents; primary action: Join the
waitlist, secondary action: explore real screenshots of the synthetic demo.

Owner-approved direction (2026-11-12, #159): preserve original pixel artwork and
playful motion, establish a baby-blue/ice/denim/midnight/cream identity, and give
Quoli its own composition and logo. The previous instruction to follow the reference site's
structure is superseded. Keep the working recorder; avoid rabbit/robot mascots,
game-world treatment, paired green panels and a green-to-blue chapter switch.

The landing mark is a stepped open Q with a connected square endpoint. One sky-field
hero pairs the promise and action with original pixel scenery. Product tabs sit to the left of
real synthetic-demo screenshots on desktop, with a compact mobile grid. The app's activity colors remain semantic and separate.

The current app supports Claude Code, Codex, OpenCode and Pi locally. Opt-in team summary sync is available today. Detailed hosted session review and
live provider capabilities must remain distinguished from shipped capabilities.
No customer testimonials, benchmarks or pricing may be invented. Demonstrations
must use synthetic data and never read private captured sessions.

The landing design system lives in `docs/landing-design.md`; `DESIGN.md` is the app.

## Owner content and artwork correction — 2026-11-12

Lead with review context, agent effort/spend and team visibility. The landing page
must not link to the source repository. MIT licensing (owner decision 2026-11-14)
supersedes the earlier prohibition on presenting Quoli as open source, but does not
change the no-source-repository-link direction. Use a square animated workspace
with an outdoor view, and the requested rounded
contour-art footer and large mission link in the established blue identity. This
supersedes the previous flat footer and small mission-link direction.

Owner screenshot refresh (2026-11-14, #197): the six captures supplied directly by
the owner are approved for public marketing, including their visible app data and
code. This is an explicit exception for those assets only; never read or upload
private session stores. Research & insights is the visitor-facing name of the
editorial section. Its existing `/journal/` URLs remain stable.

## Owner refinement — 2026-11-30 (#103)

The landing page links to the source repository and asks for a GitHub star, in the
header and beside the hero's primary action, with the live star count. This
supersedes every earlier "no source-repository link" direction. An unknown count
shows no number. The star request is the only third-party request the page makes
and is stated on the Privacy view.
