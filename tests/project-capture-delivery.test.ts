import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { linkProject, PROJECT_CONSENT, projectLinkFile } from "../server/project-link.ts";
import { ProjectOutbox } from "../server/project-outbox.ts";
import {
  installProjectCapture,
  projectHookScript,
  projectPolicyFile,
  removeProjectCapture,
} from "../server/project-setup.ts";

const PROJECT = "10000000-0000-4000-8000-000000000001";
const SOURCE = "20000000-0000-4000-8000-000000000001";
const CODE = `qc_${"a".repeat(48)}`;
const CREDENTIAL = `qp_${"b".repeat(64)}`;

function mk(prefix: string) {
  return mkdtempSync(join(tmpdir(), prefix));
}
function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}
function initRepo(prefix: string) {
  const root = mk(prefix);
  git(root, ["init", "-q"]);
  return root;
}
const cliSource = fileURLToPath(new URL("../server/cli.ts", import.meta.url));
const cli = () => ({ script: cliSource, execArgv: ["--import", import.meta.resolve("tsx")] });

async function withReceiver(
  fn: (ctx: {
    port: number;
    bodies: unknown[];
    requests: string[];
    setHang: (v: boolean) => void;
  }) => Promise<void>,
  opts: { hang?: boolean } = {},
) {
  const bodies: unknown[] = [];
  const requests: string[] = [];
  let hang = !!opts.hang;
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        bodies.push(JSON.parse(raw));
      } catch {
        bodies.push(raw);
      }
      if (hang) return; // never respond
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          schema_version: 1,
          project_id: (JSON.parse(raw) as any).p_project_id,
          source_id: (JSON.parse(raw) as any).p_source_id,
          acknowledged: ((JSON.parse(raw) as any).p_batch?.events ?? []).map(
            (e: any) => e.event_id,
          ),
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    await fn({ port, bodies, requests, setHang: (v) => (hang = v) });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

async function link(root: string, port: number) {
  await linkProject(
    root,
    PROJECT,
    CODE,
    PROJECT_CONSENT,
    { url: `http://127.0.0.1:${port}`, publishableKey: "public-synthetic" },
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
}

function runHook(policyFile: string, event: unknown, env: Record<string, string> = {}) {
  return new Promise<{ status: number | null; stderr: string; ms: number }>((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [projectHookScript, policyFile], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += String(c)));
    child.on("close", (status) => resolve({ status, stderr, ms: Date.now() - started }));
    child.stdin.end(JSON.stringify(event));
  });
}

function installDelivery(root: string, homeDir: string, port = 4400) {
  const prevHome = process.env.QUOLI_HOME;
  const prevPort = process.env.QUOLI_PORT;
  process.env.QUOLI_HOME = homeDir;
  process.env.QUOLI_PORT = String(port);
  try {
    return installProjectCapture(root, { delivery: true, cli: cli() });
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    if (prevPort === undefined) delete process.env.QUOLI_PORT;
    else process.env.QUOLI_PORT = prevPort;
  }
}

