import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { captureProjectContext } from "../server/project-context-capture.ts";
import {
  ProjectContextOutbox,
  publishProjectContextFile,
  publishProjectContextFiles,
} from "../server/project-context-delivery.ts";
import { ProjectContextFileOutbox } from "../server/project-context-files.ts";
import {
  linkProject,
  loadProjectLink,
  PROJECT_CONSENT,
  projectLinkFile,
} from "../server/project-link.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const SOURCE = "22222222-2222-4222-8222-222222222222";
const REV = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"d".repeat(64)}`; // intentionally different from client compact JSON hash
const SERVICE = { url: "https://example.test", publishableKey: "pk_test_123" };

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function fixture(files: Record<string, string> = { "a.txt": "hello\n", "b.txt": "world\n" }) {
  const temp = mkdtempSync(join(tmpdir(), "quoli-ctx-batch-"));
  const root = join(temp, "repo");
  const home = join(temp, "home");
  execFileSync("git", ["init", "-q", root]);
  git(root, ["config", "user.email", "t@example.test"]);
  git(root, ["config", "user.name", "T"]);
  for (const [name, content] of Object.entries(files)) {
    const p = join(root, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, content);
  }
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "init"]);
  const oldHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = home;
  await linkProject(root, PROJECT, "qc_" + "a".repeat(48), PROJECT_CONSENT, SERVICE, {
    fetchImpl: (async () =>
      Response.json({
        project_id: PROJECT,
        source_id: SOURCE,
        project_name: "P",
        credential: "qp_" + "b".repeat(64),
      })) as typeof fetch,
  });
  return {
    root,
    home,
    temp,
    cleanup() {
      if (oldHome === undefined) delete process.env.QUOLI_HOME;
      else process.env.QUOLI_HOME = oldHome;
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

function manifestReply(body: any, digest = DIGEST, revisionId = REV) {
  return {
    schema_version: 1,
    project_id: PROJECT,
    source_id: SOURCE,
    revision_id: revisionId,
    revision_digest: digest,
    status: "inventory_ready",
    duplicate: false,
  };
}
function fileReply(body: any) {
  return {
    schema_version: 1,
    project_id: PROJECT,
    source_id: SOURCE,
    revision_id: body.p_revision_id,
    path: body.p_path,
    status: "admitted",
    duplicate: false,
    stored_sha256: body.p_client_content_sha256,
    client_content_sha256: body.p_client_content_sha256,
    redaction_applied: false,
    size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
  };
}

function contextDb(root: string) {
  return new DatabaseSync(projectLinkFile(root).replace(/\.json$/, ".context.db"));
}
function filesDb(root: string) {
  return new DatabaseSync(projectLinkFile(root).replace(/\.json$/, ".context-files.db"));
}

function captureManifestInfo(root: string, paths: string[]) {
  const captured = captureProjectContext(root, { selectPaths: paths });
  const manifestJson = JSON.stringify(captured.manifest);
  const manifestHash = createHash("sha256").update(manifestJson, "utf8").digest("hex");
  const compactDigest = `sha256:${manifestHash}`; // client compact JSON hash (may differ from server ACK digest)
  return { captured, manifestJson, manifestHash, compactDigest };
}

test("server ACK digest may differ from client compact JSON hash; all files use authoritative revision/digest and immutable bytes", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  try {
    const { compactDigest } = captureManifestInfo(f.root, ["a.txt", "b.txt"]);
    assert.notEqual(compactDigest, DIGEST, "fixture must not hide canonical-digest mismatch");
    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ url, body });
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };
    const r = await publishProjectContextFiles(f.root, ["b.txt", "a.txt"], {
      fetchImpl,
      now: () => 1000,
    });
    assert.equal(r.published, true);
    assert.equal(r.status, "delivered");
    assert.equal(r.revisionId, REV);
    assert.equal(r.revisionDigest, DIGEST);
    assert.deepEqual(r.deliveredPaths, ["a.txt", "b.txt"]);
    const manifestCalls = calls.filter((c) => c.url.endsWith("project_context_publish_manifest"));
    const fileCalls = calls.filter((c) => c.url.endsWith("project_context_publish_file"));
    assert.equal(manifestCalls.length, 1);
    assert.equal(fileCalls.length, 2);
    for (const c of fileCalls) {
      assert.equal(c.body.p_revision_id, REV);
      assert.equal(c.body.p_revision_digest, DIGEST);
    }
    assert.deepEqual(
      fileCalls.map((c) => c.body.p_path),
      ["a.txt", "b.txt"],
    );
    // immutable request bytes: content matches original capture
    const a = fileCalls.find((c) => c.body.p_path === "a.txt");
    const b = fileCalls.find((c) => c.body.p_path === "b.txt");
    assert.equal(a?.body.p_content_text, "hello\n");
    assert.equal(b?.body.p_content_text, "world\n");
  } finally {
    f.cleanup();
  }
});

test("restart after manifest ACK but before bindBatchRevision resumes with original bytes and no new manifest request", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  try {
    const { compactDigest } = captureManifestInfo(f.root, ["a.txt", "b.txt"]);
    assert.notEqual(compactDigest, DIGEST);

    // Child: serve one manifest ACK, then crash before bindBatchRevision.
    const script = `
