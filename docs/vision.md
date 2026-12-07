# Quoli — product vision

> **One map of everything your coding agents did — and everything it touched.**

## The problem

Developers now ship code they did not write, reviewed only partly, into systems they do not fully understand. The agent ran 200 tool calls, spent a million tokens, spawned three subagents, edited 14 files on a branch, and that code deploys to two services. Today that story is scattered across a terminal scrollback, a git diff, a cloud console and a billing page. Nobody sees it whole.

Existing tools each see one slice:

| Tool | Sees | Misses |
| --- | --- | --- |
| Agent tracing (LangSmith-style) | prompts, tool calls, tokens | the codebase and where the work landed |
| Code maps (Sourcegraph, CodeSee) | structure of the code | who changed it and why |
| Git clients | branches, commits, diffs | the agent's reasoning trail and cost |
| Railway / cloud consoles | services and metrics | which change, by which agent, reached them |

## The thesis

The valuable thing is **not any single slice — it is the thread between them**:

```text
prompt → agent → tool calls → files changed → where they sit in the code
       → which branch / commit → which service runs that code → how it behaves
```

Quoli is built around that thread. Everything is drawn on **one board** with **one shared selection**: pick an agent session and it lights up in every view — the files it touched in the code map, the branch it worked on, the services those files deploy to.

## The language

Quoli's "new language" is a small, fixed visual vocabulary. Every view is composed only of these, so a developer learns it once.

**Things (nodes)**

| Node | Meaning | Look |
| --- | --- | --- |
| Session | one agent run, from first prompt to end | row in the sidebar, chip on the Git lens |
| Prompt | what the human asked | white card |
| Agent | the main agent or a subagent | a swimlane |
| Tool call | one action — read, edit, run, search, spawn, web/MCP | colored card |
| File / folder | the code | chip inside nested folder boxes |
| Branch / commit | version history | lane and dot |
| Service | something that runs: web app, API, worker, database, cache, queue, pipeline, third-party | card on the infra board |

**Relations (edges)**: `prompted`, `spawned`, `read`, `edited`, `imports`, `ran on branch`, `depends on`, `calls`, `deploys`.

**Colors carry meaning everywhere**: blue = read, orange = edited, teal = ran a command, yellow = searched, purple = subagent, pink = web/MCP, red = failed. An orange glow on a file, a service or a session always means "the agent changed this."

**Every fact has a basis**, and the UI shows it:

- *recorded* — reported by the agent (a hook event, a transcript line). Solid.
- *derived* — computed from recorded facts or the repository (an import edge, a compose dependency). Solid.
- *inferred* — a best guess from convention (a `stripe` dependency implies Stripe). **Dashed**, and labelled.

Quoli never invents what it cannot see: unknown values stay unknown, and it never claims a feature works because a command exited 0.

## The four lenses

One board, four ways to look at it. Number keys 1–4 switch; the selection and the timeline stay.

1. **Agents — what it did.** Swimlanes for the main agent and each subagent; tool calls in time order; prompts above; failures in red; token spend per lane.
2. **Code — where it happened.** The repository as nested folder boxes. Files the session read are outlined blue, files it edited glow orange; everything else dims. Select a file to see its import edges, the exact edits the agent requested, and the git diff.
3. **Git — which branch.** Branches as lanes, recent commits as dots, the uncommitted working tree, and the agent sessions that ran on each branch.
4. **Infra — where it runs.** An Excalidraw-like board of services read from the repo (compose, Dockerfiles, Vercel, Fly, Railway, Render, Cloudflare, Serverless, Terraform, GitHub Actions, dependencies). Services whose code the session changed glow orange. Live CPU/memory where Docker is running locally.

Across the bottom, a **timeline** replays the session step by step — every lens rewinds with it — with a cumulative token line.

## Who it is for

**Developers and engineering teams building with coding agents.** A developer
needs to know what changed, what it cost and what deserves review. A team owner
needs visibility across members' agent usage. The local app supports Claude Code,
Codex, OpenCode and Pi; opt-in team summary sharing is delivered (see [teams.md](teams.md)), with multiplayer warnings for agents and people on the same repository (see [multiplayer.md](multiplayer.md); further multiplayer work paused 2026-11-15).
Detailed shared session review remains future work.

Quoli is free and open source under the MIT license (owner decision 2026-11-14, replacing the
earlier proprietary positioning): readable code earns trust for a tool that hooks into coding
agents, and students and instructors are an intended audience alongside professional teams.

## Principles

- **Glanceable first, exact on demand.** The map tells the story in two seconds; the inspector shows the exact diff, input and output.
- **Local by default.** Evidence never leaves the machine unless the user explicitly turns on sync.
- **Honest.** Recorded vs inferred is always visible. Gaps are shown, not hidden.
- **Zero-config.** `pnpm connect <repo>` and start the agent. Infrastructure is read from files already in the repo.
- **Passive.** Quoli observes; it never blocks, slows or steers the agent.

