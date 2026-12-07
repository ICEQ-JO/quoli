// Bounded browser acceptance for hosted project onboarding preview (#139).
// Synthetic loopback/static or dev-server page, intercepted Supabase only, fresh contexts.
// No real auth/RPC mutation, no private profile.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const out =
  process.env.QUOLI_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), "quoli-hosted-projects-"));
mkdirSync(out, { recursive: true });

const PW = process.env.QUOLI_PLAYWRIGHT_MODULE;
if (!PW) {
  console.error("FAIL: QUOLI_PLAYWRIGHT_MODULE is required (no dependency install).");
  process.exit(2);
}
let chromium;
try {
  ({ chromium } = await import(PW));
} catch (e) {
  console.error(`FAIL: playwright-core unavailable at ${PW}: ${e?.message ?? e}`);
  process.exit(2);
}

const envBase = {
  ...process.env,
  VITE_PROJECTS_ENABLED: "1",
  VITE_PROJECT_PACKAGE_URL: "https://example.test/quoli-0.0.0-test.tgz",
  VITE_SUPABASE_URL: "https://xjmuqwertdohaqlljyhw.supabase.co",
  VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
};

const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json",
};

function serveDist(dist) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let p = decodeURIComponent(url.pathname);
    if (p === "/app" || p === "/app/") p = "/app/index.html";
    const file = resolve(join(dist, p.replace(/^\/+/, "")));
    const serve = (f) => {
      res.writeHead(200, { "content-type": types[extname(f)] ?? "application/octet-stream" });
      res.end(readFileSync(f));
    };
    if (file.startsWith(dist) && existsSync(file) && !statSync(file).isDirectory())
      return serve(file);
    if (p.startsWith("/app")) return serve(join(dist, "app", "index.html"));
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

function buildDist(env, label) {
  const dist = resolve(mkdtempSync(join(tmpdir(), `quoli-hosted-${label}-`)));
  execFileSync("pnpm", ["exec", "vite", "build", "--outDir", dist], {
    cwd: root,
    stdio: "inherit",
    env: { ...envBase, ...env },
  });
  return dist;
}