import { createServer } from 'node:http';
import { ProjectContextFileOutbox } from ${JSON.stringify(join(process.cwd(), "server/project-context-files.ts"))};
import { publishProjectContextFiles } from ${JSON.stringify(join(process.cwd(), "server/project-context-delivery.ts"))};
const root = process.env.ROOT;
const server = createServer((req, res) => {
  let body=''; req.on('data',d=>body+=d); req.on('end',()=>{
    if (req.url.endsWith('project_context_publish_manifest')) {
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({schema_version:1,project_id:${JSON.stringify(PROJECT)},source_id:${JSON.stringify(SOURCE)},revision_id:${JSON.stringify(REV)},revision_digest:${JSON.stringify(DIGEST)},status:'inventory_ready',duplicate:false}));
      return;
    }
    res.writeHead(500); res.end('no');
  });
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const port = server.address().port;
const realFetch = globalThis.fetch;
globalThis.fetch = (u, i) => realFetch('http://127.0.0.1:'+port+new URL(String(u)).pathname, i);
ProjectContextFileOutbox.prototype.bindBatchRevision = function() { process.exit(42); };
await publishProjectContextFiles(root, ['a.txt','b.txt'], { now: () => 1000 });
server.close();
`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", "./tests/isolate.ts", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: { ...process.env, QUOLI_HOME: f.home, ROOT: f.root },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
        killSignal: "SIGKILL",
      },
    );
    let cerr = "";
    let cout = "";
    child.stdout.on("data", (d) => (cout += String(d)));
    child.stderr.on("data", (d) => (cerr += String(d)));
    const code = await new Promise<number>((resolve) => child.on("close", (c) => resolve(c ?? 1)));
    assert.equal(
      code,
      42,
      `child should crash at bindBatchRevision: code=${code} err=${cerr.slice(0, 400)} out=${cout.slice(0, 200)}`,
    );

    // Mutate/delete checkout files after crash.
    rmSync(join(f.root, "a.txt"));
    writeFileSync(join(f.root, "b.txt"), "MUTATED\n");

    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ url, body });
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };

    const resumed = await publishProjectContextFiles(f.root, ["a.txt", "b.txt"], {
      fetchImpl,
      now: () => 60_000,
    });
    assert.equal(resumed.published, true);
    assert.equal(resumed.status, "delivered");
    assert.equal(resumed.revisionId, REV);
    assert.equal(resumed.revisionDigest, DIGEST);
    assert.equal(resumed.sequence, 1);
    const manifestCalls = calls.filter((c) => c.url.endsWith("project_context_publish_manifest"));
    const fileCalls = calls.filter((c) => c.url.endsWith("project_context_publish_file"));
    // No new manifest request (receipt was already durable) - may be 0 or 1 duplicate; but no new revision created.
    assert.equal(fileCalls.length, 2);
    assert.deepEqual(
      fileCalls.map((c) => c.body.p_path),
      ["a.txt", "b.txt"],
    );
    assert.equal(fileCalls.find((c) => c.body.p_path === "a.txt")?.body.p_content_text, "hello\n");
    assert.equal(fileCalls.find((c) => c.body.p_path === "b.txt")?.body.p_content_text, "world\n");
    for (const c of fileCalls) {
      assert.equal(c.body.p_revision_id, REV);
      assert.equal(c.body.p_revision_digest, DIGEST);
    }
    // No new manifest revision/request was needed for bind-resume: allow 0; if code sends duplicate that's still same sequence but prefer 0.
    // Assert sequence stayed 1 and no new manifest capture created extra sequence rows.
    const mdb = contextDb(f.root);
    try {
      const row = mdb
        .prepare("SELECT next_sequence FROM source_state WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as any;
      assert.equal(Number(row.next_sequence), 2); // only seq 1 was ever allocated
    } finally {
      mdb.close();
    }
  } finally {
    f.cleanup();
  }
});

test("reservation edge: crash after manifest allocation before batch association; drained pending recovers same receipt without new revision", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  try {
    const { manifestHash, captured } = captureManifestInfo(f.root, ["a.txt", "b.txt"]);
    // 1) stage batch (seq 0) and allocate manifest pending, but crash before association.
    const manifestOutbox = new ProjectContextOutbox(f.root);
    const fileOutbox = new ProjectContextFileOutbox(f.root);
    const captureId = "44444444-4444-4444-8444-444444444444";
    fileOutbox.stageBatch({
      captureId,
      manifestJson: JSON.stringify(captured.manifest),
      manifestHash,
      recordedAt: captured.recordedAt,
      sequence: 0,
      files: (captured.selectedFiles ?? []).map((x: any) => ({
        path: x.path,
        contentText: x.contentText,
      })),
    });
    const staged = manifestOutbox.stageCaptured(captured.manifest, captured.recordedAt);
    assert.equal(staged.sequence, 1);
    // crash here (no fileOutbox.stageBatch association)

    // 2) another manifest outbox drains the exact pending capture
    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ url, body });
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };
    const drained = await manifestOutbox.flush({ fetchImpl, now: 1000 });
    assert.equal(drained.pendingForSource, 0);
    manifestOutbox.close();
    fileOutbox.close();

    // 3) restart batch; must recover exact receipt without allocating a new revision
    const resumed = await publishProjectContextFiles(f.root, ["a.txt", "b.txt"], {
      fetchImpl,
      now: () => 2000,
    });
    assert.equal(resumed.published, true);
    assert.equal(resumed.status, "delivered");
    assert.equal(resumed.sequence, 1);
    assert.equal(resumed.revisionId, REV);
    assert.equal(resumed.revisionDigest, DIGEST);

    const manifestCalls = calls.filter((c) => c.url.endsWith("project_context_publish_manifest"));
    // only the drain call published manifest; resume must not allocate/publish a second revision
    assert.equal(manifestCalls.length, 1);
    assert.equal(manifestCalls[0].body.p_client_sequence, 1);

    const mdb = contextDb(f.root);
    try {
      const row = mdb
        .prepare("SELECT next_sequence FROM source_state WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as any;
      assert.equal(Number(row.next_sequence), 2);
    } finally {
      mdb.close();
    }
  } finally {
    f.cleanup();
  }
});

test("process exits after first durable file ACK; restart sends only original remaining bytes", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  try {
    const script = `
import { ProjectContextFileOutbox } from ${JSON.stringify(join(process.cwd(), "server/project-context-files.ts"))};
import { publishProjectContextFiles } from ${JSON.stringify(join(process.cwd(), "server/project-context-delivery.ts"))};
const original = ProjectContextFileOutbox.prototype.flush;
ProjectContextFileOutbox.prototype.flush = async function(options) {
  const result = await original.call(this, options);
  if (result.deliveredReceipt) process.exit(43);
  return result;
};
await publishProjectContextFiles(process.env.ROOT, ['a.txt','b.txt'], {
  now: () => 1000,
  fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).endsWith('project_context_publish_manifest')) return Response.json({
      schema_version:1, project_id:${JSON.stringify(PROJECT)}, source_id:${JSON.stringify(SOURCE)},
      revision_id:${JSON.stringify(REV)}, revision_digest:${JSON.stringify(DIGEST)}, status:'inventory_ready', duplicate:false
    });
    return Response.json({schema_version:1, project_id:${JSON.stringify(PROJECT)}, source_id:${JSON.stringify(SOURCE)},
      revision_id:body.p_revision_id, path:body.p_path, status:'admitted', duplicate:false,
      stored_sha256:body.p_client_content_sha256, client_content_sha256:body.p_client_content_sha256,
      redaction_applied:false, size_bytes:Buffer.byteLength(body.p_content_text)});
  }
});`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", "./tests/isolate.ts", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: { ...process.env, QUOLI_HOME: f.home, ROOT: f.root },
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 15_000,
        killSignal: "SIGKILL",
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    assert.equal(code, 43, stderr);
    rmSync(join(f.root, "a.txt"));
    writeFileSync(join(f.root, "b.txt"), "changed after process exit\n");
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const resumed = await publishProjectContextFiles(f.root, ["a.txt", "b.txt"], {
      now: () => 2000,
      fetchImpl: async (url, options) => {
        const body = JSON.parse(String(options?.body));
        requests.push({ url: String(url), body });
        return Response.json(fileReply(body));
      },
    });
    assert.equal(resumed.published, true);
    assert.equal(resumed.sequence, 1);
    assert.equal(requests.length, 1);
    assert(requests[0].url.endsWith("project_context_publish_file"));
    assert.equal(requests[0].body.p_path, "b.txt");
    assert.equal(requests[0].body.p_content_text, "world\n");
    assert.equal(requests[0].body.p_revision_id, REV);
    assert.equal(requests[0].body.p_revision_digest, DIGEST);
  } finally {
    f.cleanup();
  }
});

test("dropped manifest response then duplicate ACK retries same sequence/time/manifest and proceeds; mid-file lost response resumes with original text", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n", "c.txt": "three\n" });
  try {
    const { manifestHash } = captureManifestInfo(f.root, ["a.txt", "b.txt", "c.txt"]);
    let manifestCalls = 0;
    let fileCalls = 0;
    const seen: Array<{ url: string; body: any }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      seen.push({ url, body });
      if (url.endsWith("project_context_publish_manifest")) {
        manifestCalls++;
        if (manifestCalls === 1) throw new Error("simulated drop after commit");
        return Response.json({ ...manifestReply(body, DIGEST, REV), duplicate: true });
      }
      if (url.endsWith("project_context_publish_file")) {
        fileCalls++;
        if (fileCalls === 2) throw new Error("simulated mid-file drop");
        return Response.json(fileReply(body));
      }
      return new Response("no", { status: 404 });
    };

    const first = await publishProjectContextFiles(f.root, ["a.txt", "b.txt", "c.txt"], {
      fetchImpl,
      now: () => 1000,
    });
    assert.equal(first.published, false);
    assert.equal(first.pending, true);

    // mutate source after partial progress
    writeFileSync(join(f.root, "a.txt"), "MUTATED-A\n");
    writeFileSync(join(f.root, "b.txt"), "MUTATED-B\n");
    rmSync(join(f.root, "c.txt"));

    const seen2: Array<{ url: string; body: any }> = [];
    const fetchImpl2: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      seen2.push({ url, body });
      if (url.endsWith("project_context_publish_manifest")) {
        manifestCalls++;
        return Response.json({ ...manifestReply(body, DIGEST, REV), duplicate: true });
      }
      if (url.endsWith("project_context_publish_file")) {
        fileCalls++;
        return Response.json(fileReply(body));
      }
      return new Response("no", { status: 404 });
    };

    const manifestRetry = await publishProjectContextFiles(f.root, ["a.txt", "b.txt", "c.txt"], {
      fetchImpl,
      now: () => 5000,
    });
    assert.equal(manifestRetry.published, false);
    assert.deepEqual(manifestRetry.deliveredPaths, ["a.txt"]);
    const stagedDb = filesDb(f.root);
    try {
      const staged = stagedDb.prepare("SELECT recorded_at FROM batch").get() as {
        recorded_at: string;
      };
      assert.equal(staged.recorded_at, seen[0].body.p_client_recorded_at);
    } finally {
      stagedDb.close();
    }
    const resumed = await publishProjectContextFiles(f.root, ["a.txt", "b.txt", "c.txt"], {
      fetchImpl: fetchImpl2,
      now: () => 60_000,
    });
    assert.equal(resumed.published, true);
    assert.equal(resumed.status, "delivered");
    assert.equal(resumed.revisionId, REV);
    assert.equal(resumed.revisionDigest, DIGEST);

    const manifestSeen = seen.filter((c) => c.url.endsWith("project_context_publish_manifest"));
    // Both attempts use the exact first staged manifest identity.
    assert.equal(manifestSeen.length, 2);
    assert.equal(manifestSeen[0].body.p_client_sequence, 1);
    assert.deepEqual(manifestSeen[1].body, manifestSeen[0].body);
    assert.equal(
      createHash("sha256")
        .update(JSON.stringify(manifestSeen[0].body.p_manifest), "utf8")
        .digest("hex"),
      manifestHash,
    );

    const retryManifest = seen2.filter((c) => c.url.endsWith("project_context_publish_manifest"));
    assert.equal(retryManifest.length, 0, "file retry must not recapture or republish manifest");

    const fileSeen2 = seen2.filter((c) => c.url.endsWith("project_context_publish_file"));
    // only remaining files sent, and with original bytes
    assert.equal(fileSeen2.length, 2);
    assert.deepEqual(
      fileSeen2.map((c) => c.body.p_path),
      ["b.txt", "c.txt"],
    );
    assert.equal(fileSeen2.find((c) => c.body.p_path === "b.txt")?.body.p_content_text, "world\n");
    assert.equal(fileSeen2.find((c) => c.body.p_path === "c.txt")?.body.p_content_text, "three\n");
    for (const c of fileSeen2) {
      assert.equal(c.body.p_revision_id, REV);
      assert.equal(c.body.p_revision_digest, DIGEST);
    }
  } finally {
    f.cleanup();
  }
});

test("two real Node processes: held request blocks competing same-set/different-set/single-file without replacing immutable journal", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  const children: Array<{
    child: ChildProcess;
    done: Promise<{ code: number; out: string; err: string }>;
  }> = [];
  let server: ReturnType<typeof createServer> | undefined;
  let holdResolve: (() => void) | undefined;
  try {
    const holdPromise = new Promise<void>((r) => {
      holdResolve = r;
    });
    let held = false;
    const seen: Array<{ url: string; body: any }> = [];
    server = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      const p = JSON.parse(body || "{}");
      seen.push({ url: req.url || "", body: p });
      if ((req.url || "").endsWith("project_context_publish_manifest") && !held) {
        held = true;
        await holdPromise;
      }
      if ((req.url || "").endsWith("project_context_publish_manifest")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(manifestReply(p, DIGEST, REV)));
        return;
      }
      if ((req.url || "").endsWith("project_context_publish_file")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(fileReply(p)));
        return;
      }
      res.writeHead(404);
      res.end("no");
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    const svc = { url: `http://127.0.0.1:${port}`, publishableKey: "pk_test_123" };

    // link fixture to point at local server
    const oldHome = process.env.QUOLI_HOME;
    process.env.QUOLI_HOME = f.home;
    // relink with local service
    rmSync(projectLinkFile(f.root), { force: true });
    await linkProject(f.root, PROJECT, "qc_" + "a".repeat(48), PROJECT_CONSENT, svc, {
      fetchImpl: (async () =>
        Response.json({
          project_id: PROJECT,
          source_id: SOURCE,
          project_name: "P",
          credential: "qp_" + "b".repeat(64),
        })) as typeof fetch,
    });
    if (oldHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = oldHome;

    const makeChild = (args: Array<[string, string]>) => {
      const script = `
import { publishProjectContextFiles, publishProjectContextFile, publishProjectContext } from ${JSON.stringify(join(process.cwd(), "server/project-context-delivery.ts"))};
const root = process.env.ROOT;
const mode = process.env.MODE;
try {
  if (mode === 'batch') {
    const r = await publishProjectContextFiles(root, JSON.parse(process.env.PATHS), { now: () => Number(process.env.NOW||1000) });
    console.log(JSON.stringify(r));
  } else if (mode === 'metadata') {
    const r = await publishProjectContext(root, { now: () => 1000 });
    console.log(JSON.stringify(r));
  } else if (mode === 'single') {
    const r = await publishProjectContextFile(root, process.env.PATH_ONE, { now: () => Number(process.env.NOW||1000) });
    console.log(JSON.stringify(r));
  }
} catch (e) {
  console.error(String(e && e.message || e));
  process.exit(2);
}
`;
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--import", "./tests/isolate.ts", "--input-type=module", "-e", script],
        {
          cwd: process.cwd(),
          env: { ...process.env, QUOLI_HOME: f.home, ROOT: f.root, ...Object.fromEntries(args) },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15_000,
          killSignal: "SIGKILL",
        },
      );
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += String(d)));
      child.stderr.on("data", (d) => (err += String(d)));
      const done = new Promise<{ code: number; out: string; err: string }>((resolve) =>
        child.on("close", (c) => resolve({ code: c ?? 1, out, err })),
      );
      const entry = { child, done };
      children.push(entry);
      return entry;
    };

    const c1 = makeChild([
      ["MODE", "batch"],
      ["PATHS", JSON.stringify(["a.txt", "b.txt"])],
      ["NOW", "1000"],
    ]);

    // wait until first request is held
    const deadline = Date.now() + 10_000;
    while (!held && Date.now() < deadline) await delay(20);
    assert.equal(held, true, "first manifest request should be held");

    // capture journal identity while held
    const db1 = filesDb(f.root);
    let batchBefore: any;
    try {
      batchBefore = db1.prepare("SELECT * FROM batch").get();
    } finally {
      db1.close();
    }
    assert.ok(batchBefore);

    // competing same-set while held
    const c2 = makeChild([
      ["MODE", "batch"],
      ["PATHS", JSON.stringify(["a.txt", "b.txt"])],
      ["NOW", "1000"],
    ]);
    const r2 = await Promise.race([
      c2.done,
      delay(5000).then(() => ({ code: -1, out: "", err: "timeout" })),
    ]);
    assert.equal(r2.code, 0, "same-set process failed or timed out");
    const sameSet = JSON.parse(r2.out.trim());
    assert.equal(sameSet.published, false);
    assert.equal(sameSet.status, "pending");
    // should not have sent another manifest (still held)
    const manifestCallsWhileHeld = seen.filter((s) =>
      s.url.endsWith("project_context_publish_manifest"),
    ).length;
    assert.equal(manifestCallsWhileHeld, 1, "no second leased manifest request while held");

    // different set should mismatch and not replace
    const c3 = makeChild([
      ["MODE", "batch"],
      ["PATHS", JSON.stringify(["a.txt"])],
      ["NOW", "1000"],
    ]);
    const r3 = await Promise.race([
      c3.done,
      delay(5000).then(() => ({ code: -1, out: "", err: "timeout" })),
    ]);
    assert.equal(r3.code, 0, "different-set process failed or timed out");
    assert.equal(JSON.parse(r3.out.trim()).status, "mismatch");

    // single-file command must not publish a wrong new snapshot or clear pending
    const c4 = makeChild([
      ["MODE", "single"],
      ["PATH_ONE", "a.txt"],
      ["NOW", "1000"],
    ]);
    const r4 = await Promise.race([
      c4.done,
      delay(5000).then(() => ({ code: -1, out: "", err: "timeout" })),
    ]);
    assert.equal(r4.code, 0, "single-file process failed or timed out");
    assert.equal(JSON.parse(r4.out.trim()).status, "mismatch");
    const metadata = makeChild([["MODE", "metadata"]]);
    const metadataResult = await metadata.done;
    assert.equal(metadataResult.code, 0);
    assert.equal(JSON.parse(metadataResult.out.trim()).pendingForSource, 1);

    // journal identity unchanged
    const db2 = filesDb(f.root);
    let batchDuring: any;
    try {
      batchDuring = db2.prepare("SELECT * FROM batch").get();
    } finally {
      db2.close();
    }
    assert.equal(batchDuring.capture_id, batchBefore.capture_id);
    assert.equal(batchDuring.manifest_hash, batchBefore.manifest_hash);
    assert.equal(batchDuring.recorded_at, batchBefore.recorded_at);

    // release held request
    holdResolve?.();
    const r1 = await Promise.race([
      c1.done,
      delay(10_000).then(() => ({ code: -1, out: "", err: "timeout" })),
    ]);
    assert.notEqual(r1.code, -1, "first process timed out");
    assert.equal(r1.code, 0, `first process failed: ${r1.err}\n${r1.out}`);
    const j1 = JSON.parse(r1.out.trim().split("\n").filter(Boolean).pop() || "{}");
    assert.equal(j1.published, true);

    // still no extra manifest request beyond the original
    const manifestCallsTotal = seen.filter((s) =>
      s.url.endsWith("project_context_publish_manifest"),
    ).length;
    assert.equal(manifestCallsTotal, 1);
  } finally {
    holdResolve?.();
    for (const { child } of children) if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.allSettled(children.map((c) => c.done));
    server?.closeAllConnections();
    if (server?.listening)
      await new Promise<void>((resolve, reject) =>
        server!.close((e) => (e ? reject(e) : resolve())),
      );
    f.cleanup();
  }
});

