import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureProjectContext } from "../server/project-context-capture.ts";
import {
  ProjectContextOutbox,
  projectContextCli,
  publishProjectContext,
} from "../server/project-context-delivery.ts";
import {
  linkProject,
  loadProjectLink,
  PROJECT_CONSENT,
  projectLinkFile,
} from "../server/project-link.ts";

const PROJECT = "10000000-0000-4000-8000-000000000001";
const SOURCE = "20000000-0000-4000-8000-000000000001";
const CODE = `qc_${"a".repeat(48)}`;
const CREDENTIAL = `qp_${"b".repeat(64)}`;

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "quoli-ctx-"));
  const root = join(temp, "repo");
  execFileSync("git", ["init", "-q", root]);
  git(root, ["config", "user.email", "t@example.test"]);
  git(root, ["config", "user.name", "T"]);
  writeFileSync(join(root, "a.txt"), "hello\n");
  git(root, ["add", "a.txt"]);
  git(root, ["commit", "-qm", "init"]);
  const oldHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = join(temp, "home");
  await linkProject(
    root,
    PROJECT,
    CODE,
    PROJECT_CONSENT,
    { url: "http://127.0.0.1:9", publishableKey: "public-synthetic" },
    {
      fetchImpl: (async () =>
        Response.json({
          project_id: PROJECT,
          source_id: SOURCE,
          project_name: "Synthetic",
          credential: CREDENTIAL,
        })) as typeof fetch,
    },
  );
  return {
    root,
    temp,
    cleanup() {
      if (oldHome === undefined) delete process.env.QUOLI_HOME;
      else process.env.QUOLI_HOME = oldHome;
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

test("context capture builds bounded inventory manifest with dirty/rename/delete facts", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, "a.txt"), "hello2\n"); // modified
    writeFileSync(join(f.root, "old.txt"), "old\n");
    git(f.root, ["add", "old.txt"]);
    git(f.root, ["commit", "-qm", "add old"]);
    writeFileSync(join(f.root, "gone.txt"), "bye\n");
    git(f.root, ["add", "gone.txt"]);
    git(f.root, ["commit", "-qm", "add gone"]);
    git(f.root, ["mv", "old.txt", "renamed.txt"]); // staged rename
    rmSync(join(f.root, "gone.txt")); // unstaged delete
    writeFileSync(join(f.root, "untracked.txt"), "u\n");
    // sensitive name should be omitted before read/hash
    writeFileSync(join(f.root, ".env.local"), "SECRET=topsecret\n");

    const c = captureProjectContext(f.root);
    assert.equal(c.manifest.schema_version, 1);
    assert.equal(c.manifest.policy_version, "project-context-manifest-v1");
    assert.equal(c.manifest.root_kind, "git-checkout");
    assert.equal(c.manifest.worktree_state, "dirty");
    assert.ok(c.manifest.head_commit?.match(/^[0-9a-f]{40,64}$/));
    const files = new Map(c.manifest.files.map((x) => [x.path, x]));
    const omissions = new Map(c.manifest.omissions.map((x) => [x.path, x]));
    assert.equal(files.get("a.txt")?.kind, "modified");
    assert.equal(files.get("a.txt")?.text, true);
    assert.ok((files.get("a.txt")?.size_bytes ?? 0) > 0);
    assert.match(files.get("a.txt")?.blob_sha ?? "", /^[0-9a-f]{40,64}$/);
    assert.equal(files.get("renamed.txt")?.kind, "renamed");
    assert.equal(files.get("renamed.txt")?.old_path, "old.txt");
    assert.equal(files.get("gone.txt")?.kind, "deleted");
    assert.equal(files.get("gone.txt")?.size_bytes, 0);
    assert.equal(files.get("gone.txt")?.text, false);
    assert.equal(files.get("gone.txt")?.blob_sha, null);
    assert.equal(files.get("untracked.txt")?.kind, "untracked");
    assert.equal(omissions.get(".env.local")?.reason, "sensitive_name");
    // no secret content in manifest
    const text = JSON.stringify(c.manifest);
    assert.equal(text.includes("topsecret"), false);
    assert.equal(text.includes(f.root), false);
  } finally {
    f.cleanup();
  }
});

