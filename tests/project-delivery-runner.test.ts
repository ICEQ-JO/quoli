import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runProjectDeliveryRunner } from "../server/project-delivery-runner.ts";
import {
  linkProject,
  loadProjectLink,
  PROJECT_CONSENT,
  projectLinkFile,
} from "../server/project-link.ts";
import { ProjectOutbox } from "../server/project-outbox.ts";
import { installProjectCapture } from "../server/project-setup.ts";
import type { ProjectBatch } from "../shared/project-delivery.ts";

const PROJECT = "10000000-0000-4000-8000-000000000001";
const SOURCE = "20000000-0000-4000-8000-000000000001";
const CODE = `qc_${"a".repeat(48)}`;
const CREDENTIAL = `qp_${"b".repeat(64)}`;

interface RequestBody {
  p_project_id: string;
  p_source_id: string;
  p_credential: string;
  p_batch: ProjectBatch;
}
const ack = (body: RequestBody) => ({
  schema_version: 1,
  project_id: body.p_project_id,
  source_id: body.p_source_id,
  acknowledged: body.p_batch.events.map((e) => e.event_id),
});

async function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "quoli-watch-"));
  const root = join(temp, "repo");
  const home = join(temp, "home");
  execFileSync("git", ["init", "-q", root]);
  const oldHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = home;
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
  installProjectCapture(root, { delivery: true });
  return {
    root,
    home,
    temp,
    payload: (extra = {}) => ({
      session_id: "synthetic-session",
      hook_event_name: "UserPromptSubmit",
      cwd: root,
      ...extra,
    }),
    env: { ...process.env, HOME: home, QUOLI_HOME: home, QUOLI_NO_UPDATE_CHECK: "1" },
    cleanup() {
      if (oldHome === undefined) delete process.env.QUOLI_HOME;
      else process.env.QUOLI_HOME = oldHome;
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

function cli() {
  return fileURLToPath(new URL("../server/cli.ts", import.meta.url));
}

test("watch drains pre-admitted offline queue after receiver becomes available with no hook event (spawned CLI)", async () => {
  const f = await fixture();
  const bodies: RequestBody[] = [];
  const attempts: { at: number; mode: string }[] = [];
  let mode: "offline" | "online" = "offline";
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      attempts.push({ at: Date.now(), mode });
      if (mode === "offline") {
        res.statusCode = 503;
        res.end("offline");
        return;
      }
      const body = JSON.parse(raw) as RequestBody;
      bodies.push(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(ack(body)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  try {
    // Point link at the local receiver.
    const link = loadProjectLink(f.root);
    assert.ok(link);
    const linkFile = projectLinkFile(f.root);
    const updated = {
      ...link,
      service: { url: `http://127.0.0.1:${port}`, publishableKey: "public-synthetic" },
    };
    const fs = await import("node:fs");
    fs.writeFileSync(linkFile, JSON.stringify(updated));

    const outbox = new ProjectOutbox(f.root);
    const id = outbox.enqueue(f.payload({ prompt: "hello" }));
    outbox.close();

    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), cli(), "project", "watch", f.root],
      { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));

    // Let it see offline state then flip receiver on.
    await new Promise((r) => setTimeout(r, 1200));
    mode = "online";

    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (bodies.length > 0) {
        const outbox2 = new ProjectOutbox(f.root);
        const status = outbox2.status();
        outbox2.close();
        if (status.pendingForSource === 0) break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    child.kill("SIGTERM");
    const exit = await new Promise<number | null>((r) => child.on("close", (code) => r(code)));
    assert.equal(bodies.length >= 1, true, `expected delivery, stderr=${stderr}`);
    assert.equal(bodies[0].p_batch.events[0].event_id, id);
    assert.equal(bodies[0].p_batch.events[0].source_sequence, 1);
    assert.equal(bodies[0].p_batch.schema_version, 1);
    const offline = attempts.filter((a) => a.mode === "offline");
    const online = attempts.filter((a) => a.mode === "online");
    assert.equal(
      offline.length >= 1,
      true,
      `expected offline attempt: ${JSON.stringify(attempts)}`,
    );
    assert.equal(online.length >= 1, true);
    assert.equal(
      online[0].at - offline[0].at >= 800,
      true,
      `retry bypassed backoff: ${JSON.stringify(attempts)}`,
    );
    const outbox3 = new ProjectOutbox(f.root);
    const final = outbox3.status();
    outbox3.close();
    assert.equal(final.pendingForSource, 0);
    assert.equal(final.blocked, false);
    // No hook event was sent; only the watcher ran.
    assert.match(stdout, /"watching":true/);
    assert.equal(exit === 0 || exit === null, true, `stderr=${stderr} stdout=${stdout}`);
  } finally {
    server.close();
    f.cleanup();
  }
});

test("runner waits on lease contention and does not spin (module)", async () => {
  const f = await fixture();
  try {
    const outbox = new ProjectOutbox(f.root);
    outbox.enqueue(f.payload());
    // Hold the lease as another consumer.
    outbox.db
      .prepare(
        "UPDATE delivery SET lease='other', lease_until=? WHERE project_id=? AND source_id=?",
      )
      .run(Date.now() + 60_000, PROJECT, SOURCE);
    outbox.close();

    let fetchCalls = 0;
    const statuses: number[] = [];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 700);
    const code = await runProjectDeliveryRunner(f.root, {
      pollMs: 250,
      signal: ac.signal,
      fetchImpl: (async () => {
        fetchCalls++;
        return new Response("no", { status: 500 });
      }) as typeof fetch,
      onStatus: (s) => statuses.push(s.pendingForSource),
    });
    clearTimeout(timer);
    assert.equal(code, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(statuses.length >= 1, true);
    assert.equal(statuses.length <= 8, true, `too many polls: ${statuses.length}`);

    const outbox2 = new ProjectOutbox(f.root);
    const status = outbox2.status();
    outbox2.close();
    assert.equal(status.pendingForSource, 1);
  } finally {
    f.cleanup();
  }
});

test("empty queue stays alive past two poll periods then stops on SIGTERM (spawned CLI)", async () => {
  const f = await fixture();
  try {
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), cli(), "project", "watch", f.root],
      { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    await new Promise((r) => setTimeout(r, 4500));
    assert.equal(child.exitCode, null, `watch exited early: ${stderr} ${stdout}`);
    child.kill("SIGTERM");
    const exit = await new Promise<number | null>((resolve, reject) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`watch did not exit: ${stderr} ${stdout}`));
      }, 5000);
      child.on("close", (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    assert.equal(exit, 0, `stderr=${stderr} stdout=${stdout}`);
    const lines = stdout.trim().split("\n").filter(Boolean);
    assert.equal(lines.length <= 2, true, `spun output: ${stdout}`);
  } finally {
    f.cleanup();
  }
});

