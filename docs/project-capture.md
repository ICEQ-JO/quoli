# Project-only capture setup (Claude Code)

Issue [#137](https://github.com/ICEQ-JO/quoli/issues/137), Phase 1.5/3, plus
[#156](https://github.com/ICEQ-JO/quoli/issues/156) for explicit durable-delivery opt-in.
This documents the deterministic project-only Claude Code setup module. It is not a claim that
hosted capture, cloud delivery, or real-user capture works.

## What exists

- `server/project-setup.ts` exports `installProjectCapture`, `removeProjectCapture`,
  `doctorProjectCapture`, `loadProjectPolicy`, `projectPolicyFile`, and
  `projectSetupCli(args)`. The CLI routes `project setup <repo> [--delivery]`,
  `project doctor <repo>` and `project remove <repo>` to this module. Grant exchange remains the
  separate `project link` command.
- `server/project-hook.mjs` is a standalone Claude Code hook script. It reads a
  per-project policy file and fails closed. In **local** mode it forwards a redacted + sealed
  event to the local Quoli ingest endpoint (`/ingest?agent=claude-code`). In **delivery** mode
  it durably admits the redacted event into the project outbox through the internal
  `project record` CLI entry, then schedules one detached `project flush` child
  (stdin/stdout/stderr redirected, no shell). Durable admission completes before network flush
  is scheduled.
- `server/project-capture.ts` is the internal record CLI used by delivery-mode hooks. It reads
  bounded stdin, validates the canonical delivery policy and a valid matching project connection,
  then enqueues through `ProjectOutbox`.

## Install shape

- Explicit opt-in only; nothing is activated or migrated automatically.
- `project setup <repo>` installs **local** mode (default): project-local hook only, requires an
  existing local Quoli receiver token at hook time.
- `project setup <repo> --delivery` installs **delivery** mode only when a valid matching
  `full-project-v1` project binding already exists for that exact checkout. The binding check
  happens before config mutation. The existing binding is the only authorized destination; no
  captured payload field or environment variable can choose it.
- Installs only in the named repo's `.claude/settings.local.json` (project-local) plus a
  private policy file under `QUOLI_HOME/project-capture/<sha256(root)>.json`.
- No machine-wide hooks, no auto-login items, no scan-all fallback, no cloud uploads.
- Existing global/local Quoli hook entries and other Claude hooks/settings are preserved.
- Malformed Claude settings (including malformed hooks shapes) are rejected before
  mutation; if settings write fails after policy write, the policy is rolled back and temp
  files are cleaned. A `.claude` path symlinked outside the selected checkout is rejected
  before writing settings.
- Install is idempotent (one owned project-hook entry per Claude event). Remove strips
  only owned hook entries (preserving group metadata and unrelated hooks) and removes the
  policy file. Ownership uses a precise marker (`--quoli-project-capture-v1`), not a
  substring match. Remove stops further admission while retaining queue/credentials.

## Fail-closed rules (hook)

The hook exits 0 before sending/queuing when:

- policy file is missing, corrupt, or invalid;
- policy mode is missing/invalid for its shape, or delivery CLI config is missing/invalid;
- policy root is missing or no longer the enrolled git checkout top level;
- event JSON/cwd is missing or not an absolute path;
- cwd realpath is outside the enrolled root;
- the git checkout containing cwd is not the exact enrolled root (rejects nested
  independent repos and separately enrolled worktrees);
- local mode: local Quoli token is missing (token location is bound to the installation's policy
  directory, not runtime `QUOLI_HOME`);
- delivery mode: canonical policy/binding is missing, corrupt, mismatched, blocked, or the
  record command cannot durably admit the event.

A legitimate subdirectory and a symlink alias of the same checkout are accepted.

## Delivery mode notes

- Delivery mode is for new Claude hook events after explicit setup. It does not scan or upload
  existing local history.
- Durable admission uses the existing `ProjectOutbox` (redaction, root masking, stable UUIDs,
  bounds, source-scoped queue). No SQLite/redaction/idempotency logic is duplicated in the hook.
- Absence of a local receiver token/server does not prevent explicit durable admission. Local
  and delivery modes do not double-queue the same event.
- An offline or failed network flush does not lose an admitted event and does not keep the hook
  waiting for the HTTP timeout. Periodic retries when no new events occur, autostart/service
  managers, and hosted UI readiness are not in this increment; after an idle offline period run
  `quoli project flush <repo>` manually or wait for a later admitted event to schedule another
  bounded flush.
- Hook input remains bounded to 2 MiB; admitted redacted payloads remain bounded by the outbox
  (256 KiB/event, 10k events / 50 MiB queue). Hook subprocess startup/DB errors are fail-closed
  and silent.

## Claude hook contract references (verified 2026-12-07)

- Hook common input fields (JSON stdin includes `session_id`, `cwd`, `hook_event_name`):
  https://code.claude.com/docs/en/hooks#common-input-fields
- Background hook process guidance (redirect stdout/stderr; hooks can affect tool behavior when
  not backgrounded correctly): https://code.claude.com/docs/en/hooks#hooks-that-start-a-background-process

Quoli does not configure `onFailure:block` and does not print hook decision output. The copied
hook schedules a detached child only after durable local admission.

## Plan A feasibility matrix (synthetic, local)

| Case | Result | Evidence |
| --- | --- | --- |
| Selected repo subdir (spaces in path) | forwarded to local sink | `tests/project-setup.test.ts` |
| Unrelated repo | no send, no spool | same |
| Nested independent git repo under selected root | no send, no spool | same |
| Separate git worktree | no send, no spool | same |
| Symlink alias of selected checkout | forwarded | same |
| Missing cwd | no send | same |
| Malformed event JSON | no send | same |
| Missing/corrupt/wrong policy | no send | same |
| Missing token | no send | same |
| Duplicate setup | idempotent (single hook entry) | same |
| Uninstall | removes only project-hook entries/policy; preserves other hooks | same |
| Malformed settings.local.json | rejected before mutation; doctor reports error | same |

Bounded smoke latency (local loopback sink, this Linux container, Node 22, 5 runs):
~57–69ms per hook invocation (avg ~61ms), including node startup + two `git` checks +
local POST. This is not a Claude Code end-to-end latency measurement.

## Doctor

`doctorProjectCapture` returns structured state: installed flag, mode, policy, settings/policy
paths, hook command, configuration errors, and `eventEvidence`. For delivery mode it reports
binding presence and, when an outbox DB already exists, read-only queue counters. Doctor never
creates/uploads historical data and does not prove live capture or cloud delivery.

## Known gaps / not verified

Coordinator validation on Node 24.16 passed all 370 application tests, typecheck,
lint (warnings/informational suggestions only), build and release packaging. The
19 focused capture/setup/CLI checks passed separately. After `pnpm pack:release`,
run `node --import tsx scripts/check-project-capture-package.mjs` for a synthetic
POSIX packaged acceptance check. It copies the built server outside the source
tree, installs delivery capture in a temporary repository, invokes the actual
generated shell hook with another runtime home and no receiver token, verifies
redaction/fixed Claude provenance, then acknowledges the same queued UUID after
an offline failure. It also rejects mutable external update requests and checks
that removal preserves prior queue/binding data. The coordinator observed an
87ms hook completion in this fixture; that is not a real-Claude latency claim.

- The release packer includes and checks `server/project-hook.mjs`; setup/doctor/remove can be
  exercised from the built package. Source CLI routing has a separate synthetic integration
  regression in `tests/project-cli.test.ts`.
- No real Claude Code runtime was exercised; contract was checked against official docs
  (hooks) but live Claude hook delivery is unverified here.
- Delivery mode queues new events locally and can attempt one bounded flush when scheduled by the
  hook or run manually. It does not provide periodic retry while idle, autostart, hosted UI, or
  end-to-end cloud delivery proof.
- Redaction is best-effort secret-pattern masking before seal/persistence; it is not a proof that
  no sensitive data remains.
- Separate worktrees require explicit setup per checkout (by design).
- Windows shell quoting is rejected for unsafe path characters; Windows permission semantics
  are not validated here.
- The hook uses `git` on PATH; missing/broken git fails closed.
