import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    // working-copy modified file: no fabricated digest; provenance may be null
    assert.equal(files.get("a.txt")?.blob_sha, null);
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
      const manifest = c.body.p_manifest as {
        schema_version?: number;
        files?: Array<{ path?: string }>;
      };
      assert.equal(c.body.p_client_sequence, 1);
      assert.equal(c.body.p_project_id, PROJECT);
      assert.equal(c.body.p_source_id, SOURCE);
      assert.equal(c.body.p_credential, CREDENTIAL);
      assert.equal(manifest.schema_version, 1);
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
      outbox.stageCaptured(captured.manifest, captured.recordedAt);
    } finally {
      outbox.close();
    }
    // mutate binding to a different source credential (simulates reconnect/changed authority)
    const link = loadProjectLink(f.root);
    assert.ok(link);
    const tampered = { ...link, credential: `qp_${"e".repeat(64)}` };
    writeFileSync(projectLinkFile(f.root), `${JSON.stringify(tampered)}\n`);

    const outbox2 = new ProjectContextOutbox(f.root);
    try {
      let called = 0;
      await assert.rejects(
        () =>
          outbox2.flush({
            fetchImpl: (async () => {
              called++;
              return Response.json({});
            }) as typeof fetch,
            now: 1000,
          }),
        /Project connection changed/,
      );
      assert.equal(called, 0);
      const row = outbox2.db.prepare("SELECT COUNT(*) AS n FROM pending").get() as { n: number };
      assert.equal(row.n, 1);
    } finally {
      outbox2.close();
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

test("public publish retries do not overwrite pending; restart keeps same sequence/manifest/time", async () => {
  const f = await fixture();
  try {
    const calls: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push(body);
      if (calls.length === 1) throw new Error("offline");
      if (calls.length === 2)
        return new Response("not json", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      return Response.json({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        revision_id: "30000000-0000-4000-8000-000000000001",
        revision_digest: `sha256:${"c".repeat(64)}`,
        status: "inventory_ready",
        duplicate: calls.length > 3,
      });
    };

    const first = await publishProjectContext(f.root, { fetchImpl, now: () => 1000 });
    assert.equal(first.sequence, 1);
    assert.equal(first.pendingForSource, 1);

    // mutate checkout after pending was staged; retry must not recapture/overwrite
    writeFileSync(join(f.root, "a.txt"), "changed-after-pending\n");
    const second = await publishProjectContext(f.root, { fetchImpl, now: () => 5000 });
    assert.equal(second.sequence, 1);
    assert.equal(second.reused, true);
    assert.equal(second.pendingForSource, 1); // protocol failure

    // simulate restart by using a new outbox/process path
    const third = await publishProjectContext(f.root, { fetchImpl, now: () => 60_000 });
    assert.equal(third.sequence, 1);
    assert.equal(third.pendingForSource, 0);
    assert.equal(third.digest, `sha256:${"c".repeat(64)}`);

    assert.equal(calls.length, 3);
    for (const body of calls) {
      assert.equal(body.p_client_sequence, 1);
      const manifest = body.p_manifest as { files?: Array<{ path: string; size_bytes?: number }> };
      // original manifest had a.txt content "hello\n" (not changed-after-pending)
      const a = manifest.files?.find((x) => x.path === "a.txt");
      assert.equal(a?.size_bytes, 6);
    }
  } finally {
    f.cleanup();
  }
});

test("no valid binding means no context DB/state is created", async () => {
  const temp = mkdtempSync(join(tmpdir(), "quoli-ctx-nobind-"));
  const root = join(temp, "repo");
  execFileSync("git", ["init", "-q", root]);
  const oldHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = join(temp, "home");
  try {
    await assert.rejects(() => publishProjectContext(root), /No valid project connection/);
    // no db created
    const fs = await import("node:fs");
    const connDir = join(process.env.QUOLI_HOME, "project-connections");
    assert.equal(fs.existsSync(connDir), false);
  } finally {
    if (oldHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = oldHome;
    rmSync(temp, { recursive: true, force: true });
  }
});

test("malformed/wrong-identity ACK keeps pending and does not advance sequence", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls++;
      if (calls === 1)
        return Response.json({
          schema_version: 1,
          project_id: "wrong",
          source_id: SOURCE,
          revision_id: "30000000-0000-4000-8000-000000000001",
          revision_digest: `sha256:${"c".repeat(64)}`,
          status: "inventory_ready",
          duplicate: false,
        });
      return Response.json({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        revision_id: "not-a-uuid",
        revision_digest: `sha256:${"c".repeat(64)}`,
        status: "inventory_ready",
        duplicate: false,
      });
    };
    const r1 = await publishProjectContext(f.root, { fetchImpl, now: () => 1000 });
    assert.equal(r1.pendingForSource, 1);
    const r2 = await publishProjectContext(f.root, { fetchImpl, now: () => 60_000 });
    assert.equal(r2.pendingForSource, 1);
    assert.equal(r2.sequence, 1);
    assert.equal(calls, 2);
  } finally {
    f.cleanup();
  }
});