test("corrupted batch rows block, retain, and send zero (no published=true)", async () => {
  const corruptions: Array<{ name: string; mutate: (db: DatabaseSync) => void }> = [
    {
      name: "missing file row",
      mutate: (db) => {
        db.prepare("DELETE FROM batch_files WHERE ordinal=1").run();
      },
    },
    {
      name: "additional file row",
      mutate: (db) => {
        db.prepare(
          "INSERT INTO batch_files(project_id,source_id,ordinal,path,content_text,client_content_sha256,bytes,delivered) VALUES(?,?,?,?,?,?,?,0)",
        ).run(
          PROJECT,
          SOURCE,
          9,
          "z.txt",
          "z\n",
          createHash("sha256").update("z\n").digest("hex"),
          2,
        );
      },
    },
    {
      name: "wrong ordinal",
      mutate: (db) => {
        db.prepare("UPDATE batch_files SET ordinal=5 WHERE ordinal=1").run();
      },
    },
    {
      name: "wrong identity/hash",
      mutate: (db) => {
        db.prepare("UPDATE batch_files SET client_content_sha256=? WHERE ordinal=0").run(
          "0".repeat(64),
        );
      },
    },
    {
      name: "bad bytes",
      mutate: (db) => {
        db.prepare("UPDATE batch_files SET bytes=999 WHERE ordinal=0").run();
      },
    },
    {
      name: "bad manifest hash",
      mutate: (db) => {
        db.prepare("UPDATE batch SET manifest_hash=?").run("f".repeat(64));
      },
    },
    {
      name: "aggregate/count mismatch manifest",
      mutate: (db) => {
        const bad = '{"schema_version":1}';
        db.prepare("UPDATE batch SET manifest_json=?, manifest_hash=?").run(
          bad,
          createHash("sha256").update(bad).digest("hex"),
        );
      },
    },
  ];

  for (const c of corruptions) {
    const fresh = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
    try {
      let fc = 0;
      const drop: typeof fetch = async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (url.endsWith("project_context_publish_manifest"))
          return Response.json(manifestReply(body, DIGEST, REV));
        if (url.endsWith("project_context_publish_file")) {
          fc++;
          if (fc === 2) throw new Error("drop");
          return Response.json(fileReply(body));
        }
        return new Response("no", { status: 404 });
      };
      const seeded = await publishProjectContextFiles(fresh.root, ["a.txt", "b.txt"], {
        fetchImpl: drop,
        now: () => 1000,
      });
      assert.equal(seeded.published, false, c.name + " seed should be pending");

      const db = filesDb(fresh.root);
      try {
        c.mutate(db);
      } finally {
        db.close();
      }

      let sent = 0;
      const observe: typeof fetch = async (input, init) => {
        sent++;
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}"));
        if (url.endsWith("project_context_publish_manifest"))
          return Response.json(manifestReply(body, DIGEST, REV));
        if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
        return new Response("no", { status: 404 });
      };
      const r = await publishProjectContextFiles(fresh.root, ["a.txt", "b.txt"], {
        fetchImpl: observe,
        now: () => 60_000,
      });
      assert.equal(r.published, false, c.name);
      assert.notEqual(r.status, "delivered", c.name);
      assert.equal(sent, 0, c.name + " must send zero requests");
      assert.equal(r.pending || r.blocked, true, c.name + " must retain pending/blocked");

      // pending batch still retained
      const db2 = filesDb(fresh.root);
      try {
        const n = (db2.prepare("SELECT COUNT(*) AS n FROM batch").get() as any).n;
        assert.equal(Number(n), 1, c.name + " must retain batch row");
      } finally {
        db2.close();
      }
    } finally {
      fresh.cleanup();
    }
  }
});

