import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type {
  ArtifactFileEnvelope,
  ArtifactManifestEnvelope,
} from "../server/codegraph/artifact-source.ts";
import { buildCodeGraphFromArtifact } from "../server/codegraph/build.ts";

const modules = join(import.meta.dirname, "..", "node_modules");
const wasm = {
  grammarDir: join(modules, "@vscode", "tree-sitter-wasm", "wasm"),
  runtimeWasm: join(modules, "web-tree-sitter", "web-tree-sitter.wasm"),
};

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"a".repeat(64)}`;

function sha256(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function manifest(
  files: Array<{
    path: string;
    kind?: any;
    text?: boolean;
    size?: number;
    blob_sha?: string | null;
  }>,
  extra: any = {},
) {
  const sorted = [...files].sort((a, b) => Buffer.from(a.path).compare(Buffer.from(b.path)));
  return {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: extra.head_commit ?? "a".repeat(40),
    worktree_state: extra.worktree_state ?? "clean",
    files: sorted.map((f) => ({
      path: f.path,
      kind: f.kind ?? "tracked",
      blob_sha: f.blob_sha === undefined ? "0".repeat(40) : f.blob_sha,
      size_bytes: f.size ?? 10,
      text: f.text ?? true,
      old_path: null,
    })),
    omissions: (extra.omissions ?? [])
      .slice()
      .sort((a: any, b: any) => Buffer.from(a.path).compare(Buffer.from(b.path))),
  };
}

function envelope(
  m: any,
  rev: Partial<ArtifactManifestEnvelope["revision"]> = {},
): ArtifactManifestEnvelope {
  return {
    project_id: PID,
    source_id: SID,
    revision: {
      revision_id: RID,
      revision_digest: DIGEST,
      ...rev,
    },
    manifest: m,
  };
}

function file(
  path: string,
  content: string,
  opts: Partial<ArtifactFileEnvelope> = {},
): ArtifactFileEnvelope {
  const h = sha256(content);
  return {
    project_id: PID,
    source_id: SID,
    revision_id: RID,
    revision_digest: DIGEST,
    path,
    content_text: content,
    client_content_sha256: h,
    stored_sha256: h,
    redaction_applied: false,
    size_bytes: Buffer.byteLength(content, "utf8"),
    ...opts,
  };
}

function ids<T extends { id: string }>(xs: T[]) {
  return xs.map((x) => x.id).sort();
}

test("artifact graph derives TS import+call, route declaration and SQL/Prisma relationships from admitted text", async () => {
  const m = manifest([
    { path: "app/orders/route.ts" },
    { path: "src/db.ts" },
    { path: "schema.sql" },
    { path: "prisma/schema.prisma" },
    { path: "package.json" },
  ]);
  const files = [
    file(
      "app/orders/route.ts",
      `import { db } from "../../src/db.ts";\nexport async function GET() { return db.query("SELECT id FROM orders"); }\n`,
    ),
    file(
      "src/db.ts",
      `export function query(sql: string) { return sql; }\nexport const db = { query };\n`,
    ),
    file(
      "schema.sql",
      `CREATE TABLE orders (id integer primary key, customer_id integer references customers(id));\nCREATE TABLE customers (id integer primary key);\n`,
    ),
    file(
      "prisma/schema.prisma",
      `model Post {\n  id Int @id\n  authorId Int\n  author User @relation(fields: [authorId], references: [id])\n}\nmodel User {\n  id Int @id\n  posts Post[]\n}\n`,
    ),
    file("package.json", `{"dependencies":{"next":"14.0.0","react":"18.0.0"}}\n`),
  ];
  const g = await buildCodeGraphFromArtifact({ manifest: envelope(m), files, ...wasm });
  assert.equal(g.source.kind, "project-context-artifact");
  assert.equal(g.source.projectId, PID);
  assert.equal(g.source.revisionId, RID);
  assert.equal(g.source.revisionDigest, DIGEST);
  assert.equal(g.source.headCommit, "a".repeat(40));
  assert.ok(g.symbols.some((s) => s.name === "GET" && s.file === "app/orders/route.ts"));
  assert.ok(
    g.edges.some(
      (e) =>
        e.kind === "import" && e.from.includes("app/orders/route.ts") && e.to.includes("src/db.ts"),
    ),
  );
  // route declaration (Next app route convention)
  assert.ok(
    g.routes?.some(
      (r) =>
        r.path === "/orders" && (r.method === "GET" || r.method === "ALL" || /GET/.test(r.method)),
    ),
    JSON.stringify(g.routes),
  );
  // SQL/Prisma relationships
  assert.ok(g.tables?.some((t) => t.name === "orders"));
  assert.ok(g.tables?.some((t) => t.name === "customers"));
  assert.ok(g.tables?.some((t) => t.name === "Post" || t.name === "User"));
  const orders = g.tables?.find((t) => t.name === "orders");
  assert.ok(
    orders?.columns.some(
      (c) => c.references?.table === "customers" || c.references?.table === "customers",
    ),
  );
  assert.ok(
    g.edges.some((e) => e.kind === "query" && e.access === "read" && e.to.includes("table:orders")),
  );
  assert.equal(g.coverage.missingEligibleFiles.length, 0);
  assert.equal(g.coverage.unavailableReason, null);
});

test("scoped identity and colliding paths: different source/revision produce separate graphs, no cross-source reuse", async () => {
  const m = manifest([{ path: "src/a.ts" }]);
  const mk = (pid: string, sid: string, rid: string, digest: string, body: string) => {
    const env = envelope(m, { revision_id: rid, revision_digest: digest });
    env.project_id = pid;
    env.source_id = sid;
    const fe = file("src/a.ts", body, {
      project_id: pid,
      source_id: sid,
      revision_id: rid,
      revision_digest: digest,
    });
    return buildCodeGraphFromArtifact({ manifest: env, files: [fe], ...wasm });
  };
  const g1 = await mk(PID, SID, RID, DIGEST, `export function alpha() { return 1; }\n`);
  const g2 = await mk(
    PID,
    SID,
    "44444444-4444-4444-8444-444444444444",
    `sha256:${"b".repeat(64)}`,
    `export function beta() { return 2; }\n`,
  );
  const g3 = await mk(
    PID,
    "55555555-5555-4555-8555-555555555555",
    RID,
    DIGEST,
    `export function gamma() { return 3; }\n`,
  );
  assert.ok(g1.symbols.some((s) => s.name === "alpha"));
  assert.ok(!g1.symbols.some((s) => s.name === "beta"));
  assert.ok(g2.symbols.some((s) => s.name === "beta"));
  assert.ok(!g2.symbols.some((s) => s.name === "alpha"));
  assert.ok(g3.symbols.some((s) => s.name === "gamma"));
  assert.equal(g1.source.revisionId, RID);
  assert.equal(g2.source.revisionId, "44444444-4444-4444-8444-444444444444");
  assert.equal(g3.source.sourceId, "55555555-5555-4555-8555-555555555555");
  // same path, different scope -> different source identity
  assert.equal(g1.files[0].path, "src/a.ts");
  assert.equal(g2.files[0].path, "src/a.ts");
});

test("hash/digest/revision/path/redaction mismatches fail before parse", async () => {
  const m = manifest([{ path: "src/a.ts" }]);
  const good = file("src/a.ts", "export const x = 1;\n");
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, stored_sha256: "0".repeat(64) }],
        ...wasm,
      }),
    /hash mismatch/i,
  );
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, client_content_sha256: "0".repeat(64) }],
        ...wasm,
      }),
    /hash mismatch/i,
  );
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, size_bytes: 1 }],
        ...wasm,
      }),
    /size mismatch/i,
  );
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, path: "../x.ts" }],
        ...wasm,
      }),
    /Invalid file path|not eligible/i,
  );
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, revision_id: "99999999-9999-4999-8999-999999999999" }],
        ...wasm,
      }),
    /revision mismatch/i,
  );
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, revision_digest: `sha256:${"f".repeat(64)}` }],
        ...wasm,
      }),
    /revision mismatch/i,
  );
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, project_id: "99999999-9999-4999-8999-999999999999" }],
        ...wasm,
      }),
    /identity mismatch/i,
  );
  const badDigest = envelope(m, { revision_digest: "nope" as any });
  await assert.rejects(
    () => buildCodeGraphFromArtifact({ manifest: badDigest, files: [good], ...wasm }),
    /Invalid revision_digest/,
  );
  // redaction_applied must be boolean and hash consistency enforced
  for (const bad of [undefined, null, "false", 0]) {
    await assert.rejects(
      () =>
        buildCodeGraphFromArtifact({
          manifest: envelope(m),
          files: [{ ...good, redaction_applied: bad as any }],
          ...wasm,
        }),
      /Invalid redaction_applied/,
    );
  }
  // redaction_applied=false requires client hash == stored hash
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, redaction_applied: false, client_content_sha256: "1".repeat(64) }],
        ...wasm,
      }),
    /hash mismatch/i,
  );
  // redaction_applied=true requires client hash != stored hash
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(m),
        files: [{ ...good, redaction_applied: true, client_content_sha256: good.stored_sha256 }],
        ...wasm,
      }),
    /hash mismatch/i,
  );
});

test("missing config/target bytes stay unavailable; no local file resolution or git fallback", async () => {
  // Real canary repo on disk has files that would resolve if read.
  const dir = mkdtempSync(join(tmpdir(), "quoli-art-canary-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "secret.ts"), "export function secret() { return 'disk'; }\n");
    writeFileSync(join(dir, "src", "util.ts"), "export function util() { return 'disk'; }\n");
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", ["-C", dir, "config", "user.email", "t@t.test"]);
    execFileSync("git", ["-C", dir, "config", "user.name", "T"]);
    execFileSync("git", ["-C", dir, "add", "."]);
    execFileSync("git", ["-C", dir, "commit", "-qm", "init"]);

    // Artifact imports ./secret.ts and ./util.ts but does not admit their bytes; tsconfig missing.
    const m = manifest(
      [{ path: "src/index.ts" }, { path: "src/secret.ts" }, { path: "tsconfig.json" }],
      { omissions: [{ path: "src/util.ts", reason: "excluded_policy" }] },
    );
    const files = [
      file(
        "src/index.ts",
        `import { secret } from "./secret";\nimport { util } from "./util";\nexport function main() { return secret() + util(); }\n`,
      ),
      // intentionally no src/secret.ts, no tsconfig.json, no util.ts text
    ];
    const g = await buildCodeGraphFromArtifact({ manifest: envelope(m), files, ...wasm });
    // no symbol named secret/util from disk
    assert.ok(!g.symbols.some((s) => s.name === "secret"));
    assert.ok(!g.symbols.some((s) => s.name === "util"));
    // no resolution from local/missing files
    const imports = g.edges.filter((e) => e.kind === "import" && e.from.includes("src/index.ts"));
    assert.ok(
      !imports.some(
        (e) =>
          e.certainty === "resolved" && (e.to.includes("secret.ts#") || e.to.includes("util.ts#")),
      ),
    );
    // coverage reports missing
    assert.ok(g.coverage.missingEligibleFiles.includes("src/secret.ts"));
    assert.ok(g.coverage.missingEligibleFiles.includes("tsconfig.json"));
    assert.match(g.coverage.unavailableReason ?? "", /partial/);
    // commit comes from manifest head only (and we didn't read git)
    assert.equal(g.source.headCommit, "a".repeat(40));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty/redacted/partial/capped inputs are explicit", async () => {
  // empty
  const empty = manifest([]);
  const gEmpty = await buildCodeGraphFromArtifact({
    manifest: envelope(empty),
    files: [],
    ...wasm,
  });
  assert.equal(gEmpty.files.length, 0);
  assert.equal(gEmpty.coverage.eligibleTextFiles, 0);

  // redacted content (hash matches redacted bytes)
  const redacted = "[redacted]\n";
  const m = manifest([{ path: "src/a.ts" }]);
  const gRed = await buildCodeGraphFromArtifact({
    manifest: envelope(m),
    files: [
      file("src/a.ts", redacted, {
        redaction_applied: true,
        client_content_sha256: sha256("secret\n"),
      }),
    ],
    ...wasm,
  });
  assert.equal(gRed.coverage.admittedFiles, 1);
  assert.equal(gRed.coverage.missingEligibleFiles.length, 0);

  // capped: too many file envelopes
  const many = manifest(Array.from({ length: 33 }, (_, i) => ({ path: `f${i}.ts` })));
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(many),
        files: Array.from({ length: 33 }, (_, i) => file(`f${i}.ts`, "export const x=1;\n")),
        ...wasm,
      }),
    /Too many/,
  );

  // oversized single file
  await assert.rejects(
    () =>
      buildCodeGraphFromArtifact({
        manifest: envelope(manifest([{ path: "a.ts" }])),
        files: [file("a.ts", "a".repeat(512 * 1024 + 1))],
        ...wasm,
      }),
    /exceeds limit/,
  );

  // aggregate over 8MiB
  const mBig = manifest(
    Array.from({ length: 17 }, (_, i) => ({ path: `b${i}.ts`, size: 512 * 1024 })),
  );
  const big = Array.from({ length: 17 }, (_, i) => file(`b${i}.ts`, "x".repeat(512 * 1024)));
  await assert.rejects(
    () => buildCodeGraphFromArtifact({ manifest: envelope(mBig), files: big, ...wasm }),
    /Aggregate|exceeds/,
  );
});

test("no git/fs fallback and no source execution: executable git canary + ts.sys/fs boundary canary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quoli-art-gitcanary-"));
  const oldPath = process.env.PATH;
  const ts = await import("typescript-compiler");
  const sys = (ts.default as any).sys;
  const real = {
    readFile: sys.readFile,
    readDirectory: sys.readDirectory,
    fileExists: sys.fileExists,
    directoryExists: sys.directoryExists,
    realpath: sys.realpath,
    getCurrentDirectory: sys.getCurrentDirectory,
  };
  const sysCalls: string[] = [];
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    // disk-only canaries (must never be read)
    writeFileSync(join(dir, "src", "dep.ts"), "export const dep = 'FROM_DISK_CANARY';\n");
    writeFileSync(join(dir, "base.json"), '{"compilerOptions":{"strict":true}}');
    // executable git canary: records invocation and fails
    const gitLog = join(dir, "git-called.txt");
    const gitBin = join(dir, "bin", "git");
    writeFileSync(
      gitBin,
      `#!/usr/bin/env sh\necho invoked >> ${JSON.stringify(gitLog)}\nexit 42\n`,
    );
    chmodSync(gitBin, 0o755);

    const m = manifest(
      [{ path: "src/main.ts" }, { path: "src/dep.ts" }, { path: "tsconfig.json" }],
      { head_commit: "b".repeat(40) },
    );
    const files = [
      file("src/main.ts", `import { dep } from "./dep";\nexport function main() { return dep; }\n`),
      // valid tsconfig extends a disk-only canary; extends target is NOT admitted
      file(
        "tsconfig.json",
        JSON.stringify({ extends: "./base.json", compilerOptions: { baseUrl: "." } }),
      ),
    ];

    for (const name of [
      "readFile",
      "readDirectory",
      "fileExists",
      "directoryExists",
      "realpath",
      "getCurrentDirectory",
    ] as const) {
      sys[name] = (...args: unknown[]) => {
        sysCalls.push(`${name}:${String(args[0] ?? "")}`);
        throw new Error(`ts.sys.${name} must not be called by artifact build`);
      };
    }

    process.env.PATH = `${join(dir, "bin")}:${oldPath ?? ""}`;
    const g = await buildCodeGraphFromArtifact({ manifest: envelope(m), files, ...wasm });
    process.env.PATH = oldPath;

    assert.equal(existsSync(gitLog), false, "git canary must not be invoked");
    assert.deepEqual(sysCalls, []);
    assert.ok(!g.symbols.some((s) => s.name === "dep" && s.file === "src/dep.ts"));
    assert.ok(!JSON.stringify(g).includes("FROM_DISK_CANARY"));
    assert.deepEqual(g.coverage.missingEligibleFiles, ["src/dep.ts"]);
    assert.ok(
      !g.edges.some(
        (e) => e.kind === "import" && e.certainty === "resolved" && e.to.includes("dep.ts#"),
      ),
    );
    // commit comes only from manifest head, never inferred from git
    assert.equal(g.commit, "b".repeat(40));
    assert.equal(g.source.headCommit, "b".repeat(40));
  } finally {
    process.env.PATH = oldPath;
    Object.assign(sys, real);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bounded synthetic measurement (not load guarantee)", async () => {
  const files: Array<{ path: string }> = [];
  const envs: ArtifactFileEnvelope[] = [];
  for (let i = 0; i < 20; i++) {
    const p = `src/mod${i}.ts`;
    files.push({ path: p });
    const body = `export function fn${i}() { return ${i}; }\n${i > 0 ? `import { fn${i - 1} } from "./mod${i - 1}";\nexport const v${i} = fn${i - 1}();\n` : ""}`;
    envs.push(file(p, body));
  }
  const m = manifest(files);
  const inputBytes =
    Buffer.byteLength(JSON.stringify(m), "utf8") + envs.reduce((n, f) => n + f.size_bytes, 0);
  const t0 = Date.now();
  const g = await buildCodeGraphFromArtifact({ manifest: envelope(m), files: envs, ...wasm });
  const ms = Date.now() - t0;
  const outBytes = Buffer.byteLength(JSON.stringify(g), "utf8");
  // bounded sanity only
  assert.equal(g.coverage.admittedFiles, 20);
  assert.ok(g.files.length >= 20);
  assert.ok(ms < 30_000);
  assert.ok(inputBytes > 0 && outBytes > 0);
  console.log(
    `artifact-measurement files=20 inputBytes=${inputBytes} outputBytes=${outBytes} ms=${ms}`,
  );
});

