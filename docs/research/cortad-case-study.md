# Cortad: agent-led setup with a cloud product

Checked 2026-12-07 for [#134](https://github.com/ICEQ-JO/quoli/issues/134).
Related: [Quoli SaaS proposal](../project-first-saas-plan.md).
This is product/architecture research, not an integration or endorsement.

## Finding

Cortad offers a useful onboarding pattern: the customer starts in the hosted
product, gives their existing coding agent a project connection instruction, and
the agent handles local technical setup. Local execution does not prevent the
product from being SaaS. The important distinction is who owns the workflow and
where the resulting project record can be used.

Cortad evaluates the AI inside a customer's application. Quoli observes coding
agents and relates their work to code, Git and infrastructure. Their coding agent
is an operator/integrator; Quoli's coding agents are also evidence sources. Copying
an application SDK would not capture Quoli's required evidence.

## Evidence and version boundary

The public material describes two different client generations. Do not combine
them into a supposedly verified single current architecture.

| Material inspected | What it establishes | Limit |
| --- | --- | --- |
| [Quickstart](https://cortad.com/docs/quickstart), updated November 26 | Agent-led setup using pinned CLI `2.1.1` | Documentation does not describe the latest npm client |
| [Published `cortad@2.1.1`](https://registry.npmjs.org/cortad/2.1.1) | Local app runner, project agent registration, cloud job polling | Legacy published implementation; not proof every account still uses it |
| [Published `cortad@3.0.0`](https://registry.npmjs.org/cortad/3.0.0), npm latest when checked | Describe/send/verify setup and application instrumentation | Distributed client only; no backend implementation verified |
| [Legacy Node SDK guide](https://cortad.com/docs/production-node) and published `@cortad/sdk@0.3.5` | Separate production SDK generation | Its defaults must not be attributed to v3 |

Downloaded these three public npm tarballs and checked their registry SHA-512
integrity before static inspection. Read package manifests, READMEs, licences and
selected source. Did not install or execute them. Reproducible source locations
below are package-relative paths. The v3 README points agents to
`https://cortad.com/skill.md`; that URL returned HTTP 403 here, so its live
instructions were not verified. No signed-in workflow or server implementation
was tested.

## The documented connector journey

The quickstart puts account creation first. The customer selects an agent and
copies a connection prompt containing a short-lived code. Inside the app folder,
the agent starts the pinned connector with the app's existing start command. The
customer follows progress in the web app and explicitly starts the first audit.
The connector stays running for local testing. Those tests use the customer's
actual application and can consume the customer's model/API and database resources.
Source: [quickstart](https://cortad.com/docs/quickstart).

The [commands reference](https://cortad.com/docs/commands) documents attaching to an
already-running port, a dry-run explanation, reconnection, and optional `stick` /
`unstick` integration. Attaching provides less visibility than starting with
instrumentation. Optional persistence changes project instructions/hooks rather
than pretending no setup occurred.

Static `2.1.1` source clarifies the mechanism:

- `lib/register.mjs` registers agent tools for the project: Claude's project entry,
  Codex's project config, or Cursor/Copilot project MCP files, depending on agent.
- `lib/mcp.mjs` supplies operations for the agent. This does not constitute passive
  capture of all the agent's other work.
- `local.mjs` calls the cloud API over outbound HTTP, polls for jobs, acknowledges
  received IDs and returns job results. Its inspected path does not require the
  hosted browser to fetch a localhost dashboard API.
- Local app execution and provider credentials are separate from the cloud
  service's selected repository upload and result storage.

This is a cloud-coordinated local runner, not evidence that the laptop has vanished
from the architecture. Job polling also does not establish durable exactly-once
execution or a security review of every remotely requested operation.

## What the newer published client does

The v3 package README describes a more explicit setup sequence:

1. Give the agent a setup code and the hosted instruction URL.
2. `describe` creates `.cortad/deming.json`, a local preview of selected code
   fragments describing the app's AI behavior, with secret masking.
3. `send` validates and scans the preview again, then uploads it.
4. The agent integrates the application runtime; `verify` reports integration
   locations and sends a synthetic sample turn.
5. Optional replay adds a browser tag. Historical conversation import has a local
   preview command before transmission.

Static source nuances matter. `js/files.mjs` considers both tracked and unignored
untracked files, and falls back to a folder walk without Git; it is not a
tracked-files-only guarantee. `js/api.mjs` exchanges the setup code for a limited
setup session, stores it in an ignored local directory with restrictive modes, and
uses authenticated HTTPS requests. `js/send.mjs` rescans preview text before
submission. These are protective mechanisms, not proof masking catches every secret.

The runtime exports begin/end, provider wrapping, signals, identity and flush
operations. In `js/wire.mjs`, delivery uses bounded memory buffers, background
requests and bounded retries; overflow and exhausted retries can drop records.
Serverless users must arrange flushing before termination. This is an application
telemetry tradeoff, **not an acceptable substitute for Quoli's proposed durable
offline evidence outbox**. The v3 CLI exposes setup/import commands rather than
the older local runner/MCP command set. That alone does not prove the old service
features have disappeared or migrated for every customer.

Source: [versioned package metadata and tarball](https://registry.npmjs.org/cortad/3.0.0).

## Where the work and data live

The [behavior guide](https://cortad.com/docs/how-it-works) describes deriving rules,
journeys and endpoints from code, testing the actual local app with simulated
users, and returning findings tied to conversations and source locations. The
agent can run tests and inspect results; held-out conversations are kept outside
its reach. Production instrumentation extends analysis to real conversations.

The [tools guide](https://cortad.com/docs/tools) presents named operations such as
status, test, behavior, search and verify. Status explains the next step without
starting a run. That is a useful pattern for an agent-facing Quoli status command:
report observed state and one concrete recovery action, rather than assume a
successful setup command proves evidence arrived.

Their [privacy policy](https://cortad.com/privacy) explicitly describes selected
repository uploads, local application execution using customer provider keys, and
cloud processing/storage of submitted production conversations. It describes
masking before transmission and on receipt, account-specific content encryption,
and retention/deletion rules. Therefore “runs locally” must not be summarized as
“source never leaves the machine.” These are vendor statements, not independently
audited guarantees.

Their [pricing](https://cortad.com/pricing) emphasizes conversation allowance and
history retention with broad software/team access. This suggests a usage/retention
business model worth evaluating for Quoli, not validation of Quoli willingness to
pay. Enterprise on-prem/private cloud availability does not establish open source.

The inspected package licence permits inspection and connecting one's own app but
restricts redistribution and building a competing service. The current client is
**not an open-source template for Quoli**. Adopt general product patterns through
independent implementation; do not transplant its source.

## Consequences for Quoli

**Keep the full SaaS decision. Reduce the local product burden.** A hosted project
should own setup state, evidence, all four lenses and durable user edits. The
connector should collect approved project evidence, derive context when useful,
buffer safely and deliver it. A durable cloud record does not require every byte
of indexing CPU to run in the cloud. Evaluate reusing local indexing with uploaded,
revision-bound source/facts/graphs before rewriting that engine. Cross-device
context must remain usable when the original machine is offline.

Proposed customer journey:

1. Sign in, create a project and see the project storage disclosure.
2. Copy one project-bound instruction into the existing coding agent.
3. The agent inspects project support and explains intended integration changes.
4. Exchange a short-lived code for a narrowly scoped project credential; install
   the appropriate native hooks/adapters and start the connector.
5. The hosted project reports separately: connection established, hooks verified,
   supported evidence received, context indexed and view ready. Failures expose a
   useful reason and the next action. Synthetic evidence stays clearly labelled;
   the first real supported event confirms capture.
6. Return to the same cloud project URL across sessions and machines. Routine
   reconnection does not repeat sign-up or ask which laptop-wide dashboard to use.

Use MCP to let an agent query Quoli if useful. Continue using native telemetry and
adapters for capture: tool availability alone cannot guarantee recording. Do not
add an SDK to the customer's application merely to observe coding agents.

This can preserve existing parsers, redaction, native adapters, graph derivation
and lenses. The major changes remain authenticated cloud ingestion, durable
project storage/context, hosted queries and user state, isolation and migration.
No feature removal follows from Cortad's onboarding pattern. A partial hosted
timeline still fails Quoli's full-product acceptance gate.

## Unknowns and next validation

No evidence here establishes Cortad's backend hosting vendor, database, queue,
tenant model, deployment cost, complete source availability, service reliability
or setup completion rate. Do not infer Vercel/Supabase just from a frontend.
The docs/package mismatch requires a vendor answer or a disposable synthetic
end-to-end trial before relying on the exact live workflow. That trial was not
performed and must not use private Quoli sessions.

For Quoli, validate the reusable part with one supported agent, a synthetic project
and observable hosted setup states. Benchmark existing local graph derivation plus
artifact delivery against cloud indexing before adding infrastructure or rewriting
working engines. The product promise stays full hosted capability with durable
delivery; compute placement is an implementation decision.