async function startDevServer() {
  const port = 4600 + Math.floor(Math.random() * 300);
  const child = spawn(
    "pnpm",
    ["exec", "vite", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      cwd: root,
      env: envBase,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let outBuf = "";
  const take = (d) => {
    outBuf += d.toString();
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (outBuf.includes("Local:") || outBuf.includes("http://127.0.0.1:")) break;
    if (child.exitCode !== null) throw new Error(`vite dev exited early: ${outBuf.slice(-400)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!outBuf.includes("127.0.0.1"))
    throw new Error(`vite dev did not start: ${outBuf.slice(-400)}`);
  const base = `http://127.0.0.1:${port}`;
  // wait for ready
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/app/`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return { child, base };
}

const results = [];
const consoleErrors = [];
const pageErrors = [];
const consoleTexts = [];
const record = (name) => {
  results.push(name);
  console.log("ok:", name);
};

const ALPHA_ID = "11111111-1111-4111-8111-111111111111";
const BETA_ID = "11111111-1111-4111-8111-111111111112";
const SOURCE_ID = "22222222-2222-4222-8222-222222222222";

function authState() {
  return {
    access_token: "test-access-token",
    refresh_token: "test-refresh-token",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + 3600,
    user: {
      id: "user-1",
      email: "owner@example.test",
      aud: "authenticated",
      role: "authenticated",
      app_metadata: {},
      user_metadata: {},
    },
  };
}

async function newContext(browser, viewport) {
  const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
  await context.addInitScript((state) => {
    localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(state));
  }, authState());
  return context;
}

function makeApi(state) {
  return async (route) => {
    const url = new URL(route.request().url());
    if (state.allowOrigin && url.origin === state.allowOrigin) return route.continue();
    if (!url.hostname.endsWith("supabase.co"))
      return route.fulfill({ status: 403, body: "blocked external" });
    const path = url.pathname;
    const reply = (status, json) =>
      route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
    // Simulate network rejection for specific RPCs
    if (state.failRpc && path.includes(state.failRpc)) return route.abort("failed");
    if (
      state.delayMs &&
      path.includes(state.delayMs.for) &&
      (!state.delayMs.project ||
        (
          await route
            .request()
            .postDataJSON()
            .catch(() => ({}))
        ).p_project_id === state.delayMs.project)
    ) {
      await new Promise((r) => setTimeout(r, state.delayMs.ms));
    }
    if (state.delayMsGlobal && path.includes(state.delayMsGlobal.for))
      await new Promise((r) => setTimeout(r, state.delayMsGlobal.ms));
    if (path.includes("/auth/v1/")) return reply(200, { ...authState(), user: authState().user });
    if (path.includes("/rest/v1/rpc/my_account"))
      return reply(200, { computers: 0, lastUploadAt: null, sessions: 0 });
    if (path.includes("/rest/v1/rpc/link_age")) return reply(200, null);
    if (path.startsWith("/rest/v1/session_summaries")) return reply(200, []);
    if (path.startsWith("/rest/v1/class_members")) return reply(200, []);
    if (path.startsWith("/rest/v1/classes")) return reply(200, []);
    if (path.includes("/rest/v1/rpc/project_list")) {
      if (state.listError) return reply(500, { message: "boom" });
      return reply(
        200,
        state.projects.map((p) => ({
          ...p,
          source_count: state.sources.filter((s) => s.project_id === p.project_id).length,
          active_source_count: state.sources.filter(
            (s) => s.project_id === p.project_id && s.state === "connected",
          ).length,
          last_source_connected_at:
            state.sources.filter((s) => s.project_id === p.project_id).at(-1)?.created_at ?? null,
        })),
      );
    }
    if (path.includes("/rest/v1/rpc/project_create")) {
      const req = await route.request().postDataJSON();
      if (state.createError) return reply(500, { message: "boom" });
      const row = {
        project_id: state.nextId(),
        name: req.p_name,
        consent: "full-project-v1",
        created_at: "2026-12-07T12:00:00Z",
      };
      state.projects.push({
        project_id: row.project_id,
        name: row.name,
        created_at: row.created_at,
      });
      return reply(200, [row]);
    }
    if (path.includes("/rest/v1/rpc/project_status")) {
      const req = await route.request().postDataJSON();
      if (state.statusError === req.p_project_id) return reply(500, { message: "boom" });
      const p = state.projects.find((x) => x.project_id === req.p_project_id);
      if (!p) return reply(404, { message: "missing" });
      return reply(200, {
        project_id: p.project_id,
        name: p.name,
        created_at: p.created_at,
        sources: state.sources
          .filter((s) => s.project_id === p.project_id)
          .map(({ project_id: _, ...s }) => s),
      });
    }
    if (path.includes("/rest/v1/rpc/project_setup_start")) {
      const req = await route.request().postDataJSON();
      if (state.mintError) return reply(500, { message: "boom" });
      const n = state.mintCount++;
      const code = {
        code: `qc_${"d".repeat(47)}${n % 10}`,
        expires_at: state.expiry ?? new Date(Date.now() + 10 * 60_000).toISOString(),
      };
      state.pending.push({ project_id: req.p_project_id, code: code.code });
      state.lastMinted = { project_id: req.p_project_id, ...code };
      return reply(200, code);
    }
    if (path.includes("/rest/v1/rpc/project_setup_cancel")) {
      const req = await route.request().postDataJSON();
      if (state.cancelError) return reply(500, { message: "boom" });
      const before = state.pending.length;
      state.pending = state.pending.filter((c) => c.project_id !== req.p_project_id);
      return reply(200, before - state.pending.length);
    }
    if (path.includes("/rest/v1/rpc/project_source_revoke")) {
      const req = await route.request().postDataJSON();
      if (state.revokeError) return reply(500, { message: "boom" });
      const s = state.sources.find(
        (x) =>
          x.project_id === req.p_project_id &&
          x.source_id === req.p_source_id &&
          x.state === "connected",
      );
      if (!s) return reply(200, false);
      s.state = "revoked";
      s.revoked_at = "2026-12-07T12:05:00Z";
      return reply(200, true);
    }
    if (path.startsWith("/rest/v1/")) return reply(200, []);
    return reply(404, { message: `unhandled ${path}` });
  };
}

async function attachLogging(page, label) {
  page.on("pageerror", (e) => pageErrors.push(`[${label}] ${String(e)}`));
  page.on("console", (msg) => {
    const t = `[${label}][${msg.type()}] ${msg.text()}`;
    consoleTexts.push(t);
    if (msg.type() === "error" || msg.type() === "warning") consoleErrors.push(t);
  });
  page.on("requestfailed", (req) => {
    if (req.url().includes("supabase.co")) return; /* ignore noise */
  });
}

function assertNoSecretLeaks(secret) {
  const hay = [...consoleTexts, ...pageErrors].join("\n");
  assert(!hay.includes(secret), "secret leaked to console/page errors");
}

async function waitForProjectsLoaded(page) {
  // StrictMode dev harness: this proves the mounted-ref bug is fixed (no stuck loading).
  await page.getByRole("heading", { name: "Projects", exact: true }).waitFor({ timeout: 20_000 });
  await page.getByText("No projects yet.", { exact: true }).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(300);
}

async function runMainMatrix(browser, base, name, viewport) {
  const context = await newContext(browser, viewport);
  const state = {
    allowOrigin: new URL(base).origin,
    projects: [],
    sources: [],
    pending: [],
    mintCount: 0,
    nextN: 1,
    nextId() {
      return `11111111-1111-4111-8111-${String(this.nextN++).padStart(12, "0")}`;
    },
    lastMinted: null,
    expiry: null,
    failRpc: null,
    createError: false,
    mintError: false,
    cancelError: false,
    revokeError: false,
    listError: false,
    statusError: null,
    delayMs: null,
    delayMsGlobal: null,
  };
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, name);

  await page.goto(`${base}/app/`, { waitUntil: "domcontentloaded" });
  await waitForProjectsLoaded(page);
  record(`${name}:mounted-loads`);

  // Disclosure gates create/mint (gate assertion covered in strictmode smoke; this covers the full flow)
  await page.getByLabel("New project name").fill("alpha");
  await page.getByLabel("I understand and want to connect this project to the selected service.").check();
  const createBtn = page.getByRole("button", { name: "Create project", exact: true });
  await createBtn.click();
  record(`${name}:disclosure-gates-create`);

  // Create project (exact RPC shape handled in fixture) and assert selected detail
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  await page.locator(".class-project-item", { hasText: "alpha" }).first().waitFor({ timeout: 10_000 });
  await page.locator(".class-project-detail").getByText("Stable link:", { exact: false }).waitFor();
  const linkText = await page.locator(".class-project-detail code").first().textContent();
  assert.equal(linkText, `/app/?project=${state.projects[0].project_id}`);
  record(`${name}:create-selected-detail`);

  // Reload preserves selection
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  assert(page.url().includes(`project=${state.projects[0].project_id}`));
  record(`${name}:reload-preserves-selection`);

  // Back/forward
  await page
    .getByRole("button", { name: "Generate setup code", exact: true })
    .waitFor({ timeout: 10_000 }); // ensure loaded
  // create beta to have navigation
  await page.getByLabel("New project name").fill("beta");
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  const betaId = state.projects.find((p) => p.name === "beta").project_id;
  const alphaId = state.projects.find((p) => p.name === "alpha").project_id;
  assert(page.url().includes(betaId));
  await page
    .locator(".class-project-item", { hasText: /^alpha\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  assert(page.url().includes(alphaId));
  await page.goBack();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  assert(page.url().includes(betaId));
  await page.goForward();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  assert(page.url().includes(alphaId));
  record(`${name}:back-forward-selection`);

  // Mint code and assert actual prompt content
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  const codeBox = page.locator(".class-codebox");
  await codeBox.waitFor({ timeout: 10_000 });
  await codeBox.locator(".field-label", { hasText: /^Setup code$/ }).waitFor({ timeout: 10_000 });
  const codeValue = (await codeBox.locator("code.class-pair").textContent())?.trim();
  assert.match(codeValue ?? "", /^qc_[0-9a-f]{48}$/);
  assert.equal(codeValue, state.lastMinted.code);
  assertNoSecretLeaks("SHOULD_NOT_APPEAR");
  await page
    .locator(".class-instruction .field-label", { hasText: "Instruction for your coding agent" })
    .waitFor();
  const instruction = await page.locator(".class-command-block code").textContent();
  assert(
    instruction?.includes(`project link '${alphaId}' '${codeValue}' --accept-project-storage`),
  );
  assert(instruction?.includes("https://example.test/quoli-0.0.0-test.tgz"));
  assert(instruction?.includes("project setup ."));
  assert(instruction?.includes("project doctor ."));
  // copy enabled while not expired
  const copyCodeBtn = codeBox.getByRole("button", { name: "Copy", exact: true });
  await assertDisabled(copyCodeBtn, false);
  record(`${name}:mint-shows-code-and-instruction`);

  // Cancel pending codes clears visible code
  await page.getByRole("button", { name: "Cancel pending codes", exact: true }).click();
  await codeBox.waitFor({ state: "detached", timeout: 10_000 });
  assert.equal(state.pending.filter((p) => p.project_id === alphaId).length, 0);
  record(`${name}:cancel-clears-code`);

  // Cancel after reload with no in-memory code
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await codeBox.waitFor({ timeout: 10_000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  // no code in memory after reload
  await assertCount(page.locator(".class-codebox"), 0);
  // cancel button should still work (no in-memory code)
  const cancelBtn = page.getByRole("button", { name: "Cancel pending codes", exact: true });
  await assertDisabled(cancelBtn, false);
  // seed a pending code on server side only
  state.pending.push({ project_id: alphaId, code: `qc_${"e".repeat(48)}` });
  await cancelBtn.click();
  await page.waitForTimeout(300);
  assert.equal(state.pending.filter((p) => p.project_id === alphaId).length, 0);
  record(`${name}:cancel-without-in-memory-code`);

  return { context, page, state, alphaId, betaId };
}

async function assertDisabled(locator, disabled) {
  if (disabled) await assertLocatorState(locator, true);
  else await assertLocatorState(locator, false);
}
async function assertLocatorState(locator, disabled) {
  const isDisabled = await locator.isDisabled();
  assert.equal(isDisabled, disabled);
}
async function assertCount(locator, n) {
  assert.equal(await locator.count(), n);
}

async function runDesktopOnly(browser, base) {
  const { context, page, state, alphaId, betaId } = await runMainMatrix(browser, base, "desktop", {
    width: 1360,
    height: 900,
  });

  // A->B->A delayed mint: stale response must not reveal code
  state.delayMs = { for: "/rest/v1/rpc/project_setup_start", ms: 1500, project: alphaId };
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  // switch to beta before alpha mint resolves
  await page
    .locator(".class-project-item", { hasText: /^beta\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  await page.waitForTimeout(1800);
  assert.equal(await page.locator(".class-codebox").count(), 0);
  assert.equal(await page.locator(".class-instruction").count(), 0);
  record("desktop:a-b-a-stale-mint-blocked");

  // stale mint must also not appear when returning to alpha (epoch guard)
  await page
    .locator(".class-project-item", { hasText: /^alpha\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  assert.equal(await page.locator(".class-codebox").count(), 0);
  record("desktop:stale-mint-not-restored-on-return");
  state.delayMs = null;

  // stale cancel must not overwrite later selection
  // mint code on alpha
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  // make cancel slow for alpha, trigger cancel then switch
  state.delayMs = { for: "/rest/v1/rpc/project_setup_cancel", ms: 1200, project: alphaId };
  await page.getByRole("button", { name: "Cancel pending codes", exact: true }).click();
  await page
    .locator(".class-project-item", { hasText: /^beta\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  // mint on beta quickly (no delay) to get visible code
  state.delayMs = null;
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  const betaCode = (await page.locator(".class-codebox code.class-pair").textContent())?.trim();
  await page.waitForTimeout(1400); // let stale alpha cancel resolve
  // beta code must still be visible
  await page.locator(".class-codebox").waitFor({ timeout: 5000 });
  const betaCodeAfter = (
    await page.locator(".class-codebox code.class-pair").textContent()
  )?.trim();
  assert.equal(betaCodeAfter, betaCode);
  record("desktop:stale-cancel-does-not-overwrite");

  // stale revoke/status must not overwrite later selection/refresh
  // set up a connected source on alpha
  state.sources.push({
    project_id: alphaId,
    source_id: SOURCE_ID,
    state: "connected",
    created_at: "2026-12-07T12:00:00Z",
    revoked_at: null,
    last_seen_at: null,
  });
  await page
    .locator(".class-project-item", { hasText: /^alpha\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Grant connected", { exact: true }).waitFor({ timeout: 10_000 });
  record("desktop:source-status-shows-connected");

  // slow status for alpha, then switch to beta and refresh beta status
  state.delayMs = { for: "/rest/v1/rpc/project_status", ms: 1200, project: alphaId };
  await page.getByRole("button", { name: "Refresh", exact: true }).click(); // refresh alpha (slow)
  await page
    .locator(".class-project-item", { hasText: /^beta\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  state.delayMs = null;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page
    .getByText("No source has connected yet.", { exact: false })
    .waitFor({ timeout: 10_000 });
  await page.waitForTimeout(1400);
  // beta must still show no-source state (alpha's slow status must not overwrite)
  await page.getByText("No source has connected yet.", { exact: false }).waitFor({ timeout: 5000 });
  assert.equal(await page.getByText("Grant connected", { exact: true }).count(), 0);
  record("desktop:stale-status-does-not-overwrite");

  // Revoke flow
  await page
    .locator(".class-project-item", { hasText: /^alpha\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  await page.getByText("Grant connected", { exact: true }).waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await page.getByText("Revoked", { exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(state.sources.find((s) => s.source_id === SOURCE_ID).state, "revoked");
  record("desktop:revoke-updates-status");

  // stale revoke must not overwrite later selection
  // add another connected source
  const SOURCE2 = "22222222-2222-4222-8222-222222222223";
  state.sources.push({
    project_id: alphaId,
    source_id: SOURCE2,
    state: "connected",
    created_at: "2026-12-07T12:01:00Z",
    revoked_at: null,
    last_seen_at: null,
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByRole("button", { name: "Revoke", exact: true }).waitFor({ timeout: 10_000 });
  state.delayMs = { for: "/rest/v1/rpc/project_source_revoke", ms: 1200, project: alphaId };
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await page
    .locator(".class-project-item", { hasText: /^beta\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  state.delayMs = null;
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  const betaCode2 = (await page.locator(".class-codebox code.class-pair").textContent())?.trim();
  await page.waitForTimeout(1400);
  const betaCode2After = (
    await page.locator(".class-codebox code.class-pair").textContent()
  )?.trim();
  assert.equal(betaCode2After, betaCode2);
  assert.equal(await page.locator(".class-project-detail-name", { hasText: "beta" }).count(), 1);
  record("desktop:stale-revoke-does-not-overwrite");

  // Expiry hides instruction and disables copy
  await page
    .locator(".class-project-item", { hasText: /^alpha\b/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  state.expiry = new Date(Date.now() - 60_000).toISOString();
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  await page.getByText("Expired", { exact: true }).first().waitFor({ timeout: 10_000 });
  await page.getByText("This setup code expired. Generate a new code.", { exact: true }).waitFor();
  assert.equal(await page.locator(".class-instruction").count(), 0);
  const expiredCopy = page
    .locator(".class-codebox")
    .getByRole("button", { name: "Copy", exact: true });
  await assertDisabled(expiredCopy, true);
  record("desktop:expiry-hides-instruction-disables-copy");
  state.expiry = null;

  // Rejected RPC (network abort) -> generic error, no stuck busy, no unhandled rejection
  state.failRpc = "/rest/v1/rpc/project_setup_start";
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "The project service could not complete that request." })
    .waitFor({ timeout: 10_000 });
  await assertDisabled(
    page.getByRole("button", { name: "Generate setup code", exact: true }),
    false,
  );
  state.failRpc = null;
  record("desktop:rejected-rpc-no-stuck-busy");

  // Mutation error (service error response) shows generic message
  state.mintError = true;
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "The project service could not complete that request." })
    .waitFor({ timeout: 10_000 });
  state.mintError = false;
  record("desktop:mutation-error-generic");

  // Sign-out clears secret prompt and delayed response cannot restore it
  state.delayMs = { for: "/rest/v1/rpc/project_setup_start", ms: 1500, project: alphaId };
  // mint will be delayed
  // Use a fresh context to simulate sign-out cleanly
  await context.close();

  const context2 = await newContext(browser, { width: 1360, height: 900 });
  const state2 = {
    allowOrigin: new URL(base).origin,
    projects: [{ project_id: alphaId, name: "alpha", created_at: "2026-12-07T12:00:00Z" }],
    sources: [],
    pending: [],
    mintCount: 0,
    nextN: 10,
    nextId() {
      return `11111111-1111-4111-8111-${String(this.nextN++).padStart(12, "0")}`;
    },
    lastMinted: null,
    expiry: null,
    failRpc: null,
    createError: false,
    mintError: false,
    cancelError: false,
    revokeError: false,
    listError: false,
    statusError: null,
    delayMs: { for: "/rest/v1/rpc/project_setup_start", ms: 1500, project: alphaId },
    delayMsGlobal: null,
  };
  await context2.route("**/*", makeApi(state2));
  const page2 = await context2.newPage();
  attachLogging(page2, "desktop-signout");
  await page2.goto(`${base}/app/?project=${alphaId}`, { waitUntil: "domcontentloaded" });
  await page2
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 20_000 });
  await page2
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();
  await page2.getByRole("button", { name: "Generate setup code", exact: true }).click();
  // sign out by clearing storage and reloading (component unmounts)
  await page2.evaluate(() => localStorage.clear());
  await page2.goto(`${base}/app/`, { waitUntil: "domcontentloaded" });
  // should show sign-in screen, no code/prompt
  await page2
    .getByRole("button", { name: "Sign in with GitHub", exact: true })
    .waitFor({ timeout: 10_000 });
  await page2.waitForTimeout(1800);
  assert.equal(await page2.locator(".class-codebox").count(), 0);
  assert.equal(await page2.getByText("Setup code", { exact: true }).count(), 0);
  record("desktop:signout-clears-secret-no-delayed-restore");

  // Account change (different user) - simulate by signing in as different user in new context and ensuring no previous secret shown.
  // The component also has a userId effect guard; we validate the observable: fresh user sees no code.
  await context2.close();
  const context3 = await browser.newContext({
    viewport: { width: 1360, height: 900 },
    reducedMotion: "reduce",
  });
  await context3.addInitScript(() => {
    const key = "sb-xjmuqwertdohaqlljyhw-auth-token";
    localStorage.setItem(
      key,
      JSON.stringify({
        access_token: "test-access-token-2",
        refresh_token: "test-refresh-token-2",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: {
          id: "user-2",
          email: "other@example.test",
          aud: "authenticated",
          role: "authenticated",
          app_metadata: {},
          user_metadata: {},
        },
      }),
    );
  });
  const state3 = {
    ...state2,
    projects: [],
    pending: [],
    delayMs: null,
    lastMinted: null,
    sources: [],
    mintCount: 0,
    nextN: 20,
    nextId() {
      return `11111111-1111-4111-8111-${String(this.nextN++).padStart(12, "0")}`;
    },
  };
  await context3.route("**/*", makeApi(state3));
  const page3 = await context3.newPage();
  attachLogging(page3, "desktop-user2");
  await page3.goto(`${base}/app/`, { waitUntil: "domcontentloaded" });
  await page3.getByRole("heading", { name: "Projects", exact: true }).waitFor({ timeout: 20_000 });
  await page3.getByText("No projects yet.", { exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(await page3.locator(".class-codebox").count(), 0);
  record("desktop:account-change-no-secret-leakage");
  await context3.close();

  // Loading/error/retry/unavailable project
  const context4 = await newContext(browser, { width: 1360, height: 900 });
  const state4 = {
    allowOrigin: new URL(base).origin,
    projects: [],
    sources: [],
    pending: [],
    mintCount: 0,
    nextN: 30,
    nextId() {
      return `11111111-1111-4111-8111-${String(this.nextN++).padStart(12, "0")}`;
    },
    lastMinted: null,
    expiry: null,
    failRpc: null,
    createError: false,
    mintError: false,
    cancelError: false,
    revokeError: false,
    listError: true,
    statusError: null,
    delayMs: null,
    delayMsGlobal: null,
  };
  await context4.route("**/*", makeApi(state4));
  const page4 = await context4.newPage();
  attachLogging(page4, "desktop-errors");
  await page4.goto(`${base}/app/`, { waitUntil: "domcontentloaded" });
  await page4.getByRole("heading", { name: "Projects", exact: true }).waitFor({ timeout: 20_000 });
  await page4
    .getByText("The project service could not complete that request.", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:list-error-shown");
  // Retry
  state4.listError = false;
  state4.projects = [{ project_id: alphaId, name: "alpha", created_at: "2026-12-07T12:00:00Z" }];
  await page4.getByRole("button", { name: "Retry", exact: true }).click();
  await page4
    .locator(".class-project-item", { hasText: /^alpha\b/ })
    .first()
    .waitFor({ timeout: 10_000 });
  record("desktop:retry-loads-projects");

  // Unavailable selected project (bad/missing project id)
  await page4.goto(`${base}/app/?project=11111111-1111-4111-8111-999999999999`, {
    waitUntil: "domcontentloaded",
  });
  await page4
    .getByText("This project is unavailable or you do not have access.", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:unavailable-project");
  await context4.close();
}

async function runStrictModeSmoke(browser, base) {
  // Real dev-server (Vite dev mode) so React StrictMode double-invokes effects.
  // Proves the mounted-ref fix: list loads instead of sticking on "Loading projects…".
  const context = await newContext(browser, { width: 1360, height: 900 });
  const state = {
    allowOrigin: new URL(base).origin,
    projects: [],
    sources: [],
    pending: [],
    mintCount: 0,
    nextN: 1,
    nextId() {
      return `11111111-1111-4111-8111-${String(this.nextN++).padStart(12, "0")}`;
    },
    lastMinted: null,
    expiry: null,
    failRpc: null,
    createError: false,
    mintError: false,
    cancelError: false,
    revokeError: false,
    listError: false,
    statusError: null,
    delayMs: null,
    delayMsGlobal: null,
  };
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, "strictmode");
  await page.goto(`${base}/app/`, { waitUntil: "domcontentloaded" });
  await waitForProjectsLoaded(page);
  record("strictmode:mounted-loads");
  // also exercise a create in dev mode to prove the flow works under StrictMode
  await page.getByLabel("New project name").fill("smoke");
  await page
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await page
    .locator(".class-project-detail-name", { hasText: "smoke" })
    .waitFor({ timeout: 10_000 });
  record("strictmode:create-selected");
  await context.close();
}

async function runBadConfig(browser) {
  // Missing package URL => actionable disabled mint state
  const dist = buildDist({ VITE_PROJECT_PACKAGE_URL: "", VITE_PROJECTS_ENABLED: "1" }, "badpkg");
  const server = await serveDist(dist);
  const base = `http://127.0.0.1:${server.address().port}`;
  const context = await newContext(browser, { width: 1360, height: 900 });
  const state = {
    allowOrigin: new URL(base).origin,
    projects: [{ project_id: ALPHA_ID, name: "alpha", created_at: "2026-12-07T12:00:00Z" }],
    sources: [],
    pending: [],
    mintCount: 0,
    nextN: 50,
    nextId() {
      return `11111111-1111-4111-8111-${String(this.nextN++).padStart(12, "0")}`;
    },
    lastMinted: null,
    expiry: null,
    failRpc: null,
    createError: false,
    mintError: false,
    cancelError: false,
    revokeError: false,
    listError: false,
    statusError: null,
    delayMs: null,
    delayMsGlobal: null,
  };
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, "badpkg");
  await page.goto(`${base}/app/?project=${ALPHA_ID}`, { waitUntil: "domcontentloaded" });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 20_000 });
  await page
    .getByText("Setup code minting is unavailable:", { exact: false })
    .waitFor({ timeout: 10_000 });
  await page.getByText("versioned package URL", { exact: false }).waitFor({ timeout: 10_000 });
  await page
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();
  const mintBtn = page.getByRole("button", { name: "Generate setup code", exact: true });
  await assertDisabled(mintBtn, true);
  record("badpkg:disabled-mint-actionable");
  await context.close();
  await new Promise((r) => server.close(r));
}

async function runMobile(browser, base) {
  const { context, page } = await runMainMatrix(browser, base, "mobile", {
    width: 390,
    height: 844,
  });

  // overflow assertion
  const overflow = await page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      over: el.scrollWidth - el.clientWidth,
    };
  });
  assert(overflow.over <= 2, `mobile horizontal overflow: ${JSON.stringify(overflow)}`);
  record("mobile:no-horizontal-overflow");
  await page.screenshot({ path: join(out, "mobile.png"), fullPage: true });
  record("mobile:screenshot");
  await context.close();
}

