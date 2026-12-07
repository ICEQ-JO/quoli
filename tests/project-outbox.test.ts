import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  linkProject,
  loadProjectLink,
  PROJECT_CONSENT,
  projectLinkFile,
} from "../server/project-link.ts";
import { ProjectOutbox } from "../server/project-outbox.ts";
import type { ProjectBatch } from "../shared/project-delivery.ts";

const PROJECT = "10000000-0000-4000-8000-000000000001";
const SOURCE = "20000000-0000-4000-8000-000000000001";
const CODE = `qc_${"a".repeat(48)}`;
const CREDENTIAL = `qp_${"b".repeat(64)}`;
interface RequestBody {
  p_project_id: string;
  p_source_id: string;
  p_credential: string;
  p_batch: ProjectBatch;
}
const bodyOf = (init?: RequestInit) => JSON.parse(String(init?.body)) as RequestBody;
const ack = (body: RequestBody) =>
  Response.json({
    schema_version: 1,
    project_id: body.p_project_id,
    source_id: body.p_source_id,
    acknowledged: body.p_batch.events.map((e) => e.event_id),
  });

async function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "quoli-outbox-"));
  const root = join(temp, "repo");
  execFileSync("git", ["init", "-q", root]);
  const oldHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = join(temp, "home");
  await linkProject(
    root,
    PROJECT,
    CODE,
    PROJECT_CONSENT,
    { url: "https://synthetic.test", publishableKey: "public-synthetic" },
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
    payload: (extra = {}) => ({
      session_id: "synthetic-session",
      hook_event_name: "UserPromptSubmit",
      cwd: root,
      ...extra,
    }),
    cleanup() {
      if (oldHome === undefined) delete process.env.QUOLI_HOME;
      else process.env.QUOLI_HOME = oldHome;
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

test("outbox redacts before durable writes, omits local transcript pointers and survives restart", async () => {
  const f = await fixture();
  let queue = new ProjectOutbox(f.root);
  try {
    const id = queue.enqueue(
      f.payload({
        prompt: `sk-${"x".repeat(30)} ${CREDENTIAL} ${CODE}`,
        transcript_path: "/private/transcript",
        agent_transcript_path: "/private/subagent",
      }),
    );
    const row = queue.db.prepare("SELECT * FROM pending").get();
    const payload = JSON.parse(String(row?.payload));
    assert.equal(payload.cwd, ".");
    assert.equal(payload.transcript_path, undefined);
    assert.equal(payload.prompt, "[redacted] [redacted] [redacted]");
    queue.close();
    queue = new ProjectOutbox(f.root);
    assert.equal(queue.status().pending, 1);
    const status = await queue.flush({
      fetchImpl: (async (url, init) => {
        assert.equal(url, "https://synthetic.test/rest/v1/rpc/project_ingest");
        assert.equal(init?.redirect, "error");
        const request = bodyOf(init);
        assert.equal(request.p_credential, CREDENTIAL);
        assert.equal(request.p_batch.events[0].event_id, id);
        assert.equal(request.p_batch.events[0].source_sequence, 1);
        assert.equal(JSON.stringify(request.p_batch).includes(f.root), false);
        return ack(request);
      }) as typeof fetch,
    });
    assert.equal(status.pending, 0);
    queue.enqueue(f.payload());
    assert.equal(queue.db.prepare("SELECT sequence FROM pending").get()?.sequence, 2);
    if (process.platform !== "win32")
      assert.equal(
        statSync(projectLinkFile(f.root).replace(/\.json$/, ".outbox.db")).mode & 0o777,
        0o600,
      );
  } finally {
    queue.close();
    f.cleanup();
  }
});

test("server commit followed by lost response retains stable IDs for idempotent replay", async () => {
  const f = await fixture();
  let queue = new ProjectOutbox(f.root);
  const committed = new Set<string>();
  try {
    const id = queue.enqueue(f.payload());
    const status = await queue.flush({
      now: 1000,
      fetchImpl: (async (_url, init) => {
        for (const e of bodyOf(init).p_batch.events) committed.add(e.event_id);
        throw new Error(CREDENTIAL);
      }) as typeof fetch,
    });
    assert.equal(status.pending, 1);
    assert.equal(status.lastError, "network");
    queue.close();
    queue = new ProjectOutbox(f.root);
    await queue.flush({
      now: status.retryAt + 1,
      fetchImpl: (async (_url, init) => {
        const request = bodyOf(init);
        assert.equal(request.p_batch.events[0].event_id, id);
        for (const e of request.p_batch.events) committed.add(e.event_id);
        return ack(request);
      }) as typeof fetch,
    });
    assert.equal(committed.size, 1);
    assert.equal(queue.status().pending, 0);
  } finally {
    queue.close();
    f.cleanup();
  }
});

test("partial, mismatched and malformed acknowledgements preserve every queued record", async () => {
  const f = await fixture();
  const queue = new ProjectOutbox(f.root);
  try {
    queue.enqueue(f.payload());
    queue.enqueue(f.payload());
    for (const reply of [
      Response.json({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        acknowledged: [],
      }),
      Response.json({
        schema_version: 2,
        project_id: PROJECT,
        source_id: SOURCE,
        acknowledged: [],
      }),
      new Response("not json"),
      new Response("x".repeat(20_000)),
    ]) {
      const status = await queue.flush({
        now: queue.status().retryAt + 1,
        fetchImpl: (async () => reply) as typeof fetch,
      });
      assert.equal(status.pending, 2);
      assert.equal(status.lastError, "protocol");
    }
    await queue.flush({
      now: queue.status().retryAt + 1,
      fetchImpl: (async (_url, init) => ack(bodyOf(init))) as typeof fetch,
    });
    assert.equal(queue.status().pending, 0);
  } finally {
    queue.close();
    f.cleanup();
  }
});

test("authorization failure blocks retries and a new source never inherits the old backlog", async () => {
  const f = await fixture();
  const queue = new ProjectOutbox(f.root);
  try {
    const old = queue.enqueue(f.payload());
    let calls = 0;
    const denied = (async () => {
      calls++;
      return new Response("", { status: 403 });
    }) as typeof fetch;
    assert.equal((await queue.flush({ fetchImpl: denied })).blocked, true);
    assert.throws(() => queue.enqueue(f.payload()), /blocked/);
    await queue.flush({ now: Date.now() + 1_000_000, fetchImpl: denied });
    assert.equal(calls, 1);
    const link = loadProjectLink(f.root);
    assert(link);
    writeFileSync(
      projectLinkFile(f.root),
      JSON.stringify({
        ...link,
        sourceId: "30000000-0000-4000-8000-000000000001",
        credential: `qp_${"c".repeat(64)}`,
      }),
    );
    queue.enqueue(f.payload());
    await queue.flush({
      fetchImpl: (async (_url, init) => {
        const request = bodyOf(init);
        assert.equal(request.p_batch.events.length, 1);
        assert.notEqual(request.p_batch.events[0].event_id, old);
        return ack(request);
      }) as typeof fetch,
    });
    assert.equal(queue.status().pending, 1);
    assert.equal(queue.status().pendingForSource, 0);
    assert.equal(queue.db.prepare("SELECT event_id FROM pending").get()?.event_id, old);
  } finally {
    queue.close();
    f.cleanup();
  }
});

test("outbox limits retain prior evidence and count admission gaps", async () => {
  const f = await fixture();
  const queue = new ProjectOutbox(f.root);
  try {
    assert.throws(() => queue.enqueue(f.payload({ prompt: "x".repeat(300_000) })), /limit/);
    assert.equal(queue.status().gaps, 1);
    queue.db
      .prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
      INSERT INTO pending(event_id,project_id,source_id,agent,recorded_at,payload,bytes)
      SELECT printf('00000000-0000-4000-8000-%012d',i),?,?,'claude-code','2026-12-07T00:00:00Z','{}',2 FROM n`)
      .run(PROJECT, SOURCE);
    assert.throws(() => queue.enqueue(f.payload()), /full/);
    assert.equal(queue.status().pending, 10_000);
    assert.equal(queue.status().gaps, 2);
  } finally {
    queue.close();
    f.cleanup();
  }
});

test("a concurrent consumer cannot resend a leased batch or remove newer events", async () => {
  const f = await fixture();
  const a = new ProjectOutbox(f.root);
  const b = new ProjectOutbox(f.root);
  let release: (() => void) | undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  try {
    a.enqueue(f.payload());
    const sending = a.flush({
      now: 1000,
      fetchImpl: (async (_url, init) => {
        arrived?.();
        await wait;
        return ack(bodyOf(init));
      }) as typeof fetch,
    });
    await started;
    let calls = 0;
    await b.flush({
      now: 1000,
      fetchImpl: (async () => {
        calls++;
        return Response.json({});
      }) as typeof fetch,
    });
    assert.equal(calls, 0);
    const newer = b.enqueue(f.payload());
    release?.();
    await sending;
    assert.equal(b.status().pending, 1);
    assert.equal(b.db.prepare("SELECT event_id FROM pending").get()?.event_id, newer);
  } finally {
    release?.();
    a.close();
    b.close();
    f.cleanup();
  }
});

test("unrelated/nested repositories and corrupt connections cannot queue or upload evidence", async () => {
  const f = await fixture();
  const queue = new ProjectOutbox(f.root);
  try {
    const other = join(f.temp, "other");
    const nested = join(f.root, "nested");
    execFileSync("git", ["init", "-q", other]);
    execFileSync("git", ["init", "-q", nested]);
    for (const cwd of [other, nested, "", "."])
      assert.throws(() => queue.enqueue(f.payload({ cwd })), /project|checkout/);
    assert.equal(queue.status().pending, 0);
    writeFileSync(projectLinkFile(f.root), "{broken");
    assert.throws(() => queue.enqueue(f.payload()), /No valid/);
    let called = false;
    await assert.rejects(
      queue.flush({
        fetchImpl: (async () => {
          called = true;
          return Response.json({});
        }) as typeof fetch,
      }),
      /No valid/,
    );
    assert.equal(called, false);
    assert.equal(readFileSync(projectLinkFile(f.root), "utf8"), "{broken");
  } finally {
    queue.close();
    f.cleanup();
  }
});
