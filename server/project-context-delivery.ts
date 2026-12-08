import {
  createHash,
  createHash as createHash2,
  randomInt,
  randomUUID,
  randomUUID as randomUUID2,
} from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  PROJECT_CONTEXT_STATUS,
  type ProjectContextManifest,
  type ProjectContextPublishReply,
  projectContextManifestBytes,
} from "../shared/project-context.ts";
import { validateRepo } from "./connect.ts";
import { captureProjectContext } from "./project-context-capture.ts";
import { isSafeContextFilePath, ProjectContextFileOutbox } from "./project-context-files.ts";
import {
  loadProjectLink,
  type ProjectLink,
  projectLinkFile,
  projectService,
  readProjectReply,
} from "./project-link.ts";
import { redact } from "./redact.ts";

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

function manifestWithinBudget(text: string, manifest: ProjectContextManifest): boolean {
  return (
    Buffer.byteLength(text, "utf8") <= 1024 * 1024 &&
    projectContextManifestBytes(manifest) <= 1024 * 1024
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
const FILE_KIND = new Set([
  "tracked",
  "untracked",
  "modified",
  "added",
  "deleted",
  "renamed",
  "conflicted",
  "typechange",
]);
const OMISSION_REASON = new Set([
  "sensitive_name",
  "outside_root",
  "symlink",
  "binary",
  "oversized",
  "unreadable",
  "git_metadata",
  "excluded_policy",
]);

function redactionStable(path: string): boolean {
  // Use existing redact helper; reject secret-shaped values that redact would mask.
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
function representablePath(path: unknown): path is string {
  if (typeof path !== "string" || !path || [...path].length > 512) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in paths
  if (/[\x00-\x1f\x7f\\:]/.test(path) || path.startsWith("/")) return false;
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  if (!redactionStable(path)) return false;
  return true;
}
function safeAdmittedPath(path: unknown): path is string {
  return representablePath(path) && !sensitiveManifestPath(path);
}
function safeOmissionPath(path: unknown): path is string {
  // Sensitive-name omissions are allowed; secret-shaped/redacted-unstable names are not.
  return representablePath(path);
}

function isManifest(value: unknown): value is ProjectContextManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort();
  const expected = [
    "files",
    "head_commit",
    "omissions",
    "policy_version",
    "root_kind",
    "schema_version",
    "worktree_state",
  ];
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) return false;
  if (v.schema_version !== 1 || v.policy_version !== "project-context-manifest-v1") return false;
  if (v.root_kind !== "git-checkout") return false;
  if (
    !(
      v.head_commit === null ||
      (typeof v.head_commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v.head_commit))
    )
  )
    return false;
  if (!["clean", "dirty", "unknown"].includes(String(v.worktree_state))) return false;
  if (!Array.isArray(v.files) || !Array.isArray(v.omissions)) return false;
  if (v.files.length + v.omissions.length > 5000) return false;
  let total = 0;
  let prev: string | null = null;
  for (const f of v.files) {
    if (!f || typeof f !== "object" || Array.isArray(f)) return false;
    const r = f as Record<string, unknown>;
    const fk = Object.keys(r).sort();
    const fe = ["blob_sha", "kind", "old_path", "path", "size_bytes", "text"];
    if (fk.length !== fe.length || fk.some((k, i) => k !== fe[i])) return false;
    if (!safeAdmittedPath(r.path) || !FILE_KIND.has(String(r.kind))) return false;
    if (
      prev !== null &&
      !(Buffer.from(prev, "utf8").compare(Buffer.from(r.path as string, "utf8")) < 0)
    )
      return false;
    prev = r.path as string;
    if (
      !(
        r.blob_sha === null ||
        (typeof r.blob_sha === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(r.blob_sha))
      )
    )
      return false;
    if (
      typeof r.size_bytes !== "number" ||
      !Number.isInteger(r.size_bytes) ||
      r.size_bytes < 0 ||
      r.size_bytes > 512 * 1024
    )
      return false;
    if (typeof r.text !== "boolean") return false;
    if (r.kind === "renamed") {
      if (!safeAdmittedPath(r.old_path)) return false;
    } else {
      if (r.old_path !== null) return false;
    }
    if (r.kind === "deleted") {
      if (r.text !== false || r.size_bytes !== 0 || r.blob_sha !== null) return false;
    } else {
      if (r.text !== true) return false;
    }
    total += r.size_bytes;
  }
  if (total > 512 * 1024 * 1024) return false;
  prev = null;
  for (const o of v.omissions) {
    if (!o || typeof o !== "object" || Array.isArray(o)) return false;
    const r = o as Record<string, unknown>;
    const ok = Object.keys(r).sort();
    const oe = ["path", "reason"];
    if (ok.length !== oe.length || ok.some((k, i) => k !== oe[i])) return false;
    if (!safeOmissionPath(r.path) || !OMISSION_REASON.has(String(r.reason))) return false;
    if (
      prev !== null &&
      !(Buffer.from(prev, "utf8").compare(Buffer.from(r.path as string, "utf8")) < 0)
    )
      return false;
    prev = r.path as string;
  }
  const fileSet = new Set((v.files as Array<{ path: string }>).map((x) => x.path));
  for (const o of v.omissions as Array<{ path: string }>) if (fileSet.has(o.path)) return false;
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

  publishedReceiptFor(seq: number, manifestHash: string, recordedAt: string): { revisionId: string; revisionDigest: string; sequence: number } | null {
    const found = this.publishedReceiptForCapture(manifestHash, recordedAt);
    if (!found || found.sequence !== seq) return null;
    return found;
  }

  publishedReceiptForCapture(manifestHash: string, recordedAt: string): { revisionId: string; revisionDigest: string; sequence: number } | null {
    const rows = this.db
      .prepare(
        "SELECT revision_id,revision_digest,sequence,manifest_hash,recorded_at FROM published_receipts WHERE project_id=? AND source_id=? AND binding_key=? AND manifest_hash=? AND recorded_at=? ORDER BY sequence ASC",
      )
      .all(this.link.projectId, this.link.sourceId, this.key, manifestHash, recordedAt) as Array<{ revision_id: string; revision_digest: string; sequence: number; manifest_hash: string; recorded_at: string }>;
    if (rows.length === 0) return null;
    if (rows.length !== 1) return null; // conflicting/ambiguous
    const row = rows[0];
    if (typeof row.revision_id !== "string" || !UUID.test(row.revision_id)) return null;
    if (typeof row.revision_digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(row.revision_digest)) return null;
    if (!Number.isInteger(Number(row.sequence)) || Number(row.sequence) < 1) return null;
    return { revisionId: row.revision_id, revisionDigest: row.revision_digest, sequence: Number(row.sequence) };
  }

  pendingForCapture(manifestHash: string, recordedAt: string): { sequence: number; recorded_at: string; manifest: string } | null {
    const rows = this.db
      .prepare(
        "SELECT sequence,recorded_at,manifest FROM pending WHERE project_id=? AND source_id=? AND binding_key=? ORDER BY sequence ASC",
      )
      .all(this.link.projectId, this.link.sourceId, this.key) as Array<{ sequence: number; recorded_at: string; manifest: string }>;
    const matches = rows.filter((r) => String(r.recorded_at) === recordedAt && createHash("sha256").update(String(r.manifest), "utf8").digest("hex") === manifestHash);
    if (matches.length === 0) return null;
    if (matches.length !== 1) return null;
    const row = matches[0];
    return { sequence: Number(row.sequence), recorded_at: String(row.recorded_at), manifest: String(row.manifest) };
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

  const outbox = new ProjectContextOutbox(root);
  try {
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

export async function publishProjectContextFiles(
  rootInput: string,
  requestedPaths: string[],
  options: { fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<{
  published: boolean;
  pending: boolean;
  blocked: boolean;
  incomplete: boolean;
  status: "delivered" | "pending" | "blocked" | "mismatch" | "incomplete";
  paths: string[];
  deliveredPaths: string[];
  pendingPaths: string[];
  sequence: number | null;
  revisionId: string | null;
  revisionDigest: string | null;
}> {
  const root = validateRepo(rootInput);
  if (!Array.isArray(requestedPaths) || requestedPaths.length < 1 || requestedPaths.length > 32)
    err("Selected file list is not eligible for publication");
  const seen = new Set<string>();
  for (const p of requestedPaths) {
    if (!isSafeContextFilePath(p)) err("Selected file path is not eligible for publication");
    if (seen.has(p)) err("Selected file list contains duplicate paths");
    seen.add(p);
  }
  const paths = [...requestedPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const link = loadProjectLink(root);
  if (!link) err("No valid project connection for this checkout");
  if (link.root !== root) err("Project connection does not match this checkout");
  if (link.consent !== "full-project-v1") err("Project connection is missing required consent");
  projectService(link.service);

  const manifestOutbox = new ProjectContextOutbox(root);
  const fileOutbox = new ProjectContextFileOutbox(root);
  try {
    // Resume existing batch if present.
    let batch = fileOutbox.currentBatchState();
    if (batch) {
      const batchPaths = batch.files.map((f) => f.path);
      const sameSet =
        batchPaths.length === paths.length && batchPaths.every((p, i) => p === paths[i]);
      if (!sameSet) {
        return {
          published: false,
          pending: true,
          blocked: false,
          incomplete: true,
          status: "mismatch",
          paths,
          deliveredPaths: batch.files.filter((f) => f.delivered).map((f) => f.path),
          pendingPaths: batch.files.filter((f) => !f.delivered).map((f) => f.path),
          sequence: batch.sequence || null,
          revisionId: batch.revisionId,
          revisionDigest: batch.revisionDigest,
        };
      }
    } else {
      // No batch pending. Ensure no single-file legacy pending and no manifest pending conflict.
      const pendingStatus = fileOutbox.status();
      if (pendingStatus.pending) {
        return {
          published: false,
          pending: true,
          blocked: pendingStatus.blocked,
          incomplete: true,
          status: "mismatch",
          paths,
          deliveredPaths: [],
          pendingPaths: paths,
          sequence: null,
          revisionId: null,
          revisionDigest: null,
        };
      }
      // Settle manifest outbox if pending for different reason? We must not steal.
      const mStatus = manifestOutbox.status();
      if (mStatus.pendingForSource > 0) {
        // Try to flush existing manifest pending (metadata/same flow) before starting.
        const settled = await manifestOutbox.flush({
          fetchImpl: options.fetchImpl,
          now: (options.now ?? Date.now)(),
        });
        if (settled.pendingForSource > 0) {
          return {
            published: false,
            pending: true,
            blocked: settled.blocked,
            incomplete: true,
            status: settled.blocked ? "blocked" : "pending",
            paths,
            deliveredPaths: [],
            pendingPaths: paths,
            sequence: null,
            revisionId: null,
            revisionDigest: null,
          };
        }
      }

      const captured = captureProjectContext(root, { selectPaths: paths });
      const selected = captured.selectedFiles ?? [];
      if (selected.length !== paths.length) err("Selected file is not eligible for publication");
      // Validate aggregate bytes pre-persist (capture already checked, keep defensive).
      let total = 0;
      for (const f of selected) {
        total += Buffer.byteLength(f.contentText, "utf8");
        if (total > 8 * 1024 * 1024) err("Selected file content exceeds the supported limit");
      }
      const manifestJson = JSON.stringify(captured.manifest);
      const manifestHash = createHash("sha256").update(manifestJson, "utf8").digest("hex");
      const captureId = randomUUID();

      // Durably persist redacted bytes before first manifest request, then reserve manifest sequence.
      fileOutbox.stageBatch({
        captureId,
        manifestJson,
        manifestHash,
        recordedAt: captured.recordedAt,
        sequence: 0,
        files: selected.map((f) => ({ path: f.path, contentText: f.contentText })),
      });
      let staged: { sequence: number; reused: boolean };
      try {
        staged = manifestOutbox.stageCaptured(captured.manifest, captured.recordedAt);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        const st = fileOutbox.status();
        return {
          published: false,
          pending: true,
          blocked: st.blocked || msg.includes("blocked"),
          incomplete: true,
          status: st.blocked || msg.includes("blocked") ? "blocked" : "pending",
          paths,
          deliveredPaths: [],
          pendingPaths: paths,
          sequence: 0,
          revisionId: null,
          revisionDigest: null,
        };
      }
      const pendingRow = manifestOutbox.db
        .prepare(
          "SELECT manifest,recorded_at,sequence FROM pending WHERE project_id=? AND source_id=? ORDER BY sequence DESC LIMIT 1",
        )
        .get(link.projectId, link.sourceId) as
        | { manifest: string; recorded_at: string; sequence: number }
        | undefined;
      const pendingHash = pendingRow
        ? createHash("sha256").update(String(pendingRow.manifest), "utf8").digest("hex")
        : null;
      if (
        !pendingRow ||
        pendingHash !== manifestHash ||
        String(pendingRow.recorded_at) !== captured.recordedAt ||
        Number(pendingRow.sequence) !== staged.sequence
      ) {
        const st = fileOutbox.status();
        return {
          published: false,
          pending: true,
          blocked: st.blocked,
          incomplete: true,
          status: "mismatch",
          paths,
          deliveredPaths: [],
          pendingPaths: paths,
          sequence: staged.sequence,
          revisionId: null,
          revisionDigest: null,
        };
      }
      fileOutbox.stageBatch({
        captureId,
        manifestJson,
        manifestHash,
        recordedAt: captured.recordedAt,
        sequence: staged.sequence,
        files: selected.map((f) => ({ path: f.path, contentText: f.contentText })),
      });
      batch = fileOutbox.currentBatchState();
    }

    // If batch has no revision yet, recover durable receipt or flush manifest (never renumber).
    if (!batch) err("Project file delivery is unavailable");
    if (!batch.revisionId || !batch.revisionDigest) {
      let b: NonNullable<typeof batch> = batch;
      const manifest = JSON.parse(b.manifestJson) as ProjectContextManifest;
      let receipt = manifestOutbox.publishedReceiptForCapture(b.manifestHash, b.recordedAt);
      if (receipt && b.sequence > 0 && receipt.sequence !== b.sequence) {
        const st = fileOutbox.status();
        return { published: false, pending: true, blocked: true, incomplete: true, status: "blocked", paths, deliveredPaths: b.files.filter(f=>f.delivered).map(f=>f.path), pendingPaths: b.files.filter(f=>!f.delivered).map(f=>f.path), sequence: b.sequence, revisionId: null, revisionDigest: null };
      }
      if (!receipt) {
        const pendingRow = manifestOutbox.db
          .prepare("SELECT sequence,recorded_at,manifest,binding_key FROM pending WHERE project_id=? AND source_id=? AND binding_key=? ORDER BY sequence DESC LIMIT 1")
          .get(link.projectId, link.sourceId) as { sequence: number; recorded_at: string; manifest: string; binding_key: string } | undefined;
        if (pendingRow) {
          const pendingHash = createHash("sha256").update(String(pendingRow.manifest), "utf8").digest("hex");
          const seqMatch = b.sequence === 0 || Number(pendingRow.sequence) === b.sequence;
          if (!seqMatch || pendingRow.recorded_at !== b.recordedAt || pendingHash !== b.manifestHash) {
            const st = fileOutbox.status();
            return { published: false, pending: true, blocked: st.blocked, incomplete: true, status: "mismatch", paths, deliveredPaths: b.files.filter(f=>f.delivered).map(f=>f.path), pendingPaths: b.files.filter(f=>!f.delivered).map(f=>f.path), sequence: b.sequence, revisionId: null, revisionDigest: null };
          }
          if (b.sequence === 0) {
            fileOutbox.stageBatch({ captureId: b.captureId, manifestJson: b.manifestJson, manifestHash: b.manifestHash, recordedAt: b.recordedAt, sequence: Number(pendingRow.sequence), files: b.files.map((f)=>({path:f.path, contentText:f.contentText})) });
            b = fileOutbox.currentBatchState() as NonNullable<typeof b>;
            if (!b) err("Project file delivery is unavailable");
          }
        } else {
          // No pending row. For seq>0 this means sent/unknown or conflicting state; do not renumber.
          if (b.sequence > 0) {
            const st = fileOutbox.status();
            return { published: false, pending: true, blocked: true, incomplete: true, status: "blocked", paths, deliveredPaths: b.files.filter(f=>f.delivered).map(f=>f.path), pendingPaths: b.files.filter(f=>!f.delivered).map(f=>f.path), sequence: b.sequence, revisionId: null, revisionDigest: null };
          }
          try {
            const staged = manifestOutbox.stageCaptured(manifest, b.recordedAt);
            const stagedPending = manifestOutbox.db.prepare("SELECT manifest FROM pending WHERE project_id=? AND source_id=? AND binding_key=? AND sequence=?").get(link.projectId, link.sourceId, manifestOutbox.key, staged.sequence) as { manifest: string } | undefined;
            const stagedHash = stagedPending ? createHash("sha256").update(String(stagedPending.manifest), "utf8").digest("hex") : null;
            if (stagedHash !== b.manifestHash) {
              const st = fileOutbox.status();
              return { published: false, pending: true, blocked: true, incomplete: true, status: st.blocked ? "blocked" : "mismatch", paths, deliveredPaths: b.files.filter(f=>f.delivered).map(f=>f.path), pendingPaths: b.files.filter(f=>!f.delivered).map(f=>f.path), sequence: b.sequence, revisionId: null, revisionDigest: null };
            }
            fileOutbox.stageBatch({ captureId: b.captureId, manifestJson: b.manifestJson, manifestHash: b.manifestHash, recordedAt: b.recordedAt, sequence: staged.sequence, files: b.files.map((f)=>({path:f.path, contentText:f.contentText})) });
            b = fileOutbox.currentBatchState() as NonNullable<typeof b>;
            if (!b) err("Project file delivery is unavailable");
          } catch (e) {
            const msg = e instanceof Error ? e.message : "";
            const st = fileOutbox.status();
            return { published: false, pending: true, blocked: st.blocked || msg.includes("blocked"), incomplete: true, status: st.blocked || msg.includes("blocked") ? "blocked" : "pending", paths, deliveredPaths: b.files.filter(f=>f.delivered).map(f=>f.path), pendingPaths: b.files.filter(f=>!f.delivered).map(f=>f.path), sequence: b.sequence, revisionId: null, revisionDigest: null };
          }
        }
        const now = options.now ?? Date.now;
        const flushed = await manifestOutbox.flush({ fetchImpl: options.fetchImpl, now: now() });
        receipt = manifestOutbox.publishedReceiptForCapture(b.manifestHash, b.recordedAt);
        if (!receipt) {
          const st = manifestOutbox.status();
          const fst = fileOutbox.status();
          const blocked = st.blocked || fst.blocked;
          return { published: false, pending: !blocked, blocked, incomplete: true, status: blocked ? "blocked" : "pending", paths, deliveredPaths: b.files.filter(f=>f.delivered).map(f=>f.path), pendingPaths: b.files.filter(f=>!f.delivered).map(f=>f.path), sequence: b.sequence, revisionId: null, revisionDigest: null };
        }
      }
      if (receipt.sequence !== b.sequence && b.sequence > 0) {
        return { published: false, pending: true, blocked: true, incomplete: true, status: "blocked", paths, deliveredPaths: b.files.filter(f=>f.delivered).map(f=>f.path), pendingPaths: b.files.filter(f=>!f.delivered).map(f=>f.path), sequence: b.sequence, revisionId: null, revisionDigest: null };
      }
      if (b.sequence === 0) {
        fileOutbox.stageBatch({ captureId: b.captureId, manifestJson: b.manifestJson, manifestHash: b.manifestHash, recordedAt: b.recordedAt, sequence: receipt.sequence, files: b.files.map((f)=>({path:f.path, contentText:f.contentText})) });
        b = fileOutbox.currentBatchState() as NonNullable<typeof b>;
        if (!b) err("Project file delivery is unavailable");
      }
      fileOutbox.bindBatchRevision(b.captureId, receipt.revisionId, receipt.revisionDigest);
      batch = fileOutbox.currentBatchState();
      if (!batch) err("Project file delivery is unavailable");
    }

    // Deliver files in deterministic order, one by one.
    const now = options.now ?? Date.now;
    let safety = 0;
    while (safety++ < 200) {
      const cur = fileOutbox.currentBatchState();
      if (!cur) break;
      const next = cur.files.find((f) => !f.delivered);
      if (!next) break;
      const res = await fileOutbox.flush({ fetchImpl: options.fetchImpl, now: now() });
      if (res.blocked) {
        const st = fileOutbox.currentBatchState();
        const deliveredPaths = (st?.files ?? cur.files)
          .filter((f) => f.delivered)
          .map((f) => f.path);
        const pendingPaths = (st?.files ?? cur.files)
          .filter((f) => !f.delivered)
          .map((f) => f.path);
        return {
          published: false,
          pending: pendingPaths.length > 0,
          blocked: true,
          incomplete: pendingPaths.length > 0,
          status: "blocked",
          paths,
          deliveredPaths,
          pendingPaths,
          sequence: cur.sequence,
          revisionId: cur.revisionId,
          revisionDigest: cur.revisionDigest,
        };
      }
      const after = fileOutbox.currentBatchState();
      const remaining = after?.files.filter((f) => !f.delivered).length ?? 0;
      if (!res.deliveredReceipt && remaining > 0) {
        const deliveredPaths = (after?.files ?? []).filter((f) => f.delivered).map((f) => f.path);
        const pendingPaths = (after?.files ?? cur.files)
          .filter((f) => !f.delivered)
          .map((f) => f.path);
        return {
          published: false,
          pending: true,
          blocked: false,
          incomplete: true,
          status: "pending",
          paths,
          deliveredPaths,
          pendingPaths,
          sequence: cur.sequence,
          revisionId: cur.revisionId,
          revisionDigest: cur.revisionDigest,
        };
      }
      if (remaining === 0) {
        const deliveredPaths = cur.files.map((f) => f.path);
        return {
          published: true,
          pending: false,
          blocked: false,
          incomplete: false,
          status: "delivered",
          paths,
          deliveredPaths,
          pendingPaths: [],
          sequence: cur.sequence,
          revisionId: cur.revisionId,
          revisionDigest: cur.revisionDigest,
        };
      }
    }
    const end = fileOutbox.currentBatchState();
    const deliveredPaths = (end?.files ?? []).filter((f) => f.delivered).map((f) => f.path);
    const pendingPaths = (end?.files ?? []).filter((f) => !f.delivered).map((f) => f.path);
    return {
      published: pendingPaths.length === 0,
      pending: pendingPaths.length > 0,
      blocked: false,
      incomplete: pendingPaths.length > 0,
      status: pendingPaths.length === 0 ? "delivered" : "pending",
      paths,
      deliveredPaths,
      pendingPaths,
      sequence: end?.sequence ?? null,
      revisionId: end?.revisionId ?? null,
      revisionDigest: end?.revisionDigest ?? null,
    };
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