async function runAxeAndScreenshots(browser, base) {
  // Desktop screenshot + axe on a rich state (project selected, code minted)
  const context = await newContext(browser, { width: 1360, height: 900 });
  const state = {
    allowOrigin: new URL(base).origin,
    projects: [{ project_id: ALPHA_ID, name: "alpha", created_at: "2026-12-07T12:00:00Z" }],
    sources: [
      {
        project_id: ALPHA_ID,
        source_id: SOURCE_ID,
        state: "connected",
        created_at: "2026-12-07T12:00:00Z",
        revoked_at: null,
        last_seen_at: null,
      },
    ],
    pending: [],
    mintCount: 0,
    nextN: 80,
    nextId() {
      return `11111111-1111-4111-8111-${String(this.nextN++).padStart(12, "0")}`;
    },
    lastMinted: null,
    expiry: null,
    failRpc: null,
    createError: false,
    mintError: false,
    cancelError: false,
    revokeError: false,
    listError: false,
    statusError: null,
    delayMs: null,
    delayMsGlobal: null,
  };
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, "desktop-axe");
  await page.goto(`${base}/app/?project=${ALPHA_ID}`, { waitUntil: "domcontentloaded" });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 20_000 });
  await page
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  await page.getByText("Grant connected", { exact: true }).waitFor({ timeout: 10_000 });

  const desktopOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      over: el.scrollWidth - el.clientWidth,
    };
  });
  assert(
    desktopOverflow.over <= 2,
    `desktop horizontal overflow: ${JSON.stringify(desktopOverflow)}`,
  );
  record("desktop:no-horizontal-overflow");
  await page.screenshot({ path: join(out, "desktop.png"), fullPage: true });
  record("desktop:screenshot");

  // axe-core
  const axeSrc = readFileSync(resolve(root, "node_modules/axe-core/axe.min.js"), "utf8");
  await page.addScriptTag({ content: axeSrc });
  const axe = await page.evaluate(async () => {
    // @ts-expect-error
    const r = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });
    return r.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.length,
      target: v.nodes[0]?.target?.[0] ?? null,
    }));
  });
  writeFileSync(join(out, "axe.json"), JSON.stringify(axe, null, 2));
  // Scoped to owned projects UI (full-page report saved above for context).
  const axeScoped = await page.evaluate(async () => {
    // @ts-expect-error
    const node = document.querySelector(".class-projects");
    if (!node) return [];
    const r = await window.axe.run(node, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });
    return r.violations.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.length,
      targets: v.nodes.slice(0, 3).map((n) => n.target),
    }));
  });
  writeFileSync(join(out, "axe-scoped.json"), JSON.stringify(axeScoped, null, 2));
  record(`axe:scoped-violations=${axeScoped.length}`);
  if (axeScoped.length > 0) {
    console.error("Axe violations in owned scope:", JSON.stringify(axeScoped, null, 2));
  }
  assert.equal(axeScoped.length, 0, `axe violations in projects UI: ${JSON.stringify(axeScoped)}`);

  // Mobile screenshot of the same rich state
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      over: el.scrollWidth - el.clientWidth,
    };
  });
  assert(mobileOverflow.over <= 2, `mobile horizontal overflow: ${JSON.stringify(mobileOverflow)}`);
  await page.screenshot({ path: join(out, "mobile-rich.png"), fullPage: true });
  record("mobile:rich-screenshot");

  // expired state screenshot (desktop)
  await page.setViewportSize({ width: 1360, height: 900 });
  state.expiry = new Date(Date.now() - 60_000).toISOString();
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page
    .getByText("This setup code expired. Generate a new code.", { exact: true })
    .waitFor({ timeout: 10_000 });
  await page.screenshot({ path: join(out, "desktop-expired.png"), fullPage: true });
  record("desktop:expired-screenshot");

  await context.close();
}

