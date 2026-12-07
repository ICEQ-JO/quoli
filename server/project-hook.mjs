#!/usr/bin/env node
// Project-only Claude Code hook. Reads a per-project policy file, fails closed on any
// mismatch, then forwards the redacted+sealed event to the local Quoli ingest.
// Never prints to stdout (hook decisions) and always exits 0.
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";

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

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const body = Buffer.concat(chunks);

try {
  const policyFile = process.argv[2];
  if (typeof policyFile !== "string" || !policyFile) process.exit(0);
  const policy = JSON.parse(readFileSync(policyFile, "utf8"));
  if (policy?.version !== 1 || typeof policy.root !== "string" || !isAbsolute(policy.root))
    process.exit(0);
  if (!Number.isInteger(policy.port) || policy.port <= 0 || policy.port > 65535) process.exit(0);
  const root = real(policy.root);
  if (!root) process.exit(0);
  // The enrolled root must still be a real git checkout top level.
  if (gitTop(root) !== root) process.exit(0);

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

  const quoliHome = process.env.QUOLI_HOME ?? join(homedir(), ".quoli");
  const token = readToken(join(quoliHome, "token"));
  if (!token) process.exit(0);
  const res = await fetch(`http://127.0.0.1:${policy.port}/ingest?agent=claude-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: seal(body.toString("utf8"), token),
    signal: AbortSignal.timeout(1500),
  });
  // Refused/failed: drop. This hook is project-scoped and must not spool globally.
  void res;
} catch {
  // fail closed
}
process.exit(0);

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
