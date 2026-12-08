import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const temp = mkdtempSync(join(tmpdir(), "quoli-graph-fn-"));
try {
  const outDir = join(temp, "func");
  mkdirSync(outDir, { recursive: true });

  // Function-shaped bundle (what Vercel produces from api/*.ts).
  await build({
    entryPoints: [join(root, "api/project-codegraph.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    outfile: join(outDir, "project-codegraph.cjs"),
    define: { "import.meta.url": "__importMetaUrl" },
    banner: { js: "const __importMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
    logLevel: "warning",
  });

  // Simulate Vercel includeFiles layout (paths preserved relative to cwd).
  const include = [
    "node_modules/@vscode/tree-sitter-wasm/wasm",
    "node_modules/web-tree-sitter/web-tree-sitter.wasm",
  ];
  for (const p of include) {
    const src = join(root, p);
    const dst = join(outDir, p);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
  }

  // Run from function dir so process.cwd()-based asset resolution is exercised.
  process.chdir(outDir);
  const mod = await import(pathToFileURL(join(outDir, "project-codegraph.cjs")).href);
  const POST = mod.POST ?? mod.default?.POST;
  assert.equal(typeof POST, "function");

  const PID = "11111111-1111-4111-8111-111111111111";
  const SID = "22222222-2222-4222-8222-222222222222";
  const RID = "33333333-3333-4333-8333-333333333333";
  const DIGEST = `sha256:${"a".repeat(64)}`;
  const sha256 = (s) => createHash("sha256").update(s, "utf8").digest("hex");
  const manifest = {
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
    ],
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
      total_bytes: 26,
    },
    manifest,
  };
  const content = "export const a = 1;\n";
  const h = sha256(content);
  const fileEnvelope = {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    revision_id: RID,
    revision_digest: DIGEST,
    path: "src/a.ts",
    client_content_sha256: h,
    stored_sha256: h,
    redaction_applied: false,
    size_bytes: Buffer.byteLength(content, "utf8"),
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: content,
  };

  const env = { SUPABASE_URL: "https://svc.example.test", SUPABASE_ANON_KEY: "public-anon-key" };
  for (const k of Object.keys(env)) process.env[k] = env[k];

  // Inject fetch by calling the handler directly through global fetch hook.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith("/rest/v1/rpc/project_context_read_manifest"))
      return new Response(JSON.stringify(manifestEnvelope), { status: 200 });
    if (u.endsWith("/rest/v1/rpc/project_context_read_file"))
      return new Response(JSON.stringify(fileEnvelope), { status: 200 });
    return new Response("no", { status: 404 });
  };
  try {
    const req = new Request("https://app.example.test/api/project-codegraph", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://app.example.test",
        host: "app.example.test",
        authorization: "Bearer tok",
      },
      body: JSON.stringify({
        project_id: PID,
        source_id: SID,
        revision_id: RID,
        paths: ["src/a.ts"],
      }),
    });
    const res = await POST(req);
    assert.equal(res.status, 200);
    const graph = await res.json();
    assert.equal(graph.source.kind, "project-context-artifact");
    assert.equal(graph.source.revisionId, RID);
    assert.equal(graph.coverage.admittedFiles, 1);
    assert.ok(Array.isArray(graph.files));
    console.log(
      `ok packaged function smoke: graph files=${graph.files.length} symbols=${graph.symbols.length}`,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
} finally {
  process.chdir(root);
  rmSync(temp, { recursive: true, force: true });
}