## Roadmap

Each phase is something a developer can use on its own.

Owner-requested research (2026-12-07, [#134](https://github.com/ICEQ-JO/quoli/issues/134))
proposes [project-first onboarding and an open-source hosted service](project-first-saas-plan.md)
across Phases 1.5, 2, 3 and 5. Owner clarification makes the full project record
and all supported functionality part of the SaaS; the complete open-source service
can also be self-hosted. Project connection authorizes its disclosed cloud evidence
contract. This is direction for later work; no capture, upload or license changes
are delivered by the documentation.

| Phase | Outcome | Status |
| --- | --- | --- |
| **0 — Foundation** | Claude Code hooks → local server; sessions, tool calls, tokens; four lenses; replay; demo | **Built** (proof of concept) |
| **1 — MVP** | App shell with Home, Projects, Sessions and Settings; session Summary with cost in dollars and a review checklist; lenses that stay readable on real repos; polish and light theme. See the [MVP plan](mvp.md) | **Built** |
| **1.5 — Usability & trust** | Make existing value legible: cost/usage trust states, review queues, quieter navigation, lens guidance and provenance. See [MVP plan](mvp.md#increment-5-usability-clarity-and-trust). | **In progress** — 0.3.10 includes Agents Time chart, unified Usage, Infra layout recovery and reference reconciliation (#87/#88/#92/#93). Impact-coverage UX #100 is implemented in the pending roadmap PR [#104](https://github.com/ICEQ-JO/quoli/pull/104); human comprehension validation remains outstanding. |
| **2 — Deeper code** | Symbol-level code map, routes and tables across supported languages. | Local request-to-data exploration, session reach (PR #83), Routes/Database (PR #84) and language/compiler support (PR #82) are built. 0.3.10 fixes cache upgrades and Windows paths (#85). #4 original scope is complete. The pending roadmap PR [#104](https://github.com/ICEQ-JO/quoli/pull/104) implements edit evidence #97, Next page routes #98 and explicit Drizzle query links #99; bounded-pattern limits remain documented in [code-journey.md](code-journey.md). |
| **3 — More agents** | Codex, OpenCode and Pi adapters on the same event model; MCP/skill/plugin usage per session | In progress: Codex (#117), OpenCode (#118), extensions per session (#135), Pi (#139) |
| **4 — Live infra** | Provider connections (Vercel, Railway, Fly, AWS) for real deploys and metrics; link a deploy back to the commit and the session that produced it | |
| **Observability** (owner direction 2026-11-12, alongside phase 3) | Per-step time and cost, failure and loop detection, cross-session trends, a live session panel with local alerts (#127–#130) | In progress |
| **5 — Hosted** | Opt-in sync to a hosted dashboard; teams; shared sessions and review links | |

## Non-goals (for now)

- Replacing an IDE, a code review tool or an APM product. Quoli links to them; it does not rebuild them.
- Capturing hidden model reasoning. Only what the agent emits.
- Controlling the agent (approvals, policy enforcement). Observation first.

## Open questions for the owner

1. **Pricing and audience** — free local tool with paid hosted teams, or paid from day one?
2. **Code-graph depth and precision** — where should Quoli stop between current bounded resolution and deeper analysis? Documented limits today include runtime dispatch/`any`, dynamic SQL and interpolated routes, name-only or same-file-only binding in some languages, and bounded tsconfig/source scanning; which of these gaps matter enough to justify more complexity?
3. **Infra providers** — which one do you deploy to today? That decides Phase 4's first integration. Until then any provider can be added by hand on the Infra board (#114), without a connection.

## Landing presentation

Phase 1 [#107](https://github.com/ICEQ-JO/quoli/issues/107) introduced the separate
marketing surface. Owner direction in [#103](https://github.com/ICEQ-JO/quoli/issues/103)
(2026-11-30) redesigns it as a dither-native page: synthetic dither-built demos show
what Quoli does instead of static product screenshots. The vendored dithercn engine is
adapted to the plain Vite/React/CSS stack. Earlier pixel-art direction (#159/#197) is
superseded by this owner-requested redesign; product-truth constraints remain.

Present current local Claude Code, Codex, OpenCode and Pi capture separately from
planned hosted sync and live provider connections. Demonstrations remain synthetic;
the landing page never reads captured evidence. See [landing-design.md](landing-design.md).

Phase 1 [#182](https://github.com/ICEQ-JO/quoli/issues/182) extends this public surface
with an illustrated journal and research-backed articles. External findings explain
the problem; original Quoli outcome claims require measured evidence. See
[journal.md](journal.md).
