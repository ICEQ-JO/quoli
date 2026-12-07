import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  doctorProjectCapture,
  installProjectCapture,
  projectHookScript,
  projectPolicyFile,
  removeProjectCapture,
} from "../server/project-setup.ts";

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
function real(p: string) {
  return realpathSync.native(p);
}

async function withSink(
  fn: (sink: { url: string; port: number; bodies: string[]; headers: string[][] }) => Promise<void>,
) {
  const bodies: string[] = [];
  const headers: string[][] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      headers.push([String(req.method), String(req.url)]);
      res.writeHead(200).end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await fn({ url: `http://127.0.0.1:${port}`, port, bodies, headers });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function runHook(policyFile: string, event: unknown, env: Record<string, string> = {}) {
  return new Promise<{ status: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [projectHookScript, policyFile], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += String(c)));
    child.on("close", (status) => resolve({ status, stderr }));
    child.stdin.end(JSON.stringify(event));
  });
}

test("project setup installs/removes only the named checkout and preserves other hooks", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli proj ");
  const other = initRepo("quoli-other-");
  const prevHome = process.env.QUOLI_HOME;
  const prevPort = process.env.QUOLI_PORT;
  process.env.QUOLI_HOME = homeDir;
  process.env.QUOLI_PORT = "4400";
  try {
    // pre-existing unrelated hook must be preserved
    const settingsDir = join(root, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.local.json"),
      JSON.stringify(
        {
          hooks: { Stop: [{ hooks: [{ type: "command", command: "echo keep-me" }] }] },
          other: true,
        },
        null,
        2,
      ),
    );

    const out = installProjectCapture(root);
    assert.equal(out.root, real(root));
    const policy = JSON.parse(readFileSync(projectPolicyFile(root), "utf8"));
    assert.equal(policy.root, real(root));
    assert.equal(policy.version, 1);
    const settings = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
    assert.equal(settings.other, true);
    const stop = settings.hooks.Stop as { hooks: { command: string }[] }[];
    assert.ok(stop.some((g) => g.hooks.some((h) => h.command === "echo keep-me")));
    assert.ok(stop.some((g) => g.hooks.some((h) => h.command.includes("project-hook.mjs"))));

    // idempotent
    installProjectCapture(root);
    const settings2 = JSON.parse(
      readFileSync(join(root, ".claude", "settings.local.json"), "utf8"),
    );
    const stop2 = settings2.hooks.Stop as { hooks: { command: string }[] }[];
    assert.equal(
      stop2.filter((g) => g.hooks.some((h) => h.command.includes("project-hook.mjs"))).length,
      1,
    );

    // doctor reports installed
    const doc = doctorProjectCapture(root);
    assert.equal(doc.installed, true);
    assert.deepEqual(doc.errors, []);
    assert.equal(doc.eventEvidence.spoolPresent, false);

    // remove preserves unrelated hook
    const rem = removeProjectCapture(root);
    assert.equal(rem.removed, true);
    const after = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
    assert.equal(after.other, true);
    const stopAfter = after.hooks.Stop as { hooks: { command: string }[] }[];
    assert.ok(stopAfter.some((g) => g.hooks.some((h) => h.command === "echo keep-me")));
    assert.ok(!stopAfter.some((g) => g.hooks.some((h) => h.command.includes("project-hook.mjs"))));
    assert.equal(existsSync(projectPolicyFile(root)), false);

    // unrelated repo untouched
    installProjectCapture(other);
    assert.equal(existsSync(projectPolicyFile(root)), false);
    assert.equal(existsSync(projectPolicyFile(other)), true);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    if (prevPort === undefined) delete process.env.QUOLI_PORT;
    else process.env.QUOLI_PORT = prevPort;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("project hook fails closed and only forwards events from the enrolled checkout", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli proj spaces ");
  const nested = join(root, "nested");
  mkdirSync(nested, { recursive: true });
  git(nested, ["init", "-q"]); // independent nested repo
  const worktree = mk("quoli-worktree-");
  git(root, ["commit", "--allow-empty", "-m", "init", "-q"]);
  // create a separate worktree
  const wtPath = join(worktree, "wt");
  git(root, ["worktree", "add", "-q", wtPath, "-b", "wt-branch"]);
  const outside = initRepo("quoli-outside-");

  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withSink(async (sink) => {
      // install policy pointing at sink
      process.env.QUOLI_PORT = String(sink.port);
      installProjectCapture(root);
      const policyFile = projectPolicyFile(root);
      // write a token so hook can seal
      writeFileSync(join(homeDir, "token"), `${"a".repeat(40)}\n`);

      const run = (cwd: unknown, policy = policyFile) =>
        runHook(policy, { cwd, hook_event_name: "PreToolUse" }, { QUOLI_HOME: homeDir });
      const count = () => sink.bodies.length;

      // legitimate subdir works
      const sub = join(root, "src", "deep");
      mkdirSync(sub, { recursive: true });
      const t0 = Date.now();
      const ok = await run(sub);
      const dt = Date.now() - t0;
      assert.equal(ok.status, 0);
      assert.equal(count(), 1);
      assert.ok(dt < 4000, `hook smoke latency too high: ${dt}ms`);

      // symlink alias of same checkout works
      const link = join(mk("quoli-link-"), "alias");
      symlinkSync(root, link);
      const ok2 = await run(join(link, "src"));
      assert.equal(ok2.status, 0);
      assert.equal(count(), 2);

      // unrelated repo: no send
      await run(outside);
      assert.equal(count(), 2);

      // nested independent repo: no send
      await run(nested);
      assert.equal(count(), 2);

      // separate worktree: no send
      await run(wtPath);
      assert.equal(count(), 2);

      // missing cwd: no send
      await runHook(policyFile, { hook_event_name: "PreToolUse" }, { QUOLI_HOME: homeDir });
      assert.equal(count(), 2);

      // malformed event JSON on stdin: no send
      const bad = await new Promise<{ status: number | null }>((resolve) => {
        const child = spawn(process.execPath, [projectHookScript, policyFile], {
          env: { ...process.env, QUOLI_HOME: homeDir },
          stdio: ["pipe", "ignore", "ignore"],
        });
        child.on("close", (status) => resolve({ status }));
        child.stdin.end("{nope");
      });
      assert.equal(bad.status, 0);
      assert.equal(count(), 2);

      // missing policy file: no send
      await run(root, join(homeDir, "missing.json"));
      assert.equal(count(), 2);

      // corrupt policy file: no send
      const corrupt = join(homeDir, "corrupt.json");
      writeFileSync(corrupt, "{broken");
      await run(root, corrupt);
      assert.equal(count(), 2);

      // policy root mismatch / wrong shape: no send
      const wrong = join(homeDir, "wrong.json");
      writeFileSync(wrong, JSON.stringify({ version: 1, root: outside, port: sink.port }));
      await run(root, wrong);
      assert.equal(count(), 2);

      // no token: no send
      rmSync(join(homeDir, "token"));
      await run(root);
      assert.equal(count(), 2);

      // no spool created by project hook
      assert.equal(existsSync(join(homeDir, "spool.jsonl")), false);
    });
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    delete process.env.QUOLI_PORT;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("doctor reports config errors and setup rejects malformed settings before mutation", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(join(root, ".claude", "settings.local.json"), "{broken");
    assert.throws(() => installProjectCapture(root), /Malformed Claude settings/);
    assert.equal(existsSync(projectPolicyFile(root)), false);

    // doctor surfaces malformed settings
    const doc = doctorProjectCapture(root);
    assert.equal(doc.installed, false);
    assert.ok(doc.errors.some((e) => e.includes("Malformed Claude settings")));
    assert.equal(doc.eventEvidence.spoolPresent, false);

    // fix settings, install, then corrupt policy => doctor reports
    writeFileSync(join(root, ".claude", "settings.local.json"), "{}\n");
    installProjectCapture(root);
    writeFileSync(projectPolicyFile(root), "{broken");
    const doc2 = doctorProjectCapture(root);
    assert.ok(doc2.errors.some((e) => e.includes("policy")));
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
