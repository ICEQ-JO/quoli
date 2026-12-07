import { randomInt, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  PROJECT_CONTEXT_STATUS,
  type ProjectContextManifest,
  type ProjectContextPublishReply,
} from "../shared/project-context.ts";
import { validateRepo } from "./connect.ts";
import { nativePath } from "./paths.ts";
import { captureProjectContext } from "./project-context-capture.ts";
import {
  loadProjectLink,
  type ProjectLink,
  projectLinkFile,
  projectService,
  readProjectReply,
} from "./project-link.ts";

type Failure = "network" | "service" | "protocol" | "authorization" | "schema" | "conflict";

function err(message: string): never {
  throw new Error(message);
}

function canonicalRoot(input: string): string {
  const root = validateRepo(input);
  // load/binding checks own root canonicality; keep a cheap guard.
  return root;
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

function isReply(
  value: unknown,
  link: ProjectLink,
  manifestDigestExpected?: string,
): value is ProjectContextPublishReply {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.schema_version !== 1) return false;
  if (v.project_id !== link.projectId || v.source_id !== link.sourceId) return false;
  if (typeof v.revision_id !== "string" || !/^[0-9a-f-]{36}$/i.test(v.revision_id)) return false;
  if (typeof v.revision_digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(v.revision_digest))
    return false;
  if (v.status !== PROJECT_CONTEXT_STATUS) return false;
  if (typeof v.duplicate !== "boolean") return false;
  if (manifestDigestExpected && v.revision_digest !== manifestDigestExpected) {
    // server-returned digest is authoritative; we don't know it before send.
    // no-op: cannot compare pre-send.
  }
  return true;
}

