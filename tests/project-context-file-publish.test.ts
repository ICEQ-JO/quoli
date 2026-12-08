import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureProjectContext } from "../server/project-context-capture.ts";
import {
  ProjectContextOutbox,
  publishProjectContextFile,
} from "../server/project-context-delivery.ts";
import { ProjectContextFileOutbox } from "../server/project-context-files.ts";
import { linkProject, PROJECT_CONSENT, projectLinkFile } from "../server/project-link.ts";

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
  const temp = mkdtempSync(join(tmpdir(), "quoli-ctx-file-"));
  const root = join(temp, "repo");
  execFileSync("git", ["init", "-q", root]);
  git(root, ["config", "user.email", "t@example.test"]);
  git(root, ["config", "user.name", "T"]);
  writeFileSync(join(root, "a.txt"), "hello\n");
  writeFileSync(join(root, "b.txt"), "other\n");
  git(root, ["add", "."]);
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

function manifestReply(_seq: number, revisionId: string, digest: string) {
  return {
    schema_version: 1,
    project_id: PROJECT,
    source_id: SOURCE,
    revision_id: revisionId,
    revision_digest: digest,
    status: "inventory_ready",
    duplicate: false,
  };
}

function fileReply(req: { revisionId: string; path: string; clientHash: string; bytes: number }) {
  return {
    schema_version: 1,
    project_id: PROJECT,
    source_id: SOURCE,
    revision_id: req.revisionId,
    path: req.path,
    status: "admitted",
    duplicate: false,
    stored_sha256: req.clientHash,
    client_content_sha256: req.clientHash,
    redaction_applied: false,
    size_bytes: req.bytes,
  };
}

test("publish-file sends selected file only with client redaction and exact manifest receipt", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, "a.txt"), "token=ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ\n");
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      if (String(url).endsWith("project_context_publish_manifest")) {
        return Response.json(
          manifestReply(1, "30000000-0000-4000-8000-000000000001", `sha256:${"1".repeat(64)}`),
        );
      }
      // file publish
      assert.equal(body.p_revision_id, "30000000-0000-4000-8000-000000000001");
      assert.equal(body.p_path, "a.txt");
      const content = String(body.p_content_text);
      assert.equal(content.includes("ghp_"), false);
      assert.notEqual(content, "token=ghp_abcdefghijklmnopqrstuvwxyzABCDEFGHIJ\n");
      const hash = String(body.p_client_content_sha256);
      assert.match(hash, /^[0-9a-f]{64}$/);
      return Response.json({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        revision_id: body.p_revision_id,
        path: body.p_path,
        status: "admitted",
        duplicate: false,
        stored_sha256: hash,
        client_content_sha256: hash,
        redaction_applied: false,
        size_bytes: Buffer.byteLength(content, "utf8"),
      });
    };

    const result = await publishProjectContextFile(f.root, "a.txt", { fetchImpl, now: () => 1000 });
    assert.equal(result.published, true);
    assert.equal(result.status, "delivered");
    assert.equal(result.pending, false);
    assert.equal(result.blocked, false);
    assert.equal(result.path, "a.txt");
    assert.equal(result.revisionId, "30000000-0000-4000-8000-000000000001");

    // only selected file sent; manifest had both files but no file content
    const manifestCall = calls.find((c) => c.url.endsWith("project_context_publish_manifest"));
    const fileCall = calls.find((c) => c.url.endsWith("project_context_publish_file"));
    assert.ok(manifestCall);
    assert.ok(fileCall);
    const manifest = manifestCall.body.p_manifest as { files: Array<{ path: string }> };
    assert.deepEqual(manifest.files.map((x) => x.path).sort(), ["a.txt", "b.txt"]);
    assert.equal(JSON.stringify(manifestCall.body).includes("ghp_"), false);
    assert.equal(calls.filter((c) => c.url.endsWith("project_context_publish_file")).length, 1);

    // journal stores redacted text only
    const outbox = new ProjectContextFileOutbox(f.root);
    try {
      const row = outbox.db.prepare("SELECT COUNT(*) AS n FROM pending").get() as { n: number };
      assert.equal(row.n, 0);
      const st = outbox.status();
      assert.equal(st.pending, false);
      assert.equal(st.lastDeliveredPath, "a.txt");
    } finally {
      outbox.close();
    }
  } finally {
    f.cleanup();
  }
});

test("publish-file rejects unsafe/sensitive/deleted/missing paths before source send", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, ".env.local"), "SECRET=topsecret\n");
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return Response.json({});
    };
    await assert.rejects(
      () => publishProjectContextFile(f.root, ".env.local", { fetchImpl }),
      /not eligible|Selected file/,
    );
    await assert.rejects(
      () => publishProjectContextFile(f.root, "../x", { fetchImpl }),
      /not eligible|Selected file/,
    );
    await assert.rejects(
      () => publishProjectContextFile(f.root, "nope.txt", { fetchImpl }),
      /not eligible|Selected file/,
    );
    assert.equal(calls, 0);
  } finally {
    f.cleanup();
  }
});

