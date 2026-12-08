import { createHash, randomInt, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  PROJECT_CONTEXT_STATUS,
  type ProjectContextManifest,
  type ProjectContextPublishReply,
} from "../shared/project-context.ts";
import { validateRepo } from "./connect.ts";
import { captureProjectContext } from "./project-context-capture.ts";
import { isSafeContextFilePath, ProjectContextFileOutbox } from "./project-context-files.ts";
import { isManifest, manifestWithinBudget } from "./project-context-manifest.ts";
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
  const authority = JSON.stringify({
    version: link.version,
    root: link.root,
    projectId: link.projectId,
    sourceId: link.sourceId,
    credential: link.credential,
    consent: link.consent,
    service: { url: link.service.url, publishableKey: link.service.publishableKey },
  });
  return createHash("sha256").update(authority).digest("hex");
}

function validRecordedAt(value: string): boolean {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  const t = Date.parse(value);
  return Number.isFinite(t) && new Date(t).toISOString() === value;
}

function validSequence(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 9_007_199_254_740_991
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isReply(value: unknown, link: ProjectLink): value is ProjectContextPublishReply {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.schema_version !== 1) return false;
  if (v.project_id !== link.projectId || v.source_id !== link.sourceId) return false;
  if (typeof v.revision_id !== "string" || !UUID.test(v.revision_id)) return false;
  if (typeof v.revision_digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(v.revision_digest))
    return false;
  if (v.status !== PROJECT_CONTEXT_STATUS) return false;
  if (typeof v.duplicate !== "boolean") return false;
  const keys = Object.keys(v).sort();
  const expected = [
    "duplicate",
    "project_id",
    "revision_digest",
    "revision_id",
    "schema_version",
    "source_id",
    "status",
  ];
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) return false;
  return true;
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
  readonly link: ProjectLink;
  readonly key: string;

  constructor(root: string) {
    this.root = canonicalRoot(root);
    const link = loadProjectLink(this.root);
    if (!link) err("No valid project connection for this checkout");
    if (link.root !== this.root) err("Project connection does not match this checkout");
    if (link.consent !== "full-project-v1") err("Project connection is missing required consent");
    // validate service shape early (no network)
    projectService(link.service);
    this.link = link;
    this.key = bindingKey(link);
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
        binding_key TEXT NOT NULL,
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
      CREATE TABLE IF NOT EXISTS published_receipts (
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        binding_key TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        recorded_at TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        revision_digest TEXT NOT NULL,
        published_at TEXT NOT NULL,
        PRIMARY KEY(project_id, source_id, sequence)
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

  private requireCurrentBinding(): ProjectLink {
    const link = loadProjectLink(this.root);
    if (!link) err("No valid project connection for this checkout");
    if (link.root !== this.root) err("Project connection does not match this checkout");
    if (link.consent !== "full-project-v1") err("Project connection is missing required consent");
    projectService(link.service);
    const key = bindingKey(link);
    if (
      key !== this.key ||
      link.projectId !== this.link.projectId ||
      link.sourceId !== this.link.sourceId
    ) {
      err("Project connection changed; reconnect explicitly");
    }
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
        // Never reassign authority; block old backlog.
        this.db
          .prepare(
            "UPDATE delivery SET attempts=0,retry_at=0,blocked=1,error=?,lease=NULL,lease_until=0 WHERE project_id=? AND source_id=?",
          )
          .run("authorization", link.projectId, link.sourceId);
        this.db.exec("COMMIT");
        err("Project connection changed; reconnect explicitly");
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
    const sameBinding =
      !!link &&
      bindingKey(link) === this.key &&
      link.root === this.root &&
      link.projectId === this.link.projectId &&
      link.sourceId === this.link.sourceId;
    const current = sameBinding
      ? (this.db
          .prepare(
            "SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=? AND binding_key=?",
          )
          .get(this.link.projectId, this.link.sourceId, this.key) as { n: number } | undefined)
      : undefined;
    const state = this.db
      .prepare(
        "SELECT attempts,retry_at,blocked,error FROM delivery WHERE project_id=? AND source_id=?",
      )
      .get(this.link.projectId, this.link.sourceId) as
      | { attempts: number; retry_at: number; blocked: number; error: string | null }
      | undefined;
    const src = this.db
      .prepare(
        "SELECT last_published_digest,last_published_at FROM source_state WHERE project_id=? AND source_id=?",
      )
      .get(this.link.projectId, this.link.sourceId) as
      | { last_published_digest: string | null; last_published_at: string | null }
      | undefined;
    return {
      connected: sameBinding,
      projectId: this.link.projectId,
      sourceId: this.link.sourceId,
      pending: Number(total?.n ?? 0),
      pendingForSource: Number(current?.n ?? 0),
      blocked: !sameBinding || !!state?.blocked,
      lastError: state?.error ?? null,
      retryAt: Number(state?.retry_at ?? 0),
      lastPublishedDigest: src?.last_published_digest ?? null,
      lastPublishedAt: src?.last_published_at ?? null,
    };
  }

  publishedReceiptFor(
    seq: number,
    manifestHash: string,
    recordedAt: string,
  ): { revisionId: string; revisionDigest: string; sequence: number } | null {
    const found = this.publishedReceiptForCapture(manifestHash, recordedAt);
    if (!found || found.sequence !== seq) return null;
    return found;
  }

  publishedReceiptForCapture(
    manifestHash: string,
    recordedAt: string,
  ): { revisionId: string; revisionDigest: string; sequence: number } | null {
    const rows = this.db
      .prepare(
        "SELECT revision_id,revision_digest,sequence,manifest_hash,recorded_at FROM published_receipts WHERE project_id=? AND source_id=? AND binding_key=? AND manifest_hash=? AND recorded_at=? ORDER BY sequence ASC",
      )
      .all(this.link.projectId, this.link.sourceId, this.key, manifestHash, recordedAt) as Array<{
      revision_id: string;
      revision_digest: string;
      sequence: number;
      manifest_hash: string;
      recorded_at: string;
    }>;
    if (rows.length === 0) return null;
    if (rows.length !== 1)
      err("Project context delivery is blocked; resolve the connection before publishing");
    const row = rows[0];
    if (typeof row.revision_id !== "string" || !UUID.test(row.revision_id))
      err("Project context delivery is blocked; resolve the connection before publishing");
    if (
      typeof row.revision_digest !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(row.revision_digest)
    )
      err("Project context delivery is blocked; resolve the connection before publishing");
    if (!validSequence(row.sequence))
      err("Project context delivery is blocked; resolve the connection before publishing");
    return {
      revisionId: row.revision_id,
      revisionDigest: row.revision_digest,
      sequence: Number(row.sequence),
    };
  }

  pendingForCapture(
    manifestHash: string,
    recordedAt: string,
  ): { sequence: number; recorded_at: string; manifest: string } | null {
    const rows = this.db
      .prepare(
        "SELECT sequence,recorded_at,manifest FROM pending WHERE project_id=? AND source_id=? AND binding_key=? ORDER BY sequence ASC",
      )
      .all(this.link.projectId, this.link.sourceId, this.key) as Array<{
      sequence: number;
      recorded_at: string;
      manifest: string;
    }>;
    const matches = rows.filter(
      (r) =>
        String(r.recorded_at) === recordedAt &&
        createHash("sha256").update(String(r.manifest), "utf8").digest("hex") === manifestHash,
    );
    if (matches.length === 0) return null;
    if (matches.length !== 1)
      err("Project context delivery is blocked; resolve the connection before publishing");
    const row = matches[0];
    return {
      sequence: Number(row.sequence),
      recorded_at: String(row.recorded_at),
      manifest: String(row.manifest),
    };
  }

  reserveCapture(
    manifest: ProjectContextManifest,
    recordedAt: string,
    sequence: number,
  ): {
    sequence: number;
    receipt: { revisionId: string; revisionDigest: string; sequence: number } | null;
  } | null {
    this.requireCurrentBinding();
    const hash = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    const lookup = () => {
      const receipt = this.publishedReceiptForCapture(hash, recordedAt);
      const pending = this.pendingForCapture(hash, recordedAt);
      const found = receipt?.sequence ?? pending?.sequence;
      if (found === undefined) return null;
      if (
        (sequence !== 0 && sequence !== found) ||
        (receipt && pending && receipt.sequence !== pending.sequence)
      )
        err("Project context delivery is blocked; resolve the connection before publishing");
      return { sequence: found, receipt };
    };
    const reserved = lookup();
    if (reserved) return reserved;
    if (sequence !== 0)
      err("Project context delivery is blocked; resolve the connection before publishing");
    if (this.status().pending > 0) return null;
    this.stageCaptured(manifest, recordedAt);
    return lookup();
  }

  pendingForCurrentBinding(): { sequence: number; recorded_at: string; manifest: string } | null {
    const row = this.db
      .prepare(
        "SELECT sequence,recorded_at,manifest FROM pending WHERE project_id=? AND source_id=? AND binding_key=? ORDER BY sequence DESC LIMIT 1",
      )
      .get(this.link.projectId, this.link.sourceId, this.key) as
      | { sequence: number; recorded_at: string; manifest: string }
      | undefined;
    return row ?? null;
  }

  stageCaptured(
    manifest: ProjectContextManifest,
    recordedAt: string,
  ): { sequence: number; reused: boolean } {
    const link = this.requireCurrentBinding();
    if (!isManifest(manifest)) err("Manifest is invalid");
    if (!validRecordedAt(recordedAt)) err("Manifest timestamp is invalid");
    const text = JSON.stringify(manifest);
    const bytes = Buffer.byteLength(text, "utf8");
    if (!manifestWithinBudget(text, manifest)) err("Manifest exceeds the supported limit");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.db
        .prepare("SELECT blocked,binding_key FROM delivery WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { blocked: number; binding_key: string } | undefined;
      if (!state) err("Project delivery state is unavailable");
      if (state.binding_key !== this.key) err("Project connection changed; reconnect explicitly");
      if (state.blocked)
        err("Project context delivery is blocked; resolve the connection before publishing");

      const existing = this.db
        .prepare(
          "SELECT sequence, recorded_at, manifest FROM pending WHERE project_id=? AND source_id=? AND binding_key=? ORDER BY sequence DESC LIMIT 1",
        )
        .get(link.projectId, link.sourceId, this.key) as
        | { sequence: number; recorded_at: string; manifest: string }
        | undefined;
      if (existing) {
        // Reuse pending unchanged; never overwrite/resequence.
        this.db.exec("COMMIT");
        return { sequence: Number(existing.sequence), reused: true };
      }
      const pendingTotal = this.db.prepare("SELECT COUNT(*) AS n FROM pending").get() as
        | { n: number }
        | undefined;
      if (Number(pendingTotal?.n ?? 0) > 0)
        err("Project context delivery is blocked; resolve the connection before publishing");

      const row = this.db
        .prepare("SELECT next_sequence FROM source_state WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { next_sequence: number } | undefined;
      const sequence = Number(row?.next_sequence ?? 1);
      if (!validSequence(sequence)) err("Project context delivery state is invalid");
      this.db
        .prepare(
          "INSERT INTO pending(sequence,project_id,source_id,recorded_at,manifest,bytes,created_at,binding_key) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          sequence,
          link.projectId,
          link.sourceId,
          recordedAt,
          text,
          bytes,
          new Date().toISOString(),
          this.key,
        );
      this.db
        .prepare("UPDATE source_state SET next_sequence=? WHERE project_id=? AND source_id=?")
        .run(sequence + 1, link.projectId, link.sourceId);
      this.db.exec("COMMIT");
      return { sequence, reused: false };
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
  } = {}): Promise<
    ContextDeliveryStatus & {
      publishedReceipt?: { revisionId: string; revisionDigest: string; sequence: number };
    }
  > {
    const link = this.requireCurrentBinding();
    const lease = randomUUID();
    const claimed = this.db
      .prepare(`UPDATE delivery SET lease=?,lease_until=?
         WHERE project_id=? AND source_id=? AND blocked=0 AND retry_at<=? AND lease_until<=? AND binding_key=?`)
      .run(lease, now + 30_000, link.projectId, link.sourceId, now, now, this.key);
    if (!claimed.changes) return this.status();
    let failure: Failure | null = null;
    let publishedDigest: string | null = null;
    let publishedAt: string | null = null;
    let publishedReceipt:
      | { revisionId: string; revisionDigest: string; sequence: number }
      | undefined;
    try {
      const row = this.db
        .prepare(
          "SELECT sequence,recorded_at,manifest,binding_key FROM pending WHERE project_id=? AND source_id=? AND binding_key=? ORDER BY sequence LIMIT 1",
        )
        .get(link.projectId, link.sourceId, this.key) as
        | { sequence: number; recorded_at: string; manifest: string; binding_key: string }
        | undefined;
      if (!row) {
        // nothing pending
      } else if (!validSequence(row.sequence) || !validRecordedAt(String(row.recorded_at))) {
        failure = "schema";
      } else {
        let manifest: ProjectContextManifest;
        try {
          manifest = JSON.parse(String(row.manifest)) as ProjectContextManifest;
        } catch {
          manifest = null as unknown as ProjectContextManifest;
        }
        const rowText = String(row.manifest);
        if (!isManifest(manifest) || !manifestWithinBudget(rowText, manifest)) {
          failure = "schema";
        } else {
          // Revalidate full binding authority before every transmission.
          const live = loadProjectLink(this.root);
          if (
            !live ||
            bindingKey(live) !== this.key ||
            live.projectId !== this.link.projectId ||
            live.sourceId !== this.link.sourceId ||
            live.root !== this.root ||
            live.consent !== "full-project-v1"
          ) {
            failure = "authorization";
          } else {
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
              res = null as unknown as Response;
              failure = "network";
            }
            if (!failure && res) {
              if (res.status === 401 || res.status === 403) {
                failure = "authorization";
                await res.body?.cancel().catch(() => {});
              } else {
                let reply: unknown;
                try {
                  reply = await readProjectReply(res);
                } catch {
                  reply = null;
                  failure = "protocol";
                }
                if (!failure) {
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
                  } else if (!isReply(reply, live)) {
                    failure = "protocol";
                  } else {
                    publishedDigest = reply.revision_digest;
                    publishedAt = String(row.recorded_at);
                    this.db.exec("BEGIN IMMEDIATE");
                    try {
                      const active = this.db
                        .prepare(
                          "SELECT lease,binding_key FROM delivery WHERE project_id=? AND source_id=?",
                        )
                        .get(live.projectId, live.sourceId) as
                        | { lease: string | null; binding_key: string }
                        | undefined;
                      if (active?.lease === lease && active.binding_key === this.key) {
                        const manifestHash = createHash("sha256")
                          .update(String(row.manifest), "utf8")
                          .digest("hex");
                        this.db
                          .prepare(
                            "INSERT OR REPLACE INTO published_receipts(project_id,source_id,binding_key,sequence,recorded_at,manifest_hash,revision_id,revision_digest,published_at) VALUES(?,?,?,?,?,?,?,?,?)",
                          )
                          .run(
                            live.projectId,
                            live.sourceId,
                            this.key,
                            Number(row.sequence),
                            String(row.recorded_at),
                            manifestHash,
                            reply.revision_id,
                            reply.revision_digest,
                            String(publishedAt),
                          );
                        const deleted = this.db
                          .prepare(
                            "DELETE FROM pending WHERE project_id=? AND source_id=? AND sequence=? AND binding_key=?",
                          )
                          .run(live.projectId, live.sourceId, Number(row.sequence), this.key);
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
                        if (Number(deleted.changes) > 0) {
                          publishedReceipt = {
                            revisionId: reply.revision_id,
                            revisionDigest: reply.revision_digest,
                            sequence: Number(row.sequence),
                          };
                        } else {
                          // Pending was already removed; recover durable receipt for this same ACK.
                          publishedReceipt = {
                            revisionId: reply.revision_id,
                            revisionDigest: reply.revision_digest,
                            sequence: Number(row.sequence),
                          };
                        }
                      }
                      this.db.exec("COMMIT");
                    } catch (e) {
                      if (this.db.isTransaction) this.db.exec("ROLLBACK");
                      throw e;
                    }
                  }
                }
              }
            }
          }
        }
      }
    } finally {
      if (failure) {
        const attempts =
          Number(
            (
              this.db
                .prepare("SELECT attempts FROM delivery WHERE project_id=? AND source_id=?")
                .get(this.link.projectId, this.link.sourceId) as { attempts: number } | undefined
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
            this.link.projectId,
            this.link.sourceId,
            lease,
          );
      }
      this.db
        .prepare(
          "UPDATE delivery SET lease=NULL,lease_until=0 WHERE project_id=? AND source_id=? AND lease=?",
        )
        .run(this.link.projectId, this.link.sourceId, lease);
    }
    return { ...this.status(), ...(publishedReceipt ? { publishedReceipt } : {}) };
  }

  close() {
    this.db.close();
  }
}

export async function publishProjectContext(
  rootInput: string,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<ContextDeliveryStatus & { sequence: number; digest?: string | null; reused?: boolean }> {
  const root = validateRepo(rootInput);
  // Preflight binding before creating state.
  const link = loadProjectLink(root);
  if (!link) err("No valid project connection for this checkout");
  if (link.root !== root) err("Project connection does not match this checkout");
  if (link.consent !== "full-project-v1") err("Project connection is missing required consent");
  projectService(link.service);

  const files = new ProjectContextFileOutbox(root);
  let fileStatus: ReturnType<ProjectContextFileOutbox["status"]>;
  try {
    fileStatus = files.status();
  } finally {
    files.close();
  }
  const outbox = new ProjectContextOutbox(root);
  try {
    if (fileStatus.pending || fileStatus.blocked) {
      return {
        ...outbox.status(),
        pending: 1,
        pendingForSource: 1,
        blocked: fileStatus.blocked,
        sequence: 0,
        reused: true,
      };
    }
    let sequence: number;
    let reused = false;
    const pending = outbox.pendingForCurrentBinding();
    if (pending) {
      sequence = Number(pending.sequence);
      reused = true;
      // Do not capture or overwrite an existing pending request.
    } else {
      const captured = captureProjectContext(root);
      // Revalidate before persistence.
      const live = loadProjectLink(root);
      if (!live || bindingKey(live) !== bindingKey(link))
        err("Project connection changed; reconnect explicitly");
      const staged = outbox.stageCaptured(captured.manifest, captured.recordedAt);
      sequence = staged.sequence;
      reused = staged.reused;
      // If another process staged concurrently, keep that pending and do not flush a second capture.
      if (staged.reused) {
        const status = outbox.status();
        return { ...status, sequence, digest: status.lastPublishedDigest, reused: true };
      }
    }
    const now = options.now ?? Date.now;
    await outbox.flush({ fetchImpl: options.fetchImpl, now: now() });
    const status = outbox.status();
    return { ...status, sequence, digest: status.lastPublishedDigest, reused };
  } finally {
    outbox.close();
  }
}

export async function publishProjectContextFile(
  rootInput: string,
  requestedPath: string,
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<{
  published: boolean;
  pending: boolean;
  blocked: boolean;
  incomplete: boolean;
  status: "delivered" | "pending" | "blocked" | "mismatch" | "incomplete";
  path: string;
  pendingPath?: string;
  sequence: number | null;
  revisionId: string | null;
  revisionDigest: string | null;
}> {
  const root = validateRepo(rootInput);
  if (!isSafeContextFilePath(requestedPath))
    err("Selected file path is not eligible for publication");
  const path = requestedPath;

  const link = loadProjectLink(root);
  if (!link) err("No valid project connection for this checkout");
  if (link.root !== root) err("Project connection does not match this checkout");
  if (link.consent !== "full-project-v1") err("Project connection is missing required consent");
  projectService(link.service);

  const fileOutbox = new ProjectContextFileOutbox(root);
  const manifestOutbox = new ProjectContextOutbox(root);
  try {
    const now = options.now ?? Date.now;

    const initialFileStatus = fileOutbox.status();
    if (initialFileStatus.blocked) {
      return {
        published: false,
        pending: initialFileStatus.pending,
        blocked: true,
        incomplete: true,
        status: "blocked",
        path,
        sequence: null,
        revisionId: initialFileStatus.pendingRevisionId,
        revisionDigest: null,
      };
    }
    const batchState = fileOutbox.currentBatchState();
    if (batchState) {
      const pendingFiles = batchState.files.filter((f) => !f.delivered);
      if (pendingFiles.length > 0) {
        const sameSingle =
          batchState.files.length === 1 &&
          pendingFiles.length === 1 &&
          pendingFiles[0].path === path &&
          !!batchState.revisionId &&
          !!batchState.revisionDigest;
        if (!sameSingle) {
          const st = fileOutbox.status();
          return {
            published: false,
            pending: true,
            blocked: !!st.blocked,
            incomplete: true,
            status: "mismatch",
            path,
            pendingPath: pendingFiles[0]?.path,
            sequence: null,
            revisionId: batchState.revisionId,
            revisionDigest: batchState.revisionDigest,
          };
        }
      }
    }

    // Retry existing file pending unchanged before any new capture.
    const existingFile = fileOutbox.pendingForCurrentBinding();
    if (existingFile) {
      if (existingFile.path !== path) {
        const st = fileOutbox.status();
        return {
          published: false,
          pending: true,
          blocked: !!st.blocked,
          incomplete: false,
          status: "mismatch",
          path,
          pendingPath: existingFile.path,
          sequence: null,
          revisionId: existingFile.revisionId,
          revisionDigest: existingFile.revisionDigest,
        };
      }
      const flushed = await fileOutbox.flush({ fetchImpl: options.fetchImpl, now: now() });
      const delivered = !!flushed.deliveredReceipt;
      return {
        published: delivered,
        pending: !delivered,
        blocked: !!flushed.blocked,
        incomplete: !delivered,
        status: delivered ? "delivered" : flushed.blocked ? "blocked" : "pending",
        path,
        sequence: null,
        revisionId: existingFile.revisionId,
        revisionDigest: existingFile.revisionDigest,
      };
    }

    // Settle any prior metadata pending before capturing a new file.
    await manifestOutbox.flush({ fetchImpl: options.fetchImpl, now: now() });
    const afterSettle = manifestOutbox.status();
    if (afterSettle.blocked || afterSettle.pendingForSource > 0) {
      return {
        published: false,
        pending: afterSettle.pendingForSource > 0,
        blocked: !!afterSettle.blocked,
        incomplete: true,
        status: afterSettle.blocked ? "blocked" : "incomplete",
        path,
        sequence: null,
        revisionId: null,
        revisionDigest: null,
      };
    }

    // Capture manifest + selected file bytes together (single pass).
    const captured = captureProjectContext(root, { selectPath: path });
    if (!captured.selectedFile) err("Selected file is not eligible for publication");

    // Revalidate before persistence.
    const live = loadProjectLink(root);
    if (!live || bindingKey(live) !== bindingKey(link))
      err("Project connection changed; reconnect explicitly");

    const staged = manifestOutbox.stageCaptured(captured.manifest, captured.recordedAt);
    if (staged.reused) {
      // Another process won/reused a different pending; do not attach selected bytes.
      const st = manifestOutbox.status();
      return {
        published: false,
        pending: st.pendingForSource > 0,
        blocked: !!st.blocked,
        incomplete: true,
        status: st.blocked ? "blocked" : "incomplete",
        path,
        sequence: staged.sequence,
        revisionId: null,
        revisionDigest: null,
      };
    }

    const manifestFlush = await manifestOutbox.flush({ fetchImpl: options.fetchImpl, now: now() });
    const receipt = manifestFlush.publishedReceipt;
    if (!receipt || receipt.sequence !== staged.sequence) {
      const st = manifestOutbox.status();
      return {
        published: false,
        pending: st.pendingForSource > 0,
        blocked: !!st.blocked,
        incomplete: true,
        status: st.blocked ? "blocked" : "incomplete",
        path,
        sequence: staged.sequence,
        revisionId: null,
        revisionDigest: null,
      };
    }

    // Revalidate authority before staging file against the receipt.
    const post = loadProjectLink(root);
    if (!post || bindingKey(post) !== bindingKey(link))
      err("Project connection changed; reconnect explicitly");

    fileOutbox.stage({
      revisionId: receipt.revisionId,
      revisionDigest: receipt.revisionDigest,
      path: captured.selectedFile.path,
      contentText: captured.selectedFile.contentText,
    });
    const fileFlush = await fileOutbox.flush({ fetchImpl: options.fetchImpl, now: now() });
    const delivered = !!fileFlush.deliveredReceipt;
    return {
      published: delivered,
      pending: !delivered,
      blocked: !!fileFlush.blocked,
      incomplete: !delivered,
      status: delivered ? "delivered" : fileFlush.blocked ? "blocked" : "pending",
      path,
      sequence: receipt.sequence,
      revisionId: receipt.revisionId,
      revisionDigest: receipt.revisionDigest,
    };
  } finally {
    fileOutbox.close();
    manifestOutbox.close();
  }
}

type FileBatchState = NonNullable<ReturnType<ProjectContextFileOutbox["currentBatchState"]>>;
type BatchPublishStatus = "delivered" | "pending" | "blocked" | "mismatch" | "incomplete";

export async function publishProjectContextFiles(
  rootInput: string,
  requestedPaths: string[],
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
) {
  const root = validateRepo(rootInput);
  if (!Array.isArray(requestedPaths) || requestedPaths.length < 1 || requestedPaths.length > 32)
    err("Selected file list is not eligible for publication");
  for (const path of requestedPaths)
    if (!isSafeContextFilePath(path)) err("Selected file path is not eligible for publication");
  if (new Set(requestedPaths).size !== requestedPaths.length)
    err("Selected file list contains duplicate paths");
  const paths = [...requestedPaths].sort((a, b) => Buffer.from(a).compare(Buffer.from(b)));
  const link = loadProjectLink(root);
  if (!link) err("No valid project connection for this checkout");
  if (link.root !== root) err("Project connection does not match this checkout");
  if (link.consent !== "full-project-v1") err("Project connection is missing required consent");
  projectService(link.service);

  const outcome = (batch: FileBatchState | null, status: BatchPublishStatus) => ({
    published: status === "delivered",
    pending: status !== "delivered",
    blocked: status === "blocked",
    incomplete: status !== "delivered",
    status,
    paths,
    deliveredPaths: batch?.files.filter((f) => f.delivered).map((f) => f.path) ?? [],
    pendingPaths: batch?.files.filter((f) => !f.delivered).map((f) => f.path) ?? paths,
    sequence: batch?.sequence || null,
    revisionId: batch?.revisionId ?? null,
    revisionDigest: batch?.revisionDigest ?? null,
  });
  const manifestOutbox = new ProjectContextOutbox(root);
  const fileOutbox = new ProjectContextFileOutbox(root);
  const flushOptions = () => ({ fetchImpl: options.fetchImpl, now: (options.now ?? Date.now)() });
  try {
    let batch = fileOutbox.currentBatchState();
    const initialStatus = fileOutbox.status();
    if (initialStatus.blocked) return outcome(batch, "blocked");
    if (batch) {
      if (batch.files.length !== paths.length || batch.files.some((f, i) => f.path !== paths[i]))
        return outcome(batch, "mismatch");
      // A legacy single-file journal has no batch capture to reserve; it still flushes below.
    } else {
      if (initialStatus.pending) return outcome(null, "mismatch");
      if (manifestOutbox.status().pending > 0) return outcome(null, "incomplete");
      const captured = captureProjectContext(root, { selectPaths: paths });
      if (!captured.selectedFiles || captured.selectedFiles.length !== paths.length)
        err("Selected file is not eligible for publication");
      const manifestJson = JSON.stringify(captured.manifest);
      fileOutbox.stageBatch({
        captureId: randomUUID(),
        manifestJson,
        manifestHash: createHash("sha256").update(manifestJson).digest("hex"),
        recordedAt: captured.recordedAt,
        sequence: 0,
        files: captured.selectedFiles,
      });
      batch = fileOutbox.currentBatchState();
    }
    if (!batch) return outcome(null, "blocked");
    if (!batch.revisionId) {
      const reserved = manifestOutbox.reserveCapture(
        JSON.parse(batch.manifestJson),
        batch.recordedAt,
        batch.sequence,
      );
      if (!reserved) return outcome(batch, "mismatch");
      if (batch.sequence === 0) {
        fileOutbox.stageBatch({
          captureId: batch.captureId,
          manifestJson: batch.manifestJson,
          manifestHash: batch.manifestHash,
          recordedAt: batch.recordedAt,
          sequence: reserved.sequence,
          files: batch.files.map((f) => ({ path: f.path, contentText: f.contentText })),
        });
        batch = fileOutbox.currentBatchState();
        if (!batch) return outcome(null, "blocked");
      }
      let receipt = reserved.receipt;
      if (!receipt) {
        await manifestOutbox.flush(flushOptions());
        receipt = manifestOutbox.publishedReceiptFor(
          batch.sequence,
          batch.manifestHash,
          batch.recordedAt,
        );
      }
      if (!receipt) return outcome(batch, manifestOutbox.status().blocked ? "blocked" : "pending");
      fileOutbox.bindBatchRevision(batch.captureId, receipt.revisionId, receipt.revisionDigest);
      batch = fileOutbox.currentBatchState();
      if (!batch) return outcome(null, "blocked");
    }
    const captureId = batch.captureId;
    for (let i = 0; i < paths.length; i++) {
      const current = fileOutbox.currentBatchState();
      if (!current) return outcome(batch, fileOutbox.status().blocked ? "blocked" : "pending");
      if (current.captureId !== captureId) return outcome(batch, "blocked");
      const next = current.files.find((f) => !f.delivered);
      if (!next) return outcome(current, "blocked");
      const flushed = await fileOutbox.flush(flushOptions());
      const receipt = flushed.deliveredReceipt;
      if (
        receipt &&
        receipt.revisionId === current.revisionId &&
        receipt.revisionDigest === current.revisionDigest &&
        receipt.path === next.path
      ) {
        batch = {
          ...current,
          files: current.files.map((f) => (f.path === next.path ? { ...f, delivered: true } : f)),
        };
        if (batch.files.every((f) => f.delivered)) return outcome(batch, "delivered");
      } else {
        return outcome(
          fileOutbox.currentBatchState() ?? current,
          flushed.blocked ? "blocked" : "pending",
        );
      }
    }
    return outcome(batch, "pending");
  } finally {
    fileOutbox.close();
    manifestOutbox.close();
  }
}

export async function projectContextCli(args: string[]): Promise<number> {
  if (args.length === 2 && args[0] === "publish") {
    try {
      const result = await publishProjectContext(args[1]);
      const published =
        result.lastPublishedDigest !== null && result.pendingForSource === 0 && !result.blocked;
      console.log(
        JSON.stringify({
          published,
          pending: result.pendingForSource > 0,
          blocked: result.blocked,
          status: published ? PROJECT_CONTEXT_STATUS : "pending",
          sequence: result.sequence,
          digest: result.lastPublishedDigest,
        }),
      );
      return published ? 0 : 1;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Project context publish unavailable";
      const safe = new Set([
        "No valid project connection for this checkout",
        "Project connection is missing required consent",
        "Project connection does not match this checkout",
        "Project delivery state is unavailable",
        "Project connection changed; reconnect explicitly",
        "Project context delivery is blocked; resolve the connection before publishing",
        "Manifest exceeds the supported limit",
        "Manifest is invalid",
        "Manifest timestamp is invalid",
        "Checkout inventory exceeds the supported limit",
        "Checkout changed during capture; retry the publish",
        "Unable to inspect checkout status",
        "Unable to inspect tracked files",
        "Not a git repository top level",
        "Unsupported checkout state",
        "Checkout contains a path that cannot be represented safely",
        "Checkout inventory is invalid",
        "Checkout cannot be captured safely on this platform",
      ]);
      console.error(safe.has(msg) ? msg : "Project context publish unavailable");
      return 1;
    }
  }

  if (args.length >= 3 && args[0] === "publish-files") {
    try {
      const root = args[1];
      const selected = args.slice(2);
      const result = await publishProjectContextFiles(root, selected);
      console.log(
        JSON.stringify({
          published: result.published,
          pending: result.pending,
          blocked: result.blocked,
          incomplete: result.incomplete,
          status: result.status,
          sequence: result.sequence,
          revision_id: result.revisionId,
          revision_digest: result.revisionDigest,
          paths: result.paths,
          delivered_paths: result.deliveredPaths,
          pending_paths: result.pendingPaths,
        }),
      );
      return result.published ? 0 : 1;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Project context publish unavailable";
      const safe = new Set([
        "No valid project connection for this checkout",
        "Project connection is missing required consent",
        "Project connection does not match this checkout",
        "Project delivery state is unavailable",
        "Project connection changed; reconnect explicitly",
        "Project context delivery is blocked; resolve the connection before publishing",
        "Project file delivery is blocked; resolve the connection before publishing",
        "A different file delivery is already pending",
        "Manifest exceeds the supported limit",
        "Manifest is invalid",
        "Manifest timestamp is invalid",
        "Checkout inventory exceeds the supported limit",
        "Checkout changed during capture; retry the publish",
        "Unable to inspect checkout status",
        "Unable to inspect tracked files",
        "Not a git repository top level",
        "Unsupported checkout state",
        "Checkout contains a path that cannot be represented safely",
        "Checkout inventory is invalid",
        "Checkout cannot be captured safely on this platform",
        "Selected file path is not eligible for publication",
        "Selected file is not eligible for publication",
        "Selected file list is not eligible for publication",
        "Selected file list contains duplicate paths",
        "File content is invalid",
        "File content exceeds the supported limit",
        "Selected file content exceeds the supported limit",
        "Revision id is invalid",
        "Revision digest is invalid",
        "Capture identity is invalid",
        "Project file delivery is unavailable",
      ]);
      console.error(safe.has(msg) ? msg : "Project context publish unavailable");
      return 1;
    }
  }
  if (args.length === 3 && args[0] === "publish-file") {
    try {
      const result = await publishProjectContextFile(args[1], args[2]);
      console.log(
        JSON.stringify({
          published: result.published,
          pending: result.pending,
          blocked: result.blocked,
          incomplete: result.incomplete,
          status: result.status,
          path: result.path,
          ...(result.pendingPath ? { pendingPath: result.pendingPath } : {}),
          sequence: result.sequence,
          revisionId: result.revisionId,
          revisionDigest: result.revisionDigest,
        }),
      );
      return result.published ? 0 : 1;
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Project context file publish unavailable";
      const safe = new Set([
        "No valid project connection for this checkout",
        "Project connection is missing required consent",
        "Project connection does not match this checkout",
        "Project delivery state is unavailable",
        "Project connection changed; reconnect explicitly",
        "Project context delivery is blocked; resolve the connection before publishing",
        "Project file delivery is blocked; resolve the connection before publishing",
        "A different file delivery is already pending",
        "Manifest exceeds the supported limit",
        "Manifest is invalid",
        "Manifest timestamp is invalid",
        "Checkout inventory exceeds the supported limit",
        "Checkout changed during capture; retry the publish",
        "Unable to inspect checkout status",
        "Unable to inspect tracked files",
        "Not a git repository top level",
        "Unsupported checkout state",
        "Checkout contains a path that cannot be represented safely",
        "Checkout inventory is invalid",
        "Checkout cannot be captured safely on this platform",
        "Selected file path is not eligible for publication",
        "Selected file is not eligible for publication",
        "File content is invalid",
        "File content exceeds the supported limit",
        "Revision id is invalid",
        "Revision digest is invalid",
      ]);
      console.error(safe.has(msg) ? msg : "Project context file publish unavailable");
      return 1;
    }
  }

  console.error(
    "Usage: quoli project context publish <absolute-repo-path> | publish-file <absolute-repo-path> <repo-relative-path>",
  );
  return 1;
}
