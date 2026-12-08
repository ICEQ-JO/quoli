import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Synthetic disposable-local gateway check. No real project data, no external API calls.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = join(ROOT, "release");
const MIGRATIONS = [
  join(ROOT, "supabase/migrations/20261207090000_project_connections.sql"),
  join(ROOT, "supabase/migrations/20261207100000_project_ingest.sql"),
  join(ROOT, "supabase/migrations/20261207110000_project_evidence_read.sql"),
  join(ROOT, "supabase/migrations/20261207120000_project_sessions.sql"),
  join(ROOT, "supabase/migrations/20261207130000_project_review_state.sql"),
  join(ROOT, "supabase/migrations/20261207140000_project_context_manifest.sql"),
  join(ROOT, "supabase/migrations/20261208100000_project_context_file_blobs.sql"),
];
const BOOTSTRAP = join(ROOT, "supabase/tests/fixtures/project_gateway_bootstrap.sql");
const PGRST_IMAGE = "postgrest/postgrest:v12.2.12"; // pinned; v12 config/JWT docs cited in docs/project-gateway-check.md
const PG_IMAGE = "postgres:15-alpine"; // Postgres 15 as required

for (const name of [
  "QUOLI_PG_CONTAINER",
  "QUOLI_PGRST_CONTAINER",
  "QUOLI_GATEWAY_NETWORK",
  "QUOLI_TEST_DB",
  "QUOLI_GATEWAY_PORT",
]) {
  if (process.env[name])
    die(`refusing unsafe override ${name}; this harness creates its own disposable resources`);
}

for (const file of [join(RELEASE, "server/cli.mjs"), ...MIGRATIONS, BOOTSTRAP]) {
  if (!existsSync(file)) die(`missing required file: ${file}`);
}

const runId = `quoli-gwcheck-${Date.now().toString(36)}-${process.pid}-${randomBytes(3).toString("hex")}`;
const net = `${runId}-net`;
const pgName = `${runId}-pg`;
const apiName = `${runId}-api`;
const OWNED_LABEL = "quoli.gwcheck.run";
const pgPassword = randomBytes(18).toString("hex");
const jwtSecret = randomBytes(32).toString("hex"); // >=32 chars per PostgREST jwt-secret
const anonKey = "synthetic-public-anon-key";
const ownerA = "00000000-0000-4000-8000-0000000000a1";
const ownerB = "00000000-0000-4000-8000-0000000000b2";
const temp = mkdtempSync(join(tmpdir(), "quoli-gateway-check-"));
let cleaned = false;
let lastPhase = "init";
let proxyServer = null;
let proxyControl = null;

function die(msg) {
  console.error(`gateway-check: ${msg}`);
  process.exit(1);
}
const failAfter = process.env.QUOLI_GWCHECK_FAIL_AFTER || "";
function mark(phase) {
  lastPhase = phase;
}
function maybeFailAfter(phase) {
  if (failAfter && failAfter === phase) throw new Error(`deliberate fail-after:${phase}`);
}
function safe(s) {
  // Never print secrets/tokens/codes.
  return String(s)
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, "Bearer [redacted]")
    .replace(/\bqp_[0-9a-f]{64}\b/g, "[redacted-qp]")
    .replace(/\bqc_[0-9a-f]{48}\b/g, "[redacted-qc]")
    .replace(/\beyJ[A-Za-z0-9._-]+\b/g, "[redacted-jwt]");
}
function log(msg) {
  console.log(safe(msg));
}
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeout ?? 30_000,
    maxBuffer: 2 * 1024 * 1024,
    env: opts.env ?? process.env,
    cwd: opts.cwd,
    input: opts.input,
  });
  if (res.error) throw res.error;
  return res;
}
function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env ?? process.env,
      cwd: opts.cwd,
      timeout: opts.timeout ?? 30_000,
    });
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status, signal) => resolve({ status, signal, stdout, stderr }));
    if (opts.input != null) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}
function must(cmd, args, opts = {}) {
  const res = run(cmd, args, opts);
  if (res.status !== 0) {
    const detail = safe(`${res.stderr || ""}\n${res.stdout || ""}`.trim()).slice(0, 600);
    throw new Error(`${cmd} ${args[0] ?? ""} failed (${res.status}): ${detail}`);
  }
  return res;
}
function docker(args, opts = {}) {
  return must("docker", args, { timeout: 60_000, ...opts });
}
function psql(sql, opts = {}) {
  return docker(
    [
      "exec",
      "-i",
      pgName,
      "psql",
      "-U",
      "postgres",
      "-d",
      "quoli_test",
      "-v",
      "ON_ERROR_STOP=1",
      "-At",
      "-c",
      sql,
    ],
    opts,
  ).stdout.trim();
}
function psqlFile(file, { singleTransaction = false } = {}) {
  const sql = readFileSync(file, "utf8");
  const args = [
    "exec",
    "-i",
    pgName,
    "psql",
    "-U",
    "postgres",
    "-d",
    "quoli_test",
    "-v",
    "ON_ERROR_STOP=1",
  ];
  if (singleTransaction) args.push("--single-transaction");
  const res = run("docker", args, { input: sql, timeout: 60_000 });
  if (res.error) throw res.error;
  if (res.status !== 0)
    throw new Error(
      `psql file ${basename(file)} failed: ${safe(res.stderr || res.stdout).slice(0, 500)}`,
    );
}

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}
function jwt(sub, role = "authenticated", extra = {}) {
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const now = Math.floor(Date.now() / 1000);
  const payload = b64url(
    JSON.stringify({ role, sub, aud: "authenticated", iat: now, exp: now + 3600, ...extra }),
  );
  const sig = b64url(createHmac("sha256", jwtSecret).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
}
async function httpJson(url, { method = "GET", headers = {}, body, timeout = 15_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, text, json, headers: res.headers };
}
function authHeaders(token) {
  return {
    "Content-Type": "application/json",
    apikey: anonKey,
    Authorization: `Bearer ${token}`,
  };
}
function anonHeaders() {
  return { "Content-Type": "application/json", apikey: anonKey };
}
function ownerToken(owner = ownerA) {
  return jwt(owner, "authenticated");
}
async function rpcOrDiagnose(name, url, headers, body) {
  try {
    return await httpJson(url, { method: "POST", headers, body });
  } catch (err) {
    const status = dockerMaybe(
      [
        "inspect",
        "--format",
        "{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} err={{.State.Error}}",
        apiName,
      ],
      { timeout: 10_000 },
    );
    const logs = dockerMaybe(["logs", "--tail", "40", apiName], { timeout: 10_000 });
    const diag = safe(
      `${String(status.stdout || "").trim()} | ${String(logs.stdout || "").trim()} ${String(logs.stderr || "").trim()}`.trim(),
    ).slice(0, 1200);
    throw new Error(
      `${name} transport failed: ${safe(err instanceof Error ? err.message : err)}; postgrest=${diag}`,
    );
  }
}

async function waitForPg() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const ready = run(
      "docker",
      ["exec", pgName, "pg_isready", "-U", "postgres", "-d", "quoli_test"],
      {
        timeout: 5_000,
      },
    );
    if (ready.status === 0) {
      // pg_isready can succeed during initdb's temporary server; require a real query.
      const probe = run(
        "docker",
        [
          "exec",
          pgName,
          "psql",
          "-U",
          "postgres",
          "-d",
          "quoli_test",
          "-v",
          "ON_ERROR_STOP=1",
          "-At",
          "-c",
          "select 1",
        ],
        { timeout: 5_000 },
      );
      if (probe.status === 0 && String(probe.stdout).trim() === "1") return;
    }
    await delay(300);
  }
  throw new Error("Postgres did not become ready");
}

async function postgrestPort() {
  const out = docker(["port", apiName, "3000/tcp"], { timeout: 10_000 }).stdout.trim();
  // e.g. 127.0.0.1:49123 or 0.0.0.0:... but we bound 127.0.0.1::
  const m = out.match(/127\.0\.0\.1:(\d+)/);
  if (!m) throw new Error(`could not determine loopback PostgREST port: ${safe(out)}`);
  return Number(m[1]);
}

async function waitForPostgrest(base) {
  const deadline = Date.now() + 30_000;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const res = await httpJson(`${base}/`, { headers: { apikey: anonKey }, timeout: 3_000 });
      if (res.status === 200) return;
      last = `status ${res.status}`;
    } catch (err) {
      last = err instanceof Error ? err.name : "error";
    }
    await delay(300);
  }
  throw new Error(`PostgREST did not become ready (${last})`);
}

function dockerMaybe(args, opts = {}) {
  return spawnSync("docker", args, {
    encoding: "utf8",
    timeout: opts.timeout ?? 30_000,
    maxBuffer: 1024 * 1024,
  });
}

function listOwnedByLabel(kind) {
  // kind: "container" or "network"
  const args =
    kind === "container"
      ? ["ps", "-aq", "--filter", `label=${OWNED_LABEL}=${runId}`]
      : ["network", "ls", "-q", "--filter", `label=${OWNED_LABEL}=${runId}`];
  const res = dockerMaybe(args, { timeout: 15_000 });
  if (res.error || res.status !== 0)
    return { ids: [], error: safe(res.stderr || res.error?.message || "label query failed") };
  const ids = String(res.stdout || "")
    .split(/\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return { ids, error: null };
}

function hasRunLabel(kind, idOrName) {
  const fmt =
    kind === "container"
      ? `{{ index .Config.Labels "${OWNED_LABEL}" }}`
      : `{{ index .Labels "${OWNED_LABEL}" }}`;
  const res = dockerMaybe(["inspect", "--format", fmt, idOrName], { timeout: 10_000 });
  if (res.error || res.status !== 0) return false;
  return String(res.stdout || "").trim() === runId;
}

function removeOwned(kind, id) {
  if (!hasRunLabel(kind, id)) return null; // authority: label only
  const args = kind === "container" ? ["rm", "-f", "-v", id] : ["network", "rm", id];
  const res = dockerMaybe(args, { timeout: 30_000 });
  if (res.status === 0) return null;
  const msg = `${res.stderr || ""} ${res.stdout || ""}`;
  if (/No such|not found/i.test(msg)) return null;
  return `docker ${args[0]} ${id}: ${safe(msg.trim()).slice(0, 200)}`;
}

function cleanup() {
  if (cleaned) return { ok: true, leftovers: [], errors: [] };
  cleaned = true;
  const errors = [];
  if (proxyServer) {
    try {
      proxyServer.close();
    } catch (err) {
      errors.push(`proxy close: ${safe(err instanceof Error ? err.message : err)}`);
    }
    proxyServer = null;
  }

  // Delete only resources whose actual run label matches this run.
  for (const kind of ["container", "network"]) {
    const listed = listOwnedByLabel(kind);
    if (listed.error) errors.push(`label lookup (${kind}): ${listed.error}`);
    for (const id of listed.ids) {
      const err = removeOwned(kind, id);
      if (err) errors.push(err);
    }
  }

  // Verify no label-owned resources remain; exact-name discovery is inspection only.
  const leftovers = [];
  for (const kind of ["container", "network"]) {
    const listed = listOwnedByLabel(kind);
    if (listed.error) errors.push(`post-cleanup label lookup (${kind}): ${listed.error}`);
    for (const id of listed.ids) {
      // Any ID still returned by the run-label filter is a leftover/error.
      leftovers.push(`label-${kind}:${id}`);
    }
    for (const name of kind === "container" ? [pgName, apiName] : [net]) {
      const fmt =
        kind === "container"
          ? `{{ index .Config.Labels "${OWNED_LABEL}" }}`
          : `{{ index .Labels "${OWNED_LABEL}" }}`;
      const res = dockerMaybe(["inspect", "--format", fmt, name], { timeout: 10_000 });
      if (res.status === 0 && String(res.stdout || "").trim() === runId) {
        leftovers.push(`${kind}:${name}`);
      } else if (res.status !== 0) {
        const msg = `${res.stderr || ""} ${res.stdout || ""}`;
        if (!/No such|not found/i.test(msg)) {
          errors.push(`post-cleanup inspect (${name}): ${safe(msg.trim()).slice(0, 200)}`);
        }
      }
    }
  }

  try {
    rmSync(temp, { recursive: true, force: true });
  } catch (err) {
    errors.push(`temp cleanup: ${safe(err instanceof Error ? err.message : err)}`);
  }
  if (existsSync(temp)) errors.push(`temp dir still exists: ${safe(temp)}`);

  const ok = errors.length === 0 && leftovers.length === 0;
  return { ok, leftovers, errors };
}

let stopping = false;
function finalizeCleanup(contextCode) {
  const result = cleanup();
  if (!result.ok) {
    console.error(`gateway-check: cleanup failed (${safe(lastPhase)})`);
    for (const e of result.errors) console.error(`cleanup error: ${safe(e)}`);
    for (const l of result.leftovers) console.error(`cleanup leftover: ${safe(l)}`);
    return contextCode === 0 ? 1 : contextCode;
  }
  return contextCode;
}
function shutdown(code) {
  if (stopping) process.exit(code);
  stopping = true;
  process.exit(finalizeCleanup(code));
}
process.on("exit", () => {
  if (!cleaned) finalizeCleanup(process.exitCode ?? 0);
});
process.on("SIGINT", () => shutdown(130));
process.on("SIGTERM", () => shutdown(143));
process.on("uncaughtException", (err) => {
  console.error(
    `gateway-check: uncaught (${lastPhase}): ${safe(err instanceof Error ? err.message : err)}`,
  );
  shutdown(1);
});
process.on("unhandledRejection", (err) => {
  console.error(
    `gateway-check: unhandled (${lastPhase}): ${safe(err instanceof Error ? err.message : err)}`,
  );
  shutdown(1);
});

function assertNoSecrets(text, label = "output") {
  const s = String(text);
  const qp = /\bqp_[0-9a-f]{64}\b/;
  const qc = /\bqc_[0-9a-f]{48}\b/;
  const jwt = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/;
  if (qp.test(s) || qc.test(s) || jwt.test(s)) {
    // Never echo the matched value.
    const kind = qp.test(s) ? "qp_credential" : qc.test(s) ? "qc_code" : "jwt";
    throw new Error(`secret leak detected (${kind}) in ${label}`);
  }
}

function selfTestSecretGuard() {
  const canaries = [
    ["qp_credential", `qp_${"a".repeat(64)}`],
    ["qc_code", `qc_${"b".repeat(48)}`],
    ["jwt", `Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln`],
    ["jwt", `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln`],
  ];
  for (const [kind, canary] of canaries) {
    let threw = false;
    try {
      assertNoSecrets(`before ${canary} after`, "canary");
    } catch (err) {
      threw = true;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes(canary)) throw new Error("assertNoSecrets leaked canary in error message");
      if (!msg.includes(kind)) throw new Error(`assertNoSecrets wrong canary kind: ${msg}`);
    }
    if (!threw) throw new Error(`assertNoSecrets did not reject ${kind} canary`);
  }
}