test("skipped generated/unsupported admitted files make coverage partial (not full analysis)", async () => {
  const m = manifest([{ path: "generated.ts" }, { path: "notes.txt" }, { path: "src/ok.ts" }]);
  const files = [
    file("generated.ts", "// @generated\nexport const ignored = 1;\n"),
    file("notes.txt", "plain text\n"),
    file("src/ok.ts", "export const ok = 1;\n"),
  ];
  const g = await buildCodeGraphFromArtifact({ manifest: envelope(m), files, ...wasm });
  assert.equal(
    g.files.some((f) => f.path === "generated.ts"),
    false,
  );
  assert.equal(g.coverage.skippedFiles, 1);
  assert.deepEqual(g.coverage.unsupportedFiles, ["notes.txt"]);
  assert.match(g.coverage.unavailableReason ?? "", /skipped/);
  assert.match(g.coverage.unavailableReason ?? "", /unsupported/);
  // not a full-repo clean result
  assert.notEqual(g.coverage.unavailableReason, null);
});

test("filtered-before-candidate admitted files are reported as skipped coverage", async () => {
  const m = manifest([
    { path: "dist/app.ts" },
    { path: "src/types.d.ts" },
    { path: "src/x.generated.ts" },
    { path: "src/ok.ts" },
  ]);
  const files = [
    file("dist/app.ts", "export const ignored = 1;\n"),
    file("src/types.d.ts", "export declare const x: number;\n"),
    file("src/x.generated.ts", "export const gen = 1;\n"),
    file("src/ok.ts", "export const ok = 1;\n"),
  ];
  const g = await buildCodeGraphFromArtifact({ manifest: envelope(m), files, ...wasm });
  assert.equal(
    g.files.some((f) => f.path === "src/ok.ts"),
    true,
  );
  assert.equal(
    g.files.some((f) => f.path === "dist/app.ts"),
    false,
  );
  assert.equal(
    g.files.some((f) => f.path === "src/types.d.ts"),
    false,
  );
  assert.equal(
    g.files.some((f) => f.path === "src/x.generated.ts"),
    false,
  );
  assert.equal(g.coverage.skippedFiles, 3);
  assert.deepEqual(g.coverage.unsupportedFiles, []);
  assert.match(g.coverage.unavailableReason ?? "", /skipped/);
});
