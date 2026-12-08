# Project context client (Slice A, #180)

Status: bounded inventory capture plus explicit metadata and selected-file publication (#180/#196). No automatic publication or uploader UI.

## Commands

```sh
quoli project context publish <absolute-repo-path>
quoli project context publish-file <absolute-repo-path> <repo-relative-path>
```

- Requires an existing exact full-project-v1 project binding for that checkout (`quoli project link ... --accept-project-storage`).
- `publish` captures a bounded Git inventory manifest (metadata only) and durably stages it before HTTP delivery.
- If a pending manifest capture already exists for the same binding, `publish` retries that pending request unchanged (no recapture/overwrite). A new capture is staged only when there is no pending capture.
- `publish-file` explicitly publishes one selected repo-relative file's redacted source text for the current admitted manifest revision. It retries an existing queued file delivery unchanged before any new filesystem capture.
- `publish-files <absolute-repo-path> <path>...` explicitly publishes 1..32 selected eligible repo-relative files as one captured manifest revision. It durably stages redacted bytes + manifest identity before manifest request, binds file uploads to the exact manifest ACK revision/digest, and resumes undelivered files without recapturing changed bytes.
- If a different file/batch is already queued, the command reports a pending mismatch and does not capture or upload the newly requested set.
- For a new file request, it settles any prior metadata pending first, then captures the current manifest and the selected eligible file's redacted text in the same safe capture pass. It stages/sends the manifest and requires an exact manifest ACK receipt for that staged sequence before staging/sending file bytes.
- If the manifest ACK is lost before file staging, only metadata pending may remain (selected bytes are not durably queued). Retry settles the immutable metadata pending, then captures a new revision if needed (partial-coverage limitation).
- Once file bytes are staged, retries use the immutable queued redacted text/identity regardless of source changes/deletion.

## Capture boundary

- Selected checkout only (`validateRepo` + git top-level match). No scan outside the selected root.
- Inventory source is NUL-delimited Git output (`git status --porcelain=v1 -z --untracked-files=all`, `git ls-files -z`, `git ls-files -s -z`).
- Admitted file metadata: repo-relative path, kind (`tracked|untracked|modified|added|deleted|renamed|conflicted|typechange`), git-reported blob provenance SHA when available (or `null`), size bytes, text flag, optional `old_path` for renames.
- Sensitive-name paths are omitted before read/hash/lookup (`.env*`, key/cert/credential names, `.git`).
- Symlink, nested repo/submodule/outside-root, binary/invalid-UTF8, oversized (>512 KiB), and unreadable entries become explicit omissions.
- Unsafe/unrepresentable path names stop capture before persistence.
- Metadata-only `publish` persists/transmits no file content. `publish-file` additionally queues and transmits redacted text for its explicitly selected file after the exact manifest ACK.
- File bytes are probed only for bounded local classification using a no-follow descriptor read when available; unsupported no-follow platforms fail closed. Capture is not atomic: observable checkout/Git mutations detected by final checks fail recoverably.
- Descriptor identity is checked against the file inspected before opening; root and ancestor boundaries are checked again before reads. A final pass compares device, inode, mode, size, modification/change times and Git index/status/HEAD. These checks detect ordinary concurrent edits, including edits to an already dirty file.
- Hostile processes can still swap an ancestor between path-based checks and an open. Node's portable path APIs do not provide a descriptor-relative directory walk; this capture does not promise isolation against such an adversarial writer.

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

- No automatic source-file upload, no bulk upload, no watcher/hook-driven publish, no hosted Code/Routes/Database/Infra lens behavior, no UI.
- `publish-file` uploads only the explicitly selected eligible file's redacted text after an exact manifest ACK for the same captured revision. Other files remain metadata-only.
- If manifest publish is interrupted before file staging, metadata pending may exist without durably queued file bytes; retry settles metadata and recaptures as needed.
- Local sequence state is monotonic and durable in the local outbox DB; an irrecoverably lost local sequence state requires a new source identity (the client does not claim all counter-reset cases are detectable).
- Snapshot is best-effort consistency with final mutation checks, not a filesystem-atomic snapshot.
- The no-follow probe is intended for POSIX platforms providing `O_NOFOLLOW`; Windows behavior is not validated. An unsupported probe fails closed.
