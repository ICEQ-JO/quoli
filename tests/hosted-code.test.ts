import assert from "node:assert/strict";
import test from "node:test";
import {
  codeRefForFile,
  codeRefForSource,
  filterManifestFiles,
  hasCodeParams,
  hashVerifyLabel,
  isSafeManifestPath,
  missingFileMessage,
  parseFileReadEnvelope,
  parseManifestEnvelope,
  parseManifestFile,
  readCodeRef,
  redactionLabel,
  sameCodeRef,
  sha256Hex,
  utf8ByteLength,
  withCodeRef,
} from "../web/src/class/hosted-code.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const DIGEST = `sha256:${"a".repeat(64)}`;

const manifest = {
  schema_version: 1 as const,
  policy_version: "project-context-manifest-v1" as const,
  root_kind: "git-checkout" as const,
  head_commit: "0123456789abcdef0123456789abcdef01234567",
  worktree_state: "clean" as const,
  files: [
    {
      path: "src/index.ts",
      kind: "tracked" as const,
      blob_sha: "0123456789abcdef0123456789abcdef01234567",
      size_bytes: 12,
      text: true,
      old_path: null,
    },
    {
      path: "src/old.ts",
      kind: "deleted" as const,
      blob_sha: null,
      size_bytes: 0,
      text: false,
      old_path: null,
    },
  ],
  omissions: [{ path: ".env", reason: "sensitive_name" as const }],
};

const revision = {
  revision_id: RID,
  revision_digest: DIGEST,
  status: "inventory_ready",
  client_sequence: 7,
  client_recorded_at: "2026-12-08T00:00:00+00:00",
  received_at: "2026-12-08T00:00:01+00:00",
  file_count: 3,
  admitted_count: 2,
  omission_count: 1,
  total_bytes: 12,
};

const manifestEnvelope = {
  schema_version: 1,
  project_id: PID,
  source_id: SID,
  revision,
  manifest,
};

test("parseManifestEnvelope accepts exact contract", () => {
  const got = parseManifestEnvelope(manifestEnvelope, { project_id: PID, source_id: SID });
  assert.ok(got);
  assert.equal(got.revision?.revision_id, RID);
  assert.equal(got.manifest?.files[0]?.path, "src/index.ts");
});

test("parseManifestEnvelope accepts null latest revision", () => {
  const got = parseManifestEnvelope(
    { schema_version: 1, project_id: PID, source_id: SID, revision: null, manifest: null },
    { project_id: PID, source_id: SID },
  );
  assert.deepEqual(got?.revision, null);
  assert.deepEqual(got?.manifest, null);
});

test("parseManifestEnvelope rejects identity/shape mismatches", () => {
  assert.equal(parseManifestEnvelope(manifestEnvelope, { project_id: SID, source_id: SID }), null);
  assert.equal(parseManifestEnvelope(manifestEnvelope, { project_id: PID, source_id: PID }), null);
  assert.equal(
    parseManifestEnvelope({ ...manifestEnvelope, extra: 1 }, { project_id: PID, source_id: SID }),
    null,
  );
  assert.equal(
    parseManifestEnvelope(
      { ...manifestEnvelope, revision: null },
      { project_id: PID, source_id: SID },
    ),
    null,
  );
  assert.equal(
    parseManifestEnvelope(
      { ...manifestEnvelope, manifest: { ...manifest, files: [] } },
      { project_id: PID, source_id: SID },
    ),
    null,
  );
});

test("parseManifestEnvelope rejects unsafe path/order/count drift", () => {
  const badPath = {
    ...manifest,
    files: [{ ...manifest.files[0], path: "../x.ts" }, manifest.files[1]],
  };
  assert.equal(
    parseManifestEnvelope(
      { ...manifestEnvelope, manifest: badPath },
      { project_id: PID, source_id: SID },
    ),
    null,
  );
  const badOrder = { ...manifest, files: [manifest.files[1], manifest.files[0]] };
  assert.equal(
    parseManifestEnvelope(
      {
        ...manifestEnvelope,
        manifest: badOrder,
        revision: { ...revision, admitted_count: 2, file_count: 3 },
      },
      { project_id: PID, source_id: SID },
    ),
    null,
  );
});

