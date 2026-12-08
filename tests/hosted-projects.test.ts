import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildProjectCommand,
  buildProjectInstruction,
  expiryLabel,
  isExpired,
  packageUrlProblem,
  parseCreatedProject,
  parseProjectRows,
  parseProjectStatus,
  parseSetupCode,
  projectPath,
  readProjectId,
  serviceUrlProblem,
  withProjectId,
} from "../web/src/class/projects.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const pkg = "https://example.test/quoli-0.0.0-test.tgz";
const service = "https://xjmuqwertdohaqlljyhw.supabase.co";
const key = "sb_publishable_test";

test("project links are stable and only accept valid project ids", () => {
  assert.equal(projectPath(projectId), `/app/?project=${projectId}`);
  assert.equal(readProjectId(`?project=${projectId}`), projectId);
  assert.equal(readProjectId("?project=not-a-uuid"), null);
  assert.equal(readProjectId(""), null);
  const url = withProjectId(new URL("https://app.quoli.cc/app/?connect=ABCD-EFGH"), projectId);
  assert.equal(url.searchParams.get("project"), projectId);
  assert.equal(url.searchParams.get("connect"), "ABCD-EFGH");
});

test("package URL validation blocks mutable live package and requires versioned https tarball", () => {
  assert.equal(packageUrlProblem(pkg), null);
  assert.match(String(packageUrlProblem("https://quoli.cc/quoli.tgz")), /mutable live package/);
  assert.match(String(packageUrlProblem("http://example.test/quoli-0.0.0.tgz")), /https/);
  assert.match(String(packageUrlProblem("https://example.test/quoli.tgz?x=1")), /https/);
  assert.match(String(packageUrlProblem("https://user@example.test/quoli-0.0.0.tgz")), /https/);
  assert.match(String(packageUrlProblem("https://example.test/quoli-0.0.0.zip")), /tgz/);
});

test("instruction is self-contained, quoted, and never interpolates project names", () => {
  const code = `qc_${"a".repeat(48)}`;
  const cmd = buildProjectInstruction({
    packageUrl: pkg,
    projectId,
    setupCode: code,
    serviceUrl: service,
    publishableKey: key,
    defaultServiceUrl: service,
    defaultPublishableKey: key,
  });
  assert.match(cmd, /^cd <your-git-checkout>\n/);
  assert.match(cmd, /npx --yes 'https:\/\/example\.test\/quoli-0\.0\.0-test\.tgz' project link/);
  assert.match(cmd, new RegExp(`project link '${projectId}' '${code}' --accept-project-storage`));
  assert.match(cmd, /project setup \. --delivery/);
  assert.match(cmd, /project doctor \./);
  assert.doesNotMatch(cmd, /project watch/);
  assert.doesNotMatch(cmd, /QUOLI_PROJECT_SERVICE_URL/);
  assert.doesNotMatch(cmd, /Evil Name/);

  const selfHost = buildProjectInstruction({
    packageUrl: pkg,
    projectId,
    setupCode: code,
    serviceUrl: "https://projects.example.test",
    publishableKey: "pub_key_123",
    defaultServiceUrl: service,
    defaultPublishableKey: key,
  });
  assert.match(
    selfHost,
    /QUOLI_PROJECT_SERVICE_URL='https:\/\/projects\.example\.test' QUOLI_PROJECT_PUBLISHABLE_KEY='pub_key_123' npx --yes/,
  );
});

test("displayed project commands quote hostile package URLs", () => {
  const hostile = "https://example.test/$(touch${IFS}pwn)/quoli-1.2.3.tgz";
  const flush = buildProjectCommand(hostile, "project flush .");
  const watch = buildProjectCommand(hostile, "project watch .");
  assert.equal(
    flush,
    "npx --yes 'https://example.test/$(touch${IFS}pwn)/quoli-1.2.3.tgz' project flush .",
  );
  assert.equal(
    watch,
    "npx --yes 'https://example.test/$(touch${IFS}pwn)/quoli-1.2.3.tgz' project watch .",
  );
  assert.match(flush, /^npx --yes '[^']+' project flush \.$/);
  assert.match(watch, /^npx --yes '[^']+' project watch \.$/);
});

