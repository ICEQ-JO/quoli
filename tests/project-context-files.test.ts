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

test("rejects NUL content but allows empty and exact 512KiB content", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    assert.throws(
      () =>
        outbox.stage({
          revisionId: REV,
          revisionDigest: DIGEST,
          path: "src/a.ts",
          contentText: "a\0b",
        }),
      /invalid/i,
    );

    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/empty.ts",
      contentText: "",
    });
    let calls: Array<Record<string, unknown>> = [];
    const s1 = await outbox.flush({
      now: 1,
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push(body);
        return Response.json(
          ack({
            path: "src/empty.ts",
            client_content_sha256: String(body.p_client_content_sha256),
            redaction_applied: false,
            size_bytes: 0,
            stored_sha256: String(body.p_client_content_sha256),
          }),
        );
      },
    });
    assert.equal(s1.pending, false);
    assert.equal(calls[0].p_content_text, "");
    outbox.close();

    const outbox2 = new ProjectContextFileOutbox(f.root);
    const exact = "x".repeat(512 * 1024);
    outbox2.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/big.ts",
      contentText: exact,
    });
    calls = [];
    const s2 = await outbox2.flush({
      now: 2,
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        calls.push(body);
        return Response.json(
          ack({
            path: "src/big.ts",
            revision_id: REV,
            client_content_sha256: String(body.p_client_content_sha256),
            redaction_applied: false,
            size_bytes: 512 * 1024,
            stored_sha256: String(body.p_client_content_sha256),
          }),
        );
      },
    });
    assert.equal(s2.pending, false);
    assert.equal(Buffer.byteLength(String(calls[0].p_content_text), "utf8"), 512 * 1024);
    outbox2.close();
  } finally {
    f.cleanup();
  }
});

test("file publish sends apikey without Authorization bearer", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "ok",
    });
    let headers: Record<string, string> = {};
    await outbox.flush({
      now: 1,
      fetchImpl: async (_u, init) => {
        headers = Object.fromEntries(new Headers(init?.headers).entries());
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json(
          ack({
            client_content_sha256: String(body.p_client_content_sha256),
            stored_sha256: String(body.p_client_content_sha256),
            redaction_applied: false,
            size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
          }),
        );
      },
    });
    assert.equal(headers.apikey, "public-synthetic");
    assert.equal("authorization" in headers, false);
    outbox.close();
  } finally {
    f.cleanup();
  }
});

test("authorization/schema/PT409 responses block and retain pending without clearing", async () => {
  const cases = [
    {
      name: "authorization",
      res: () =>
        new Response(JSON.stringify({ code: "28000" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    },
    {
      name: "schema",
      res: () =>
        new Response(JSON.stringify({ code: "22023" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    },
    {
      name: "conflict",
      res: () =>
        new Response(JSON.stringify({ code: "PT409" }), {
          status: 409,
          headers: { "content-type": "application/json" },
        }),
    },
  ] as const;
  for (const c of cases) {
    const f = await fixture();
    try {
      const outbox = new ProjectContextFileOutbox(f.root);
      outbox.stage({
        revisionId: REV,
        revisionDigest: DIGEST,
        path: "src/app.ts",
        contentText: "ok",
      });
      const s = await outbox.flush({ now: 1, fetchImpl: async () => c.res() });
      assert.equal(s.pending, true, c.name);
      assert.equal(s.blocked, true, c.name);
      assert.equal(
        s.lastError,
        c.name === "authorization"
          ? "authorization"
          : c.name === "conflict"
            ? "conflict"
            : "schema",
      );
      outbox.close();
      const db = new DatabaseSync(dbPath(f.root), { readOnly: true });
      try {
        const pending = db.prepare("SELECT COUNT(*) AS n FROM pending").get() as { n: number };
        assert.equal(pending.n, 1, c.name);
      } finally {
        db.close();
      }
    } finally {
      f.cleanup();
    }
  }
});

test("mismatching redaction_applied=false ACK keeps pending", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "hello",
    });
    const badHash = await outbox.flush({
      now: 1,
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json(
          ack({
            client_content_sha256: String(body.p_client_content_sha256),
            redaction_applied: false,
            size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
            stored_sha256: "0".repeat(64),
          }),
        );
      },
    });
    assert.equal(badHash.pending, true);
    assert.equal(badHash.lastError, "protocol");

    const badSize = await outbox.flush({
      now: 10_000,
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const hash = String(body.p_client_content_sha256);
        return Response.json(
          ack({
            client_content_sha256: hash,
            redaction_applied: false,
            size_bytes: 1,
            stored_sha256: hash,
          }),
        );
      },
    });
    assert.equal(badSize.pending, true);
    assert.equal(badSize.lastError, "protocol");
    outbox.close();
  } finally {
    f.cleanup();
  }
});

