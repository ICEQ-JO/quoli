# Project-first Quoli: open source and hosted service

Date: 2026-12-07. Status: **research-backed proposal, not an implementation commitment**.
Tracking: [#134](https://github.com/ICEQ-JO/quoli/issues/134).
Roadmap: Phase 1.5 usability/trust, Phase 2 code context, Phase 3 agent integrations,
Phase 5 hosted.
Baseline inspected: `main` at `72d5d0d` (2026-12-03).

The owner requested a fundamental rethink of the machine installation → separate web
page → account/team-page experience. The desired starting point is a prompt to the
coding agent, with recording and a dashboard tied to the project being worked on.
This request authorizes research and a plan. It does not authorize implementation,
new uploads, license changes or resuming previously paused multiplayer scope.

Primary-source findings, limitations and alternative patterns are recorded in the
[research ledger](research/project-first-saas.md). Vendor documentation was checked
on the date above. Described vendor features are documented capabilities, not
integrations tested by Quoli. Product choices below are recommendations.

## 1. Direction: the complete Quoli service in the cloud

**Owner clarification, 2026-12-07:** all of Quoli's project evidence and functionality
must live in the SaaS. This supersedes this document's earlier local-default,
optional-detailed-sync product recommendation. Project-only scope remains required.
Implementation is still future work; this clarification does not upload existing data.

Make **the connected project** the product's primary object. Quoli Cloud is the
persistent system of record and runs the full project experience. The local agent
integration captures supported evidence, reads approved project context and delivers
it to the service. Its disk is an offline buffer/cache, not the permanent home of
features that the cloud cannot provide.

The normal journey is one account, one project connection and one hosted project
URL. Connecting a project explicitly authorizes ongoing storage of that project's
captured evidence and supporting artifacts in the chosen service. There is no
local-only/summary-only/detailed-sync mode picker in the new SaaS onboarding.

Open source means people can inspect, modify and **self-host the complete Quoli
service**, including the dashboard, ingest, storage and derivation components.
Quoli Cloud sells managed operation and collaboration on that same product. It is
not necessary to launch a separate account-free local desktop product first.
Existing local installations remain compatible during an explicit migration.

“All of Quoli” means supported captured prompts/replies/tool activity and outputs,
usage/cost records, changes, relevant source snapshots and code-graph facts, Git
context, infrastructure configuration, analytics, review progress, session names,
layouts and product settings. These need durable server-side homes and appropriate
project/user access control. Unsupported capture and missing source remain visible;
this does not promise hidden reasoning, every laptop file or live deployments.

The capture and indexing boundary stays the selected project. Credentials and key
material remain protected; redaction, exclusions and bounded payloads still apply.
A versioned project-connection disclosure explains this full evidence contract once,
without presenting routine upload as an optional second product.

### What this changes

| Today | Proposed |
| --- | --- |
| Connect a computer; choose global recording or a root allow-list | Connect this project; everything else is excluded |
| Install hooks for detected agents at user scope | Enable the selected supported agent in this repository |
| Hosted UI normally reads a local API | Hosted UI reads durable hosted project data |
| Separate local app, pairing gate and account/team surface | One project workspace; account/billing are supporting settings |
| Laptop online/pairing status can block the whole web app | Project history remains available; capture freshness is a project status |
| Device-wide summary sync to every joined team | Full project evidence stored under a project-bound grant and workspace access rules |
| Setup succeeds when files are written | Setup completes only after the expected project event is received |

### The unavoidable boundary

An agent-assisted setup still installs or enables executable integration code.
A normal website cannot observe another local program, inspect arbitrary files,
or keep recording after it is closed. A native agent hook/plugin, editor extension,
local helper, or agent-runtime telemetry exporter must supply the events.

Likewise, a phone or teammate cannot inspect private laptop-only evidence while
that laptop is offline. Quoli must either store an explicitly approved copy remotely
or honestly say that detailed evidence is available locally only. A reverse tunnel
moves connectivity problems around; it does not solve this availability boundary.

The opportunity is to remove manual coordination and whole-machine scope, not to
pretend that local integration or data movement has disappeared.

## 2. Diagnose the current model accurately

The implementation already has useful parts. This is not a request to rebuild the
event engine, graphs, adapters, review UI or auth from scratch.

| Observed local-source fact | Product consequence |
| --- | --- |
| `server/onboard.ts` defaults to the current repository when invoked inside one, but to every project outside a repository | Current onboarding is not always machine-wide; its fallback still violates the desired project boundary |
| `server/scope.ts` treats absent or invalid scope as unrestricted | A missing configuration is not a safe default for project-only capture |
| `server/setup.ts` installs user-level integrations; `server/connect.ts` separately supports repository-local integrations | Two setup models exist; reuse the repository-local path rather than introducing a third |
| `server/autostart.ts` installs a user login item; `server/background.ts` also supports event-driven short-lived sync | Always-running service is already separable from recording; no need to make an OS service the new default |
| `web/src/host.ts` directs hosted app requests to loopback; `LocalGate.tsx` waits on that connection | A hosted page currently inherits laptop service, port, pairing and browser-permission failures |
| `server/link.ts` links a computer/account and enables summary sync | Browser approval machinery is reusable, but its current grant is not project-scoped |
| `server/sync.ts` sends a narrow summary allow-list; no prompts, commands, code or paths | Existing summary consent cannot authorize detailed SaaS review |
| `web/src/class/ClassApp.tsx` and Supabase tables model accounts/teams separately from the full local app | Adding a button alone cannot unify the product's underlying identity and access model |
| Projects are identified locally from repository roots; worktrees have grouping logic | A local path ID must not become a cloud identity or automatic evidence-sharing rule |
| Hooks redact before their offline spool; local ingestion and provenance already exist | Preserve those boundaries and extend them; do not replace them with raw direct-to-cloud posting |

Current review gaps remain relevant: personal completion/freshness, retrieving older
sessions, attribution limits, and first-user validation. [PR #131](https://github.com/ICEQ-JO/quoli/pull/131)
is pending triage work, not a shipped dependency. [#126–#130](https://github.com/ICEQ-JO/quoli/issues/130)
cover related workflow and validation increments. This plan does not close them.

## 3. The proposed user journey

### One hosted project journey

1. Open Quoli and choose **Connect a project**. Sign in and create/select the
   workspace and project. Do not require GitHub installation or billing first.
2. Pick the coding agent being used. Show one short prompt to paste into it.
   The project page stays open with progress and the same project URL.
3. The agent invokes Quoli's deterministic setup helper from the current repository.
   It checks the root and supported version, previews the exact scope/config changes,
   and starts a browser approval request. It does not invent installation commands
   or manually rewrite unrelated agent configuration.
4. The person approves the local-checkout-to-project binding in the browser. Show
   workspace, project, repository identity, selected agent, expiry and the full
   project-evidence storage contract. Approval must be tied to a request initiated
   on that machine; it enables ongoing capture and upload for this project.
5. The helper enables only this repository's adapter. Agent-specific trust/reload
   steps remain visible. The agent cannot approve the browser consent for the user.
6. A setup diagnostic verifies configuration and connectivity. Then wait for a real
   supported event from this project. A synthetic diagnostic must be labelled and
   excluded from real session/cost counts.
7. The same project page changes from setup to the first session. Show the capture
   start time and any coverage gaps. No separate machine dashboard or account portal
   is required to reach that work.
8. Next time the developer opens their agent in that connected checkout, capture
   resumes automatically. They can bookmark the project URL or ask the agent to
   open Quoli. Repeated prompts must not repeatedly open browser tabs.

Proposed setup prompt, **not a working command or published endpoint today**:

> Connect this repository to Quoli project <workspace/project> using the official
> setup guide. Enable only the agent I am using and only this repository. Show the
> changes, let me approve this project's cloud evidence connection in the browser, verify the
> first recorded event, and return the project dashboard URL. Do not enable global
> recording, upload earlier sessions, or put credentials in tracked files.

A future public setup guide must have a stable official URL, a versioned schema,
minimum-version checks, exact supported commands and troubleshooting. Its project
locator is not an authentication token. Long-lived credentials never enter the
prompt, model-visible setup output, repository config, issue or dashboard URL.
A short-lived connection code must still require authenticated browser approval;
possession of the locator/code alone must not authorize upload.

### Open-source deployment: the same service, self-hosted

An OSS operator runs the complete Quoli service at their own URL and configures the
same agent integration to use that endpoint. The project connection, ingest schema,
source-artifact contract and dashboard are the same. A localhost deployment can be
used for development, but the product architecture does not depend on a special
laptop-only evidence mode or a public web page reaching into the browser's computer.

A self-hosted instance uses its own identity/access configuration. It must not need
a Quoli Cloud account, license-server availability or outbound evidence submission
to Quoli Cloud. Existing local-only installations are a migration concern, not a
second starting path that every new SaaS user must choose between.

### What “always on for this project” means

It means automatic capture when a supported agent works in a connected checkout,
no user-level record-everything integration by default, one known project link,
and visible delivery freshness. It does **not** mean a browser tab must remain open,
that the agent should launch a dashboard on every call, or that a laptop must run a
system-wide service after login. Cloud history is readable after its source is
asleep; fresh capture is possible only while that source can record work.

Offer “open dashboard when this project starts” as an opt-in convenience later,
not a prerequisite or an additional MVP subsystem. Start with an agent open command
and a bookmark. The exact lifecycle/resume behavior must be proven per harness.

## 4. Architecture options and decision

| Option | Strength | Cost or failure | Decision |
| --- | --- | --- | --- |
| Polish the current hosted-local bridge | Smallest code change | Keeps split pairing, local-network permission and laptop availability model | Transitional compatibility only |
| Native project telemetry or remote lifecycle hooks | Can avoid a standalone collector for some harnesses | Coverage, local redaction, offline delivery, trust, latency and source access differ | Required feasibility spike; may simplify a supported profile |
| Thin project adapters + durable local queue + outbound uploader | Reuses current code; consistent policy and offline handling | Still enables local executable integration; needs reliable lifecycle | Recommended initial cross-agent foundation |
| Force every agent through `quoli run <agent>` | Strong process lifecycle and explicit scope | People forget/bypass it; IDE/cloud launches differ; changes their workflow | Optional diagnostic/dev-container path, not primary onboarding |
| Editor extension | Project context, status and panel can be excellent | Excludes terminal/other IDE users; distribution and maintenance | Distribution layer after the core works |
| Desktop application | Can own service lifecycle and local UI | Signing, packaging, updates and another app; still needs adapters | Defer until user evidence supports it |
| GitHub App only | No local capture installation | Sees pushed repository work, not local prompts/tool calls/uncommitted work | Later enrichment, cannot replace capture |
| Cloud agent sandbox only | Runtime is already remote and controllable | Forces users to move their workflow into Quoli | Different product; reject for this increment |
| Generic MCP tools or a skill only | Good setup, queries and agent access | Ordinary tool calls are model-selected, not a complete lifecycle record | Helpful interface, not sufficient capture by itself |
| Commit transcripts/checkpoints into Git | Portable review context | Sensitive evidence enters Git retention/replication; live work waits on commits | Reject as Quoli's default evidence transport |

### Do not miss the native-export opportunity

Current Claude documentation includes OTLP metrics/logs and beta traces, including
opt-in tool details/content with exclusions and truncation. Claude and Codex also
document lifecycle hooks that call MCP tools. These are meaningful alternatives,
not the same thing as asking a model to remember to call a logging tool.

Before building a new collector, compare a native-export profile with the existing
adapter on the acceptance matrix in increment A. Choose the smallest mechanism
that meets Quoli's scope, pre-egress redaction and offline-evidence requirements.
Direct export is not accepted simply because the cloud received one event. Do not
build a second parallel OTLP ingestion stack unless it wins that experiment.

### Recommended first architecture

```mermaid
flowchart LR
  Agent[Supported agent in connected checkout] --> Adapter[Project hook or plugin]
  Adapter --> Policy[Validate project and redact]
  Policy --> Queue[(Redacted local delivery buffer)]
  Queue --> Upload[Short-lived outbound uploader]
  Upload --> Ingest[Authenticated project-bound ingest]
  Ingest --> Store[(Durable project evidence, context and user state)]
  Store --> Views[Derived project/session views]
  Views --> Web[Persistent hosted project dashboard]
```

No inbound cloud-to-laptop channel or remote command execution is required. The
uploader is event-triggered and bounded; an optional project worker may drain while
work continues. It must not require OS login installation. A paused or unconnected
project never reaches the uploader's network path. Reuse `background.ts` and spool logic where
correct, but remove their dependence on global hook installation and a machine-wide
API server. Avoid one permanent daemon per repository.

If a source goes offline and its retry worker exits, queued evidence cannot upload
by itself after the network returns. The next project event, explicit sync/open, or
a still-running bounded worker must trigger delivery. Show pending evidence and
document this guarantee. Do not promise immediate unattended recovery while also
claiming no process remains running.

Start hosted implementation with the existing auth/Postgres foundation for project
control, evidence and user state, plus object storage for project source/context
artifacts included in the connection contract.
Keep one ingest contract and reuse derivation/UI code where its inputs are portable.
Local filesystem/Git-dependent functions need explicit hosted artifacts or unavailable
states; a cloud copy of the current `createApp` cannot read a customer's disk. Do not
add Kafka, a separate analytics database or an LLM summary pipeline before measured
load or a required capability justifies it. Realtime transport is a later choice;
correct authenticated refresh is sufficient for the first vertical slice.

## 5. Project identity and exact scope

Separate these concepts instead of naming all of them “project”:

| Object | Meaning |
| --- | --- |
| Workspace | Hosted collaboration and access boundary |
| Project | Stable user-created product identity, cloud UUID when hosted |
| Checkout binding | Explicit association of a local root with a project and service endpoint |
| Worktree | A distinct checked-out branch/work area, optionally grouped under that project |
| Source installation | Agent/runtime emitting evidence, with revocable project credentials |
| Session | Agent's recorded run, namespaced by source so IDs cannot collide |

Use an opaque stable local binding ID. An absolute path is a machine-local lookup,
not an uploaded identity. A remote URL or folder name can suggest a match, but must
not automatically join private evidence to a workspace. Repositories without remotes
must work. Forks, mirrors, renamed remotes, copied folders and multiple accounts
must not silently merge histories.

New bindings default to **one repository root**. Define root resolution with Git,
canonical filesystem paths, symlinks and platform case rules. Being anywhere under
an allowed directory is insufficient: a nested independent Git repository requires
its own binding. External worktrees require explicit enrollment; a verified worktree
relationship may suggest the existing project but cannot grant upload by itself.
A monorepo is one repository initially; package-scoped capture can wait.

Project-only sessions can still touch outside files through tools or added roots.
Root scoping alone is therefore not a complete content boundary. Exclude external
file content and absolute external paths; mark omitted activity. An opaque command
or output may contain unrelated data, so detailed upload needs a clear disclosure,
exclusions and redaction rather than a promise of perfect isolation.

Recommended configuration boundary:

- Version-controlled project policy, if needed: non-secret project identity hints,
  schema and supported adapter version. A committed file is a recommendation, not
  authorization to capture or upload on every collaborator's machine.
- Untracked local binding: approved root, selected adapter, destination and policy.
- Owner-private runtime storage: evidence, queue, grants and local state, namespaced
  by binding; may share one physical store if authorization remains project-bound.
- Missing, corrupt, stale or unknown project policy: stop capture/upload for that
  binding and explain recovery. Never fall back to record-everything.

## 6. Full project evidence contract

The SaaS stores the project's supported Quoli record. Connection approval covers
ongoing capture, upload and processing under a named workspace/project. It clearly
shows who can read the evidence, exclusions, retention and how to pause or revoke.
A separate upload toggle or summary-only tier is not the new product default.

| Quoli capability | Durable service-side data required |
| --- | --- |
| Session Overview and Activity | Supported recorded prompts/replies, tool inputs/results, failures, timing, subagent relationships, usage rows and capture/omission provenance |
| Changes and review | Recorded edits, revision-bound diffs and changed-file artifacts; review progress and acknowledgements bound to evidence versions |
| Code, routes and database views | Admitted project source snapshots and/or versioned graph facts with source locations, coverage limits and links to the corresponding snapshot |
| Git | Captured commit/ref/branch context, session associations, relevant commit diffs and separately labelled working-tree snapshots |
| Infrastructure | Detected service/config facts and admitted source configuration; recorded local Docker measurements explicitly identified as historical/local |
| Analytics and cost | Durable usage/event inputs, model-price versions and reproducible aggregates; unknown values remain unknown |
| Personal and workspace product state | Session names, saved views/filters/layouts, review state, project settings, account/membership/permission and retention configuration, each at its correct scope |

Browser-only localStorage is insufficient for durable user state in the target
product. Migrate the state users expect to follow their account to authenticated
server storage; temporary UI caches can remain browser-local. Separate mutable
preferences/review actions from the append-only captured event record.

Events and edit hunks do not reproduce the repository. Full Code/Git/Infra capability
therefore requires a **project-context synchronization contract** as well as session
ingest. Capture admitted source/config snapshots or graph facts at identified
revisions, including supported uncommitted context; propagate updates and deletions.
Bound scans to enrolled roots, honor exclusions, deduplicate content and report
omitted/oversized/unsupported files. Content hashes aid deduplication, not tenant
authorization. Avoid a whole-laptop scanner.

The initial review slice can ship before every lens, but that is staged delivery,
not the final SaaS scope. The full-product release gate includes all supported
lenses and analytics using remotely stored evidence, with the capture machine off.
A selected-repository GitHub App can later enrich committed source/PR/CI context;
it cannot supply uncommitted local source. Every view distinguishes its captured
revision from live runtime state. Deployments and provider connections remain
unsupported unless actually integrated, regardless of where the UI is hosted.

Exclude environment files, credential/key material, binaries and unbounded output
from ordinary artifacts. Best-effort redaction is not proof that business-sensitive
content is removed; onboarding must say that prompts, commands, tool results and
project source can contain it. Project root scoping alone cannot prevent an agent
from embedding outside-project information. Omitted evidence remains explicit.

A new connection captures/uploads new evidence from its approved start boundary.
Existing local sessions and old summary-sync consent do not become authorized
backfill. A migration can import selected earlier project history only after a
separate explicit preview/approval. Workspace memberships do not automatically
broadcast project evidence to every team. Runtime credentials remain local or in an
appropriate server secret store; “store all Quoli data” does not mean putting raw
secrets into review payloads.

## 7. Authentication, evidence delivery and trust

Reuse the existing browser approval idea, but audit it before extending it. It is
currently a custom account-link protocol, not a claim of RFC 8628 conformance.
Prefer a maintained auth-provider/device-flow capability when it meets the exact
scoping needs. Document the chosen protocol and threat cases before implementation.

A successful connection issues a revocable **project-bound ingest grant**. A client
must not select a different workspace/project by modifying the event payload.
Derive tenant identity from the verified grant; reject mismatches. Upload-only
credentials must not grant arbitrary reads, billing, membership or remote execution.
Store credentials outside tracked files; keychain or owner-only local storage must
have a documented same-user-process threat model, not a claim that the coding agent
cannot read anything available to its OS account.

The append-only event remains primary. Derived graphs, estimates and explanations
retain their basis and version. Cloud arrival is not proof of authentic authorship
or correctness: a source with an ingest credential can submit fabricated evidence.
Preserve reported origin separately from server authentication and derivation.

Minimum delivery contract:

1. A validated/redacted local record is persisted before successful delivery is
   claimed. Network calls and remote failures never block or direct agent work.
2. Stable event IDs, source/session identity, schema version, original event time
   and server receive time. Keep a local sequence when available; do not invent a
   total order across machines or concurrent hooks.
3. At-least-once bounded batches with idempotent ingest and a durable acknowledgement.
   Retries cannot double-count calls/cost. Ordering gaps and truncated content stay
   visible. “Exactly once” is not a marketing claim.
4. Retries with bounded backoff, queue-size limits, crash recovery, corruption handling
   and schema compatibility. Queue-full/storage failure is a visible capture gap.
5. Revoked/offline grants stop transmission. Keep the delivery queue recoverable. Pending
   evidence is evaluated against current permission and its original consent epoch.
6. Local capture status, last received event and last uploaded event remain distinct.
   An idle session is not automatically “not recording”; a heartbeat alone is not
   proof of full capture. No browser tab is required for ingestion.

Revoke/stop, disconnect, local deletion and hosted deletion have separate meanings.
Cloud deletion must suppress queued re-upload of deleted history. Define tombstones,
retention, derived caches, artifacts, exports and backup expiry before launch. Access
revocation takes effect on reads as well as uploads. A public review link, if added,
is explicit, scoped, revocable and not the project's private URL.

## 8. Agent compatibility and packaging

Build one deterministic helper with thin adapter-specific packaging. A public setup
prompt/skill guides that helper, reads its machine-readable result and explains
remaining user steps. It must never replace deterministic config merging with
free-form model edits.

| Harness | Verified documentation | Planning consequence |
| --- | --- | --- |
| Claude Code | Hooks and plugin installation have repository/local scopes; some event types support HTTP/MCP handlers, with event-specific limits | Prefer per-user-in-repository enablement initially. Verify installed version, event coverage, latency and reload/trust behavior |
| Codex | Trusted-project `.codex/hooks.json`; exact non-managed hook definitions need review; plugins can be configured per repo | Never bypass `/hooks` trust. A changed command may require review again. Web plugin installation does not itself deploy local hook scripts |
| OpenCode | Project plugin discovery/configuration and versioned packages | Reuse the current plugin after testing supported version. Fail with actionable compatibility information on contract drift |
| Pi | Project `.pi/extensions/` and reloadable extensions | Reuse the current adapter; test against the current upstream package identity/API before distributing |

Start delivery with one measured Claude Code vertical slice, followed by Codex,
then OpenCode and Pi. This is rollout order, not a decision to remove existing
support. Publish tested harness versions and a coverage table (prompts, replies,
commands, failures, usage, subagents, external tools). Unsupported values stay null.

Installation must be pinned/reproducible, preserve other hooks and policy, and be
idempotent. Removing Quoli removes only owned entries. Partial installation needs
rollback/retry. Do not request broad permission bypasses, root access, shell-profile
changes, all-agent setup or OS login startup as a normal project-connection step.
A published npm package or verifiable release is preferable to an opaque mutable
tarball URL. Auto-updates must not silently expand capture or cloud consent.

## 9. One dashboard and truthful status

Proposed hosted route: `app.quoli.cc/<workspace>/<project>` with durable IDs behind
human-readable slugs. A self-hosted instance serves the same route structure on its
own origin. These are proposed routes, not claims about today's router.

Project workspace: **Overview, Sessions, Changes/Review, Code, Git, Infrastructure**
using the existing V2 components where appropriate. Account, project permissions,
connections, data policy and billing live in the same shell. The workspace switcher
is secondary to the current project. Sessions keep Overview/Changes/Activity.
Do not build a second unrelated “cloud dashboard.”

Every project should answer at a glance:

- Which project and source am I looking at?
- Is the agent integration configured, awaiting approval, verified or reporting a gap?
- When was evidence last received, and is anything waiting to upload?
- Which service stores this project, what is synchronized, and who can read it?
- What needs review, and what have I personally finished?

Useful first-run states are `not connected`, `awaiting local approval`, `awaiting
agent trust/reload`, `waiting for first event`, `receiving`, `upload delayed`,
`paused`, `revoked`, and `unsupported version`. These are setup/capture states,
not replacements for session live/ended states. Errors must identify the failed
step and an in-place recovery action. A green “installed” badge is insufficient.

## 10. Open source and SaaS business hypothesis

Keep the existing MIT license. Research supports commercial hosting of open-source
software; it does not prove Quoli has willingness to pay. No license change is
needed to test this model. Do not add a non-commercial restriction and continue
calling that edition open source. See the OSI and vendor sources in the ledger.

| Product | Complete user value | Commercial boundary |
| --- | --- | --- |
| Complete OSS service | Full capture/ingest/dashboard, source context, maps, review, analytics and data controls on the operator's infrastructure | No Quoli Cloud account or artificial evidence lock-in; deployment support limits are explicit |
| Quoli Cloud | Managed durable history, multi-device access, collaboration, operated storage/retention and reliable updates | Charge for managed service and useful shared workflow |
| Later enterprise | Procurement, support, managed deployment and governance requirements | Only add when customers demonstrate demand; decide license boundaries separately |

Recommend one open codebase for the project collector and complete service.
Staged delivery is allowed; a permanently reduced hosted product is not the target.
Monetize operation and collaboration instead of engineering artificial feature gaps. Existing contributors, license obligations and trademark policy need
review before any future open-core change; no relicensing is proposed here.

Do not paywall basic isolation, deletion, secret redaction, data export or the
ability to revoke a compromised credential. Publish limitations and upgrade paths.
Self-hosting maturity is a separate promise: a local SQLite tool does not imply a
production multi-tenant deployment, backups or operational support.

Start by testing a workspace subscription with a generous included allowance of
active project sources and retained storage. Keep read-only reviewers easy to invite.
Use measured stored bytes/retention to bound infrastructure cost; do not charge a
percentage of estimated model spend. Whether active contributors or project volume
best predicts value is an interview/usage question. Exact prices, free quotas and
enterprise tiers remain unselected.

Measure unit economics with synthetic workloads before promising unlimited history:
`monthly cost = event storage + artifacts + database/indexes + transfer + backups +
workers + monitoring + support`. For scale intuition only, not a measured workload:
500 events/session × 4 KB/event = about 2 MB/session before indexes, compression,
artifacts and backups; 100 such sessions/day is about 6 GB/month of event bodies.
Repeated tool output or source snapshots can dominate. Pricing needs real payload
percentiles and retention behavior, not token counts alone.

## 11. Bounded implementation sequence

These are **draft M-sized increments**. Select/create concrete GitHub issues only
when implementation scope is approved. Split an increment further if its spike
shows it cannot be demonstrated and validated independently. Do not open a giant
“rewrite SaaS” implementation issue.

### A. Prove the smallest project capture mechanism — Phase 3

**Value:** know which mechanism can deliver the promised experience before committing
to infrastructure. Compare existing repository-local adapters/event-triggered worker
with Claude native export and a lifecycle MCP/HTTP path.

**Acceptance:** a published capability/failure matrix covers project isolation,
first-event startup, usage, failures, subagents, local redaction, offline recovery,
trust, reload and hook latency. Pick one baseline with reasons. No private uploads.

**Test/privacy:** scratch repositories and synthetic envelopes; supported installed
versions must be observed where available. Label real paid-agent/manual checks that
remain unperformed. Prove an unrelated repository emits/persists/uploads nothing.
**Non-goals:** production OTLP stack, all-agent parity, billing.
**Dependencies:** approval of this direction; existing adapters.

### B. Deliver deterministic project-scoped capture setup — Phase 1.5/3

**Value:** one setup action in an existing agent prepares exactly this repository
for the full service, with an inspectable and reversible integration.

**Acceptance:** deterministic setup/doctor/open/remove, selected-agent local config,
project-only default, first-event diagnostic, no login item/global hooks, and a
structured result for the hosted connection flow. Missing/corrupt policy fails closed.
Other hooks survive. A synthetic sink can verify the adapter before cloud ingest.

**Test/privacy:** temporary home/config, two repos, nested repo, symlink, worktree,
spaces/case differences, install retry/rollback and uninstall. Keep synthetic demo.
**Non-goals:** a separate local dashboard product, editor/desktop distribution.
**Dependencies:** A. Reuse local spool and review engine.

### C. Add hosted projects and scoped connection grants — Phase 5

**Value:** a person approves exactly one checkout, destination and policy.

**Acceptance:** project identity independent of paths; one shell for project and
account; expiring browser approval; write-only project grant; revocation and the full project
evidence disclosure; a second tenant cannot read, bind or ingest into the first.

**Test/privacy:** cross-tenant and expired/replayed/wrong-project grant tests,
account switching, cancel-without-capture and public-code phishing cases. No implicit
inheritance from current summary sync.
**Non-goals:** detailed ingest, billing, provider connectors.
**Dependencies:** B and existing auth/link schema review.

### D. Deliver durable project ingest and offline delivery — Phase 5

**Value:** approved work reaches the project even when the browser is closed.

**Acceptance:** normalized/redacted append-only envelopes, idempotency, consent
boundary, bounded durable outbox, acknowledgements, retries, schema negotiation,
backpressure and visible gaps. Record a batch offline, restart, upload once without
count duplication. Revocation stops upload and does not block the coding agent
or discard queued evidence without an explicit data-lifecycle decision.

**Test/privacy:** duplicate/reordered/missing/malformed/oversized events, storage full,
crash during acknowledgement, revoked policy with pending data, and unrelated-root
fixtures. Tenant authorization is enforced server-side.
**Non-goals:** arbitrary filesystem upload, auto historical backfill. Project source
context synchronization is a required following increment, not permanently excluded.
**Dependencies:** C; implement the mechanism chosen in A.

### E. Deliver hosted review, then full project context — Phase 1.5/2/5

**Value:** open the persistent project URL from another browser while the recording
machine is offline and inspect approved uploaded work.

**Acceptance:** existing session Overview, Changes and Activity read hosted evidence;
artifacts show captured revision/coverage; unavailable source stays explicit; review
progress has a finish/undo/reopen contract. Source content is treated as untrusted
text. Project history never depends on a browser-to-localhost request.

**Test/privacy:** synthetic two-user authorization, second-browser/offline-source
walkthrough, data omission, partial upload, stale fetch, new evidence after review,
and desktop/narrow/keyboard/axe. No correctness or exclusive-authorship claim.
**Non-goals for this first slice:** public links and GitHub App. Full lens parity
is required by E2 before claiming the complete SaaS product.
**Dependencies:** D; reconcile #125–#130 and pending #131 before duplicating work.

### E2. Deliver cloud source/context and full lens parity — Phase 2/5

**Value:** all supported Quoli project views work from another device with the
capture machine offline. This is required product scope, not an optional expansion.

**Acceptance:** synchronize admitted source/config snapshots and/or indexed facts,
Git/ref/diff context and recorded infrastructure observations at identified revisions.
Code/Routes/Database, Git, Infrastructure and Analytics read stored service data.
Session names, review progress, layouts and expected account/project settings persist
across browsers. No normal view silently falls back to laptop APIs. Exclusions,
unsupported inputs, freshness and missing revisions stay visible.

**Test/privacy:** a synthetic source update, rename, deletion, branch/worktree change
and uncommitted edit remain inspectable after the source stops. Verify tenant
isolation for blobs/facts, secrets/excluded-file omission, revision consistency,
retention/deletion and cross-browser state. Measure scan/upload/storage costs.
**Non-goals:** unlimited file sizes, unsupported languages or invented live deployment
state. Split source/Git/Infra/state into bounded M issues before implementation.
**Dependencies:** D/E; this milestone is a group of M increments, not a single M task.

### F. Complete multi-agent and source lifecycle — Phase 3/5

**Value:** another supported harness, worktree or authorized contributor joins the
same project without widening scope or creating duplicate sessions.

**Acceptance:** Codex then OpenCode/Pi tested profiles, source-namespaced session IDs,
explicit worktree enrollment, move/reclone/account-switch recovery, config ownership,
selected-team membership and per-project pause/disconnect.

**Test/privacy:** synthetic adapters plus observed supported-version smoke checks;
same session ID from two sources, renamed/forked repos, removed collaborator, and
worktree outside root. Document harness gaps rather than inventing parity.
**Non-goals:** automatic installation for every collaborator or machine-wide scanning.
**Dependencies:** E; coordinate context contracts with E2 and split by adapter if
M scope is exceeded.

### G. Migrate existing installations safely — Phase 1.5/5

**Value:** existing users can adopt project bindings without losing history or
unexpectedly sharing it.

**Acceptance:** inventory legacy integrations; preview chosen projects; explicit
migration to project bindings; no automatic detail backfill; preserve histories,
legacy URLs and unrelated hooks; local and hosted deletion cannot re-upload data.
Provide a local evidence export before migration; cloud import/backfill is separate.

**Test/privacy:** throwaway legacy fixtures, rollback, pending uploads at deletion,
upgrade/downgrade compatibility and an explicitly configured self-hosted endpoint. Keep
old paths during the transition; remove only after rollout evidence supports it.
**Non-goals:** migrating private customer data during development, all-cloud HA promise.
**Dependencies:** E/F; use synthetic legacy fixtures, not real stores.

### H. Publish a minimal self-host contract — Phase 5

**Value:** OSS users can operate a project service with clear expectations.

**Acceptance:** document and test one deployment shape with versioned artifacts,
authentication, project isolation, migrations, backup/restore, retention, export and
upgrade/rollback. State capacity/support limits. A restored instance reproduces a
synthetic project without weakening authorization.

**Test/privacy:** disposable deployment and stores; restore and cross-tenant tests;
no vendor credentials embedded in images or an obligation to contact Quoli Cloud.
**Non-goals:** Kubernetes matrix, enterprise support or high-availability promises.
**Dependencies:** E/E2, stable event/context schemas and lifecycle rules in G.

### I. Pilot and validate the commercial model — Phase 1.5/5

**Value:** demonstrate activation, recurring review value and willingness to pay
before adding a full billing system.

**Acceptance:** at least five unfamiliar developers complete the chosen setup/review
journey; document wrong turns and assistance. Measure repeat project usage and
concrete review decisions. Present a paid managed-service offer and record actual
commitment, not positive opinions alone. No claim of statistically proven demand.

**Test/privacy:** participants use disposable repos first; consent before any real
cloud project. Product telemetry is explicit and excludes prompts/code/commands.
Measure cost with synthetic load and defined retention. Real OS/browser/agent tests
remain visible gates. Existing free-tier hosting terms and commercial deployment
requirements must be verified before charging.
**Non-goals:** feature expansion to manufacture conversion or unproven price tiers.
**Dependencies:** E can validate an early review slice with honest scope; a full
product pilot requires E2. Broader rollout depends on G, and
public supported self-hosting depends on H.

## 12. Migration and rollout rules

Do not delete existing working capability to make a cleaner architecture diagram.
New project connections use the new model; existing installations receive an explicit
migration preview. Explain whether an old installation records every repository,
which global hooks it owns, and which selected bindings replace it. Disable a legacy
integration only after its replacement is verified; deduplicate overlapping capture.
Preserve local history and never change its recorded provenance.

Existing account/team summary sync stays as a legacy summary feature until a person
selects project/workspace destinations. Membership in several old teams is not
permission to broadcast detailed evidence to them. A new grant does not inherit the
old sync key's scope. Do not upload even “just a sample” of real captured history to
test the migration.

Publish an immutable version for each rollout, compatibility expectations and rollback
instructions. The current hosted build/package is labelled 0.3.10; replacing code
under the same version is not a dependable update plan for cached installers.
Do not make a Quoli Cloud license check necessary to run the self-hosted OSS service.

## 13. Success criteria and unresolved decisions

Proposed product targets to test, **not measured results**:

- A first-time developer reaches a verified real event and knows the project link
  within five minutes, excluding account/harness approval delays that are measured
  separately. Track the entire journey too; do not hide those delays in reporting.
- They can name the selected project, what is captured and who can see it without docs.
- Reopening that agent in the checkout resumes capture without another install prompt.
- An unrelated repo and nested independent repo produce zero persisted/uploaded events.
- Cloud users can use every supported Quoli view and their saved product state
  with the source offline. Self-hosted users get the same capability from their
  own service without a Quoli Cloud account.
- Reconnect/retry never duplicates evidence/cost; paused/revoked/deleted evidence
  does not leak through the outbox.
- Users can finish a review, return later, and identify newly changed evidence.
- Pilot users return for a second real task and can describe a decision Quoli helped.

Decided direction and remaining implementation/business questions:

1. Full project evidence and functionality in SaaS is **decided by the owner**.
   Summary-only and laptop-dependent detail are not the target architecture.
2. Define the bounded project source/context contract and its revision model. This
   is an implementation question, not whether to support Code/Git/Infra remotely.
3. Does native export satisfy enough of Quoli's contract to eliminate the helper
   for one profile? Increment A decides with runtime evidence.
4. What is the minimum genuinely supported self-hosting promise at launch?
5. Does willingness to pay track active contributors, projects or retained evidence?
6. What pilot cohort and agent/OS combination should receive the first vertical slice?

Owner direction: new SaaS project connection includes informed consent to store
the complete supported project record in that service. Existing local histories
and old summary grants remain unchanged until explicitly migrated. This plan update
is not an action that enables capture or uploads data.

## 14. What to avoid

Do not make “install our agent” the product: integrate with the agent the person
already uses. Do not require a new IDE, Git forge, desktop app, always-on laptop
server, global recording, all-agent setup or a team invitation to get first value.
Do not make a remote MCP connection look like full passive observation. Do not
replace explicit consent with a vague “connect” button. Do not promise complete
capture, hidden reasoning, exact ownership, safe code or deployed correctness.

The next action is to approve the bounded capture feasibility and project-connection
implementation scope in A/B/C; the cloud-first product boundary is already decided.
No implementation should begin by rebuilding the dashboard or launching billing.

## 15. Proposed hosting: Vercel plus Supabase

Owner hosting preference: Vercel, with Supabase or a similar managed backend.
Assessment checked 2026-12-07: **a reasonable initial stack**, not a benchmarked
capacity guarantee. The current repository already uses Supabase for accounts/team
summaries and Vercel for public hosting. Expand that foundation rather than migrate
frameworks or providers to make the first cloud project work.

| Component | Initial location | Responsibility |
| --- | --- | --- |
| App and website | Vercel | Existing React frontend, project/account shell and deployments |
| Project API/ingest | Vercel Node functions | Validate grants, accept bounded event batches, return queries and authorize artifact transfers |
| Identity and structured records | Supabase Auth + Postgres | Users, projects/memberships, events, usage, derived summaries, settings and evidence-bound review state |
| Larger evidence/context | Private Supabase Storage | Versioned source/config/diff/output artifacts; metadata and authorization references in Postgres |
| Durable jobs | Supabase Queues | Persist derivation/index/cleanup jobs; a consumer must actually claim, execute and acknowledge them |
| Background execution | Initially bounded Vercel Node jobs | Process small jobs from the queue; add a dedicated Node worker only if measured indexing/latency needs it |
| Dashboard updates | Initially authenticated refresh, then Supabase Realtime if needed | Notify a project that data changed; fetch durable records rather than broadcast full outputs |

One production application and a shared tenant-aware database are sufficient to
start. A Quoli customer project is a database object, not a separate Vercel deployment
or Supabase instance. Separate staging/production infrastructure and operational
costs still need budgeting. Put compute near the database and use a supported pooled
connection mode or Data API; request concurrency must not open unlimited DB sessions.

Suggested ingestion path: collector submits small batches to the authenticated API;
the service durably commits evidence and needed job records before acknowledging.
Large approved artifacts upload directly to private Storage using short-lived,
server-authorized upload capabilities. Keep pending/complete artifact state and
verify size/type/project ownership; a successful byte upload alone does not admit
an artifact into a project. Retry and orphan cleanup must not create public access.

The current Vercel request limit is 4.5 MB by default, with an opt-in larger-body
beta. Design small batches/direct storage uploads instead of depending on a beta
limit. Functions remain bounded executions; neither `waitUntil` nor a queue alone
provides unlimited durable execution. Queue consumers need retries and idempotency.
Do not claim application-level exactly-once processing from a queue visibility window.

Supabase Edge Functions currently document 256 MB memory and 2 seconds CPU per
worker, with separate wall-clock limits. They are not the default home for Quoli's
CPU-bound TypeScript/tree-sitter code graph. Benchmark the existing Node/WASM engine
against representative snapshots in Vercel Node before committing to serverless-only
indexing. If necessary, add one portable worker process/container using the same
queue and storage; keep the web/API/database stack. A locally produced graph can
bootstrap capture, but should retain its source/version provenance and cannot be a
secret laptop dependency for historical cloud views.

Do not rely on outdated claims that Vercel cannot serve WebSockets: official current
changelog says support is generally available. That does not make a custom socket
service necessary; authenticated refresh is simpler for the first slice. Supabase
Realtime limits and fan-out must be measured before streaming every tool event.

At checked list pricing, Vercel Pro starts at $20/month and Supabase Pro at
$25/month. A **rough starting subscription floor is about $45/month** for one Vercel
developer seat and one baseline Supabase production project, before usage, added
compute/projects/seats, email, backup options, monitoring, tax and other services.
This is not a forecast or a cap. Recheck prices at purchase. Commercial Vercel use
should not be budgeted on Hobby; its terms restrict that plan to personal or
non-commercial use. Supabase Free can pause after inactivity and is not the proposed
production availability baseline.

Big cost drivers are retained event/output volume, repeated source snapshots,
indexes, artifact egress and indexing CPU. Batch writes, deduplicate within the
project security boundary, scan changes incrementally, paginate reads and define
retention before launch. Measure database, object-storage, queue-age, failed-upload
and processing-latency metrics. Logs must not copy raw prompts/code/credentials.

A full SaaS also adds operational responsibilities: tested project isolation on
records and blobs, rate limits/abuse controls, backups and restore, deletion across
artifacts/derived state, and a compatible upgrade/export path. Supabase row-level
security helps enforce access; privileged server credentials can bypass it, so the
API must independently bind each operation to the verified project grant. Reuse
existing security conventions; don't treat adding Auth as completing authorization.

No Redis, Kafka, Kubernetes, search cluster, vector database or AI-summary service is
required by the initial architecture. Add infrastructure only after a measured
workload or a required user capability justifies it. Keep the service/worker code
portable so self-hosting is a real option rather than a Vercel-only promise.

Sources and current-limit caveats: [research ledger S21–S25](research/project-first-saas.md#s21-vercel-functions-fit-the-webapi-path-with-bounded-work).

## 16. Cortad comparison: simplify setup without reducing hosted scope

The [Cortad case study](research/cortad-case-study.md) inspects its public docs and
two published client generations. The reusable pattern is hosted account/project
first, one instruction to the existing agent, project-bound local setup, and
visible progress in the cloud. Its older runner polls the service over outbound
HTTP; its newer published package uses explicit describe/send/verify steps and an
application runtime. Documentation still pins the older version, so those paths
must not be presented as one verified live workflow.

Cortad evaluates AI applications; Quoli records coding-agent work. Reuse the
onboarding concept, not its app instrumentation or restricted-licence code. Native
capture hooks remain necessary; an MCP tool can query Quoli without proving it
captured the agent's activity.

The full SaaS direction does not require moving every computation to the cloud.
Before rebuilding indexing, benchmark retaining existing project-local derivation
and sending revision-bound source/facts/graphs to durable cloud storage. The cloud
must retain sufficient context for all lenses to work without that laptop. Keep
the durable offline outbox; bounded in-memory telemetry that can drop records is
insufficient for Quoli's primary evidence history.

Add observable onboarding gates: credential exchanged, integration verified,
supported evidence received, context indexed, project ready. A successful command
or synthetic sample alone does not establish real capture. These are proposed
implementation criteria, not shipped behavior. Cortad's backend vendor and its
actual signed-in activation success remain unverified.