test("instruction rejects unsafe values and bad destination config", () => {
  const code = `qc_${"b".repeat(48)}`;
  assert.throws(() =>
    buildProjectInstruction({
      packageUrl: pkg,
      projectId,
      setupCode: code,
      serviceUrl: "https://bad.example.test",
      publishableKey: "line\nbreak",
      defaultServiceUrl: service,
      defaultPublishableKey: key,
    }),
  );
  assert.throws(() =>
    buildProjectInstruction({
      packageUrl: "https://quoli.cc/quoli.tgz",
      projectId,
      setupCode: code,
      serviceUrl: service,
      publishableKey: key,
      defaultServiceUrl: service,
      defaultPublishableKey: key,
    }),
  );
  assert.match(String(serviceUrlProblem("https://user:pw@example.test")), /https origin/);
  assert.equal(serviceUrlProblem("http://127.0.0.1:54321"), null);
});

test("setup code parsing and expiry are strict", () => {
  const expires = new Date(Date.now() + 2 * 60_000).toISOString();
  assert.deepEqual(parseSetupCode({ code: `qc_${"c".repeat(48)}`, expires_at: expires }), {
    code: `qc_${"c".repeat(48)}`,
    expires_at: expires,
  });
  assert.equal(parseSetupCode({ code: "bad", expires_at: expires }), null);
  assert.equal(isExpired(new Date(Date.now() - 1000).toISOString(), Date.now()), true);
  assert.equal(isExpired(new Date(Date.now() + 120_000).toISOString(), Date.now()), false);
  assert.match(expiryLabel(new Date(Date.now() + 120_000).toISOString(), Date.now()), /Expires in/);
  assert.equal(expiryLabel(new Date(Date.now() - 1000).toISOString(), Date.now()), "Expired");
});

test("project create parsing accepts the real RPC shape without inventing counts", () => {
  const created = {
    project_id: projectId,
    name: "demo",
    consent: "full-project-v1",
    created_at: "2026-01-01T00:00:00Z",
  };
  assert.deepEqual(parseCreatedProject(created), {
    project_id: projectId,
    name: "demo",
    created_at: "2026-01-01T00:00:00Z",
  });
  assert.equal(parseCreatedProject({ ...created, project_id: "bad" }), null);
  assert.equal(parseCreatedProject({ project_id: projectId, name: "demo" }), null);
});

test("project and source status parsing ignore malformed rows and keep truthful states", () => {
  const rows = parseProjectRows([
    {
      project_id: projectId,
      name: "ok",
      created_at: "2026-01-01T00:00:00Z",
      source_count: 1,
      active_source_count: 1,
      last_source_connected_at: null,
    },
    { project_id: "bad", name: "nope" },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "ok");

  const status = parseProjectStatus({
    project_id: projectId,
    name: "ok",
    created_at: "2026-01-01T00:00:00Z",
    sources: [
      {
        source_id: sourceId,
        state: "connected",
        created_at: "2026-01-01T00:00:00Z",
        revoked_at: null,
        last_seen_at: null,
      },
      {
        source_id: "33333333-3333-4333-8333-333333333333",
        state: "revoked",
        created_at: "2026-01-01T00:00:00Z",
        revoked_at: "2026-01-02T00:00:00Z",
        last_seen_at: "2026-01-01T01:00:00Z",
      },
    ],
  });
  assert.equal(status?.sources[0].state, "connected");
  assert.equal(status?.sources[1].state, "revoked");
  assert.equal(
    parseProjectStatus({
      project_id: projectId,
      name: "ok",
      created_at: "2026-01-01T00:00:00Z",
      sources: [{ bad: true }],
    }),
    null,
  );
});