test("corrupted pending row is blocked without transmission", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "token=sk-abcdefghijklmnopqrstuvwxyz1234567890",
    });
    outbox.close();
    const db = new DatabaseSync(dbPath(f.root));
    try {
      // Corrupt: put raw secret back and break hash/bytes.
      db.prepare(
        "UPDATE pending SET content_text=?, client_content_sha256=?, bytes=? WHERE project_id=? AND source_id=?",
      ).run("token=sk-abcdefghijklmnopqrstuvwxyz1234567890", "f".repeat(64), 999, PROJECT, SOURCE);
    } finally {
      db.close();
    }

    const outbox2 = new ProjectContextFileOutbox(f.root);
    let calls = 0;
    const s = await outbox2.flush({
      now: 1,
      fetchImpl: async () => {
        calls += 1;
        return Response.json(ack());
      },
    });
    outbox2.close();
    assert.equal(calls, 0);
    assert.equal(s.pending, true);
    assert.equal(s.blocked, true);
    assert.equal(s.lastError, "schema");
  } finally {
    f.cleanup();
  }
});

test("new source/project binding cannot stage second pending row or send old backlog", async () => {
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
    const original = new DatabaseSync(dbPath(f.root), { readOnly: true });
    let rowBefore: Record<string, unknown>;
    try {
      rowBefore = original.prepare("SELECT * FROM pending").get() as Record<string, unknown>;
    } finally {
      original.close();
    }

    const variants = [
      {
        name: "source",
        projectId: PROJECT,
        sourceId: "20000000-0000-4000-8000-000000000099",
        credential: CREDENTIAL,
        serviceUrl: "http://127.0.0.1:9",
        key: "public-synthetic",
      },
      {
        name: "project",
        projectId: "10000000-0000-4000-8000-000000000099",
        sourceId: SOURCE,
        credential: CREDENTIAL,
        serviceUrl: "http://127.0.0.1:9",
        key: "public-synthetic",
      },
      {
        name: "credential",
        projectId: PROJECT,
        sourceId: SOURCE,
        credential: `qp_${"c".repeat(64)}`,
        serviceUrl: "http://127.0.0.1:9",
        key: "public-synthetic",
      },
      {
        name: "service",
        projectId: PROJECT,
        sourceId: SOURCE,
        credential: CREDENTIAL,
        serviceUrl: "http://127.0.0.1:10",
        key: "public-synthetic",
      },
      {
        name: "key",
        projectId: PROJECT,
        sourceId: SOURCE,
        credential: CREDENTIAL,
        serviceUrl: "http://127.0.0.1:9",
        key: "other-key",
      },
    ];
    for (const v of variants) {
      const file = projectLinkFile(f.root);
      const link = JSON.parse((await import("node:fs")).readFileSync(file, "utf8")) as Record<
        string,
        unknown
      >;
      link.projectId = v.projectId;
      link.sourceId = v.sourceId;
      link.credential = v.credential;
      link.service = { url: v.serviceUrl, publishableKey: v.key };
      writeFileSync(file, JSON.stringify(link));
      let calls = 0;
      const o = new ProjectContextFileOutbox(f.root);
      assert.throws(
        () =>
          o.stage({
            revisionId: "40000000-0000-4000-8000-000000000001",
            revisionDigest: DIGEST,
            path: "src/other.ts",
            contentText: "other",
          }),
        /reconnect explicitly|connection changed|blocked|pending/i,
        v.name,
      );
      // Flush must not transmit old backlog under a different authority.
      try {
        await o.flush({
          now: 1000,
          fetchImpl: async () => {
            calls += 1;
            return Response.json(ack());
          },
        });
      } catch {
        // acceptable when binding/key changed for same source row
      }
      o.close();
      assert.equal(calls, 0, v.name);
      const db = new DatabaseSync(dbPath(f.root), { readOnly: true });
      try {
        const rows = db.prepare("SELECT * FROM pending").all() as Array<Record<string, unknown>>;
        assert.equal(rows.length, 1, v.name);
        assert.deepEqual(rows[0], rowBefore, v.name);
      } finally {
        db.close();
      }
    }
  } finally {
    f.cleanup();
  }
});