test("publish-file rejects binary/symlink/oversize selected files before source send", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(f.root, "a.txt"), join(f.root, "link.txt"));
    writeFileSync(join(f.root, "big.txt"), Buffer.alloc(512 * 1024 + 1, 97));
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      return Response.json({});
    };
    await assert.rejects(
      () => publishProjectContextFile(f.root, "bin.dat", { fetchImpl }),
      /not eligible|Selected file/,
    );
    await assert.rejects(
      () => publishProjectContextFile(f.root, "link.txt", { fetchImpl }),
      /not eligible|Selected file/,
    );
    await assert.rejects(
      () => publishProjectContextFile(f.root, "big.txt", { fetchImpl }),
      /not eligible|Selected file/,
    );
    // invalid UTF-8 content is omitted as binary/unreadable by capture.
    writeFileSync(join(f.root, "badutf.txt"), Buffer.from([0xc3, 0x28]));
    await assert.rejects(
      () => publishProjectContextFile(f.root, "badutf.txt", { fetchImpl }),
      /not eligible|Selected file/,
    );
    assert.equal(calls, 0);
  } finally {
    f.cleanup();
  }
});

test("publish-file lost file ACK retries immutably despite edited/deleted source file", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, "a.txt"), "original\n");
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      if (String(url).endsWith("project_context_publish_manifest")) {
        return Response.json(
          manifestReply(1, "30000000-0000-4000-8000-000000000001", `sha256:${"2".repeat(64)}`),
        );
      }
      if (calls.filter((c) => c.url.endsWith("project_context_publish_file")).length === 1) {
        throw new Error("offline");
      }
      return Response.json({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        revision_id: body.p_revision_id,
        path: body.p_path,
        status: "admitted",
        duplicate: true,
        stored_sha256: body.p_client_content_sha256,
        client_content_sha256: body.p_client_content_sha256,
        redaction_applied: false,
        size_bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
      });
    };

    const first = await publishProjectContextFile(f.root, "a.txt", { fetchImpl, now: () => 1000 });
    assert.equal(first.published, false);
    assert.equal(first.pending, true);

    // mutate/delete source; retry must not recapture
    writeFileSync(join(f.root, "a.txt"), "CHANGED\n");
    rmSync(join(f.root, "a.txt")); // delete after staging

    const second = await publishProjectContextFile(f.root, "a.txt", {
      fetchImpl,
      now: () => 60_000,
    });
    assert.equal(second.published, true);
    assert.equal(second.status, "delivered");

    const fileCalls = calls.filter((c) => c.url.endsWith("project_context_publish_file"));
    assert.equal(fileCalls.length, 2);
    assert.equal(fileCalls[0].body.p_content_text, "original\n");
    assert.equal(fileCalls[1].body.p_content_text, "original\n");
    assert.equal(
      fileCalls[1].body.p_client_content_sha256,
      fileCalls[0].body.p_client_content_sha256,
    );
  } finally {
    f.cleanup();
  }
});

test("publish-file lost manifest ACK leaves metadata pending only and does not send file under guessed revision", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, "a.txt"), "v1\n");
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let manifestCalls = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ url: String(url), body });
      if (String(url).endsWith("project_context_publish_manifest")) {
        manifestCalls++;
        if (manifestCalls === 1) throw new Error("offline");
        return Response.json(
          manifestReply(1, "30000000-0000-4000-8000-000000000001", `sha256:${"3".repeat(64)}`),
        );
      }
      return Response.json(
        fileReply({
          revisionId: String(body.p_revision_id),
          path: String(body.p_path),
          clientHash: String(body.p_client_content_sha256),
          bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
        }),
      );
    };

    const first = await publishProjectContextFile(f.root, "a.txt", { fetchImpl, now: () => 1000 });
    assert.equal(first.published, false);
    assert.equal(first.incomplete, true);
    assert.equal(first.pending, true);
    // no file send happened
    assert.equal(calls.filter((c) => c.url.endsWith("project_context_publish_file")).length, 0);
    // metadata pending exists
    const moutbox = new ProjectContextOutbox(f.root);
    try {
      assert.equal(moutbox.status().pendingForSource, 1);
    } finally {
      moutbox.close();
    }
    // file outbox has nothing staged (bytes not durably queued)
    const foutbox = new ProjectContextFileOutbox(f.root);
    try {
      assert.equal(foutbox.status().pending, false);
    } finally {
      foutbox.close();
    }

    // change file; retry settles old metadata then captures new revision if necessary
    writeFileSync(join(f.root, "a.txt"), "v2\n");
    const second = await publishProjectContextFile(f.root, "a.txt", {
      fetchImpl,
      now: () => 60_000,
    });
    assert.equal(second.published, true);
    const fileCalls = calls.filter((c) => c.url.endsWith("project_context_publish_file"));
    assert.equal(fileCalls.length, 1);
    assert.equal(fileCalls[0].body.p_content_text, "v2\n");
    assert.equal(fileCalls[0].body.p_revision_id, "30000000-0000-4000-8000-000000000001");
  } finally {
    f.cleanup();
  }
});

