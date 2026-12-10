import assert from "node:assert/strict";
import test from "node:test";
import {
  graphCoverageSummary,
  graphRequestBody,
  MAX_GRAPH_PATHS,
  parseHostedGraphResponse,
  pruneGraphSelection,
  sameGraphIdentity,
  toggleGraphPath,
} from "../web/src/class/hosted-code-graph.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"a".repeat(64)}`;
const ID = { project_id: PID, source_id: SID, revision_id: RID, revision_digest: DIGEST };

function graph() {
  return {
    commit: "a".repeat(40),
    generatedAt: "2026-12-08T00:00:00.000Z",
    stack: { frameworks: [], packages: [] },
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
      { from: "src/b.ts", to: "src/a.ts", kind: "import" },
    ],
    routes: [
      {
        id: "route:get:/hello:src/a.ts:1",
        method: "GET",
        path: "/hello",
        file: "src/a.ts",
        line: 1,
        framework: "hono",
      },
    ],
    tables: [
      {
        id: "table:src/a.ts:users",
        name: "users",
        file: "src/a.ts",
        line: 1,
        source: "sql",
        columns: [{ name: "id", type: "text", pk: true }],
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
  const got = parseHostedGraphResponse(graph(), ID);
  assert.ok(got);
  assert.equal(got.source.revisionId, RID);
  assert.equal(got.coverage.eligibleTextFiles, 2);
  assert.equal(got.routes?.length, 1);
});

test("parseHostedGraphResponse rejects wrong identity or mismatched source scope", () => {
  assert.equal(parseHostedGraphResponse(graph(), { ...ID, project_id: SID }), null);
  assert.equal(
    parseHostedGraphResponse(graph(), {
      ...ID,
      revision_id: "44444444-4444-4444-8444-444444444444",
    }),
    null,
  );
  const bad = graph();
  bad.source.sourceId = "99999999-9999-4999-8999-999999999999";
  assert.equal(parseHostedGraphResponse(bad, ID), null);
  const badDigest = graph();
  badDigest.source.revisionDigest = `sha256:${"b".repeat(64)}`;
  assert.equal(parseHostedGraphResponse(badDigest, ID), null);
});

test("parseHostedGraphResponse rejects malformed or dangling structures", () => {
  assert.equal(parseHostedGraphResponse(null, ID), null);
  assert.equal(parseHostedGraphResponse({ ...graph(), edges: {} }, ID), null);
  const dangling = graph();
  dangling.edges = [{ from: "src/b.ts#run", to: "missing", kind: "call", certainty: "resolved" }];
  assert.equal(parseHostedGraphResponse(dangling, ID), null);
  const badPath = graph();
  badPath.files = [{ path: "../x.ts", language: "TS", lines: 1 }];
  assert.equal(parseHostedGraphResponse(badPath, ID), null);
  const badCoverage = graph();
  (badCoverage.coverage as Record<string, unknown>).missingEligibleFiles = ["../x.ts"];
  assert.equal(parseHostedGraphResponse(badCoverage, ID), null);
  const notObj = graph();
  (notObj as Record<string, unknown>).source = "nope";
  assert.equal(parseHostedGraphResponse(notObj, ID), null);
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
  assert.match(msg, /6\/8 eligible text files included/);
  assert.match(msg, /2 missing file body/);
  assert.match(msg, /1 skipped by analysis/);
  assert.match(msg, /1 unsupported for graph analysis/);
  assert.match(msg, /2 manifest omissions/);
});