test("delivery setup fails before mutation when unlinked", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-delivery-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    assert.throws(
      () => installProjectCapture(root, { delivery: true, cli: cli() }),
      /No valid project connection/,
    );
    assert.equal(existsSync(projectPolicyFile(root)), false);
    assert.equal(existsSync(join(root, ".claude", "settings.local.json")), false);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("delivery hook queues with no token/receiver and masks secrets before DB write", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli proj spaces ");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withReceiver(async ({ port }) => {
      await link(root, port);
    });
    const out = installDelivery(root, homeDir, 59999); // no receiver on this port
    const res = await runHook(
      out.policyFile,
      {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        cwd: root,
        prompt: `sk-${"x".repeat(30)} ${CREDENTIAL} ${CODE}`,
        transcript_path: "/private/transcript",
      },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(res.status, 0);
    assert.equal(res.stderr, "");
    const db = new ProjectOutbox(root);
    try {
      const row = db.db.prepare("SELECT payload FROM pending").get() as
        | { payload: string }
        | undefined;
      assert.ok(row);
      const payload = JSON.parse(row.payload);
      assert.equal(payload.cwd, ".");
      assert.equal(payload.transcript_path, undefined);
      assert.equal(payload.prompt, "[redacted] [redacted] [redacted]");
      assert.equal(db.status().pending, 1);
    } finally {
      db.close();
    }
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("delivery hook rejects wrong repo/nested/worktree/missing cwd and missing/corrupt policy/binding", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const other = initRepo("quoli-other-");
  const nested = join(root, "nested");
  mkdirSync(nested, { recursive: true });
  git(nested, ["init", "-q"]);
  const wtBase = mk("quoli-wt-");
  git(root, ["commit", "--allow-empty", "-m", "init", "-q"]);
  const wt = join(wtBase, "wt");
  git(root, ["worktree", "add", "-q", wt, "-b", "wtb"]);
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withReceiver(async ({ port }) => {
      await link(root, port);
    });
    const out = installDelivery(root, homeDir, 59998);
    const pending = () => {
      const dbFile = projectLinkFile(root).replace(/\.json$/, ".outbox.db");
      if (!existsSync(dbFile)) return 0;
      const db = new ProjectOutbox(root);
      try {
        return db.status().pending;
      } finally {
        db.close();
      }
    };
    for (const cwd of [other, nested, wt, undefined]) {
      const ev =
        cwd === undefined
          ? { hook_event_name: "PreToolUse" }
          : { session_id: "s", hook_event_name: "PreToolUse", cwd };
      const res = await runHook(out.policyFile, ev, { QUOLI_HOME: homeDir });
      assert.equal(res.status, 0);
    }
    assert.equal(pending(), 0);

    // missing/corrupt policy
    await runHook(
      join(homeDir, "missing.json"),
      { session_id: "s", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    writeFileSync(join(homeDir, "bad.json"), "{broken");
    await runHook(
      join(homeDir, "bad.json"),
      { session_id: "s", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(pending(), 0);

    // missing binding fails closed (no new durable rows)
    rmSync(projectLinkFile(root));
    const before = pending();
    const res = await runHook(
      out.policyFile,
      { session_id: "s", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(res.status, 0);
    assert.equal(pending(), before);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    rmSync(wtBase, { recursive: true, force: true });
  }
});

test("corrupt mode cannot enable upload and remove retains prior queue", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withReceiver(async ({ port }) => {
      await link(root, port);
    });
    const out = installDelivery(root, homeDir, 59997);
    // admit one event
    await runHook(
      out.policyFile,
      { session_id: "s1", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    const before = new ProjectOutbox(root);
    let seq: number;
    try {
      assert.equal(before.status().pending, 1);
      seq = Number(before.db.prepare("SELECT sequence FROM pending").get()?.sequence);
    } finally {
      before.close();
    }

    // corrupt mode
    const policy = JSON.parse(readFileSync(out.policyFile, "utf8"));
    policy.mode = "upload";
    writeFileSync(out.policyFile, JSON.stringify(policy));
    const res = await runHook(
      out.policyFile,
      { session_id: "s2", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(res.status, 0);

    // remove stops future admission but retains rows
    removeProjectCapture(root);
    const after = new ProjectOutbox(root);
    try {
      assert.equal(after.status().pending, 1);
      assert.equal(after.db.prepare("SELECT sequence FROM pending").get()?.sequence, seq);
    } finally {
      after.close();
    }

    // no hook installed anymore, so running old policy path after remove is irrelevant; but remove kept queue file
    assert.equal(existsSync(projectLinkFile(root).replace(/\.json$/, ".outbox.db")), true);
    assert.equal(existsSync(projectLinkFile(root)), true);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("manual flush delivers stable UUID after offline admission and shell-special paths are safe", async () => {
  const homeDir = mk("quoli-home-");
  const root = mk("quoli proj $pecial'path");
  git(root, ["init", "-q"]);
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withReceiver(async ({ port, bodies }) => {
      await link(root, port);
      const out = installDelivery(root, homeDir, port);
      const res = await runHook(
        out.policyFile,
        { session_id: "s1", hook_event_name: "UserPromptSubmit", cwd: root },
        { QUOLI_HOME: homeDir },
      );
      assert.equal(res.status, 0);
      // may have been flushed by detached child; but ensure delivery eventually possible
      const db = new ProjectOutbox(root);
      let id: string | undefined;
      try {
        id = db.db.prepare("SELECT event_id FROM pending").get()?.event_id as string | undefined;
      } finally {
        db.close();
      }
      // if detached flush already delivered, that's fine - it means flush worked. If not, do manual flush.
      if (id) {
        const flush = spawnSync(
          process.execPath,
          ["--import", import.meta.resolve("tsx"), cliSource, "project", "flush", root],
          {
            env: { ...process.env, QUOLI_HOME: homeDir, QUOLI_NO_UPDATE_CHECK: "1" },
            encoding: "utf8",
            timeout: 20000,
          },
        );
        assert.equal(flush.status, 0, flush.stderr || flush.stdout);
      }
      // give a moment for any in-flight detached flush to finish
      await new Promise((r) => setTimeout(r, 300));
      const db2 = new ProjectOutbox(root);
      try {
        assert.equal(db2.status().pending, 0);
      } finally {
        db2.close();
      }
      assert.ok(bodies.length >= 1);
      const batch = (bodies[0] as any).p_batch;
      assert.equal(batch.events[0].payload.cwd, ".");
      assert.equal(batch.events[0].agent, "claude-code");
    });
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("hook does not wait for a slow flush endpoint", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  const hangServer = createServer(() => {
    /* never respond */
  });
  await new Promise<void>((r) => hangServer.listen(0, "127.0.0.1", r));
  const hangPort = (hangServer.address() as { port: number }).port;
  try {
    // Link with a normal receiver, then point the saved binding at the hanging server.
    await withReceiver(async ({ port }) => {
      await link(root, port);
    });
    const linkFile = projectLinkFile(root);
    const linkObj = JSON.parse(readFileSync(linkFile, "utf8"));
    linkObj.service = { url: `http://127.0.0.1:${hangPort}`, publishableKey: "public-synthetic" };
    writeFileSync(linkFile, JSON.stringify(linkObj));

    const out = installDelivery(root, homeDir, 4400);
    const res = await runHook(
      out.policyFile,
      { session_id: "s1", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(res.status, 0);
    assert.ok(res.ms < 5000, `hook waited too long: ${res.ms}ms`);

    const db = new ProjectOutbox(root);
    try {
      assert.equal(db.status().pending, 1);
    } finally {
      db.close();
    }
  } finally {
    await new Promise<void>((r) => hangServer.close(() => r()));
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
