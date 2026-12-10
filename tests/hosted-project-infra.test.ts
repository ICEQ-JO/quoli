import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import test from "node:test";
import { readBoundedUtf8 } from "../server/hosted-project-artifacts.ts";
import { handleProjectInfra } from "../server/hosted-project-infra.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"a".repeat(64)}`;
const ENV = { SUPABASE_URL: "https://svc.example.test", SUPABASE_ANON_KEY: "public-anon-key" };

function sha256(s: string) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function manifest(paths = ["docker-compose.yml", "apps/api/Dockerfile"]) {
  const sorted = [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  return {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: "b".repeat(40),
    worktree_state: "clean",
    files: sorted.map((path, i) => ({
      path,
      kind: "tracked",
      blob_sha: i.toString(16).padStart(2, "0").slice(0, 2).repeat(20),
      size_bytes: 10,
      text: true,
      old_path: null,
    })),
    omissions: [],
  };
}

function manifestEnvelope(paths?: string[]) {
  const m = manifest(paths);
  const total = m.files.reduce((n: number, f: any) => n + f.size_bytes, 0);
  return {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    revision: {
      revision_id: RID,
      revision_digest: DIGEST,
      status: "inventory_ready",
      client_sequence: 1,
      client_recorded_at: "2026-12-08T00:00:00+00:00",
      received_at: "2026-12-08T00:00:01+00:00",
      file_count: m.files.length,
      admitted_count: m.files.length,
      omission_count: 0,
      total_bytes: total,
    },
    manifest: m,
  };
}

function fileEnvelope(path: string, content: string) {
  const h = sha256(content);
  return {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    revision_id: RID,
    revision_digest: DIGEST,
    path,
    client_content_sha256: h,
    stored_sha256: h,
    redaction_applied: false,
    size_bytes: Buffer.byteLength(content, "utf8"),
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: content,
  };
}

function req(body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new Request("https://app.example.test/api/project-infra", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      host: "app.example.test",
      authorization: "Bearer user-session-token",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal,
  });
}

const GOOD_BODY = {
  project_id: PID,
  source_id: SID,
  revision_id: RID,
  paths: ["docker-compose.yml"],
};

async function readJson(res: Response) {
  // biome-ignore lint/suspicious/noExplicitAny: test response body shape varies per case
  const body = (await res.json()) as any;
  return { status: res.status, body, headers: res.headers };
}

test("success returns nonempty infra map with scoped provenance and no-store", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const send: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("/rest/v1/rpc/project_context_read_manifest")) {
      assert.deepEqual(body, { p_project_id: PID, p_source_id: SID, p_revision_id: RID });
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    }
    return new Response(
      JSON.stringify(
        fileEnvelope(
          body.p_path,
          `services:\n  api:\n    build: ./apps/api\n    ports: ["3000:3000"]\n    depends_on: [db]\n  db:\n    image: postgres:16\n`,
        ),
      ),
      { status: 200 },
    );
  };
  const out = await readJson(await handleProjectInfra(req(GOOD_BODY), ENV, send));
  assert.equal(out.status, 200);
  assert.equal(out.headers.get("cache-control"), "no-store");
  assert.equal(out.body.source.kind, "project-context-artifact");
  assert.equal(out.body.source.projectId, PID);
  assert.equal(out.body.source.sourceId, SID);
  assert.equal(out.body.source.revisionId, RID);
  assert.equal(out.body.source.revisionDigest, DIGEST);
  assert.equal(out.body.source.headCommit, "b".repeat(40));
  assert.ok(out.body.services.some((s: any) => s.id === "compose:api"));
  assert.ok(out.body.services.some((s: any) => s.id === "compose:db"));
  assert.ok(out.body.links.some((l: any) => l.from === "compose:api" && l.to === "compose:db"));
  assert.equal(out.body.coverage.admittedFiles, 1);
  // Dockerfile was eligible in manifest but not selected; adapter reports it honestly.
  assert.deepEqual(out.body.coverage.missingEligibleFiles, ["apps/api/Dockerfile"]);
  for (const s of out.body.services) {
    assert.equal(s.metrics, null);
    assert.equal(s.url, null);
    assert.equal(s.manual, null);
  }
  for (const c of calls) {
    const h = new Headers(c.init?.headers);
    assert.equal(h.get("apikey"), "public-anon-key");
    assert.equal(h.get("authorization"), "Bearer user-session-token");
    assert.equal(c.init?.redirect, "error");
  }
});

test("missing stored file bytes after manifest ownership remain partial coverage", async () => {
  const body = { ...GOOD_BODY, paths: ["docker-compose.yml", "apps/api/Dockerfile"] };
  const send: typeof fetch = async (url, init) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    if (b.p_path === "apps/api/Dockerfile")
      return new Response(JSON.stringify({ code: "P0002", message: "file not found" }), {
        status: 404,
      });
    return new Response(
      JSON.stringify(fileEnvelope("docker-compose.yml", "services:\n  api:\n    image: node:20\n")),
      { status: 200 },
    );
  };
  const out = await readJson(await handleProjectInfra(req(body), ENV, send));
  assert.equal(out.status, 200);
  assert.equal(out.body.coverage.admittedFiles, 1);
  assert.deepEqual(out.body.coverage.missingEligibleFiles, ["apps/api/Dockerfile"]);
  assert.ok(out.body.services.some((s: any) => s.id === "compose:api"));
});

