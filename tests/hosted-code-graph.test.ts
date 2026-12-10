import assert from "node:assert/strict";
import test from "node:test";
import {
  graphCoverageSummary,
  graphRequestBody,
  MAX_GRAPH_PATHS,
  parseHostedGraphResponse,
  pruneGraphSelection,
  readBoundedResponseText,
  sameGraphIdentity,
  toggleGraphPath,
} from "../web/src/class/hosted-code-graph.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"a".repeat(64)}`;
const ID = { project_id: PID, source_id: SID, revision_id: RID, revision_digest: DIGEST };
const ALLOWED = ["src/a.ts", "src/b.ts"];

function graph() {
  return {
    commit: "a".repeat(40),
    generatedAt: "2026-12-08T00:00:00.000Z",
    stack: {
      frameworks: [{ name: "Hono", version: "4.0.0", package: "(root)", evidence: "package.json" }],
      packages: [],
    },
    files: [
      { path: "src/a.ts", language: "TypeScript", lines: 1 },
      { path: "src/b.ts", language: "TypeScript", lines: 2 },
    ],
    symbols: [
      {
        id: "src/a.ts#hello",
        file: "src/a.ts",
        name: "hello",
        qualifiedName: "hello",
        kind: "function",
        startLine: 1,
        endLine: 1,
        exported: true,
      },
      {
        id: "src/b.ts#run",
        file: "src/b.ts",
        name: "run",
        qualifiedName: "run",
        kind: "function",
        startLine: 2,
        endLine: 2,
        exported: true,
      },
    ],
    edges: [
      { from: "src/b.ts#run", to: "src/a.ts#hello", kind: "call", certainty: "resolved" },
      { from: "src/b.ts", to: "src/a.ts", kind: "import", certainty: "resolved" },
      {
        from: "route:GET:/hello:src/a.ts:1",
        to: "src/a.ts#hello",
        kind: "route",
        certainty: "resolved",
        file: "src/a.ts",
        line: 1,
      },
    ],
    routes: [
      {
        id: "route:GET:/hello:src/a.ts:1",
        method: "GET",
        path: "/hello",
        file: "src/a.ts",
        line: 1,
        framework: "hono",
        handler: "hello",
      },
    ],
    tables: [
      {
        id: "table:src/a.ts:users",
        name: "users",
        file: "src/a.ts",
        line: 1,
        source: "sql",
        columns: [{ name: "id", type: "text", pk: true, references: null }],
      },
    ],
    truncated: false,
    stats: {
      files: 2,
      symbols: 2,
      imports: 1,
      calls: 1,
      possibleCalls: 0,
      parsed: 2,
      cached: 0,
      skipped: 0,
      ms: 1,
    },
    source: {
      kind: "project-context-artifact",
      projectId: PID,
      sourceId: SID,
      revisionId: RID,
      revisionDigest: DIGEST,
      headCommit: "a".repeat(40),
    },
    coverage: {
      manifestFiles: 3,
      omissions: 1,
      eligibleTextFiles: 2,
      admittedFiles: 2,
      missingEligibleFiles: [],
      skippedFiles: 0,
      unsupportedFiles: [],
      unavailableReason: null,
    },
  };
}

test("parseHostedGraphResponse accepts a scoped graph response", () => {
  const got = parseHostedGraphResponse(graph(), ID, ALLOWED);
  assert.ok(got);
  assert.equal(got.source.revisionId, RID);
  assert.equal(got.coverage.eligibleTextFiles, 2);
  assert.equal(got.routes?.length, 1);
});

test("parseHostedGraphResponse rejects wrong identity or mismatched source scope", () => {
  assert.equal(parseHostedGraphResponse(graph(), { ...ID, project_id: SID }, ALLOWED), null);
  assert.equal(
    parseHostedGraphResponse(
      graph(),
      {
        ...ID,
        revision_id: "44444444-4444-4444-8444-444444444444",
      },
      ALLOWED,
    ),
    null,
  );
  const bad = graph();
  bad.source.sourceId = "99999999-9999-4999-8999-999999999999";
  assert.equal(parseHostedGraphResponse(bad, ID, ALLOWED), null);
  const badDigest = graph();
  badDigest.source.revisionDigest = `sha256:${"b".repeat(64)}`;
  assert.equal(parseHostedGraphResponse(badDigest, ID, ALLOWED), null);
});