test("stage/flush reject manifests with extra fields or secret-shaped metadata", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextOutbox(f.root);
    try {
      const bad = {
        schema_version: 1,
        policy_version: "project-context-manifest-v1",
        root_kind: "git-checkout",
        head_commit: null,
        worktree_state: "clean",
        files: [
          {
            path: ".env",
            kind: "untracked",
            blob_sha: null,
            size_bytes: 1,
            text: true,
            old_path: null,
            extra: "SECRET",
          },
        ],
        omissions: [],
      } as unknown as import("../shared/project-context.ts").ProjectContextManifest;
      assert.throws(
        () => outbox.stageCaptured(bad, new Date().toISOString()),
        /Manifest is invalid/,
      );
      assert.equal(outbox.pendingForCurrentBinding(), null);
    } finally {
      outbox.close();
    }
  } finally {
    f.cleanup();
  }
});

test("public publish accepts sensitive-name omissions but never persists bytes", async () => {
  const f = await fixture();
  try {
    writeFileSync(join(f.root, ".env.local"), "SECRET_TOKEN=abc123\n");
    writeFileSync(join(f.root, "id_rsa"), "PRIVATE KEY\n");
    const calls: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        revision_id: "30000000-0000-4000-8000-000000000001",
        revision_digest: `sha256:${"c".repeat(64)}`,
        status: "inventory_ready",
        duplicate: false,
      });
    };
    const r = await publishProjectContext(f.root, { fetchImpl, now: () => 1000 });
    assert.equal(r.pendingForSource, 0);
    assert.equal(calls.length, 1);
    const manifest = calls[0].p_manifest as {
      omissions?: Array<{ path: string; reason: string }>;
      files?: Array<{ path: string }>;
    };
    assert.equal(
      manifest.omissions?.some((o) => o.path === ".env.local" && o.reason === "sensitive_name"),
      true,
    );
    assert.equal(
      manifest.omissions?.some((o) => o.path === "id_rsa" && o.reason === "sensitive_name"),
      true,
    );
    assert.equal(
      manifest.files?.some((f2) => f2.path === ".env.local" || f2.path === "id_rsa"),
      false,
    );
    const sentManifest = JSON.stringify(manifest);
    assert.equal(sentManifest.includes("SECRET_TOKEN"), false);
    assert.equal(sentManifest.includes("PRIVATE KEY"), false);
    // durable state must not persist secret bytes or credential
    const outbox = new ProjectContextOutbox(f.root);
    try {
      const raw = outbox.db.prepare("SELECT manifest FROM pending").all();
      const all = JSON.stringify(raw);
      assert.equal(all.includes("SECRET_TOKEN"), false);
      assert.equal(all.includes("PRIVATE KEY"), false);
      assert.equal(all.includes(CREDENTIAL), false);
    } finally {
      outbox.close();
    }
  } finally {
    f.cleanup();
  }
});

