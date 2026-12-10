# Architecture

## Artifact-backed graph engine (Phase 2/5 #209)

The [artifact adapter](code-journey.md#artifact-backed-graph-builder-phase-2-209)
derives the existing code, route and schema facts from one exact admitted source
revision, without a checkout, Git invocation, source cache or filesystem fallback.
It validates scoped identities, stored hashes and redaction metadata before
analysis. Missing, omitted, unsupported and skipped inputs remain explicit partial
coverage; source declarations do not prove deployed services or databases.

Coordinator validation passed 39 artifact/local graph tests on Node 24, including
Git invocation and TypeScript filesystem-boundary canaries. Worker typecheck,
Biome and build passed. This is an engine adapter awaiting integration: it does
not fetch artifacts, authorize callers or provide a hosted graph endpoint/UI.

## Hosted source publishing and Code reader (#196/#203)

Explicit `project context publish-file <repo> <path>` captures one selected eligible
text file with its inventory, settles the exact manifest acknowledgement, then
durably queues redacted text against that revision. Existing pending work retries
unchanged. Capture is best-effort, not an atomic filesystem snapshot; a lost
manifest acknowledgement before file staging can leave metadata without queued
file bytes. No source publication is automatic.

The hosted Code destination reads owner-scoped source inventories and published
text. Project/source/revision/digest/path validation and stored SHA-256 verification
precede display. Source text is inert; detailed provenance is available in native
disclosures. Missing published text differs from empty inventory. Inventory entries
do not imply every file has bytes for that revision; one command publishes one file.

The isolated managed preview passed copied-release publication and exact owner
read-back using synthetic source, plus desktop/mobile Code/reload/hash checks and
existing Activity/Overview/Changes/review checks. Combined Node24 tests passed
118/118, typecheck, Biome and release packaging.

The hosted Code destination also offers a bounded derived source graph (#213).
The owner selects 1-32 eligible published files and generates graph, Routes and
Database views from the same-origin `/api/project-codegraph` endpoint. Coverage,
missing stored file bodies, unsupported/skipped files and omissions are shown.
Node provenance opens the exact stored source file/line in the existing reader.
This is not Git/Infrastructure/full-board parity, not a live checkout, and not
runtime, deployment or authorship proof.

Primary validation passed 28 graph/Code tests, TypeScript, Biome (warnings only),
production build, 20 synthetic graph browser checks and the existing 53-milestone
session/Code/review harness. Browser coverage includes a stalled response body
that times out and successfully retries, partial inventory, and stale selection,
account-switch and sign-out replies. The scoped axe and Impeccable detector checks
passed. Desktop/mobile pixels were inspected in a bounded review pass.

An isolated Vercel preview also passed real managed Supabase owner authentication,
manifest/file reads, graph generation, view switching and reload on desktop and
mobile. Only synthetic source was published: a function, Hono route and SQL table
were present in the returned derived graph; package metadata remains skipped
analysis coverage. This is preview acceptance, not production/load/restore proof.

`POST /api/project-codegraph` (#211) is a bounded owner-only endpoint that forwards a caller Supabase bearer token to existing manifest/file read RPCs (fixed service URL/key env, no service role) and builds an artifact-backed graph from explicitly selected admitted files. Missing file bodies become coverage gaps; malformed/auth/identity failures fail closed. The endpoint and hosted graph UI have been verified together in an isolated owner preview; the public production deployment and main branch are unchanged.

`POST /api/project-infra` (#217/#218, backend; #219 UI) follows the same bounded owner-scoped artifact pattern: the signed-in owner selects 1–32 published manifest files, the client sends an explicit same-origin POST with the Supabase bearer token, and the endpoint reads only those stored manifest/file artifacts through existing RPCs before building a static infra map. The hosted Infrastructure view (#219) renders services/dependencies and coverage only after client-side identity/path/shape validation; it shows missing stored bodies, config-name files without evidence, and adapter notes as explicit limits. It does not read local config, call providers/Docker/Git, or expose live metrics/URLs/manual ownership. The backend contract was reviewed/managed-accepted separately; this branch adds the UI/docs.

## Hosted session review workspace (#200)

Selected hosted sessions open Overview with recorded prompts, commands, failures
and available edit evidence. Changes shows recorded Edit/Write inputs and Activity
retains raw paging and durable review. The validated owner reader is bounded to
100 requests, 500 events and 8 MiB, with explicit partial/error states. Tool results
only link to an unambiguous start in the same project/source/agent/session; missing
or ambiguous starts and input/result provenance remain visible. No local API,
filesystem access, command replay or additional upload is introduced. Hosted
Code/Git/Infrastructure parity remains separate.

## Hosted workspace entry (#199)

With project hosting enabled, `/app/?project=<uuid>` opens the selected project’s
recorded Activity. Project settings (`view=settings`) contains consent, project
creation, setup instructions, source status and revoke controls. Browser history
restores the destination, and leaving settings clears the displayed setup code.
The hosted page omits legacy computer/team onboarding and the external local-app
link; flag-off account behavior remains available. Existing scoped session readers
and durable review actions are retained. This entry-point change does not provide
hosted Code/Git/Infrastructure adapters or the full local board’s parity.

## Isolated owner-test deployment (#197)

The [hosted owner preview](hosted-owner-preview.md) runs separately on Vercel and
managed Supabase. Real synthetic-user Auth, project/event/session/review RPCs and
desktop/mobile stored activity were verified there on 2026-12-08. It is a partial
review-stack deployment, not production promotion or complete hosted lens parity.
The runbook records the session migration's explicit-transaction application and
the remaining real-agent, email-provider and operating-readiness gaps.

## Hosted project foundation (#136)

The owner approved the complete project SaaS implementation on 2026-12-07.
[Implementation tracking and connection contract](saas-implementation.md) separate
shipped increments from remaining scope. The experimental `quoli project link`
command validates a project-bound setup exchange and privately saves a new source
credential. It neither changes legacy local/summary behavior nor enables capture
or upload. Production requires the separate hosted grant migration (#138),
onboarding (#139) and durable ingest (#140). No private history is read/backfilled.
Full hosted lens parity remains a release gate; this is not a finished SaaS.

Phase 1.5/3 #137 adds opt-in `quoli project setup/doctor/remove <repo>` for Claude
Code. A standalone hook validates the exact Git checkout before redacted, sealed
loopback delivery; unrelated/nested repositories and other worktrees fail closed.
Settings preserve unrelated hooks, and doctor separates configuration from evidence.
This local-mode setup has no offline buffer, automatic receiver startup or hosted delivery;
the explicit delivery mode described below uses the durable outbox instead.
See [project capture](project-capture.md) for coverage and limits. The release packer
ships the standalone hook; legacy setup behavior is unchanged.

Phase 5 #138 adds the [project connection service](project-service.md): owner-scoped
projects, hashed expiring one-use setup codes and hashed revocable source credentials.
Anonymous callers can exchange a valid project-bound code, while owner RPCs expose
only nonsecret project/source state. RLS and explicit grants deny direct table access.
Row locks serialize admission limits and code consumption. This is an additive
migration for a future deployment; it has not been applied to production. The local
regression harness uses a disposable Postgres database with auth shims, not a full
Supabase-stack validation. Detailed evidence ingest is still a following increment.

## Production V2 workflow (#119–#122)

V2 retains the existing local server, adapters, evidence model and APIs. The new workspace shell and Home lead with completed-work review, a real estimated-spend trend and compact live activity. Repository entry opens a project brief (`ProjectOverview.tsx`), with project Sessions, Code, Git and Infrastructure destinations. Existing explicit lens/selection bookmarks keep their destination; Back/Forward remains browser-native. Changing sessions remounts the board by project/session identity so the previous session's fetched details and replay state cannot render under the new identity.

Session Overview combines review cues and recorded checks before optional transcript details. Changes keeps personal review marks per session, uses a compact file selector on narrow screens, and shows diff evidence before expandable review context. Activity retains recorded Steps, subagent grouping, filtering, replay and the Time chart. Code defaults to a source reader after selecting a file; source connections are an explicit alternative. Git and Infrastructure own their selected-details panes rather than opening a competing inspector: Git exposes commit files and links to current source; Infrastructure leads with services and config, with its existing draggable map available on demand. Config evidence and Docker measurements retain their original basis; no deployed-state or PR/CI connector was added.

The production browser check is `scripts/check-v2.mjs`. It refuses non-loopback targets, requires an isolated temporary Quoli home with demo-only session/project assertions and live pricing disabled, and blocks external browser requests. It exercises real APIs rather than prototype fixtures. Capture output defaults to a fresh temporary directory. See [V2 migration and validation](app-ux-v2-production.md) for scope and test limits.

Quoli is one small Node + React app. One process, one port, one SQLite file.

### App UX V2 (Phase 1.5, #112–#114, #116, #117)

The app keeps existing routes and evidence APIs. The global navigation is Home, Sessions,
Projects and Analytics (`/usage`), with Settings below. Board context and view tabs occupy
separate rows; view labels are Overview, Changes, Activity, Code, Git and Infrastructure,
while URL ids remain `summary`, `review`, `agents`, `map`, `git`, `infra` for old links.
Worktree groups and local/team connection details are native disclosures, opened by the
user rather than expanded on session entry. The session title keeps status/cost and
metadata without the repeated activity trace. Code includes session/project guided starts,
a read-only source reader, Back/Forward selection reset clearing stale trail/selection state,
and on narrow viewports a default-collapsed Browse code navigation with `/` keyboard access;
selected-file hints stay read-only (`inspect/read`). Git adds a compact session-oriented
context that separates recorded session branch/commits from current repository state, uses
loaded-history caveats, and reveals selected commits in virtualized rows and hidden recorded
branches through existing navigation. The app-only layout is in `app-shell.css`; tokens and
other incumbent layouts remain in `styles.css` and `redesign.css`.
The [UX assessment](app-ux-v2.md) records the approved review-first direction, validation and limits.
GitHub PR/CI state, remote deployment state and automatic correctness remain unavailable
from these local views; deeper Infra/PR/CI workflow redesign remains deferred. This increment
does not add capture or synchronization behavior.

```text
Claude Code ──hook (stdin JSON)──▶ server/hook.mjs ──POST /ingest──▶ server/main.ts
                                                                     │
         transcript .jsonl (token usage) ◀──────── read incrementally┤
                                                                     ▼
                                                     ~/.quoli/quoli.db (SQLite)
                                                                     │
   repo on disk ──git / files──▶ code.ts · gitstate.ts · infra.ts    │
                                                                     ▼
                                 GET /api/* + /api/changes (poll) ──▶ web/ (React + React Flow)
```

## Layout

| Path | What |
| --- | --- |
| `shared/model.ts` | The shared vocabulary: sessions, agents, tool calls, files, branches, services, links, basis |
| `server/opencode-plugin.js` | The OpenCode 2 plugin `pnpm connect --agent opencode` copies into `<repo>/.opencode/plugins/quoli.js` with the port filled in. Dependency-free; forwards prompts, tool calls and model steps to `/ingest?agent=opencode` in order, never awaits the network in a hook, swallows every error |
| `server/pi-extension.ts` | The Pi extension `pnpm connect --agent pi` copies into `<repo>/.pi/extensions/quoli.ts` with the port filled in. Dependency-free; forwards prompts, tool calls, assistant messages (with usage) and session start/shutdown to `/ingest?agent=pi` in order, never awaits the network in a handler, swallows every error |
| `server/cli.ts` | The `quoli` command of the package: `quoli` (first run: choose what to record, offer an account link, start — `server/onboard.ts`; later: start), `quoli connect` (see `server/link.ts`), `quoli demo`, `quoli setup [agent…] [--remove]`, `--all`/`--here`, `--port`, `--version`, `--help`. Refuses Node.js older than 22.13 with a plain message (no static imports, so it runs on old Node). Started from the permanent link `quoli.tgz`, it reads `quoli.cc/quoli.json` and hands over to a newer `quoli-<version>.tgz`, because npx never re-downloads a link it has cached |
| `server/scope.ts` | Which repositories are recorded: `<QUOLI_HOME>/scope.json` holds `only` (record just these roots) or `ignore` (everything but these); no file means everything. Checked by the hook copy before it sends or queues an event and by `recordEvent` before anything is stored. Projects → Stop recording / Record again (`PUT /api/projects/:id/recording`) |
| `scripts/pack.mjs` | `pnpm pack:release` builds the npm package in `release/`: the web app, the server bundled by esbuild into `server/cli.mjs` and chunks (no runtime dependencies; `QUOLI_BUNDLED` turns off the modules' own command-line entry points), the hook, OpenCode plugin and Pi extension beside it, and a package.json with `bin: quoli` and `engines: node >=22.13`. No source, tests, docs or Supabase files are included. `npm pack --dry-run ./release` lists the contents; publishing (`npm publish ./release`, as `@iceq/quoli`) is the owner's step. Until the npm account can publish, `pnpm build:site` (the Vercel build) also puts the same package on the website as `/quoli-<version>.tgz`, so `npx https://quoli.cc/quoli-<version>.tgz` installs it; the version is in the file name because `npx` reuses an earlier install of the same address |
| `shared/hosted.ts` | The hosted service's public URL and publishable key, used by the account page and Team sync; environment variables override them in development. Never a secret key |
| `server/link.ts` | Connects a computer to a Quoli account (#154): `quoli connect` (setup, browser approval, Team sync on, start) and `POST /api/sync/connect`. Details: [teams.md](teams.md) |
| `server/setup.ts` | `pnpm quoli-setup [agent…] [--remove]` and `/api/setup` — installs Quoli once per agent at user level (`~/.claude/settings.json`, `$CODEX_HOME`/`~/.codex/hooks.json`, `$XDG_CONFIG_HOME`/`~/.config/opencode/plugins/quoli.js`, `$PI_CODING_AGENT_DIR`/`~/.pi/agent/extensions/quoli.ts`), copies the hook to `<QUOLI_HOME>/quoli-hook.mjs` so it does not depend on the checkout, removes Quoli's per-repository hooks for those agents, and on server start rewrites a stale install (other port, older hook or plugin) |
| `server/spool.ts` | Records the events the user-level hook, plugin and extension queued in `<QUOLI_HOME>/spool.jsonl` while Quoli was not running, once at startup before the server takes new events, with the time each happened |
| `server/background.ts` | Recording and Team sync without Quoli open (#161), the same on every OS and with nothing left running: while Quoli is closed, the user-level hook, OpenCode plugin and Pi extension queue events and start `quoli sync` (at most once every 90 s, `sync.last`), which records the queue, sends Team sync, repeats while events keep arriving and exits after a quiet minute (WakaTime's per-event model, no service). `sync.json` in the Quoli home holds the command; from the package the app is copied to `~/.quoli/app` because the npx folder can be cleaned. Setup writes both, startup refreshes them after an update, `setup --remove` deletes them. With Quoli open, events go to it directly and nothing is started |
| `server/collisions.ts` | Multiplayer 1 (#17): sessions from the last day in the same repository, worktrees included (`mainCheckout`), that edited the same files (recorded) while running at the same time or on two branches not yet merged into each other. For two branches, `git merge-tree --write-tree` predicts which files their committed work would conflict in (inferred; Git 2.38+, otherwise unknown), cached by the branches' heads. Shown on the Dashboard as "Agents on the same files" (`Overview.collisions`). |
| `server/liveprices.ts` | Live model prices (#143): once a day, a plain GET of `https://models.dev/api.json`, keeping the model makers' own prices (Anthropic, OpenAI, Google, xAI, Mistral, DeepSeek, Moonshot, Alibaba, Z.AI, MiniMax) first, then OpenCode Zen's (#162; its free models cost $0), then any other provider's price for a model none of those lists, cached in `<QUOLI_HOME>/prices-live.json`. `effectivePrices` in `server/prices.ts` adds them to the price table for every cost: they replace built-in rows of the same id, but a table the user saved always wins and live prices only fill in models it lacks. Off with `Settings.livePrices` |
| `server/sync.ts` | Team sync (#144, #151), opt-in: every minute, summaries of sessions that started after sync was turned on and changed since the last upload are sent to the hosted service's `submit_summaries` function with the service's public key and the member's sync key. `toUpload` is the allow-list: agent, main model, GitHub `owner/repo` (null without a GitHub remote), branch, start/end/duration, token totals, estimated USD, calls, failures, loops. Prompts, tool input/output, file names, folder paths and titles are never sent. The service URL and public key come from `shared/hosted.ts` (`QUOLI_SYNC_URL`, `QUOLI_SYNC_ANON_KEY` override them) |
| `supabase/` | The hosted class service (Supabase). `migrations/` holds the schema: `classes`, `members`, `sync_keys` (sha-256 hashes only), `session_summaries`, row-level security (students read and delete their own summaries; instructors read their members' summaries for sessions started after joining; anon reads nothing) and the functions `join_class`, `create_sync_key`, `revoke_sync_keys`, `submit_summaries`. `tests/` has pgTAP tests of those rules (`supabase test db` against `supabase start`) |
| `web/app/`, `web/src/class/` | The Quoli account page at `/app/` (#144, #151; `/class` redirects), built with the landing page for Vercel: GitHub sign-in through Supabase, create or join a team (a class is one kind), sync keys, the owner's per-member table, and the person's own activity (`Activity.tsx`, aggregated by `activity.ts`: totals, cost per day, agents, repositories, models; #167). The database keeps its first names (`classes`, `join_class`). Setup and operations: [teams.md](teams.md) |
| `web/studio/`, `web/src/host.ts`, `web/src/components/LocalGate.tsx` | The full app on the Quoli website (#196): the same app published at `/studio/` (and at `app.quoli.cc` through a host rewrite in `vercel.json`), reading Quoli on the visitor's own computer from the browser (`http://127.0.0.1:4400`, port settable on the page). `host.ts` picks the API address and the path the router is mounted at; `LocalGate` shows the first run (or, for a browser Quoli answered before, how to start it again) until it answers. Nothing passes through the site |
| `server/autostart.ts` | Quoli in the background (#201): the bare `quoli` command (from the package) installs a login item in the user's own session and starts it, so the website always finds Quoli: a systemd user service (Linux), a LaunchAgent (macOS) or a hidden VBScript in the Startup folder (Windows), running the app copy in `~/.quoli/app` (which now includes the web app) with `QUOLI_NO_UPDATE_CHECK=1`. Before starting it asks a running Quoli to exit (`POST /api/shutdown`, Quoli's own origin only, `server/main.ts`); an older one that can't is replaced once closed (the service retries on Linux and macOS). `quoli stop` stops it until the next login, `setup --remove` takes the login item out, `--foreground` runs in the terminal. If the item can't be installed or doesn't answer in 15 s it is removed and Quoli runs in the terminal. Updates: running `quoli` again copies the new version and restarts it; the service never updates by itself |
| `server/paths.ts`, `scripts/smoke-install.mjs`, `.github/workflows/platforms.yml` | macOS and Windows (#206). Repository folders are stored as the system spells them (symlinks followed, Windows short names expanded, `realpathSync.native`) and file paths inside them as repo-relative with forward slashes on every system; the recording filter (`server/scope.ts`, `server/hook.mjs`) also matches through symlinks and, off Linux, letter case. The login item always gets the installer's `QUOLI_HOME`, since launchd does not pass `HOME`. The platforms workflow runs the unit tests and the install a user does (packaged `quoli` in a throwaway home: background start, login item, website access, a real hook event becoming a session, restart, stop, remove) on macOS 15 and Windows Server 2025 |
| `server/github.ts` | `owner/repo` from a repository's `origin` remote (github.com only), cached for a minute |
| `server/hook.mjs` | What Claude Code and Codex run. Dependency-free, forwards stdin to the server (`/ingest?agent=codex` for Codex), always exits 0, prints nothing. The user-level copy drops events from folders `scope.json` leaves out |
| `server/connect.ts` | `pnpm connect <repo> [--agent codex|opencode|pi]` — adds/removes Quoli's hooks in `<repo>/.claude/settings.local.json`, for Codex in `<repo>/.codex/hooks.json`, Quoli's plugin for OpenCode in `<repo>/.opencode/plugins/quoli.js`, or Quoli's extension for Pi in `<repo>/.pi/extensions/quoli.ts` (the last three are added to `.git/info/exclude` so they are never committed; a plugin or extension file Quoli did not write is never touched) |
| `server/main.ts` | HTTP server: host guard, static/Vite, hourly retention timer |
| `server/app.ts` | The API ([docs/api.md](api.md)): ingest, projects, sessions, overview, settings, SSE, mutation guard |
| `server/db.ts` | SQLite store: append-only `events`, deduplicated `usage`, transcript read offsets, `projects` registry, `settings` |
| `server/adapters.ts` | One adapter per coding agent, mapping its hook payload into the shared Claude Code-shaped event and, where the agent reports it in hooks, a token usage row. Claude Code (identity), Codex, OpenCode and Pi are registered |
| `server/ingest.ts` | Runs the agent's adapter, resolves repo root, records the branch at session start, redacts secrets, stores (stamping `quoli_agent` on non-Claude events), reads Claude Code transcripts |
| `server/redact.ts` | The credential shapes removed before anything is stored (prompts, events, agent notes); the hook, OpenCode plugin and Pi extension carry equal copies |
| `server/notes.ts`, `server/transcript.ts` (`notesFromLines`) | Agent notes (#46): what a Claude Code agent wrote between tool calls (`text` blocks) and its thinking (`thinking` blocks, only when the transcript holds the text), read from the same transcript pass as token usage, redacted when enabled before being cut at 4,000 characters (#86), and kept in the `notes` table (one row per transcript line and block, deleted with the session). Existing stored notes are not rewritten. `placeNotes` puts each before the next call by the same agent; `/api/session` returns them as `notes` |
| `shared/explain.ts` | One plain sentence per tool call (#47), by rule (no model, nothing leaves the computer): reads, edits with line counts, searches, web, subagents, MCP tools, and commands by kind (tests, type checks, lint, build, install, Git, …). Claude Code's own Bash `description` is used when present. Shown as the main text of each call in the Agents lens, with the exact tool and input beneath |
| `server/sessions.ts` | Pure derivation: raw events + usage + price table → session view (turns, tool calls, agents, files, tokens, cost, report) |
| `server/context.ts` | The Summary's Context window card: prompt size per main-agent model request (input + cache read + cache write from usage), compactions (`PreCompact`/`PostCompact`, or `SessionStart` with source `compact`) with size before and after, instruction files (`InstructionsLoaded`: path, scope, load reason, reloads), slash commands, skills and MCP prompts the user ran (`UserPromptExpansion`) and model switches (`PostModelSwitch`). Claude Code only; the window's limit is not reported, so it is not shown. An install made before these events existed is rewritten on start (`missingEvents`) |
| `server/steps.ts` | Pure functions behind the Summary's "Where the time and money went": per-prompt time, tool time, calls, failures, tokens and cost; the slowest calls |
| `server/extensions.ts` | MCP servers, skills and subagent types a session called, from tool names and inputs (contracts in the file header) |
| `server/insights.ts` | Pure cross-session aggregates behind Insights: per-day sessions, cost percentiles, failure rate, tool mix and loops; session length buckets; groups by agent and main model |
| `shared/alerts.ts` | Pure alert triggers (session cost, daily budget, possible loop, quiet, ended) with per-session de-duplication; evaluated in the browser by `web/src/alerts.tsx` |
| `server/loops.ts` | Pure loop and failure detectors behind "Possible loops": repeated failures, edit churn, error streaks and stalls, each with the rule that fired |
| `server/report.ts` | Pure functions behind the Summary: command classification, line counting, changes, review checklist |
| `server/prices.ts` | Built-in list-price table, model matching, `costOf`, PUT validation, load/save via the `settings` table (key `prices`) |
| `server/transcript.ts` | Token usage from Claude Code transcript JSONL, read incrementally |
| `server/code.ts` | Code map: files from `git ls-files`, line counts, JS/TS relative imports, git status and uncommitted line counts (`git diff --numstat HEAD`) |
| `server/review.ts`, `shared/review.ts` | The Review lens (#171): `buildReview` lists a session's changed files and ranks them by risk; `reviewDiff` returns one file's Git diff and source. Files come from Git when the repository is on disk and still on the session's branch (the working tree compared with the parent of the first commit made since the session started, or HEAD when there is none; commits are read from `session start` to `end + 10 min`), including untracked and non-code files; otherwise from the agent's recorded edits, with the reason in `note`. It is the single count behind the session header, the Summary's "What changed" and the lens. A session with no recorded edit lists no files (Git's tree is not credited to it); when Git is clean but edits were recorded, the edits are listed. Risk is additive points with reasons (schema/migration 30, config 15, lockfile 5, failed check after the last edit 25, edited after the last test run 25, rewritten 15, edited 3+/5+ times 10/15, source with no test touched or run 10, size up to 20; docs and tests halved) and levels high >= 40, medium >= 20. `prSummary` (shared) drafts the Markdown pull request description. `ReviewFile.functions` is reserved for the code engine and is null |
| `server/codegraph/` | Code graph (#170): functions, classes, methods, React components, imports and calls for TypeScript/TSX, JavaScript, Python, Go, Rust, Java, C#, Ruby, PHP, C/C++ and Shell, parsed with web-tree-sitter (WASM, no native build) and the grammars in `@vscode/tree-sitter-wasm`, in a `worker_threads` worker (`worker.ts`; bundled as `codegraph-worker.mjs`, the twelve `.wasm` grammars and the runtime ship in `server/grammars/`). `extract.ts` reads one file into names, lines, imports and raw calls; `resolve.ts` ties calls to symbols through imports (relative paths, tsconfig `paths`/`baseUrl`, Python relative and absolute packages, Go module packages), same-file scope and `this`/`self`/receivers, and marks name-only matches `possible`; `stack.ts` reads manifests (package.json, pyproject, requirements, go.mod, Cargo, pom, Gradle, Gemfile, composer) for frameworks and packages, each with its manifest as evidence; `build.ts` caches per commit in `<QUOLI_HOME>/codegraph/`. Served by `GET /api/projects/:id/codegraph` (`docs/api.md`) and drawn by the Map lens |
| `server/gitstate.ts` | Branches (ahead/behind), recent commits, changed-file count, remotes (credentials dropped), last fetch time, one commit's files and diff |
| `server/infra.ts` | Service detection from config files, package dependencies and CI deploy steps; live Docker metrics when available |
| `server/manual.ts` | Services added by hand: validation, local storage per project, merge into the infra map |
| `server/usage.ts` | `GET /api/usage`: spend and tokens per day, model, project and session; cache savings; today/month spend for budgets |
| `server/demo.ts` | Builds a sample repo and records three synthetic sessions |
| `web/src/App.tsx` | Shell: navigation sidebar (Dashboard, Sessions, Usage, projects, Settings) and routes |
| `web/src/pages/*` | Dashboard, Sessions, Usage, Insights, Projects, Settings (General, Prices, Data, Appearance) and the Board (session list, lens tabs, canvas, details panel, replay bar) |
| `web/src/lenses/*` | The four lenses. Agents opens on Steps (one row per call, prompt sections, subagent threads, filters, details in place; `agents/Timeline.tsx`) with a recorded-timestamp Time chart as the alternative; Code (`MapLens.tsx`, `map/`, #50/#52/#53; URL `?lens=map`, legacy `?lens=code` links still open it) starts from routes, tables, functions and files, then reveals incoming/outgoing source relationships into a stable bounded working set beside the source reader (Source, Agent edits, Git diff; open in VS Code or Cursor). Recorded file activity and derived edit-text matches remain separate; session replay filters activity while the graph describes current source. Selection survives back/forward and reload; expansion stays in memory while mounted. Ctrl K adds functions, routes, tables and files from the code graph and recorded prompts, commands and failed-call output from the last 60 sessions (`server/search.ts`, `GET /api/search`); Infra draws only things that run (`infra/split.ts`); CI workflows are listed beside the board under Checks and pipelines with what they appear to deploy, next to Hosted connections, which lists providers the repository's files mention and marks every one not connected; services can also be added by hand there (`server/manual.ts`, stored per project in the local settings table, never in the repository), and a detected service can be renamed and given a dashboard link; Map, Git and Infra draw on React Flow via `Board.tsx` |
| `web/src/components/*` | NavSidebar, session Sidebar, Inspector, Timeline (replay bar), Trace (one tick per tool call), SpendChart, Palette (⌘K), Diff, FirstRun |
| `web/src/components/FirstRun.tsx`, `web/src/firstrun.css` | The first run (#203), in the landing page's world (docs/landing-design.md; it reuses the landing `PixelScene` valley, the `Mark` and the two self-hosted fonts, which the package now keeps): a full-window page from "start Quoli" through "turn on recording" to the first session, each step read from real state, with a live progress bar in the scene. Shown by `LocalGate` while Quoli is unreachable from the website and by `App` while there is no session (Skip is remembered per browser; the empty dashboard brings it back). When it ends, `PixelDissolve` breaks the page into pixels over the app (off with reduced motion) |

## Data model

- **Events are the record.** Every hook payload is stored as received (after redaction), append-only. All views are derived from events at read time, so improving the derivation improves old sessions too.
- **Hooks follow the running server.** At startup the server rewrites Quoli's own hook entry in any project whose hooks are installed but point at another port or Quoli checkout. Other hooks and disconnected projects are left alone. Two Quoli servers sharing one data directory on different ports will keep taking the hooks from each other.
- **Tokens come from transcripts.** Claude Code hooks do not carry usage; each hook points at the session transcript, which records per-message usage. Messages repeat once per content block, so rows are keyed by message id and merged with `MAX`.
- **Derived sessions are cached in memory** per session and reused until that session gets a new event or usage row, the price table changes, or it is deleted. `live` is recomputed on every read because it depends on the clock. The cache starts empty on each server start.
- **Repository views are computed live** from the working tree (`git`, files on disk). They are not stored.
- **Costs and the report are derived, not stored.** Cost is computed per read from usage rows and the current price table, so editing prices re-prices history. Costs are estimates at list prices (no discounts, taxes, batch or long-context tiers), not invoices. Usage without a model id, or with a model matching no price row, is excluded and reported as unpriced.

## Security and privacy

- Binds to `127.0.0.1` only. Requests whose `Host` is not `127.0.0.1`/`localhost` are rejected (blocks DNS rebinding).
- **Local token and pairing (#10).** Quoli keeps a per-computer secret in `<QUOLI_HOME>/token` (owner-only, `server/token.ts`). Every `/api/` request must carry it in `X-Quoli-Token`, or gets `401 {pair: true}`; this covers Quoli's own page too, because any program or account on the computer can reach 127.0.0.1. Browsers get it once from a pairing link, `https://app.quoli.cc/#pair=<token>` (or `http://127.0.0.1:<port>/#pair=` with `open --local`), which the CLI prints and `quoli open` opens. The fragment never reaches a server; `web/src/host.ts` stores it in `localStorage` and removes it from the address. `LocalGate` shows how to connect when Quoli answers 401. Hooks, the OpenCode plugin and the Pi extension seal every event with AES-256-GCM under a key derived from the token. `/ingest` refuses anything else, and a program that takes the port while Quoli is closed receives only ciphertext; a hook with no token, or one that is refused, queues the event instead. `POST /api/shutdown` needs the token as well. Limitations: a program running as the same account can still read the token file, which is no worse than it reading `~/.quoli` directly. A browser whose storage is cleared must be paired again.
- Every `POST`/`PUT`/`DELETE` under `/api/` requires `Content-Type: application/json` and an `Origin` of the server itself or of the Quoli app (`siteOrigins` in `server/app.ts`: only `https://app.quoli.cc`), so other web pages, including the marketing site and account pages on quoli.cc, cannot read sessions, change settings or delete data. `quoli.cc/studio` redirects to app.quoli.cc. app.quoli.cc is served with a strict Content-Security-Policy (`vercel.json`: scripts only from the site plus the page's one inline script by hash, network only to the site and this computer, no framing); `tests/site-config.test.ts` fails if the inline script changes without its hash.
- Only those website origins get CORS headers on `/api/` (with `Access-Control-Allow-Private-Network` on preflights), so the full app on the website can read this computer's Quoli and no other site can read the answers. Trust boundary: a page served from the Quoli website can read local data; an XSS there would too, so the website keeps no third-party scripts. `/ingest` never gets CORS headers. Chrome and Edge ask the person before a public page reaches a loopback address (Local Network Access); Brave Shields and Safari may block it, and the page then points to `http://127.0.0.1:4400`.
- Connecting a project requires an absolute path that is a repository top level; hooks are written only to `<repo>/.claude/settings.local.json`. Project and retention deletion really delete rows, then truncate the WAL.
- `/ingest` requires `Content-Type: application/json`, which browsers cannot send cross-origin without a preflight Quoli never answers.
- File reads are limited to known project roots and paths inside them.
- Prompts, tool inputs and outputs are stored locally so the UI can show them. Common credential shapes (API keys, GitHub tokens, AWS keys, private keys) are redacted before storage; redaction is best-effort, not a guarantee. On macOS and Linux the data folder is owner-only (0700) and the database files 0600, tightened on every start (`makePrivate` in `server/db.ts`), so other accounts on a shared computer cannot read them; Windows keeps the user profile's access rules. `/api/file` resolves symlinks and refuses files whose real path is outside the project.
- Nothing is uploaded anywhere.

## Decisions

**2026-11 — Full rebuild.** The previous codebase (Next.js dashboard, collector, four adapters, three Git-host connectors, signed releases, ~150 docs) had broad scope but a UI the owner found unusable and no single clear workflow. It was removed and replaced by this smaller app built around one board with four lenses. The old code remains in git history (`git log` before the rebuild commit). Carried over as ideas, not code: the passive hook bridge, append-only events with derived views, and the recorded/derived/inferred distinction.

**2026-11-12 — Agent-neutral events (#116).** Other agents' hooks are mapped by an adapter into the shape Claude Code already sends, so derivation, the lenses and stored Claude Code history stay unchanged. Non-Claude events carry `quoli_agent` (and optionally `quoli_agent_version`); the absence of the field means Claude Code, so no migration was needed.

**Local content capture is on.** The old MVP defaulted to metadata-only, which made real sessions unreadable ("Content disabled" everywhere). The product's purpose is to show what the agent did, so prompts and tool I/O are stored locally with redaction. Cloud sync, when built, must be explicit opt-in per project.

## Known limitations

- Linux background service: when the user's systemd manager is stuck (jobs waiting forever), Quoli queues its jobs with `--no-block`, and if the service does not answer within 15 seconds it starts the same app copy as a detached process that runs until logout (#27), telling the person to run `systemctl --user daemon-reexec` or log in again so it starts at login. The queued job may still run once systemd recovers; it then finds the port taken and stops after its start limit. The unit has `ConditionPathExists` on its own files and a start limit (10 in 5 minutes), so deleting `~/.quoli` by hand no longer leaves it restarting forever.
- Collisions (#17) compare edits the agents reported and committed branch heads. Uncommitted work in two worktrees is compared by file only, not by conflict; edits made only through shell commands are not seen. Sessions on one branch that ran one after the other are not flagged. A branch that was merged and deleted can leave a collision showing until its sessions are a day old.
- macOS and Windows are tested in CI (GitHub runners, Node 22.13), not on people's own machines: Gatekeeper/SmartScreen prompts, antivirus that blocks the hidden Startup script, and Safari's or Brave's rules for a website reading this computer are unverified. On Windows the background Quoli starts at login, not when the machine boots.
- Review lens: Git attribution is by time and branch, not by author. Changes the user made during the session, and edits made only through shell commands (formatters, `sed`) appear when Git is used (they are marked `not in edits`) but a session with no recorded edit at all lists nothing. A session that never sent an end event (OpenCode, a closed terminal) counts commits up to 10 minutes after its last recorded activity, not up to now. Sessions whose branch is no longer checked out, or whose later commits cannot be separated, fall back to recorded edits. Function-level changes are not available yet. Reviewed marks are kept in this browser only.

- Code graph (#170, #4): TypeScript/TSX calls use the TypeScript compiler; JS, Python, Go and the additional languages use syntax. Compiler resolution follows typed receivers, inherited implementations and aliases, but cannot establish runtime dispatch or the value of `any`. It reads only admitted local source and up to 100 local tsconfig files, using the nearest `tsconfig.json` and local config inheritance; external packages, declaration files, standard libraries, project-reference builds and runtime reassignment are not followed. JavaScript/Python/Go retain name-only `possible` calls. Additional languages resolve same-file names and explicit class/self receivers, without global name guesses or cross-file call binding. Python `__all__` and Go build tags are ignored. Files over 512 KB, generated (`@generated`, `Code generated`, `DO NOT EDIT`), minified, `.d.ts` and anything under `node_modules`, `dist`, `build`, `vendor` are skipped, and at most 5,000 source files are read (`truncated`). Other languages remain stack counts only. Nested TS/JS functions retain lexical symbol paths.
- Claude Code, Codex, OpenCode and Pi can be connected. Codex specifics (contract: learn.chatgpt.com/docs/hooks and the generated schemas in `openai/codex` `codex-rs/hooks/schema`):
  - Codex runs project hooks only after the user trusts them with `/hooks` (or the project's `.codex/` layer is untrusted and nothing runs); until the first event the project shows Codex as waiting for trust.
  - Hosted tools such as WebSearch do not fire Codex hooks, so they are never recorded.
  - Codex has no tool-failure event. A result whose first lines report a non-zero exit (`Exit code: N`, `Process exited with code N`) is stored as a failure marked `quoli_failure_inferred`; other failures read as ok.
  - Token usage comes from `PostModelRequest.token_usage` per model request (`input_tokens` include cached input, so uncached input is stored as `input_tokens − cached_input_tokens`). Rollout files are not read.
  - A Codex subagent that runs under its own session id appears as a separate session.
- OpenCode specifics (OpenCode 2; plugin docs at opencode.ai/docs/plugins and opencode.ai/docs/build/plugins/server). The docs do not list event payloads, so the fields Quoli reads were observed with a logging plugin on OpenCode 2.0.32 in a scratch repository on 2026-11-12:
  - A plugin is a default-exported object `{ id, setup(ctx) }`; `ctx.location.directory` is the project, `ctx.app.version` the OpenCode version. Quoli's plugin never touches `ctx.credential` or OpenCode's database.
  - `ctx.tool.hook("execute.before" | "execute.after")` gives `sessionID`, call `id`, `tool` (`shell`, `read`, `write`, `edit`, `grep`, …), `agent` (the OpenCode agent, such as `build`), `input` (files are `path`, edits `oldString`/`newString`, shell `command`) and, after, `status` (`completed`/`error`), `result.output` (shell: `exit`, `output`) and `error.message`. A call fails when `status` is `error` or the shell exit is non-zero.
  - `ctx.session.hook("prompt")` gives the prompt text. `session.step.started` carries the model; `session.step.ended` carries per-step `tokens` (`input` uncached, `output`, `reasoning`, `cache.read/write`) and OpenCode's own `cost`. Quoli stores reasoning as output tokens and prices steps with its own table (OpenCode's cost is kept on the event, not shown). `session.execution.succeeded/failed` ends a turn. `session.text.ended` carries each finished text block in `data.text` (observed 2026-11-13); the plugin keeps the last one per session and sends it with the turn end as the agent's reply (#166).
  - OpenCode 2 runs one shared background service, so the plugin keeps only events for its own directory and sessions it has seen. There is no session-end event: an OpenCode session stops counting as live after ten quiet minutes.
  - Subagents run as child sessions and appear as separate sessions. Free or unlisted models (for example `minimax-m3.1-flash-free`) show as price unknown.
- Live prices (#143) are an estimate like the table: models.dev is community-maintained, a model without a cache price is charged its input price for cached tokens, and ids are matched as the agent reports them (exactly, as a dated snapshot, or without a `provider/` prefix), so a renamed id stays unpriced; a model only a reseller lists gets that reseller's price. With no price at all, totals show the token count instead of a cost (#162). A failed fetch keeps the previous prices and shows the error in Settings → Prices.
- User-level setup (#142). Each agent's user-level location is from its own docs: Claude Code user settings, Codex `~/.codex/hooks.json` (learn.chatgpt.com/docs/hooks: user hooks load in every project, trusted or not, but like any non-managed hook must be approved once in `/hooks`, and again whenever the hook command changes, for example after a port change), OpenCode global plugins in `~/.config/opencode/plugins/` (opencode.ai/docs/plugins), Pi global extensions in `~/.pi/agent/extensions/` (Pi docs/extensions.md). Limitations:
  - Verified with unit tests against a temporary HOME. Not yet observed with each agent loading the user-level file: OpenCode's `ctx.location.directory` for a global plugin is assumed to be the project directory, as it is for a project plugin.
  - Queued events are read only when the server starts. An event whose post timed out while Quoli was running waits for the next start and is then recorded after that session's newer events.
  - The queue stops growing at 50 MB. It holds hook payloads (prompts and tool output) on the local disk with owner-only permissions. The hook, plugin and extension redact them before writing, with the same rules as `server/redact.ts` (`tests/local-files.test.ts` keeps the copies equal), so credentials never reach the disk even when redaction is turned off in Settings for live events.
  - Projects are still keyed by their local folder; `github` is a label and link. Two clones of one repository are two projects.
- Pi specifics (Pi 0.75; contract: the `docs/extensions.md` and `docs/session-format.md` shipped with `@earendil-works/pi-coding-agent`):
  - Pi auto-discovers project extensions in `.pi/extensions/*.ts` with no trust prompt. Quoli's extension uses `session_start`, `before_agent_start` (prompt), `tool_execution_start`/`_end` (`toolCallId`, `toolName`, `args`, `isError`, text of `result`), `message_end` (assistant messages: `model`, `usage.input/output/cacheRead/cacheWrite`), `agent_end` and `session_shutdown`. A shutdown for `reload` keeps the session open.
  - Tool inputs: `read`/`write`/`edit` take `path` (the adapter adds `file_path`), `edit` takes `edits[{oldText,newText}]` (one edit becomes `old_string`/`new_string`, several an `edits` list), `grep`/`find` take a folder `path` that is not treated as a file, `bash` takes `command`. Pi's own cost figure is not used; Quoli prices tokens with its own table.
  - Verified on 2026-11-12 by driving a real Pi 0.75.3 session through its SDK with the faux model provider (no credentials), which loaded the installed extension from the repository: prompt, a failing and a succeeding `bash`, an `edit`, and token usage were recorded. Not yet observed against a real model or a CLI quit, so `session_shutdown` from the CLI is untested.
- Sessions, usage, tool categories (`categorize` in `shared/model.ts`, lower-cased names for all three agents) and the Summary report are agent-neutral: they read Codex `apply_patch` bodies and argument-list commands and OpenCode's `oldString`/`newString` edits (its adapter maps OpenCode's `path` to `file_path`). The synthetic demo includes one Codex, one OpenCode and one Pi session in that shape. Codex and OpenCode sessions get token usage only from what their adapters report (no transcript reading), and a model without a price (for example `gpt-5-codex`) counts in tokens, not in spend. Prices match an exact model id or a dated snapshot of it (`<model>-<digit>…`), so `gpt-5` never prices `gpt-5.3-codex`. Built-in OpenAI prices are the standard tier up to 272K input; longer contexts, Batch, Flex and Fast mode cost differently and are not modelled.
- Hook payload fields were taken from Claude Code's documented hook contract and exercised with realistic synthetic payloads; verify against your installed version.
- Subagent ↔ spawning `Task` call is matched by launch order (drawn dashed), because hooks do not link them by id.
- Claude Code records some non-human turns as prompts. The Agents lens shows background-task notifications (`<task-notification>`) and slash commands (`<command-name>`) as one-line notices; other injected text still shows as a prompt.
- Map: calls come from the code graph (TS/JS, Python, Go, Rust, Java, C#, Ruby, PHP, C/C++ and Shell); other languages show files without functions. An edit-text match is derived by locating successful recorded replacement text uniquely in the current file (at most 24 edited files), so ambiguous text, pure deletions, edits made through Bash, Write (whole file) or text changed again later are not marked at function level; recorded file activity remains visible. "Changed by this session" comes from recorded Edit/MultiEdit/Write calls; Git diff in the reader shows the rest.
- Infra is what config files declare, plus what the user adds by hand. Live status comes only from containers running in local Docker. Hosted providers (Vercel, AWS, Azure, Supabase and others) are listed when a file mentions them or the user adds a service there by hand, never as connected. A deploy command in a workflow (for example `gcloud run deploy`) adds an inferred deploy target when no file declares the host. Services added by hand are only what the user typed: Quoli never checks them and never fetches their dashboard links. Provider connections with live status and metrics are roadmap phase 4. What a pipeline deploys is inferred from its workflow steps, not from runs.
- Large repos: the code map lists up to 50,000 paths and reads line counts/imports for up to 5,000 files (≤ 512 KB); the Map explorer opens at package level. Git history pages 200 commits at a time (max 2,000 per request).
- Session lists show the newest 200 sessions per project (board sidebar) and 500 overall (Sessions, Home), and say so when older ones exist. Older sessions are kept, and the Git lens still attributes their commits.
- Transcripts are read in blocks of 8 MB. A single transcript line longer than that (a pasted image, a huge tool result) is skipped, so any usage on it is not counted.
- Per-prompt tokens and cost are attributed by time: each usage row (one model request or step) belongs to the prompt it falls after. Agents report usage per request, not per tool call, so Quoli never shows a cost per call. Time outside tool calls mixes model time and waiting for the user, so it is not labelled as either.
- Alerts run in the open Quoli tab only: no tab, no alert. They are evaluated when the overview refreshes (on each recorded event, every 30 seconds, and when a hidden tab is shown again), so a quiet alert can be up to about a minute late in a background tab. Settings and the record of fired alerts live in that browser's storage, so another browser starts fresh and may repeat an alert. "Ended" means the session left the live list: an end event, or 10 quiet minutes. A quiet threshold is therefore 1–9 minutes. The live "spend in the last 10 minutes" counts usage rows by their own time, so a long model request is counted when it finishes.
- Extensions (#135): MCP servers are named from `mcp__<server>__<tool>` (Claude Code and Codex, documented), preferring Claude Code's `mcp_server` field (v2.1.274+); a plugin is named only when Claude Code reports `source: "plugin"`, so older Claude Code versions show plugin servers by their scoped segment (`plugin_<plugin>_<server>`). Skills come from the `Skill` tool's `skill` input: the field is not in the published docs or SDK types and was read from Claude Code's own tool schema, so a rename would make skills disappear rather than be mislabelled. Skills typed as `/name` by the user bypass the tool and are not counted. Subagent types come from `subagent_type` on `Agent`/`Task`; a call without one shows as `default`. OpenCode names MCP tools `<server>_<tool>`, which cannot be split reliably, so they are not attributed.
- Insights reads sessions that started in the range and derives each one (cached per session), so a range with thousands of long sessions costs one derivation each on first load. A session counts on the day it started, even if it ran past midnight. The Sessions list a day links to shows at most the newest 500 sessions. Per-model figures use each session's main model, so a session that switched models counts once, under the model with the most tokens.
- Possible loops are inferred from fixed rules (`LOOP_RULES` in `server/loops.ts`): the same command failing 3 or more times, one file edited 5 or more times after a single prompt, an edit that exactly undoes an earlier one (only when the agent records old and new text, so not Codex patches), 4 or more failed calls in a row for one agent, and 10 or more reads and searches after a prompt with no edit or command. They are prompts to look, not verdicts: a loop can be legitimate (a flaky test retried on purpose), and loops the rules do not describe are missed. Thresholds are not configurable yet.
- Usage and budgets are estimates from transcript usage at list prices, bucketed by the server's local time zone. A budget is a display threshold, not an alert channel or a spending limit.
- The Git lens reads the local repository only. Remote branches are what the last `git fetch` saw, and commits that exist only on a remote are not drawn (the history follows local branches). A commit is tagged with a session only when that session's recorded `git commit` output printed its sha; `git commit -q` prints nothing, so such commits stay untagged. For a selected session, Git shows a compact recorded-session context: recorded branch versus current repository state, and recorded commits created by that session from loaded history only. Entry actions reveal a selected commit in the virtualized graph and reveal a hidden recorded branch through existing branch navigation; loaded-history caveats remain explicit when older commits may not be loaded.
- Themes: dark and light (System follows the OS). Contrast is enforced by `tests/theme-contrast.test.ts`; accessibility was checked with axe-core (0 violations on every page in both themes on the synthetic large demo at 1280 and 1600 px) and keyboard walkthroughs, not a real screen reader. `prefers-reduced-motion` turns motion off. The design system is recorded in DESIGN.md.
- Cost and the Summary report are heuristics: commands are classified from their text, line counts come from recorded Edit/MultiEdit/Write inputs (a Write's removed lines are unknown), failed edits are ignored, and only edits inside the project root are counted. Edits made through Bash (sed, formatters, generators) are not seen. The checklist lists things worth a look and never says the work is correct.

## Marketing surface

Phase 1 [#107](https://github.com/ICEQ-JO/quoli/issues/107) adds a separate Vite
entry at `/landing/` with original procedural pixel artwork, a working synthetic
recorder and real screenshots of the synthetic demo. [#159](https://github.com/ICEQ-JO/quoli/issues/159)
establishes the baby-blue identity, stepped Q mark, continuous hero, left-side
product tabs, signal-valley and observatory illustrations, an animated FAQ field
guide, a local-to-team summary schematic and a contour-art footer. Decorative
scenery runs while visible, respects reduced motion and has no floating pause button. The page describes the existing opt-in team summary
model and links to `/app/`, without public source-repository links. Dedicated Usage and Insights figures, workflow/setup content and FAQs explain
shipped capabilities. Phase 1 [#182](https://github.com/ICEQ-JO/quoli/issues/182) adds
a static `/journal/` index and three source-backed articles, presented as Research & insights. A Vite plugin renders
the same typed React content into public HTML with per-page metadata; the existing
landing client supplies theme and chrome and accepts journal URLs with or without
a trailing slash. No private evidence is read. Details:
[journal.md](journal.md). The app's separate styles and activity colors are unchanged.

The page reads no captured evidence. Explicit email submission uses the existing
same-origin size-limited waitlist handler: separate local SQLite storage in preview,
or Upstash Redis on Vercel. No automatic email is sent. Mission, Roadmap and Privacy
use query navigation within the isolated entry. Public hosting never exposes the
private evidence APIs. See [landing.md](landing.md) and [landing-design.md](landing-design.md).

- Agent replies (#166): each turn keeps the agent's final reply (`Turn.reply`, recorded). Claude Code and Codex send it on Stop as `last_assistant_message` (code.claude.com/docs/en/hooks; `openai/codex` `codex-rs/hooks/schema/generated/stop.command.input.schema.json`); OpenCode's plugin and Pi's extension send the last assistant text with the turn end. For Claude Code, what the agent wrote between tool calls and its recorded thinking are shown as agent notes (#46, `server/notes.ts`); for Codex, OpenCode and Pi they are not yet, and subagent replies are not shown. Notes recorded before #46 are not back-filled: transcripts already read are not read again. Replies are redacted like prompts, stay local, and are never part of Team sync.

Phase 1 [#197](https://github.com/ICEQ-JO/quoli/issues/197) replaces the marketing
product captures with six owner-supplied screenshots approved for public use.
Captures keep their original light/dark appearance independently of the site theme;
lossless WebP and full-size JPEG fallbacks use the native 1600×900 ratio. No private
session data is read. Research navigation also appears in the hero and immediately
after the product tour; existing `/journal/` URLs remain unchanged.

Phase 1 [#14](https://github.com/ICEQ-JO/quoli/issues/14) extends the landing hero
into a full-card 840×420 procedural panorama. Responsive cropping and a local sky
wash preserve readable copy; the landing palette uses softer paper, deeper night
and warmer artwork highlights. Faster signal/water motion stays decorative and
separate from the synthetic recorder clock. Canvas scenes still stop offscreen,
in hidden tabs and for reduced motion. No dependencies or evidence access added.

The owner's full-page extension of #14 gives the recorder a night workshop and
updates the observatory, archive, shared journal plates and team schematic.
Survey contours carry animated signals behind the terminal, product captures,
team view and footer. A visibility observer in the isolated landing entry also
pauses CSS/SVG art when offscreen, hidden or reduced motion is requested. Artwork
is static before hydration; canvas clocks and recorder transport remain local.

## Code exploration (Phase 2, #50, #52, #53)

The production Code lens replaces global hop columns with entry-point search and a bounded,
persistent working set. It uses the existing code graph worker, local source reader, recorded
changes, Git diff and replay filtering. Nodes retain their positions as connections are revealed;
visible cross-links and cycles are preserved. URL selection survives back/forward and reload;
the expanded working set is in-memory, not persisted. Recorded file activity and derived text
matches are labelled separately from static source relationships.

`server/codegraph/routes.ts` detects direct Hono/Express registrations/mounts and
FastAPI/Flask decorators. `sql.ts` reads literal table declarations and unambiguous query
references. Graph edges carry source locations and optional read/write access. Unknown paths
and dynamic SQL remain unresolved. The version-5 facts cache stores names and locations,
not SQL statements/values; source reads reject paths resolving outside the repository.
SQL files use the existing size and scan bounds. Scope responses include endpoint entities for
retained boundary edges. See [code-journey.md](code-journey.md) for supported patterns,
bounds, validation and known limitations.

`pnpm prototype` retains the isolated authored example in `web/src/prototype/` for design
reference. It is excluded from production build inputs, reads no evidence and starts no recorder.
Human comprehension testing and the separate recording readiness fixes remain outstanding.

Phase 2 [#2](https://github.com/ICEQ-JO/quoli/issues/2) extends that engine with
Fastify, Next app-router file conventions (inferred), Django URL declarations and
direct gin/chi routers; schema declarations include Prisma, Drizzle, Django and
SQLAlchemy alongside SQL. The Map's Routes and Database subviews share selection
and source reading with Explore. ER lines connect only unambiguous explicit foreign
keys; unknown physical names/types/targets stay visible as unknown or unresolved.
These are bounded declaration patterns, not runtime dispatch or effective schema
analysis. The cache excludes schema defaults and resolution preserves original
model identifiers. See [code-journey.md](code-journey.md) for the supported pattern
matrix, view limits and validation.

Phase 1 #32 makes analysis headers reflow before controls squeeze their descriptions.
Project and analysis tables scroll inside named keyboard-accessible regions; repository
paths stay within their cards. The page grid can shrink below its children's intrinsic
width, repository connection controls wrap, and buttons grow with their text.
Compact/coarse-pointer controls have 44px targets. Synthetic Chromium validation covered
Usage, Insights and Projects at 320, 390, 760, 780, 1000, 1280, 1440 and 1920px in
both themes, with normal and doubled computed text sizes and expanded tables/forms.
Real mobile hardware and other browser engines remain unchecked.

Phase 1 #33 shares the stepped Q geometry between marketing, first-run and the
local app. The navigation identifies this computer, reads summary-sync status and
links to sync settings and the existing account page. Navigation never enables
sharing. A persistent note says detailed evidence stays on this computer. Claude
Code has the same explicit recorder label as other agents, including in the
sidebar's compact live list.

Phase 1 #34 replaces Dashboard's large spend chart with a compact USD estimate
strip and a Usage link in the supporting column. Live work (or an explicit quiet
state), file overlaps and the derived review queue lead the page and its reading
order. Review reasons retain their evidence semantics and cover ended sessions;
the other-recent queue excludes sessions already in live or review queues.
Overlap panels link the two participating sessions rather than counting them as
additional review incidents.

Phase 1 #36 connects Spend & tokens and Session trends with URL-backed range,
agent, project and model context. Usage filters token rows by project/model; trends
filter sessions that used a model. Both reports expose the server's IANA reporting
zone. Day links carry that zone and model into Sessions; original timestamps stay
unchanged. Calendar-day subtraction uses calendar arithmetic across DST. Charts
have one tab entry each, arrow/Home/End exploration, and daily table alternatives.
Usage activation inspects token-day values; trend activation opens start-day sessions.
Trend charts and daily-table links share the same destination, preserving agent,
project, model and reporting zone so both open the same session set.

Phase 1 #35 saves optional session display names in browser localStorage, separately
from append-only evidence. Rename is available in the selected session header;
clearing the override restores the recorded title. Names apply to local lists and
title search, are limited to 120 characters and never enter server/sync payloads.
They do not follow users to other browsers. Sessions filters round-trip through
URLs; typed query changes replace the current history entry, discrete filters push
one. Search identifies its scope and separates recorded-search loading/failure from
successful zero matches, while keeping available local results usable.
The Sessions status column spells out Live/Ended alongside its indicator; branch
and timing text is secondary to the task, agent and project. Project search also
explains its two-character recorded-evidence minimum before a query is eligible,
so a shorter query cannot imply that recorded evidence returned zero matches.

The Sessions table uses the same keyboard-scroll containment as Projects so its
task column cannot collapse underneath agent and timing columns on narrow screens.
On phones the navigation wraps, keeps Projects reachable and omits the duplicate
live strip; the Sessions live count and Dashboard live queue remain available.
The hosted account/team header also reuses the shared mark, so following the new
account destination retains the same identity.

Phase 1.5 #3 adds recorded error previews to collapsed Agents Steps rows (up to
600 characters and three visible lines); expanding the call shows its full recorded
output. Missing error output is explicit. The board's Replay controls button opens
the replay bar on demand. Hiding it clears the cursor and restores the full session;
switching sessions closes and resets replay. Summary and Review retain their full
width layout without replay. No new evidence is captured or inferred.

Remaining #3 scope: showing schema-change or
uncommitted-code flags on Infra services are not delivered by this increment.
Service source mappings alone cannot establish that a database schema changed or
that the currently deployed code differs from the working tree.

Phase 2 [#1](https://github.com/ICEQ-JO/quoli/issues/1) adds a shared derived
session-reach panel to Review and Map. It follows resolved incoming calls and
route-handler edges for a selected 1–5 hops (default 2), attaching literal SQL
query tables at one additional hop from each visited symbol. Tables do not fan
out to other readers. Possible calls and imports are excluded. The summary counts
function callers, declared routes, detected components, query tables and distinct
test files with a reached caller (including top-level module calls). Components
are not claimed to be navigable screens; tests are not claimed to have run.
Inspect links retain each shortest path and source relationship; Map can start a
fresh reach exploration with changed matches in the center, callers to the left
and query tables to the right (up to 120 nodes). Reach cards use a neutral dashed
border, while orange identifies edit-text matches. Review uses all session calls;
Map uses the replay cursor against current source, not historical source. Unmatched
files, skipped source and index bounds remain explicit. No evidence persistence,
cloud sharing, ingestion or dependency changes were added. Details and limitations:
[code-journey.md](code-journey.md#session-reach-phase-2-1).


Phase 1.5 #93 keeps Infra card positions in browser-local storage per project. Reset layout clears only the current project's saved coordinates and refits the existing measured automatic layout; it does not alter services or recorded evidence. A keyed project view prevents positions and measurements from crossing projects. Malformed/non-finite coordinates and unavailable browser storage fall back safely to the automatic layout. Effective schema and deployed-version flags remain outside this increment.

Phase 1.5 #87 replaces the Agents Lanes graph with a recorded-timestamp Time chart; Steps remains the default and retains prompts, notes, inline errors and filters. The chart separates main and subagent counts, stacks overlapping displayed event bars, marks unknown ends and minimum-width markers, preserves selection, and identifies calls after the replay cursor in text and accessible labels. Narrow layouts provide a keyboard-accessible list alternative. Arrow navigation stays within the visible representation. Saved Lanes preferences open Time chart. No new evidence is captured; the chart is not model-time attribution.

Phase 1.5 #88 consolidates analysis under `/usage`: Spend & tokens is the default, with Session trends at `?view=trends`. Both views preserve range, agent, project and model query context. Legacy `/insights` URLs replace-redirect to Session trends without dropping query parameters. The primary navigation and command palette expose one Usage destination. Model filters count matching usage rows in Spend and sessions that used the model in Trends; session totals can include other models, which the UI explains. Reporting APIs and day-link time-zone semantics are unchanged.

Release 0.3.10 (#101) packages the reviewed graph reliability, note redaction/test isolation, unified Usage, Agents Time chart, reference reconciliation and Infra layout recovery batch. It preserves startup, local recording and opt-in summary sync behavior. No event-history migration or rewriting of existing notes is performed. Next bounded roadmap increments are #97–#100; closed #4 is not a request for unlimited language coverage.

Phase 2 #97–#100 extends current-source exploration: `editsOf` returns per-file evidence from successful admitted replacement inputs and bounded Codex patch hunks; only unique update-text matches seed symbols. Next app-router pages carry `surface: page`, inferred file-convention provenance and Page labels; resolvable defaults link through route-handler edges. Direct Drizzle read/write queries require a proven top-level client or direct exported client import and a uniquely bound declared table; shadowed/unknown bindings stay unresolved. Facts cache version 5 invalidates older extraction results; cold/rebuild/warm regressions cover both new fact types. Review/Map coverage distinguishes file-level changes, no added text, unavailable source, read cap and unmatched text, with per-file Map links and source retries. No runtime dispatch, effective schema, execution, test success or exclusive authorship is inferred.


## Project delivery component — Phase 3 / Phase 5 #152

The experimental project outbox stores only new explicitly admitted checkout
events, redacted before persistence, with stable UUIDs/sequences, bounded admission,
source-bound leases and strict whole-batch acknowledgements. The `project delivery`
and `project flush` CLI commands expose status and one bounded attempt. See
[project-delivery.md](project-delivery.md) for storage limits and the receiver
contract. Synthetic tests cover restart, response loss, malformed replies,
revocation, source changes and concurrent consumers; a packaged CLI smoke drains
one synthetic event. Explicit `project setup <repo> --delivery` now admits new
Claude hook events through the queue (#156); ordinary setup stays local-only. Receiver
idempotency is now checked separately by the #153 SQL receiver suite below;
idle retry and hosted evidence readiness remain #140 gates.

The additive #153 receiver migration provides a credential-authorized, source-bound
append RPC with no direct browser table access or read API. It validates all batch
fields and explicit timestamp zones, redacts before persistence, serializes with
source revocation on the project row, and acknowledges identical normalized replays
without overwriting evidence. Client recorded time and server receipt time remain
distinct. Coordinator validation passed 97 SQL assertions plus concurrent duplicate,
conflict and both revoke ordering checks on disposable local Postgres. Independent
malformed-input probes also passed. This is not a deployed migration or a full
Supabase/PostgREST integration result; hosted read APIs remain open.

The #156 hook uses the known source/bundled CLI beside the installed script and
binds both admission and detached flush to the installation's policy home. Payload
fields cannot select agent provenance or executable arguments. It saves the
redacted record before scheduling one bounded network attempt and needs no local
receiver/token in delivery mode. Queue presence/read failures appear in doctor;
configuration success does not prove delivered evidence. Coordinator tests on
Node24 passed 370 application checks and a packaged offline/cross-home/retry smoke.
No machine-wide runtime or automatic background process is installed. Phase 3/5
[#161](https://github.com/ICEQ-JO/quoli/issues/161) adds explicit foreground
`project watch <repo>`: it validates the delivery policy and complete binding before
each attempt, respects persisted backoff/leases and drains idle offline records
after connectivity returns. Removal, changed authority or blocked delivery stops
the runner. Keep it running for idle retries; otherwise use manual flush or a later
event. Signals stop idle waits immediately; an already in-flight request can take
up to the existing 10-second timeout. Node24 validation passed all 376 application
tests and copied-package offline/retry/idle-lifetime checks. Managed background
lifecycle and real hosted runtime behavior remain open.

Phase 1.5/5 [#159](https://github.com/ICEQ-JO/quoli/issues/159) adds
[`project_read_events`](project-evidence-read.md), an authenticated owner-only
read RPC over stored evidence. It returns explicit provenance fields and masked
payloads with a five-event limit, a 4MiB response guard and stable keyset ordering
including source/event IDs. Direct table reads and source-credential reads remain
denied; revoked history stays visible to its owner. Coordinator validation passed
70 SQL assertions, harness failure canaries and concurrent append/fresh traversal
checks on disposable Postgres. Receipt-time cursors are not lossless sync
watermarks: refresh must traverse from the newest page and deduplicate stable IDs.
Browser review and managed Supabase verification remain open.

Phase 1.5/5 [#164](https://github.com/ICEQ-JO/quoli/issues/164) adds a
[rebuildable session index and scoped owner reads](project-sessions.md). Session
identity includes source, agent and recorded session ID. New event inserts update
the projection atomically; replay leaves it unchanged. The migration locks event
writes before installing the trigger and backfilling existing history, and requires
an explicit transaction. Session lists return at most 50 rows; session evidence
pages return at most five events within the existing 4MiB guard. Refresh starts
from the beginning because appends can move sessions between pages. Coordinator
validation passed 98 SQL assertions, observed backfill/rebuild blocking checks and
the combined 76-assertion review-state suite. Supabase migration-runner and owner
read gateway behavior remain unverified.

Phase 1.5/5 [#167](https://github.com/ICEQ-JO/quoli/issues/167) adds the gated
[hosted session browser](hosted-sessions.md) inside the selected Projects page.
It reads bounded session/activity pages without a local receiver, preserves
source/agent identity in links and drops stale replies after selection or account
changes. Captured prompts, tools, results and failures render as inert text with
complete expandable details. Cursor validation preserves microseconds; refresh
restarts traversal. Coordinator checks passed 21 pure tests, typecheck, touched
lint, build and synthetic desktop/mobile browser acceptance, including keyboard,
accessibility and forward/back paging. This is recorded activity, with no live or
completeness claim. Full Overview/Changes/lens parity remains separate.

Phase 1.5/5 [#171](https://github.com/ICEQ-JO/quoli/issues/171) wires explicit
owner Mark reviewed / Undo into this selected-session view. It refreshes before
a write, requires a new deliberate action after evidence/state changes and never
retries a stale mutation automatically. Selection epochs and mutation IDs discard
delayed responses across A → B → A, account changes and sign-out. Coordinator
validation passed 24 pure tests and 37 synthetic browser milestones, plus
typecheck, touched lint and build. This records a personal decision at stored
evidence, never correctness or proof all pages were viewed; real service
authentication remains unverified.

The #170 HTTP check exposed a transport-contract problem: deterministic review
conflicts used `40001`, which older PostgREST versions may retry as serialization
failures. Phase 1.5/5 #174 changes only those application conflicts to `PT409`
(HTTP 409), preserving state checks and lock ordering. The browser handles the
explicit conflict without automatically retrying. SQL regression/race checks
passed; #170 then independently verified exact HTTP409/PT409 responses for stale
finish state/evidence and undo with an unchanged HTTP snapshot. See the
[conflict contract and primary references](project-review-state.md).

Phase 3/5 [#160](https://github.com/ICEQ-JO/quoli/issues/160) adds the
[disposable gateway check](project-gateway-check.md). Coordinator validation on
Node24 passed the copied release's actual HTTP grant/link/setup/capture/offline
flush, idempotent replay and revoked-write rejection through PostgREST v12.2.12
and Postgres15. Credential leak, foreign/anonymous authority and cleanup canaries
are checked with synthetic JWT identities. This closes the fake-transport gap for
that local path; it does not verify Supabase Auth, owner-read HTTP, real Claude
or a deployed service. No production data or migration was used.

Phase 1.5/5 #170 extends that same gateway check to raw/session owner reads,
session-list/event cursors, read/review isolation and direct-table denials, plus
finish/get/undo, append invalidation and replay stability. Coordinator validation
passed the complete copied-package-to-HTTP-read path on pinned PostgREST after
the #174 conflict fix. This closes the local owner-read transport gap; browser
checks still use intercepted fixtures and managed Supabase Auth remains untested.

Phase 1.5/5 [#166](https://github.com/ICEQ-JO/quoli/issues/166) adds
[durable session review decisions](project-review-state.md). Owner-only
get/finish/undo RPCs namespace state by project/source/agent/session and anchor
review to accepted event count plus maximum source sequence. Late lower-sequence
evidence reopens review; replay does not. Expected state versions and undo
tombstones prevent delayed browser actions overwriting newer decisions. Mutations
serialize on the project row in ingest's lock order. Coordinator validation passed
76 SQL assertions and actual observed-blocking races on disposable Postgres.
This records a human review decision, never feature correctness. Browser wiring,
per-file marks and Supabase gateway validation remain open.

Phase 2/5 [#177](https://github.com/ICEQ-JO/quoli/issues/177) adds private
[project inventory metadata](project-context-contract.md), scoped to a source and
captured revision. Publication uses the existing revocable source credential;
owner reads require account auth. Server-derived counters/digest, exact path
validation and hard capacity guard admission. Retry identity is source sequence,
so identical-content recaptures remain distinct and late older captures cannot
move latest backward. Coordinator validation passed 75 SQL assertions and four
observed-blocking duplicate/conflict/revoke/quota races with prior project
migrations installed. Phase 2/5 [#180](https://github.com/ICEQ-JO/quoli/issues/180)
adds the explicit [inventory capture/publish command](project-context-client.md).
It retries one immutable local pending request, preserves its source sequence and
recorded time after uncertain responses, and checks source authority before send.
Capture excludes sensitive files, symlinks and nested repositories; bounded final
file/Git checks detect observable edits, without an atomic snapshot or hostile
ancestor-swap guarantee. Coordinator validation passed 414 full-suite tests before
the additional two-process lease test, 33 targeted tests (capture/delivery rerun
after final edits), typecheck, build,
and a copied-package lost-response/retry smoke. This is inventory_ready metadata
only: source-byte admission and hosted Code/Routes/Database parity remain open.
Phase 2/5 [#182](https://github.com/ICEQ-JO/quoli/issues/182) additionally verifies
the copied-release inventory publisher through local PostgREST and the actual
manifest SQL migration: lost-response retry returns a duplicate acknowledgement,
owner reads and permission denials match the contract, and revoked publication
retains pending metadata without creating a revision. This uses disposable
synthetic auth and data; managed Supabase Auth/deployment remain unverified.

## Bounded hosted source text — Phase 2/5 #189

The [source-text admission/read RPCs](project-context-files.md) store redacted UTF-8
text against an exact source inventory revision and path. Source credentials
authorize publication; only the project owner can read stored text. Server
redaction precedes persistence, and separate received/stored hashes preserve
provenance. Original source bytes and complete context coverage are not promised.
The same project-row lock serializes revocation, immutable retries and project
quotas (512 KiB per file, 64 MiB and 10000 rows per project).

Coordinator validation passed 52 SQL assertions, precise codec rejection checks
and four observed-blocking races on disposable Supabase Postgres 17; connection,
ingest and manifest regression results are recorded with the PR. This is an
additive review-stack migration, without managed Supabase deployment, a client
source-text uploader or hosted Code parity.

## Public domain migration — Phase 1.5 #132

The owner's replacement domain is `quoli.cc` (landing, journal, package downloads
and `/app/` accounts); `app.quoli.cc` hosts the isolated local-connected app.
`www.quoli.cc` redirects to the apex in Vercel. App host rewrites and the strict
CSP move together; the local API allows only `https://app.quoli.cc` by default,
not the marketing/account origin or the retired app host. No evidence moves.

The migration requires deploying this routing/package update, Spaceship DNS and
Supabase Site URL/redirect configuration before completing cutover. Operational
status and exact DNS values are tracked in [#132](https://github.com/ICEQ-JO/quoli/issues/132).
Existing installed packages retain their old origin and update URL: install the
new package from `https://quoli.cc/quoli.tgz` and restart the local service to use
the new app. The new origin needs pairing again. Browser-local preferences and
review marks remain in the old origin and do not transfer; local event history
in `~/.quoli` is unchanged. Removing the old domain also breaks old install and
update URLs; it is not a transparent upgrade for existing installations.

## Hosted board shell (2026-12-10 increment #221)

The signed-in hosted project workspace at `/app/` (when `VITE_PROJECTS_ENABLED`) uses the same `WorkspaceShell`, `WorkspaceNav`, `BoardHeader` and app-shell styles as the local app. `HostedProjects` retains the existing owner/project controller and complete consent/create/setup-code/cancel/revoke flow; a second hosted controller and fabricated local `Project` objects were removed. The local `NavSidebar` keeps local API hooks; hosted navigation accepts only real project rows and source grant counts.

Activity opens the existing recorded session workspace with Overview/Changes/Activity panes. Code retains published source, graph, routes and database readers; Infrastructure retains admitted-config mapping. Git explicitly explains that synchronized history is unavailable. No hosted analytics, cost, live status or timeline parity is claimed. Project management remains in Project settings and works before any project exists. Account identity and sign-out stay in the sidebar.

Existing `project`, `view`, `tab`, `source`, `agent`, `session`, and `code_*` URLs remain supported across view changes, back and reload. `lens=code|infra|settings|git` bookmarks from the initial shell draft are read as a fallback; new navigation writes `view`. Project/account changes discard stale owner responses and setup secrets. Hosted mode uses owner RPCs/endpoints only: no local API/SSE/filesystem/Git/Docker calls or automatic history uploads.

Validation for this increment uses `scripts/check-hosted-board.mjs`, which runs the actual synthetic onboarding, session/review/source, code graph and infrastructure browser matrices. It is not a build-only smoke. The onboarding matrix additionally checks the shared sidebar/header, one main landmark, keyboard skip link, Git-unavailable history and absence of local data API calls. Managed preview evidence is recorded separately; the shell does not establish full hosted/local feature parity.

Primary verification: 61 focused hosted tests and 7 navigation/accessibility helper tests passed; typecheck, Biome (one existing CSS warning), build and the full board browser entry passed (onboarding 61 milestones/51 assertions, sessions 54 milestones, graph 20 checks, infrastructure 15 checks). The isolated local synthetic demo passed 38 route/viewport and 10 action geometry checks. A batched local/hosted desktop/mobile pixel comparison found and corrected implicit grid placement in the hosted header; the confirmation showed usable settings and session views with no clipping. No non-Chromium, physical-device or screen-reader certification is claimed.

Managed acceptance of the combined UI/backend preview at `https://quoli-owner-preview-2f348ispc-iceq-jos-projects.vercel.app` passed with synthetic owner credentials and previously admitted synthetic artifacts only: desktop/mobile session and dark-card reads; real graph function/route/table generation and reload; infrastructure services/dependencies, missing-body coverage, exact stored-config open and back/reload. Endpoint checks also passed anonymous/invalid/foreign-owner denial, origin/path/method/body bounds, retained owner history after source revocation, and graph regression. The combined preview branch merges the reviewed #217 backend without merging main or changing production. This is managed preview evidence, not production/load/restore certification.

Subsequent GitHub verification passed formatting/types, all 536 tests and build on both UI PRs (#222/#223). The combined board/backend preview branch additionally passed the complete Node test suite locally: 558 tests, zero failures/skips. The usual isolated preview alias was updated and verified against the accepted build and authenticated graph endpoint. macOS/Windows package-install jobs were still pending at handoff; no main merge or production promotion was performed.
