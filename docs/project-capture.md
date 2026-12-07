# Project-only capture setup (Claude Code)

Issue [#137](https://github.com/ICEQ-JO/quoli/issues/137), Phase 1.5/3. This
documents the deterministic project-only Claude Code setup module added for plan A.
It is not a claim that hosted capture, cloud delivery, or real-user capture works.

## What exists

- `server/project-setup.ts` exports `installProjectCapture`, `removeProjectCapture`,
  `doctorProjectCapture`, `loadProjectPolicy`, `projectPolicyFile`, and
  `projectSetupCli(args)`. The CLI routes `project setup <repo>`, `project doctor
  <repo>` and `project remove <repo>` to this module. Grant exchange remains the
  separate `project link` command.
- `server/project-hook.mjs` is a standalone Claude Code hook script. It reads a
  per-project policy file, fails closed, then forwards a redacted + sealed event to the
  local Quoli ingest endpoint (`/ingest?agent=claude-code`). It redacts common secret
  patterns before sealing (same contract as `server/redact.ts`), bounds stdin to 2MB,
  uses `redirect: "error"`, and never spools or uploads anywhere else.

## Install shape

- Explicit opt-in only; nothing is activated or migrated automatically.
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
  substring match.

## Fail-closed rules (hook)

The hook exits 0 before sending/queuing when:

- policy file is missing, corrupt, or invalid;
- policy root is missing or no longer the enrolled git checkout top level;
- event JSON/cwd is missing or not an absolute path;
- cwd realpath is outside the enrolled root;
- the git checkout containing cwd is not the exact enrolled root (rejects nested
  independent repos and separately enrolled worktrees);
- local Quoli token is missing (token location is bound to the installation's policy
  directory, not runtime `QUOLI_HOME`).

A legitimate subdirectory and a symlink alias of the same checkout are accepted.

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

`doctorProjectCapture` returns structured state: installed flag, policy, settings/policy
paths, hook command, configuration errors, and `eventEvidence`. Evidence is explicitly
"not checked" — a present hook/policy does not prove live capture or cloud delivery.

## Known gaps / not verified

- The release packer includes and checks `server/project-hook.mjs`; setup/doctor/remove
  can be exercised from the built package. Source CLI routing has a separate synthetic
  integration regression in `tests/project-cli.test.ts`.
- No real Claude Code runtime was exercised; contract was checked against official docs
  (hooks) but live Claude hook delivery is unverified here.
- No cloud delivery, no grant exchange, no ingest persistence beyond the local sealed
  transport contract. No disk spool in this increment; offline loss is possible when Quoli
  is not running (#140 supplies durability later).
- Redaction is best-effort secret-pattern masking before seal; it is not a proof that no
  sensitive data remains.
- Separate worktrees require explicit setup per checkout (by design).
- Windows shell quoting is rejected for unsafe path characters; Windows permission semantics
  are not validated here.
- The hook uses `git` on PATH; missing/broken git fails closed.
