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
import { linkProject, PROJECT_CONSENT, projectLinkFile } from "../server/project-link.ts";
import {
  doctorProjectCapture,
  installProjectCapture,
  PROJECT_HOOK_MARK,
  projectHookScript,
  projectPolicyFile,
  projectSetupCli,
  removeProjectCapture,
} from "../server/project-setup.ts";
import { unseal } from "../server/token.ts";

interface TestHook {
  type?: string;
  command?: string;
}
interface TestHookGroup {
  matcher?: string;
  hooks: TestHook[];
}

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

test("project setup --delivery requires a valid binding and records mode", async () => {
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

    await linkProject(
      root,
      "10000000-0000-4000-8000-000000000001",
      `qc_${"a".repeat(48)}`,
      PROJECT_CONSENT,
      { url: "https://synthetic.test", publishableKey: "public-synthetic" },
      {
        fetchImpl: (async () =>
          Response.json({
            project_id: "10000000-0000-4000-8000-000000000001",
            source_id: "20000000-0000-4000-8000-000000000001",
            project_name: "Synthetic",
            credential: `qp_${"b".repeat(64)}`,
          })) as typeof fetch,
      },
    );

    const out = installProjectCapture(root, { delivery: true });
    assert.equal(out.policy.mode, "delivery");
    assert.equal(out.policy.version, 1);

    const doc = doctorProjectCapture(root);
    assert.equal(doc.installed, true);
    assert.equal(doc.mode, "delivery");
    assert.deepEqual(doc.errors, []);
    assert.equal(doc.delivery?.connected, true);

    // corrupt mode fails closed
    const policy = JSON.parse(readFileSync(projectPolicyFile(root), "utf8"));
    policy.mode = "upload";
    writeFileSync(projectPolicyFile(root), JSON.stringify(policy));
    const bad = doctorProjectCapture(root);
    assert.ok(bad.errors.some((e) => e.includes("invalid")));

    // remove retains link and queue db absence is fine
    removeProjectCapture(root);
    assert.equal(existsSync(projectPolicyFile(root)), false);
    assert.equal(existsSync(projectLinkFile(root)), true);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("install/remove preserves mixed groups and rejects marker-like unrelated commands", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    mkdirSync(join(root, ".claude"), { recursive: true });
    const settings = {
      hooks: {
        Stop: [
          {
            matcher: "keep-group",
            hooks: [
              { type: "command", command: "echo keep-me" },
              { type: "command", command: "echo project-hook.mjs" },
              { type: "http", url: "http://127.0.0.1:9" },
            ],
          },
        ],
        PreToolUse: [
          { hooks: [{ type: "command", command: "echo unrelated-marker-like project-hook.mjs" }] },
        ],
      },
    };
    writeFileSync(join(root, ".claude", "settings.local.json"), JSON.stringify(settings, null, 2));
    installProjectCapture(root);
    const after = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
    const stop = after.hooks.Stop as TestHookGroup[];
    const mixed = stop.find((g: TestHookGroup) => g.matcher === "keep-group");
    assert.ok(mixed);
    assert.equal(mixed.matcher, "keep-group");
    assert.ok(mixed.hooks.some((h: TestHook) => h.command === "echo keep-me"));
    assert.ok(mixed.hooks.some((h: TestHook) => h.command === "echo project-hook.mjs"));
    assert.ok(mixed.hooks.some((h: TestHook) => h.type === "http"));
    // owned hook added (separate group) and not confused with substring match
    assert.ok(
      stop.some((g: TestHookGroup) =>
        g.hooks?.some(
          (h: TestHook) => typeof h.command === "string" && h.command.includes(PROJECT_HOOK_MARK),
        ),
      ),
    );

    // unrelated event hook without marker survives
    const pre = after.hooks.PreToolUse as TestHookGroup[];
    assert.ok(
      pre.some((g: TestHookGroup) =>
        g.hooks.some((h: TestHook) => h.command === "echo unrelated-marker-like project-hook.mjs"),
      ),
    );

    removeProjectCapture(root);
    const removed = JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8"));
    const stop2 = removed.hooks.Stop as TestHookGroup[];
    const mixed2 = stop2.find((g: TestHookGroup) => g.matcher === "keep-group");
    assert.ok(mixed2);
    assert.ok(mixed2.hooks.some((h: TestHook) => h.command === "echo keep-me"));
    assert.ok(mixed2.hooks.some((h: TestHook) => h.command === "echo project-hook.mjs"));
    assert.ok(mixed2.hooks.some((h: TestHook) => h.type === "http"));
    assert.ok(
      !stop2.some((g: TestHookGroup) =>
        g.hooks?.some(
          (h: TestHook) => typeof h.command === "string" && h.command.includes(PROJECT_HOOK_MARK),
        ),
      ),
    );
    const pre2 = removed.hooks.PreToolUse as TestHookGroup[];
    assert.ok(
      pre2.some((g: TestHookGroup) =>
        g.hooks.some((h: TestHook) => h.command === "echo unrelated-marker-like project-hook.mjs"),
      ),
    );
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("hook redacts secrets before seal and leaves ordinary fields intact", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withSink(async (sink) => {
      process.env.QUOLI_PORT = String(sink.port);
      installProjectCapture(root);
      const token = "a".repeat(40);
      writeFileSync(join(homeDir, "token"), token + "\n");
      const policyFile = projectPolicyFile(root);
      const secret = "sk-abcdefghijklmnopqrstuvwxyz1234567890";
      const ok = await runHook(
        policyFile,
        { cwd: root, hook_event_name: "PreToolUse", tool_input: { cmd: `curl -H ${secret}` } },
        {},
      );
      assert.equal(ok.status, 0);
      assert.equal(sink.bodies.length, 1);
      const sealed = JSON.parse(sink.bodies[0]).sealed;
      const opened = unseal(sealed, token);
      assert.ok(opened);
      const event = JSON.parse(opened as string);
      assert.equal(event.tool_input.cmd.includes(secret), false);
      assert.ok(event.tool_input.cmd.includes("[redacted]"));
      assert.equal(event.hook_event_name, "PreToolUse");
      assert.equal(event.cwd, root);
    });
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    delete process.env.QUOLI_PORT;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects malformed hooks shapes and symlinked .claude dir without mutating external target", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    mkdirSync(join(root, ".claude"), { recursive: true });
    const bads = [
      { hooks: [] },
      { hooks: "x" },
      { hooks: { Stop: "nope" } },
      { hooks: { Stop: [1] } },
      { hooks: { Stop: [{ hooks: "nope" }] } },
      { hooks: { Stop: [{ hooks: [1] }] } },
    ];
    for (const bad of bads) {
      writeFileSync(join(root, ".claude", "settings.local.json"), JSON.stringify(bad));
      assert.throws(() => installProjectCapture(root), /Malformed Claude settings/);
      assert.equal(existsSync(projectPolicyFile(root)), false);
      assert.deepEqual(
        JSON.parse(readFileSync(join(root, ".claude", "settings.local.json"), "utf8")),
        bad,
      );
    }

    // symlinked .claude dir pointing outside checkout
    const outside = mk("outside-");
    const outsideSettings = join(outside, "settings.local.json");
    writeFileSync(outsideSettings, JSON.stringify({ keep: true }, null, 2));
    rmSync(join(root, ".claude"), { recursive: true, force: true });
    symlinkSync(outside, join(root, ".claude"));
    assert.throws(() => installProjectCapture(root), /symlink outside checkout/);
    assert.deepEqual(JSON.parse(readFileSync(outsideSettings, "utf8")), { keep: true });
    assert.equal(existsSync(projectPolicyFile(root)), false);
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("generated command is shell-safe and runs via shell with spaces/apostrophe/$() in path", async () => {
  if (process.platform === "win32") return; // POSIX quoting path; Windows limitation documented
  const canary = join(tmpdir(), `quoli-canary-${process.pid}-${Date.now()}`);
  rmSync(canary, { force: true });
  const homeDir = join(mk("quoli-home-"), "home with space'and$(touch " + canary + ")chars");
  mkdirSync(homeDir, { recursive: true });
  const root = initRepo("quoli proj spaces ");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withSink(async (sink) => {
      process.env.QUOLI_PORT = String(sink.port);
      installProjectCapture(root);
      writeFileSync(join(homeDir, "token"), "a".repeat(40) + "\n");
      const doc = doctorProjectCapture(root);
      assert.ok(doc.hookCommand);
      // invoke the ACTUAL generated command through a shell
      const payload = JSON.stringify({ cwd: root, hook_event_name: "PreToolUse" });
      const r = await new Promise<{ status: number | null; stderr: string }>((resolve) => {
        const child = spawn("sh", ["-lc", doc.hookCommand as string], {
          env: { ...process.env, QUOLI_HOME: "/tmp/definitely-not-this-home" },
          stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", (c) => (stderr += String(c)));
        child.on("close", (status) => resolve({ status, stderr }));
        child.stdin.end(payload);
      });
      assert.equal(r.status, 0);
      assert.equal(existsSync(canary), false);
      assert.equal(sink.bodies.length, 1);
    });
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    delete process.env.QUOLI_PORT;
    rmSync(canary, { force: true });
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("hook uses installation token location, not runtime QUOLI_HOME; oversized stdin dropped", async () => {
  const homeDir = mk("quoli-home-");
  const otherHome = mk("quoli-other-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    await withSink(async (sink) => {
      process.env.QUOLI_PORT = String(sink.port);
      installProjectCapture(root);
      writeFileSync(join(homeDir, "token"), "a".repeat(40) + "\n");
      writeFileSync(join(otherHome, "token"), "b".repeat(40) + "\n");
      const policyFile = projectPolicyFile(root);

      // runtime QUOLI_HOME points somewhere else: should still work (token bound to policy dir)
      const ok = await runHook(
        policyFile,
        { cwd: root, hook_event_name: "PreToolUse" },
        { QUOLI_HOME: otherHome },
      );
      assert.equal(ok.status, 0);
      assert.equal(sink.bodies.length, 1);

      // absent runtime QUOLI_HOME: still works
      const ok2 = await new Promise<{ status: number | null }>((resolve) => {
        const env = { ...process.env };
        delete env.QUOLI_HOME;
        const child = spawn(process.execPath, [projectHookScript, policyFile], {
          env,
          stdio: ["pipe", "ignore", "ignore"],
        });
        child.on("close", (status) => resolve({ status }));
        child.stdin.end(JSON.stringify({ cwd: root, hook_event_name: "PreToolUse" }));
      });
      assert.equal(ok2.status, 0);
      assert.equal(sink.bodies.length, 2);

      // oversized stdin is dropped before send
      const big = await new Promise<{ status: number | null }>((resolve) => {
        const child = spawn(process.execPath, [projectHookScript, policyFile], {
          env: { ...process.env, QUOLI_HOME: otherHome },
          stdio: ["pipe", "ignore", "ignore"],
        });
        child.on("close", (status) => resolve({ status }));
        child.stdin.write('{"cwd":"' + root + '","pad":"');
        child.stdin.write("x".repeat(2 * 1024 * 1024 + 100));
        child.stdin.end('"}');
      });
      assert.equal(big.status, 0);
      assert.equal(sink.bodies.length, 2);
    });
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    delete process.env.QUOLI_PORT;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(otherHome, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("doctor checks per-event coverage and CLI rejects bad args / non-healthy doctor", async () => {
  const homeDir = mk("quoli-home-");
  const root = initRepo("quoli-proj-");
  const prevHome = process.env.QUOLI_HOME;
  process.env.QUOLI_HOME = homeDir;
  try {
    // unknown arg rejected
    assert.equal(await projectSetupCli(["setup", root, "--wat"]), 1);
    // doctor not installed => non-zero but structured
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    try {
      const code = await projectSetupCli(["doctor", root]);
      assert.equal(code, 1);
      const doc = JSON.parse(logs[logs.length - 1]);
      assert.equal(doc.installed, false);
      assert.equal(doc.eventEvidence.spoolPresent, false);
      assert.ok(String(doc.eventEvidence.note).includes("does not prove"));
    } finally {
      console.log = orig;
    }

    installProjectCapture(root);
    // break coverage: move two owned hooks to one event, remove another
    const sFile = join(root, ".claude", "settings.local.json");
    const settings = JSON.parse(readFileSync(sFile, "utf8"));
    const stopHooks = settings.hooks.Stop;
    const preHooks = settings.hooks.PreToolUse;
    // duplicate Stop's owned hook into Stop and remove PreToolUse owned hook
    settings.hooks.Stop = [
      ...stopHooks,
      ...stopHooks.filter((g: TestHookGroup) =>
        g.hooks?.some((h: TestHook) => String(h.command).includes(PROJECT_HOOK_MARK)),
      ),
    ];
    settings.hooks.PreToolUse = (preHooks as TestHookGroup[])
      .map((g: TestHookGroup) => ({
        ...g,
        hooks: (g.hooks ?? []).filter(
          (h: TestHook) => !String(h.command).includes(PROJECT_HOOK_MARK),
        ),
      }))
      .filter((g: TestHookGroup) => g.hooks.length > 0);
    writeFileSync(sFile, JSON.stringify(settings, null, 2));
    const doc = doctorProjectCapture(root);
    assert.ok(doc.errors.some((e) => e.includes("hook coverage is wrong for Stop")));
    assert.ok(doc.errors.some((e) => e.includes("hook coverage is wrong for PreToolUse")));
  } finally {
    if (prevHome === undefined) delete process.env.QUOLI_HOME;
    else process.env.QUOLI_HOME = prevHome;
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
