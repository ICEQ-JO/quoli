# Project context client (Slice A, #180)

Status: **landed in this branch as bounded inventory capture + explicit publish**. No source bytes, no UI, no hooks/watcher/pack-config changes.

## Command

```sh
quoli project context publish <absolute-repo-path>
```

- Requires an existing exact full-project-v1 project binding for that checkout (`quoli project link ... --accept-project-storage`).
- Captures a bounded Git inventory manifest (metadata only) and durably stages it before HTTP delivery.
- Attempts one publish to `project_context_publish_manifest`; offline/ambiguous responses leave the same pending record for retry.

## Capture boundary

- Selected checkout only (`validateRepo` + git top-level match). No scan outside the selected root.
- Inventory source is NUL-delimited Git output (`git status --porcelain=v1 -z --untracked-files=all`, `git ls-files -z`).
- Admitted file metadata: repo-relative path, kind (`tracked|untracked|modified|added|deleted|renamed|conflicted|typechange`), git blob SHA, size bytes, text flag, optional `old_path` for renames.
- Sensitive-name paths are omitted before read/hash/lookup (`.env*`, key/cert/credential names, `.git`).
- Symlink, nested repo/submodule/outside-root, binary, oversized (>512 KiB), and unreadable entries become explicit omissions.
- Unsafe/unrepresentable path names stop capture before persistence.
- No file content is persisted or transmitted. The durable outbox stores manifest metadata only.

## Limits / fail-safe

- 5000 combined entries (files + omissions).
- 512 KiB max admitted file size, 512 MiB max declared total.
- 1 MiB conservative manifest JSON byte limit (matches server).
- Observable checkout changes during capture fail with a recoverable error.

## Durability / transport

- One immutable pending capture per source binding; new recapture gets a new monotonic source sequence.
- Pending row stores exact `recorded_at` and manifest JSON for retry after offline/restart/ambiguous ack.
- Delivery revalidates the full project binding before every transmission; changed authority blocks old backlog.
- HTTPS only except explicit loopback; `redirect: "error"`; 10s timeout; strict JSON reply validation.
- Server-returned JSONB digest/status is authoritative (`inventory_ready`).

## Not delivered

- No source-byte upload/storage, no hosted Code/Routes/Database/Infra lens behavior, no automatic hooks/daemon/background publish, no UI.
