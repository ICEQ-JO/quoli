import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
  git(root, ["config", "user.name", "Quoli Test"]);
  git(root, ["config", "user.email", "quoli-test@example.invalid"]);
  return root;
}
const cliSource = fileURLToPath(new URL("../server/cli.ts", import.meta.url));

function run(
  cmd: string,
  args: string[],
  opts: {
    env?: Record<string, string | undefined>;
    input?: string;
    timeout?: number;
    cwd?: string;
  },
) {
  return new Promise<{ status: number | null; stdout: string; stderr: string; ms: number }>(
    (resolve) => {
      const started = Date.now();
      const child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...opts.env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += String(c)));
      child.stderr.on("data", (c) => (stderr += String(c)));
      const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeout ?? 20000);
      child.on("close", (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr, ms: Date.now() - started });
      });
      if (opts.input !== undefined) child.stdin.end(opts.input);
      else child.stdin.end();
    },
  );
}

async function withReceiver(
  fn: (ctx: {
    port: number;
    bodies: unknown[];
    requests: string[];
    setHang: (v: boolean) => void;
    close: () => Promise<void>;
  }) => Promise<void>,
) {
  const bodies: unknown[] = [];
  const requests: string[] = [];
  let hang = false;
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = raw;
      try {
        body = JSON.parse(raw);
      } catch {}
      bodies.push(body);
      if (hang) return;
      res.setHeader("content-type", "application/json");
      const b = body as {
        p_project_id?: string;
        p_source_id?: string;
        p_batch?: { events?: { event_id: string }[] };
      };
      res.end(
        JSON.stringify({
          schema_version: 1,
          project_id: b.p_project_id,
          source_id: b.p_source_id,
          acknowledged: (b.p_batch?.events ?? []).map((e) => e.event_id),
        }),
      );
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  };
  try {
    await fn({ port, bodies, requests, setHang: (v) => (hang = v), close });
  } finally {
    await close();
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

function runHook(policyFile: string, event: unknown, env: Record<string, string | undefined> = {}) {
  return run(process.execPath, [projectHookScript, policyFile], {
    env: { ...process.env, ...env },
    input: JSON.stringify(event),
    timeout: 20000,
  });
}

function installDelivery(root: string, homeDir: string, port = 4400) {
  const prevHome = process.env.QUOLI_HOME;
  const prevPort = process.env.QUOLI_PORT;
  process.env.QUOLI_HOME = homeDir;
  process.env.QUOLI_PORT = String(port);
  try {
    return installProjectCapture(root, { delivery: true });
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    if (prevPort === undefined) delete process.env.QUOLI_PORT;
    else process.env.QUOLI_PORT = prevPort;
  }
}

async function flushCli(root: string, homeDir: string, timeout = 20000) {
  return run(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), cliSource, "project", "flush", root],
    {
      env: { ...process.env, QUOLI_HOME: homeDir, QUOLI_NO_UPDATE_CHECK: "1" },
      timeout,
    },
  );
}