test("parseManifestFile enforces deleted/text invariants", () => {
  assert.equal(parseManifestFile({ ...manifest.files[1], text: true }), null);
  assert.equal(parseManifestFile({ ...manifest.files[0], kind: "renamed", old_path: null }), null);
  assert.ok(parseManifestFile({ ...manifest.files[0], kind: "renamed", old_path: "src/prev.ts" }));
});

test("parseFileReadEnvelope accepts exact stored-text contract", () => {
  const env = {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    revision_id: RID,
    revision_digest: DIGEST,
    path: "src/index.ts",
    client_content_sha256: "b".repeat(64),
    stored_sha256: "c".repeat(64),
    redaction_applied: true,
    size_bytes: 5,
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: "hello",
  };
  const got = parseFileReadEnvelope(env, {
    project_id: PID,
    source_id: SID,
    revision_id: RID,
    path: "src/index.ts",
  });
  assert.equal(got?.content_text, "hello");
});

test("parseFileReadEnvelope rejects binding/size/hash drift", () => {
  const env = {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    revision_id: RID,
    revision_digest: DIGEST,
    path: "src/index.ts",
    client_content_sha256: "b".repeat(64),
    stored_sha256: "c".repeat(64),
    redaction_applied: false,
    size_bytes: 5,
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: "hello",
  };
  const ctx = { project_id: PID, source_id: SID, revision_id: RID, path: "src/index.ts" };
  assert.equal(parseFileReadEnvelope({ ...env, path: "other.ts" }, ctx), null);
  assert.equal(parseFileReadEnvelope(env, { ...ctx, project_id: RID }), null);
  assert.equal(parseFileReadEnvelope({ ...env, size_bytes: 6 }, ctx), null);
  assert.equal(parseFileReadEnvelope({ ...env, stored_sha256: "nope" }, ctx), null);
  assert.equal(parseFileReadEnvelope({ ...env, content_text: 7 as unknown as string }, ctx), null);
});

test("path and url refs are strict and namespaced", () => {
  assert.equal(isSafeManifestPath("src/a b.ts"), true);
  assert.equal(isSafeManifestPath("../a.ts"), false);
  assert.equal(isSafeManifestPath("/a.ts"), false);
  assert.equal(isSafeManifestPath("a\\b.ts"), false);
  assert.equal(isSafeManifestPath(".env"), true);

  const base = new URL(
    "https://example.test/app?project=p1&source=s1&agent=codex&session=same&tab=activity",
  );
  const ref = codeRefForFile(SID, RID, "src/index.ts");
  const next = withCodeRef(base, ref);
  assert.equal(next.searchParams.get("source"), "s1");
  assert.equal(next.searchParams.get("agent"), "codex");
  assert.equal(next.searchParams.get("session"), "same");
  assert.equal(next.searchParams.get("code_source"), SID);
  assert.equal(next.searchParams.get("code_revision"), RID);
  assert.equal(next.searchParams.get("code_path"), "src/index.ts");
  assert.deepEqual(readCodeRef(next.search), ref);

  assert.equal(readCodeRef("?code_source=not-a-uuid"), null);
  assert.equal(readCodeRef(`?code_source=${SID}&code_path=src/index.ts`), null);
  assert.equal(readCodeRef(`?code_source=${SID}&code_revision=${RID}&code_path=../x`), null);
  assert.equal(hasCodeParams("?tab=activity"), false);
  assert.equal(hasCodeParams("?code_source=x"), true);
});

test("code ref helpers keep identity stable", () => {
  assert.equal(
    sameCodeRef(codeRefForSource(SID), { source_id: SID, revision_id: null, path: null }),
    true,
  );
  assert.equal(
    sameCodeRef(codeRefForFile(SID, RID, "a.ts"), codeRefForFile(SID, RID, "b.ts")),
    false,
  );
});

test("filterManifestFiles is case-insensitive and non-mutating", () => {
  const files = [manifest.files[0], { ...manifest.files[0], path: "README.md" }];
  assert.deepEqual(
    filterManifestFiles(files, "read").map((f) => f.path),
    ["README.md"],
  );
  assert.equal(filterManifestFiles(files, "").length, 2);
});