test("wrong/foreign/malformed scoped RPCs fail closed without source or infra output", async () => {
  const wrongBinding = manifestEnvelope();
  wrongBinding.revision.revision_id = "99999999-9999-4999-8999-999999999999";
  const sendWrong: typeof fetch = async (url) =>
    new Response(JSON.stringify(String(url).endsWith("read_manifest") ? wrongBinding : {}), {
      status: 200,
    });
  const r1 = await readJson(await handleProjectInfra(req(GOOD_BODY), ENV, sendWrong));
  assert.equal(r1.status, 404);
  assert.equal("services" in r1.body, false);

  const malformedManifest: typeof fetch = async (url) => {
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify({ nope: true }), { status: 200 });
    return new Response("no", { status: 404 });
  };
  const r2 = await readJson(await handleProjectInfra(req(GOOD_BODY), ENV, malformedManifest));
  assert.equal(r2.status, 404);

  const malformedFile: typeof fetch = async (url) => {
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    return new Response(JSON.stringify({ schema_version: 1 }), { status: 200 });
  };
  const r3 = await readJson(await handleProjectInfra(req(GOOD_BODY), ENV, malformedFile));
  assert.equal(r3.status, 502);
  assert.equal(r3.body.error, "Context service returned invalid file data.");
  assert.equal("services" in r3.body, false);

  const foreignFile: typeof fetch = async (url, init) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    if (b.p_path === "apps/api/Dockerfile")
      return new Response(JSON.stringify({ message: "permission denied" }), { status: 403 });
    return new Response(
      JSON.stringify(fileEnvelope("docker-compose.yml", "services:\n  api:\n    image: node:20\n")),
      { status: 200 },
    );
  };
  const r4 = await readJson(
    await handleProjectInfra(
      req({ ...GOOD_BODY, paths: ["docker-compose.yml", "apps/api/Dockerfile"] }),
      ENV,
      foreignFile,
    ),
  );
  assert.equal(r4.status, 403);
  assert.equal(r4.body.error, "Not authorized.");
  assert.equal("services" in r4.body, false);
});

test("anon/auth denial and bad origin/method fail closed", async () => {
  const send: typeof fetch = async () => {
    throw new Error("must not call");
  };
  const noAuth = await handleProjectInfra(req(GOOD_BODY, { authorization: "" }), ENV, send);
  assert.equal(noAuth.status, 401);
  const denied: typeof fetch = async () =>
    new Response(JSON.stringify({ code: "P0002", message: "project not found" }), { status: 404 });
  const r = await readJson(await handleProjectInfra(req(GOOD_BODY), ENV, denied));
  assert.equal(r.status, 404);
  assert.equal(r.body.error, "Requested context was not found.");
  const badOrigin = await handleProjectInfra(
    req(GOOD_BODY, { origin: "https://evil.test" }),
    ENV,
    send,
  );
  assert.equal(badOrigin.status, 403);
  const get = await handleProjectInfra(
    new Request("https://app.example.test/api/project-infra", {
      method: "GET",
      headers: { host: "app.example.test", origin: "https://app.example.test" },
    }),
    ENV,
    send,
  );
  assert.equal(get.status, 405);
});

test("oversized/chunked bodies are rejected without leaking source", async () => {
  let calls = 0;
  const send: typeof fetch = async () => {
    calls++;
    return new Response("{}", { status: 200 });
  };

  // oversized request body (declared + actual)
  const bigReq = new Request("https://app.example.test/api/project-infra", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      host: "app.example.test",
      authorization: "Bearer tok",
    },
    body: "x".repeat(20_000),
  });
  const r1 = await readJson(await handleProjectInfra(bigReq, ENV, send));
  assert.equal(r1.status, 413);
  assert.equal(calls, 0);

  // chunked oversized RPC body with never-settling cancel
  let pulls = 0;
  let cancelled = false;
  const chunk = new Uint8Array(300 * 1024).fill(97);
  const sendChunked: typeof fetch = async (url) => {
    if (String(url).endsWith("read_manifest")) {
      return new Response(
        new ReadableStream({
          pull(c) {
            pulls++;
            c.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
            return new Promise(() => {
              /* never settles */
            });
          },
        }),
        { status: 200 },
      );
    }
    return new Response("no", { status: 404 });
  };
  const start = Date.now();
  const r2 = await readJson(
    await handleProjectInfra(req(GOOD_BODY), ENV, sendChunked, { totalMs: 5000 }),
  );
  assert.ok(Date.now() - start < 1000);
  assert.equal(r2.status, 413);
  assert.equal(cancelled, true);
  assert.ok(pulls <= 10);

  // oversized admitted aggregate bytes fail before reading everything
  const big = "a".repeat(512 * 1024);
  const paths = Array.from({ length: 18 }, (_, i) => `cfg/f${String(i).padStart(2, "0")}.yml`);
  const menv = manifestEnvelope(paths);
  // fix manifest file sizes for realism
  for (const f of menv.manifest.files) f.size_bytes = big.length;
  menv.revision.file_count = 18;
  menv.revision.admitted_count = 18;
  menv.revision.total_bytes = big.length * 18;
  let fileCalls = 0;
  const sendBig: typeof fetch = async (url, init) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(menv), { status: 200 });
    fileCalls++;
    return new Response(JSON.stringify(fileEnvelope(b.p_path, big)), { status: 200 });
  };
  const r3 = await readJson(await handleProjectInfra(req({ ...GOOD_BODY, paths }), ENV, sendBig));
  assert.equal(r3.status, 413);
  assert.ok(fileCalls < 18);
});

