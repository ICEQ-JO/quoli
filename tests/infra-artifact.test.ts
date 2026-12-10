import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs, { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
  ArtifactFileEnvelope,
  ArtifactManifestEnvelope,
} from "../server/codegraph/artifact-source.ts";
import { detectInfra } from "../server/infra.ts";
import { buildInfraFromArtifact } from "../server/infra-artifact.ts";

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
    revision: { revision_id: RID, revision_digest: DIGEST, ...rev },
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

test("artifact infra derives static services/links/evidence from admitted config only", () => {
  const m = manifest([
    { path: "docker-compose.yml" },
    { path: "apps/api/Dockerfile" },
    { path: "apps/api/package.json" },
    { path: ".github/workflows/deploy.yml" },
    { path: "terraform/main.tf" },
  ]);
  const files = [
    file(
      "docker-compose.yml",
      `services:\n  api:\n    build: ./apps/api\n    ports: ["3000:3000"]\n    depends_on: [db]\n  db:\n    image: postgres:16\n`,
    ),
    file("apps/api/Dockerfile", "FROM node:20\nRUN node -v\n"),
    file(
      "apps/api/package.json",
      JSON.stringify({ name: "api", dependencies: { pg: "^8.0.0", stripe: "^14.0.0" } }),
    ),
    file(
      ".github/workflows/deploy.yml",
      "name: Deploy\njobs:\n  d:\n    steps:\n      - run: vercel deploy --prod\n",
    ),
    file(
      "terraform/main.tf",
      'resource "aws_db_instance" "main" {}\nresource "aws_s3_bucket" "assets" {}\n',
    ),
  ];

  const out = buildInfraFromArtifact(envelope(m), files);
  assert.equal(out.source.kind, "project-context-artifact");
  assert.equal(out.source.projectId, PID);
  assert.equal(out.source.sourceId, SID);
  assert.equal(out.source.revisionId, RID);
  assert.equal(out.source.revisionDigest, DIGEST);
  assert.equal(out.source.headCommit, "a".repeat(40));

  const byId = new Map(out.services.map((s) => [s.id, s]));
  assert.equal(byId.get("compose:api")?.platform, "docker-compose");
  assert.equal(byId.get("compose:api")?.evidence, "docker-compose.yml");
  assert.equal(byId.get("compose:db")?.kind, "database");
  // pg resolves to the existing compose postgres service; no duplicate inferred dep.
  assert.ok(!byId.has("dep:postgres"));
  assert.equal(byId.get("dep:stripe")?.kind, "external");
  assert.equal(byId.get("tf:aws_db_instance.main")?.kind, "database");
  // aws_s3_bucket is not a supported TF kind in the detector; no false service invented.
  assert.ok(!byId.has("tf:aws_s3_bucket.assets"));
  assert.equal(byId.get("deploy:vercel")?.name, "Vercel deploy target");
  assert.ok(
    out.links.some(
      (l) => l.from === "compose:api" && l.to === "compose:db" && l.kind === "depends_on",
    ),
  );
  assert.ok(
    out.links.some((l) => l.from === "compose:api" && l.to === "dep:stripe" && l.kind === "calls"),
  );
  assert.ok(
    out.links.some(
      (l) => l.from === "ci:deploy.yml" && l.to === "deploy:vercel" && l.kind === "deploys",
    ),
  );

  // No live/runtime claims.
  for (const s of out.services) {
    assert.equal(s.metrics, null);
    assert.equal(s.url, null);
    assert.equal(s.manual, null);
  }
  // Evidence only references admitted files.
  for (const s of out.services) {
    const p = s.evidence.includes(" → ") ? s.evidence.split(" → ")[0] : s.evidence;
    assert.ok(
      files.some((f) => f.path === p),
      `evidence not admitted: ${s.evidence}`,
    );
  }
  assert.deepEqual(out.coverage.missingEligibleFiles, []);
  assert.ok(out.coverage.admittedConfigFiles.includes("docker-compose.yml"));
  assert.ok(out.coverage.evidenceFiles.includes("docker-compose.yml"));
});