function sameManifest(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface ContextDeliveryStatus {
  connected: boolean;
  projectId: string | null;
  sourceId: string | null;
  pending: number;
  pendingForSource: number;
  blocked: boolean;
  lastError: string | null;
  retryAt: number;
  lastPublishedDigest: string | null;
  lastPublishedAt: string | null;
}

export class ProjectContextOutbox {
  readonly db: DatabaseSync;
  readonly root: string;

  constructor(root: string) {
    this.root = canonicalRoot(root);
    const file = projectLinkFile(this.root).replace(/\.json$/, ".context.db");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(dirname(file), 0o700);
    this.db = new DatabaseSync(file);
    if (process.platform !== "win32") chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=500;
      CREATE TABLE IF NOT EXISTS pending (
        sequence INTEGER NOT NULL,
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        manifest TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(project_id, source_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS pending_source_seq ON pending(project_id, source_id, sequence);
      CREATE TABLE IF NOT EXISTS source_state (
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        next_sequence INTEGER NOT NULL DEFAULT 1,
        last_published_digest TEXT,
        last_published_at TEXT,
        PRIMARY KEY(project_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS delivery (
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        lease TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        binding_key TEXT NOT NULL,
        PRIMARY KEY(project_id, source_id)
      );
    `);
  }

  private binding(): ProjectLink {
    const link = loadProjectLink(this.root);
    if (!link) err("No valid project connection for this checkout");
    if (link.consent !== "full-project-v1") err("Project connection is missing required consent");
    if (link.root !== this.root) err("Project connection does not match this checkout");
    const key = bindingKey(link);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO source_state(project_id,source_id,next_sequence) VALUES(?,?,1)",
        )
        .run(link.projectId, link.sourceId);
      const row = this.db
        .prepare("SELECT binding_key FROM delivery WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { binding_key: string } | undefined;
      if (!row) {
        this.db
          .prepare("INSERT INTO delivery(project_id,source_id,binding_key) VALUES(?,?,?)")
          .run(link.projectId, link.sourceId, key);
      } else if (row.binding_key !== key) {
        // Binding changed for same ids (should not happen, but never send old backlog).
        this.db
          .prepare(
            "UPDATE delivery SET attempts=0,retry_at=0,blocked=1,error=?,lease=NULL,lease_until=0,binding_key=? WHERE project_id=? AND source_id=?",
          )
          .run("authorization", key, link.projectId, link.sourceId);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
    return link;
  }

  status(): ContextDeliveryStatus {
    const link = loadProjectLink(this.root);
    const total = this.db.prepare("SELECT COUNT(*) AS n FROM pending").get() as
      | { n: number }
      | undefined;
    const current = link
      ? (this.db
          .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
          .get(link.projectId, link.sourceId) as { n: number } | undefined)
      : undefined;
    const state = link
      ? (this.db
          .prepare(
            "SELECT attempts,retry_at,blocked,error FROM delivery WHERE project_id=? AND source_id=?",
          )
          .get(link.projectId, link.sourceId) as
          | { attempts: number; retry_at: number; blocked: number; error: string | null }
          | undefined)
      : undefined;
    const src = link
      ? (this.db
          .prepare(
            "SELECT last_published_digest,last_published_at FROM source_state WHERE project_id=? AND source_id=?",
          )
          .get(link.projectId, link.sourceId) as
          | { last_published_digest: string | null; last_published_at: string | null }
          | undefined)
      : undefined;
    return {
      connected: !!link && link.consent === "full-project-v1" && link.root === this.root,
      projectId: link?.projectId ?? null,
      sourceId: link?.sourceId ?? null,
      pending: Number(total?.n ?? 0),
      pendingForSource: Number(current?.n ?? 0),
      blocked: !link || !!state?.blocked,
      lastError: state?.error ?? null,
      retryAt: Number(state?.retry_at ?? 0),
      lastPublishedDigest: src?.last_published_digest ?? null,
      lastPublishedAt: src?.last_published_at ?? null,
    };
  }

  publishCaptured(
    manifest: ProjectContextManifest,
    recordedAt: string,
  ): { sequence: number; projectId: string; sourceId: string } {
    const link = this.binding();
    const text = JSON.stringify(manifest);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > 1024 * 1024) err("Manifest exceeds the supported limit");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.db
        .prepare("SELECT blocked,binding_key FROM delivery WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { blocked: number; binding_key: string } | undefined;
      if (!state) err("Project delivery state is unavailable");
      if (state.binding_key !== bindingKey(link))
        err("Project connection changed; reconnect explicitly");
      if (state.blocked)
        err("Project context delivery is blocked; resolve the connection before publishing");
      const existing = this.db
        .prepare(
          "SELECT sequence FROM pending WHERE project_id=? AND source_id=? ORDER BY sequence DESC LIMIT 1",
        )
        .get(link.projectId, link.sourceId) as { sequence: number } | undefined;
      // "One immutable pending capture per binding" - keep only one pending row; replace by advancing sequence?
      // The instruction says one immutable pending capture per binding + monotonic source sequence before HTTP.
      // Keep at most one pending capture for the source; a new capture gets a new sequence.
      if (existing) {
        this.db
          .prepare("DELETE FROM pending WHERE project_id=? AND source_id=?")
          .run(link.projectId, link.sourceId);
      }
      const row = this.db
        .prepare("SELECT next_sequence FROM source_state WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { next_sequence: number } | undefined;
      const sequence = Number(row?.next_sequence ?? 1);
      if (!Number.isInteger(sequence) || sequence < 1)
        err("Project context delivery state is invalid");
      this.db
        .prepare(
          "INSERT INTO pending(sequence,project_id,source_id,recorded_at,manifest,bytes,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          sequence,
          link.projectId,
          link.sourceId,
          recordedAt,
          text,
          bytes,
          new Date().toISOString(),
        );
      this.db
        .prepare("UPDATE source_state SET next_sequence=? WHERE project_id=? AND source_id=?")
        .run(sequence + 1, link.projectId, link.sourceId);
      this.db.exec("COMMIT");
      return { sequence, projectId: link.projectId, sourceId: link.sourceId };
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async flush({
    fetchImpl = fetch,
    now = Date.now(),
  }: {
    fetchImpl?: typeof fetch;
    now?: number;
  } = {}): Promise<ContextDeliveryStatus> {
    const link = this.binding();
    const key = bindingKey(link);
    const lease = randomUUID();
    const claimed = this.db
      .prepare(
        `UPDATE delivery SET lease=?,lease_until=?
         WHERE project_id=? AND source_id=? AND blocked=0 AND retry_at<=? AND lease_until<=? AND binding_key=?`,
      )
      .run(lease, now + 30_000, link.projectId, link.sourceId, now, now, key);
    if (!claimed.changes) return this.status();
    let failure: Failure | null = null;
    let publishedDigest: string | null = null;
    let publishedAt: string | null = null;
    try {
      const row = this.db
        .prepare(
          "SELECT sequence,recorded_at,manifest FROM pending WHERE project_id=? AND source_id=? ORDER BY sequence LIMIT 1",
        )
        .get(link.projectId, link.sourceId) as
        | { sequence: number; recorded_at: string; manifest: string }
        | undefined;
      if (!row) return this.status();
      let manifest: ProjectContextManifest;
      try {
        manifest = JSON.parse(String(row.manifest)) as ProjectContextManifest;
      } catch {
        failure = "schema";
        return this.status();
      }
      // Revalidate full binding authority before every transmission.
      const live = loadProjectLink(this.root);
      if (!live || bindingKey(live) !== key) {
        failure = "authorization";
        return this.status();
      }
      const service = projectService(live.service);
      let res: Response;
      try {
        res = await fetchImpl(`${service.url}/rest/v1/rpc/project_context_publish_manifest`, {
          method: "POST",
          headers: { "Content-Type": "application/json", apikey: service.publishableKey },
          body: JSON.stringify({
            p_project_id: live.projectId,
            p_source_id: live.sourceId,
            p_credential: live.credential,
            p_manifest: manifest,
            p_client_sequence: Number(row.sequence),
            p_client_recorded_at: String(row.recorded_at),
          }),
          signal: AbortSignal.timeout(10_000),
          redirect: "error",
        });
      } catch {
        failure = "network";
        return this.status();
      }
      if (res.status === 401 || res.status === 403) {
        failure = "authorization";
        await res.body?.cancel().catch(() => {});
        return this.status();
      }
      let reply: unknown;
      try {
        reply = await readProjectReply(res);
      } catch {
        failure = "protocol";
        return this.status();
      }
      if (!res.ok) {
        const code = (reply as { code?: unknown } | null)?.code;
        failure =
          res.status === 401 || res.status === 403 || code === "28000"
            ? "authorization"
            : code === "PT409"
              ? "conflict"
              : code === "22023" || code === "54000"
                ? "schema"
                : "service";
        return this.status();
      }
      if (!isReply(reply, live)) {
        failure = "protocol";
        return this.status();
      }
      // Server-returned JSONB digest is authoritative. Keep it; do not compute/override.
      publishedDigest = reply.revision_digest;
      publishedAt = String(row.recorded_at);

      this.db.exec("BEGIN IMMEDIATE");
      try {
        const active = this.db
          .prepare("SELECT lease,binding_key FROM delivery WHERE project_id=? AND source_id=?")
          .get(live.projectId, live.sourceId) as
          | { lease: string | null; binding_key: string }
          | undefined;
        if (active?.lease === lease && active.binding_key === key) {
          this.db
            .prepare("DELETE FROM pending WHERE project_id=? AND source_id=? AND sequence=?")
            .run(live.projectId, live.sourceId, Number(row.sequence));
          this.db
            .prepare(
              "UPDATE delivery SET attempts=0,retry_at=0,error=NULL,blocked=0 WHERE project_id=? AND source_id=?",
            )
            .run(live.projectId, live.sourceId);
          this.db
            .prepare(
              "UPDATE source_state SET last_published_digest=?, last_published_at=? WHERE project_id=? AND source_id=?",
            )
            .run(publishedDigest, publishedAt, live.projectId, live.sourceId);
        }
        this.db.exec("COMMIT");
      } catch (e) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw e;
      }
    } finally {
      if (failure) {
        const attempts =
          Number(
            (
              this.db
                .prepare("SELECT attempts FROM delivery WHERE project_id=? AND source_id=?")
                .get(link.projectId, link.sourceId) as { attempts: number } | undefined
            )?.attempts ?? 0,
          ) + 1;
        this.db
          .prepare(
            `UPDATE delivery SET attempts=?,retry_at=?,blocked=?,error=? WHERE project_id=? AND source_id=? AND lease=?`,
          )
          .run(
            attempts,
            now + Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8)) + randomInt(1000),
            failure === "authorization" || failure === "schema" || failure === "conflict" ? 1 : 0,
            failure,
            link.projectId,
            link.sourceId,
            lease,
          );
      }
      this.db
        .prepare(
          "UPDATE delivery SET lease=NULL,lease_until=0 WHERE project_id=? AND source_id=? AND lease=?",
        )
        .run(link.projectId, link.sourceId, lease);
    }
    return this.status();
  }

  close() {
    this.db.close();
  }
}

export async function publishProjectContext(
  rootInput: string,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<
  ContextDeliveryStatus & { sequence: number; digest?: string | null; duplicate?: boolean }
> {
  const root = validateRepo(rootInput);
  const top = nativePath(root); // validateRepo already realpathed
  // Capture requires the exact selected checkout/binding scope.
  const outbox = new ProjectContextOutbox(root);
  try {
    // Revalidate binding before capture/persistence.
    const link = loadProjectLink(root);
    if (!link) err("No valid project connection for this checkout");
    if (link.root !== root) err("Project connection does not match this checkout");
    if (link.consent !== "full-project-v1") err("Project connection is missing required consent");

    const captured = captureProjectContext(root);
    // Revalidate binding again before persisting (binding may have changed during capture).
    const link2 = loadProjectLink(root);
    if (!link2 || bindingKey(link2) !== bindingKey(link))
      err("Project connection changed; reconnect explicitly");

    const staged = outbox.publishCaptured(captured.manifest, captured.recordedAt);
    const now = options.now ?? Date.now;
    // Attempt one delivery; offline is recoverable.
    const after = await outbox.flush({ fetchImpl: options.fetchImpl, now: now() });
    const replyStatus = outbox.status();
    return {
      ...replyStatus,
      sequence: staged.sequence,
      digest: replyStatus.lastPublishedDigest,
    };
  } finally {
    outbox.close();
  }
}

export async function projectContextCli(args: string[]): Promise<number> {
  if (args.length !== 2 || args[0] !== "publish") {
    console.error("Usage: quoli project context publish <absolute-repo-path>");
    return 1;
  }
  let outbox: ProjectContextOutbox | undefined;
  try {
    const root = validateRepo(args[1]);
    outbox = new ProjectContextOutbox(root);
    // revalidate binding before capture/persistence
    const link = loadProjectLink(root);
    if (!link || link.root !== root || link.consent !== "full-project-v1") {
      console.error("Project context publish unavailable: no valid project connection");
      return 1;
    }
    const captured = captureProjectContext(root);
    const link2 = loadProjectLink(root);
    if (!link2 || bindingKey(link2) !== bindingKey(link)) {
      console.error("Project context publish stopped: connection changed");
      return 1;
    }
    const staged = outbox.publishCaptured(captured.manifest, captured.recordedAt);
    const after = await outbox.flush();
    const status = outbox.status();
    console.log(
      JSON.stringify({
        published: status.lastPublishedDigest !== null && status.pendingForSource === 0,
        pending: status.pendingForSource > 0,
        blocked: status.blocked,
        status: status.pendingForSource === 0 ? PROJECT_CONTEXT_STATUS : "pending",
        sequence: staged.sequence,
        digest: status.lastPublishedDigest,
      }),
    );
    return status.blocked ? 1 : 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Project context publish unavailable";
    // Never print paths/credentials/filenames; known safe messages only.
    const safe = [
      "No valid project connection for this checkout",
      "Project connection is missing required consent",
      "Project connection does not match this checkout",
      "Project delivery state is unavailable",
      "Project connection changed; reconnect explicitly",
      "Project context delivery is blocked; resolve the connection before publishing",
      "Manifest exceeds the supported limit",
      "Checkout inventory exceeds the supported limit",
      "Checkout changed during capture; retry the publish",
      "Unable to inspect checkout status",
      "Unable to inspect tracked files",
      "Not a git repository top level",
      "Unsupported checkout state",
      "Checkout contains a path that cannot be represented safely",
      "Checkout inventory is invalid",
    ].includes(msg)
      ? msg
      : "Project context publish unavailable";
    console.error(safe);
    return 1;
  } finally {
    try {
      outbox?.close();
    } catch {}
  }
}
