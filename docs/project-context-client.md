# Project context client (Slice A, #180)

Status: **landed in this branch as bounded inventory capture + explicit publish**. No source bytes, no UI, no hooks/watcher/pack-config changes.

## Command

```sh
quoli project context publish <absolute-repo-path>
```

- Requires an existing exact full-project-v1 project binding for that checkout (`quoli project link ... --accept-project-storage`).
- Captures a bounded Git inventory manifest (metadata only) and durably stages it before HTTP delivery.
- If a pending capture already exists for the same binding, the command retries that pending request unchanged (no recapture/overwrite). A new capture is staged only when there is no pending capture.
- Attempts one publish to `project_context_publish_manifest`; offline/ambiguous responses leave the same pending record for retry.

## Capture boundary

- Selected checkout only (`validateRepo` + git top-level match). No scan outside the selected root.
- Inventory source is NUL-delimited Git output (`git status --porcelain=v1 -z --untracked-files=all`, `git ls-files -z`, `git ls-files -s -z`).
- Admitted file metadata: repo-relative path, kind (`tracked|untracked|modified|added|deleted|renamed|conflicted|typechange`), git-reported blob provenance SHA when available (or `null`), size bytes, text flag, optional `old_path` for renames.
- Sensitive-name paths are omitted before read/hash/lookup (`.env*`, key/cert/credential names, `.git`).
- Symlink, nested repo/submodule/outside-root, binary/invalid-UTF8, oversized (>512 KiB), and unreadable entries become explicit omissions.
- Unsafe/unrepresentable path names stop capture before persistence.
- No file content is persisted or transmitted. The durable outbox stores manifest metadata only.
- File bytes are probed only for bounded local classification using a no-follow descriptor read when available; unsupported no-follow platforms fail closed. Capture is not atomic: observable checkout/Git mutations detected by final checks fail recoverably.
- Descriptor identity is checked against the file inspected before opening; root and ancestor boundaries are checked again before reads. A final pass compares device, inode, mode, size, modification/change times and Git index/status/HEAD. These checks detect ordinary concurrent edits, including edits to an already dirty file.
- Hostile processes can still swap an ancestor between path-based checks and an open. Node's portable path APIs do not provide a descriptor-relative directory walk; this capture does not promise isolation against such an adversarial writer. No source bytes are stored or sent.

## Limits / fail-safe

- 5000 combined entries (files + omissions).
- 512 KiB max admitted file size, 512 MiB max declared total.
- 1 MiB conservative manifest JSON byte limit (includes jsonb spacing overhead budget; server remains authoritative).
- Observable checkout changes during capture fail with a recoverable error.

## Durability / transport

- One immutable pending capture per source binding; existing pending is reused unchanged across retries/restarts/ambiguous acks.
- New recapture gets a new monotonic source sequence only after no pending capture exists for that binding.
- Pending row stores exact `recorded_at` and manifest JSON for retry after offline/restart/ambiguous ack.
- Delivery revalidates the full project binding before every transmission; changed authority blocks old backlog and is not reassigned to a replacement authority.
- HTTPS only except explicit loopback; `redirect: "error"`; 10s timeout; strict JSON reply validation.
- Server-returned JSONB digest/status is authoritative (`inventory_ready`).

## Not delivered / limits

- No source-byte upload/storage, no hosted Code/Routes/Database/Infra lens behavior, no automatic hooks/daemon/background publish, no UI.
- Local sequence state is monotonic and durable in the local outbox DB; an irrecoverably lost local sequence state requires a new source identity (the client does not claim all counter-reset cases are detectable).
- Snapshot is best-effort consistency with final mutation checks, not a filesystem-atomic snapshot.
- The no-follow probe is intended for POSIX platforms providing `O_NOFOLLOW`; Windows behavior is not validated. An unsupported probe fails closed.