test("policy removal/local-mode/binding replacement stop without transmit (spawned CLI)", async () => {
  const f = await fixture();
  const bodies: RequestBody[] = [];
  const replacementBodies: RequestBody[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      bodies.push(JSON.parse(raw) as RequestBody);
      res.statusCode = 503;
      res.end("offline");
    });
  });
  const replacementServer = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      replacementBodies.push(JSON.parse(raw) as RequestBody);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(ack(JSON.parse(raw) as RequestBody)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => replacementServer.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const replacementPort = (replacementServer.address() as { port: number }).port;
  const fs = await import("node:fs");
  const policyFile = join(
    f.home,
    "project-capture",
    `${(await import("node:crypto")).createHash("sha256").update(f.root).digest("hex")}.json`,
  );
  const writeLink = (value: unknown) =>
    fs.writeFileSync(projectLinkFile(f.root), JSON.stringify(value));
  try {
    const link = loadProjectLink(f.root);
    assert.ok(link);
    const base = {
      ...link,
      service: { url: `http://127.0.0.1:${port}`, publishableKey: "public-synthetic" },
    };
    writeLink(base);

    const runWatch = () => {
      const child = spawn(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), cli(), "project", "watch", f.root],
        { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      return { child, out: () => stdout + stderr };
    };
    const waitExit = async (child: ReturnType<typeof spawn>, label: string) => {
      const code = await new Promise<number | null>((resolve, reject) => {
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`${label} did not exit`));
        }, 8000);
        child.on("close", (c) => {
          clearTimeout(t);
          resolve(c);
        });
      });
      return code;
    };

    // Policy removal while idle.
    {
      const w = runWatch();
      await new Promise((r) => setTimeout(r, 500));
      fs.rmSync(policyFile);
      const code = await waitExit(w.child, "policy removal");
      assert.notEqual(code, 0, w.out());
    }

    // Local-mode switch while idle.
    installProjectCapture(f.root, { delivery: true });
    {
      const w = runWatch();
      await new Promise((r) => setTimeout(r, 500));
      installProjectCapture(f.root, { delivery: false });
      const code = await waitExit(w.child, "local mode");
      assert.notEqual(code, 0, w.out());
    }

    // Binding replacements before a retry can transmit.
    installProjectCapture(f.root, { delivery: true });
    const variants = [
      { ...base, sourceId: "20000000-0000-4000-8000-000000000099" },
      { ...base, credential: `qp_${"c".repeat(64)}` },
      {
        ...base,
        service: { url: `http://127.0.0.1:${replacementPort}`, publishableKey: "public-synthetic" },
      },
      { ...base, service: { url: `http://127.0.0.1:${port}`, publishableKey: "other-key" } },
    ];
    for (const variant of variants) {
      // Reset queue/link to a known pending state.
      try {
        const existing = new ProjectOutbox(f.root);
        existing.db.exec("DELETE FROM pending; DELETE FROM delivery;");
        existing.close();
      } catch {}
      writeLink(base);
      const outbox = new ProjectOutbox(f.root);
      outbox.enqueue(f.payload());
      outbox.close();

      const w = runWatch();
      await new Promise((r) => setTimeout(r, 500));
      writeLink(variant);
      const code = await waitExit(w.child, "binding replacement");
      assert.notEqual(code, 0, w.out());
      assert.equal(replacementBodies.length, 0, "replacement destination received data");
    }

    // Original server may have seen failed attempts (503) from the original binding, but no successful ack path exists in this test.
    // The important assertion is no transmit to replacement and no successful delivery to original after replacement.
    assert.equal(replacementBodies.length, 0);
  } finally {
    server.close();
    replacementServer.close();
    f.cleanup();
  }
});

