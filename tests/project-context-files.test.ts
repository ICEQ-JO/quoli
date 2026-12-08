import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ProjectContextFileOutbox } from "../server/project-context-files.ts";
import { linkProject, PROJECT_CONSENT, projectLinkFile } from "../server/project-link.ts";

const PROJECT = "10000000-0000-4000-8000-000000000001";
const SOURCE = "20000000-0000-4000-8000-000000000001";
const REV = "30000000-0000-4000-8000-000000000001";
const DIGEST = `sha256:${"a".repeat(64)}`;
const CODE = `qc_${"a".repeat(48)}`;
const CREDENTIAL = `qp_${"b".repeat(64)}`;

type Env = { root: string; temp: string; cleanup: () => void };

async function fixture(serviceUrl = "http://127.0.0.1:9"): Promise<Env> {
  const temp = mkdtempSync(join(tmpdir(), "quoli-ctx-files-"));
  const root = join(temp, "repo");
  // validateRepo requires a git top-level dir; create minimal .git marker dir is insufficient.
  // Use a real git repo but no identity needed.
  const { execFileSync } = await import("node:child_process");
  execFileSync("git", ["init", "-q", root]);
  const oldHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = join(temp, "home");
  await linkProject(
    root,
    PROJECT,
    CODE,
    PROJECT_CONSENT,
    { url: serviceUrl, publishableKey: "public-synthetic" },
    {
      fetchImpl: (async () =>
        Response.json({
          project_id: PROJECT,
          source_id: SOURCE,
          project_name: "Synthetic",
          credential: CREDENTIAL,
        })) as typeof fetch,
    },
  );
  return {
    root,
    temp,
    cleanup() {
      if (oldHome === undefined) delete process.env.QUOLI_HOME;
      else process.env.QUOLI_HOME = oldHome;
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

function dbPath(root: string): string {
  return projectLinkFile(root).replace(/\.json$/, ".context-files.db");
}

function ack(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: 1,
    project_id: PROJECT,
    source_id: SOURCE,
    revision_id: REV,
    path: "src/app.ts",
    status: "admitted",
    duplicate: false,
    stored_sha256: "c".repeat(64),
    client_content_sha256: overrides.client_content_sha256 ?? "d".repeat(64),
    redaction_applied: true,
    size_bytes: 10,
    ...overrides,
  };
}

test("redacts before persistence/hash/transmission and never stores raw secret in SQLite", async () => {
  const f = await fixture();
  try {
    const secret = "token=sk-abcdefghijklmnopqrstuvwxyz1234567890";
    const calls: Array<Record<string, unknown>> = [];
    const outbox = new ProjectContextFileOutbox(f.root);
    const staged = outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: secret,
    });
    assert.deepEqual(staged, { staged: true, reused: false });

    // Inspect DB before any network call.
    const db = new DatabaseSync(dbPath(f.root), { readOnly: true });
    try {
      const row = db
        .prepare(
          "SELECT content_text, client_content_sha256, bytes FROM pending WHERE project_id=? AND source_id=?",
        )
        .get(PROJECT, SOURCE) as {
        content_text: string;
        client_content_sha256: string;
        bytes: number;
      };
      assert.equal(row.content_text.includes("sk-"), false);
      assert.match(row.content_text, /\[redacted\]/);
      const expectedHash = createHash("sha256").update(row.content_text, "utf8").digest("hex");
      assert.equal(row.client_content_sha256, expectedHash);
      assert.equal(row.bytes, Buffer.byteLength(row.content_text, "utf8"));
    } finally {
      db.close();
    }

    const status = await outbox.flush({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push(body);
        return Response.json(
          ack({
            client_content_sha256: body.p_client_content_sha256,
            duplicate: false,
            redaction_applied: true,
            size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
          }),
        );
      },
    });
    outbox.close();
    assert.equal(calls.length, 1);
    assert.equal(String(calls[0].p_content_text).includes("sk-"), false);
    assert.match(String(calls[0].p_content_text), /\[redacted\]/);
    assert.equal(
      calls[0].p_client_content_sha256,
      createHash("sha256").update(String(calls[0].p_content_text), "utf8").digest("hex"),
    );
    assert.equal(status.pending, false);
  } finally {
    f.cleanup();
  }
});

