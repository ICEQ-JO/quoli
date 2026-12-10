import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), "quoli-infra-fn-"));
try {
  const outDir = join(temp, "func");
  await build({
    entryPoints: [join(root, "api/project-infra.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    outfile: join(outDir, "project-infra.cjs"),
    logLevel: "warning",
  });

  process.chdir(outDir);
  const mod = await import(pathToFileURL(join(outDir, "project-infra.cjs")).href);
  const POST = mod.POST ?? mod.default?.POST;
  assert.equal(typeof POST, "function");

  const PID = "11111111-1111-4111-8111-111111111111";
  const SID = "22222222-2222-4222-8222-222222222222";
  const RID = "33333333-3333-4333-8333-333333333333";
  const DIGEST = `sha256:${"a".repeat(64)}`;
  const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
  const filesByPath = {
    "docker-compose.yml":
      'services:\n  api:\n    build: ./apps/api\n    ports: ["3000:3000"]\n    depends_on: [db]\n  db:\n    image: postgres:16\n',
  };
  const manifest = {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: "b".repeat(40),
    worktree_state: "clean",
    files: Object.keys(filesByPath).map((path) => ({
      path,
      kind: "tracked",
      blob_sha: "0".repeat(40),
      size_bytes: Buffer.byteLength(filesByPath[path], "utf8"),
      text: true,
      old_path: null,
    })),
    omissions: [],
  };
  const manifestEnvelope = {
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
      file_count: 1,
      admitted_count: 1,
      omission_count: 0,
      total_bytes: Buffer.byteLength(filesByPath["docker-compose.yml"], "utf8"),
    },
    manifest,
  };
  const fileEnvelope = (path) => {
    const content = filesByPath[path];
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
  };

  const env = { SUPABASE_URL: "https://svc.example.test", SUPABASE_ANON_KEY: "public-anon-key" };
  for (const k of Object.keys(env)) process.env[k] = env[k];

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/rest/v1/rpc/project_context_read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope), { status: 200 });
    if (u.endsWith("/rest/v1/rpc/project_context_read_file")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      return new Response(JSON.stringify(fileEnvelope(body.p_path)), { status: 200 });
    }
    return new Response("no", { status: 404 });
  };
  try {
    const req = new Request("https://app.example.test/api/project-infra", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example.test",
        host: "app.example.test",
        authorization: "Bearer secret-caller-token",
      },
      body: JSON.stringify({
        project_id: PID,
        source_id: SID,
        revision_id: RID,
        paths: ["docker-compose.yml"],
      }),
    });
    const res = await POST(req);
    assert.equal(res.status, 200);
    const infra = await res.json();
    assert.equal(infra.source.kind, "project-context-artifact");
    assert.equal(infra.source.revisionId, RID);
    assert.ok(infra.services.some((s) => s.id === "compose:api"));
    assert.ok(infra.services.some((s) => s.id === "compose:db"));

    // error path must not leak caller token or captured source/config
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ message: "JWT expired" }), { status: 401 });
    const bad = await POST(
      new Request("https://app.example.test/api/project-infra", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.example.test",
          host: "app.example.test",
          authorization: "Bearer secret-caller-token",
        },
        body: JSON.stringify({
          project_id: PID,
          source_id: SID,
          revision_id: RID,
          paths: ["docker-compose.yml"],
        }),
      }),
    );
    const badBody = await bad.text();
    assert.equal(bad.status, 403);
    assert.equal(badBody.includes("secret-caller-token"), false);
    assert.equal(badBody.includes("postgres:16"), false);
    console.log(
      `ok packaged infra function smoke: services=${infra.services.length} links=${infra.links.length}`,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
} finally {
  process.chdir(root);
  rmSync(temp, { recursive: true, force: true });
}
