import { randomInt, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AGENT_KINDS, type AgentKind } from "../shared/model.ts";
import {
  PROJECT_BATCH_BYTES,
  PROJECT_BATCH_EVENTS,
  PROJECT_BATCH_VERSION,
  PROJECT_EVENT_BYTES,
  type ProjectBatch,
  type ProjectEnvelope,
} from "../shared/project-delivery.ts";
import { validateRepo } from "./connect.ts";
import { git } from "./ingest.ts";
import { nativePath } from "./paths.ts";
import {
  loadProjectLink,
  type ProjectLink,
  projectLinkFile,
  projectService,
  readProjectReply,
} from "./project-link.ts";
import { redact } from "./redact.ts";

const MAX_ENTRIES = 10_000;
const MAX_BYTES = 50 * 1024 * 1024;
type Failure = "network" | "service" | "protocol" | "authorization" | "schema";

export class ProjectOutbox {
  readonly db: DatabaseSync;
  readonly root: string;

  constructor(root: string) {
    this.root = validateRepo(root);
    const file = projectLinkFile(this.root).replace(/\.json$/, ".outbox.db");
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(dirname(file), 0o700);
    this.db = new DatabaseSync(file);
    if (process.platform !== "win32") chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=500;
      CREATE TABLE IF NOT EXISTS pending (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL, source_id TEXT NOT NULL,
        agent TEXT NOT NULL, recorded_at TEXT NOT NULL, payload TEXT NOT NULL, bytes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pending_source ON pending(project_id,source_id,sequence);
      CREATE TABLE IF NOT EXISTS delivery (
        project_id TEXT NOT NULL, source_id TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
        blocked INTEGER NOT NULL DEFAULT 0, error TEXT,
        lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(project_id,source_id)
      );
      CREATE TABLE IF NOT EXISTS capture_status (id INTEGER PRIMARY KEY CHECK(id=1), gaps INTEGER NOT NULL);
      INSERT OR IGNORE INTO capture_status VALUES(1,0);
    `);
  }

  private binding(): ProjectLink {
    const link = loadProjectLink(this.root);
    if (!link) throw new Error("No valid project connection; queued data is retained");
    this.db
      .prepare("INSERT OR IGNORE INTO delivery(project_id,source_id) VALUES(?,?)")
      .run(link.projectId, link.sourceId);
    return link;
  }

  /** Only new admitted events enter here; no scan/import of a prior local history. */
  enqueue(
    payload: Record<string, unknown>,
    agent: AgentKind = "claude-code",
    recordedAt = new Date().toISOString(),
  ): string {
    const link = this.binding();
    if (
      !AGENT_KINDS.includes(agent) ||
      typeof payload.session_id !== "string" ||
      !payload.session_id ||
      payload.session_id.length > 256 ||
      typeof payload.hook_event_name !== "string" ||
      !payload.hook_event_name ||
      payload.hook_event_name.length > 80 ||
      typeof payload.cwd !== "string" ||
      !isAbsolute(payload.cwd)
    )
      throw new Error("Event does not belong to this project or has an unsupported shape");
    const top = git(payload.cwd, ["rev-parse", "--show-toplevel"]);
    if (!top || nativePath(top) !== this.root)
      throw new Error("Event is outside this project's checkout");
    const at = new Date(recordedAt).toISOString();
    const clean: Record<string, unknown> = { ...payload, cwd: "." };
    delete clean.transcript_path;
    delete clean.agent_transcript_path;
    const text = redact(
      JSON.stringify(clean, (_key, value) =>
        typeof value === "string" ? value.replaceAll(this.root, "[project]") : value,
      ),
    );
    const bytes = Buffer.byteLength(text);
    if (bytes > PROJECT_EVENT_BYTES) {
      this.db.exec("UPDATE capture_status SET gaps=gaps+1 WHERE id=1");
      throw new Error("Event exceeds the delivery limit; gap recorded");
    }
    const id = randomUUID();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const state = this.db
        .prepare("SELECT blocked FROM delivery WHERE project_id=? AND source_id=?")
        .get(link.projectId, link.sourceId);
      if (state?.blocked)
        throw new Error("Project delivery is blocked; reconnect explicitly before recording more");
      const usage = this.db
        .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM pending")
        .get();
      if (Number(usage?.n) >= MAX_ENTRIES || Number(usage?.bytes) + bytes > MAX_BYTES) {
        this.db.exec("UPDATE capture_status SET gaps=gaps+1 WHERE id=1; COMMIT");
        throw new Error("Project outbox is full; existing records retained and gap recorded");
      }
      this.db
        .prepare(
          "INSERT INTO pending(event_id,project_id,source_id,agent,recorded_at,payload,bytes) VALUES(?,?,?,?,?,?,?)",
        )
        .run(id, link.projectId, link.sourceId, agent, at, text, bytes);
      this.db.exec("COMMIT");
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    return id;
  }

  status() {
    const link = loadProjectLink(this.root);
    const total = this.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(bytes),0) AS bytes FROM pending")
      .get();
    const current = link
      ? this.db
          .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
          .get(link.projectId, link.sourceId)
      : null;
    const state = link
      ? this.db
          .prepare(
            "SELECT attempts,retry_at,blocked,error FROM delivery WHERE project_id=? AND source_id=?",
          )
          .get(link.projectId, link.sourceId)
      : null;
    return {
      connected: !!link,
      projectId: link?.projectId ?? null,
      sourceId: link?.sourceId ?? null,
      pending: Number(total?.n),
      pendingForSource: Number(current?.n ?? 0),
      bytes: Number(total?.bytes),
      gaps: Number(this.db.prepare("SELECT gaps FROM capture_status WHERE id=1").get()?.gaps),
      blocked: !link || !!state?.blocked,
      lastError: state?.error ?? null,
      retryAt: Number(state?.retry_at ?? 0),
    };
  }

  /** One bounded, leased batch. Network work never holds a SQLite transaction. */
  async flush({
    fetchImpl = fetch,
    now = Date.now(),
  }: {
    fetchImpl?: typeof fetch;
    now?: number;
  } = {}) {
    const link = this.binding();
    const lease = randomUUID();
    const claimed = this.db
      .prepare(`UPDATE delivery SET lease=?,lease_until=?
      WHERE project_id=? AND source_id=? AND blocked=0 AND retry_at<=? AND lease_until<=?`)
      .run(lease, now + 30_000, link.projectId, link.sourceId, now, now);
    if (!claimed.changes) return this.status();
    let failure: Failure | null = null;
    try {
      await (async () => {
        const rows = this.db
          .prepare(
            "SELECT * FROM pending WHERE project_id=? AND source_id=? ORDER BY sequence LIMIT ?",
          )
          .all(link.projectId, link.sourceId, PROJECT_BATCH_EVENTS);
        const batch: ProjectBatch = { schema_version: PROJECT_BATCH_VERSION, events: [] };
        for (const row of rows) {
          const event: ProjectEnvelope = {
            event_id: String(row.event_id),
            source_sequence: Number(row.sequence),
            recorded_at: String(row.recorded_at),
            agent: row.agent as AgentKind,
            payload: JSON.parse(String(row.payload)),
          };
          batch.events.push(event);
          if (Buffer.byteLength(JSON.stringify(batch)) > PROJECT_BATCH_BYTES) {
            batch.events.pop();
            break;
          }
        }
        if (!batch.events.length) return;
        const service = projectService(link.service);
        let res: Response;
        try {
          res = await fetchImpl(`${service.url}/rest/v1/rpc/project_ingest`, {
            method: "POST",
            headers: { "Content-Type": "application/json", apikey: service.publishableKey },
            body: JSON.stringify({
              p_project_id: link.projectId,
              p_source_id: link.sourceId,
              p_credential: link.credential,
              p_batch: batch,
            }),
            signal: AbortSignal.timeout(10_000),
            redirect: "error",
          });
        } catch {
          failure = "network";
          return;
        }
        if (res.status === 401 || res.status === 403) {
          failure = "authorization";
          await res.body?.cancel();
          return;
        }
        let reply: Record<string, unknown>;
        try {
          reply = (await readProjectReply(res)) as Record<string, unknown>;
        } catch {
          failure = "protocol";
          return;
        }
        if (!res.ok) {
          failure =
            res.status === 401 || res.status === 403 || reply?.code === "28000"
              ? "authorization"
              : reply?.code === "22023"
                ? "schema"
                : "service";
          return;
        }
        const ids = batch.events.map((e) => e.event_id).sort();
        const acknowledged = Array.isArray(reply?.acknowledged) ? reply.acknowledged : [];
        if (
          reply?.schema_version !== 1 ||
          reply.project_id !== link.projectId ||
          reply.source_id !== link.sourceId ||
          acknowledged.length !== ids.length ||
          !acknowledged.every((id) => typeof id === "string") ||
          JSON.stringify([...acknowledged].sort()) !== JSON.stringify(ids)
        ) {
          failure = "protocol";
          return;
        }
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const active = this.db
            .prepare("SELECT lease FROM delivery WHERE project_id=? AND source_id=?")
            .get(link.projectId, link.sourceId);
          if (active?.lease === lease) {
            const remove = this.db.prepare(
              "DELETE FROM pending WHERE project_id=? AND source_id=? AND event_id=?",
            );
            for (const id of ids) remove.run(link.projectId, link.sourceId, id);
            this.db
              .prepare(
                "UPDATE delivery SET attempts=0,retry_at=0,error=NULL WHERE project_id=? AND source_id=?",
              )
              .run(link.projectId, link.sourceId);
          }
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      })();
    } finally {
      if (failure) {
        const attempts =
          Number(
            this.db
              .prepare("SELECT attempts FROM delivery WHERE project_id=? AND source_id=?")
              .get(link.projectId, link.sourceId)?.attempts ?? 0,
          ) + 1;
        this.db
          .prepare(
            `UPDATE delivery SET attempts=?,retry_at=?,blocked=?,error=? WHERE project_id=? AND source_id=? AND lease=?`,
          )
          .run(
            attempts,
            now + Math.min(300_000, 1000 * 2 ** Math.min(attempts, 8)) + randomInt(1000),
            Number(failure === "authorization" || failure === "schema"),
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

export async function projectDeliveryCli(args: string[]): Promise<number> {
  if (args.length !== 2 || !["delivery", "flush"].includes(args[0])) {
    console.error("Usage: quoli project delivery|flush <absolute-repo-path>");
    return 1;
  }
  let outbox: ProjectOutbox | undefined;
  try {
    outbox = new ProjectOutbox(args[1]);
    if (args[0] === "flush") await outbox.flush();
    const status = outbox.status();
    console.log(JSON.stringify(status));
    return status.blocked || status.lastError ? 1 : 0;
  } catch {
    console.error("Project delivery unavailable; existing queue retained");
    return 1;
  } finally {
    outbox?.close();
  }
}