test("held response with binding changed before ack application keeps pending and applies no success", async () => {
  const f = await fixture();
  try {
    let release: (() => void) | null = null;
    const hold = new Promise<void>((r) => {
      release = () => r();
    });
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "ok",
    });
    const flush = outbox.flush({
      now: 1,
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        await hold;
        return Response.json(
          ack({
            client_content_sha256: String(body.p_client_content_sha256),
            redaction_applied: false,
            size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
            stored_sha256: String(body.p_client_content_sha256),
          }),
        );
      },
    });
    await delay(50);
    const file = projectLinkFile(f.root);
    const link = JSON.parse((await import("node:fs")).readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    link.credential = `qp_${"d".repeat(64)}`;
    writeFileSync(file, JSON.stringify(link));
    (release as (() => void) | null)?.();
    const status = await flush;
    outbox.close();
    assert.equal(status.pending, true);
    assert.equal(status.lastDeliveredDigest, null);
    const db = new DatabaseSync(dbPath(f.root), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as { n: number };
      assert.equal(Number(row.n), 1);
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
});

test("newly staged and network-failed pending are not reported as blocked; real auth failure is", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    const staged = outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "ok",
    });
    assert.equal(staged.staged, true);
    const fresh = outbox.status();
    assert.equal(fresh.pending, true);
    assert.equal(fresh.blocked, false);

    const failed = await outbox.flush({
      now: 1,
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(failed.pending, true);
    assert.equal(failed.blocked, false);
    assert.equal(failed.lastError, "network");

    const auth = await outbox.flush({
      now: 10_000,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: "28000" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
    });
    assert.equal(auth.pending, true);
    assert.equal(auth.blocked, true);
    assert.equal(auth.lastError, "authorization");
    outbox.close();
  } finally {
    f.cleanup();
  }
});

test("credential replacement after successful delivery does not expose stale delivered state", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextFileOutbox(f.root);
    outbox.stage({
      revisionId: REV,
      revisionDigest: DIGEST,
      path: "src/app.ts",
      contentText: "ok",
    });
    const delivered = await outbox.flush({
      now: 1,
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const hash = String(body.p_client_content_sha256);
        return Response.json(
          ack({
            client_content_sha256: hash,
            redaction_applied: false,
            size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
            stored_sha256: hash,
          }),
        );
      },
    });
    assert.equal(delivered.pending, false);
    assert.equal(delivered.lastDeliveredPath, "src/app.ts");
    outbox.close();

    const file = projectLinkFile(f.root);
    const link = JSON.parse((await import("node:fs")).readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    link.credential = `qp_${"e".repeat(64)}`;
    writeFileSync(file, JSON.stringify(link));

    const reopened = new ProjectContextFileOutbox(f.root);
    const status = reopened.status();
    reopened.close();
    assert.equal(status.connected, true);
    assert.equal(status.lastDeliveredDigest, null);
    assert.equal(status.lastDeliveredPath, null);
    assert.equal(status.lastDeliveredAt, null);
  } finally {
    f.cleanup();
  }
});

