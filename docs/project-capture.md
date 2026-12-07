# Project-only capture setup (Claude Code)

Issue [#137](https://github.com/ICEQ-JO/quoli/issues/137), Phase 1.5/3. This
documents the deterministic project-only Claude Code setup module added for plan A.
It is not a claim that hosted capture, cloud delivery, or real-user capture works.

## What exists

- `server/project-setup.ts` exports `installProjectCapture`, `removeProjectCapture`,
  `doctorProjectCapture`, `loadProjectPolicy`, `projectPolicyFile`, and a proposed
  `projectSetupCli(args)` (CLI wiring is owned by the coordinator; `server/cli.ts` is
  not edited here).
- `server/project-hook.mjs` is a standalone Claude Code hook script. It reads a
  per-project policy file, fails closed, then forwards a redacted + sealed event to the
  local Quoli ingest endpoint (`/ingest?agent=claude-code`). It never spools and never
  uploads anywhere else.

## Install shape

- Explicit opt-in only; nothing is activated or migrated automatically.
- Installs only in the named repo's `.claude/settings.local.json` (project-local) plus a
  private policy file under `QUOLI_HOME/project-capture/<sha256(root)>.json`.
- No machine-wide hooks, no auto-login items, no scan-all fallback, no cloud uploads.
- Existing global/local Quoli hook entries and other Claude hooks/settings are preserved.
- Malformed Claude settings are rejected before mutation; if settings write fails after
  policy write, the policy is rolled back.
- Install is idempotent (one project-hook entry per Claude event). Remove deletes only
  Quoli project-hook entries and the policy file.

## Fail-closed rules (hook)

The hook exits 0 before sending/queuing when:

- policy file is missing, corrupt, or invalid;
- policy root is missing or no longer the enrolled git checkout top level;
- event JSON/cwd is missing or not an absolute path;
- cwd realpath is outside the enrolled root;
- the git checkout containing cwd is not the exact enrolled root (rejects nested
  independent repos and separately enrolled worktrees);
- local Quoli token is missing.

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

- Not wired into `server/cli.ts` (coordinator-owned). Proposed entry: `projectSetupCli`.
- `scripts/pack.mjs` does not copy `server/project-hook.mjs` into release; packaging
  needs a one-line addition outside this worker's ownership before release bundling.
- No real Claude Code runtime was exercised; contract was checked against official docs
  (hooks) but live Claude hook delivery is unverified here.
- No cloud delivery, no grant exchange, no ingest persistence beyond the local sealed
  transport contract.
- Separate worktrees require explicit setup per checkout (by design).
- Windows permission semantics for policy/settings files are not validated here.
- The hook uses `git` on PATH; missing/broken git fails closed.