test("redaction-unstable path is rejected before stage and on corrupt persisted-row flush", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectContextOutbox(f.root);
    try {
      const bad = {
        schema_version: 1,
        policy_version: "project-context-manifest-v1",
        root_kind: "git-checkout",
        head_commit: null,
        worktree_state: "clean",
        files: [],
        omissions: [
          {
            path: "leak qp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt",
            reason: "binary",
          },
        ],
      } as unknown as import("../shared/project-context.ts").ProjectContextManifest;
      assert.throws(
        () => outbox.stageCaptured(bad, new Date().toISOString()),
        /Manifest is invalid/,
      );
      assert.equal(outbox.pendingForCurrentBinding(), null);

      // simulate corrupt persisted row already on disk: flush must not transmit
      outbox.db
        .prepare(
          "INSERT OR IGNORE INTO source_state(project_id,source_id,next_sequence) VALUES(?,?,1)",
        )
        .run(PROJECT, SOURCE);
      outbox.db
        .prepare("INSERT OR IGNORE INTO delivery(project_id,source_id,binding_key) VALUES(?,?,?)")
        .run(PROJECT, SOURCE, (outbox as unknown as { key: string }).key);
      outbox.db
        .prepare(
          "INSERT INTO pending(sequence,project_id,source_id,recorded_at,manifest,bytes,created_at,binding_key) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          1,
          PROJECT,
          SOURCE,
          new Date().toISOString(),
          JSON.stringify(bad),
          10,
          new Date().toISOString(),
          (outbox as unknown as { key: string }).key,
        );
      let called = 0;
      const status = await outbox.flush({
        fetchImpl: (async () => {
          called++;
          return Response.json({});
        }) as typeof fetch,
        now: Date.now() + 60_000,
      });
      assert.equal(called, 0);
      assert.equal(status.pendingForSource, 1);
    } finally {
      outbox.close();
    }
  } finally {
    f.cleanup();
  }
});