test("non-JSON 401/403 is treated as authorization without echoing body", async () => {
  for (const statusCode of [401, 403]) {
    const f = await fixture();
    try {
      const outbox = new ProjectContextFileOutbox(f.root);
      outbox.stage({
        revisionId: REV,
        revisionDigest: DIGEST,
        path: "src/app.ts",
        contentText: "ok",
      });
      const s = await outbox.flush({
        now: 1,
        fetchImpl: async () =>
          new Response("SECRET-BODY", {
            status: statusCode,
            headers: { "content-type": "text/plain" },
          }),
      });
      assert.equal(s.pending, true);
      assert.equal(s.blocked, true);
      assert.equal(s.lastError, "authorization");
      outbox.close();
      const db = new DatabaseSync(dbPath(f.root), { readOnly: true });
      try {
        const row = db
          .prepare("SELECT blocked, error FROM delivery WHERE project_id=? AND source_id=?")
          .get(PROJECT, SOURCE) as { blocked: number; error: string };
        assert.equal(row.blocked, 1);
        assert.equal(row.error, "authorization");
      } finally {
        db.close();
      }
    } finally {
      f.cleanup();
    }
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
      release = () => r();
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
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;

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
    const before = new DatabaseSync(dbPath(root), { readOnly: true });
    const rowBefore = before
      .prepare("SELECT * FROM pending WHERE project_id=? AND source_id=?")
      .get(PROJECT, SOURCE) as Record<string, unknown>;
    before.close();

    const modulePath = join(process.cwd(), "server/project-context-files.ts");
    const flushScript = join(temp, "flush.mjs");
    writeFileSync(
      flushScript,
      `
      import { ProjectContextFileOutbox } from ${JSON.stringify(modulePath)};
      const outbox = new ProjectContextFileOutbox(process.env.ROOT);
      try {
        const s = await outbox.flush({ now: Date.now() });
        process.stdout.write(JSON.stringify({ ok: true, status: s }));
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
      } finally {
        outbox.close();
      }
    `,
    );
    const stageScript = join(temp, "stage.mjs");
    writeFileSync(
      stageScript,
      `
      import { ProjectContextFileOutbox } from ${JSON.stringify(modulePath)};
      const outbox = new ProjectContextFileOutbox(process.env.ROOT);
      try {
        const s = outbox.stage({ revisionId: ${JSON.stringify("40000000-0000-4000-8000-000000000001")}, revisionDigest: ${JSON.stringify(DIGEST)}, path: "src/other.ts", contentText: "different" });
        process.stdout.write(JSON.stringify({ ok: true, status: s }));
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
      } finally {
        outbox.close();
      }
    `,
    );

    const env = { ...process.env, ROOT: root, QUOLI_HOME: join(temp, "home") };
    const child1 = spawn(process.execPath, ["--import", "tsx", flushScript], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child1);
    let out1 = "";
    let err1 = "";
    child1.stdout.on("data", (d) => {
      out1 += String(d);
    });
    child1.stderr.on("data", (d) => {
      err1 += String(d);
    });

    // Explicit barrier: request received and lease visible.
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

    // Child2 attempts a different stage while first request/lease is held.
    const child2 = spawn(process.execPath, ["--import", "tsx", stageScript], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child2);
    let out2 = "";
    let err2 = "";
    child2.stdout.on("data", (d) => {
      out2 += String(d);
    });
    child2.stderr.on("data", (d) => {
      err2 += String(d);
    });
    const code2 = await Promise.race([
      new Promise<number>((r) => child2.on("close", (code) => r(code ?? 1))),
      delay(10_000).then(() => -1),
    ]);
    assert.equal(code2, 0, `child2 exit ${code2} ${err2}`);
    const stage2 = JSON.parse(out2 || "{}") as { ok?: boolean; error?: string };
    assert.equal(stage2.ok, false);
    assert.match(String(stage2.error), /pending|changed|blocked|reconnect/i);

    const during = new DatabaseSync(dbPath(root), { readOnly: true });
    try {
      const rowDuring = during
        .prepare("SELECT * FROM pending WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as Record<string, unknown>;
      assert.deepEqual(rowDuring, rowBefore);
    } finally {
      during.close();
    }
    assert.equal(calls.length, 1, "second process must not send or replace pending");

    // Second process also attempts flush while first is held.
    const child3 = spawn(process.execPath, ["--import", "tsx", flushScript], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child3);
    let out3 = "";
    let err3 = "";
    child3.stdout.on("data", (d) => {
      out3 += String(d);
    });
    child3.stderr.on("data", (d) => {
      err3 += String(d);
    });
    const code3 = await Promise.race([
      new Promise<number>((r) => child3.on("close", (code) => r(code ?? 1))),
      delay(10_000).then(() => -1),
    ]);
    assert.equal(code3, 0, `child3 exit ${code3} ${err3}`);
    const flush3 = JSON.parse(out3 || "{}") as {
      ok?: boolean;
      status?: { pending?: boolean; blocked?: boolean };
    };
    assert.equal(flush3.ok, true);
    assert.equal(flush3.status?.pending, true);
    assert.equal(flush3.status?.blocked, false);
    assert.equal(calls.length, 1, "second process must not send while lease is held");

    const during2 = new DatabaseSync(dbPath(root), { readOnly: true });
    try {
      const rowDuring2 = during2
        .prepare("SELECT * FROM pending WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as Record<string, unknown>;
      assert.deepEqual(rowDuring2, rowBefore);
    } finally {
      during2.close();
    }

    // Release first request.
    const rel = release as (() => void) | null;
    rel?.();
    const code1 = await Promise.race([
      new Promise<number>((r) => child1.on("close", (code) => r(code ?? 1))),
      delay(10_000).then(() => -1),
    ]);
    assert.equal(code1, 0, `child1 exit ${code1} ${err1}`);
    const flush1 = JSON.parse(out1 || "{}") as { ok?: boolean; status?: { pending?: boolean } };
    assert.equal(flush1.ok, true);
    assert.equal(flush1.status?.pending, false);
    assert.equal(calls.length, 1);
  } finally {
    for (const c of children) {
      try {
        c.kill("SIGKILL");
      } catch {}
    }
    for (const c of children) {
      if (c.exitCode === null && c.signalCode === null) {
        await Promise.race([
          new Promise<void>((r) => c.once("close", () => r())),
          delay(2_000).then(() => undefined),
        ]);
      }
    }
    await new Promise<void>((r) => {
      if (!server) return r();
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      server.close(() => r());
    });
    assert.equal(children.filter((c) => c.exitCode === null && c.signalCode === null).length, 0);
    if (oldHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = oldHome;
    rmSync(temp, { recursive: true, force: true });
  }
});
