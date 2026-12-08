# Full hosted Quoli implementation

Owner approved implementation on 2026-12-07, including agent-led project setup
inspired by Cortad. Research: [#134](https://github.com/ICEQ-JO/quoli/issues/134)
and [PR #135](https://github.com/ICEQ-JO/quoli/pull/135). The full supported project
record, all lenses, analytics and user state belong in the service. The same
complete service remains MIT and self-hostable. This page tracks implementation;
it does not declare the proposed SaaS shipped.

The implementation is a stacked set of review PRs, with a partial isolated
[owner-test deployment](hosted-owner-preview.md); it is not merged production
capability. As of 2026-12-08 the preview includes hosted Activity, session
Overview/Changes/review, explicit selected-file publication and the bounded Code
reader (#196/#203, PRs #204/#205) and selected-file snapshots (#207, PR #208).
Managed synthetic Auth/RPC and desktop/mobile
checks passed; one bounded native Claude session was also received earlier.
Graph/Routes/Database, Git/Infrastructure, analytics and complete self-host/runtime
operating proof remain open. Source publication is explicit: one file or a bounded
selected-file snapshot per revision; inventory does not imply complete stored source coverage.

Test counts below describe historical verification checkpoints. #186 reproduces
the two GitHub baseline failures without ambient Git identity and makes fixture
identity explicit. The coordinator's clean-home/clean-identity Node24 full suite
then passed 415/415; lint, typecheck and build passed. Remote CI must confirm the
fix. Managed Supabase Auth, real-agent acceptance and platform install validation
remain rollout gates even after local checks pass.

| Issue | Increment | State |
| --- | --- | --- |
| [#136](https://github.com/ICEQ-JO/quoli/issues/136) | Connection client and contracts | PR #149; 337 tests and build checks passed |
| [#137](https://github.com/ICEQ-JO/quoli/issues/137) | Deterministic project-only capture setup | Capture branch verified: 347 tests, CLI/package transport and scope smoke |
| [#138](https://github.com/ICEQ-JO/quoli/issues/138) | Hosted projects and scoped grants | PR #151: 43 SQL assertions, 3 race checks and guarded disposable harness verified |
| [#139](https://github.com/ICEQ-JO/quoli/issues/139) | Hosted onboarding, prompt and progress | PR #157: gated grant preview reviewed; 361 tests and 45 synthetic browser checks, including account-state reset, keyboard and clipboard recovery; real service/runtime readiness unverified |
| [#140](https://github.com/ICEQ-JO/quoli/issues/140) | Durable ingest and offline outbox | Queue/receiver/capture and explicit foreground retries reviewed; managed lifecycle and full-stack proof remain |
| [#152](https://github.com/ICEQ-JO/quoli/issues/152) | Local durable outbox (part of #140) | [Queue component](project-delivery.md): 354 tests and packaged synthetic flush passed; explicit Claude admission added in #156 |
| [#153](https://github.com/ICEQ-JO/quoli/issues/153) | Scoped idempotent ingest (part of #140) | Reviewed receiver: 97 SQL checks, duplicate/conflict/revoke races and boundary probes passed locally |
| [#156](https://github.com/ICEQ-JO/quoli/issues/156) | Project hook admission to durable queue (part of #140) | PR #158: 370 tests, 19 targeted checks and Node24 packaged offline/ack smoke passed; explicit opt-in only |
| [#161](https://github.com/ICEQ-JO/quoli/issues/161) | Foreground idle delivery runner (part of #140) | 376 tests and positive copied-package idle retry/lifetime checks passed on Node24; explicit foreground command, no managed background service |
| [#160](https://github.com/ICEQ-JO/quoli/issues/160) | Packaged real-gateway acceptance (part of #140) | Reviewed Node24 copied-package HTTP capture/offline/replay/revocation passed against disposable PostgREST; cleanup/secret canaries passed; full Supabase Auth remains unverified |
| [#141](https://github.com/ICEQ-JO/quoli/issues/141) | Hosted session review | Stored session/activity browser and durable review actions implemented in PRs #172/#173; full Overview/Changes/lens parity and managed Auth remain |
| [#159](https://github.com/ICEQ-JO/quoli/issues/159) | Bounded owner-only evidence reads (part of #141) | Reviewed: 70 SQL checks, failure canaries and concurrent append/fresh traversal passed on disposable Postgres; hosted session projection/UI remains |
| [#164](https://github.com/ICEQ-JO/quoli/issues/164) | Stored session index and scoped reads (part of #141) | Reviewed: 98 SQL assertions, transactional backfill/rebuild blocking checks and combined 76-assertion review-state suite passed; explicit migration transaction required; real Supabase runner/gateway proof remains |
| [#167](https://github.com/ICEQ-JO/quoli/issues/167) | Hosted session browser and recorded activity (part of #141) | Reviewed gated browser: namespaced sessions, bounded activity, full recorded details and safe paging; synthetic browser acceptance verified; full hosted lens parity remains separate |
| [#170](https://github.com/ICEQ-JO/quoli/issues/170) | Owner-read/review HTTP acceptance (part of #141/#144) | Coordinator real local HTTP check passed: packaged flow, owner reads/cursors/isolation and finish/undo/reopen; stale actions return exact HTTP409/PT409 with unchanged state; synthetic auth only |
| [#171](https://github.com/ICEQ-JO/quoli/issues/171) | Hosted durable review actions (part of #141/#144) | Reviewed finish/undo with revision-aware status; 24 pure tests and 37 synthetic browser milestones passed, including stale mutation/preflight A → B → A; real service auth remains unverified |
| [#174](https://github.com/ICEQ-JO/quoli/issues/174) | Non-retryable stale review conflicts | HTTP409/PT409 fix verified: 76 SQL assertions/races, 24 pure tests, 37 browser milestones and actual pinned-gateway stale-action/unchanged-state checks passed; PR #175 ready |
| [#142](https://github.com/ICEQ-JO/quoli/issues/142) | Source/context and Code parity | Contract, bounded inventory capture/publication and local HTTP proof implemented in #177/#180/#182; source-byte admission, artifact-backed graph and hosted Code parity remain |
| [#177](https://github.com/ICEQ-JO/quoli/issues/177) | Source inventory metadata (part of #142) | Reviewed private source-sequence publication/latest/owner reads; 75 SQL assertions and four observed-blocking races passed with prior project migrations installed; no source bytes or content-ready claim |
| [#180](https://github.com/ICEQ-JO/quoli/issues/180) | Selected-project inventory client | PR #181: immutable pending retry, bounded capture/strict validation and identity checks; local tests/package replay smoke passed; clean CI follow-up #186 |
| [#182](https://github.com/ICEQ-JO/quoli/issues/182) | Packaged inventory gateway acceptance | PR #183: actual local PostgREST manifest publication/read/denials, lost-response duplicate ACK, revoke with pending retention and owned-resource cleanup passed; synthetic auth only |
| [#184](https://github.com/ICEQ-JO/quoli/issues/184) | Trusted source-byte admission design | PR #188: bounded Postgres-first admission contract; object Storage deferred until measured need |
| [#189](https://github.com/ICEQ-JO/quoli/issues/189) | Bounded source-text admission/read | Reviewed RPCs: 52 SQL assertions, codec checks and duplicate/conflict/revoke/quota races passed independently; client uploader, coverage/export and managed deployment remain |
| [#185](https://github.com/ICEQ-JO/quoli/issues/185) | Onboarding delivery activation | Reviewed instruction invokes setup --delivery; safely quoted manual flush/foreground watch guidance, eight pure tests and 45 synthetic browser assertions passed; grant status remains non-proof of delivery |
| [#186](https://github.com/ICEQ-JO/quoli/issues/186) | Portable capture fixtures / CI integration | Both Git fixture failures reproduced; local test identity fixes them; clean-environment 415/415, lint/typecheck/build passed; remote CI pending |
| [#143](https://github.com/ICEQ-JO/quoli/issues/143) | Stored Git/Infra context | Depends on source context |
| [#144](https://github.com/ICEQ-JO/quoli/issues/144) | Analytics and durable user state | Depends on review/lenses |
| [#166](https://github.com/ICEQ-JO/quoli/issues/166) | Durable session review decisions (part of #141/#144) | Reviewed backend: 76 SQL assertions and observed ingest/finish blocking checks passed; UI and local HTTP proof subsequently verified by #171/#170; managed Auth remains unverified |
| [#145](https://github.com/ICEQ-JO/quoli/issues/145) | Agent profiles and source lifecycle | Depends on capture/ingest/context |
| [#146](https://github.com/ICEQ-JO/quoli/issues/146) | Explicit legacy migration | Depends on parity/lifecycle |
| [#147](https://github.com/ICEQ-JO/quoli/issues/147) | Complete self-host deployment/restore | Depends on parity/migration |
| [#148](https://github.com/ICEQ-JO/quoli/issues/148) | Human pilot and measured costs | Depends on complete service |

Split an increment further if implementation exceeds M. #137 also records the
bounded capture feasibility findings from plan A. Full product rollout requires
all-lens offline-source acceptance; a first hosted timeline is a preview. Human
pilot recruitment, infrastructure credentials and deployment configuration remain
external gates. No merge or production migration is authorized by implementation.

## Connection contract v1 (#136 / #138)

The experimental CLI entry is `quoli project link <project-id> <setup-code>
--accept-project-storage`, run at the selected repository's top level. The flag
authorizes ongoing storage of the project's supported evidence/context; this
initial command exchanges and saves a grant only. It does not install capture,
send historical evidence, start a service or turn on legacy summary sync.

Destination is `QUOLI_PROJECT_SERVICE_URL` plus `QUOLI_PROJECT_PUBLISHABLE_KEY`,
defaulting to the existing public Supabase configuration. The server RPC migration
is separate; the production service is not assumed to support it yet. HTTPS is
required except explicit loopback HTTP development. No cross-origin redirect is
followed with the setup code. Self-host endpoints use the same RPC contract.

`POST /rest/v1/rpc/project_exchange` accepts:

```json
{ "p_project_id": "<uuid>", "p_code": "qc_<48 lowercase hex>", "p_consent": "full-project-v1" }
```

It returns one JSON object:

```json
{ "project_id": "<uuid>", "source_id": "<uuid>", "project_name": "<1–120 characters>", "credential": "qp_<64 lowercase hex>" }
```

The service must atomically consume an unexpired code bound to the requested
project and issue a source-scoped write credential, persisting only hashes of
codes/credentials. Replay, expired/revoked code, wrong project and missing consent
fail. A lost successful response requires a fresh code and owner revocation of the
orphan grant; do not silently retry a one-time exchange. Local storage failure can
also orphan a grant and must be reported as a failed setup.

Bindings are versioned files in `QUOLI_HOME/project-connections`, named by SHA-256
of the validated canonical repository root, with owner-only file permissions.
They contain the credential; neither credentials nor setup codes go in stdout,
Git config or product analytics. Setup codes are not retained. Hard-link admission
prevents concurrent setup from overwriting a binding. Missing/malformed bindings
return no authorization; they cannot fall back to old team-sync credentials.
Windows file modes depend on OS ACLs; validate platform permissions before rollout.

The local CLI is intended to be invoked by a future hosted project instruction;
setup codes are bearer secrets and shell/session history may retain CLI arguments.
The onboarding work must disclose this and avoid logging connection prompts. No
capture or project-ready claim follows from a successful exchange.