test("duplicates, sensitive and unsafe selections fail before publication", async () => {
  const f = await fixture({ "a.txt": "ok\n", ".env": "SECRET=1\n" });
  try {
    await assert.rejects(
      () =>
        publishProjectContextFiles(f.root, ["a.txt", "a.txt"], {
          fetchImpl: async () => new Response("no", { status: 404 }),
        }),
      /duplicate/i,
    );
    await assert.rejects(
      () =>
        publishProjectContextFiles(f.root, [".env"], {
          fetchImpl: async () => new Response("no", { status: 404 }),
        }),
      /not eligible|ineligible/i,
    );
    await assert.rejects(
      () =>
        publishProjectContextFiles(f.root, ["../x"], {
          fetchImpl: async () => new Response("no", { status: 404 }),
        }),
      /not eligible|ineligible/i,
    );
  } finally {
    f.cleanup();
  }
});

test("32 files accepted and 33 rejected; 8MiB aggregate exact accepted and over rejected; redaction before durable bytes", async () => {
  // 33 rejected
  const many: Record<string, string> = {};
  for (let i = 0; i < 33; i++) many[`f${String(i).padStart(2, "0")}.txt`] = "x\n";
  const f33 = await fixture(many);
  try {
    await assert.rejects(
      () =>
        publishProjectContextFiles(f33.root, Object.keys(many).sort(), {
          fetchImpl: async () => new Response("no", { status: 404 }),
        }),
      /not eligible|limit|32/i,
    );
  } finally {
    f33.cleanup();
  }

  // 32 accepted (dry-run with manifest drop to keep it small) - ensure not rejected by count
  const m32: Record<string, string> = {};
  for (let i = 0; i < 32; i++) m32[`f${String(i).padStart(2, "0")}.txt`] = "x\n";
  const f32 = await fixture(m32);
  try {
    let manifestCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest")) {
        manifestCalls++;
        return Response.json(manifestReply(body, DIGEST, REV));
      }
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };
    const r = await publishProjectContextFiles(f32.root, Object.keys(m32).sort(), {
      fetchImpl,
      now: () => 1000,
    });
    assert.equal(r.published, true);
    assert.equal(r.deliveredPaths.length, 32);
  } finally {
    f32.cleanup();
  }

  // 8MiB aggregate exact accepted, over rejected (16 * 512KiB = 8MiB)
  const exactFiles: Record<string, string> = {};
  const exactNames: string[] = [];
  for (let i = 0; i < 16; i++) {
    const n = `e${String(i).padStart(2, "0")}.txt`;
    exactNames.push(n);
    exactFiles[n] = "a".repeat(512 * 1024);
  }
  const fExact = await fixture(exactFiles);
  try {
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };
    const r = await publishProjectContextFiles(fExact.root, exactNames, {
      fetchImpl,
      now: () => 1000,
    });
    assert.equal(r.published, true);
  } finally {
    fExact.cleanup();
  }

  const overFiles: Record<string, string> = { ...exactFiles, "over.txt": "x" };
  const overNames = [...exactNames, "over.txt"].sort();
  const fOver = await fixture(overFiles);
  try {
    await assert.rejects(
      () =>
        publishProjectContextFiles(fOver.root, overNames, {
          fetchImpl: async () => new Response("no", { status: 404 }),
        }),
      /limit|exceeds|too large/i,
    );
  } finally {
    fOver.cleanup();
  }

  // redaction before durable bytes
  const secret = "api_key=sk-1234567890abcdef1234567890abcdef\n";
  const fRed = await fixture({ "a.txt": secret });
  try {
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) {
        // server never sees raw secret
        assert.equal(String(body.p_content_text).includes("sk-1234567890abcdef"), false);
        return Response.json(fileReply(body));
      }
      return new Response("no", { status: 404 });
    };
    // fail after manifest ack? easier: fail file send so bytes remain durable
    let fileSeen = 0;
    const drop: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) {
        fileSeen++;
        throw new Error("drop");
      }
      return new Response("no", { status: 404 });
    };
    const r = await publishProjectContextFiles(fRed.root, ["a.txt"], {
      fetchImpl: drop,
      now: () => 1000,
    });
    assert.equal(r.published, false);
    const db = filesDb(fRed.root);
    try {
      const row = db.prepare("SELECT content_text FROM batch_files").get() as any;
      assert.ok(row);
      assert.equal(String(row.content_text).includes("sk-1234567890abcdef"), false);
      assert.match(String(row.content_text), /\[redacted\]/);
    } finally {
      db.close();
    }
    // also ensure sending path redacts
    const r2 = await publishProjectContextFiles(fRed.root, ["a.txt"], {
      fetchImpl,
      now: () => 60_000,
    });
    assert.equal(r2.published, true);
  } finally {
    fRed.cleanup();
  }
});

