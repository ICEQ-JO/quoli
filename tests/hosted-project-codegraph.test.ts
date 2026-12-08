import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { handleProjectCodegraph } from "../server/hosted-project-codegraph.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"a".repeat(64)}`;
const ENV = { SUPABASE_URL: "https://svc.example.test", SUPABASE_ANON_KEY: "public-anon-key" };

function sha256(s: string) {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function manifest() {
  return {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: "a".repeat(40),
    worktree_state: "clean",
    files: [
      {
        path: "src/a.ts",
        kind: "tracked",
        blob_sha: "0".repeat(40),
        size_bytes: 26,
        text: true,
        old_path: null,
      },
      {
        path: "src/b.ts",
        kind: "tracked",
        blob_sha: "1".repeat(40),
        size_bytes: 26,
        text: true,
        old_path: null,
      },
    ],
    omissions: [],
  };
}

function manifestEnvelope() {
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
      file_count: 2,
      admitted_count: 2,
      omission_count: 0,
      total_bytes: 52,
    },
    manifest: manifest(),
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

function req(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://app.example.test/api/project-codegraph", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      host: "app.example.test",
      authorization: "Bearer user-session-token",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

const GOOD_BODY = { project_id: PID, source_id: SID, revision_id: RID, paths: ["src/a.ts"] };

async function readJson(res: Response) {
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}

test("success builds bounded graph from exact manifest+file RPC envelopes (auth forwarded)", async () => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const send: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("/rest/v1/rpc/project_context_read_manifest")) {
      assert.deepEqual(body, { p_project_id: PID, p_source_id: SID, p_revision_id: RID });
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    }
    if (String(url).endsWith("/rest/v1/rpc/project_context_read_file")) {
      return new Response(JSON.stringify(fileEnvelope(body.p_path, "export const a = 1;\n")), {
        status: 200,
      });
    }
    return new Response("no", { status: 404 });
  };
  const res = await handleProjectCodegraph(req(GOOD_BODY), ENV, send);
  const out = await readJson(res);
  assert.equal(out.status, 200);
  assert.equal(out.headers.get("cache-control"), "no-store");
  assert.equal(out.body.source.projectId, PID);
  assert.equal(out.body.source.sourceId, SID);
  assert.equal(out.body.source.revisionId, RID);
  assert.equal(out.body.source.revisionDigest, DIGEST);
  assert.equal(out.body.coverage.admittedFiles, 1);
  assert.ok(Array.isArray(out.body.files));
  // auth propagation
  for (const c of calls) {
    assert.equal(c.url.startsWith("https://svc.example.test/rest/v1/rpc/"), true);
    const h = new Headers(c.init?.headers);
    assert.equal(h.get("apikey"), "public-anon-key");
    assert.equal(h.get("authorization"), "Bearer user-session-token");
    assert.equal(c.init?.redirect, "error");
  }
});

test("foreign/anon/expired denial fails without source output", async () => {
  const send: typeof fetch = async () =>
    new Response(JSON.stringify({ code: "P0002", message: "project not found" }), { status: 404 });
  const res = await handleProjectCodegraph(req(GOOD_BODY), ENV, send);
  const out = await readJson(res);
  assert.equal(out.status, 404);
  assert.equal(out.body.error, "Requested context was not found.");
  assert.equal("source" in out.body, false);
});

test("invalid bearer and bad origin/method rejected", async () => {
  const send: typeof fetch = async () => {
    throw new Error("must not call");
  };
  const noAuth = await handleProjectCodegraph(req(GOOD_BODY, { authorization: "" }), ENV, send);
  assert.equal(noAuth.status, 401);
  const badOrigin = await handleProjectCodegraph(
    req(GOOD_BODY, { origin: "https://evil.test" }),
    ENV,
    send,
  );
  assert.equal(badOrigin.status, 403);
  const get = await handleProjectCodegraph(
    new Request("https://app.example.test/api/project-codegraph", {
      method: "GET",
      headers: { host: "app.example.test", origin: "https://app.example.test" },
    }),
    ENV,
    send,
  );
  assert.equal(get.status, 405);
});

test("malformed envelopes/auth/identity mismatches fail closed", async () => {
  const sendManifest =
    (value: unknown): typeof fetch =>
    async (url) => {
      if (String(url).endsWith("read_manifest"))
        return new Response(JSON.stringify(value), { status: 200 });
      return new Response(JSON.stringify(fileEnvelope("src/a.ts", "export const a = 1;\n")), {
        status: 200,
      });
    };
  // wrong revision binding
  const wrong = manifestEnvelope();
  wrong.revision.revision_id = "99999999-9999-4999-8999-999999999999";
  const r1 = await handleProjectCodegraph(req(GOOD_BODY), ENV, sendManifest(wrong));
  assert.equal(r1.status, 404);
  // malformed manifest
  const r2 = await handleProjectCodegraph(req(GOOD_BODY), ENV, sendManifest({ nope: true }));
  assert.equal((await readJson(r2)).status, 404);

  // malformed file envelope
  const sendBadFile: typeof fetch = async (url) => {
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    return new Response(JSON.stringify({ schema_version: 1 }), { status: 200 });
  };
  const r3 = await handleProjectCodegraph(req(GOOD_BODY), ENV, sendBadFile);
  const out3 = await readJson(r3);
  assert.equal(out3.status, 502);
  assert.equal("source" in out3.body, false);
});