test("hash/byte/redaction helpers are truthful", async () => {
  assert.equal(utf8ByteLength("héllo"), 6);
  const digest = await sha256Hex("hello");
  assert.match(digest ?? "", /^[0-9a-f]{64}$/);
  assert.match(redactionLabel(true), /Server redaction changed/);
  assert.match(redactionLabel(false), /not proof/);
  assert.equal(
    hashVerifyLabel({ computed: "abc", stored: "abc", client: "abc", redactionApplied: false })
      .tone,
    "ok",
  );
  assert.equal(
    hashVerifyLabel({ computed: "abc", stored: "def", client: "def", redactionApplied: false })
      .tone,
    "warn",
  );
  assert.match(
    hashVerifyLabel({ computed: "abc", stored: "abc", client: "def", redactionApplied: true }).text,
    /Client hash differs/,
  );
  assert.equal(missingFileMessage({ code: "P0002", message: "file not found" }), true);
  assert.equal(missingFileMessage({ message: "nope" }), false);
});

test("parseManifestEnvelope binds requested revision and totals", () => {
  const got = parseManifestEnvelope(manifestEnvelope, {
    project_id: PID,
    source_id: SID,
    revision_id: RID,
  });
  assert.ok(got);
  assert.equal(
    parseManifestEnvelope(manifestEnvelope, {
      project_id: PID,
      source_id: SID,
      revision_id: "33333333-3333-4333-8333-333333333334",
    }),
    null,
  );
  assert.equal(
    parseManifestEnvelope(
      { ...manifestEnvelope, revision: { ...revision, total_bytes: 999 } },
      { project_id: PID, source_id: SID, revision_id: RID },
    ),
    null,
  );
});

test("parseFileReadEnvelope rejects wrong digest/redaction/hash/text", () => {
  const env = {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    revision_id: RID,
    revision_digest: DIGEST,
    path: "src/index.ts",
    client_content_sha256: "b".repeat(64),
    stored_sha256: "b".repeat(64),
    redaction_applied: false,
    size_bytes: 5,
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: "hello",
  };
  const ctx = { project_id: PID, source_id: SID, revision_id: RID, path: "src/index.ts" };
  assert.equal(
    parseFileReadEnvelope(env, { ...ctx, revision_digest: `sha256:${"f".repeat(64)}` }),
    null,
  );
  assert.equal(
    parseFileReadEnvelope(
      { ...env, client_content_sha256: "c".repeat(64), redaction_applied: false },
      ctx,
    ),
    null,
  );
  assert.equal(parseFileReadEnvelope({ ...env, content_text: "he\0lo" }, ctx), null);
  assert.equal(
    parseFileReadEnvelope({ ...env, content_text: "he\uD800lo", size_bytes: 6 }, ctx),
    null,
  );
});

test("manifest paths use codepoint length and UTF-8 ordering; timestamps accept +00", () => {
  const long = "a".repeat(256) + "😀".repeat(256) + ".ts"; // 515 codepoints
  assert.equal(isSafeManifestPath(long), false);
  const ok = "a".repeat(508) + ".ts"; // 511 codepoints
  assert.equal(isSafeManifestPath(ok), true);
  const m = {
    ...manifest,
    files: [
      {
        path: "U+E000.ts",
        kind: "tracked" as const,
        blob_sha: null,
        size_bytes: 0,
        text: true,
        old_path: null,
      },
      {
        path: "😀.ts",
        kind: "tracked" as const,
        blob_sha: null,
        size_bytes: 0,
        text: true,
        old_path: null,
      },
    ],
    omissions: [],
  };
  const env = {
    ...manifestEnvelope,
    manifest: m,
    revision: { ...revision, file_count: 2, admitted_count: 2, omission_count: 0, total_bytes: 0 },
  };
  assert.ok(parseManifestEnvelope(env, { project_id: PID, source_id: SID }));
  const bad = { ...m, files: [m.files[1], m.files[0]] };
  assert.equal(
    parseManifestEnvelope({ ...env, manifest: bad }, { project_id: PID, source_id: SID }),
    null,
  );
  const tsEnv = {
    ...manifestEnvelope,
    revision: {
      ...revision,
      client_recorded_at: "2026-12-08T00:00:00+00",
      received_at: "2026-12-08T00:00:01+00",
    },
  };
  assert.ok(parseManifestEnvelope(tsEnv, { project_id: PID, source_id: SID }));
});