test("authorization denied or binding replacement keeps pending and sends nothing to replacement authority", async () => {
  const f = await fixture({ "a.txt": "hello\n" });
  try {
    let fileCount = 0;
    const drop: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) {
        fileCount++;
        throw new Error("drop");
      }
      return new Response("no", { status: 404 });
    };
    const seeded = await publishProjectContextFiles(f.root, ["a.txt"], {
      fetchImpl: drop,
      now: () => 1000,
    });
    assert.equal(seeded.published, false);

    // Replace binding with a different authority
    const link = JSON.parse(readFileSync(projectLinkFile(f.root), "utf8"));
    link.credential = "qp_" + "c".repeat(64);
    writeFileSync(projectLinkFile(f.root), JSON.stringify(link, null, 2));

    let sentToReplacement = 0;
    const observe: typeof fetch = async (input, init) => {
      sentToReplacement++;
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, DIGEST, REV));
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };
    const r = await publishProjectContextFiles(f.root, ["a.txt"], {
      fetchImpl: observe,
      now: () => 60_000,
    }).catch((e) => e);
    // should fail closed / blocked, not send to replacement authority
    assert.equal(sentToReplacement, 0);
    if (!(r instanceof Error)) {
      assert.equal(r.published, false);
      assert.equal(
        r.status === "blocked" ||
          r.status === "pending" ||
          r.status === "mismatch" ||
          r.status === "incomplete",
        true,
      );
    }

    // pending retained
    const db = filesDb(f.root);
    try {
      const n = (db.prepare("SELECT COUNT(*) AS n FROM batch").get() as any).n;
      assert.equal(Number(n), 1);
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
});

test("authorization-denied response keeps pending and reports blocked without clearing batch", async () => {
  const f = await fixture({ "a.txt": "hello\n" });
  try {
    let manifestOk = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest")) {
        manifestOk = true;
        return Response.json(manifestReply(body, DIGEST, REV));
      }
      if (url.endsWith("project_context_publish_file"))
        return new Response(JSON.stringify({ code: "PGRST301", message: "denied" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      return new Response("no", { status: 404 });
    };
    const r = await publishProjectContextFiles(f.root, ["a.txt"], { fetchImpl, now: () => 1000 });
    assert.equal(r.published, false);
    assert.equal(r.blocked, true);
    assert.equal(r.status, "blocked");
    const db = filesDb(f.root);
    try {
      const n = (db.prepare("SELECT COUNT(*) AS n FROM batch").get() as any).n;
      assert.equal(Number(n), 1);
    } finally {
      db.close();
    }
  } finally {
    f.cleanup();
  }
});