test("offline then restart retries same redacted bytes/hash/identity and clears on exact ACK", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "hello world",
    });
    const before = new DatabaseSync(dbPath(f.root), { readOnly: true });
    let rowBefore: Record<string, unknown>;
    try {
      rowBefore = before
        .prepare("SELECT * FROM pending WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as Record<string, unknown>;
    } finally {
      before.close();
    }
    const s1 = await outbox.flush({
      fetchImpl: async () => {
        throw new Error("offline");
      },
      now: 1000,
    });
    assert.equal(s1.pending, true);
    outbox.close();

    const outbox2 = new ProjectContextFileOutbox(f.root);
    const calls: Array<Record<string, unknown>> = [];
    const s2 = await outbox2.flush({
      now: 10_000,
      fetchImpl: async (_url, init) => {
        calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json(
          ack({
            client_content_sha256: String(
              (JSON.parse(String(init?.body)) as Record<string, unknown>).p_client_content_sha256,
            ),
            redaction_applied: false,
            size_bytes: Buffer.byteLength(
              String((JSON.parse(String(init?.body)) as Record<string, unknown>).p_content_text),
              "utf8",
            ),
            stored_sha256: createHash("sha256")
              .update(
                String((JSON.parse(String(init?.body)) as Record<string, unknown>).p_content_text),
                "utf8",
              )
              .digest("hex"),
          }),
        );
      },
    });
    outbox2.close();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].p_revision_id, rowBefore.revision_id);
    assert.equal(calls[0].p_revision_digest, rowBefore.revision_digest);
    assert.equal(calls[0].p_path, rowBefore.path);
    assert.equal(calls[0].p_content_text, rowBefore.content_text);
    assert.equal(calls[0].p_client_content_sha256, rowBefore.client_content_sha256);
    assert.equal(s2.pending, false);
  } finally {
    f.cleanup();
  }
});

test("lost response after server commit keeps pending and duplicate ACK clears it", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const good = ack({
        client_content_sha256: String(body.p_client_content_sha256),
        duplicate: calls > 1,
        redaction_applied: false,
        size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
        stored_sha256: createHash("sha256")
          .update(String(body.p_content_text), "utf8")
          .digest("hex"),
      });
      if (calls === 1) throw new Error("response lost");
      return Response.json(good);
    };
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "same bytes",
    });
    const s1 = await outbox.flush({ fetchImpl, now: 1000 });
    assert.equal(s1.pending, true);
    const s2 = await outbox.flush({ fetchImpl, now: 5000 });
    assert.equal(s2.pending, false);
    outbox.close();
    assert.equal(calls, 2);
  } finally {
    f.cleanup();
  }
});

test("malformed ACK never clears pending", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "ok",
    });
    const bad = ack({ status: "nope" });
    const s = await outbox.flush({
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ ...bad, client_content_sha256: body.p_client_content_sha256 });
      },
      now: 1,
    });
    assert.equal(s.pending, true);
    assert.equal(s.lastError, "protocol");
    outbox.close();
  } finally {
    f.cleanup();
  }
});

test("authority change blocks old pending without reassignment or send", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "ok",
    });
    outbox.close();

    // Simulate a different credential in the binding file (authority change).
    const file = projectLinkFile(f.root);
    const link = JSON.parse((await import("node:fs")).readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    link.credential = `qp_${"c".repeat(64)}`;
    writeFileSync(file, JSON.stringify(link));

    let calls = 0;
    const outbox2 = new ProjectContextFileOutbox(f.root);
    await assert.rejects(
      () =>
        outbox2.flush({
          fetchImpl: async () => {
            calls += 1;
            return Response.json(ack());
          },
        }),
      /reconnect explicitly|connection changed/i,
    );
    outbox2.close();
    assert.equal(calls, 0);

    const db = new DatabaseSync(dbPath(f.root), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT blocked, error FROM delivery WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as { blocked: number; error: string | null };
      assert.equal(row.blocked, 1);
      assert.equal(row.error, "authorization");
      const pending = db
        .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as { n: number };
      assert.equal(pending.n, 1);
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
});

test("rejects sensitive paths, invalid UTF-8 bytes, and oversized content", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    assert.throws(
      () =>
        outbox.stage({ revisionId: REV, revisionDigest: DIGEST, path: ".env", contentText: "x" }),
      /not eligible|path/i,
    );
    assert.throws(
      () =>
        outbox.stage({
          revisionId: REV,
          revisionDigest: DIGEST,
          path: "src/secret.pem",
          contentText: "x",
        }),
      /not eligible|path/i,
    );
    assert.throws(
      () =>
        outbox.stage({
          revisionId: REV,
          revisionDigest: DIGEST,
          path: "../x.ts",
          contentText: "x",
        }),
      /not eligible|path/i,
    );
    // Invalid UTF-8 cannot be represented as a JS string; a lone surrogate is invalid Unicode.
    assert.throws(
      () =>
        outbox.stage({
          revisionId: REV,
          revisionDigest: DIGEST,
          path: "src/a.ts",
          contentText: "\uD800",
        }),
      /content|utf|invalid/i,
    );
    // Oversized.
    const big = "a".repeat(512 * 1024 + 1);
    assert.throws(
      () =>
        outbox.stage({
          revisionId: REV,
          revisionDigest: DIGEST,
          path: "src/a.ts",
          contentText: big,
        }),
      /exceeds|limit/i,
    );
    outbox.close();

    const db = new DatabaseSync(dbPath(f.root), { readOnly: true });
    try {
      const pending = db.prepare("SELECT COUNT(*) AS n FROM pending").get() as { n: number };
      assert.equal(pending.n, 0);
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
});