test("missing admitted config does not create filename-only service and no git/docker/source reads happen", () => {
  const root = mkdtempSync(join(tmpdir(), "quoli-infra-art-"));
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(root, "calls.log");
  for (const cmd of ["git", "docker"]) {
    const p = join(bin, cmd);
    writeFileSync(p, `#!/bin/sh\necho ${cmd} "$@" >> ${JSON.stringify(log)}\nexit 1\n`);
    chmodSync(p, 0o755);
  }
  // Real config exists on disk, but is NOT admitted.
  writeFileSync(join(root, "docker-compose.yml"), "services:\n  sneaky:\n    image: postgres:16\n");
  writeFileSync(join(root, "Dockerfile"), "FROM alpine\n");

  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ""}`;
  let fsCalls = 0;
  const names = [
    "readFileSync",
    "statSync",
    "lstatSync",
    "readdirSync",
    "readdir",
    "readFile",
    "stat",
    "lstat",
    "existsSync",
    "accessSync",
    "realpathSync",
    "openSync",
    "createReadStream",
  ] as const;
  const originals = new Map<string, unknown>();
  for (const name of names) {
    originals.set(name, (fs as any)[name]);
    (fs as any)[name] = (..._args: any[]) => {
      fsCalls++;
      throw new Error(`unexpected fs ${name}`);
    };
  }
  syncBuiltinESMExports();
  let out: ReturnType<typeof buildInfraFromArtifact> | undefined;
  let missingOnly: ReturnType<typeof buildInfraFromArtifact> | undefined;
  try {
    const m = manifest([{ path: "docker-compose.yml" }, { path: "Dockerfile" }]);
    // One admitted compose service proves the adapter path; missing Dockerfile proves no filename-only fallback.
    out = buildInfraFromArtifact(envelope(m), [
      file("docker-compose.yml", "services:\n  api:\n    image: node:20\n"),
    ]);
    // Missing-only case still yields no invented services.
    missingOnly = buildInfraFromArtifact(envelope(manifest([{ path: "Dockerfile" }])), []);
  } finally {
    for (const name of names) (fs as any)[name] = originals.get(name);
    syncBuiltinESMExports();
    process.env.PATH = oldPath;
  }
  try {
    assert.ok(out);
    assert.deepEqual(
      out.services.map((s) => s.id),
      ["compose:api"],
    );
    assert.deepEqual(out.links, []);
    assert.deepEqual(out.coverage.missingEligibleFiles, ["Dockerfile"]);
    assert.deepEqual(out.coverage.admittedFiles, 1);
    assert.equal(out.services[0]?.evidence, "docker-compose.yml");
    assert.ok(missingOnly);
    assert.deepEqual(missingOnly.services, []);
    assert.deepEqual(missingOnly.coverage.missingEligibleFiles, ["Dockerfile"]);
    assert.equal(fs.existsSync(log), false);
    assert.equal(fsCalls, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed/hostile config fails safely or yields no false facts; output stays bounded", () => {
  // Hostile YAML shape that crashed old detector is now safe and yields no services.
  const m = manifest([{ path: "docker-compose.yml" }, { path: "render.yaml" }]);
  const files = [
    file("docker-compose.yml", "services: { web: null }\n"),
    file("render.yaml", "services: {oops: true}\n"),
  ];
  const out = buildInfraFromArtifact(envelope(m), files);
  assert.deepEqual(out.services, []);
  assert.ok(out.coverage.admittedConfigWithoutEvidence.includes("docker-compose.yml"));
  assert.ok(out.coverage.notes.some((n) => n.includes("produced no evidence")));
});

test("redacted/partial/unsupported config remains honest", () => {
  const m = manifest(
    [
      { path: "docker-compose.yml" },
      { path: "apps/api/package.json" },
      { path: ".github/workflows/ci.yml" },
    ],
    { omissions: [{ path: ".env", reason: "sensitive_name" }] },
  );
  // Compose has only an unknown service with no image/build/ports/deps; workflow has no deploy steps.
  const files = [
    file("docker-compose.yml", "services:\n  mystery:\n    restart: always\n"),
    file(
      "apps/api/package.json",
      JSON.stringify({ name: "api", dependencies: { leftpad: "1.0.0" } }),
    ),
    file(
      ".github/workflows/ci.yml",
      "name: CI\non: [push]\njobs:\n  test:\n    steps:\n      - run: pnpm test\n",
    ),
  ];
  const out = buildInfraFromArtifact(envelope(m), files);
  // mystery is detected as a container (name doesn't indicate worker) - this is a static fact from config.
  const mystery = out.services.find((s) => s.id === "compose:mystery");
  assert.equal(mystery?.kind, "container");
  assert.equal(mystery?.evidence, "docker-compose.yml");
  // No third-party dep invented for unknown package.
  assert.ok(!out.services.some((s) => s.id.startsWith("dep:")));
  // CI workflow exists but no deploy links.
  assert.ok(out.services.some((s) => s.id === "ci:ci.yml"));
  assert.deepEqual(
    out.links.filter((l) => l.kind === "deploys"),
    [],
  );
  // Omission and no-evidence notes present.
  assert.ok(out.coverage.notes.some((n) => n.includes("omitted")));
  // workflow produced evidence (the pipeline service itself) but package.json did not produce service; package.json is still a supported config admitted.
  assert.ok(out.coverage.admittedConfigFiles.includes("apps/api/package.json"));
  assert.ok(out.coverage.admittedConfigWithoutEvidence.includes("apps/api/package.json"));
});

test("colliding service names across sources/revisions remain independently scoped", () => {
  const m = manifest([{ path: "docker-compose.yml" }]);
  const f = [file("docker-compose.yml", "services:\n  api:\n    image: node:20\n")];
  const a = buildInfraFromArtifact(
    envelope(m, {
      revision_id: "33333333-3333-4333-8333-333333333333",
      revision_digest: `sha256:${"a".repeat(64)}`,
    }),
    f,
  );
  const b = buildInfraFromArtifact(
    {
      ...envelope(m, {
        revision_id: "44444444-4444-4444-8444-444444444444",
        revision_digest: `sha256:${"b".repeat(64)}`,
      }),
      project_id: "55555555-5555-4555-8555-555555555555",
    },
    [
      file("docker-compose.yml", "services:\n  api:\n    image: python:3\n", {
        revision_id: "44444444-4444-4444-8444-444444444444",
        revision_digest: `sha256:${"b".repeat(64)}`,
        project_id: "55555555-5555-4555-8555-555555555555",
      }),
    ],
  );
  assert.equal(a.services[0]?.id, "compose:api");
  assert.equal(b.services[0]?.id, "compose:api");
  assert.notEqual(a.source.projectId, b.source.projectId);
  assert.notEqual(a.source.revisionDigest, b.source.revisionDigest);
  // No shared mutation.
  a.services[0]!.name = "mutated";
  assert.equal(b.services[0]?.name, "api");
});

test("manifest identity mismatch, bad revision/path/hash/redaction, and caps are rejected", () => {
  const m = manifest([{ path: "docker-compose.yml" }]);
  const f = file("docker-compose.yml", "services:\n  api:\n    image: node:20\n");

  assert.throws(
    () => buildInfraFromArtifact({ ...envelope(m), project_id: "bad" }, [f]),
    /Invalid project_id/,
  );
  assert.throws(
    () => buildInfraFromArtifact(envelope(m, { revision_id: "bad" }), [f]),
    /Invalid revision_id/,
  );
  assert.throws(
    () => buildInfraFromArtifact(envelope(m, { revision_digest: "nope" }), [f]),
    /Invalid revision_digest/,
  );
  assert.throws(
    () =>
      buildInfraFromArtifact(envelope(m), [
        { ...f, source_id: "99999999-9999-4999-8999-999999999999" },
      ]),
    /identity mismatch/,
  );
  assert.throws(
    () => buildInfraFromArtifact(envelope(m), [{ ...f, revision_id: RID.slice(0, -1) + "0" }]),
    /revision mismatch/,
  );
  assert.throws(
    () => buildInfraFromArtifact(envelope(m), [{ ...f, path: "../evil.yml" }]),
    /Invalid file path/,
  );
  assert.throws(
    () => buildInfraFromArtifact(envelope(m), [{ ...f, content_text: "x", size_bytes: 1 }]),
    /File hash mismatch/,
  );
  assert.throws(
    () => buildInfraFromArtifact(envelope(m), [{ ...f, client_content_sha256: "0".repeat(64) }]),
    /File hash mismatch/,
  );
  assert.throws(
    () => buildInfraFromArtifact(envelope(m), [{ ...f, redaction_applied: true }]),
    /File hash mismatch/,
  );
  assert.throws(
    () =>
      buildInfraFromArtifact(envelope(m), [
        {
          ...f,
          redaction_applied: true,
          client_content_sha256: "f".repeat(64),
          stored_sha256: "e".repeat(64),
          content_text: "services: {}",
          size_bytes: 12,
        },
      ]),
    /File hash mismatch/,
  );

  // path not eligible in manifest
  assert.throws(
    () => buildInfraFromArtifact(envelope(m), [file("other.yml", "services: {}")]),
    /not eligible/,
  );

  // too many files
  const many = Array.from({ length: 33 }, (_, i) => ({ path: `f${i}.tf` }));
  const m2 = manifest(many);
  const manyFiles = many.map((x) =>
    file(x.path, `resource "aws_s3_bucket" "b${x.path.replace(/\W/g, "")}" {}`),
  );
  assert.throws(() => buildInfraFromArtifact(envelope(m2), manyFiles), /Too many file envelopes/);

  // file too big
  const big = "x".repeat(512 * 1024 + 1);
  const bigManifest = manifest([{ path: "big.tf", size: 512 * 1024 }]);
  const bigEnv = file("big.tf", "ok");
  assert.throws(
    () =>
      buildInfraFromArtifact(envelope(bigManifest), [
        {
          ...bigEnv,
          content_text: big,
          size_bytes: Buffer.byteLength(big, "utf8"),
          client_content_sha256: "0".repeat(64),
          stored_sha256: "0".repeat(64),
        },
      ]),
    /exceeds limit/,
  );
});

test("detector safety: null/hostile compose defs do not throw (concrete reproduced case)", () => {
  // Reproduced before fix: services: {web: null} threw "Cannot read properties of null (reading 'image')".
  const out = detectInfra({
    list: ["docker-compose.yml"],
    read: () => "services:\n  web: null\n  ok:\n    image: redis:7\n",
  });
  assert.deepEqual(
    out.services.map((s) => s.id),
    ["compose:ok"],
  );
});

test("compose service named __proto__ is kept (no prototype-keyed map)", () => {
  const out = detectInfra({
    list: ["compose.yml"],
    read: () => "services:\n  __proto__:\n    image: postgres:16\n",
  });
  assert.equal(out.services.length, 1);
  assert.equal(out.services[0]?.id, "compose:__proto__");
  assert.equal(out.services[0]?.name, "__proto__");
});

test("evidence references only admitted files (package dep evidence keeps file path)", () => {
  const m = manifest([{ path: "package.json" }]);
  const out = buildInfraFromArtifact(envelope(m), [
    file("package.json", JSON.stringify({ name: "x", dependencies: { pg: "^8" } })),
  ]);
  assert.equal(out.services.length, 1);
  assert.equal(out.services[0]?.evidence, "package.json → pg");
  assert.deepEqual(out.coverage.evidenceFiles, ["package.json"]);
});

test("same-named compose services from different admitted config files do not merge evidence", () => {
  const m = manifest([{ path: "a/docker-compose.yml" }, { path: "b/docker-compose.yml" }]);
  const out = buildInfraFromArtifact(envelope(m), [
    file("a/docker-compose.yml", "services:\n  web:\n    image: node:20\n"),
    file("b/docker-compose.yml", "services:\n  web:\n    image: python:3\n"),
  ]);
  assert.equal(out.services.length, 2);
  assert.deepEqual(out.services.map((s) => s.evidence).sort(), [
    "a/docker-compose.yml",
    "b/docker-compose.yml",
  ]);
  assert.deepEqual(out.services.map((s) => s.id).sort(), [
    "compose:a/docker-compose.yml::web",
    "compose:b/docker-compose.yml::web",
  ]);
});

test("same-dir compose variants do not merge and ambiguous depends_on stays local", () => {
  const m = manifest([
    { path: "a/compose.yml" },
    { path: "a/compose.dev.yml" },
    { path: "a/compose.prod.yml" },
    { path: "b/compose.yml" },
  ]);
  const files = [
    file("a/compose.yml", "services:\n  db:\n    image: postgres:16\n"),
    file("a/compose.dev.yml", "services:\n  db:\n    image: postgres:16\n"),
    file("a/compose.prod.yml", "services:\n  db:\n    image: postgres:16\n"),
    file("b/compose.yml", "services:\n  web:\n    image: node:20\n    depends_on: [db]\n"),
  ];
  const out = buildInfraFromArtifact(envelope(m), files);
  const dbs = out.services.filter((s) => s.name === "db");
  assert.equal(dbs.length, 3);
  assert.deepEqual(dbs.map((s) => s.evidence).sort(), [
    "a/compose.dev.yml",
    "a/compose.prod.yml",
    "a/compose.yml",
  ]);
  // No cross-config depends_on invented when local target is absent.
  assert.deepEqual(out.links, []);
});

test("duplicate compose names disambiguate by full config path and local deps stay in-file (reorder invariant)", () => {
  const mk = (paths: string[]) => manifest(paths.map((path) => ({ path })));
  const defs = {
    "a/compose.yml":
      "services:\n  web:\n    image: node:20\n    depends_on: [db]\n  db:\n    image: postgres:16\n",
    "b/compose.yml":
      "services:\n  web:\n    image: python:3\n    depends_on: [db]\n  db:\n    image: mysql:8\n",
  } as Record<string, string>;
  const run = (paths: string[]) =>
    buildInfraFromArtifact(
      envelope(mk(paths)),
      paths.map((p) => file(p, defs[p])),
    );
  const a = run(["a/compose.yml", "b/compose.yml"]);
  const b = run(["b/compose.yml", "a/compose.yml"]);
  const norm = (o: ReturnType<typeof buildInfraFromArtifact>) => ({
    services: o.services
      .map((s) => ({ id: s.id, name: s.name, evidence: s.evidence, kind: s.kind }))
      .sort((x, y) => x.id.localeCompare(y.id)),
    links: o.links
      .map((l) => ({ ...l }))
      .sort((x, y) => (x.from + x.to).localeCompare(y.from + y.to)),
  });
  assert.deepEqual(norm(a), norm(b));
  const ids = new Set(a.services.map((s) => s.id));
  assert.ok(ids.has("compose:a/compose.yml::web"));
  assert.ok(ids.has("compose:a/compose.yml::db"));
  assert.ok(ids.has("compose:b/compose.yml::web"));
  assert.ok(ids.has("compose:b/compose.yml::db"));
  assert.ok(
    a.links.some(
      (l) => l.from === "compose:a/compose.yml::web" && l.to === "compose:a/compose.yml::db",
    ),
  );
  assert.ok(
    a.links.some(
      (l) => l.from === "compose:b/compose.yml::web" && l.to === "compose:b/compose.yml::db",
    ),
  );
  assert.ok(
    !a.links.some(
      (l) => l.from === "compose:a/compose.yml::web" && l.to === "compose:b/compose.yml::db",
    ),
  );
});

test("malformed nested build/rootDir values do not crash and keep valid facts", () => {
  const compose = detectInfra({
    list: ["docker-compose.yml"],
    read: () =>
      'services:\n  api:\n    build: {context: 42}\n    ports: ["3000:3000"]\n  ok:\n    image: redis:7\n',
  });
  assert.deepEqual(compose.services.map((s) => s.id).sort(), ["compose:api", "compose:ok"]);
  assert.equal(compose.services.find((s) => s.id === "compose:api")?.sourceDir, null);
  assert.deepEqual(compose.services.find((s) => s.id === "compose:api")?.ports, ["3000:3000"]);

  const render = detectInfra({
    list: ["render.yaml"],
    read: () =>
      "services:\n  - name: api\n    type: web\n    rootDir: 42\n  - name: worker\n    type: worker\n    rootDir: apps/worker\n",
  });
  assert.equal(render.services.find((s) => s.name === "api")?.sourceDir, null);
  assert.equal(render.services.find((s) => s.name === "worker")?.sourceDir, "apps/worker");

  // Same shapes through artifact boundary.
  const m = manifest([{ path: "docker-compose.yml" }, { path: "render.yaml" }]);
  const out = buildInfraFromArtifact(envelope(m), [
    file(
      "docker-compose.yml",
      "services:\n  api:\n    build: {context: 42}\n  ok:\n    image: redis:7\n",
    ),
    file("render.yaml", "services:\n  - name: api\n    type: web\n    rootDir: 42\n"),
  ]);
  assert.ok(out.services.some((s) => s.id === "compose:ok"));
  assert.ok(out.services.some((s) => s.id === "render:api" && s.sourceDir === null));
});

test("evidence path resolution handles admitted filenames containing the dependency delimiter", () => {
  const path = "config → prod/package.json";
  const m = manifest([{ path }]);
  const out = buildInfraFromArtifact(envelope(m), [
    file(path, JSON.stringify({ name: "x", dependencies: { pg: "^8" } })),
  ]);
  assert.equal(out.services.length, 1);
  assert.equal(out.services[0]?.evidence, `${path} → pg`);
  assert.deepEqual(out.coverage.evidenceFiles, [path]);
});
