// Bounded browser acceptance for hosted infrastructure (#219).
// Synthetic loopback Vite dev server, intercepted Supabase + infra endpoint only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const out = process.env.QUOLI_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), "quoli-hosted-infra-"));
mkdirSync(out, { recursive: true });
const PW = process.env.QUOLI_PLAYWRIGHT_MODULE;
if (!PW) {
  console.error("FAIL: QUOLI_PLAYWRIGHT_MODULE is required");
  process.exit(2);
}
let chromium;
try {
  ({ chromium } = await import(PW));
} catch (e) {
  console.error(`FAIL: playwright ${e?.message ?? e}`);
  process.exit(2);
}
const CHROME = process.env.QUOLI_CHROME ?? "/usr/bin/google-chrome-stable";
const envBase = {
  ...process.env,
  VITE_PROJECTS_ENABLED: "1",
  VITE_PROJECT_PACKAGE_URL: "https://example.test/quoli-0.0.0-test.tgz",
  VITE_SUPABASE_URL: "https://xjmuqwertdohaqlljyhw.supabase.co",
  VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
};
const results = [];
function record(name) {
  results.push(name);
  console.log("ok:", name);
}
function expect(cond, msg) {
  assert(cond, msg);
}
const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const RID = "33333333-3333-4333-8333-333333333333";
const RID2 = "44444444-4444-4444-8444-444444444444";
const DIG1 = `sha256:${"1".repeat(64)}`;
const _DIG2 = `sha256:${"2".repeat(64)}`;
function sha(s) {
  return createHash("sha256").update(s).digest("hex");
}
function fakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}
function authStateFor(userId, email, n = 2) {
  const user = {
    id: userId,
    email,
    aud: "authenticated",
    role: "authenticated",
    app_metadata: {},
    user_metadata: {},
  };
  return {
    access_token: fakeJwt({
      sub: userId,
      email,
      role: "authenticated",
      aud: "authenticated",
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
    refresh_token: `test-refresh-token-${n}`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user,
  };
}
async function newContext(browser, viewport, userId = "user-1", email = "owner@example.test") {
  const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
  await context.addInitScript(
    (state) => {
      localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(state));
    },
    authStateFor(userId, email, 1),
  );
  return context;
}
function makeGate() {
  let release = () => {};
  const promise = new Promise((r) => {
    release = r;
  });
  return { promise, release, started: 0 };
}
async function waitFor(pred, label, ms = 10_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout: ${label}`);
}

const files = {
  "docker-compose.yml":
    'services:\n  api:\n    build: ./apps/api\n    ports: ["3000:3000"]\n    depends_on: [db]\n  db:\n    image: postgres:16\n',
  "apps/api/Dockerfile": "FROM node:20\nWORKDIR /app\n",
  "notes.txt": "no infra here\n",
};
const manifest = {
  schema_version: 1,
  policy_version: "project-context-manifest-v1",
  root_kind: "git-checkout",
  head_commit: "a".repeat(40),
  worktree_state: "clean",
  files: Object.keys(files)
    .sort()
    .map((path) => ({
      path,
      kind: "tracked",
      blob_sha: "0".repeat(40),
      size_bytes: Buffer.byteLength(files[path], "utf8"),
      text: true,
      old_path: null,
    })),
  omissions: [],
};
function revision(id = RID, digest = DIG1) {
  return {
    revision_id: id,
    revision_digest: digest,
    status: "inventory_ready",
    client_sequence: id === RID2 ? 2 : 1,
    client_recorded_at: "2026-12-08T00:00:00Z",
    received_at: "2026-12-08T00:00:01Z",
    file_count: 3,
    admitted_count: 3,
    omission_count: 0,
    total_bytes: Object.values(files).reduce((n, s) => n + Buffer.byteLength(s, "utf8"), 0),
  };
}
function manifestEnvelope(rev = revision()) {
  return { schema_version: 1, project_id: PID, source_id: SID, revision: rev, manifest };
}
function fileEnvelope(path, rev = revision()) {
  const content = files[path] ?? "";
  const h = sha(content);
  return {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    revision_id: rev.revision_id,
    revision_digest: rev.revision_digest,
    path,
    client_content_sha256: h,
    stored_sha256: h,
    redaction_applied: false,
    size_bytes: Buffer.byteLength(content, "utf8"),
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: content,
  };
}

function makeInfra(paths, opts = {}) {
  const rev = opts.rev ?? revision();
  const hasCompose = paths.includes("docker-compose.yml");
  const services = hasCompose
    ? [
        {
          ports: ["3000:3000"],
          metrics: null,
          url: null,
          manual: null,
          id: "compose:api",
          name: "api",
          kind: "api",
          platform: "docker-compose",
          sourceDir: "apps/api",
          basis: "derived",
          evidence: "docker-compose.yml",
        },
        {
          ports: [],
          metrics: null,
          url: null,
          manual: null,
          id: "compose:db",
          name: "db",
          kind: "database",
          platform: "docker-compose",
          sourceDir: null,
          basis: "derived",
          evidence: "docker-compose.yml",
        },
      ]
    : [];
  const links = hasCompose
    ? [{ from: "compose:api", to: "compose:db", kind: "depends_on", basis: "derived" }]
    : [];
  return {
    services,
    links,
    source: {
      kind: "project-context-artifact",
      projectId: PID,
      sourceId: SID,
      revisionId: rev.revision_id,
      revisionDigest: rev.revision_digest,
      headCommit: "a".repeat(40),
    },
    coverage: {
      manifestFiles: Object.keys(files).length,
      omissions: 0,
      eligibleTextFiles: Object.keys(files).length,
      admittedFiles: paths.length,
      missingEligibleFiles: opts.missing?.length ? opts.missing : Object.keys(files).filter((p) => !paths.includes(p)),
      admittedConfigFiles: paths.filter((p) => p !== "notes.txt"),
      evidenceFiles: hasCompose ? ["docker-compose.yml"] : [],
      admittedConfigWithoutEvidence: hasCompose
        ? paths.filter((p) => p === "apps/api/Dockerfile")
        : paths.filter((p) => p !== "notes.txt"),
      notes: [
        "Static config facts only: no Docker runtime inspection, no Git/network/source filesystem reads, no command execution, no live metrics or provider API calls.",
        "Detector reads known config names; most are shallow-scanned (<=3 path segments) while render/Terraform/workflows follow their own detector rules. Unknown or deeper config is not analyzed.",
        ...(opts.missing?.length
          ? [
              "Some manifest-eligible text files were not admitted; missing config may leave the map incomplete.",
            ]
          : []),
        ...(services.length === 0
          ? [
              "No infrastructure facts were detected from admitted config. This is not proof the repository has no infrastructure.",
            ]
          : []),
      ],
    },
  };
}

function makeApi(state) {
  return async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/project-infra") {
      let reqBody = null;
      try {
        reqBody = route.request().postDataJSON();
      } catch {
        reqBody = null;
      }
      state.infraCalls.push({
        auth: route.request().headers().authorization ?? null,
        body: reqBody,
      });
      const reply = () => {
        if (state.infraStatus)
          return {
            status: state.infraStatus,
            contentType: "application/json",
            body: JSON.stringify({ error: "boom" }),
          };
        if (state.infraRaw)
          return { status: 200, contentType: "application/json", body: state.infraRaw };
        if (state.infraBody)
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(state.infraBody),
          };
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(
            makeInfra(reqBody?.paths ?? [], {
              rev: state.rev ?? revision(),
              missing: state.missing,
            }),
          ),
        };
      };
      const planned = reply();
      if (state.delayInfra) {
        const g = state.delayInfra;
        if (g.once) state.delayInfra = null;
        g.gate.started++;
        await g.gate.promise;
      }
      try {
        return await route.fulfill(planned);
      } catch {
        try {
          return await route.abort("failed");
        } catch {}
      }
    }
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return route.continue();
    if (url.hostname === "esm.sh") return route.continue();
    if (!url.hostname.endsWith("supabase.co"))
      return route.fulfill({ status: 403, body: "blocked external" });
    const path = url.pathname;
    const send = (status, json) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
    if (path.includes("/auth/v1/")) {
      const user = state.user ?? authStateFor("user-1", "owner@example.test", 1).user;
      const base =
        state.authResponse ?? authStateFor(user.id, user.email ?? "owner@example.test", 1);
      return send(200, { ...base, user });
    }
    if (path.includes("/rest/v1/rpc/my_account"))
      return send(200, { computers: 0, lastUploadAt: null, sessions: 0 });
    if (path.includes("/rest/v1/rpc/link_age")) return send(200, null);
    if (path.startsWith("/rest/v1/session_summaries")) return send(200, []);
    if (path.includes("/rest/v1/rpc/project_list"))
      return send(200, [
        {
          project_id: PID,
          name: "Demo",
          created_at: "2026-12-08T00:00:00Z",
          source_count: 1,
          active_source_count: 1,
          last_source_connected_at: "2026-12-08T00:00:00Z",
        },
      ]);
    if (path.includes("/rest/v1/rpc/project_status"))
      return send(200, {
        project_id: PID,
        name: "Demo",
        created_at: "2026-12-08T00:00:00Z",
        sources: [
          {
            source_id: SID,
            state: "connected",
            created_at: "2026-12-08T00:00:00Z",
            revoked_at: null,
            last_seen_at: "2026-12-08T00:00:00Z",
          },
        ],
      });
    if (path.includes("/rest/v1/rpc/project_context_read_manifest")) {
      const req = await route.request().postDataJSON();
      if (req.p_source_id !== SID || req.p_project_id !== PID)
        return send(404, { code: "P0002", message: "not found" });
      return send(200, manifestEnvelope(state.rev ?? revision()));
    }
    if (path.includes("/rest/v1/rpc/project_context_read_file")) {
      const req = await route.request().postDataJSON();
      if (req.p_path === "missing.yml")
        return send(404, { code: "P0002", message: "file not found" });
      if (!files[req.p_path]) return send(404, { code: "P0002", message: "file not found" });
      return send(200, fileEnvelope(req.p_path, state.rev ?? revision()));
    }
    return send(200, []);
  };
}

function makeVite(env) {
  const child = spawn(
    process.execPath,
    [
      "./node_modules/vite/bin/vite.js",
      "--configLoader",
      "runner",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--strictPort",
      "false",
    ],
    {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  const onData = (c) => {
    out += String(c);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const url = new Promise((resolveReady, reject) => {
    const timeout = setTimeout(() => reject(new Error(`vite did not start\n${out}`)), 30_000);
    const tick = () => {
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (m) {
        clearTimeout(timeout);
        resolveReady(m[0]);
      }
    };
    child.stdout.on("data", tick);
    child.stderr.on("data", tick);
    child.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`vite exited ${code}\n${out}`));
    });
  });
  const kill = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((r) => child.once("exit", r)),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  return { url, kill, out: () => out };
}

async function startApp(vite, context, state) {
  const page = await context.newPage();
  await page.route("**/*", makeApi(state));
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.goto(new URL(`/app/?project=${PID}&view=infra`, await vite.url).toString(), {
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("heading", { name: "Demo" }).waitFor({ timeout: 20_000 });
  const sourceSelect = page.getByRole("region", { name: "Published infrastructure" }).getByLabel("Published source");
  await sourceSelect.waitFor({ timeout: 10_000 });
  await sourceSelect.selectOption(SID);
  await page.getByText("Dockerfile").first().waitFor({ timeout: 10_000 });
  return { page, pageErrors };
}

async function selectAndGenerate(page, names) {
  for (const name of names) {
    const box = page.getByRole("checkbox", {
      name: new RegExp(`Select ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} for infrastructure`),
    });
    if (!(await box.isChecked())) await box.check();
  }
  await page.getByRole("button", { name: "Generate infrastructure map" }).click();
}

async function scopedAxe(page, selector) {
  return await page.evaluate(async (sel) => {
    try {
      const mod = await import("https://esm.sh/axe-core@4.10.3?bundle");
      const axe = mod.default ?? mod;
      const res = await axe.run(sel, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] } });
      return res.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length }));
    } catch (e) {
      return [{ id: "axe-unavailable", impact: "serious", nodes: 1, error: String(e) }];
    }
  }, selector);
}

const vite = makeVite(envBase);
let browser;
try {
  await vite.url;
  browser = await chromium.launch({ executablePath: CHROME, headless: true });

  // 1) Nonempty services/link/provenance + keyboard + desktop screenshot + axe
  {
    const state = { infraCalls: [], rev: revision() };
    const context = await newContext(browser, { width: 1280, height: 800 });
    const { page, pageErrors } = await startApp(vite, context, state);
    await selectAndGenerate(page, ["docker-compose.yml", "apps/api/Dockerfile"]);
    await page.getByText("Derived infrastructure map").waitFor({ timeout: 10_000 });
    await page.getByText("compose:api").first().waitFor({ timeout: 10_000 });
    await page.getByText("depends_on").first().waitFor({ timeout: 10_000 });
    await page
      .getByText("No live metrics, no provider calls, no deployment/runtime proof.")
      .waitFor();
    await page.getByText("Static config facts only.").first().waitFor();
    // provenance
    await page.getByText("Source provenance").click();
    const prov = page.locator("details", { hasText: "Source provenance" });
    await prov.getByText(RID).first().waitFor({ timeout: 10_000 });
    await prov.getByText("a".repeat(40)).first().waitFor({ timeout: 10_000 });
    // keyboard alternative / open config
    const serviceButton = page.getByRole("button", { name: /api/ }).first();
    await serviceButton.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Open config file" }).first().click();
    await page.getByRole("heading", { name: "Code" }).waitFor({ timeout: 10_000 });
    await page.getByText("docker-compose.yml").first().waitFor({ timeout: 10_000 });
    record("nonempty services + links + provenance + keyboard open config");

    // overflow/axe scoped
    const overflow = await page.evaluate(() => {
      const el = document.querySelector(".class-workspace");
      if (!el) return null;
      return {
        scroll: el.scrollWidth,
        client: el.clientWidth,
        bodyScroll: document.body.scrollWidth,
        bodyClient: document.body.clientWidth,
      };
    });
    expect(
      overflow && overflow.bodyScroll <= overflow.bodyClient + 2,
      "no horizontal overflow desktop",
    );
    const axe = await scopedAxe(page, ".class-workspace");
    expect(
      axe.filter((v) => v.impact === "serious" || v.impact === "critical").length === 0,
      `axe desktop: ${JSON.stringify(axe)}`,
    );
    record("desktop overflow + scoped axe clean");
    await page.screenshot({ path: join(out, "infra-desktop.png"), fullPage: true });
    expect(pageErrors.length === 0, `page errors: ${pageErrors.join("\n")}`);
    await context.close();
  }

  // 2) Partial/missing/empty/malformed/auth states
  {
    const state = { infraCalls: [], rev: revision(), missing: ["apps/api/Dockerfile"] };
    const context = await newContext(browser, { width: 390, height: 800 });
    const { page } = await startApp(vite, context, state);
    // partial/missing
    await selectAndGenerate(page, ["docker-compose.yml", "apps/api/Dockerfile"]);
    await page.getByText("Missing stored file bodies").waitFor({ timeout: 10_000 });
    await page.getByText("1 missing file body").waitFor();
    await page.getByText("apps/api/Dockerfile").first().waitFor();
    record("partial missing coverage shown");

    // no facts (empty result)
    state.missing = null;
    state.infraBody = null;
    state.infraRaw = null;
    state.infraStatus = null;
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["notes.txt"]);
    try {
      await page
        .getByText("No infrastructure facts were detected from the selected admitted config.")
        .waitFor({ timeout: 10_000 });
    } catch (e) {
      await page.screenshot({ path: join(out, "debug-no-facts.png"), fullPage: true });
      const body = await page.locator('body').innerText().catch(()=>'');
      console.log('DEBUG BODY START');
      console.log(body.slice(0, 3000));
      console.log('DEBUG BODY END');
      console.log('DEBUG CALLS', JSON.stringify(state.infraCalls.slice(-3)));
      console.log('DEBUG STATE', JSON.stringify({ missing: state.missing, infraStatus: state.infraStatus, infraRaw: !!state.infraRaw, infraBody: !!state.infraBody }));
      throw e;
    }
    record("no-facts state distinct");

    // malformed
    state.infraRaw = "not json";
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.getByText("The infrastructure response was invalid.").waitFor({ timeout: 10_000 });
    record("malformed response handled");

    // auth error
    state.infraRaw = null;
    state.infraStatus = 401;
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page
      .getByText("Sign in is required, or this project is not available.")
      .waitFor({ timeout: 10_000 });
    record("auth error handled");

    const overflow = await page.evaluate(() => ({
      scroll: document.body.scrollWidth,
      client: document.body.clientWidth,
    }));
    expect(overflow.scroll <= overflow.client + 2, "no horizontal overflow mobile");
    const axe = await scopedAxe(page, ".class-workspace");
    expect(
      axe.filter((v) => v.impact === "serious" || v.impact === "critical").length === 0,
      `axe mobile: ${JSON.stringify(axe)}`,
    );
    record("mobile overflow + scoped axe clean");
    await page.screenshot({ path: join(out, "infra-mobile.png"), fullPage: true });
    await context.close();
  }

  // 3) A-B-A stale response / account sign-out delayed responses + timeout recovery
  {
    const gateA = makeGate();
    const gateB = makeGate();
    const state = { infraCalls: [], rev: revision() };
    const context = await newContext(browser, { width: 1280, height: 800 });
    const { page } = await startApp(vite, context, state);
    // A-B-A: delay first, switch source revision by swapping state before release
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.getByText("Derived infrastructure map").waitFor({ timeout: 10_000 });
    // start delayed request A (stale by selection change)
    state.delayInfra = { gate: gateA, once: true };
    state.infraBody = makeInfra(["docker-compose.yml"], { rev: revision() });
    state.infraBody.services[0].name = "stale-api";
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml"]);
    // before releasing A, change selection to B (different path set) with a second delayed response
    await waitFor(() => gateA.started > 0, "A started");
    state.delayInfra = { gate: gateB, once: true };
    state.infraBody = makeInfra(["docker-compose.yml", "apps/api/Dockerfile"], { rev: revision() });
    state.infraBody.services[0].name = "fresh-api";
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml", "apps/api/Dockerfile"]);
    await waitFor(() => gateB.started > 0, "B started");
    // release stale A then fresh B
    gateA.release();
    await page.waitForTimeout(200);
    gateB.release();
    await page.getByText("fresh-api").first().waitFor({ timeout: 10_000 });
    const staleVisible = await page.getByText("stale-api").count();
    expect(staleVisible === 0, "stale A-B-A response not rendered");
    record("A-B-A stale response discarded");

    // timeout then retry
    state.infraBody = null;
    state.infraStatus = null;
    await page.getByRole("button", { name: "Clear selection" }).click();
    // no endpoint response will be delayed by timer in component; simulate by hanging request
    const hang = makeGate();
    state.delayInfra = { gate: hang, once: true };
    await page.clock.install({ time: Date.now() });
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.clock.fastForward(20_100);
    await page
      .getByText("Infrastructure request timed out. Try again.")
      .waitFor({ timeout: 10_000 });
    hang.release(); // let aborted request settle
    state.delayInfra = null;
    await page.getByRole("button", { name: "Generate infrastructure map" }).click();
    await page.getByText("Derived infrastructure map").waitFor({ timeout: 10_000 });
    record("timeout recovery works");

    await context.close();
  }

  // 4) account/sign-out delayed response discarded (new context, delayed then clear auth)
  {
    const gate = makeGate();
    const state = { infraCalls: [], rev: revision(), delayInfra: { gate, once: true } };
    const context = await newContext(
      browser,
      { width: 1280, height: 800 },
      "user-2",
      "other@example.test",
    );
    const { page } = await startApp(vite, context, state);
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await waitFor(() => gate.started > 0, "delayed request started");
    // simulate sign-out/account change by clearing stored auth and reloading to signed-out state
    await page.evaluate(() => localStorage.clear());
    await page.goto(new URL(`/app/?project=${PID}&view=infra`, await vite.url).toString(), {
      waitUntil: "domcontentloaded",
    });
    gate.release();
    await page.waitForTimeout(300);
    // stale result must not appear; signed-out page should not show derived infra result
    const leaked = await page.getByText("Derived infrastructure map").count();
    expect(leaked === 0, "stale delayed response after sign-out must not render");
    record("sign-out/account change discards delayed response");
    await context.close();
  }

  console.log(`Infra harness checks passed: ${results.length}`);
  console.log(`screenshots: ${out}`);
} finally {
  await browser?.close().catch(() => {});
  await vite.kill().catch(() => {});
}