test("two-process public publish keeps one immutable pending while lease is held", {
  timeout: 20_000,
}, async () => {
  const f = await fixture();
  const node = process.execPath;
  const marker = join(f.temp, "request.arrived");
  const release = join(f.temp, "request.release");
  const calls: Array<Record<string, unknown>> = [];
  const server = (await import("node:http")).createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const parsed = JSON.parse(body) as Record<string, unknown>;
    calls.push(parsed);
    writeFileSync(marker, "1");
    const start = Date.now();
    while (!existsSync(release)) {
      if (Date.now() - start > 8_000) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        schema_version: 1,
        project_id: PROJECT,
        source_id: SOURCE,
        revision_id: "30000000-0000-4000-8000-000000000001",
        revision_digest: `sha256:${"c".repeat(64)}`,
        status: "inventory_ready",
        duplicate: calls.length > 1,
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  // point binding at local server
  const link = JSON.parse(readFileSync(projectLinkFile(f.root), "utf8")) as Record<string, unknown>;
  (link.service as Record<string, unknown>).url = `http://127.0.0.1:${port}`;
  writeFileSync(projectLinkFile(f.root), `${JSON.stringify(link)}\n`);

  const childScript = join(f.temp, "child.mjs");
  writeFileSync(
    childScript,
    `
import { publishProjectContext } from ${JSON.stringify(join(process.cwd(), "server/project-context-delivery.ts"))};
const root = process.argv[2];
const home = process.argv[3];
process.env.QUOLI_HOME = home;
const r = await publishProjectContext(root, { now: () => Date.now() });
process.stdout.write(JSON.stringify({ pendingForSource: r.pendingForSource, sequence: r.sequence, digest: r.lastPublishedDigest ?? null }));
`,
  );

  type Child = {
    kill: () => void;
    done: Promise<{ code: number | null; out: string; err: string }>;
  };
  const children: Child[] = [];
  const runChild = async (): Promise<Child> => {
    const { spawn } = await import("node:child_process");
    const child = spawn(node, ["--import", "tsx", childScript, f.root, process.env.QUOLI_HOME!], {
      cwd: process.cwd(),
      env: { ...process.env, QUOLI_HOME: process.env.QUOLI_HOME! },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => {
      out += String(d);
    });
    child.stderr.on("data", (d) => {
      err += String(d);
    });
    const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) =>
      child.on("close", (code) => resolve({ code, out, err })),
    );
    const handle: Child = {
      kill: () => {
        try {
          child.kill("SIGKILL");
        } catch {}
      },
      done,
    };
    children.push(handle);
    return handle;
  };

  const waitFor = async (
    name: string,
    done: Promise<{ code: number | null; out: string; err: string }>,
    ms: number,
  ) => {
    let timer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      done,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (result === "timeout") throw new Error(`${name} timed out`);
    return result;
  };

  try {
    const c1 = await runChild();
    const start = Date.now();
    while (!existsSync(marker)) {
      if (Date.now() - start > 8_000) throw new Error("first request did not arrive");
      await new Promise((r) => setTimeout(r, 25));
    }

    const c2 = await runChild();
    // Observed barrier: while the first HTTP request is held, child2 must complete without sending.
    const r2 = await waitFor("child2", c2.done, 5_000);
    assert.equal(r2.code, 0, r2.err || r2.out);

    assert.equal(calls.length, 1);
    const sent = calls[0] as {
      p_client_sequence?: unknown;
      p_client_recorded_at?: unknown;
      p_manifest?: unknown;
      p_credential?: unknown;
    };
    assert.equal(sent.p_client_sequence, 1);
    assert.equal(typeof sent.p_client_recorded_at, "string");
    assert.equal(typeof sent.p_credential, "string"); // request shape includes credential; do not print body

    const dbPath = projectLinkFile(f.root).replace(/\.json$/, ".context.db");
    const db = new (await import("node:sqlite")).DatabaseSync(dbPath);
    try {
      const row = db
        .prepare(
          "SELECT sequence, recorded_at, manifest FROM pending WHERE project_id=? AND source_id=?",
        )
        .all(PROJECT, SOURCE) as Array<{ sequence: number; recorded_at: string; manifest: string }>;
      assert.equal(row.length, 1);
      assert.equal(row[0].sequence, 1);
      assert.equal(row[0].recorded_at, sent.p_client_recorded_at);
      assert.equal(row[0].manifest, JSON.stringify(sent.p_manifest));
    } finally {
      db.close();
    }

    const out2 = JSON.parse(r2.out.trim()) as {
      pendingForSource: number;
      sequence: number;
      digest: string | null;
    };
    assert.equal(out2.sequence, 1);
    assert.equal(out2.pendingForSource, 1);
    assert.equal(out2.digest, null);

    // Release the first request only after child2 completion and state assertions.
    writeFileSync(release, "1");
    const r1 = await waitFor("child1", c1.done, 5_000);
    assert.equal(r1.code, 0, r1.err || r1.out);

    const out1 = JSON.parse(r1.out.trim()) as {
      pendingForSource: number;
      sequence: number;
      digest: string | null;
    };
    assert.equal(out1.sequence, 1);
    assert.equal(out1.pendingForSource, 0);
    assert.equal(calls.length, 1);

    const db2 = new (await import("node:sqlite")).DatabaseSync(dbPath);
    try {
      const row = db2
        .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
        .get(PROJECT, SOURCE) as { n: number };
      assert.equal(Number(row.n), 0);
    } finally {
      db2.close();
    }
  } finally {
    try {
      writeFileSync(release, "1");
    } catch {}
    for (const c of children) c.kill();
    await Promise.allSettled(children.map((c) => c.done));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    rmSync(marker, { force: true });
    rmSync(release, { force: true });
    f.cleanup();
  }
});