test("delivery setup fails before mutation when unlinked", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-delivery-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    assert.throws(
      () => installProjectCapture(root, { delivery: true }),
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
      const row = db.db.prepare("SELECT payload, agent FROM pending").get() as
        | { payload: string; agent: string }
        | undefined;
      assert.ok(row);
      const payload = JSON.parse(row.payload);
      assert.equal(row.agent, "claude-code");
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
    const r = await runHook(
      out.policyFile,
      { session_id: "s1", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(r.status, 0);
    const before = new ProjectOutbox(root);
    let seq: number;
    try {
      assert.equal(before.status().pending, 1);
      seq = Number(before.db.prepare("SELECT sequence FROM pending").get()?.sequence);
    } finally {
      before.close();
    }

    const policy = JSON.parse(readFileSync(out.policyFile, "utf8"));
    policy.mode = "upload";
    writeFileSync(out.policyFile, JSON.stringify(policy));
    const res = await runHook(
      out.policyFile,
      { session_id: "s2", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(res.status, 0);

    removeProjectCapture(root);
    const after = new ProjectOutbox(root);
    try {
      assert.equal(after.status().pending, 1);
      assert.equal(after.db.prepare("SELECT sequence FROM pending").get()?.sequence, seq);
    } finally {
      after.close();
    }
    assert.equal(existsSync(projectLinkFile(root).replace(/\.json$/, ".outbox.db")), true);
    assert.equal(existsSync(projectLinkFile(root)), true);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("hook uses installation home and enqueues claude-code despite forged agent", async () => {
  const homeDir = mk("quoli-home-");
  const otherHome = mk("quoli-other-home-");
  const root = initRepo("quoli-home-bind-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withReceiver(async ({ port }) => {
      await link(root, port);
    });
    const out = installDelivery(root, homeDir, 59996);

    // Runtime QUOLI_HOME is deliberately different and must not be used.
    const res = await runHook(
      out.policyFile,
      {
        session_id: "s1",
        hook_event_name: "UserPromptSubmit",
        cwd: root,
        agent: "pi",
        prompt: "secret sk-abcdefghijklmnopqrstuvwxyz123456",
      },
      { QUOLI_HOME: otherHome, HOME: otherHome },
    );
    assert.equal(res.status, 0);

    const db = new ProjectOutbox(root);
    try {
      const row = db.db.prepare("SELECT event_id, agent, payload FROM pending").get() as
        | { event_id: string; agent: string; payload: string }
        | undefined;
      assert.ok(row);
      assert.equal(row.agent, "claude-code");
      const payload = JSON.parse(row.payload);
      assert.equal(payload.agent, "pi"); // untrusted payload field preserved, not used as provenance
      assert.equal(payload.prompt, "secret [redacted]");
    } finally {
      db.close();
    }

    // No queue created under the wrong home.
    assert.equal(existsSync(join(otherHome, "project-connections")), false);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(otherHome, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed delivery policy cannot execute arbitrary CLI command", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-canary-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  const canary = join(homeDir, "canary");
  try {
    await withReceiver(async ({ port }) => {
      await link(root, port);
    });
    const out = installDelivery(root, homeDir, 59995);
    // corrupt policy with an old/malicious cli shape
    const policy = JSON.parse(readFileSync(out.policyFile, "utf8"));
    policy.cli = {
      script: process.execPath,
      execArgv: ["-e", `require('fs').writeFileSync(${JSON.stringify(canary)},'x')`],
    };
    writeFileSync(out.policyFile, JSON.stringify(policy));

    const res = await runHook(
      out.policyFile,
      { session_id: "s1", hook_event_name: "PreToolUse", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(res.status, 0);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(existsSync(canary), false);

    // malicious cli field is ignored (hook derives CLI from its own location)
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
    // Link points at a closed port so hook admission succeeds but detached flush fails.
    const deadServer = createServer(() => {});
    await new Promise<void>((r) => deadServer.listen(0, "127.0.0.1", r));
    const deadPort = (deadServer.address() as { port: number }).port;
    await link(root, deadPort);
    await new Promise<void>((r) => deadServer.close(() => r()));

    const out = installDelivery(root, homeDir, deadPort);
    const hookRes = await runHook(
      out.policyFile,
      { session_id: "s1", hook_event_name: "UserPromptSubmit", cwd: root },
      { QUOLI_HOME: homeDir },
    );
    assert.equal(hookRes.status, 0);

    // Wait for detached flush to fail (network) so we can prove retry retains row.
    const deadline = Date.now() + 8000;
    let id: string | undefined;
    let lastError: string | null = null;
    while (Date.now() < deadline) {
      const db = new ProjectOutbox(root);
      try {
        const row = db.db.prepare("SELECT event_id FROM pending ORDER BY sequence LIMIT 1").get() as
          | { event_id: string }
          | undefined;
        const st = db.status();
        id = typeof row?.event_id === "string" ? row.event_id : undefined;
        lastError = typeof st.lastError === "string" ? st.lastError : null;
        if (id && lastError === "network") break;
      } finally {
        db.close();
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(id);
    assert.equal(lastError, "network");

    // Clear retry so manual flush can prove stable redelivery; row must remain.
    const db0 = new ProjectOutbox(root);
    try {
      assert.equal(db0.status().pending, 1);
      db0.db.prepare("UPDATE delivery SET retry_at=0, lease_until=0, lease=NULL").run();
    } finally {
      db0.close();
    }

    await withReceiver(async ({ port, bodies }) => {
      // Point binding at the real receiver.
      const linkFile = projectLinkFile(root);
      const linkObj = JSON.parse(readFileSync(linkFile, "utf8"));
      linkObj.service = { url: `http://127.0.0.1:${port}`, publishableKey: "public-synthetic" };
      writeFileSync(linkFile, JSON.stringify(linkObj));

      const flush = await flushCli(root, homeDir);
      assert.equal(flush.status, 0, flush.stderr || flush.stdout);
      const status = JSON.parse(flush.stdout.trim());
      assert.equal(status.pending, 0);
      assert.equal(status.blocked, false);
      assert.equal(bodies.length, 1);
      const batch = (
        bodies[0] as {
          p_batch: { events: Array<{ event_id: string; payload: Record<string, unknown> }> };
        }
      ).p_batch;
      assert.equal(batch.events.length, 1);
      assert.equal(batch.events[0].event_id, id);
      assert.equal(batch.events[0].payload.cwd, ".");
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
  const sockets = new Set<import("node:net").Socket>();
  const hangServer = createServer(() => {
    /* never respond */
  });
  hangServer.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => hangServer.listen(0, "127.0.0.1", r));
  const hangPort = (hangServer.address() as { port: number }).port;
  try {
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
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => hangServer.close(() => r()));
    // give detached flush child time to exit after socket destruction
    await new Promise((r) => setTimeout(r, 300));
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