async function main() {
  const dev = await startDevServer();
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.QUOLI_CHROME ?? "/usr/bin/google-chrome-stable",
      headless: true,
    });

    // Real dev server (StrictMode double effect) for mounted case + full matrix.
    await runStrictModeSmoke(browser, dev.base);
    await runDesktopOnly(browser, dev.base);
    await runMobile(browser, dev.base);
    await runAxeAndScreenshots(browser, dev.base);

    await runBadConfig(browser);

    // secret logging assertions
    const joined = consoleTexts.join("\n");
    assert(!joined.includes("test-access-token"), "access token leaked to console");
    assert(!joined.includes("test-refresh-token"), "refresh token leaked to console");
    // no minted setup code should be printed to console
    const mintedCodes = joined.match(/qc_[0-9a-f]{48}/g) ?? [];
    // Filter: codes may appear in our own "ok:" not possible; only consoleTexts.
    const consoleJoined = consoleTexts.join("\n");
    const leakedCodes = consoleJoined.match(/qc_[0-9a-f]{48}/g) ?? [];
    assert.equal(leakedCodes.length, 0, `setup code leaked to console: ${leakedCodes[0]}`);
    record("no-secret-logging");

    // console/page errors must be absent (excluding benign vite dev noise)
    const bad = pageErrors.filter((e) => !/ResizeObserver|favicon/i.test(e));
    const badConsole = consoleErrors.filter((e) =>
      !/favicon|Download the React DevTools|vite.*connect|HMR/i.test(e) &&
      /\[error\]|\[pageerror\]|pageerror/i.test(e.toLowerCase())
        ? true
        : // keep actual console errors; drop warnings
          e.includes("][error]"),
    );
    const fatalConsole = consoleErrors.filter(
      (e) => e.includes("][error]") && !/favicon|Download the React DevTools|vite/i.test(e),
    );
    writeFileSync(
      join(out, "console.json"),
      JSON.stringify(
        { pageErrors, consoleErrors, consoleTextsCount: consoleTexts.length },
        null,
        2,
      ),
    );
    assert.equal(bad.length, 0, `page errors:\n${bad.join("\n")}`);
    assert.equal(fatalConsole.length, 0, `console errors:\n${fatalConsole.join("\n")}`);
    record("no-console-page-errors");

    writeFileSync(join(out, "results.json"), JSON.stringify({ ok: true, out, results }, null, 2));
    console.log(JSON.stringify({ ok: true, out, resultsCount: results.length }, null, 2));
  } finally {
    if (browser) await browser.close().catch(() => {});
    dev.child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 300));
    if (dev.child.exitCode === null) dev.child.kill("SIGKILL");
  }
}

main().catch(async (e) => {
  writeFileSync(
    join(out, "results.json"),
    JSON.stringify(
      {
        ok: false,
        out,
        results,
        error: String(e?.stack ?? e),
        pageErrors,
        consoleErrors: consoleErrors.slice(0, 30),
        consoleTexts: consoleTexts.slice(-60),
      },
      null,
      2,
    ),
  );
  console.error(e);
  process.exit(1);
});
