# Project delivery runner (Phase 3 / Phase 5)

[#161](https://github.com/ICEQ-JO/quoli/issues/161) adds an explicit foreground
runner for one already-linked project checkout. It reuses the existing durable
project outbox (`ProjectOutbox.flush` / `status`) and does not change the queue
format, redaction, hook behavior, setup defaults, or SQL contracts.

## Command

```sh
quoli project watch <absolute-repo-path>
```

`watch` is foreground and explicit. It does not install a service, autostart,
machine-wide scanner, or background daemon, and `project setup` does not start it.

## Behavior

- Before opening the outbox, the runner validates the exact canonical Git checkout,
  a delivery-mode project capture policy, and a matching full-project-v1 binding.
- It revalidates while idle and immediately before every flush. If the policy is
  removed or switched to local mode, the binding is missing/changed, the checkout
  becomes unusable, storage fails, or delivery is blocked (authorization/schema),
  the runner stops with a generic diagnostic and does not transmit.
- Pending rows are never reassigned to a new source. The outbox remains scoped to
  the recorded project/source IDs.
- Successful flushes drain further pending batches promptly. Retryable network/service
  failures keep the runner alive and honor the outbox's persisted `retryAt` backoff.
- Empty queues are polled on a bounded interval (no busy-spin) so policy changes and
  shutdown are noticed promptly.

## Stop and limits

- `SIGINT`/`SIGTERM` stop the runner cleanly. If a flush is already in flight, the
  existing outbox fetch timeout (10 seconds) bounds that request; there is no fetch
  cancellation seam in the outbox.
- The foreground process must remain running for idle retries to happen. This command
  is not automatic background reliability or managed OS lifecycle.
- The runner exposes only generic status/stop messages and never prints credentials,
  raw payloads, or raw service errors.
- Validation is synthetic/loopback covered: offline-to-online drain without a later
  hook event, persisted retry timing, lease contention, stop conditions, signals, and
  malformed/unlinked inputs.