test("parseHostedGraphResponse rejects malformed or dangling structures", () => {
  assert.equal(parseHostedGraphResponse(null, ID, ALLOWED), null);
  assert.equal(parseHostedGraphResponse({ ...graph(), edges: {} }, ID, ALLOWED), null);
  const dangling = graph();
  dangling.edges = [{ from: "src/b.ts#run", to: "missing", kind: "call", certainty: "resolved" }];
  assert.equal(parseHostedGraphResponse(dangling, ID, ALLOWED), null);
  const badPath = graph();
  badPath.files = [{ path: "../x.ts", language: "TS", lines: 1 }];
  assert.equal(parseHostedGraphResponse(badPath, ID, ALLOWED), null);
  const badCoverage = graph();
  (badCoverage.coverage as Record<string, unknown>).missingEligibleFiles = ["../x.ts"];
  assert.equal(parseHostedGraphResponse(badCoverage, ID, ALLOWED), null);
  const notObj = graph();
  (notObj as Record<string, unknown>).source = "nope";
  assert.equal(parseHostedGraphResponse(notObj, ID, ALLOWED), null);
});

test("toggleGraphPath respects eligible set and max selection", () => {
  const eligible = new Set(["a.ts", "b.ts", "c.ts"]);
  assert.deepEqual(toggleGraphPath([], "a.ts", eligible), ["a.ts"]);
  assert.deepEqual(toggleGraphPath(["a.ts"], "a.ts", eligible), []);
  assert.deepEqual(toggleGraphPath(["a.ts"], "../x.ts", eligible), ["a.ts"]);
  assert.deepEqual(toggleGraphPath(["a.ts"], "z.ts", eligible), ["a.ts"]);

  const many = Array.from(
    { length: MAX_GRAPH_PATHS },
    (_, i) => `f${String(i).padStart(2, "0")}.ts`,
  );
  const eligibleMany = new Set([...many, "extra.ts"]);
  assert.deepEqual(toggleGraphPath(many, "extra.ts", eligibleMany), many);
});

test("pruneGraphSelection drops ineligible/duplicate paths and caps", () => {
  const eligible = new Set(["b.ts", "a.ts"]);
  assert.deepEqual(pruneGraphSelection(["b.ts", "z.ts", "a.ts", "a.ts"], eligible), [
    "a.ts",
    "b.ts",
  ]);
  const many = Array.from(
    { length: MAX_GRAPH_PATHS + 5 },
    (_, i) => `f${String(i).padStart(2, "0")}.ts`,
  );
  const eligibleMany = new Set(many);
  assert.equal(pruneGraphSelection(many, eligibleMany).length, MAX_GRAPH_PATHS);
});

test("graphRequestBody validates bounded request identity and paths", () => {
  assert.deepEqual(
    graphRequestBody({ project_id: PID, source_id: SID, revision_id: RID, paths: ["src/a.ts"] }),
    { project_id: PID, source_id: SID, revision_id: RID, paths: ["src/a.ts"] },
  );
  assert.equal(
    graphRequestBody({ project_id: PID, source_id: SID, revision_id: RID, paths: [] }),
    null,
  );
  assert.equal(
    graphRequestBody({ project_id: PID, source_id: SID, revision_id: RID, paths: ["../bad.ts"] }),
    null,
  );
  assert.equal(
    graphRequestBody({ project_id: "bad", source_id: SID, revision_id: RID, paths: ["a.ts"] }),
    null,
  );
});

test("sameGraphIdentity compares full scoped identity", () => {
  assert.equal(sameGraphIdentity(ID, { ...ID }), true);
  assert.equal(
    sameGraphIdentity(ID, { ...ID, revision_digest: `sha256:${"b".repeat(64)}` }),
    false,
  );
  assert.equal(sameGraphIdentity(null, ID), false);
});

