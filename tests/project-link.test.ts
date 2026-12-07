import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  linkProject,
  loadProjectLink,
  PROJECT_CONSENT,
  projectLinkFile,
  projectService,
} from "../server/project-link.ts";

const PROJECT = "10000000-0000-4000-8000-000000000001";
const SOURCE = "20000000-0000-4000-8000-000000000001";
const CODE = `qc_${"a".repeat(48)}`;
const CREDENTIAL = `qp_${"b".repeat(64)}`;
const service = { url: "https://projects.example.test/", publishableKey: "public-test-key" };
const answer = {
  project_id: PROJECT,
  source_id: SOURCE,
  project_name: "Synthetic project",
  credential: CREDENTIAL,
};

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "quoli-project-link-"));
  execFileSync("git", ["init", "-q", root]);
  return {
    root,
    clean() {
      rmSync(root, { recursive: true, force: true });
      rmSync(projectLinkFile(root), { force: true });
    },
  };
}

test("project connection sends only setup data and privately saves a separate scoped grant", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "private-session.json"), "must never be uploaded");
    let calls = 0;
    const fake = (async (url, init) => {
      calls++;
      assert.equal(url, "https://projects.example.test/rest/v1/rpc/project_exchange");
      assert.equal(init?.redirect, "error");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        p_project_id: PROJECT,
        p_code: CODE,
        p_consent: PROJECT_CONSENT,
      });
      assert.equal(JSON.stringify(init).includes(f.root), false);
      return Response.json(answer);
    }) as typeof fetch;
    const link = await linkProject(f.root, PROJECT, CODE, PROJECT_CONSENT, service, {
      fetchImpl: fake,
    });
    assert.equal(link.sourceId, SOURCE);
    assert.equal(link.service.url, "https://projects.example.test");
    assert.deepEqual(loadProjectLink(f.root), link);
    assert.equal(readFileSync(projectLinkFile(f.root), "utf8").includes(CODE), false);
    if (process.platform !== "win32")
      assert.equal(statSync(projectLinkFile(f.root)).mode & 0o777, 0o600);
    await assert.rejects(
      linkProject(f.root, PROJECT, CODE, PROJECT_CONSENT, service, { fetchImpl: fake }),
      /already has/,
    );
    assert.equal(calls, 1);
    writeFileSync(projectLinkFile(f.root), "{broken");
    assert.equal(loadProjectLink(f.root), null);
  } finally {
    f.clean();
  }
});

test("unapproved setup and unsafe destinations make no network request", async () => {
  const f = fixture();
  let calls = 0;
  const fake = (async () => {
    calls++;
    return Response.json(answer);
  }) as typeof fetch;
  try {
    await assert.rejects(
      linkProject(f.root, PROJECT, CODE, "summary-only", service, { fetchImpl: fake }),
      /Accept/,
    );
    await assert.rejects(
      linkProject(f.root, PROJECT, "bad-code", PROJECT_CONSENT, service, { fetchImpl: fake }),
      /Invalid/,
    );
    for (const url of [
      "http://example.test",
      "https://user:secret@example.test",
      "https://example.test/?token=secret",
      "https://example.test/path",
      "file:///tmp/test",
    ]) {
      assert.throws(() => projectService({ ...service, url }), /HTTPS/);
    }
    assert.equal(
      projectService({ ...service, url: "http://127.0.0.1:54321" }).url,
      "http://127.0.0.1:54321",
    );
    assert.equal(calls, 0);
    assert.equal(existsSync(projectLinkFile(f.root)), false);
  } finally {
    f.clean();
  }
});

test("wrong-project, malformed, oversized and refused responses cannot create a binding or echo secrets", async () => {
  const f = fixture();
  try {
    for (const response of [
      Response.json({ ...answer, project_id: SOURCE }),
      Response.json({ ...answer, credential: "summary-key" }),
      Response.json({ ...answer, project_name: "unsafe\u001b[31m" }),
      new Response("{broken"),
      new Response("x".repeat(20_000)),
      Response.json({ message: CODE + CREDENTIAL }, { status: 401 }),
    ]) {
      await assert.rejects(
        linkProject(f.root, PROJECT, CODE, PROJECT_CONSENT, service, {
          fetchImpl: (async () => response) as typeof fetch,
        }),
        (error: Error) => {
          assert.equal(error.message.includes(CODE), false);
          assert.equal(error.message.includes(CREDENTIAL), false);
          return true;
        },
      );
      assert.equal(existsSync(projectLinkFile(f.root)), false);
    }
    await assert.rejects(
      linkProject(f.root, PROJECT, CODE, PROJECT_CONSENT, service, {
        fetchImpl: (async () => {
          throw new Error(CODE);
        }) as typeof fetch,
      }),
      /Could not reach/,
    );
  } finally {
    f.clean();
  }
});

test("concurrent exchanges never replace an existing connection", async () => {
  const f = fixture();
  try {
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        linkProject(f.root, PROJECT, CODE, PROJECT_CONSENT, service, {
          fetchImpl: (async () => Response.json(answer)) as typeof fetch,
        }),
      ),
    );
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    assert.equal(loadProjectLink(f.root)?.projectId, PROJECT);
  } finally {
    f.clean();
  }
});
