import { validateRepo } from "./connect.ts";
import { git } from "./ingest.ts";
import { nativePath } from "./paths.ts";
import { loadProjectLink, type ProjectLink } from "./project-link.ts";
import { ProjectOutbox } from "./project-outbox.ts";
import { loadProjectPolicy } from "./project-setup.ts";

const DEFAULT_POLL_MS = 2000;
const MIN_POLL_MS = 250;

function canonicalRoot(input: string): string {
  const root = validateRepo(input);
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (!top || nativePath(top) !== root) throw new Error("Not a git repository top level");
  return root;
}

function validateProjectDelivery(rootInput: string) {
  const root = canonicalRoot(rootInput);
  const policy = loadProjectPolicy(root);
  if (!policy || (policy.mode ?? "local") !== "delivery")
    throw new Error("Project delivery is not enabled for this checkout");
  const link = loadProjectLink(root);
  if (!link) throw new Error("No valid project connection for this checkout");
  return { root, link, policy };
}

function bindingKey(link: ProjectLink): string {
  return JSON.stringify({
    version: link.version,
    root: link.root,
    projectId: link.projectId,
    sourceId: link.sourceId,
    credential: link.credential,
    consent: link.consent,
    service: { url: link.service.url, publishableKey: link.service.publishableKey },
  });
}

export interface DeliveryRunnerOptions {
  fetchImpl?: typeof fetch;
  pollMs?: number;
  now?: () => number;
  signal?: AbortSignal;
  onStatus?: (status: ReturnType<ProjectOutbox["status"]>) => void;
}

export async function runProjectDeliveryRunner(
  rootInput: string,
  opts: DeliveryRunnerOptions = {},
): Promise<number> {
  const initial = validateProjectDelivery(rootInput);
  const expected = bindingKey(initial.link);
  const pollMs = Math.max(MIN_POLL_MS, opts.pollMs ?? DEFAULT_POLL_MS);
  const now = opts.now ?? (() => Date.now());
  let outbox: ProjectOutbox | undefined;
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let wakeSleep: (() => void) | undefined;

  const stop = () => {
    stopping = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    wakeSleep?.();
  };
  const onSig = () => {
    stop();
  };
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (stopping || opts.signal?.aborted) {
        resolve();
        return;
      }
      wakeSleep = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        wakeSleep = undefined;
        resolve();
      };
      timer = setTimeout(() => {
        timer = undefined;
        wakeSleep = undefined;
        resolve();
      }, ms);
      // Keep the timer referenced so an explicit foreground watch keeps running.
    });

  process.on("SIGINT", onSig);
  process.on("SIGTERM", onSig);
  opts.signal?.addEventListener("abort", stop, { once: true });
  try {
    outbox = new ProjectOutbox(initial.root);
    console.log(
      JSON.stringify({
        watching: true,
        root: initial.root,
        projectId: initial.link.projectId,
        sourceId: initial.link.sourceId,
      }),
    );

    while (!stopping && !opts.signal?.aborted) {
      const current = validateProjectDelivery(initial.root);
      if (bindingKey(current.link) !== expected) {
        console.error("Project delivery stopped: binding changed");
        return 1;
      }

      const status = outbox.status();
      opts.onStatus?.(status);
      if (status.blocked) {
        console.error("Project delivery stopped: delivery blocked");
        return 1;
      }
      if (status.pending > 0 && status.pendingForSource === 0) {
        console.error("Project delivery stopped: binding changed");
        return 1;
      }

      if (status.pendingForSource > 0) {
        const waitMs = status.retryAt - now();
        if (waitMs > 0) {
          await sleep(Math.min(waitMs, pollMs));
          continue;
        }
        // Revalidate immediately before every flush.
        const beforeFlush = validateProjectDelivery(initial.root);
        if (bindingKey(beforeFlush.link) !== expected) {
          console.error("Project delivery stopped: binding changed");
          return 1;
        }
        const beforePending = status.pendingForSource;
        const after = await outbox.flush({ fetchImpl: opts.fetchImpl });
        opts.onStatus?.(after);
        if (after.blocked) {
          console.error("Project delivery stopped: delivery blocked");
          return 1;
        }
        if (after.pendingForSource > 0) {
          // Success can leave more pending batches; drain promptly.
          // No-progress/lease contention waits a bounded interval to avoid spinning.
          if (after.pendingForSource >= beforePending && after.retryAt <= now()) {
            await sleep(pollMs);
          }
          continue;
        }
        continue;
      }

      await sleep(pollMs);
    }

    return 0;
  } finally {
    opts.signal?.removeEventListener("abort", stop);
    process.off("SIGINT", onSig);
    process.off("SIGTERM", onSig);
    if (timer) clearTimeout(timer);
    try {
      outbox?.close();
    } catch {}
  }
}

export async function projectWatchCli(args: string[]): Promise<number> {
  if (args.length !== 2 || args[0] !== "watch") {
    console.error("Usage: quoli project watch <absolute-repo-path>");
    return 1;
  }
  try {
    return await runProjectDeliveryRunner(args[1]);
  } catch {
    console.error("Project delivery stopped: unavailable");
    return 1;
  }
}