test("publish stores immutable pending capture, retries same sequence after offline/ambiguous ack, and server digest wins", async () => {
  const f = await fixture();
  try {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      if (calls.length === 1) throw new Error("offline");
      if (calls.length === 2) {
        // ambiguous: success response but invalid body
        return new Response("not json", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        revision_id: "30000000-0000-4000-8000-000000000001",
        revision_digest: "sha256:" + "c".repeat(64),
        status: "inventory_ready",
        duplicate: calls.length > 3,
      });
    };

    const first = await publishProjectContext(f.root, { fetchImpl, now: () => 1000 });
    assert.equal(first.sequence, 1);
    assert.equal(first.pendingForSource, 1); // offline
    assert.equal(first.lastPublishedDigest, null);

    const outbox = new ProjectContextOutbox(f.root);
    try {
      // retry after ambiguous ack keeps same sequence and manifest
      const before = outbox.status();
      assert.equal(before.pendingForSource, 1);
      const pendingRow = outbox.db
        .prepare("SELECT sequence, manifest, recorded_at FROM pending")
        .get() as any;
      assert.equal(pendingRow.sequence, 1);
      const recordedAt = pendingRow.recorded_at;
      const manifest = pendingRow.manifest;

      const r2 = await outbox.flush({ fetchImpl, now: 5000 });
      assert.equal(r2.pendingForSource, 1); // protocol failure
      const pendingRow2 = outbox.db
        .prepare("SELECT sequence, manifest, recorded_at FROM pending")
        .get() as any;
      assert.equal(pendingRow2.sequence, 1);
      assert.equal(pendingRow2.recorded_at, recordedAt);
      assert.equal(pendingRow2.manifest, manifest);

      const r3 = await outbox.flush({ fetchImpl, now: 60_000 });
      assert.equal(r3.pendingForSource, 0);
      assert.equal(r3.lastPublishedDigest, "sha256:" + "c".repeat(64));
      assert.equal(r3.blocked, false);
    } finally {
      outbox.close();
    }

    // server-returned digest is authoritative and sequence stayed 1 for all calls
    assert.equal(calls.length, 3);
    for (const c of calls) {
      assert.equal(c.body.p_client_sequence, 1);
      assert.equal(c.body.p_project_id, PROJECT);
      assert.equal(c.body.p_source_id, SOURCE);
      assert.equal(c.body.p_credential, CREDENTIAL);
      assert.equal(c.body.p_manifest.schema_version, 1);
    }
    // new identical-content recapture gets new sequence
    const again = await publishProjectContext(f.root, {
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          schema_version: 1,
          project_id: PROJECT,
          source_id: SOURCE,
          revision_id: "40000000-0000-4000-8000-000000000001",
          revision_digest: "sha256:" + "d".repeat(64),
          status: "inventory_ready",
          duplicate: false,
        });
      },
      now: () => 9000,
    });
    assert.equal(again.sequence, 2);
  } finally {
    f.cleanup();
  }
});

test("changed binding blocks old backlog from being sent", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextOutbox(f.root);
    try {
      const captured = captureProjectContext(f.root);
      outbox.publishCaptured(captured.manifest, captured.recordedAt);
      // mutate binding to a different source credential (simulates reconnect/changed authority)
      const link = loadProjectLink(f.root)!;
      const tampered = { ...link, credential: `qp_${"e".repeat(64)}` };
      writeFileSync(projectLinkFile(f.root), JSON.stringify(tampered) + "\n");

      let called = 0;
      const status = await outbox.flush({
        fetchImpl: (async () => {
          called++;
          return Response.json({});
        }) as typeof fetch,
        now: 1000,
      });
      assert.equal(called, 0);
      assert.equal(status.blocked, true);
      assert.equal(status.pendingForSource, 1);
    } finally {
      outbox.close();
    }
  } finally {
    f.cleanup();
  }
});

test("unsafe representable-sensitive paths omitted and unsafe filenames stop before persistence", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, "id_rsa"), "PRIVATE\n");
    const c = captureProjectContext(f.root);
    assert.equal(
      c.manifest.omissions.some((o) => o.path === "id_rsa" && o.reason === "sensitive_name"),
      true,
    );
    assert.equal(JSON.stringify(c.manifest).includes("PRIVATE"), false);

    // unsafe filename (control char) must stop
    const bad = join(f.root, "bad\nname.txt");
    writeFileSync(bad, "x\n");
    assert.throws(() => captureProjectContext(f.root), /cannot be represented safely/);
  } finally {
    f.cleanup();
  }
});