test("parseHostedGraphResponse accepts real engine output (route/call/import/framework/schema roundtrip)", async () => {
  const { buildCodeGraphFromArtifact } = await import("../server/codegraph/build.ts");
  const { createHash } = await import("node:crypto");
  const contents: Record<string, string> = {
    "package.json": '{"dependencies":{"hono":"4.0.0"}}',
    "src/app.ts":
      'import { Hono } from "hono";\nimport { getUser } from "./db";\nconst app = new Hono();\napp.get("/users/:id", async (c) => c.json(await getUser(c.req.param("id"))));\nexport default app;\n',
    "src/db.ts":
      'import { users } from "./schema";\nexport async function getUser(id: string) { return { id, table: users }; }\n',
    "src/schema.ts": 'export const users = { id: "id", name: "name" };\n',
    "schema.sql": "CREATE TABLE users (id text primary key, name text not null);\n",
  };
  const manifest = {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: null,
    worktree_state: "clean",
    files: Object.keys(contents)
      .sort()
      .map((p) => ({
        path: p,
        kind: "tracked",
        blob_sha: null,
        size_bytes: Buffer.byteLength(contents[p]),
        text: true,
        old_path: null,
      })),
    omissions: [],
  };
  const digest = `sha256:${"b".repeat(64)}`;
  const graph = await buildCodeGraphFromArtifact({
    manifest: {
      project_id: PID,
      source_id: SID,
      revision: { revision_id: RID, revision_digest: digest },
      manifest,
    } as never,
    files: Object.entries(contents).map(([p, text]) => {
      const h = createHash("sha256").update(text).digest("hex");
      return {
        project_id: PID,
        source_id: SID,
        revision_id: RID,
        revision_digest: digest,
        path: p,
        content_text: text,
        stored_sha256: h,
        client_content_sha256: h,
        redaction_applied: false,
        size_bytes: Buffer.byteLength(text),
      };
    }) as never,
    grammarDir: "node_modules/@vscode/tree-sitter-wasm/wasm",
    runtimeWasm: "node_modules/web-tree-sitter/web-tree-sitter.wasm",
  });
  const parsed = parseHostedGraphResponse(
    graph,
    { ...ID, revision_digest: digest },
    Object.keys(contents).sort(),
  );
  assert.ok(parsed, "real engine graph should be accepted by browser parser");
  assert.ok((parsed.stack.frameworks as Array<{ name: string }>).some((f) => f.name === "Hono"));
  assert.ok(parsed.routes?.some((r) => r.path === "/users/:id"));
  assert.ok(parsed.edges.some((e) => e.kind === "route" && e.certainty === "resolved"));
  assert.ok(parsed.edges.some((e) => e.kind === "call"));
  assert.ok(parsed.edges.some((e) => e.kind === "import"));
});

test("parseHostedGraphResponse rejects contradictory coverage counts/paths", () => {
  const badCounts = graph();
  badCounts.coverage.admittedFiles = 1; // does not match eligible - missing
  assert.equal(parseHostedGraphResponse(badCounts, ID, ALLOWED), null);

  const badMissing = graph();
  (badMissing.coverage.missingEligibleFiles as string[]) = ["src/missing.ts"];
  badMissing.coverage.eligibleTextFiles = 2; // should be 3
  assert.equal(parseHostedGraphResponse(badMissing, ID, ALLOWED), null);

  const dupMissing = graph();
  (dupMissing.coverage.missingEligibleFiles as string[]) = ["src/missing.ts", "src/missing.ts"];
  dupMissing.coverage.eligibleTextFiles = 4;
  assert.equal(parseHostedGraphResponse(dupMissing, ID, ALLOWED), null);

  const missingAlsoAdmitted = graph();
  (missingAlsoAdmitted.coverage.missingEligibleFiles as string[]) = ["src/a.ts"];
  missingAlsoAdmitted.coverage.eligibleTextFiles = 3;
  assert.equal(parseHostedGraphResponse(missingAlsoAdmitted, ID, ALLOWED), null);

  const badUnsupported = graph();
  (badUnsupported.coverage.unsupportedFiles as string[]) = ["src/not-selected.ts"];
  assert.equal(parseHostedGraphResponse(badUnsupported, ID, ALLOWED), null);

  const unsupportedNotInGraph = graph();
  (unsupportedNotInGraph.coverage as any).unsupportedFiles = ["src/missing.ts"];
  (unsupportedNotInGraph.coverage as any).missingEligibleFiles = ["src/missing.ts"];
  (unsupportedNotInGraph.coverage as any).eligibleTextFiles = 3;
  assert.equal(parseHostedGraphResponse(unsupportedNotInGraph, ID, ALLOWED), null);

  const skippedTooHigh = graph();
  skippedTooHigh.coverage.skippedFiles = 99;
  assert.equal(parseHostedGraphResponse(skippedTooHigh, ID, ALLOWED), null);
});

test("coverage includes unselected missing inventory, omitted paths and unsupported admitted text", () => {
  const partial = graph();
  partial.files = partial.files.filter((f) => f.path === "src/a.ts");
  partial.symbols = partial.symbols.filter((s) => s.file === "src/a.ts");
  partial.edges = [];
  partial.coverage.manifestFiles = 3;
  partial.coverage.omissions = 10;
  partial.coverage.eligibleTextFiles = 3;
  Object.assign(partial.coverage, {
    missingEligibleFiles: ["src/unselected.ts"],
    unsupportedFiles: ["src/b.ts"],
  });
  Object.assign(partial.coverage, { unavailableReason: "partial artifact" });
  assert.ok(parseHostedGraphResponse(partial, ID, ALLOWED));
  Object.assign(partial.coverage, { unsupportedFiles: ["src/a.ts"] });
  assert.equal(parseHostedGraphResponse(partial, ID, ALLOWED), null);
});