test("two real Node processes: leased send blocks second process and pending is not replaced", async () => {
  let server: ReturnType<typeof createServer> | null = null;
  const children: Array<ReturnType<typeof spawn>> = [];
  const temp = mkdtempSync(join(tmpdir(), "quoli-ctx-files-2p-"));
  const root = join(temp, "repo");
  const oldHome = process.env.QUOLI_HOME;
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init", "-q", root]);
    process.env.QUOLI_HOME = join(temp, "home");

    let release: (() => void) | null = null;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const calls: Array<Record<string, unknown>> = [];
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      calls.push(body);
      await hold;
      const reply = {
        schema_version: 1,
        project_id: String(body.p_project_id),
        source_id: String(body.p_source_id),
        revision_id: String(body.p_revision_id),
        path: String(body.p_path),
        status: "admitted",
        duplicate: false,
        stored_sha256: createHash("sha256")
          .update(String(body.p_content_text), "utf8")
          .digest("hex"),
        client_content_sha256: String(body.p_client_content_sha256),
        redaction_applied: false,
        size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
    const srv = server;
    if (!srv) throw new Error("server not started");
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    await linkProject(
      root,
      PROJECT,
      CODE,
      PROJECT_CONSENT,
      { url: `http://127.0.0.1:${port}`, publishableKey: "public-synthetic" },
      {
        fetchImpl: (async () =>
          Response.json({
            project_id: PROJECT,
            source_id: SOURCE,
            project_name: "Synthetic",
            credential: CREDENTIAL,
          })) as typeof fetch,
      },
    );

    const outbox = new ProjectContextFileOutbox(root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "hello",
    });
    outbox.close();

    const modulePath = join(process.cwd(), "server/project-context-files.ts");
    const script = join(temp, "worker.mjs");
    writeFileSync(
      script,
      `
      import { ProjectContextFileOutbox } from ${JSON.stringify(modulePath)};
      const outbox = new ProjectContextFileOutbox(process.env.ROOT);
      try {
        const s = await outbox.flush({ now: Date.now() });
        process.stdout.write(JSON.stringify(s));
      } finally {
        outbox.close();
      }
    `,
    );

    const env = { ...process.env, ROOT: root, QUOLI_HOME: join(temp, "home") };
    const child1 = spawn(process.execPath, ["--import", "tsx", script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child1);

    // Explicit barrier: wait until server received first request and lease is visible.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (calls.length === 1) {
        const db = new DatabaseSync(dbPath(root), { readOnly: true, timeout: 1000 });
        try {
          const row = db
            .prepare("SELECT lease FROM delivery WHERE project_id=? AND source_id=?")
            .get(PROJECT, SOURCE) as { lease: string | null } | undefined;
          if (row?.lease) break;
        } finally {
          db.close();
        }
      }
      await delay(50);
    }
    assert.equal(calls.length, 1, "first process should have sent one request");

    // Second process attempts flush while first is leased/held.
    const child2 = spawn(process.execPath, ["--import", "tsx", script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child2);
    let out2 = "";
    child2.stdout.on("data", (d) => {
      out2 += String(d);
    });
    const code2 = await Promise.race([
      new Promise<number>((r) => child2.on("close", (code) => r(code ?? 1))),
      delay(10_000).then(() => -1),
    ]);
    assert.equal(code2, 0, `child2 exit ${code2}`);
    const status2 = JSON.parse(out2 || "{}") as { pending?: boolean };
    assert.equal(status2.pending, true);
    assert.equal(calls.length, 1, "second process must not send while lease is held");

    // Release first request.
    if (release) release();
    let out1 = "";
    child1.stdout.on("data", (d) => {
      out1 += String(d);
    });
    const code1 = await new Promise<number>((r) => child1.on("close", (code) => r(code ?? 1)));
    assert.equal(code1, 0);
    const status1 = JSON.parse(out1 || "{}") as { pending?: boolean };
    assert.equal(status1.pending, false);
    assert.equal(calls.length, 1);
  } finally {
    for (const c of children)
      try {
        c.kill("SIGKILL");
      } catch {}
    await new Promise<void>((r) => server?.close(() => r()) ?? r());
    if (oldHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = oldHome;
    rmSync(temp, { recursive: true, force: true });
  }
});