test("UTF-8 text is accepted; invalid UTF-8 is rejected generically", async () => {
  const unicode = `services:\n  api:\n    image: node:20\n    labels:\n      note: "héllo-🚀"\n`;
  const send: typeof fetch = async (url, init) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    return new Response(JSON.stringify(fileEnvelope(b.p_path, unicode)), { status: 200 });
  };
  const ok = await readJson(await handleProjectInfra(req(GOOD_BODY), ENV, send));
  assert.equal(ok.status, 200);
  assert.ok(ok.body.services.some((s: any) => s.id === "compose:api"));

  // invalid UTF-8 bytes in RPC body
  const badUtf8: typeof fetch = async (url) => {
    if (String(url).endsWith("read_manifest")) {
      return new Response(new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d]), {
        status: 200,
      });
    }
    return new Response("no", { status: 404 });
  };
  const bad = await readJson(await handleProjectInfra(req(GOOD_BODY), ENV, badUtf8));
  assert.equal(bad.status, 502);
  assert.equal(bad.body.error, "Context service unavailable.");
  assert.equal(JSON.stringify(bad.body).includes("user-session-token"), false);
});

test("caller cancellation and shared deadline stop promptly and fail generically", async () => {
  // caller cancellation while manifest fetch is pending
  const ac = new AbortController();
  let fileCalls = 0;
  const hanging: typeof fetch = async (url, init) => {
    if (String(url).endsWith("read_file")) fileCalls++;
    const signal = init?.signal as AbortSignal | undefined;
    return await new Promise<Response>((_resolve, reject) => {
      const t = setTimeout(() => reject(new Error("late")), 500);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          reject(new Error("aborted"));
        },
        { once: true },
      );
    });
  };
  const p = handleProjectInfra(req(GOOD_BODY, {}, ac.signal), ENV, hanging, { totalMs: 5000 });
  setTimeout(() => ac.abort(), 20);
  const start = Date.now();
  const aborted = await readJson(await p);
  assert.ok(Date.now() - start < 1000);
  assert.equal(aborted.status, 400);
  assert.equal(aborted.body.error, "Request was aborted.");
  assert.equal(fileCalls, 0);

  // shared deadline across delayed successful RPCs (no per-file reset)
  let delayedFileCalls = 0;
  const slow: typeof fetch = async (url, init) => {
    const signal = init?.signal as AbortSignal | undefined;
    const wait = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    if (String(url).endsWith("read_manifest")) {
      await wait(20);
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    }
    delayedFileCalls++;
    await wait(40);
    const b = JSON.parse(String(init?.body ?? "{}"));
    return new Response(
      JSON.stringify(fileEnvelope(b.p_path, "services:\n  api:\n    image: node:20\n")),
      { status: 200 },
    );
  };
  const start2 = Date.now();
  const timed = await readJson(
    await handleProjectInfra(
      req({ ...GOOD_BODY, paths: ["docker-compose.yml", "apps/api/Dockerfile"] }),
      ENV,
      slow,
      { totalMs: 70 },
    ),
  );
  assert.ok(Date.now() - start2 < 1000);
  assert.equal(timed.status, 502);
  assert.equal(timed.body.error, "Context service unavailable.");
  assert.ok(delayedFileCalls >= 1);
  assert.ok(delayedFileCalls <= 2);
});

test("readBoundedUtf8 removes abort listener after success and oversize", async () => {
  const ac = new AbortController();
  const before = getEventListeners(ac.signal, "abort").length;

  const ok = await readBoundedUtf8(new Response("hello"), 1024, ac.signal);
  assert.equal(ok, "hello");
  assert.equal(getEventListeners(ac.signal, "abort").length, before);

  const chunk = new Uint8Array(300 * 1024).fill(97);
  let cancelled = false;
  const over = await readBoundedUtf8(
    new Response(
      new ReadableStream({
        pull(c) {
          c.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
          return new Promise(() => {
            /* never settles */
          });
        },
      }),
    ),
    1024 * 1024,
    ac.signal,
  );
  assert.ok(over instanceof Response);
  assert.equal(over.status, 413);
  assert.equal(cancelled, true);
  assert.equal(getEventListeners(ac.signal, "abort").length, before);
});