test("watch rejects malformed args and unlinked repo (spawned CLI)", async () => {
  const f = await fixture();
  try {
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        ["--import", import.meta.resolve("tsx"), cli(), "project", ...args],
        {
          cwd: f.root,
          env: f.env,
          encoding: "utf8",
          timeout: 20_000,
        },
      );

    const bad = run("watch");
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Usage:/);

    const missing = run("watch", join(f.temp, "nope"));
    assert.notEqual(missing.status, 0);

    const temp2 = mkdtempSync(join(tmpdir(), "quoli-watch-nolink-"));
    const root2 = join(temp2, "repo");
    execFileSync("git", ["init", "-q", root2]);
    const unlinked = run("watch", root2);
    assert.notEqual(unlinked.status, 0);
    rmSync(temp2, { recursive: true, force: true });
  } finally {
    f.cleanup();
  }
});

test("watch stops on SIGINT (spawned CLI)", async () => {
  const f = await fixture();
  try {
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), cli(), "project", "watch", f.root],
      { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let err = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c) => (err += c));
    await new Promise((r) => setTimeout(r, 600));
    child.kill("SIGINT");
    const exit = await new Promise<number | null>((resolve, reject) => {
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`watch did not exit on SIGINT: ${err}`));
      }, 5000);
      child.on("close", (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    assert.equal(exit, 0, `stderr=${err}`);
  } finally {
    f.cleanup();
  }
});