function selfTestUnsafeOverrideRejection() {
  // Proves override refusal without touching docker resources.
  const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, QUOLI_PG_CONTAINER: "existing-db" },
    encoding: "utf8",
    timeout: 10_000,
  });
  if (res.status === 0) throw new Error("unsafe override was not rejected");
  const out = `${res.stdout || ""}${res.stderr || ""}`;
  if (!out.includes("refusing unsafe override QUOLI_PG_CONTAINER")) {
    throw new Error(`unsafe override rejection message missing: ${safe(out).slice(0, 200)}`);
  }
}

function selfTestUnlabelledCollisionSurvivesCleanup() {
  // Proves pre-existing/unlabelled exact-name resources are never removed by cleanup authority.
  // Canary resources are created and removed by this test only.
  const suffix = `${process.pid}-${randomBytes(2).toString("hex")}`;
  const canaryNet = `quoli-gwcheck-canary-${suffix}-net`;
  const canaryCtr = `quoli-gwcheck-canary-${suffix}-ctr`;
  const created = []; // {kind,id,name} recorded only from confirmed creation stdout
  const canaryCleanupErrors = [];
  try {
    const netRes = dockerMaybe(["network", "create", canaryNet], { timeout: 15_000 });
    const netId = String(netRes.stdout || "").trim();
    if (netRes.status !== 0 || !netId)
      throw new Error(
        `canary network create not confirmed: ${safe((netRes.stderr || "").trim()).slice(0, 200)}`,
      );
    created.push({ kind: "network", id: netId, name: canaryNet });

    const ctrRes = dockerMaybe(
      ["create", "--name", canaryCtr, "--network", canaryNet, PG_IMAGE, "true"],
      { timeout: 30_000 },
    );
    const ctrId = String(ctrRes.stdout || "").trim();
    if (ctrRes.status !== 0 || !ctrId)
      throw new Error(
        `canary container create not confirmed: ${safe((ctrRes.stderr || "").trim()).slice(0, 200)}`,
      );
    created.push({ kind: "container", id: ctrId, name: canaryCtr });

    for (const { kind, name } of created) {
      if (hasRunLabel(kind, name)) throw new Error(`canary unexpectedly labeled: ${kind}`);
      const err = removeOwned(kind, name);
      if (err) throw new Error(`canary removal attempted/failed: ${safe(err)}`);
      const inspect = dockerMaybe(["inspect", name], { timeout: 10_000 });
      if (inspect.status !== 0) throw new Error(`unlabelled canary was removed: ${kind}`);
    }
  } finally {
    // Remove only confirmed-created canaries by recorded immutable IDs, reverse order.
    for (const { kind, id } of [...created].reverse()) {
      const args = kind === "container" ? ["rm", "-f", "-v", id] : ["network", "rm", id];
      const res = dockerMaybe(args, { timeout: 30_000 });
      if (res.status !== 0) {
        const msg = `${res.stderr || ""} ${res.stdout || ""}`;
        canaryCleanupErrors.push(`${kind}:${id}: ${safe(msg.trim()).slice(0, 200)}`);
      }
    }
  }
  if (canaryCleanupErrors.length > 0)
    throw new Error(`canary cleanup failed: ${canaryCleanupErrors.join("; ")}`);
}
function startRestProxy(targetPort, control = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const raw = req.url || "/";
      // Supabase gateway shape: /rest/v1/<...> -> PostgREST /<...>
      const stripped = raw.startsWith("/rest/v1/")
        ? raw.slice("/rest/v1".length)
        : raw === "/rest/v1"
          ? "/"
          : raw;
      const headers = { ...req.headers, host: `127.0.0.1:${targetPort}` };
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const drop =
          typeof control.shouldDropResponse === "function" &&
          control.shouldDropResponse({ method: req.method, path: stripped, raw, body });
        const observe =
          typeof control.observeResponse === "function" &&
          control.observeResponse({ method: req.method, path: stripped, raw });
        const proxy = httpRequest(
          {
            hostname: "127.0.0.1",
            port: targetPort,
            path: stripped,
            method: req.method,
            headers,
            timeout: 20_000,
          },
          (up) => {
            if (drop) {
              // Let upstream response arrive (commit already happened) but do not forward it.
              up.resume();
              up.on("end", () => {
                try {
                  res.destroy();
                } catch {}
              });
              return;
            }
            if (observe) {
              const upChunks = [];
              up.on("data", (c) => upChunks.push(c));
              up.on("end", () => {
                const rawBody = Buffer.concat(upChunks);
                let json = null;
                try {
                  json = rawBody.length ? JSON.parse(String(rawBody)) : null;
                } catch {}
                try {
                  control.onObservedResponse?.({
                    method: req.method,
                    path: stripped,
                    status: up.statusCode || 0,
                    json,
                  });
                } catch {}
                if (!res.headersSent) res.writeHead(up.statusCode || 502, up.headers);
                res.end(rawBody);
              });
              return;
            }
            res.writeHead(up.statusCode || 502, up.headers);
            up.pipe(res);
          },
        );
        proxy.on("timeout", () => proxy.destroy(new Error("proxy timeout")));
        proxy.on("error", (err) => {
          if (drop) {
            try {
              res.destroy();
            } catch {}
            return;
          }
          if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "proxy_error", message: String(err.message || err) }));
        });
        proxy.write(body);
        proxy.end();
      });
      req.on("error", () => {
        try {
          res.destroy();
        } catch {}
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, port: addr.port, control });
    });
  });
}

