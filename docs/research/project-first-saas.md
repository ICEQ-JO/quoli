# Research ledger: project-first Quoli and SaaS

Checked: 2026-12-07. Research issue: [#134](https://github.com/ICEQ-JO/quoli/issues/134).
Decision proposal and implementation sequence: [project-first plan](../project-first-saas-plan.md).
Baseline: Quoli `main` at `72d5d0d`.

## Owner decision after the initial research

The owner clarified that the SaaS must store the complete supported Quoli project
record and power all of its functionality. This supersedes the initial recommendation
to lead with a local product and optional detailed sync. The service is the durable
project home; local integration is collection and offline delivery. Open source
means the complete service can also be self-hosted. New project connection includes
an explicit full-evidence storage disclosure; legacy local history/summary grants
are not silently migrated. Vendor/source facts below remain unchanged.

## Method and confidence

Read current Quoli onboarding, scope, connection, background, auth/pairing, upload,
UI routing and team-service source. Opened official agent/browser/protocol/product
documentation rather than treating search snippets as contracts. Compared direct
competitors and adjacent developer onboarding/business patterns. No paid agent
runtime, third-party integration installation, private session store, account write,
cloud deployment, billing change or customer interview was used for this research.

Labels:

- **Verified source fact:** visible in the inspected Quoli source or fetched primary
  documentation. Vendor documentation establishes a documented capability, not that
  Quoli tested it or that every installed client supports it.
- **Inference:** our consequence or architectural interpretation of those facts.
- **Proposal:** a future Quoli choice requiring implementation and validation.
- **Unknown:** evidence this research did not establish.

This is a bounded research exercise, not a market census or a validated business
case. No vendor adoption, conversion, revenue or performance claim is inferred from
its documentation. Sources change; recheck contracts against installed versions
before coding. No third-party setup commands were executed.

## A. Findings from Quoli itself

| ID | Verified source fact | Inference for the proposed product |
| --- | --- | --- |
| Q1 | [`onboard.ts`](../../server/onboard.ts) defaults to the current repository inside Git, and all projects outside Git | “Only this project” partly exists, but is not an invariant or a clear durable binding |
| Q2 | [`scope.ts`](../../server/scope.ts) has machine-home `only`/`ignore` lists; absence or parse failure yields unrestricted scope | New project mode should fail closed. Invalid policy must not silently widen capture |
| Q3 | [`setup.ts`](../../server/setup.ts) installs globally, while [`connect.ts`](../../server/connect.ts) supports local agent configuration | Existing local adapters are the shortest path; another global installer would preserve the confusion |
| Q4 | [`autostart.ts`](../../server/autostart.ts) owns login startup; [`background.ts`](../../server/background.ts) owns event-driven sync | Capture need not require login startup. Background upload lifecycle still needs explicit offline/retry guarantees |
| Q5 | [`host.ts`](../../web/src/host.ts), [`LocalGate.tsx`](../../web/src/components/LocalGate.tsx), [`token.ts`](../../server/token.ts) implement hosted UI → paired loopback API | A public URL currently does not imply remotely stored/available project evidence |
| Q6 | [`link.ts`](../../server/link.ts) implements custom account approval and enables sync; [`sync.ts`](../../server/sync.ts) uploads summary allow-listed fields | Account approval machinery is reusable, but detailed project grants need new policy and authorization |
| Q7 | [`teams.md`](../teams.md) documents that a sync key sends to every team the member belongs to | Summary-team behavior cannot be inherited by detailed evidence sharing |
| Q8 | [`db.ts`](../../server/db.ts) derives project identity from local roots; [`app.ts`](../../server/app.ts) groups recognized worktrees | Cloud identity must be independent of local paths and must not auto-enroll related worktrees |
| Q9 | [`hook.mjs`](../../server/hook.mjs) redacts queued text and can start short-lived sync; per-repository integration has different offline behavior | Reuse carefully; prove offline behavior for the new project-only path instead of assuming global-install guarantees carry over |
| Q10 | [`review.ts`](../../server/review.ts) reads Git/source from local disk; code and infrastructure also use local repository files | Uploading agent events does not make every existing lens work remotely |
| Q11 | [`LICENSE`](../../LICENSE) is MIT; existing auth/team service and schemas are in this repository | No license change is needed to investigate paid hosting; OSS self-host support is still an operational promise to define |

Current rollout review also found incomplete personal review closure, path-only
review marks, stale-evidence handling, bounded session retrieval and unproven
first-time-human activation. These must not disappear behind a SaaS migration.
Relevant tracking: [#125](https://github.com/ICEQ-JO/quoli/issues/125),
[#126](https://github.com/ICEQ-JO/quoli/issues/126),
[#127](https://github.com/ICEQ-JO/quoli/issues/127),
[#128](https://github.com/ICEQ-JO/quoli/issues/128),
[#129](https://github.com/ICEQ-JO/quoli/issues/129),
[#130](https://github.com/ICEQ-JO/quoli/issues/130).

## B. Primary-source ledger

### S1. Sentry: a prompt can be the front door

Source: [Sentry CLI init](https://cli.sentry.dev/commands/init/).

**Verified:** Sentry documents asking a coding agent to run `sentry init`, which
prints an installation guide without itself changing files. It also publishes a
setup-guide URL that the user can give an agent before the CLI is installed.

**Inference:** agent-assisted onboarding is an established practical pattern. Quoli
can provide one human action while still using deterministic local installation.
**Do not copy:** an unconstrained prompt that gives the model authority to improvise
credentials, scope or executable configuration.

### S2. Sentry: make agent execution deterministic

Source: [Sentry wizard](https://cli.sentry.dev/commands/wizard/).

**Verified:** its wizard supports project/integration arguments and explicit flags.
An unanswered required question with closed input fails instead of silently succeeding.
Local Spotlight setup is also documented.

**Inference:** Quoli needs a machine-readable setup contract and explicit unresolved
steps, not interactive questions that hang or silently choose cloud/global defaults
inside an agent tool call. A nonzero exit and a useful recovery message beat a false
“connected” state.

### S3. Langfuse: project opt-in and agent-assisted tracing

Source: [Claude Code integration](https://langfuse.com/integrations/developer-tools/claude-code).

**Verified:** Langfuse documents a plugin installation, an agent-assisted manual setup
path, hooks/transcript-based capture, and project-level opt-in. Its plugin path has
runtime/dependency and credential requirements.

**Inference:** “give this prompt to your agent” does not eliminate installation,
credentials or instrumentation. It does reduce coordination if the product verifies
completion. Quoli should compete on project review context and reliable consent,
not merely a tracing setup prompt.

### S4. Entire: connect the repository and demonstrate the first artifact

Sources: [CLI](https://entire.com/features/cli),
[official introduction](https://docs.entire.com/).

**Verified:** Entire documents installing its CLI, enabling it in a Git repository,
and capturing session context linked to checkpoints/commits. Its current documented
product also includes code hosting and broader collaboration/memory features.

**Inference:** repository activation and a recognizable first artifact form a clearer
onboarding story than “a service is installed.” Quoli can verify the first project
event without requiring a commit. Copying a forge/memory platform would expand scope
far beyond the user's onboarding problem.

**Unknown:** this research did not verify Entire's internal storage implementation,
license coverage or current complete cross-agent parity. Do not attribute an internal
Git-branch transport to it based only on its product copy.

### S5. WakaTime: event-driven capture with offline buffering

Sources: [plugin developer documentation](https://wakatime.com/developers#plugins),
[offline FAQ](https://wakatime.com/faq#offline).

**Verified:** WakaTime documents editor plugins/CLI heartbeats and offline support
for plugins using its CLI.

**Inference:** the agent/editor can own capture lifecycle while a short-lived helper
handles delivery; a permanently running dashboard server need not be the collector.
Quoli already uses this idea. Heartbeats are a lighter problem than rich agent
history, so storage, privacy and delivery guarantees still require separate proof.

### S6. Claude Code: repository enablement is supported

Source: [Install and manage plugins](https://code.claude.com/docs/en/plugins/install).

**Verified:** Claude distinguishes user, project and local installation scopes.
Local enablement is for the person in that repository. Committed project enablement
does not itself download the plugin on each collaborator's machine.

**Inference:** use per-person/per-repository activation first. A checked-in config
can recommend Quoli but cannot stand in for another person's install and consent.
Version and surface-specific reload behavior must be measured during the spike.

### S7. Claude Code: lifecycle hooks offer multiple transports

Source: [Hooks reference](https://code.claude.com/docs/en/hooks).

**Verified:** command, HTTP and MCP-tool hooks have event-specific support. HTTP
hooks POST event input; MCP-tool hooks invoke configured server tools. SessionStart
has different handler support from general tool events. Transcript writes can lag
hook execution.

**Inference:** direct cloud hooks deserve comparison, but cannot be assumed to cover
startup, local transcript enrichment, pre-egress redaction and offline recovery.
Remote observation on a blocking lifecycle path must not stall normal agent work.

### S8. Claude Code: native OTLP is now a serious candidate

Source: [Monitoring](https://code.claude.com/docs/en/monitoring-usage).

**Verified:** official documentation includes metrics/logs and beta traces, with
opt-in tool argument/content fields, event exclusions and truncation.

**Inference:** evaluate a native-export profile before creating a new collector.
Do not assume all Quoli review evidence is available or adequately redacted just
because spans arrive. Policy, loss behavior and exact tool/failure coverage are
runtime spike questions. No claim of full parity was established here.

### S9. Codex: project hooks require real user trust

Source: [official Hooks documentation](https://learn.chatgpt.com/docs/hooks).

**Verified:** Codex documents trusted-project `.codex/hooks.json`, exact-definition
review for non-managed hooks, `/hooks`, model-request hooks, and MCP-tool handlers.

**Inference:** agent setup cannot legitimately bypass approval. Installation, trust
and first received event are separate states. Changing a hook command may require
another review; predictable versioning matters for adoption.

### S10. OpenAI plugins: distribution does not deploy arbitrary local hooks

Sources: [plugin packaging](https://developers.openai.com/plugins/build/plugins),
[Claude-plugin submission guidance](https://developers.openai.com/plugins/guides/submit-claude-plugin).

**Verified:** repo plugin settings are documented. Local hook scripts must exist in
the execution environment and require trust. The public directory submission path
has additional restrictions for lifecycle-hook-dependent packages.

**Inference:** a marketplace listing can be distribution, not a universal zero-install
capture promise. A generic remote Quoli MCP connection is not sufficient evidence
that local capture is running. Review exact submission/surface rules before planning
marketplace-led acquisition.

### S11. OpenCode: project plugins and versioned packages

Sources: [Plugins](https://opencode.ai/docs/plugins/),
[Config](https://opencode.ai/docs/config/).

**Verified:** OpenCode documents project configuration, versioned plugin packages,
local directories and `.opencode/plugins/` discovery. Local package entry requirements
and current APIs differ by form/version.

**Inference:** reuse a thin adapter and test the installed version. Do not generate
one global configuration that assumes all OpenCode releases use identical shapes.
A documented plugin path is not proof that Quoli's existing plugin still works on
an untested newer release.

### S12. Pi: project extensions are executable integrations

Source: [upstream extensions documentation](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md)
([fetched raw text](https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/extensions.md)).

**Verified:** upstream documents `.pi/extensions/`, lifecycle/tool events and `/reload`.
Extensions execute with the agent process's OS permissions. The former upstream
repository URL redirects to `earendil-works/pi`.

**Inference:** a project extension fits the desired scope; its origin/version and
removal behavior are trust-critical. Verify upstream package/API identity before
shipping an adapter update. Nothing here authorizes changing the user's Pi install.

### S13. Browser loopback access is an independent permission boundary

Source: [Chrome Local Network Access guidance](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access).

**Verified:** Chrome documents permission gates for public-origin access to local
and loopback resources, with secure-context and user-interaction requirements.

**Inference:** Quoli's current web-to-local architecture has unavoidable browser
connection states in addition to agent setup. A locally served UI or outbound-to-cloud
ingestion removes that bridge from its respective normal path. This does not prove
behavior in Safari/Firefox/Brave or every managed browser.

### S14. Ordinary MCP tools are not a passive event bus

Source: [MCP tools specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools).

**Verified:** MCP tools expose named operations and are normally model-controlled.

**Inference:** asking a model to call Quoli after each action is incomplete capture.
A skill teaches workflow; an actual harness lifecycle hook can call an MCP tool
reliably at supported events. Distinguish those mechanisms in product language.

### S15. Remote MCP has its own auth contract

Source: [MCP authorization specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).

**Verified:** the HTTP transport authorization specification defines protected-resource
and token-handling requirements; stdio uses a different credential model.

**Inference:** do not pass a local machine-pairing token through a remote MCP server
or treat all credential types as interchangeable. A future query MCP integration
needs user/project read permissions separate from ingest grants.

### S16. Browser/device approval has an established protocol model

Source: [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628).

**Verified:** device authorization separates the user-facing approval from a client's
credential exchange, with expiry, polling and security considerations.

**Inference:** Quoli can hide credential handling from the setup prompt using browser
approval. Existing `link.ts` is a custom protocol; matching the general UX does not
establish compliance. Project/tenant binding, phishing resistance and single-use
collection must be explicitly tested whichever implementation is chosen.

### S17. A selected-repository GitHub App can enrich committed evidence

Sources: [installation repository selection](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party),
[installation access tokens](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).

**Verified:** installation grants repository access; installation tokens can be
narrowed and are short-lived. Installation and user authorization are distinct.

**Inference:** selected-repository read access is an appropriate later source/PR/CI
enrichment path. It cannot observe local prompts, tool calls or uncommitted source.
Do not make this permission request a prerequisite to the first local session.

### S18. Open-source software can support a paid hosted product

Source: [Open Source Initiative FAQ](https://opensource.org/faq),
plus Quoli's existing MIT LICENSE.

**Verified:** the OSI explains that open-source software permits commercial use.
Quoli already grants MIT rights.

**Inference:** the business question is what customers pay to have operated or
collaborate on, not how to prevent use of the local code. No new licensing restriction
is proposed. A future license/trademark or enterprise-code boundary needs its own
review; this research is not a comprehensive legal assessment.

### S19. Langfuse: sell the managed service

Sources: [monetization handbook](https://langfuse.com/handbook/chapters/monetization),
[open-source handbook](https://langfuse.com/handbook/chapters/open-source).

**Verified:** Langfuse describes managed Cloud as a revenue source, a self-hostable
open core, and separately licensed enterprise modules.

**Inference:** reliable operation, storage and access are real commercial boundaries.
Quoli need not copy its exact license split or pricing unit. Keeping a useful free
product while testing paid operation is a coherent starting hypothesis, not evidence
that Quoli will convert at Langfuse's scale.

### S20. PostHog: source availability is not a support promise

Source: [PostHog self-hosting documentation](https://posthog.com/docs/self-host).

**Verified:** PostHog documents free self-hosting but explicitly limits its support
and operational guarantees, recommending Cloud for managed operation.

**Inference:** distinguish “the code is open” from “we support this deployment.”
Quoli should state a small, tested self-host contract rather than promising production
operations because a developer can run the local app.

## C. Cross-source conclusions

1. **A prompt is credible onboarding.** Sentry and Langfuse publish that pattern.
   The prompt should delegate mechanics to tested software and leave consequential
   identity/data consent with the user.
2. **Project activation is the correct primary boundary.** Agent configuration
   supports it. Repository identity, source credentials and user consent must agree.
3. **Do not equate project cwd with a perfect privacy boundary.** Agent tools can
   access other roots, and commands/output may embed unrelated information. Captured
   content policy needs separate handling.
4. **There are viable alternatives to another permanent service.** Project hooks,
   plugin events, short-lived upload and native telemetry deserve direct comparison.
5. **An always-available hosted dashboard requires remote evidence.** Summary-only
   sync cannot power remote detailed review; events alone cannot power full source
   exploration. Scope the promise and uploads accordingly.
6. **Unified UI does not mean merged trust boundaries.** Project capture, hosted
   evidence and human account access have different permissions. One complete
   service should enforce these without depending on laptop-only feature state.
7. **OSS plus SaaS is viable as a model, unproven for Quoli.** Operated collaboration
   is a reasonable commercial hypothesis. Research did not validate customers, price,
   margin, retention or acquisition.
8. **The first proof is a vertical slice.** One repository, one harness, first real
   event, visible scope, durable upload through the approved project connection,
   review from another browser, then stop/revoke/remove. Full cloud source/Git/Infra
   and durable product state are required follow-up scope before full-product launch;
   staged review delivery must not become a permanently reduced SaaS.

## D. Rejected shortcuts and remaining unknowns

- A remote MCP listing alone cannot passively see every local action.
- Native telemetry might reduce code; exact parity, redaction and offline guarantees
  remain untested. Do not describe it as either useless or a complete replacement.
- A GitHub App cannot replace local agent capture. A wrapper command cannot ensure
  users always launch their IDE/agent through it.
- A project config committed by a teammate cannot consent for another machine.
- A hidden global daemon still needs distribution, versioning and user explanation.
- An event-triggered uploader cannot retry after it has exited without another
  trigger; define the retry/lifecycle promise instead of saying “always synced.”
- End-to-end-encrypted opaque cloud storage would limit server search/derivation.
  This is not a small implementation detail or a requirement established by the
  user; assess separately if customers require it. Do not claim E2EE today.
- Exact prices, usage distributions, willingness to upload evidence, enterprise
  deployment requirements and expected conversion are unknown.
- Real supported-version capture, onboarding time, human comprehension, physical
  macOS/Windows behavior and cross-browser local access remain runtime/user tests.

## E. Research completion checks

The linked plan records a primary direction, alternatives, journey, consent/data
matrix, identity/lifecycle rules, migration, business hypothesis, draft M increments
and acceptance/privacy/test gates. No implementation acceptance criterion is marked
as passed by this research. All vendor sources above were opened; some documentation
HTML views were noisy or intermittently unavailable, so canonical/raw versions were
used where available. Unverified internal details were excluded rather than guessed.

## F. Hosting follow-up: Vercel and Supabase

Owner asked whether the complete SaaS makes sense on Vercel plus Supabase. The
recommendation is yes for an initial deployment, conditional on code-indexing and
storage-volume measurements. No hosted workload or billing change was performed.

### S21. Vercel functions fit the web/API path with bounded work

Sources: [function limits](https://vercel.com/docs/functions/limitations),
[current extended duration announcement](https://vercel.com/changelog/vercel-functions-can-now-run-up-to-30-minutes),
[current WebSocket availability](https://vercel.com/changelog/websocket-support-is-now-generally-available).

**Verified:** requests default to 4.5 MB, with a larger-request opt-in beta.
Function duration/memory limits depend on configuration; longer durations are not
an unlimited worker. Current Vercel supports WebSockets, superseding older pages
claiming otherwise.

**Inference:** use short API calls and bounded jobs. Send large context artifacts
directly to authorized storage. Benchmark indexing before deciding whether another
worker host is necessary; no unsupported blanket claim that serverless cannot run it.

### S22. Supabase offers the main service building blocks

Sources: [Queues](https://supabase.com/docs/guides/queues),
[queue quickstart](https://supabase.com/docs/guides/queues/quickstart),
[Edge function limits](https://supabase.com/docs/guides/functions/limits),
[database connections](https://supabase.com/docs/guides/database/connecting-to-postgres).

**Verified:** Supabase has durable pull-based queues; code must consume them. Edge
workers have CPU/memory/wall-time limits; the documented CPU ceiling is 2 seconds
and memory 256 MB. Connection methods include pooling suited to serverless use.

**Inference:** Postgres/queues can support early operations. The CPU-heavy existing
Node/WASM graph needs an appropriate Node execution environment and measurement,
not an assumption that long wall-clock allowance supplies CPU. A queue visibility
window is not an application exactly-once guarantee.

### S23. Private artifacts and access rules need explicit design

Sources: [resumable uploads](https://supabase.com/docs/guides/storage/uploads/resumable-uploads),
[row-level security](https://supabase.com/docs/guides/database/postgres/row-level-security).

**Verified:** Supabase supports direct/resumable storage uploads and Postgres access
policies. Privileged service credentials have different security properties from
ordinary authenticated clients.

**Inference:** private object storage fits larger source/diff artifacts; project-bound
upload admission, signed access, object validation and deletion remain Quoli's jobs.
Use one shared tenant-aware service initially, not one vendor instance per customer.

### S24. Realtime is a delivery optimization, not durable storage

Source: [Supabase Realtime limits](https://supabase.com/docs/guides/realtime/limits).

**Verified:** connection, message-throughput and payload limits are plan-dependent.

**Inference:** begin with authenticated refresh. If realtime is added, small
project-change notifications plus durable queries are preferable to broadcasting
large source/tool outputs to every viewer. Measure fan-out and reconnection load.

### S25. Starting prices do not predict the production bill

Sources: [Vercel pricing](https://vercel.com/pricing),
[Vercel Hobby terms](https://vercel.com/legal/terms),
[Supabase pricing](https://supabase.com/pricing).

**Verified at research date:** Vercel Pro starts at $20/month; Supabase Pro starts
at $25/month. Extra seats, projects, compute and usage can add charges. Vercel Hobby
is restricted to personal/non-commercial use; Supabase Free can pause after inactivity.

**Inference:** about $45/month is a baseline subscription illustration for one
Vercel developer seat and one baseline production Supabase project, not a price
quote, capacity promise or total budget. Measure retained bytes, egress, database
load, indexing CPU and operational costs before setting Quoli prices or quotas.

### S26. Cortad separates hosted onboarding from local project access

Detailed sources, version boundaries and comparison:
[Cortad case study](cortad-case-study.md).

**Verified:** public documentation pins client 2.1.1; npm latest was 3.0.0 when
checked. Statically inspected both published packages and the legacy SDK without
installing/running them. The older client coordinates local app work with cloud
jobs; the newer package separates local preview, explicit upload and verification.
The current package licence restricts redistribution/competing-service use.

**Inference:** adopt hosted project onboarding with agent-managed local setup,
clear verification states and outbound delivery. Preserve Quoli's native capture
and durable offline history. Full hosted capability can reuse local derivation
with complete revision-bound context uploaded, subject to validation.

**Unknown:** exact current signed-in workflow, backend infrastructure, activation
rates and durability guarantees. The advertised live agent instruction returned
403 in this research; no account or application integration was exercised.
