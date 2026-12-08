import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureProjectContext } from "../server/project-context-capture.ts";
import { publishProjectContextFiles } from "../server/project-context-delivery.ts";
import { linkProject, PROJECT_CONSENT } from "../server/project-link.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const SOURCE = "22222222-2222-4222-8222-222222222222";
const SERVICE = { url: "https://example.test", publishableKey: "pk_test_123" };

async function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "quoli-ctx-batch-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: root });
  execFileSync("git", ["config", "user.name", "T"], { cwd: root });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
  await linkProject(root, PROJECT, "qc_" + "a".repeat(48), PROJECT_CONSENT, SERVICE, {
    fetchImpl: (async () =>
      Response.json({
        project_id: PROJECT,
        source_id: SOURCE,
        project_name: "P",
        credential: "qp_" + "b".repeat(64),
      })) as typeof fetch,
  });
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function manifestAck(body: any, digest: string) {
  return {
    schema_version: 1,
    project_id: PROJECT,
    source_id: SOURCE,
    revision_id: "33333333-3333-4333-8333-333333333333",
    revision_digest: "sha256:" + digest,
    status: "inventory_ready",
    duplicate: false,
    client_sequence: undefined,
  };
}
function manifestReply(body: any, digest: string) {
  return {
    schema_version: 1,
    project_id: PROJECT,
    source_id: SOURCE,
    revision_id: "33333333-3333-4333-8333-333333333333",
    revision_digest: "sha256:" + digest,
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

test("publish-files sends one manifest then N file requests for same revision", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  try {
    const captured = captureProjectContext(f.root, { selectPaths: ["a.txt", "b.txt"] });
    const digest = createHash("sha256").update(JSON.stringify(captured.manifest)).digest("hex");
    const calls: Array<{ url: string; body: any }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ url, body });
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, digest));
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };
    const r = await publishProjectContextFiles(f.root, ["b.txt", "a.txt"], {
      fetchImpl,
      now: () => 1000,
    });
    assert.equal(r.published, true);
    assert.deepEqual(r.deliveredPaths, ["a.txt", "b.txt"]);
    const manifestCalls = calls.filter((c) => c.url.endsWith("project_context_publish_manifest"));
    const fileCalls = calls.filter((c) => c.url.endsWith("project_context_publish_file"));
    assert.equal(manifestCalls.length, 1);
    assert.equal(fileCalls.length, 2);
    assert.deepEqual(
      fileCalls.map((c) => c.body.p_path),
      ["a.txt", "b.txt"],
    );
    for (const c of fileCalls)
      assert.equal(c.body.p_revision_id, "33333333-3333-4333-8333-333333333333");
  } finally {
    f.cleanup();
  }
});

test("different pending batch is not overwritten", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  try {
    const captured = captureProjectContext(f.root, { selectPaths: ["a.txt"] });
    const digest = createHash("sha256").update(JSON.stringify(captured.manifest)).digest("hex");
    let fileCalls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, digest));
      if (url.endsWith("project_context_publish_file")) {
        fileCalls++;
        return new Response("boom", { status: 500 });
      }
      return new Response("no", { status: 404 });
    };
    const first = await publishProjectContextFiles(f.root, ["a.txt"], {
      fetchImpl,
      now: () => 1000,
    });
    assert.equal(first.published, false);
    const second = await publishProjectContextFiles(f.root, ["b.txt"], {
      fetchImpl,
      now: () => 1000,
    });
    assert.equal(second.status, "mismatch");
    assert.equal(second.published, false);
    assert.ok(fileCalls >= 1);
  } finally {
    f.cleanup();
  }
});

test("resume after manifest ack sends remaining files without recapture", async () => {
  const f = await fixture({ "a.txt": "hello\n", "b.txt": "world\n" });
  try {
    const captured = captureProjectContext(f.root, { selectPaths: ["a.txt", "b.txt"] });
    const digest = createHash("sha256").update(JSON.stringify(captured.manifest)).digest("hex");
    let fileCalls = 0;
    const fetchPartial: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, digest));
      if (url.endsWith("project_context_publish_file")) {
        fileCalls++;
        if (fileCalls === 2) return new Response("offline", { status: 503 });
        return Response.json(fileReply(body));
      }
      return new Response("no", { status: 404 });
    };
    const r1 = await publishProjectContextFiles(f.root, ["a.txt", "b.txt"], {
      fetchImpl: fetchPartial,
      now: () => 1000,
    });
    assert.equal(r1.published, false);
    assert.deepEqual(r1.deliveredPaths, ["a.txt"]);
    writeFileSync(join(f.root, "a.txt"), "changed\n");
    writeFileSync(join(f.root, "b.txt"), "changed2\n");
    const calls: string[] = [];
    const fetchResume: typeof fetch = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push(url);
      if (url.endsWith("project_context_publish_manifest"))
        return Response.json(manifestReply(body, digest));
      if (url.endsWith("project_context_publish_file")) return Response.json(fileReply(body));
      return new Response("no", { status: 404 });
    };
    const r2 = await publishProjectContextFiles(f.root, ["a.txt", "b.txt"], {
      fetchImpl: fetchResume,
      now: () => 60_000,
    });
    assert.equal(r2.published, true);
    assert.deepEqual(r2.deliveredPaths, ["a.txt", "b.txt"]);
    assert.equal(calls.filter((u) => u.endsWith("project_context_publish_file")).length, 1);
  } finally {
    f.cleanup();
  }
});