async function main() {
  mark("preflight");
  selfTestSecretGuard();
  selfTestUnsafeOverrideRejection();
  for (const bin of ["docker", "git", "node"]) {
    const r = run("bash", ["-lc", `command -v ${bin}`], { timeout: 5_000 });
    if (r.status !== 0) die(`missing required command: ${bin}`);
  }
  selfTestUnlabelledCollisionSurvivesCleanup();
  // refuse if existing target container names somehow exist (should be impossible with unique id)
  for (const name of [pgName, apiName, net]) {
    const inspect = run("docker", ["inspect", name], { timeout: 10_000 });
    if (inspect.status === 0) die(`refusing to touch existing docker resource: ${name}`);
  }

  const copied = join(temp, "package");
  mkdirSync(copied, { recursive: true });
  cpSync(join(RELEASE, "server"), join(copied, "server"), { recursive: true });
  const cli = join(copied, "server/cli.mjs");
  assert(existsSync(cli), "copied cli missing");

  const repo = join(temp, "repo");
  mkdirSync(repo, { recursive: true });
  must("git", ["init", "-q", repo], { timeout: 10_000 });
  must("git", ["-C", repo, "config", "user.email", "test@example.com"], { timeout: 10_000 });
  must("git", ["-C", repo, "config", "user.name", "Test"], { timeout: 10_000 });
  writeFileSync(join(repo, "README.md"), "synthetic\n");
  must("git", ["-C", repo, "add", "README.md"], { timeout: 10_000 });
  must("git", ["-C", repo, "commit", "-qm", "init"], { timeout: 10_000 });
  const root = must("git", ["-C", repo, "rev-parse", "--show-toplevel"], {
    timeout: 10_000,
  }).stdout.trim();

  const homeDir = join(temp, "home");
  const quoliHome = join(temp, "quoli-home");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(quoliHome, { recursive: true });

  const report = {
    ok: false,
    phase: "init",
    runId,
    images: { postgres: PG_IMAGE, postgrest: PGRST_IMAGE },
    resources: { network: net, postgres: pgName, postgrest: apiName },
  };

  {
    mark("create-network");
    docker(["network", "create", "--label", `${OWNED_LABEL}=${runId}`, net], { timeout: 30_000 });
    maybeFailAfter("create-network");

    mark("start-postgres");
    docker(
      [
        "run",
        "-d",
        "--name",
        pgName,
        "--label",
        `${OWNED_LABEL}=${runId}`,
        "--network",
        net,
        "--network-alias",
        "pg",
        "-e",
        "POSTGRES_USER=postgres",
        "-e",
        `POSTGRES_PASSWORD=${pgPassword}`,
        "-e",
        "POSTGRES_DB=quoli_test",
        PG_IMAGE,
      ],
      { timeout: 120_000 },
    );
    maybeFailAfter("start-postgres");
    await waitForPg();

    mark("bootstrap");
    psqlFile(BOOTSTRAP);
    // authenticator login role (minimal, disposable). Password stays inside container env/args of this run only.
    psql(`do $$ begin
      if not exists (select 1 from pg_roles where rolname='authenticator') then
        create role authenticator noinherit login password '${pgPassword}';
      else
        alter role authenticator with login password '${pgPassword}';
      end if;
    end $$;`);
    psql(`grant anon to authenticator; grant authenticated to authenticator;`);
    psql(
      `grant usage on schema public to authenticator; grant usage on schema auth to authenticator; grant usage on schema extensions to authenticator;`,
    );
    // synthetic users only
    psql(
      `insert into auth.users (id, email) values ('${ownerA}','owner-a@example.test'),('${ownerB}','owner-b@example.test') on conflict (id) do nothing;`,
    );

    mark("apply-migrations");
    psqlFile(MIGRATIONS[0]); // project_connections
    psqlFile(MIGRATIONS[1]); // project_ingest
    psqlFile(MIGRATIONS[2]); // project_evidence_read
    psqlFile(MIGRATIONS[3], { singleTransaction: true }); // project_sessions: LOCK requires explicit tx
    psqlFile(MIGRATIONS[4]); // project_review_state (idempotent session-read index)
    psqlFile(MIGRATIONS[5]); // project_context_manifest
    psqlFile(MIGRATIONS[6]); // project_context_file_blobs (B1 source text)

    mark("start-postgrest");
    const dbUri = `postgres://authenticator:${pgPassword}@pg:5432/quoli_test`;
    docker(
      [
        "run",
        "-d",
        "--name",
        apiName,
        "--label",
        `${OWNED_LABEL}=${runId}`,
        "--network",
        net,
        "-p",
        "127.0.0.1::3000",
        "-e",
        `PGRST_DB_URI=${dbUri}`,
        "-e",
        "PGRST_DB_ANON_ROLE=anon",
        "-e",
        "PGRST_DB_SCHEMAS=public",
        "-e",
        `PGRST_JWT_SECRET=${jwtSecret}`,
        "-e",
        "PGRST_SERVER_PORT=3000",
        PGRST_IMAGE,
      ],
      { timeout: 120_000 },
    );
    maybeFailAfter("start-postgrest");
    const postgrestDirectPort = await postgrestPort();
    await waitForPostgrest(`http://127.0.0.1:${postgrestDirectPort}`);
    // Local loopback proxy exposes Supabase-style /rest/v1/* path expected by the client.
    const proxy = await startRestProxy(postgrestDirectPort, {});
    proxyServer = proxy.server;
    proxyControl = proxy.control;
    report.resources.proxyPort = proxy.port;
    const base = `http://127.0.0.1:${proxy.port}`;
    await waitForPostgrest(base);
    log(`gateway ready on loopback port ${proxy.port} (proxy -> postgrest ${postgrestDirectPort})`);
    // --- owner create/start via real gateway HTTP ---
    mark("owner-create");
    const createRes = await httpJson(`${base}/rpc/project_create`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: { p_name: "Gateway Check", p_consent: "full-project-v1" },
    });
    assert.equal(createRes.status, 200, `project_create status ${createRes.status}`);
    const project = Array.isArray(createRes.json) ? createRes.json[0] : createRes.json;
    assert.equal(typeof project?.project_id, "string");
    assert.equal(project?.name, "Gateway Check");
    const projectId = project.project_id;
    log(`project created: ${projectId}`);

    mark("owner-setup-start");
    const startRes = await httpJson(`${base}/rpc/project_setup_start`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: { p_project_id: projectId, p_consent: "full-project-v1" },
    });
    assert.equal(startRes.status, 200, `project_setup_start status ${startRes.status}`);
    const setupPayload = startRes.json;
    assert.equal(typeof setupPayload?.code, "string");
    assert.match(setupPayload.code, /^qc_[0-9a-f]{48}$/);
    assertNoSecrets(
      JSON.stringify({ status: startRes.status, keys: Object.keys(setupPayload || {}) }),
    );
    log("setup code minted via gateway (value not logged)");

    // --- denials: foreign owner and anon cannot mutate owner RPC ---
    mark("deny-foreign-owner");
    const foreignRes = await httpJson(`${base}/rpc/project_setup_start`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerB)),
      body: { p_project_id: projectId, p_consent: "full-project-v1" },
    });
    assert.notEqual(foreignRes.status, 200, "foreign owner must not start setup");
    assert.equal(foreignRes.status, 500, `unexpected foreign owner status ${foreignRes.status}`);
    assert.equal(foreignRes.json?.code, "P0002", "foreign owner SQLSTATE");
    assert.equal(foreignRes.json?.message, "project not found");
    assertNoSecrets(
      JSON.stringify(foreignRes.json ?? foreignRes.text),
      "foreign owner denial response",
    );
    log(`foreign owner denied (${foreignRes.status} ${foreignRes.json?.code})`);

    mark("deny-anon-owner-rpc");
    const anonRes = await httpJson(`${base}/rpc/project_setup_start`, {
      method: "POST",
      headers: anonHeaders(),
      body: { p_project_id: projectId, p_consent: "full-project-v1" },
    });
    assert.notEqual(anonRes.status, 200, "anon must not start setup");
    assert.equal(anonRes.status, 401, `unexpected anon status ${anonRes.status}`);
    assert.equal(anonRes.json?.code, "42501", "anon privilege SQLSTATE");
    assertNoSecrets(JSON.stringify(anonRes.json ?? anonRes.text), "anon owner denial response");
    log(`anon owner RPC denied (${anonRes.status} ${anonRes.json?.code})`);

    // --- real copied release project link (one-use exchange through gateway) ---
    mark("project-link");
    const linkEnv = {
      ...process.env,
      HOME: homeDir,
      QUOLI_HOME: quoliHome,
      QUOLI_PROJECT_SERVICE_URL: base,
      QUOLI_PROJECT_PUBLISHABLE_KEY: anonKey,
      QUOLI_NO_UPDATE_CHECK: "1",
    };
    const linkRes = await runAsync(
      process.execPath,
      [cli, "project", "link", projectId, setupPayload.code, "--accept-project-storage"],
      {
        cwd: root,
        env: linkEnv,
        timeout: 60_000,
      },
    );
    const linkRaw = `${linkRes.stdout || ""}${linkRes.stderr || ""}`;
    assertNoSecrets(linkRaw, "project link output");
    const linkOut = safe(linkRaw);
    assert.equal(linkRes.status, 0, `project link failed: ${linkOut.slice(0, 400)}`);
    assert.match(linkOut, /Project grant saved/);
    log("project link via copied release ok");

    // confirm local binding exists and contains expected IDs (no credential logging)
    const bindingPath = join(
      quoliHome,
      "project-connections",
      `${(await import("node:crypto")).createHash("sha256").update(root).digest("hex")}.json`,
    );
    assert(existsSync(bindingPath), "binding file missing");
    const binding = JSON.parse(readFileSync(bindingPath, "utf8"));
    assert.equal(binding.projectId, projectId);
    assert.equal(binding.root, root);
    assert.match(binding.sourceId, /^[0-9a-f-]{36}$/);
    assert.match(binding.credential, /^qp_[0-9a-f]{64}$/);
    assert.equal(binding.service.url, base);
    assert.equal(binding.service.publishableKey, anonKey);
    const sourceId = binding.sourceId;

    // --- replay reject (same code again through gateway HTTP) ---
    mark("replay-reject");
    const replayRes = await httpJson(`${base}/rpc/project_exchange`, {
      method: "POST",
      headers: anonHeaders(),
      body: { p_project_id: projectId, p_code: setupPayload.code, p_consent: "full-project-v1" },
    });
    assert.notEqual(replayRes.status, 200, "replayed code must be rejected");
    assert.equal(replayRes.status, 500, `unexpected replay status ${replayRes.status}`);
    assert.equal(replayRes.json?.code, "P0002", "replay SQLSTATE");
    const replayRaw = JSON.stringify(replayRes.json ?? replayRes.text);
    assertNoSecrets(replayRaw, "replay response");
    log(`replay rejected (${replayRes.status} ${replayRes.json?.code})`);
    // --- install delivery capture via actual copied CLI ---
    mark("project-setup-delivery");
    const setupRes = await runAsync(
      process.execPath,
      [cli, "project", "setup", root, "--delivery"],
      {
        cwd: root,
        env: { ...process.env, HOME: homeDir, QUOLI_HOME: quoliHome, QUOLI_NO_UPDATE_CHECK: "1" },
        timeout: 60_000,
      },
    );
    const setupRaw = `${setupRes.stdout || ""}${setupRes.stderr || ""}`;
    assertNoSecrets(setupRaw, "project setup output");
    const setupOut = safe(setupRaw);
    assert.equal(setupRes.status, 0, `project setup failed: ${setupOut.slice(0, 400)}`);
    log("project setup --delivery ok");

    const settingsPath = join(root, ".claude", "settings.local.json");
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const groups = settings?.hooks?.UserPromptSubmit;
    assert(Array.isArray(groups) && groups.length > 0, "UserPromptSubmit hook missing");
    const hookEntry = groups.at(-1)?.hooks?.[0];
    assert.equal(hookEntry?.type, "command");
    assert.equal(typeof hookEntry?.command, "string");
    const hookCommand = hookEntry.command;
    assert(hookCommand.includes("--quoli-project-capture-v1"), "hook command missing marker");
    assertNoSecrets(hookCommand, "hook command");
    log("generated hook command found");

    // --- pause ONLY the gateway, then invoke the real generated hook offline ---
    mark("pause-gateway");
    docker(["pause", apiName], { timeout: 30_000 });
    log("gateway paused (postgres still running)");

    mark("hook-offline");
    const canarySecret = `sk-${"s".repeat(24)}`; // synthetic canary; must be redacted in stored payload
    const canaryPath = "/tmp/private/synthetic-session/transcript.jsonl";
    const hookPayload = JSON.stringify({
      session_id: "synthetic-session-1",
      hook_event_name: "UserPromptSubmit",
      cwd: root,
      prompt: `hello ${canarySecret}`,
      transcript_path: canaryPath,
      agent: "pi", // source field must not control stored agent
    });
    const hookRes = await runAsync("bash", ["-lc", hookCommand], {
      cwd: root,
      env: { ...process.env, HOME: homeDir, QUOLI_HOME: quoliHome, QUOLI_NO_UPDATE_CHECK: "1" },
      input: hookPayload,
      timeout: 20_000,
    });
    const hookRaw = `${hookRes.stdout || ""}${hookRes.stderr || ""}`;
    assertNoSecrets(hookRaw, "hook output");
    assert.equal(hookRes.status, 0, `hook failed: ${safe(hookRaw).slice(0, 400)}`);
    assert.equal((hookRes.stdout || "").trim(), "");
    assert.equal((hookRes.stderr || "").trim(), "");
    log("offline hook invocation completed");

    // locate outbox db (same path convention as code)
    const dbName = basename(bindingPath).replace(/\.json$/, ".outbox.db");
    const outboxPath = join(quoliHome, "project-connections", dbName);
    assert(existsSync(outboxPath), "outbox db missing");

    // wait for detached flush attempt to fail/settle (gateway is paused)
    mark("wait-offline-flush");
    let outbox;
    let settled = null;
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      try {
        outbox = new DatabaseSync(outboxPath, { readOnly: true });
        outbox.exec("PRAGMA busy_timeout=500");
        const pending = Number(outbox.prepare("SELECT COUNT(*) AS n FROM pending").get().n);
        const delivery = outbox
          .prepare("SELECT error, blocked, lease, retry_at FROM delivery LIMIT 1")
          .get();
        if (pending === 1 && delivery && delivery.error && !delivery.lease) {
          settled = { pending, delivery };
          break;
        }
      } catch (error) {
        // Detached delivery may briefly hold SQLite while the harness inspects it.
        if (error?.errcode !== 5 && error?.errcode !== 6) throw error;
      } finally {
        outbox?.close();
        outbox = undefined;
      }
      await delay(200);
    }
    assert(settled, "detached offline flush did not settle with retained queued event");
    assert.equal(settled.pending, 1);
    assert.equal(Number(settled.delivery.blocked), 0);
    assert.equal(String(settled.delivery.error), "network");
    log("offline event queued and flush failure recorded (network, not blocked)");

    // verify queued stable UUID and redacted payload/source fixed Claude
    mark("verify-queued");
    const qdb = new DatabaseSync(outboxPath, { readOnly: true });
    const queued = qdb
      .prepare(
        "SELECT event_id, project_id, source_id, agent, payload, sequence, recorded_at FROM pending ORDER BY sequence",
      )
      .all();
    qdb.close();
    assert.equal(queued.length, 1);
    const event = queued[0];
    assert.match(String(event.event_id), /^[0-9a-f-]{36}$/);
    assert.equal(String(event.project_id), projectId);
    assert.equal(String(event.source_id), sourceId);
    assert.equal(String(event.agent), "claude-code");
    const payload = JSON.parse(String(event.payload));
    assert.equal(payload.session_id, "synthetic-session-1");
    assert.equal(payload.hook_event_name, "UserPromptSubmit");
    assert.equal(payload.cwd, ".");
    assert.equal(payload.transcript_path, undefined);
    // source agent claim must not control stored agent authority
    assert.equal(String(event.agent), "claude-code");
    assert(!JSON.stringify(payload).includes(canarySecret), "canary secret was not redacted");
    assert(JSON.stringify(payload).includes("[redacted]"), "redaction marker missing");
    assertNoSecrets(JSON.stringify(payload), "queued payload");
    const stableEventId = String(event.event_id);
    const stableSequence = Number(event.sequence);
    log(`queued event verified (uuid=${stableEventId}, seq=${stableSequence})`);
    // --- bring gateway online and manual flush via actual CLI ---
    mark("unpause-gateway");
    docker(["unpause", apiName], { timeout: 30_000 });
    await waitForPostgrest(base);
    log("gateway back online");

    mark("manual-flush");
    const flushRes = await runAsync(process.execPath, [cli, "project", "flush", root], {
      cwd: root,
      env: { ...process.env, HOME: homeDir, QUOLI_HOME: quoliHome, QUOLI_NO_UPDATE_CHECK: "1" },
      timeout: 60_000,
    });
    const flushRaw = `${flushRes.stdout || ""}${flushRes.stderr || ""}`;
    assertNoSecrets(flushRaw, "flush output");
    const flushText = safe(flushRaw);
    assert.equal(flushRes.status, 0, `flush failed: ${flushText.slice(0, 500)}`);
    const flushStatus = JSON.parse(String(flushRes.stdout || "{}").trim() || "{}");
    assert.equal(flushStatus.pending, 0, "flush did not clear pending queue");
    assert.equal(flushStatus.blocked, false);
    assert.equal(flushStatus.lastError, null);
    log("manual flush acked and cleared queue");

    // --- verify SQL row exists exactly once with stable UUID ---
    mark("verify-sql");
    const rowCount = psql(
      `select count(*) from public.project_events where source_id='${sourceId}' and event_id='${stableEventId}';`,
    );
    assert.equal(rowCount, "1", `expected exactly 1 row, got ${rowCount}`);
    const row = psql(
      `select event_id, source_id, source_sequence, agent, payload::text from public.project_events where source_id='${sourceId}' and event_id='${stableEventId}';`,
    );
    assert(row.includes(stableEventId));
    assert(row.includes(String(stableSequence)));
    assert(row.includes("|claude-code|"));
    assert(!row.includes(canarySecret));
    assert(!row.includes(canaryPath));
    log("SQL row present exactly once with stable UUID");

    // --- replay identical batch idempotently through HTTP ---
    mark("replay-batch-http");
    const replayBatch = {
      schema_version: 1,
      events: [
        {
          event_id: stableEventId,
          source_sequence: stableSequence,
          recorded_at: String(event.recorded_at),
          agent: "claude-code",
          payload,
        },
      ],
    };
    const replayIngest = await httpJson(`${base}/rpc/project_ingest`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: binding.credential,
        p_batch: replayBatch,
      },
    });
    assert.equal(replayIngest.status, 200, `replay ingest status ${replayIngest.status}`);
    const replayAck = replayIngest.json;
    assert.equal(replayAck?.schema_version, 1);
    assert.equal(replayAck?.project_id, projectId);
    assert.equal(replayAck?.source_id, sourceId);
    assert.deepEqual(replayAck?.acknowledged, [stableEventId]);
    const rowCountAfterReplay = psql(
      `select count(*) from public.project_events where source_id='${sourceId}' and event_id='${stableEventId}';`,
    );
    assert.equal(rowCountAfterReplay, "1", "replay duplicated row");
    log("identical replay acknowledged idempotently (no duplicate row)");
    // --- packaged context publish via real gateway (synthetic dirty/untracked/sensitive omissions) ---
    mark("context-prepare");
    writeFileSync(join(root, "src.ts"), "export const x = 1;\n");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "app.ts"), "export const y = 2;\n");
    must("git", ["-C", root, "add", "src.ts", "src/app.ts"], { timeout: 10_000 });
    must("git", ["-C", root, "commit", "-qm", "add src"], { timeout: 10_000 });
    writeFileSync(join(root, "src.ts"), "export const x = 2;\n"); // dirty tracked
    writeFileSync(join(root, "note.txt"), "untracked\n"); // untracked nonignored
    writeFileSync(join(root, ".env.local"), "SECRET_TOKEN=do-not-store\n"); // sensitive omission
    writeFileSync(join(root, "id_rsa"), "PRIVATE_KEY=do-not-store\n"); // sensitive omission

    const contextEnv = {
      ...process.env,
      HOME: homeDir,
      QUOLI_HOME: quoliHome,
      QUOLI_NO_UPDATE_CHECK: "1",
    };
    const contextDbPath = join(
      quoliHome,
      "project-connections",
      `${createHash("sha256").update(root).digest("hex")}.context.db`,
    );

    // First publish: commit at gateway but lose downstream response (ambiguous client outcome).
    mark("context-publish-drop-response");
    let dropped = 0;
    proxyControl.shouldDropResponse = ({ path }) => {
      if (path === "/rpc/project_context_publish_manifest" && dropped === 0) {
        dropped += 1;
        return true;
      }
      return false;
    };
    const publishDrop = await runAsync(
      process.execPath,
      [cli, "project", "context", "publish", root],
      {
        cwd: root,
        env: contextEnv,
        timeout: 60_000,
      },
    );
    proxyControl.shouldDropResponse = null;
    const publishDropRaw = `${publishDrop.stdout || ""}${publishDrop.stderr || ""}`;
    assertNoSecrets(publishDropRaw, "context publish dropped response output");
    assert.notEqual(
      publishDrop.status,
      0,
      `dropped publish should report pending/failure: ${safe(publishDropRaw).slice(0, 400)}`,
    );
    const publishDropStatus = JSON.parse(String(publishDrop.stdout || "{}").trim() || "{}");
    assert.equal(publishDropStatus.published, false);
    assert.equal(publishDropStatus.pending, true);
    assert.equal(typeof publishDropStatus.sequence, "number");
    assert.equal(publishDropStatus.sequence, 1);

    // Actual SQL commit happened despite lost response.
    const revRowsAfterDrop = JSON.parse(
      psql(`select coalesce(json_agg(json_build_object(
      'revision_id', revision_id::text,
      'revision_digest', revision_digest,
      'client_sequence', client_sequence,
      'client_recorded_at', client_recorded_at,
      'status', 'inventory_ready',
      'manifest', manifest
    ) order by client_sequence), '[]'::json) from public.project_context_revisions where project_id='${projectId}' and source_id='${sourceId}';`),
    );
    assert.equal(
      revRowsAfterDrop.length,
      1,
      "lost response should still commit one manifest revision",
    );
    assert.equal(Number(revRowsAfterDrop[0].client_sequence), 1);
    assert.equal(typeof revRowsAfterDrop[0].revision_digest, "string");
    assert.match(revRowsAfterDrop[0].revision_digest, /^sha256:[0-9a-f]{64}$/);
    const droppedManifest = revRowsAfterDrop[0].manifest;
    assert.equal(droppedManifest.schema_version, 1);
    assert.equal(droppedManifest.root_kind, "git-checkout");
    assert.equal(droppedManifest.worktree_state, "dirty");
    const droppedFiles = new Map((droppedManifest.files || []).map((f) => [f.path, f]));
    const droppedOmissions = new Map(
      (droppedManifest.omissions || []).map((o) => [o.path, o.reason]),
    );
    assert.equal(droppedFiles.get("src.ts")?.kind, "modified");
    assert.equal(droppedFiles.get("note.txt")?.kind, "untracked");
    assert.equal(droppedOmissions.get(".env.local"), "sensitive_name");
    assert.equal(droppedOmissions.get("id_rsa"), "sensitive_name");
    assert.equal(JSON.stringify(droppedManifest).includes("SECRET_TOKEN"), false);
    assert.equal(JSON.stringify(droppedManifest).includes("PRIVATE_KEY"), false);
    log("manifest publish committed at gateway but client lost response (pending retained)");

    // Pending row retained with identical sequence/time/manifest for retry.
    const ctxDb1 = new DatabaseSync(contextDbPath);
    let pendingBeforeRetry;
    try {
      pendingBeforeRetry = ctxDb1
        .prepare(
          "SELECT sequence, recorded_at, manifest FROM pending WHERE project_id=? AND source_id=?",
        )
        .get(projectId, sourceId);
    } finally {
      ctxDb1.close();
    }
    assert.ok(pendingBeforeRetry, "pending manifest row missing after dropped response");
    assert.equal(Number(pendingBeforeRetry.sequence), 1);
    assert.equal(
      Date.parse(String(pendingBeforeRetry.recorded_at)),
      Date.parse(String(revRowsAfterDrop[0].client_recorded_at)),
      "pending recorded_at should match committed manifest time",
    );
    assert.deepEqual(
      JSON.parse(String(pendingBeforeRetry.manifest)),
      droppedManifest,
      "pending manifest should match committed manifest",
    );

    // Public retry through packaged CLI after persisted backoff window.
    mark("context-publish-retry");
    const ctxDbRetry = new DatabaseSync(contextDbPath);
    let retryState;
    try {
      retryState = ctxDbRetry
        .prepare(
          "SELECT attempts,retry_at,blocked,error FROM delivery WHERE project_id=? AND source_id=?",
        )
        .get(projectId, sourceId);
    } finally {
      ctxDbRetry.close();
    }
    const retryAt = Number(retryState?.retry_at ?? NaN);
    assert.equal(
      Number(retryState?.attempts ?? -1),
      1,
      "dropped publish should record one attempt",
    );
    assert.equal(Number(retryState?.blocked ?? -1), 0, "dropped publish should remain retryable");
    assert.equal(String(retryState?.error ?? ""), "network");
    assert.equal(Number.isFinite(retryAt) && retryAt > 0, true, "retry_at must be finite");
    assert.equal(retryAt <= Date.now() + 301_000, true, "retry_at must be within bounded cap");
    const retryWaitMs = Math.min(10_000, Math.max(0, retryAt - Date.now() + 250));
    await delay(retryWaitMs);

    const observedManifestAcks = [];
    proxyControl.observeResponse = ({ path }) => path === "/rpc/project_context_publish_manifest";
    proxyControl.onObservedResponse = ({ path, status, json }) => {
      if (path === "/rpc/project_context_publish_manifest")
        observedManifestAcks.push({ status, json });
    };
    const publishRetry = await runAsync(
      process.execPath,
      [cli, "project", "context", "publish", root],
      {
        cwd: root,
        env: contextEnv,
        timeout: 60_000,
      },
    );
    proxyControl.observeResponse = null;
    proxyControl.onObservedResponse = null;
    const publishRetryRaw = `${publishRetry.stdout || ""}${publishRetry.stderr || ""}`;
    assertNoSecrets(publishRetryRaw, "context publish retry output");
    assert.equal(
      publishRetry.status,
      0,
      `context publish retry failed: ${safe(publishRetryRaw).slice(0, 500)}`,
    );
    const publishRetryStatus = JSON.parse(String(publishRetry.stdout || "{}").trim() || "{}");
    assert.equal(publishRetryStatus.published, true);
    assert.equal(publishRetryStatus.pending, false);
    assert.equal(publishRetryStatus.blocked, false);
    assert.equal(publishRetryStatus.sequence, 1);
    assert.equal(publishRetryStatus.digest, revRowsAfterDrop[0].revision_digest);
    assert.equal(observedManifestAcks.length, 1, "retry should make one manifest publish request");
    const retryAck = observedManifestAcks[0];
    assert.equal(retryAck.status, 200, "retry manifest publish HTTP status");
    assert.equal(retryAck.json?.schema_version, 1);
    assert.equal(retryAck.json?.project_id, projectId);
    assert.equal(retryAck.json?.source_id, sourceId);
    assert.equal(retryAck.json?.status, "inventory_ready");
    assert.equal(retryAck.json?.revision_id, revRowsAfterDrop[0].revision_id);
    assert.equal(retryAck.json?.revision_digest, revRowsAfterDrop[0].revision_digest);
    assert.equal(retryAck.json?.duplicate, true, "retry ACK must report duplicate");
    log("manifest publish retry acknowledged with same sequence/digest and duplicate ACK");

    // One revision only (duplicate ack/idempotent replay).
    const revRowsAfterRetry = JSON.parse(
      psql(`select coalesce(json_agg(json_build_object(
      'revision_id', revision_id::text,
      'revision_digest', revision_digest,
      'client_sequence', client_sequence,
      'client_recorded_at', client_recorded_at
    ) order by client_sequence), '[]'::json) from public.project_context_revisions where project_id='${projectId}' and source_id='${sourceId}';`),
    );
    assert.equal(revRowsAfterRetry.length, 1, "retry must not create a second manifest revision");
    assert.equal(revRowsAfterRetry[0].revision_id, revRowsAfterDrop[0].revision_id);
    assert.equal(revRowsAfterRetry[0].revision_digest, revRowsAfterDrop[0].revision_digest);
    assert.equal(Number(revRowsAfterRetry[0].client_sequence), 1);
    assert.equal(
      Date.parse(String(revRowsAfterRetry[0].client_recorded_at)),
      Date.parse(String(revRowsAfterDrop[0].client_recorded_at)),
      "retry must keep same client_recorded_at",
    );

    const ctxDb2 = new DatabaseSync(contextDbPath);
    try {
      const pendingAfterRetry = ctxDb2
        .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
        .get(projectId, sourceId);
      assert.equal(Number(pendingAfterRetry.n), 0);
    } finally {
      ctxDb2.close();
    }

    // Owner HTTP read returns expected source/revision/inventory_ready and server digest.
    mark("context-owner-read");
    const manifestRead = await httpJson(`${base}/rpc/project_context_read_manifest`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: { p_project_id: projectId, p_source_id: sourceId },
    });
    assertNoSecrets(
      JSON.stringify(manifestRead.json ?? manifestRead.text),
      "context owner read response",
    );
    assert.equal(
      manifestRead.status,
      200,
      `project_context_read_manifest status ${manifestRead.status}`,
    );
    assert.equal(manifestRead.json?.schema_version, 1);
    assert.equal(manifestRead.json?.project_id, projectId);
    assert.equal(manifestRead.json?.source_id, sourceId);
    assert.equal(manifestRead.json?.revision?.revision_id, revRowsAfterDrop[0].revision_id);
    assert.equal(manifestRead.json?.revision?.revision_digest, revRowsAfterDrop[0].revision_digest);
    assert.equal(manifestRead.json?.revision?.status, "inventory_ready");
    assert.equal(Number(manifestRead.json?.revision?.client_sequence), 1);
    assert.equal(manifestRead.json?.manifest?.worktree_state, "dirty");
    log("owner manifest read returned expected revision/digest/status");

    // Foreign/anon/direct-table denials for manifest.
    mark("context-deny-read");
    const manifestForeign = await httpJson(`${base}/rpc/project_context_read_manifest`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerB)),
      body: { p_project_id: projectId, p_source_id: sourceId },
    });
    assertNoSecrets(
      JSON.stringify(manifestForeign.json ?? manifestForeign.text),
      "foreign manifest read",
    );
    assert.equal(
      manifestForeign.status,
      500,
      `foreign manifest read status ${manifestForeign.status}`,
    );
    assert.equal(manifestForeign.json?.code, "P0002");

    const manifestAnon = await httpJson(`${base}/rpc/project_context_read_manifest`, {
      method: "POST",
      headers: anonHeaders(),
      body: { p_project_id: projectId, p_source_id: sourceId },
    });
    assertNoSecrets(JSON.stringify(manifestAnon.json ?? manifestAnon.text), "anon manifest read");
    assert.equal(manifestAnon.status, 401, `anon manifest read status ${manifestAnon.status}`);
    assert.equal(manifestAnon.json?.code, "42501", "anon manifest read SQLSTATE");

    const manifestTableAnon = await httpJson(
      `${base}/project_context_revisions?select=revision_id&limit=1`,
      {
        headers: anonHeaders(),
      },
    );
    assertNoSecrets(
      JSON.stringify(manifestTableAnon.json ?? manifestTableAnon.text),
      "anon manifest table",
    );
    assert.equal(manifestTableAnon.status, 401, "anon direct manifest table status");
    assert.equal(
      String(manifestTableAnon.json?.code || ""),
      "42501",
      "anon direct manifest table SQLSTATE",
    );

    const manifestTableAuth = await httpJson(
      `${base}/project_context_revisions?select=revision_id&limit=1`,
      {
        headers: authHeaders(ownerToken(ownerA)),
      },
    );
    assertNoSecrets(
      JSON.stringify(manifestTableAuth.json ?? manifestTableAuth.text),
      "auth manifest table",
    );
    assert.equal(manifestTableAuth.status, 403, "authenticated direct manifest table status");
    assert.equal(
      String(manifestTableAuth.json?.code || ""),
      "42501",
      "authenticated direct manifest table SQLSTATE",
    );
    log("manifest read/table denials asserted (foreign/anon/authenticated direct)");

    // --- source-text file admission (B1) over real gateway HTTP ---
    mark("context-file-publish");
    const sourceCredential = binding.credential;
    const revisionId = revRowsAfterDrop[0].revision_id;
    const revisionDigest = revRowsAfterDrop[0].revision_digest;
    const fileCanary = `sk-${"s".repeat(24)}`; // synthetic canary; must be redacted before persistence/read
    const admittedText = `const token = "${fileCanary}";\nexport const x = 1;\n`;
    const admittedSha = createHash("sha256").update(admittedText).digest("hex");
    const publishFile = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: revisionId,
        p_revision_digest: revisionDigest,
        p_path: "src.ts",
        p_content_text: admittedText,
        p_client_content_sha256: admittedSha,
      },
    });
    const publishFileRaw = JSON.stringify(publishFile.json ?? publishFile.text);
    assertNoSecrets(publishFileRaw, "context file publish response");
    assert.equal(
      publishFile.status,
      200,
      `file publish status ${publishFile.status}: ${safe(publishFileRaw).slice(0, 400)}`,
    );
    assert.equal(publishFile.json?.schema_version, 1);
    assert.equal(publishFile.json?.project_id, projectId);
    assert.equal(publishFile.json?.source_id, sourceId);
    assert.equal(publishFile.json?.revision_id, revisionId);
    assert.equal(publishFile.json?.path, "src.ts");
    assert.equal(publishFile.json?.status, "admitted");
    assert.equal(publishFile.json?.duplicate, false);
    assert.equal(publishFile.json?.redaction_applied, true);
    assert.equal(publishFile.json?.client_content_sha256, admittedSha);
    assert.match(String(publishFile.json?.stored_sha256 || ""), /^[0-9a-f]{64}$/);
    assert.notEqual(publishFile.json?.stored_sha256, admittedSha);

    mark("context-file-owner-read");
    const fileRead = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: revisionId,
        p_path: "src.ts",
      },
    });
    const fileReadRaw = JSON.stringify(fileRead.json ?? fileRead.text);
    assertNoSecrets(fileReadRaw, "context file owner read");
    assert.equal(
      fileRead.status,
      200,
      `file read status ${fileRead.status}: ${safe(fileReadRaw).slice(0, 400)}`,
    );
    assert.equal(fileRead.json?.schema_version, 1);
    assert.equal(fileRead.json?.project_id, projectId);
    assert.equal(fileRead.json?.source_id, sourceId);
    assert.equal(fileRead.json?.revision_id, revisionId);
    assert.equal(fileRead.json?.revision_digest, revisionDigest);
    assert.equal(fileRead.json?.path, "src.ts");
    assert.equal(fileRead.json?.client_content_sha256, admittedSha);
    assert.equal(fileRead.json?.stored_sha256, publishFile.json?.stored_sha256);
    assert.equal(fileRead.json?.redaction_applied, true);
    assert.equal(fileRead.json?.size_bytes, publishFile.json?.size_bytes);
    assert.equal(
      createHash("sha256").update(fileRead.json.content_text).digest("hex"),
      fileRead.json.stored_sha256,
    );
    assert.equal(Buffer.byteLength(fileRead.json.content_text), fileRead.json.size_bytes);
    assert.equal(typeof fileRead.json?.admitted_at, "string");
    assert.equal(
      fileRead.json?.content_text.includes(fileCanary),
      false,
      "redacted canary must not be returned",
    );
    assert.equal(
      fileRead.json?.content_text.includes("[redacted]"),
      true,
      "redacted marker expected",
    );
    assert.equal(fileRead.json?.content_text.includes("export const x = 1;"), true);
    log("file publish/read returned exact envelope and redacted stored text");

    // Literal backslash-000 and empty text round-trip.
    mark("context-file-literal-and-empty");
    const literalText = "prefix \\\\000 suffix";
    const literalSha = createHash("sha256").update(literalText).digest("hex");
    const literalPub = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: revisionId,
        p_revision_digest: revisionDigest,
        p_path: "note.txt",
        p_content_text: literalText,
        p_client_content_sha256: literalSha,
      },
    });
    assertNoSecrets(JSON.stringify(literalPub.json ?? literalPub.text), "literal publish");
    assert.equal(literalPub.status, 200, `literal publish status ${literalPub.status}`);
    assert.equal(literalPub.json?.duplicate, false);
    const literalRead = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: revisionId,
        p_path: "note.txt",
      },
    });
    assertNoSecrets(JSON.stringify(literalRead.json ?? literalRead.text), "literal read");
    assert.equal(literalRead.status, 200);
    assert.equal(literalRead.json?.content_text, literalText);

    const emptySha = createHash("sha256").update("").digest("hex");
    const emptyManifest = {
      schema_version: 1,
      policy_version: "project-context-manifest-v1",
      root_kind: "git-checkout",
      head_commit: null,
      worktree_state: "unknown",
      files: [
        {
          path: "empty.txt",
          kind: "tracked",
          blob_sha: null,
          size_bytes: 0,
          text: true,
          old_path: null,
        },
      ],
      omissions: [],
    };
    // Publish a manifest revision that admits empty.txt (use HTTP RPC directly, synthetic).
    const emptyManifestPub = await httpJson(`${base}/rpc/project_context_publish_manifest`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_manifest: emptyManifest,
        p_client_sequence: 2,
        p_client_recorded_at: "2026-12-07T00:00:10Z",
      },
    });
    assertNoSecrets(
      JSON.stringify(emptyManifestPub.json ?? emptyManifestPub.text),
      "empty manifest publish",
    );
    assert.equal(
      emptyManifestPub.status,
      200,
      `empty manifest publish status ${emptyManifestPub.status}`,
    );
    const emptyRevId = emptyManifestPub.json?.revision_id;
    const emptyRevDigest = emptyManifestPub.json?.revision_digest;
    const emptyPub = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: emptyRevId,
        p_revision_digest: emptyRevDigest,
        p_path: "empty.txt",
        p_content_text: "",
        p_client_content_sha256: emptySha,
      },
    });
    assertNoSecrets(JSON.stringify(emptyPub.json ?? emptyPub.text), "empty file publish");
    assert.equal(emptyPub.status, 200);
    assert.equal(emptyPub.json?.size_bytes, 0);
    const emptyRead = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: emptyRevId,
        p_path: "empty.txt",
      },
    });
    assertNoSecrets(JSON.stringify(emptyRead.json ?? emptyRead.text), "empty read");
    assert.equal(emptyRead.status, 200);
    assert.equal(emptyRead.json?.content_text, "");
    log("literal backslash-000 and empty text round-tripped");

    // Dropped response after committed publish then identical retry duplicate + one row.
    mark("context-file-drop-retry");
    const droppedPath = "dropped.txt";
    const droppedManifest2 = {
      schema_version: 1,
      policy_version: "project-context-manifest-v1",
      root_kind: "git-checkout",
      head_commit: null,
      worktree_state: "unknown",
      files: [
        {
          path: droppedPath,
          kind: "tracked",
          blob_sha: null,
          size_bytes: 5,
          text: true,
          old_path: null,
        },
      ],
      omissions: [],
    };
    const droppedManifestPub = await httpJson(`${base}/rpc/project_context_publish_manifest`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_manifest: droppedManifest2,
        p_client_sequence: 3,
        p_client_recorded_at: "2026-12-07T00:00:11Z",
      },
    });
    assertNoSecrets(
      JSON.stringify(droppedManifestPub.json ?? droppedManifestPub.text),
      "dropped manifest publish",
    );
    assert.equal(droppedManifestPub.status, 200);
    const dropRevId = droppedManifestPub.json?.revision_id;
    const dropRevDigest = droppedManifestPub.json?.revision_digest;
    const droppedText = "hello";
    const droppedSha = createHash("sha256").update(droppedText).digest("hex");
    let droppedFileCount = 0;
    proxyControl.shouldDropResponse = ({ path }) => {
      if (path === "/rpc/project_context_publish_file" && droppedFileCount === 0) {
        droppedFileCount += 1;
        return true;
      }
      return false;
    };
    let dropErr = null;
    try {
      await httpJson(`${base}/rpc/project_context_publish_file`, {
        method: "POST",
        headers: anonHeaders(),
        timeout: 5_000,
        body: {
          p_project_id: projectId,
          p_source_id: sourceId,
          p_credential: sourceCredential,
          p_revision_id: dropRevId,
          p_revision_digest: dropRevDigest,
          p_path: droppedPath,
          p_content_text: droppedText,
          p_client_content_sha256: droppedSha,
        },
      });
    } catch (e) {
      dropErr = e;
    }
    proxyControl.shouldDropResponse = null;
    assert.ok(dropErr, "dropped file publish should fail at client transport");

    const rowCountAfterDrop = JSON.parse(
      psql(
        `select count(*)::int from public.project_context_file_blobs where project_id='${projectId}' and source_id='${sourceId}' and revision_id='${dropRevId}' and path='${droppedPath}';`,
      ),
    );
    assert.equal(rowCountAfterDrop, 1, "dropped response should still commit one file row");

    const retryFile = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: dropRevId,
        p_revision_digest: dropRevDigest,
        p_path: droppedPath,
        p_content_text: droppedText,
        p_client_content_sha256: droppedSha,
      },
    });
    assertNoSecrets(JSON.stringify(retryFile.json ?? retryFile.text), "file retry response");
    assert.equal(retryFile.status, 200);
    assert.equal(retryFile.json?.duplicate, true);
    assert.equal(
      retryFile.json?.stored_sha256,
      createHash("sha256").update(droppedText).digest("hex"),
    );
    const rowCountAfterRetry = JSON.parse(
      psql(
        `select count(*)::int from public.project_context_file_blobs where project_id='${projectId}' and source_id='${sourceId}' and revision_id='${dropRevId}' and path='${droppedPath}';`,
      ),
    );
    assert.equal(rowCountAfterRetry, 1, "retry must not create second row");
    log("dropped file publish committed once; retry returned duplicate with one row");

    // Conflict: different received content including same redacted bytes -> PT409, unchanged read.
    mark("context-file-conflict");
    const conflictA = `token=sk-${"a".repeat(20)}`;
    const conflictB = `token=sk-${"b".repeat(20)}`;
    const conflictShaA = createHash("sha256").update(conflictA).digest("hex");
    const conflictShaB = createHash("sha256").update(conflictB).digest("hex");
    const conflictManifest = {
      schema_version: 1,
      policy_version: "project-context-manifest-v1",
      root_kind: "git-checkout",
      head_commit: null,
      worktree_state: "unknown",
      files: [
        {
          path: "secret.ts",
          kind: "tracked",
          blob_sha: null,
          size_bytes: 10,
          text: true,
          old_path: null,
        },
      ],
      omissions: [],
    };
    const conflictManifestPub = await httpJson(`${base}/rpc/project_context_publish_manifest`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_manifest: conflictManifest,
        p_client_sequence: 4,
        p_client_recorded_at: "2026-12-07T00:00:12Z",
      },
    });
    assertNoSecrets(
      JSON.stringify(conflictManifestPub.json ?? conflictManifestPub.text),
      "conflict manifest publish",
    );
    assert.equal(conflictManifestPub.status, 200);
    const confRevId = conflictManifestPub.json?.revision_id;
    const confRevDigest = conflictManifestPub.json?.revision_digest;
    const conflictPubA = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: confRevId,
        p_revision_digest: confRevDigest,
        p_path: "secret.ts",
        p_content_text: conflictA,
        p_client_content_sha256: conflictShaA,
      },
    });
    assertNoSecrets(JSON.stringify(conflictPubA.json ?? conflictPubA.text), "conflict publish A");
    assert.equal(conflictPubA.status, 200);
    const readBeforeConflict = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: confRevId,
        p_path: "secret.ts",
      },
    });
    assertNoSecrets(
      JSON.stringify(readBeforeConflict.json ?? readBeforeConflict.text),
      "read before conflict",
    );
    assert.equal(readBeforeConflict.status, 200);
    assert.equal(
      readBeforeConflict.json?.content_text,
      "token=[redacted]",
      "conflict fixture should redact to stable text",
    );
    const conflictPubB = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: confRevId,
        p_revision_digest: confRevDigest,
        p_path: "secret.ts",
        p_content_text: conflictB,
        p_client_content_sha256: conflictShaB,
      },
    });
    assertNoSecrets(JSON.stringify(conflictPubB.json ?? conflictPubB.text), "conflict publish B");
    assert.equal(conflictPubB.status, 409, `conflict status ${conflictPubB.status}`);
    assert.equal(conflictPubB.json?.code, "PT409");
    const readAfterConflict = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: confRevId,
        p_path: "secret.ts",
      },
    });
    assertNoSecrets(
      JSON.stringify(readAfterConflict.json ?? readAfterConflict.text),
      "read after conflict",
    );
    assert.equal(readAfterConflict.status, 200);
    assert.deepEqual(
      readAfterConflict.json,
      readBeforeConflict.json,
      "conflict must not change stored read",
    );
    log("conflicting file publish rejected (409/PT409) and stored read unchanged");

    // Denials: foreign/anon read and direct table access.
    mark("context-file-denials");
    const foreignFileRead = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerB)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: revisionId,
        p_path: "src.ts",
      },
    });
    assertNoSecrets(
      JSON.stringify(foreignFileRead.json ?? foreignFileRead.text),
      "foreign file read",
    );
    assert.equal(foreignFileRead.status, 500);
    assert.equal(foreignFileRead.json?.code, "P0002");
    const anonFileRead = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: revisionId,
        p_path: "src.ts",
      },
    });
    assertNoSecrets(JSON.stringify(anonFileRead.json ?? anonFileRead.text), "anon file read");
    assert.equal(anonFileRead.status, 401);
    assert.equal(anonFileRead.json?.code, "42501");
    const fileTableAnon = await httpJson(`${base}/project_context_file_blobs?select=path&limit=1`, {
      headers: anonHeaders(),
    });
    assertNoSecrets(JSON.stringify(fileTableAnon.json ?? fileTableAnon.text), "anon file table");
    assert.equal(fileTableAnon.status, 401);
    assert.equal(String(fileTableAnon.json?.code || ""), "42501");
    const fileTableAuth = await httpJson(`${base}/project_context_file_blobs?select=path&limit=1`, {
      headers: authHeaders(ownerToken(ownerA)),
    });
    assertNoSecrets(JSON.stringify(fileTableAuth.json ?? fileTableAuth.text), "auth file table");
    assert.equal(fileTableAuth.status, 403);
    assert.equal(String(fileTableAuth.json?.code || ""), "42501");
    log("file read/table denials asserted (foreign/anon/authenticated direct)");

    // Invalid path/hash/digest rejection with no insert.
    mark("context-file-invalid");
    const rowsBeforeInvalid = JSON.parse(
      psql(
        `select count(*)::int from public.project_context_file_blobs where project_id='${projectId}' and source_id='${sourceId}';`,
      ),
    );
    const badPath = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: revisionId,
        p_revision_digest: revisionDigest,
        p_path: "../bad.ts",
        p_content_text: "x",
        p_client_content_sha256: createHash("sha256").update("x").digest("hex"),
      },
    });
    assertNoSecrets(JSON.stringify(badPath.json ?? badPath.text), "bad path publish");
    assert.equal(badPath.status, 400);
    assert.equal(badPath.json?.code, "22023");
    const badHash = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: revisionId,
        p_revision_digest: revisionDigest,
        p_path: "src.ts",
        p_content_text: "x",
        p_client_content_sha256: "0".repeat(64),
      },
    });
    assertNoSecrets(JSON.stringify(badHash.json ?? badHash.text), "bad hash publish");
    assert.equal(badHash.status, 400);
    assert.equal(badHash.json?.code, "22023");
    const badDigest = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: revisionId,
        p_revision_digest: `sha256:${"0".repeat(64)}`,
        p_path: "src.ts",
        p_content_text: "x",
        p_client_content_sha256: createHash("sha256").update("x").digest("hex"),
      },
    });
    assertNoSecrets(JSON.stringify(badDigest.json ?? badDigest.text), "bad digest publish");
    assert.equal(badDigest.status, 409);
    assert.equal(badDigest.json?.code, "PT409");
    const rowsAfterInvalid = JSON.parse(
      psql(
        `select count(*)::int from public.project_context_file_blobs where project_id='${projectId}' and source_id='${sourceId}';`,
      ),
    );
    assert.equal(
      rowsAfterInvalid,
      rowsBeforeInvalid,
      "invalid publish attempts must not insert rows",
    );
    log("invalid file publish requests rejected with no inserts");

    // --- packaged CLI publish-file over real gateway (synthetic, no private data) ---
    mark("context-file-cli-prepare");
    const cliFilePath = "cli-proof.txt";
    const cliFileText = "hello from packaged cli\n";
    const cliFileSha = createHash("sha256").update(cliFileText).digest("hex");
    writeFileSync(join(root, cliFilePath), cliFileText);
    // Direct HTTP manifest publishes above advanced server sequences; keep local outbox
    // sequence ahead of them so this CLI case proves the packaged command, not seq conflicts.
    const ctxSeqDb = new DatabaseSync(contextDbPath);
    try {
      const pendingManifest = ctxSeqDb
        .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
        .get(projectId, sourceId);
      assert.equal(
        Number(pendingManifest.n),
        0,
        "manifest pending should be clear before CLI publish-file",
      );
      ctxSeqDb
        .prepare("UPDATE source_state SET next_sequence=? WHERE project_id=? AND source_id=?")
        .run(100, projectId, sourceId);
    } finally {
      ctxSeqDb.close();
    }

    mark("context-file-cli-publish");
    const publishFileCli = await runAsync(
      process.execPath,
      [cli, "project", "context", "publish-file", root, cliFilePath],
      {
        cwd: root,
        env: contextEnv,
        timeout: 60_000,
      },
    );
    const publishFileCliRaw = `${publishFileCli.stdout || ""}${publishFileCli.stderr || ""}`;
    assertNoSecrets(publishFileCliRaw, "context publish-file cli output");
    const publishFileCliStatus = JSON.parse(String(publishFileCli.stdout || "{}").trim() || "{}");
    assert.equal(
      publishFileCli.status,
      0,
      `context publish-file cli failed: ${safe(publishFileCliRaw).slice(0, 500)}`,
    );
    assert.equal(publishFileCliStatus.published, true);
    assert.equal(publishFileCliStatus.pending, false);
    assert.equal(publishFileCliStatus.blocked, false);
    assert.equal(publishFileCliStatus.incomplete, false);
    assert.equal(publishFileCliStatus.status, "delivered");
    assert.equal(publishFileCliStatus.path, cliFilePath);
    assert.equal(publishFileCliStatus.sequence, 100);
    assert.match(String(publishFileCliStatus.revisionId || ""), /^[0-9a-f-]{36}$/);
    assert.match(String(publishFileCliStatus.revisionDigest || ""), /^sha256:[0-9a-f]{64}$/);

    mark("context-file-cli-owner-read");
    const cliFileRead = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: publishFileCliStatus.revisionId,
        p_path: cliFilePath,
      },
    });
    const cliFileReadRaw = JSON.stringify(cliFileRead.json ?? cliFileRead.text);
    assertNoSecrets(cliFileReadRaw, "context publish-file cli owner read");
    assert.equal(
      cliFileRead.status,
      200,
      `cli publish-file owner read status ${cliFileRead.status}: ${safe(cliFileReadRaw).slice(0, 400)}`,
    );
    assert.equal(cliFileRead.json?.project_id, projectId);
    assert.equal(cliFileRead.json?.source_id, sourceId);
    assert.equal(cliFileRead.json?.revision_id, publishFileCliStatus.revisionId);
    assert.equal(cliFileRead.json?.revision_digest, publishFileCliStatus.revisionDigest);
    assert.equal(cliFileRead.json?.path, cliFilePath);
    assert.equal(cliFileRead.json?.content_text, cliFileText);
    assert.equal(cliFileRead.json?.redaction_applied, false);
    assert.equal(cliFileRead.json?.client_content_sha256, cliFileSha);
    assert.equal(cliFileRead.json?.stored_sha256, cliFileSha);
    assert.equal(cliFileRead.json?.size_bytes, Buffer.byteLength(cliFileText));
    assert.equal(
      createHash("sha256")
        .update(String(cliFileRead.json?.content_text || ""))
        .digest("hex"),
      cliFileRead.json?.stored_sha256,
    );

    const cliManifestRead = await httpJson(`${base}/rpc/project_context_read_manifest`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: { p_project_id: projectId, p_source_id: sourceId },
    });
    assertNoSecrets(
      JSON.stringify(cliManifestRead.json ?? cliManifestRead.text),
      "context publish-file cli manifest read",
    );
    assert.equal(cliManifestRead.status, 200);
    const cliManifestFiles = new Map(
      (cliManifestRead.json?.manifest?.files || []).map((f) => [f.path, f]),
    );
    assert.equal(cliManifestFiles.get(cliFilePath)?.kind, "untracked");
    assert.equal(
      (cliManifestRead.json?.manifest?.files || []).some((f) => f.path === cliFilePath),
      true,
      "manifest read must include the CLI-published file path",
    );

    const cliFileRows = JSON.parse(
      psql(`select coalesce(json_agg(json_build_object(
      'revision_id', revision_id::text,
      'revision_digest', revision_digest,
      'path', path,
      'content_text', content_text,
      'client_content_sha256', client_content_sha256,
      'stored_sha256', stored_sha256,
      'size_bytes', size_bytes,
      'redaction_applied', redaction_applied
    )), '[]'::json) from public.project_context_file_blobs where project_id='${projectId}' and source_id='${sourceId}' and revision_id='${publishFileCliStatus.revisionId}' and path='${cliFilePath.replace(/'/g, "''")}';`),
    );
    assert.equal(cliFileRows.length, 1, "CLI publish-file should create exactly one file row");
    assert.equal(cliFileRows[0].revision_id, publishFileCliStatus.revisionId);
    assert.equal(cliFileRows[0].revision_digest, publishFileCliStatus.revisionDigest);
    assert.equal(cliFileRows[0].path, cliFilePath);
    assert.equal(cliFileRows[0].content_text, cliFileText);
    assert.equal(cliFileRows[0].client_content_sha256, cliFileSha);
    assert.equal(cliFileRows[0].stored_sha256, cliFileSha);
    assert.equal(Number(cliFileRows[0].size_bytes), Buffer.byteLength(cliFileText));
    assert.equal(cliFileRows[0].redaction_applied, false);
    log("packaged CLI publish-file delivered and owner read returned exact source");

    mark("revoke-source");
    const revokeRes = await httpJson(`${base}/rpc/project_source_revoke`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: { p_project_id: projectId, p_source_id: sourceId },
    });
    assert.equal(revokeRes.status, 200, `revoke status ${revokeRes.status}`);
    assert.equal(revokeRes.json, true);
    log("source revoked via gateway");

    // pause gateway so the next hook's detached flush doesn't race; queue admission is local
    mark("pause-gateway-for-revoked-check");
    docker(["pause", apiName], { timeout: 30_000 });

    mark("hook-after-revoke");
    const hook2Payload = JSON.stringify({
      session_id: "synthetic-session-2",
      hook_event_name: "PostToolUse",
      cwd: root,
      prompt: "after revoke canary",
    });
    const hook2 = await runAsync("bash", ["-lc", hookCommand], {
      cwd: root,
      env: { ...process.env, HOME: homeDir, QUOLI_HOME: quoliHome, QUOLI_NO_UPDATE_CHECK: "1" },
      input: hook2Payload,
      timeout: 20_000,
    });
    const hook2Raw = `${hook2.stdout || ""}${hook2.stderr || ""}`;
    assertNoSecrets(hook2Raw, "post-revoke hook output");
    assert.equal(hook2.status, 0, `post-revoke hook failed: ${safe(hook2Raw).slice(0, 400)}`);

    // wait for detached flush to settle as network error (paused)
    mark("wait-post-revoke-flush");
    let settled2 = null;
    const deadline2 = Date.now() + 25_000;
    while (Date.now() < deadline2) {
      const odb = new DatabaseSync(outboxPath, { readOnly: true });
      const pending = Number(odb.prepare("SELECT COUNT(*) AS n FROM pending").get().n);
      const delivery = odb
        .prepare("SELECT error, blocked, lease, retry_at FROM delivery LIMIT 1")
        .get();
      odb.close();
      if (pending === 1 && delivery && delivery.error && !delivery.lease) {
        settled2 = { pending, delivery };
        break;
      }
      await delay(200);
    }
    assert(settled2, "post-revoke queued event did not settle");
    assert.equal(settled2.pending, 1);
    log("post-revoke event queued locally (offline)");

    mark("unpause-gateway-for-revoked-check");
    docker(["unpause", apiName], { timeout: 30_000 });
    await waitForPostgrest(base);

    // direct HTTP ingest attempt with revoked credential must fail
    mark("direct-ingest-revoked");
    const revokedIngest = await httpJson(`${base}/rpc/project_ingest`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: binding.credential,
        p_batch: {
          schema_version: 1,
          events: [
            {
              event_id: randomUUID(),
              source_sequence: 999,
              recorded_at: new Date().toISOString(),
              agent: "claude-code",
              payload: {
                session_id: "synthetic-session-2",
                hook_event_name: "PostToolUse",
                cwd: ".",
              },
            },
          ],
        },
      },
    });
    assert.notEqual(revokedIngest.status, 200, "revoked source must not append");
    assert.equal(
      revokedIngest.status,
      403,
      `unexpected revoked ingest status ${revokedIngest.status}`,
    );
    assert.equal(revokedIngest.json?.code, "28000", "revoked ingest SQLSTATE");
    const revokedIngestRaw = JSON.stringify(revokedIngest.json ?? revokedIngest.text);
    assertNoSecrets(revokedIngestRaw, "revoked ingest response");
    log(`revoked direct ingest denied (${revokedIngest.status} ${revokedIngest.json?.code})`);

    // manual flush should fail with auth block and retain queue
    mark("flush-after-revoke");
    const flush2 = await runAsync(process.execPath, [cli, "project", "flush", root], {
      cwd: root,
      env: { ...process.env, HOME: homeDir, QUOLI_HOME: quoliHome, QUOLI_NO_UPDATE_CHECK: "1" },
      timeout: 60_000,
    });
    const flush2Raw = `${flush2.stdout || ""}${flush2.stderr || ""}`;
    assertNoSecrets(flush2Raw, "post-revoke flush output");
    const flush2Text = safe(flush2Raw);
    assert.notEqual(flush2.status, 0, `flush after revoke must fail: ${flush2Text.slice(0, 300)}`);
    const flush2Status = JSON.parse(String(flush2.stdout || "{}").trim() || "{}");
    assert.equal(flush2Status.pending, 1, "revoked queue should be retained");
    assert.equal(flush2Status.blocked, true, "revoked source should be blocked");
    assert.equal(flush2Status.lastError, "authorization");
    log("flush after revoke blocked (authorization), queue retained");

    // confirm no extra SQL row was inserted
    const totalRows = psql(
      `select count(*) from public.project_events where source_id='${sourceId}';`,
    );
    assert.equal(totalRows, "1", "revoked append created rows");

    // revoked source must also block packaged context publish (no new revision, pending retained)
    mark("context-publish-after-revoke");
    const revCountBeforeRevokePublish = JSON.parse(
      psql(
        `select count(*)::int from public.project_context_revisions where project_id='${projectId}' and source_id='${sourceId}';`,
      ),
    );
    writeFileSync(join(root, "note.txt"), "untracked changed after revoke\n");
    const publishRevoked = await runAsync(
      process.execPath,
      [cli, "project", "context", "publish", root],
      {
        cwd: root,
        env: { ...process.env, HOME: homeDir, QUOLI_HOME: quoliHome, QUOLI_NO_UPDATE_CHECK: "1" },
        timeout: 60_000,
      },
    );
    const publishRevokedRaw = `${publishRevoked.stdout || ""}${publishRevoked.stderr || ""}`;
    assertNoSecrets(publishRevokedRaw, "context publish after revoke output");
    assert.notEqual(
      publishRevoked.status,
      0,
      `context publish after revoke must fail: ${safe(publishRevokedRaw).slice(0, 400)}`,
    );
    const publishRevokedStatus = JSON.parse(String(publishRevoked.stdout || "{}").trim() || "{}");
    assert.equal(publishRevokedStatus.published, false);
    assert.equal(publishRevokedStatus.pending, true);
    assert.equal(publishRevokedStatus.blocked, true);
    const ctxDbRevoked = new DatabaseSync(contextDbPath);
    try {
      const pending = ctxDbRevoked
        .prepare("SELECT COUNT(*) AS n FROM pending WHERE project_id=? AND source_id=?")
        .get(projectId, sourceId);
      assert.equal(Number(pending.n), 1, "revoked context publish should retain pending");
    } finally {
      ctxDbRevoked.close();
    }
    const revRowsAfterRevoke = JSON.parse(
      psql(
        `select coalesce(json_agg(json_build_object('revision_id', revision_id::text, 'client_sequence', client_sequence)), '[]'::json) from public.project_context_revisions where project_id='${projectId}' and source_id='${sourceId}';`,
      ),
    );
    assert.equal(
      revRowsAfterRevoke.length,
      revCountBeforeRevokePublish,
      "revoked context publish must not create a new revision",
    );
    log("context publish after revoke blocked, pending retained, no new revision");

    // Revoked source cannot publish file; owner can still read retained admitted file.
    mark("context-file-after-revoke");
    const rowsBeforeRevokedFilePub = JSON.parse(
      psql(
        `select count(*)::int from public.project_context_file_blobs where project_id='${projectId}' and source_id='${sourceId}';`,
      ),
    );
    const revokedFilePub = await httpJson(`${base}/rpc/project_context_publish_file`, {
      method: "POST",
      headers: anonHeaders(),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_credential: sourceCredential,
        p_revision_id: revisionId,
        p_revision_digest: revisionDigest,
        p_path: "src.ts",
        p_content_text: "after revoke",
        p_client_content_sha256: createHash("sha256").update("after revoke").digest("hex"),
      },
    });
    assertNoSecrets(
      JSON.stringify(revokedFilePub.json ?? revokedFilePub.text),
      "revoked file publish",
    );
    assert.equal(
      revokedFilePub.status,
      403,
      `revoked file publish status ${revokedFilePub.status}`,
    );
    assert.equal(revokedFilePub.json?.code, "28000");
    const retainedRead = await httpJson(`${base}/rpc/project_context_read_file`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_revision_id: revisionId,
        p_path: "src.ts",
      },
    });
    assertNoSecrets(
      JSON.stringify(retainedRead.json ?? retainedRead.text),
      "retained file read after revoke",
    );
    assert.equal(retainedRead.status, 200);
    assert.equal(retainedRead.json?.content_text.includes("[redacted]"), true);
    assert.equal(retainedRead.json?.content_text.includes(fileCanary), false);
    const rowsAfterRevokedPub = JSON.parse(
      psql(
        `select count(*)::int from public.project_context_file_blobs where project_id='${projectId}' and source_id='${sourceId}';`,
      ),
    );
    assert.equal(
      rowsAfterRevokedPub,
      rowsBeforeRevokedFilePub,
      "revoked file publish must not insert rows",
    );
    log("revoked file publish denied; retained owner read still works");

    // --- owner reads remain available after source revocation (synthetic evidence) ---
    mark("owner-read-revoked-history");
    const readEvents = await httpJson(`${base}/rpc/project_read_events`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: { p_project_id: projectId, p_limit: 5, p_cursor: null },
    });
    assert.equal(readEvents.status, 200, `project_read_events status ${readEvents.status}`);
    assert.equal(readEvents.json?.schema_version, 1);
    assert.equal(readEvents.json?.project_id, projectId);
    assert.equal(Array.isArray(readEvents.json?.events), true);
    assert.equal(readEvents.json.events.length, 1);
    assert.equal(readEvents.json.next_cursor, null);
    const stored = readEvents.json.events[0];
    assert.equal(stored.project_id, projectId);
    assert.equal(stored.source_id, sourceId);
    assert.equal(stored.event_id, stableEventId);
    assert.equal(stored.source_sequence, stableSequence);
    assert.equal(stored.agent, "claude-code");
    assert.deepEqual(stored.payload, payload);
    assert.equal(Date.parse(stored.recorded_at), Date.parse(String(event.recorded_at)));
    assert.equal(typeof stored.received_at, "string");
    assert.ok(Number.isFinite(Date.parse(stored.received_at)));
    assertNoSecrets(JSON.stringify(readEvents.json), "project_read_events response");
    log("owner raw event read returns exact stored evidence after packaged flush");

    const listA = await httpJson(`${base}/rpc/project_list_sessions`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: { p_project_id: projectId, p_limit: 10, p_cursor: null },
    });
    assert.equal(listA.status, 200, `project_list_sessions status ${listA.status}`);
    assert.deepEqual(listA.json, {
      schema_version: 1,
      project_id: projectId,
      sessions: [
        {
          project_id: projectId,
          source_id: sourceId,
          agent: "claude-code",
          session_id: "synthetic-session-1",
          event_count: 1,
          first_received_at: stored.received_at,
          last_received_at: stored.received_at,
          prompt_hint: payload.prompt.slice(0, 240),
        },
      ],
      next_cursor: null,
    });
    assertNoSecrets(JSON.stringify(listA.json), "project_list_sessions response");
    log("owner session list shows revoked-source history (exact identity/count/prompt)");

    const sessEvents = await httpJson(`${base}/rpc/project_read_session_events`, {
      method: "POST",
      headers: authHeaders(ownerToken(ownerA)),
      body: {
        p_project_id: projectId,
        p_source_id: sourceId,
        p_agent: "claude-code",
        p_session_id: "synthetic-session-1",
        p_limit: 5,
        p_cursor: null,
      },
    });
    assert.equal(sessEvents.status, 200, `project_read_session_events status ${sessEvents.status}`);
    assert.deepEqual(sessEvents.json, {
      schema_version: 1,
      project_id: projectId,
      source_id: sourceId,
      agent: "claude-code",
      session_id: "synthetic-session-1",
      events: [stored],
      next_cursor: null,
    });
    assertNoSecrets(JSON.stringify(sessEvents.json), "project_read_session_events response");
    log("owner scoped session read returns exact event after revocation");

    mark("deny-read-review");
    const deny = async (name, path, tokenHeader, body, expectedStatus, expectedCode) => {
      const res = await httpJson(`${base}${path}`, { method: "POST", headers: tokenHeader, body });
      const raw = JSON.stringify(res.json ?? res.text);
      assertNoSecrets(raw, name);
      assert.equal(res.status, expectedStatus, `${name} status ${res.status} ${safe(raw)}`);
      assert.equal(res.json?.code, expectedCode, `${name} SQLSTATE ${safe(raw)}`);
      return res;
    };
    const ownerAHeaders = authHeaders(ownerToken(ownerA));
    const ownerBHeaders = authHeaders(ownerToken(ownerB));
    const anonH = anonHeaders();
    const reviewArgs = {
      p_project_id: projectId,
      p_source_id: sourceId,
      p_agent: "claude-code",
      p_session_id: "synthetic-session-1",
    };
    await deny(
      "list_sessions foreign",
      "/rpc/project_list_sessions",
      ownerBHeaders,
      { p_project_id: projectId, p_limit: 10, p_cursor: null },
      500,
      "P0002",
    );
    await deny(
      "list_sessions anon",
      "/rpc/project_list_sessions",
      anonH,
      { p_project_id: projectId, p_limit: 10, p_cursor: null },
      401,
      "42501",
    );
    await deny(
      "read_session_events foreign",
      "/rpc/project_read_session_events",
      ownerBHeaders,
      { ...reviewArgs, p_limit: 5, p_cursor: null },
      500,
      "P0002",
    );
    await deny(
      "read_session_events anon",
      "/rpc/project_read_session_events",
      anonH,
      { ...reviewArgs, p_limit: 5, p_cursor: null },
      401,
      "42501",
    );
    await deny(
      "read_events foreign",
      "/rpc/project_read_events",
      ownerBHeaders,
      { p_project_id: projectId, p_limit: 5, p_cursor: null },
      500,
      "P0002",
    );
    await deny(
      "read_events anon",
      "/rpc/project_read_events",
      anonH,
      { p_project_id: projectId, p_limit: 5, p_cursor: null },
      401,
      "42501",
    );
    await deny(
      "review_get foreign",
      "/rpc/project_session_review_get",
      ownerBHeaders,
      reviewArgs,
      500,
      "P0002",
    );
    await deny(
      "review_get anon",
      "/rpc/project_session_review_get",
      anonH,
      reviewArgs,
      401,
      "42501",
    );
    await deny(
      "review_finish foreign",
      "/rpc/project_session_review_finish",
      ownerBHeaders,
      {
        ...reviewArgs,
        p_expected_state_version: 0,
        p_expected_event_count: 1,
        p_expected_max_source_sequence: 1,
      },
      500,
      "P0002",
    );
    await deny(
      "review_finish anon",
      "/rpc/project_session_review_finish",
      anonH,
      {
        ...reviewArgs,
        p_expected_state_version: 0,
        p_expected_event_count: 1,
        p_expected_max_source_sequence: 1,
      },
      401,
      "42501",
    );
    await deny(
      "review_undo foreign",
      "/rpc/project_session_review_undo",
      ownerBHeaders,
      { ...reviewArgs, p_expected_state_version: 1 },
      500,
      "P0002",
    );
    await deny(
      "review_undo anon",
      "/rpc/project_session_review_undo",
      anonH,
      { ...reviewArgs, p_expected_state_version: 1 },
      401,
      "42501",
    );
    log("foreign/anon denied for read + review RPCs with exact status/SQLSTATE");

    // direct table access denied (no grants; RLS enabled)
    for (const table of ["project_sessions", "project_session_reviews", "project_events"]) {
      for (const [label, headers, expectedStatus] of [
        ["anon", anonH, 401],
        ["owner", ownerAHeaders, 403],
      ]) {
        const res = await httpJson(`${base}/${table}?select=*&limit=1`, { method: "GET", headers });
        assert.equal(
          res.status,
          expectedStatus,
          `direct ${label} ${table} status ${res.status} ${JSON.stringify(res.json)}`,
        );
        assert.equal(
          res.json?.code,
          "42501",
          `direct ${label} ${table} SQLSTATE ${JSON.stringify(res.json)}`,
        );
        assertNoSecrets(JSON.stringify(res.json ?? res.text), `direct ${label} ${table}`);
      }
    }
    log(
      "direct table access denied for sessions/review/events (anon 401, owner 403, SQLSTATE 42501)",
    );

    // --- synthetic fixtures for session cursor + review-state roundtrip (HTTP only) ---
    mark("review-fixtures");
    const create2 = await httpJson(`${base}/rpc/project_create`, {
      method: "POST",
      headers: ownerAHeaders,
      body: { p_name: "Gateway Check Review", p_consent: "full-project-v1" },
    });
    assert.equal(create2.status, 200, `project_create(2) status ${create2.status}`);
    const project2Row = Array.isArray(create2.json) ? create2.json[0] : create2.json;
    const project2 = project2Row?.project_id;
    assert.equal(typeof project2, "string");

    const start2 = await httpJson(`${base}/rpc/project_setup_start`, {
      method: "POST",
      headers: ownerAHeaders,
      body: { p_project_id: project2, p_consent: "full-project-v1" },
    });
    assert.equal(start2.status, 200, `project_setup_start(2) status ${start2.status}`);
    const code2 = start2.json?.code;
    assert.match(String(code2), /^qc_[0-9a-f]{48}$/);

    const exchange2 = await httpJson(`${base}/rpc/project_exchange`, {
      method: "POST",
      headers: anonH,
      body: { p_project_id: project2, p_code: code2, p_consent: "full-project-v1" },
    });
    assert.equal(exchange2.status, 200, `project_exchange(2) status ${exchange2.status}`);
    const source2 = exchange2.json?.source_id;
    const credential2 = exchange2.json?.credential;
    assert.equal(typeof source2, "string");
    assert.match(String(credential2), /^qp_[0-9a-f]{64}$/);
    assertNoSecrets(
      JSON.stringify({ status: exchange2.status, project_id: project2, source_id: source2 }),
      "exchange2",
    );

    const t1 = "2026-12-07T00:00:01.000Z";
    const t2 = "2026-12-07T00:00:02.000Z";
    const t3 = "2026-12-07T00:00:03.000Z";
    const t4 = "2026-12-07T00:00:04.000Z";
    const e1 = "00000000-0000-4000-8000-0000000000e1";
    const e2 = "00000000-0000-4000-8000-0000000000e2";
    const e3 = "00000000-0000-4000-8000-0000000000e3";
    const e4 = "00000000-0000-4000-8000-0000000000e4";
    const sCursor = "s-cursor";
    const sOther = "s-other";
    const agent = "codex";
    const mk = (event_id, source_sequence, recorded_at, session_id, hook_event_name, prompt) => ({
      event_id,
      source_sequence,
      recorded_at,
      agent,
      payload: {
        schema_version: 1,
        session_id,
        hook_event_name,
        cwd: ".",
        ...(prompt ? { prompt } : {}),
      },
    });
    const ingestRes = await httpJson(`${base}/rpc/project_ingest`, {
      method: "POST",
      headers: anonH,
      body: {
        p_project_id: project2,
        p_source_id: source2,
        p_credential: credential2,
        p_batch: {
          schema_version: 1,
          events: [
            mk(e1, 1, t1, sCursor, "SessionStart"),
            mk(e2, 2, t2, sCursor, "UserPromptSubmit", "Review this change"),
            mk(e3, 3, t3, sCursor, "PostToolUse"),
            mk(e4, 4, t4, sOther, "UserPromptSubmit", "Other session"),
          ],
        },
      },
    });
    assert.equal(ingestRes.status, 200, `ingest fixtures status ${ingestRes.status}`);
    assert.deepEqual(ingestRes.json?.acknowledged, [e1, e2, e3, e4]);
    log("synthetic fixture events ingested via HTTP");

    // Session list cursor traversal (2 sessions, limit 1 => page + terminal page)
    mark("session-list-cursor");
    const listPage1 = await httpJson(`${base}/rpc/project_list_sessions`, {
      method: "POST",
      headers: ownerAHeaders,
      body: { p_project_id: project2, p_limit: 1, p_cursor: null },
    });
    assert.equal(listPage1.status, 200);
    assert.equal(listPage1.json?.sessions?.length, 1);
    assert.equal(listPage1.json.sessions[0].session_id, sOther); // desc tie-break after same received_at
    assert.equal(listPage1.json.sessions[0].source_id, source2);
    assert.equal(listPage1.json.sessions[0].agent, agent);
    assert.equal(listPage1.json.sessions[0].event_count, 1);
    assert.equal(listPage1.json.sessions[0].prompt_hint, "Other session");
    const listCursor1 = listPage1.json.next_cursor;
    assert.deepEqual(listCursor1, {
      last_received_at: listPage1.json.sessions[0].last_received_at,
      source_id: source2,
      agent,
      session_id: sOther,
    });

    const listPage2 = await httpJson(`${base}/rpc/project_list_sessions`, {
      method: "POST",
      headers: ownerAHeaders,
      body: { p_project_id: project2, p_limit: 1, p_cursor: listCursor1 },
    });
    assert.equal(listPage2.status, 200);
    assert.equal(listPage2.json?.sessions?.length, 1);
    assert.equal(listPage2.json.sessions[0].session_id, sCursor);
    assert.equal(listPage2.json.sessions[0].source_id, source2);
    assert.equal(listPage2.json.sessions[0].agent, agent);
    assert.equal(listPage2.json.sessions[0].event_count, 3);
    assert.equal(listPage2.json.sessions[0].prompt_hint, "Review this change");
    assert.equal(listPage2.json.next_cursor, null); // terminal page
    log("session list cursor traversal verified (2 pages, terminal null cursor)");

    // Session event cursor traversal (3 events, limit 2 => page + terminal page)
    mark("session-events-cursor");
    const evPage1 = await httpJson(`${base}/rpc/project_read_session_events`, {
      method: "POST",
      headers: ownerAHeaders,
      body: {
        p_project_id: project2,
        p_source_id: source2,
        p_agent: agent,
        p_session_id: sCursor,
        p_limit: 2,
        p_cursor: null,
      },
    });
    assert.equal(evPage1.status, 200);
    assert.equal(evPage1.json?.events?.length, 2);
    assert.deepEqual(
      evPage1.json.events.map((e) => e.event_id),
      [e1, e2],
    );
    assert.deepEqual(
      evPage1.json.events.map((e) => e.source_sequence),
      [1, 2],
    );
    assert.deepEqual(evPage1.json.next_cursor, { source_sequence: 2, event_id: e2 });

    const evPage2 = await httpJson(`${base}/rpc/project_read_session_events`, {
      method: "POST",
      headers: ownerAHeaders,
      body: {
        p_project_id: project2,
        p_source_id: source2,
        p_agent: agent,
        p_session_id: sCursor,
        p_limit: 2,
        p_cursor: evPage1.json.next_cursor,
      },
    });
    assert.equal(evPage2.status, 200);
    assert.equal(evPage2.json?.events?.length, 1);
    assert.equal(evPage2.json.events[0].event_id, e3);
    assert.equal(evPage2.json.events[0].source_sequence, 3);
    assert.equal(evPage2.json.next_cursor, null); // terminal page
    log("session event cursor traversal verified (2 pages, terminal null cursor)");

    // Review state roundtrip: get -> finish -> get -> stale finish/undo/evidence -> undo -> finish
    mark("review-roundtrip");
    const reviewBase = {
      p_project_id: project2,
      p_source_id: source2,
      p_agent: agent,
      p_session_id: sCursor,
    };
    const get0 = await rpcOrDiagnose(
      "review_get",
      `${base}/rpc/project_session_review_get`,
      ownerAHeaders,
      reviewBase,
    );
    assertNoSecrets(JSON.stringify(get0.json ?? get0.text), "review_get initial");
    assert.equal(get0.status, 200);
    assert.deepEqual(get0.json, {
      schema_version: 1,
      project_id: project2,
      source_id: source2,
      agent,
      session_id: sCursor,
      state_version: 0,
      current_event_count: 3,
      current_max_source_sequence: 3,
      reviewed_event_count: null,
      reviewed_max_source_sequence: null,
      reviewed_at: null,
      is_reviewed: false,
    });

    const finish1 = await rpcOrDiagnose(
      "review_finish",
      `${base}/rpc/project_session_review_finish`,
      ownerAHeaders,
      {
        ...reviewBase,
        p_expected_state_version: 0,
        p_expected_event_count: 3,
        p_expected_max_source_sequence: 3,
      },
    );
    assertNoSecrets(JSON.stringify(finish1.json ?? finish1.text), "review_finish initial");
    assert.equal(finish1.status, 200);
    assert.equal(finish1.json?.state_version, 1);
    assert.equal(finish1.json?.is_reviewed, true);
    assert.equal(finish1.json?.reviewed_event_count, 3);
    assert.equal(finish1.json?.reviewed_max_source_sequence, 3);
    assert.equal(typeof finish1.json?.reviewed_at, "string");

    const get1 = await rpcOrDiagnose(
      "review_get after finish",
      `${base}/rpc/project_session_review_get`,
      ownerAHeaders,
      reviewBase,
    );
    assertNoSecrets(JSON.stringify(get1.json ?? get1.text), "review_get after finish");
    assert.equal(get1.status, 200);
    assert.deepEqual(get1.json, { ...finish1.json });

    // stale state finish (wrong expected state version) must be rejected over HTTP
    const staleState = await rpcOrDiagnose(
      "stale state finish",
      `${base}/rpc/project_session_review_finish`,
      ownerAHeaders,
      {
        ...reviewBase,
        p_expected_state_version: 0,
        p_expected_event_count: 3,
        p_expected_max_source_sequence: 3,
      },
    );
    const staleStateRaw = JSON.stringify(staleState.json ?? staleState.text);
    assertNoSecrets(staleStateRaw, "stale state finish");
    assert.equal(
      staleState.status,
      409,
      `stale state finish status ${staleState.status} ${safe(staleStateRaw)}`,
    );
    assert.equal(staleState.json?.code, "PT409", `stale state finish code ${safe(staleStateRaw)}`);
    assert.equal(staleState.json?.message, "stale review state");

    // stale evidence finish (wrong expected evidence revision) must be rejected over HTTP
    const staleEvidence = await rpcOrDiagnose(
      "stale evidence finish",
      `${base}/rpc/project_session_review_finish`,
      ownerAHeaders,
      {
        ...reviewBase,
        p_expected_state_version: 1,
        p_expected_event_count: 2,
        p_expected_max_source_sequence: 3,
      },
    );
    const staleEvidenceRaw = JSON.stringify(staleEvidence.json ?? staleEvidence.text);
    assertNoSecrets(staleEvidenceRaw, "stale evidence finish");
    assert.equal(
      staleEvidence.status,
      409,
      `stale evidence finish status ${staleEvidence.status} ${safe(staleEvidenceRaw)}`,
    );
    assert.equal(
      staleEvidence.json?.code,
      "PT409",
      `stale evidence finish code ${safe(staleEvidenceRaw)}`,
    );
    assert.equal(staleEvidence.json?.message, "stale evidence revision");

    // stale undo (wrong expected state version) must be rejected over HTTP
    const staleUndo = await rpcOrDiagnose(
      "stale undo",
      `${base}/rpc/project_session_review_undo`,
      ownerAHeaders,
      {
        ...reviewBase,
        p_expected_state_version: 99,
      },
    );
    const staleUndoRaw = JSON.stringify(staleUndo.json ?? staleUndo.text);
    assertNoSecrets(staleUndoRaw, "stale undo");
    assert.equal(
      staleUndo.status,
      409,
      `stale undo status ${staleUndo.status} ${safe(staleUndoRaw)}`,
    );
    assert.equal(staleUndo.json?.code, "PT409", `stale undo code ${safe(staleUndoRaw)}`);
    assert.equal(staleUndo.json?.message, "stale review state");

    const afterStale = await rpcOrDiagnose(
      "review_get after stale",
      `${base}/rpc/project_session_review_get`,
      ownerAHeaders,
      reviewBase,
    );
    assertNoSecrets(JSON.stringify(afterStale.json ?? afterStale.text), "review_get after stale");
    assert.equal(afterStale.status, 200);
    assert.deepEqual(
      afterStale.json,
      { ...finish1.json },
      "stale mutations must not change review state",
    );
    log(
      "stale state/evidence finish + stale undo rejected over HTTP (409/PT409); snapshot unchanged",
    );

    const undo1 = await rpcOrDiagnose(
      "review_undo",
      `${base}/rpc/project_session_review_undo`,
      ownerAHeaders,
      { ...reviewBase, p_expected_state_version: 1 },
    );
    assertNoSecrets(JSON.stringify(undo1.json ?? undo1.text), "review_undo");
    assert.equal(undo1.status, 200);
    assert.equal(undo1.json?.state_version, 2);
    assert.equal(undo1.json?.is_reviewed, false);
    assert.equal(undo1.json?.reviewed_event_count, null);
    assert.equal(undo1.json?.reviewed_max_source_sequence, null);
    assert.equal(undo1.json?.reviewed_at, null);

    const finish2 = await rpcOrDiagnose(
      "review_finish after undo",
      `${base}/rpc/project_session_review_finish`,
      ownerAHeaders,
      {
        ...reviewBase,
        p_expected_state_version: 2,
        p_expected_event_count: 3,
        p_expected_max_source_sequence: 3,
      },
    );
    assertNoSecrets(JSON.stringify(finish2.json ?? finish2.text), "review_finish after undo");
    assert.equal(finish2.status, 200);
    assert.equal(finish2.json?.state_version, 3);
    assert.equal(finish2.json?.is_reviewed, true);
    log("review finish/get/undo roundtrip + stale rejections verified over HTTP");

    // New accepted evidence invalidates review; idempotent replay does not dirty it.
    mark("review-invalidation-replay");
    const e5 = "00000000-0000-4000-8000-0000000000e5";
    const t5 = "2026-12-07T00:00:05.000Z";
    const ingestNew = await httpJson(`${base}/rpc/project_ingest`, {
      method: "POST",
      headers: anonH,
      body: {
        p_project_id: project2,
        p_source_id: source2,
        p_credential: credential2,
        p_batch: { schema_version: 1, events: [mk(e5, 5, t5, sCursor, "PostToolUse")] },
      },
    });
    assert.equal(ingestNew.status, 200);
    assert.deepEqual(ingestNew.json?.acknowledged, [e5]);

    const getAfterAppend = await httpJson(`${base}/rpc/project_session_review_get`, {
      method: "POST",
      headers: ownerAHeaders,
      body: reviewBase,
    });
    assert.equal(getAfterAppend.status, 200);
    assert.equal(getAfterAppend.json?.is_reviewed, false);
    assert.equal(getAfterAppend.json?.current_event_count, 4);
    assert.equal(getAfterAppend.json?.current_max_source_sequence, 5);
    assert.equal(getAfterAppend.json?.state_version, 3); // decision preserved but stale relative to evidence

    // finish at new revision
    const finish3 = await httpJson(`${base}/rpc/project_session_review_finish`, {
      method: "POST",
      headers: ownerAHeaders,
      body: {
        ...reviewBase,
        p_expected_state_version: 3,
        p_expected_event_count: 4,
        p_expected_max_source_sequence: 5,
      },
    });
    assert.equal(finish3.status, 200);
    assert.equal(finish3.json?.is_reviewed, true);
    assert.equal(finish3.json?.state_version, 4);

    // idempotent replay of same event must not dirty review
    const replaySame = await httpJson(`${base}/rpc/project_ingest`, {
      method: "POST",
      headers: anonH,
      body: {
        p_project_id: project2,
        p_source_id: source2,
        p_credential: credential2,
        p_batch: { schema_version: 1, events: [mk(e5, 5, t5, sCursor, "PostToolUse")] },
      },
    });
    assert.equal(replaySame.status, 200);
    assert.deepEqual(replaySame.json?.acknowledged, [e5]);
    const getAfterReplay = await httpJson(`${base}/rpc/project_session_review_get`, {
      method: "POST",
      headers: ownerAHeaders,
      body: reviewBase,
    });
    assert.equal(getAfterReplay.status, 200);
    assert.deepEqual(getAfterReplay.json, finish3.json);
    log("new evidence invalidates review; idempotent replay does not dirty");

    report.ok = true;
    report.phase = "done";
    report.results = {
      ownerCreate: true,
      ownerSetupStart: true,
      foreignOwnerDenied: foreignRes.status,
      anonOwnerRpcDenied: anonRes.status,
      projectLinkViaCopiedRelease: true,
      replayRejected: replayRes.status,
      deliverySetup: true,
      offlineHookQueued: true,
      queuedEventId: stableEventId,
      queuedSequence: stableSequence,
      agent: "claude-code",
      redacted: true,
      manualFlushAcked: true,
      sqlRowCount: 1,
      replayIdempotent: true,
      revokedDirectIngestStatus: revokedIngest.status,
      revokedFlushBlocked: true,
      revokedQueueRetained: true,
      revokedHistoryReadable: true,
      sessionListCursorPages: 2,
      sessionEventsCursorPages: 2,
      sessionListTerminalCursorNull: true,
      sessionEventsTerminalCursorNull: true,
      reviewRoundtrip: true,
      staleVersionRejected: true,
      replayNoDirty: true,
      newEvidenceInvalidatesReview: true,
      directTableDenied: true,
      readReviewRpcDenied: true,
    };
    assertNoSecrets(JSON.stringify(report), "final report");
    console.log(JSON.stringify(report, null, 2));
  }
}

main()
  .then(() => {
    const code = finalizeCleanup(0);
    if (code !== 0) process.exit(code);
    // print cleanup confirmation to stderr so JSON report stays clean
    console.error("gateway-check: cleanup verified (owned resources removed)");
    process.exit(0);
  })
  .catch((err) => {
    console.error(
      `gateway-check: failed (${lastPhase}): ${safe(err instanceof Error ? err.message : err)}`,
    );
    process.exit(finalizeCleanup(1));
  });