test("missing stored file body becomes coverage gap; foreign file denial fails closed", async () => {
  const body = { ...GOOD_BODY, paths: ["src/a.ts", "src/b.ts"] };
  const send: typeof fetch = async (url, init) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    if (b.p_path === "src/b.ts")
      return new Response(JSON.stringify({ code: "P0002", message: "file not found" }), {
        status: 404,
      });
    return new Response(JSON.stringify(fileEnvelope("src/a.ts", "export const a = 1;\n")), {
      status: 200,
    });
  };
  const res = await handleProjectCodegraph(req(body), ENV, send);
  const out = await readJson(res);
  assert.equal(out.status, 200);
  assert.equal(out.body.coverage.admittedFiles, 1);
  assert.deepEqual(out.body.coverage.missingEligibleFiles, ["src/b.ts"]);

  // foreign/denied file must not become partial success
  const deny: typeof fetch = async (url, init) => {
    const b = JSON.parse(String(init?.body ?? "{}"));
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    if (b.p_path === "src/b.ts")
      return new Response(JSON.stringify({ message: "permission denied" }), { status: 403 });
    return new Response(JSON.stringify(fileEnvelope("src/a.ts", "export const a = 1;\n")), {
      status: 200,
    });
  };
  const denied = await handleProjectCodegraph(req(body), ENV, deny);
  const outDenied = await readJson(denied);
  assert.equal(outDenied.status, 403);
  assert.equal("source" in outDenied.body, false);
});

test("oversized body/response, timeout/redirect/network failures are bounded", async () => {
  const send: typeof fetch = async () => {
    throw new Error("boom");
  };
  const bigBody = new Request("https://app.example.test/api/project-codegraph", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      host: "app.example.test",
      authorization: "Bearer t",
    },
    body: "x".repeat(20_000),
  });
  assert.equal((await handleProjectCodegraph(bigBody, ENV, send)).status, 413);

  const badJson = new Request("https://app.example.test/api/project-codegraph", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://app.example.test",
      host: "app.example.test",
      authorization: "Bearer t",
    },
    body: "{",
  });
  assert.equal((await handleProjectCodegraph(badJson, ENV, send)).status, 400);

  const tooMany = await handleProjectCodegraph(
    req({ ...GOOD_BODY, paths: Array.from({ length: 33 }, (_, i) => `src/${i}.ts`) }),
    ENV,
    send,
  );
  assert.equal(tooMany.status, 400);

  // redirect/error surfaced as unavailable
  const redirecting: typeof fetch = async () => {
    throw new TypeError("fetch failed");
  };
  const r = await handleProjectCodegraph(req(GOOD_BODY), ENV, redirecting);
  assert.equal((await readJson(r)).status, 502);

  // oversized rpc response
  const huge: typeof fetch = async (url) => {
    if (String(url).endsWith("read_manifest"))
      return new Response(`{"a":"${"x".repeat(2_100_000)}"}`, { status: 200 });
    return new Response("no", { status: 404 });
  };
  const r2 = await handleProjectCodegraph(req(GOOD_BODY), ENV, huge);
  assert.equal((await readJson(r2)).status, 502);
});

test("rejects path not in manifest eligible set and malformed request shape", async () => {
  const send: typeof fetch = async (url) => {
    if (String(url).endsWith("read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope()), { status: 200 });
    return new Response("no", { status: 404 });
  };
  const badPath = await handleProjectCodegraph(
    req({ ...GOOD_BODY, paths: ["../nope.ts"] }),
    ENV,
    send,
  );
  assert.equal(badPath.status, 400);
  const unknown = await handleProjectCodegraph(
    req({ ...GOOD_BODY, paths: ["src/not-in-manifest.ts"] }),
    ENV,
    send,
  );
  assert.equal(unknown.status, 400);
  const extra = await handleProjectCodegraph(req({ ...GOOD_BODY, extra: true }), ENV, send);
  assert.equal(extra.status, 400);
});

test("missing service config fails closed", async () => {
  const send: typeof fetch = async () => {
    throw new Error("must not call");
  };
  const res = await handleProjectCodegraph(req(GOOD_BODY), {}, send);
  const out = await readJson(res);
  assert.equal(out.status, 503);
  assert.match(out.body.error, /not configured/);
});
