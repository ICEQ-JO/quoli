import { createHash, randomInt, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROJECT_CONTEXT_MAX_FILE_BYTES } from "../shared/project-context.ts";
import { validateRepo } from "./connect.ts";
import {
  loadProjectLink,
  type ProjectLink,
  projectLinkFile,
  projectService,
  readProjectReply,
} from "./project-link.ts";
import { redact } from "./redact.ts";

type Failure = "network" | "service" | "protocol" | "authorization" | "schema" | "conflict";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;

function err(message: string): never {
  throw new Error(message);
}

function canonicalRoot(input: string): string {
  return validateRepo(input);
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

function redactionStable(path: string): boolean {
  return redact(path) === path;
}

function sensitiveManifestPath(path: string): boolean {
  const parts = path.split("/");
  for (const p of parts) if (p.toLowerCase() === ".git") return true;
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  if (base.startsWith(".env")) return true;
  if (base.startsWith("id_rsa")) return true;
  if (base.startsWith("id_ed25519")) return true;
  if (["credentials", "credentials.json", "secrets", "secrets.json"].includes(base)) return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  return false;
}

export function isSafeContextFilePath(path: unknown): path is string {
  if (typeof path !== "string" || !path || [...path].length > 512) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in paths
  if (/[\x00-\x1f\x7f\\:]/.test(path) || path.startsWith("/")) return false;
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  if (!redactionStable(path)) return false;
  if (sensitiveManifestPath(path)) return false;
  return true;
}

function wellFormed(text: string): boolean {
  return (text as string & { isWellFormed: () => boolean }).isWellFormed();
}

function hasNul(text: string): boolean {
  return text.includes("\0");
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function validPendingRow(row: PendingRow, link: ProjectLink, key: string): boolean {
  if (row.project_id !== link.projectId || row.source_id !== link.sourceId) return false;
  if (row.binding_key !== key) return false;
  if (typeof row.revision_id !== "string" || !UUID.test(row.revision_id)) return false;
  if (typeof row.revision_digest !== "string" || !DIGEST.test(row.revision_digest)) return false;
  if (!isSafeContextFilePath(row.path) || !wellFormed(row.path)) return false;
  if (
    typeof row.content_text !== "string" ||
    !wellFormed(row.content_text) ||
    hasNul(row.content_text)
  )
    return false;
  const bytes = Buffer.byteLength(row.content_text, "utf8");
  if (bytes > PROJECT_CONTEXT_MAX_FILE_BYTES) return false;
  if (typeof row.bytes !== "number" || !Number.isInteger(row.bytes) || row.bytes !== bytes)
    return false;
  if (typeof row.client_content_sha256 !== "string" || !HEX64.test(row.client_content_sha256))
    return false;
  if (row.client_content_sha256 !== sha256Hex(row.content_text)) return false;
  // Immutable request: stored content must already be redaction-stable.
  if (redact(row.content_text) !== row.content_text) return false;
  if (typeof row.created_at !== "string" || !row.created_at) return false;
  return true;
}

export interface ProjectContextFileRequest {
  revisionId: string;
  revisionDigest: string;
  path: string;
  contentText: string;
}

export interface ProjectContextFileAck {
  schema_version: 1;
  project_id: string;
  source_id: string;
  revision_id: string;
  path: string;
  status: "admitted";
  duplicate: boolean;
  stored_sha256: string;
  client_content_sha256: string;
  redaction_applied: boolean;
  size_bytes: number;
}

function isAck(value: unknown, link: ProjectLink, req: PendingRow): value is ProjectContextFileAck {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort();
  const expected = [
    "client_content_sha256",
    "duplicate",
    "path",
    "project_id",
    "redaction_applied",
    "revision_id",
    "schema_version",
    "size_bytes",
    "source_id",
    "status",
    "stored_sha256",
  ];
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) return false;
  if (v.schema_version !== 1) return false;
  if (v.project_id !== link.projectId || v.source_id !== link.sourceId) return false;
  if (v.revision_id !== req.revision_id || v.path !== req.path) return false;
  if (v.status !== "admitted") return false;
  if (typeof v.duplicate !== "boolean") return false;
  if (v.client_content_sha256 !== req.client_content_sha256) return false;
  if (typeof v.stored_sha256 !== "string" || !HEX64.test(v.stored_sha256)) return false;
  if (typeof v.redaction_applied !== "boolean") return false;
  if (
    typeof v.size_bytes !== "number" ||
    !Number.isInteger(v.size_bytes) ||
    v.size_bytes < 0 ||
    v.size_bytes > PROJECT_CONTEXT_MAX_FILE_BYTES
  )
    return false;
  if (v.redaction_applied === false) {
    if (v.stored_sha256 !== req.client_content_sha256) return false;
    if (v.size_bytes !== req.bytes) return false;
  }
  // When redaction_applied is true, server may redact further; hash/size may differ.
  return true;
}

type PendingRow = {
  project_id: string;
  source_id: string;
  binding_key: string;
  revision_id: string;
  revision_digest: string;
  path: string;
  content_text: string;
  client_content_sha256: string;
  bytes: number;
  created_at: string;
};

export interface ContextFileDeliveryStatus {
  connected: boolean;
  projectId: string | null;
  sourceId: string | null;
  pending: boolean;
  pendingRevisionId: string | null;
  pendingPath: string | null;
  pendingBytes: number | null;
  blocked: boolean;
  lastError: string | null;
  retryAt: number;
  lastDeliveredDigest: string | null;
  lastDeliveredPath: string | null;
  lastDeliveredAt: string | null;
}

export class ProjectContextFileOutbox {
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
    projectService(link.service);
    this.link = link;
    this.key = bindingKey(link);
    const file = projectLinkFile(this.root).replace(/\.json$/, ".context-files.db");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(dirname(file), 0o700);
    this.db = new DatabaseSync(file);
    if (process.platform !== "win32") chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=500;
      CREATE TABLE IF NOT EXISTS pending (
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        binding_key TEXT NOT NULL,
        revision_id TEXT NOT NULL,
        revision_digest TEXT NOT NULL,
        path TEXT NOT NULL,
        content_text TEXT NOT NULL,
        client_content_sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(project_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS delivery (
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        binding_key TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        lease TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0,
        last_delivered_digest TEXT,
        last_delivered_path TEXT,
        last_delivered_at TEXT,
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
      const row = this.db
        .prepare("SELECT binding_key FROM delivery WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { binding_key: string } | undefined;
      if (!row) {
        this.db
          .prepare("INSERT INTO delivery(project_id,source_id,binding_key) VALUES(?,?,?)")
          .run(link.projectId, link.sourceId, key);
      } else if (row.binding_key !== key) {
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

  private currentPending(): PendingRow | null {
    const row = this.db
      .prepare(
        "SELECT project_id,source_id,binding_key,revision_id,revision_digest,path,content_text,client_content_sha256,bytes,created_at FROM pending WHERE project_id=? AND source_id=? AND binding_key=?",
      )
      .get(this.link.projectId, this.link.sourceId, this.key) as PendingRow | undefined;
    return row ?? null;
  }

  private anyPending(): PendingRow | null {
    const row = this.db
      .prepare(
        "SELECT project_id,source_id,binding_key,revision_id,revision_digest,path,content_text,client_content_sha256,bytes,created_at FROM pending LIMIT 1",
      )
      .get() as PendingRow | undefined;
    return row ?? null;
  }

  status(): ContextFileDeliveryStatus {
    const link = loadProjectLink(this.root);
    const sameBinding =
      !!link &&
      bindingKey(link) === this.key &&
      link.root === this.root &&
      link.projectId === this.link.projectId &&
      link.sourceId === this.link.sourceId;
    const ownPending = this.currentPending();
    const foreignPending = this.anyPending();
    const foreign =
      !!foreignPending &&
      (foreignPending.binding_key !== this.key ||
        foreignPending.project_id !== this.link.projectId ||
        foreignPending.source_id !== this.link.sourceId);
    const state = sameBinding
      ? (this.db
          .prepare(
            "SELECT blocked,error,retry_at,last_delivered_digest,last_delivered_path,last_delivered_at FROM delivery WHERE project_id=? AND source_id=? AND binding_key=?",
          )
          .get(this.link.projectId, this.link.sourceId, this.key) as
          | {
              blocked: number;
              error: string | null;
              retry_at: number;
              last_delivered_digest: string | null;
              last_delivered_path: string | null;
              last_delivered_at: string | null;
            }
          | undefined)
      : undefined;
    return {
      connected: sameBinding,
      projectId: this.link.projectId,
      sourceId: this.link.sourceId,
      pending: !!ownPending || foreign,
      pendingRevisionId: ownPending?.revision_id ?? null,
      pendingPath: ownPending?.path ?? null,
      pendingBytes: ownPending?.bytes ?? null,
      blocked: !sameBinding || !!state?.blocked || foreign,
      lastError: sameBinding ? (state?.error ?? null) : null,
      retryAt: sameBinding ? Number(state?.retry_at ?? 0) : 0,
      lastDeliveredDigest: sameBinding ? (state?.last_delivered_digest ?? null) : null,
      lastDeliveredPath: sameBinding ? (state?.last_delivered_path ?? null) : null,
      lastDeliveredAt: sameBinding ? (state?.last_delivered_at ?? null) : null,
    };
  }

  stage(req: ProjectContextFileRequest): { staged: boolean; reused: boolean } {
    const link = this.requireCurrentBinding();
    if (typeof req.revisionId !== "string" || !UUID.test(req.revisionId))
      err("Revision id is invalid");
    if (typeof req.revisionDigest !== "string" || !DIGEST.test(req.revisionDigest))
      err("Revision digest is invalid");
    if (!isSafeContextFilePath(req.path) || !wellFormed(req.path))
      err("File path is not eligible for publication");
    if (
      typeof req.contentText !== "string" ||
      !wellFormed(req.contentText) ||
      hasNul(req.contentText)
    )
      err("File content is invalid");
    const bytes = Buffer.byteLength(req.contentText, "utf8");
    if (bytes > PROJECT_CONTEXT_MAX_FILE_BYTES) err("File content exceeds the supported limit");

    // Redact before any new persistence/hash/transmission.
    const redacted = redact(req.contentText);
    const redactedBytes = Buffer.byteLength(redacted, "utf8");
    if (redactedBytes > PROJECT_CONTEXT_MAX_FILE_BYTES)
      err("File content exceeds the supported limit");
    const clientHash = sha256Hex(redacted);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.db
        .prepare("SELECT blocked,binding_key FROM delivery WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { blocked: number; binding_key: string } | undefined;
      if (!state) err("Project delivery state is unavailable");
      if (state.binding_key !== this.key) err("Project connection changed; reconnect explicitly");
      if (state.blocked)
        err("Project file delivery is blocked; resolve the connection before publishing");
      const existing = this.anyPending();
      if (existing) {
        if (
          existing.binding_key !== this.key ||
          existing.project_id !== link.projectId ||
          existing.source_id !== link.sourceId
        ) {
          this.db.exec("COMMIT");
          err("Project connection changed; reconnect explicitly");
        }
        const same =
          existing.revision_id === req.revisionId &&
          existing.revision_digest === req.revisionDigest &&
          existing.path === req.path &&
          existing.client_content_sha256 === clientHash &&
          existing.content_text === redacted;
        this.db.exec("COMMIT");
        if (same) return { staged: false, reused: true };
        err("A different file delivery is already pending");
      }
      this.db
        .prepare(
          "INSERT INTO pending(project_id,source_id,binding_key,revision_id,revision_digest,path,content_text,client_content_sha256,bytes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          link.projectId,
          link.sourceId,
          this.key,
          req.revisionId,
          req.revisionDigest,
          req.path,
          redacted,
          clientHash,
          redactedBytes,
          new Date().toISOString(),
        );
      this.db.exec("COMMIT");
      return { staged: true, reused: false };
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }

  pendingForCurrentBinding(): { revisionId: string; revisionDigest: string; path: string } | null {
    const row = this.currentPending();
    if (!row || !validPendingRow(row, this.link, this.key)) return null;
    return { revisionId: row.revision_id, revisionDigest: row.revision_digest, path: row.path };
  }

  async flush({
    fetchImpl = fetch,
    now = Date.now(),
  }: {
    fetchImpl?: typeof fetch;
    now?: number;
  } = {}): Promise<
    ContextFileDeliveryStatus & {
      deliveredReceipt?: {
        revisionId: string;
        revisionDigest: string;
        path: string;
        storedSha256: string;
      };
    }
  > {
    const link = this.requireCurrentBinding();
    const lease = randomUUID();
    const claimed = this.db
      .prepare(
        `UPDATE delivery SET lease=?,lease_until=?
         WHERE project_id=? AND source_id=? AND blocked=0 AND retry_at<=? AND lease_until<=? AND binding_key=?`,
      )
      .run(lease, now + 30_000, link.projectId, link.sourceId, now, now, this.key);
    if (!claimed.changes) return this.status();
    let failure: Failure | null = null;
    let delivered: { digest: string; path: string; at: string } | null = null;
    let deliveredReceipt:
      | { revisionId: string; revisionDigest: string; path: string; storedSha256: string }
      | undefined;
    try {
      const row = this.currentPending();
      if (row) {
        const live = this.requireCurrentBinding();
        if (!validPendingRow(row, live, this.key)) {
          failure = "schema";
        } else {
          const svc = projectService(live.service);
          const url = `${svc.url}/rest/v1/rpc/project_context_publish_file`;
          const body = JSON.stringify({
            p_project_id: live.projectId,
            p_source_id: live.sourceId,
            p_credential: live.credential,
            p_revision_id: row.revision_id,
            p_revision_digest: row.revision_digest,
            p_path: row.path,
            p_content_text: row.content_text,
            p_client_content_sha256: row.client_content_sha256,
          });
          let res: Response | null = null;
          try {
            res = await fetchImpl(url, {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(10_000),
              headers: {
                "content-type": "application/json",
                apikey: svc.publishableKey,
                authorization: `Bearer ${svc.publishableKey}`,
                prefer: "return=representation",
              },
              body,
            });
          } catch {
            failure = "network";
          }
          if (!failure && res) {
            if (res.status === 401 || res.status === 403) {
              await res.body?.cancel().catch(() => {});
              failure = "authorization";
            } else {
              let reply: unknown;
              try {
                reply = await readProjectReply(res);
              } catch {
                failure = "protocol";
              }
              if (!failure) {
                if (!res.ok) {
                  const code = (reply as { code?: unknown } | null)?.code;
                  failure =
                    code === "28000"
                      ? "authorization"
                      : code === "PT409"
                        ? "conflict"
                        : code === "22023" || code === "54000"
                          ? "schema"
                          : "service";
                } else if (!isAck(reply, live, row)) {
                  failure = "protocol";
                } else {
                  const post = loadProjectLink(this.root);
                  const postKey = post ? bindingKey(post) : null;
                  const same =
                    !!post &&
                    postKey === this.key &&
                    post.root === this.root &&
                    post.projectId === live.projectId &&
                    post.sourceId === live.sourceId;
                  if (!same) {
                    failure = "authorization";
                  } else {
                    delivered = {
                      digest: reply.stored_sha256,
                      path: reply.path,
                      at: new Date().toISOString(),
                    };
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
                        const deleted = this.db
                          .prepare(
                            "DELETE FROM pending WHERE project_id=? AND source_id=? AND binding_key=? AND revision_id=? AND path=? AND client_content_sha256=?",
                          )
                          .run(
                            live.projectId,
                            live.sourceId,
                            this.key,
                            row.revision_id,
                            row.path,
                            row.client_content_sha256,
                          );
                        this.db
                          .prepare(
                            "UPDATE delivery SET attempts=0,retry_at=0,error=NULL,blocked=0,lease=NULL,lease_until=0,last_delivered_digest=?,last_delivered_path=?,last_delivered_at=? WHERE project_id=? AND source_id=?",
                          )
                          .run(
                            delivered.digest,
                            delivered.path,
                            delivered.at,
                            live.projectId,
                            live.sourceId,
                          );
                        if (Number(deleted.changes) > 0) {
                          deliveredReceipt = {
                            revisionId: row.revision_id,
                            revisionDigest: row.revision_digest,
                            path: row.path,
                            storedSha256: reply.stored_sha256,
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
    return { ...this.status(), ...(deliveredReceipt ? { deliveredReceipt } : {}) };
  }

  close(): void {
    this.db.close();
  }
}
