#!/usr/bin/env node
// Project-only Claude Code hook. Reads a per-project policy file, fails closed on any
// mismatch. Local mode forwards a redacted+sealed event to the local Quoli ingest.
// Delivery mode durably admits the event to the project outbox through the known CLI entry
// beside this hook, then schedules one detached flush. Never prints to stdout and exits 0.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_BODY = 2 * 1024 * 1024;
const SECRETS = [
  /qk_[0-9a-f]{48}|qp_[0-9a-f]{64}|qc_[0-9a-f]{48}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[abprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];
const redact = (t) => SECRETS.reduce((s, re) => s.replace(re, "[redacted]"), t);
const seal = (text, token) => {
  const key = createHash("sha256").update(`quoli-seal:${token}`).digest();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(text, "utf8"), c.final()]);
  const tag = c.getAuthTag();
  const b64 = (b) => b.toString("base64");
  return JSON.stringify({ sealed: { iv: b64(iv), data: b64(data), tag: b64(tag) } });
};
const readToken = (file) => {
  try {
    const t = readFileSync(file, "utf8").trim();
    return /^[A-Za-z0-9_-]{32,}$/.test(t) ? t : null;
  } catch {
    return null;
  }
};

try {
  const args = process.argv.slice(2);
  const markAt = args.indexOf("--quoli-project-capture-v1");
  const policyFile = markAt >= 0 ? args[markAt + 1] : args[0];
  if (typeof policyFile !== "string" || !policyFile || !isAbsolute(policyFile)) process.exit(0);

  const policy = JSON.parse(readFileSync(policyFile, "utf8"));
  if (policy?.version !== 1 || typeof policy.root !== "string" || !isAbsolute(policy.root))
    process.exit(0);
  if (!Number.isInteger(policy.port) || policy.port <= 0 || policy.port > 65535) process.exit(0);
  const mode = policy.mode === undefined ? "local" : policy.mode;
  if (mode !== "local" && mode !== "delivery") process.exit(0);
  const root = real(policy.root);
  if (!root) process.exit(0);
  // The enrolled root must still be a real git checkout top level.
  if (gitTop(root) !== root) process.exit(0);

  const body = await readBounded(process.stdin, MAX_BODY);
  if (body === null) process.exit(0);
  let event;
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch {
    process.exit(0);
  }
  const cwd = event?.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd)) process.exit(0);
  const realCwd = real(cwd);
  if (!realCwd || !inside(realCwd, root)) process.exit(0);
  // Reject nested independent repos and separate worktrees: the checkout containing cwd must be
  // the same enrolled root.
  if (gitTop(realCwd) !== root) process.exit(0);

  // Bind to the installation's policy location, not runtime QUOLI_HOME.
  const quoliHome = dirname(dirname(policyFile));

  if (mode === "delivery") {
    const cli = cliArgs();
    if (!cli) process.exit(0);
    const recorded = runRecord(cli, quoliHome, policyFile, body);
    if (recorded) scheduleFlush(cli, quoliHome, policy.root);
    process.exit(0);
  }

  const token = readToken(join(quoliHome, "token"));
  if (!token) process.exit(0);
  await fetch(`http://127.0.0.1:${policy.port}/ingest?agent=claude-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: seal(redact(body.toString("utf8")), token),
    signal: AbortSignal.timeout(1500),
    redirect: "error",
  }).catch(() => {});
} catch {
  // fail closed
}
process.exit(0);

function cliArgs() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const mjs = join(here, "cli.mjs");
    if (existsSync(mjs)) return [mjs];
    const ts = join(here, "cli.ts");
    if (existsSync(ts)) {
      const req = createRequire(import.meta.url);
      const tsx = req.resolve("tsx");
      if (typeof tsx !== "string" || !tsx) return null;
      return ["--import", tsx, ts];
    }
  } catch {}
  return null;
}

function runRecord(cli, quoliHome, policyFile, body) {
  try {
    const r = spawnSync(process.execPath, [...cli, "project", "record", "--policy", policyFile], {
      input: body,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 5000,
      windowsHide: true,
      env: { ...process.env, QUOLI_HOME: quoliHome },
    });
    return r.status === 0 && !r.error;
  } catch {
    return false;
  }
}

function scheduleFlush(cli, quoliHome, root) {
  try {
    const child = spawn(process.execPath, [...cli, "project", "flush", root], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
      timeout: 15000,
      env: { ...process.env, QUOLI_HOME: quoliHome },
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    // fail closed / silent
  }
}

function readBounded(stream, max) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      try {
        stream.destroy();
      } catch {}
      resolve(value);
    };
    stream.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > max) {
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => finish(Buffer.concat(chunks)));
    stream.on("error", () => finish(null));
    stream.resume();
  });
}

function real(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}
function inside(path, root) {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}
function gitTop(dir) {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 1500,
    }).trim();
    return out ? real(out) : null;
  } catch {
    return null;
  }
}