test("parseHostedGraphResponse rejects malformed columns/stack/paths outside selected set", () => {
  const badColumns = graph();
  (badColumns.tables[0] as any).columns = [null];
  assert.equal(parseHostedGraphResponse(badColumns, ID, ALLOWED), null);

  const badRef = graph();
  (badRef.tables[0] as any).columns = [
    { name: "id", type: "text", pk: true, references: { table: "x" } },
  ];
  assert.equal(parseHostedGraphResponse(badRef, ID, ALLOWED), null);

  const outside = graph();
  outside.files.push({ path: "secret.ts", language: "TypeScript", lines: 1 } as any);
  (outside.symbols as any).push({
    id: "secret.ts#x",
    file: "secret.ts",
    name: "x",
    qualifiedName: "x",
    kind: "function",
    startLine: 1,
    endLine: 1,
    exported: true,
  });
  assert.equal(parseHostedGraphResponse(outside, ID, ALLOWED), null);

  const badStack = graph();
  (badStack.stack as any).frameworks = ["Hono"];
  assert.equal(parseHostedGraphResponse(badStack, ID, ALLOWED), null);

  const badRouteEdge = graph();
  (badRouteEdge.edges as any).push({
    from: "route:GET:/hello:src/a.ts:1",
    to: "src/a.ts#hello",
    kind: "route",
    certainty: "maybe",
  });
  assert.equal(parseHostedGraphResponse(badRouteEdge, ID, ALLOWED), null);

  const badKind = graph();
  (badKind.symbols[0] as any).kind = "weird";
  assert.equal(parseHostedGraphResponse(badKind, ID, ALLOWED), null);
});

test("readBoundedResponseText rejects oversized multibyte/chunked and stream errors", async () => {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode("a".repeat(10)));
      controller.enqueue(enc.encode("🙂".repeat(400))); // multibyte
      controller.close();
    },
  });
  const res = new Response(body);
  const out = await readBoundedResponseText(res, 40, new AbortController().signal);
  assert.deepEqual(out, { ok: false, reason: "too_large" });

  const errBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("boom"));
    },
  });
  const out2 = await readBoundedResponseText(
    new Response(errBody),
    1024,
    new AbortController().signal,
  );
  assert.deepEqual(out2, { ok: false, reason: "network" });

  const ac = new AbortController();
  const stalled = new ReadableStream<Uint8Array>({
    start() {
      ac.abort();
    },
    pull() {
      return new Promise(() => {});
    },
  });
  const out3 = await readBoundedResponseText(new Response(stalled), 1024, ac.signal);
  assert.deepEqual(out3, { ok: false, reason: "aborted" });
});

test("readBoundedResponseText does not hang when cancel() never settles (oversize + abort)", async () => {
  const enc = new TextEncoder();
  let pulls = 0;
  const neverCancel = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(enc.encode("x".repeat(64)));
    },
    cancel() {
      return new Promise(() => {}); // never settles
    },
  });
  const out = await Promise.race([
    readBoundedResponseText(new Response(neverCancel), 32, new AbortController().signal),
    new Promise<{ ok: false; reason: "network" }>((resolve) =>
      setTimeout(() => resolve({ ok: false, reason: "network" }), 300),
    ),
  ]);
  assert.deepEqual(out, { ok: false, reason: "too_large" });
  assert.ok(pulls >= 1);

  const ac = new AbortController();
  const stalled = new ReadableStream<Uint8Array>({
    start() {
      ac.abort();
    },
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      return new Promise(() => {});
    },
  });
  const out2 = await Promise.race([
    readBoundedResponseText(new Response(stalled), 1024, ac.signal),
    new Promise<{ ok: false; reason: "network" }>((resolve) =>
      setTimeout(() => resolve({ ok: false, reason: "network" }), 300),
    ),
  ]);
  assert.deepEqual(out2, { ok: false, reason: "aborted" });
});

test("graphCoverageSummary reports partial/missing coverage plainly", () => {
  const msg = graphCoverageSummary({
    manifestFiles: 10,
    omissions: 2,
    eligibleTextFiles: 8,
    admittedFiles: 6,
    missingEligibleFiles: ["a.ts", "b.ts"],
    skippedFiles: 1,
    unsupportedFiles: ["a.bin"],
    unavailableReason: "partial artifact: missing or omitted eligible files",
  });
  assert.match(msg, /6 of 8 eligible text files included/);
  assert.match(msg, /2 missing file body/);
  assert.match(msg, /1 skipped by analysis/);
  assert.match(msg, /1 unsupported for graph analysis/);
  assert.match(msg, /2 manifest omissions/);
});
