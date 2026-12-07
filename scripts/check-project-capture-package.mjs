import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { linkProject, PROJECT_CONSENT, projectLinkFile } from "../server/project-link.ts";
import { ProjectOutbox } from "../server/project-outbox.ts";

// Synthetic POSIX package acceptance; no real project evidence or hosted requests.
assert.notEqual(process.platform, "win32", "This shell-invocation smoke requires POSIX");
const temp = mkdtempSync(join(tmpdir(), "quoli-package-capture-"));
const root = join(temp, "repo with space'and$(false)");
const installHome = join(temp, "install home'and$(false)");
const wrongHome = join(temp, "runtime-wrong-home");
const serverDir = join(temp, "package", "server");
const release = process.argv[2] ?? fileURLToPath(new URL("../release", import.meta.url));
cpSync(join(release, "server"), serverDir, { recursive: true });
const cli = join(serverDir, "cli.mjs");
const requests = [];
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  assert.equal(req.url, "/rest/v1/rpc/project_ingest");
  requests.push(body);
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      schema_version: 1,
      project_id: body.p_project_id,
      source_id: body.p_source_id,
      acknowledged: body.p_batch.events.map((e) => e.event_id),
    }),
  );
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
await new Promise((r) => server.close(r));
const marker = join(temp, "external-fetch");
const preload = join(temp, "guard.mjs");
writeFileSync(
  preload,
  `import {writeFileSync} from 'node:fs';const original=globalThis.fetch;globalThis.fetch=(input,...args)=>{const url=new URL(typeof input==='string'?input:input.url);if(url.hostname!=='127.0.0.1'){writeFileSync(${JSON.stringify(marker)},url.origin);throw new Error('external fetch blocked');}return original(input,...args);};`,
);
const baseEnv = {
  ...process.env,
  HOME: join(temp, "isolated-home"),
  QUOLI_HOME: installHome,
  QUOLI_NO_UPDATE_CHECK: "",
  QUOLI_UPDATED: "",
  NODE_OPTIONS: `--import=${preload}`,
};
function run(args, input, env = baseEnv, shell = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(shell ? "/bin/sh" : process.execPath, shell ? ["-c", args] : args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 20000,
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (b) => (stdout += b));
    child.stderr.on("data", (b) => (stderr += b));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? "");
  });
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
let queue;
let watcher;
let watcherExit;
try {
  execFileSync("git", ["init", "-q", root]);
  process.env.QUOLI_HOME = installHome;
  const credential = `qp_${"b".repeat(64)}`;
  await linkProject(
    root,
    "10000000-0000-4000-8000-000000000001",
    `qc_${"a".repeat(48)}`,
    PROJECT_CONSENT,
    { url: `http://127.0.0.1:${port}`, publishableKey: "public-synthetic" },
    {
      fetchImpl: async () =>
        Response.json({
          project_id: "10000000-0000-4000-8000-000000000001",
          source_id: "20000000-0000-4000-8000-000000000001",
          project_name: "Synthetic",
          credential,
        }),
    },
  );
  const setup = await run([cli, "project", "setup", root, "--delivery"]);
  assert.equal(setup.status, 0, setup.stderr);
  const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
  const command = settings.hooks.UserPromptSubmit.at(-1).hooks[0].command;
  const began = Date.now();
  const hook = await run(
    command,
    JSON.stringify({
      session_id: "synthetic",
      hook_event_name: "UserPromptSubmit",
      cwd: root,
      agent: "pi",
      prompt: `sk-${"x".repeat(30)} ${credential}`,
      transcript_path: "/private/synthetic-transcript",
    }),
    { ...baseEnv, HOME: join(temp, "other-home"), QUOLI_HOME: wrongHome },
    true,
  );
  const hookMs = Date.now() - began;
  assert.equal(hook.status, 0);
  assert.equal(hook.stdout, "");
  assert.equal(hook.stderr, "");
  assert(hookMs < 5000);
  queue = new ProjectOutbox(root);
  assert.equal(queue.status().pending, 1);
  const event = queue.db.prepare("SELECT * FROM pending").get();
  const payload = JSON.parse(event.payload);
  assert.equal(event.agent, "claude-code");
  assert.equal(payload.cwd, ".");
  assert.equal(payload.prompt, "[redacted] [redacted]");
  assert.equal(payload.transcript_path, undefined);
  const dbName = basename(projectLinkFile(root).replace(/\.json$/, ".outbox.db"));
  assert.equal(existsSync(join(wrongHome, "project-connections", dbName)), false);
  let state = queue.status();
  const deadline = Date.now() + 5000;
  while (!state.lastError && Date.now() < deadline) {
    await pause(50);
    state = queue.status();
  }
  assert.equal(state.lastError, "network");
  assert.equal(state.pending, 1);
  assert.equal(queue.db.prepare("SELECT lease FROM delivery").get().lease, null);
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  await pause(Math.max(0, state.retryAt - Date.now() + 25));
  const flush = await run([cli, "project", "flush", root]);
  assert.equal(flush.status, 0, flush.stderr || flush.stdout);
  assert.equal(JSON.parse(flush.stdout).pending, 0);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].p_batch.events[0].event_id, event.event_id);
  assert.equal(requests[0].p_batch.events[0].source_sequence, event.sequence);
  assert.equal(existsSync(marker), false, "project command attempted mutable external fetch");
  await new Promise((r) => server.close(r));
  const watchedId = queue.enqueue({
    session_id: "synthetic-idle",
    hook_event_name: "UserPromptSubmit",
    cwd: root,
    prompt: "synthetic idle retry",
  });
  watcher = spawn(process.execPath, [cli, "project", "watch", root], {
    env: baseEnv,
    stdio: "ignore",
  });
  watcherExit = new Promise((resolve, reject) => {
    watcher.on("error", reject);
    watcher.on("close", (code, signal) => resolve({ code, signal }));
  });
  const offlineDeadline = Date.now() + 5000;
  while (!queue.status().lastError && Date.now() < offlineDeadline) await pause(50);
  assert.equal(queue.status().lastError, "network");
  assert.equal(queue.status().pendingForSource, 1);
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  const watchDeadline = Date.now() + 15000;
  while (queue.status().pendingForSource && Date.now() < watchDeadline) await pause(50);
  assert.equal(queue.status().pendingForSource, 0, "packaged watch failed to retry idle evidence");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].p_batch.events[0].event_id, watchedId);
  await pause(4200);
  assert.equal(watcher.exitCode, null, "packaged foreground watch exited while idle");
  watcher.kill("SIGTERM");
  const stopTimeout = setTimeout(() => watcher?.kill("SIGKILL"), 12000);
  const stopped = await watcherExit;
  clearTimeout(stopTimeout);
  assert.deepEqual(stopped, { code: 0, signal: null });
  watcher = undefined;
  assert.equal(existsSync(marker), false, "watch attempted mutable external fetch");
  const remove = await run([cli, "project", "remove", root]);
  assert.equal(remove.status, 0);
  assert(existsSync(projectLinkFile(root)));
  assert.equal(queue.status().pending, 0);
  const oldHook = await run(
    command,
    JSON.stringify({ session_id: "after-remove", hook_event_name: "UserPromptSubmit", cwd: root }),
    baseEnv,
    true,
  );
  assert.equal(oldHook.status, 0);
  assert.equal(queue.status().pending, 0);
  assert.equal(requests.length, 2);
  console.log(
    JSON.stringify({
      ok: true,
      hookMs,
      offlineQueued: true,
      installHomeBound: true,
      agent: "claude-code",
      redacted: true,
      sameUuidAcknowledged: true,
      packagedIdleRetry: true,
      mutableFetches: 0,
      removeRetainedEvidence: true,
    }),
  );
} finally {
  if (watcher) {
    watcher.kill("SIGTERM");
    const killer = setTimeout(() => watcher?.kill("SIGKILL"), 12000);
    await watcherExit;
    clearTimeout(killer);
  }
  queue?.close();
  if (server.listening) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await pause(200);
  rmSync(temp, { recursive: true, force: true });
}
