import { createHash, randomInt, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROJECT_CONTEXT_MAX_FILE_BYTES } from "../shared/project-context.ts";
import { validateRepo } from "./connect.ts";
import {
  isManifest,
  isSafeContextFilePath,
  manifestWithinBudget,
} from "./project-context-manifest.ts";
import {
  loadProjectLink,
  type ProjectLink,
  projectLinkFile,
  projectService,
  readProjectReply,
} from "./project-link.ts";
import { redact } from "./redact.ts";

export { isSafeContextFilePath } from "./project-context-manifest.ts";

type Failure = "network" | "service" | "protocol" | "authorization" | "schema" | "conflict";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_BATCH_FILES = 32;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;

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

function wellFormed(text: string): boolean {
  return (text as string & { isWellFormed: () => boolean }).isWellFormed();
}

function hasNul(text: string): boolean {
  return text.includes("\0");
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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

type BatchRow = {
  project_id: string;
  source_id: string;
  binding_key: string;
  capture_id: string;
  manifest_json: string;
  manifest_hash: string;
  recorded_at: string;
  sequence: number;
  revision_id: string | null;
  revision_digest: string | null;
  created_at: string;
  file_count: number | null;
  paths_hash: string | null;
};

type BatchFileRow = {
  project_id: string;
  source_id: string;
  ordinal: number;
  path: string;
  content_text: string;
  client_content_sha256: string;
  bytes: number;
  delivered: number;
};

export interface ProjectContextBatchRequest {
  captureId: string;
  manifestJson: string;
  manifestHash: string;
  recordedAt: string;
  sequence: number;
  files: Array<{ path: string; contentText: string }>;
}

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

function isAck(
  value: unknown,
  link: ProjectLink,
  req: { revision_id: string; path: string; client_content_sha256: string; bytes: number },
): value is ProjectContextFileAck {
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
  return true;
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
  if (redact(row.content_text) !== row.content_text) return false;
  if (typeof row.created_at !== "string" || !row.created_at) return false;
  return true;
}

function selectedFilesHash(
  files: Array<Pick<BatchFileRow, "ordinal" | "path" | "client_content_sha256" | "bytes">>,
): string {
  return sha256Hex(
    JSON.stringify(files.map((f) => [f.ordinal, f.path, f.client_content_sha256, f.bytes])),
  );
}

function validBatchFileRow(row: BatchFileRow, link: ProjectLink, _key: string): boolean {
  if (row.project_id !== link.projectId || row.source_id !== link.sourceId) return false;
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
  if (redact(row.content_text) !== row.content_text) return false;
  if (typeof row.ordinal !== "number" || !Number.isInteger(row.ordinal) || row.ordinal < 0)
    return false;
  if (row.delivered !== 0 && row.delivered !== 1) return false;
  return true;
}

function validBatchRow(row: BatchRow, link: ProjectLink, key: string): boolean {
  if (row.project_id !== link.projectId || row.source_id !== link.sourceId) return false;
  if (row.binding_key !== key) return false;
  if (typeof row.capture_id !== "string" || !UUID.test(row.capture_id)) return false;
  if (typeof row.manifest_json !== "string" || !row.manifest_json) return false;
  if (typeof row.manifest_hash !== "string" || !HEX64.test(row.manifest_hash)) return false;
  if (sha256Hex(row.manifest_json) !== row.manifest_hash) return false;
  if (
    typeof row.recorded_at !== "string" ||
    !Number.isFinite(Date.parse(row.recorded_at)) ||
    new Date(row.recorded_at).toISOString() !== row.recorded_at
  )
    return false;
  if (typeof row.sequence !== "number" || !Number.isSafeInteger(row.sequence) || row.sequence < 0)
    return false;
  if (
    row.revision_id !== null &&
    (typeof row.revision_id !== "string" || !UUID.test(row.revision_id))
  )
    return false;
  if (
    row.revision_digest !== null &&
    (typeof row.revision_digest !== "string" || !DIGEST.test(row.revision_digest))
  )
    return false;
  if ((row.revision_id === null) !== (row.revision_digest === null)) return false;
  if (typeof row.created_at !== "string" || !row.created_at) return false;
  return true;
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
      CREATE TABLE IF NOT EXISTS batch (
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        binding_key TEXT NOT NULL,
        capture_id TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        revision_id TEXT,
        revision_digest TEXT,
        created_at TEXT NOT NULL,
        file_count INTEGER,
        paths_hash TEXT,
        PRIMARY KEY(project_id, source_id)
      );
      CREATE TABLE IF NOT EXISTS batch_files (
        project_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        path TEXT NOT NULL,
        content_text TEXT NOT NULL,
        client_content_sha256 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(project_id, source_id, path)
      );
    `);
    const columns = this.db.prepare("PRAGMA table_info(batch)").all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "file_count"))
      this.db.exec("ALTER TABLE batch ADD COLUMN file_count INTEGER");
    if (!columns.some((c) => c.name === "paths_hash"))
      this.db.exec("ALTER TABLE batch ADD COLUMN paths_hash TEXT");
    this.migrateLegacyPending();
  }

  private migrateLegacyPending(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare(
          "SELECT project_id,source_id,binding_key,revision_id,revision_digest,path,content_text,client_content_sha256,bytes,created_at FROM pending LIMIT 1",
        )
        .get() as PendingRow | undefined;
      const hasBatch = this.db.prepare("SELECT 1 AS one FROM batch LIMIT 1").get() as
        | { one: number }
        | undefined;
      if (row && !hasBatch) {
        // Legacy row was staged only after manifest ACK; no manifest payload stored.
        // Preserve as a delivered-manifest batch shell so file can still flush by revision.
        const captureId = randomUUID();
        const manifestJson = "{}";
        const manifestHash = sha256Hex(manifestJson);
        this.db
          .prepare(
            "INSERT OR IGNORE INTO batch(project_id,source_id,binding_key,capture_id,manifest_json,manifest_hash,recorded_at,sequence,revision_id,revision_digest,created_at,file_count,paths_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(
            row.project_id,
            row.source_id,
            row.binding_key,
            captureId,
            manifestJson,
            manifestHash,
            row.created_at,
            1,
            row.revision_id,
            row.revision_digest,
            row.created_at,
            1,
            selectedFilesHash([
              {
                ordinal: 0,
                path: row.path,
                client_content_sha256: row.client_content_sha256,
                bytes: row.bytes,
              },
            ]),
          );
        this.db
          .prepare(
            "INSERT OR IGNORE INTO batch_files(project_id,source_id,ordinal,path,content_text,client_content_sha256,bytes,delivered) VALUES(?,?,?,?,?,?,?,0)",
          )
          .run(
            row.project_id,
            row.source_id,
            0,
            row.path,
            row.content_text,
            row.client_content_sha256,
            row.bytes,
          );
        // Keep legacy row for compatibility with existing local journal readers.
      }
      this.db.exec("COMMIT");
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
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

  private currentBatch(): BatchRow | null {
    const row = this.db
      .prepare(
        "SELECT project_id,source_id,binding_key,capture_id,manifest_json,manifest_hash,recorded_at,sequence,revision_id,revision_digest,created_at,file_count,paths_hash FROM batch WHERE project_id=? AND source_id=? AND binding_key=?",
      )
      .get(this.link.projectId, this.link.sourceId, this.key) as BatchRow | undefined;
    return row ?? null;
  }

  private anyBatch(): BatchRow | null {
    const row = this.db
      .prepare(
        "SELECT project_id,source_id,binding_key,capture_id,manifest_json,manifest_hash,recorded_at,sequence,revision_id,revision_digest,created_at,file_count,paths_hash FROM batch LIMIT 1",
      )
      .get() as BatchRow | undefined;
    return row ?? null;
  }

  private batchFiles(projectId: string, sourceId: string): BatchFileRow[] {
    return this.db
      .prepare(
        "SELECT project_id,source_id,ordinal,path,content_text,client_content_sha256,bytes,delivered FROM batch_files WHERE project_id=? AND source_id=? ORDER BY ordinal ASC, path ASC",
      )
      .all(projectId, sourceId) as unknown as BatchFileRow[];
  }

  private currentPending(): PendingRow | null {
    const batch = this.currentBatch();
    if (!batch) return null;
    if (batch.revision_id === null || batch.revision_digest === null) return null;
    const files = this.batchFiles(batch.project_id, batch.source_id).filter(
      (f) => f.delivered === 0,
    );
    const f = files[0];
    if (!f) return null;
    return {
      project_id: batch.project_id,
      source_id: batch.source_id,
      binding_key: batch.binding_key,
      revision_id: batch.revision_id,
      revision_digest: batch.revision_digest,
      path: f.path,
      content_text: f.content_text,
      client_content_sha256: f.client_content_sha256,
      bytes: f.bytes,
      created_at: batch.created_at,
    };
  }

  private invalidCurrentBatch(): boolean {
    const batch = this.currentBatch();
    if (!batch) return false;
    if (!validBatchRow(batch, this.link, this.key)) return true;
    const files = this.batchFiles(batch.project_id, batch.source_id);
    if (files.length < 1 || files.length > MAX_BATCH_FILES || batch.file_count !== files.length)
      return true;
    if (batch.paths_hash !== selectedFilesHash(files)) return true;
    let total = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      if (!validBatchFileRow(f, this.link, this.key) || f.ordinal !== i) return true;
      if (i && Buffer.from(files[i - 1].path).compare(Buffer.from(f.path)) >= 0) return true;
      total += f.bytes;
    }
    if (total > MAX_BATCH_BYTES || !files.some((f) => f.delivered === 0)) return true;
    // Legacy single-file rows already have an admitted revision but no captured manifest.
    if (batch.manifest_json === "{}") return !batch.revision_id || files.length !== 1;
    let manifest: unknown;
    try {
      manifest = JSON.parse(batch.manifest_json);
    } catch {
      return true;
    }
    if (!isManifest(manifest) || !manifestWithinBudget(batch.manifest_json, manifest)) return true;
    const eligible = new Set(
      manifest.files.filter((f) => f.text && f.kind !== "deleted").map((f) => f.path),
    );
    return (
      files.some((f) => !eligible.has(f.path)) || (!!batch.revision_id && batch.sequence === 0)
    );
  }

  status(): ContextFileDeliveryStatus {
    const link = loadProjectLink(this.root);
    const sameBinding =
      !!link &&
      bindingKey(link) === this.key &&
      link.root === this.root &&
      link.projectId === this.link.projectId &&
      link.sourceId === this.link.sourceId;
    const ownBatch = this.currentBatch();
    const ownFiles = ownBatch ? this.batchFiles(ownBatch.project_id, ownBatch.source_id) : [];
    const ownUndelivered = ownFiles.filter((f) => f.delivered === 0);
    const foreignBatch = this.anyBatch();
    const foreign =
      !!foreignBatch &&
      (foreignBatch.binding_key !== this.key ||
        foreignBatch.project_id !== this.link.projectId ||
        foreignBatch.source_id !== this.link.sourceId);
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
    const pendingRow = ownUndelivered[0] ?? null;
    const corrupt = sameBinding && this.invalidCurrentBatch();
    return {
      connected: sameBinding,
      projectId: this.link.projectId,
      sourceId: this.link.sourceId,
      pending: (!!ownBatch && ownUndelivered.length > 0) || foreign || corrupt,
      pendingRevisionId: ownBatch?.revision_id ?? null,
      pendingPath: pendingRow?.path ?? null,
      pendingBytes: pendingRow?.bytes ?? null,
      blocked: !sameBinding || !!state?.blocked || foreign || corrupt,
      lastError: corrupt ? "schema" : sameBinding ? (state?.error ?? null) : null,
      retryAt: sameBinding ? Number(state?.retry_at ?? 0) : 0,
      lastDeliveredDigest: sameBinding ? (state?.last_delivered_digest ?? null) : null,
      lastDeliveredPath: sameBinding ? (state?.last_delivered_path ?? null) : null,
      lastDeliveredAt: sameBinding ? (state?.last_delivered_at ?? null) : null,
    };
  }

  private assertNoForeignPending(link: ProjectLink): void {
    const existing = this.anyBatch();
    if (!existing) return;
    if (
      existing.binding_key !== this.key ||
      existing.project_id !== link.projectId ||
      existing.source_id !== link.sourceId
    ) {
      err("Project connection changed; reconnect explicitly");
    }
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
      this.assertNoForeignPending(link);
      if (this.invalidCurrentBatch())
        err("Project file delivery is blocked; resolve the connection before publishing");
      const legacy = this.db
        .prepare(
          "SELECT project_id,source_id,binding_key,revision_id,revision_digest,path,content_text,client_content_sha256,bytes,created_at FROM pending WHERE project_id=? AND source_id=? AND binding_key=?",
        )
        .get(link.projectId, link.sourceId, this.key) as PendingRow | undefined;
      if (legacy && !validPendingRow(legacy, link, this.key))
        err("Project file delivery is blocked; resolve the connection before publishing");
      const existing = this.currentBatch();
      const files = existing ? this.batchFiles(existing.project_id, existing.source_id) : [];
      const undelivered = files.filter((f) => f.delivered === 0);
      if (existing && undelivered.length > 0) {
        const same =
          existing.revision_id === req.revisionId &&
          existing.revision_digest === req.revisionDigest &&
          undelivered.length === 1 &&
          files.length === 1 &&
          undelivered[0].path === req.path &&
          undelivered[0].client_content_sha256 === clientHash &&
          undelivered[0].content_text === redacted;
        this.db.exec("COMMIT");
        if (same) return { staged: false, reused: true };
        err("A different file delivery is already pending");
      }
      // No pending batch (or fully delivered stale row) - replace with single-file batch.
      this.db
        .prepare("DELETE FROM batch_files WHERE project_id=? AND source_id=?")
        .run(link.projectId, link.sourceId);
      this.db
        .prepare("DELETE FROM batch WHERE project_id=? AND source_id=?")
        .run(link.projectId, link.sourceId);
      this.db
        .prepare("DELETE FROM pending WHERE project_id=? AND source_id=?")
        .run(link.projectId, link.sourceId);
      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          "INSERT INTO batch(project_id,source_id,binding_key,capture_id,manifest_json,manifest_hash,recorded_at,sequence,revision_id,revision_digest,created_at,file_count,paths_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          link.projectId,
          link.sourceId,
          this.key,
          randomUUID(),
          "{}",
          sha256Hex("{}"),
          nowIso,
          0,
          req.revisionId,
          req.revisionDigest,
          nowIso,
          1,
          selectedFilesHash([
            { ordinal: 0, path: req.path, client_content_sha256: clientHash, bytes: redactedBytes },
          ]),
        );
      this.db
        .prepare(
          "INSERT INTO batch_files(project_id,source_id,ordinal,path,content_text,client_content_sha256,bytes,delivered) VALUES(?,?,?,?,?,?,?,0)",
        )
        .run(link.projectId, link.sourceId, 0, req.path, redacted, clientHash, redactedBytes);
      this.db
        .prepare("DELETE FROM pending WHERE project_id=? AND source_id=?")
        .run(link.projectId, link.sourceId);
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
          nowIso,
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
    if (!row) return null;
    // validate minimally
    if (!validPendingRow(row, this.link, this.key)) return null;
    return { revisionId: row.revision_id, revisionDigest: row.revision_digest, path: row.path };
  }

  stageBatch(req: ProjectContextBatchRequest): {
    staged: boolean;
    reused: boolean;
    captureId: string;
  } {
    const link = this.requireCurrentBinding();
    if (typeof req.captureId !== "string" || !UUID.test(req.captureId))
      err("Capture identity is invalid");
    if (typeof req.manifestJson !== "string" || !req.manifestJson) err("Manifest is invalid");
    if (
      typeof req.manifestHash !== "string" ||
      !HEX64.test(req.manifestHash) ||
      sha256Hex(req.manifestJson) !== req.manifestHash
    )
      err("Manifest is invalid");
    if (typeof req.recordedAt !== "string" || !req.recordedAt) err("Manifest timestamp is invalid");
    if (typeof req.sequence !== "number" || !Number.isInteger(req.sequence) || req.sequence < 0)
      err("Manifest sequence is invalid");
    if (!Array.isArray(req.files) || req.files.length < 1 || req.files.length > MAX_BATCH_FILES)
      err("Selected file list is not eligible for publication");
    let manifest: unknown;
    try {
      manifest = JSON.parse(req.manifestJson);
    } catch {
      err("Manifest is invalid");
    }
    if (!isManifest(manifest) || !manifestWithinBudget(req.manifestJson, manifest))
      err("Manifest is invalid");
    const eligible = new Set(
      manifest.files.filter((f) => f.text && f.kind !== "deleted").map((f) => f.path),
    );
    const seen = new Set<string>();
    let total = 0;
    const normalized = req.files.map((f, i) => {
      if (!isSafeContextFilePath(f.path) || !wellFormed(f.path))
        err("Selected file path is not eligible for publication");
      if (!eligible.has(f.path)) err("Selected file is not eligible for publication");
      if (seen.has(f.path)) err("Selected file list contains duplicate paths");
      seen.add(f.path);
      if (typeof f.contentText !== "string" || !wellFormed(f.contentText) || hasNul(f.contentText))
        err("File content is invalid");
      const redacted = redact(f.contentText);
      const bytes = Buffer.byteLength(redacted, "utf8");
      if (bytes > PROJECT_CONTEXT_MAX_FILE_BYTES) err("File content exceeds the supported limit");
      total += bytes;
      if (total > MAX_BATCH_BYTES) err("Selected file content exceeds the supported limit");
      return {
        ordinal: i,
        path: f.path,
        content_text: redacted,
        client_content_sha256: sha256Hex(redacted),
        bytes,
      };
    });
    normalized
      .sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path)))
      .forEach((f, i) => {
        f.ordinal = i;
      });

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.db
        .prepare("SELECT blocked,binding_key FROM delivery WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId) as { blocked: number; binding_key: string } | undefined;
      if (!state) err("Project delivery state is unavailable");
      if (state.binding_key !== this.key) err("Project connection changed; reconnect explicitly");
      if (state.blocked)
        err("Project file delivery is blocked; resolve the connection before publishing");
      this.assertNoForeignPending(link);
      if (this.invalidCurrentBatch())
        err("Project file delivery is blocked; resolve the connection before publishing");
      const legacy = this.db
        .prepare(
          "SELECT project_id,source_id,binding_key,revision_id,revision_digest,path,content_text,client_content_sha256,bytes,created_at FROM pending WHERE project_id=? AND source_id=? AND binding_key=?",
        )
        .get(link.projectId, link.sourceId, this.key) as PendingRow | undefined;
      if (legacy && !validPendingRow(legacy, link, this.key))
        err("Project file delivery is blocked; resolve the connection before publishing");
      const existing = this.currentBatch();
      if (existing) {
        const existingFiles = this.batchFiles(existing.project_id, existing.source_id);
        const undelivered = existingFiles.filter((f) => f.delivered === 0);
        if (undelivered.length > 0) {
          const sameFiles =
            existing.capture_id === req.captureId &&
            existing.manifest_hash === req.manifestHash &&
            existing.recorded_at === req.recordedAt &&
            existingFiles.length === normalized.length &&
            existingFiles.every((f, i) => {
              const n = normalized[i];
              return (
                !!n &&
                f.path === n.path &&
                f.client_content_sha256 === n.client_content_sha256 &&
                f.content_text === n.content_text &&
                f.bytes === n.bytes &&
                f.ordinal === n.ordinal
              );
            });
          if (sameFiles) {
            if (existing.sequence !== req.sequence && existing.revision_id === null) {
              if (existing.sequence !== 0 || req.sequence < 1) {
                this.db.exec("COMMIT");
                err("A different file delivery is already pending");
              }
              this.db
                .prepare(
                  "UPDATE batch SET sequence=? WHERE project_id=? AND source_id=? AND binding_key=? AND capture_id=?",
                )
                .run(req.sequence, link.projectId, link.sourceId, this.key, req.captureId);
            }
            this.db.exec("COMMIT");
            return { staged: false, reused: true, captureId: existing.capture_id };
          }
          this.db.exec("COMMIT");
          err("A different file delivery is already pending");
        }
      }
      this.db
        .prepare("DELETE FROM batch_files WHERE project_id=? AND source_id=?")
        .run(link.projectId, link.sourceId);
      this.db
        .prepare("DELETE FROM batch WHERE project_id=? AND source_id=?")
        .run(link.projectId, link.sourceId);
      this.db
        .prepare("DELETE FROM pending WHERE project_id=? AND source_id=?")
        .run(link.projectId, link.sourceId);
      this.db
        .prepare(
          "INSERT INTO batch(project_id,source_id,binding_key,capture_id,manifest_json,manifest_hash,recorded_at,sequence,revision_id,revision_digest,created_at,file_count,paths_hash) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)",
        )
        .run(
          link.projectId,
          link.sourceId,
          this.key,
          req.captureId,
          req.manifestJson,
          req.manifestHash,
          req.recordedAt,
          req.sequence,
          new Date().toISOString(),
          normalized.length,
          selectedFilesHash(normalized),
        );
      const ins = this.db.prepare(
        "INSERT INTO batch_files(project_id,source_id,ordinal,path,content_text,client_content_sha256,bytes,delivered) VALUES(?,?,?,?,?,?,?,0)",
      );
      for (const f of normalized)
        ins.run(
          link.projectId,
          link.sourceId,
          f.ordinal,
          f.path,
          f.content_text,
          f.client_content_sha256,
          f.bytes,
        );
      this.db.exec("COMMIT");
      return { staged: true, reused: false, captureId: req.captureId };
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }

  currentBatchState(): {
    captureId: string;
    manifestJson: string;
    manifestHash: string;
    recordedAt: string;
    sequence: number;
    revisionId: string | null;
    revisionDigest: string | null;
    files: Array<{
      path: string;
      contentText: string;
      clientContentSha256: string;
      bytes: number;
      delivered: boolean;
    }>;
  } | null {
    const batch = this.currentBatch();
    if (!batch) return null;
    if (this.invalidCurrentBatch()) return null;
    const files = this.batchFiles(batch.project_id, batch.source_id);
    if (files.length < 1) return null;
    for (const f of files) if (!validBatchFileRow(f, this.link, this.key)) return null;
    return {
      captureId: batch.capture_id,
      manifestJson: batch.manifest_json,
      manifestHash: batch.manifest_hash,
      recordedAt: batch.recorded_at,
      sequence: batch.sequence,
      revisionId: batch.revision_id,
      revisionDigest: batch.revision_digest,
      files: files.map((f) => ({
        path: f.path,
        contentText: f.content_text,
        clientContentSha256: f.client_content_sha256,
        bytes: f.bytes,
        delivered: f.delivered === 1,
      })),
    };
  }

  bindBatchRevision(captureId: string, revisionId: string, revisionDigest: string): void {
    const link = this.requireCurrentBinding();
    if (!UUID.test(revisionId)) err("Revision id is invalid");
    if (!DIGEST.test(revisionDigest)) err("Revision digest is invalid");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const batch = this.currentBatch();
      if (this.invalidCurrentBatch())
        err("Project file delivery is blocked; resolve the connection before publishing");
      if (!batch) {
        this.db.exec("COMMIT");
        err("Project file delivery is unavailable");
      }
      if (batch.capture_id !== captureId) {
        this.db.exec("COMMIT");
        err("A different file delivery is already pending");
      }
      if (
        batch.revision_id &&
        (batch.revision_id !== revisionId || batch.revision_digest !== revisionDigest)
      ) {
        this.db.exec("COMMIT");
        err("A different file delivery is already pending");
      }
      this.db
        .prepare(
          "UPDATE batch SET revision_id=?,revision_digest=? WHERE project_id=? AND source_id=? AND binding_key=? AND capture_id=?",
        )
        .run(revisionId, revisionDigest, link.projectId, link.sourceId, this.key, captureId);
      this.db.exec("COMMIT");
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
        `UPDATE delivery SET lease=?,lease_until=? WHERE project_id=? AND source_id=? AND blocked=0 AND retry_at<=? AND lease_until<=? AND binding_key=?`,
      )
      .run(lease, now + 30_000, link.projectId, link.sourceId, now, now, this.key);
    if (!claimed.changes) return this.status();
    let failure: Failure | null = null;
    let deliveredReceipt:
      | { revisionId: string; revisionDigest: string; path: string; storedSha256: string }
      | undefined;
    try {
      const legacy = this.db
        .prepare(
          "SELECT project_id,source_id,binding_key,revision_id,revision_digest,path,content_text,client_content_sha256,bytes,created_at FROM pending WHERE project_id=? AND source_id=? AND binding_key=?",
        )
        .get(link.projectId, link.sourceId, this.key) as PendingRow | undefined;
      if (legacy && !validPendingRow(legacy, link, this.key)) {
        failure = "schema";
      }
      const batch = !failure ? this.currentBatch() : null;
      if (batch) {
        if (this.invalidCurrentBatch()) {
          failure = "schema";
        } else {
          const files = this.batchFiles(batch.project_id, batch.source_id);
          const next = files.find((f) => f.delivered === 0);
          if (next) {
            if (!validBatchFileRow(next, link, this.key)) {
              failure = "schema";
            } else if (batch.revision_id === null || batch.revision_digest === null) {
              // Manifest not ACKed yet; cannot send file. Leave pending.
            } else {
              const live = this.requireCurrentBinding();
              const svc = projectService(live.service);
              const url = `${svc.url}/rest/v1/rpc/project_context_publish_file`;
              const body = JSON.stringify({
                p_project_id: live.projectId,
                p_source_id: live.sourceId,
                p_credential: live.credential,
                p_revision_id: batch.revision_id,
                p_revision_digest: batch.revision_digest,
                p_path: next.path,
                p_content_text: next.content_text,
                p_client_content_sha256: next.client_content_sha256,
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
                    } else if (
                      !isAck(reply, live, {
                        revision_id: batch.revision_id,
                        path: next.path,
                        client_content_sha256: next.client_content_sha256,
                        bytes: next.bytes,
                      })
                    ) {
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
                        const deliveredAt = new Date().toISOString();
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
                            const del = this.db
                              .prepare(
                                "UPDATE batch_files SET delivered=1 WHERE project_id=? AND source_id=? AND path=? AND client_content_sha256=? AND delivered=0",
                              )
                              .run(
                                live.projectId,
                                live.sourceId,
                                next.path,
                                next.client_content_sha256,
                              );
                            this.db
                              .prepare(
                                "DELETE FROM pending WHERE project_id=? AND source_id=? AND path=? AND client_content_sha256=?",
                              )
                              .run(
                                live.projectId,
                                live.sourceId,
                                next.path,
                                next.client_content_sha256,
                              );
                            this.db
                              .prepare(
                                "UPDATE delivery SET attempts=0,retry_at=0,error=NULL,blocked=0,lease=NULL,lease_until=0,last_delivered_digest=?,last_delivered_path=?,last_delivered_at=? WHERE project_id=? AND source_id=?",
                              )
                              .run(
                                reply.stored_sha256,
                                reply.path,
                                deliveredAt,
                                live.projectId,
                                live.sourceId,
                              );
                            const remaining = this.db
                              .prepare(
                                "SELECT COUNT(*) AS n FROM batch_files WHERE project_id=? AND source_id=? AND delivered=0",
                              )
                              .get(live.projectId, live.sourceId) as { n: number };
                            if (Number(remaining.n) === 0) {
                              this.db
                                .prepare(
                                  "DELETE FROM batch_files WHERE project_id=? AND source_id=?",
                                )
                                .run(live.projectId, live.sourceId);
                              this.db
                                .prepare(
                                  "DELETE FROM batch WHERE project_id=? AND source_id=? AND binding_key=?",
                                )
                                .run(live.projectId, live.sourceId, this.key);
                              this.db
                                .prepare("DELETE FROM pending WHERE project_id=? AND source_id=?")
                                .run(live.projectId, live.sourceId);
                            }
                            if (Number(del.changes) > 0)
                              deliveredReceipt = {
                                revisionId: batch.revision_id,
                                revisionDigest: batch.revision_digest,
                                path: next.path,
                                storedSha256: reply.stored_sha256,
                              };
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
          } else {
            // no undelivered files, clean up
            this.db
              .prepare("DELETE FROM batch WHERE project_id=? AND source_id=? AND binding_key=?")
              .run(link.projectId, link.sourceId, this.key);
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