test("publish-file reports pending mismatch when a different file is already queued", async () => {
  const f = await fixture();
  try {
    let manifestCalls = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (String(url).endsWith("project_context_publish_manifest")) {
        manifestCalls++;
        return Response.json(
          manifestReply(1, "30000000-0000-4000-8000-000000000001", `sha256:${"4".repeat(64)}`),
        );
      }
      if (String(url).endsWith("project_context_publish_file")) {
        if ((globalThis as { __dropFile?: boolean }).__dropFile) throw new Error("offline");
        return Response.json(
          fileReply({
            revisionId: String(body.p_revision_id),
            path: String(body.p_path),
            clientHash: String(body.p_client_content_sha256),
            bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
          }),
        );
      }
      return Response.json({});
    };
    (globalThis as { __dropFile?: boolean }).__dropFile = true;
    const first = await publishProjectContextFile(f.root, "a.txt", { fetchImpl, now: () => 1000 });
    assert.equal(first.pending, true);
    (globalThis as { __dropFile?: boolean }).__dropFile = false;

    const mismatch = await publishProjectContextFile(f.root, "b.txt", {
      fetchImpl,
      now: () => 2000,
    });
    assert.equal(mismatch.published, false);
    assert.equal(mismatch.status, "mismatch");
    assert.equal(mismatch.pendingPath, "a.txt");
    assert.equal(mismatch.path, "b.txt");
    // no new manifest capture/publish for the different path
    assert.equal(manifestCalls, 1);
  } finally {
    delete (globalThis as { __dropFile?: boolean }).__dropFile;
    f.cleanup();
  }
});

test("publish-file does not attach bytes to another process's reused manifest pending", async () => {
  const f = await fixture();
  try {
    // Pre-stage a manifest pending as another process would.
    const manifestOutbox = new ProjectContextOutbox(f.root);
    let stagedSeq = 0;
    try {
      const captured = captureProjectContext(f.root);
      const staged = manifestOutbox.stageCaptured(captured.manifest, captured.recordedAt);
      stagedSeq = staged.sequence;
      assert.equal(staged.reused, false);
    } finally {
      manifestOutbox.close();
    }

    let fileCalls = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (String(url).endsWith("project_context_publish_manifest")) {
        // Simulate manifest publish failing so it remains pending? Or succeeding - but if it succeeds,
        // we got a receipt for that sequence and it's fine to stage file for THAT receipt.
        // The dangerous case is: stageCaptured reused a different pending and we would attach bytes.
        // Our code flushes existing pending first (settle). So settle will flush it.
        return Response.json(
          manifestReply(
            stagedSeq,
            "30000000-0000-4000-8000-000000000001",
            `sha256:${"5".repeat(64)}`,
          ),
        );
      }
      fileCalls++;
      return Response.json(
        fileReply({
          revisionId: String(body.p_revision_id),
          path: String(body.p_path),
          clientHash: String(body.p_client_content_sha256),
          bytes: Buffer.byteLength(String(body.p_content_text), "utf8"),
        }),
      );
    };

    // Existing manifest pending is settled first; then a new capture+manifest+file happens.
    const result = await publishProjectContextFile(f.root, "a.txt", { fetchImpl, now: () => 1000 });
    assert.equal(result.published, true);
    // file was sent only for the exact receipt returned by this invocation's manifest flush.
    assert.equal(fileCalls, 1);
    // receipt sequence is the pre-staged one (settled) then we staged a new one? Wait - settle flushes it.
    // After settle, pending is gone, so we capture+stage a new manifest (seq 2) and publish it.
    assert.equal(result.sequence, 2);
  } finally {
    f.cleanup();
  }
});

test("publish-file binding change prevents file send", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, "a.txt"), "hello\n");
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("project_context_publish_manifest")) {
        // tamper binding before file stage/flush happens by returning success; the code revalidates before file stage.
        const raw = JSON.parse(
          execFileSync("cat", [projectLinkFile(f.root)], { encoding: "utf8" }),
        );
        raw.credential = `qp_${"e".repeat(64)}`;
        writeFileSync(projectLinkFile(f.root), `${JSON.stringify(raw)}\n`);
        return Response.json(
          manifestReply(1, "30000000-0000-4000-8000-000000000001", `sha256:${"6".repeat(64)}`),
        );
      }
      return Response.json({});
    };

    await assert.rejects(
      () => publishProjectContextFile(f.root, "a.txt", { fetchImpl, now: () => 1000 }),
      /Project connection changed/,
    );
    assert.equal(
      calls.some((u) => u.endsWith("project_context_publish_file")),
      false,
    );
  } finally {
    f.cleanup();
  }
});
