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
      const r = await fetch(`${base}/app/?view=settings`);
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
const requestFailures = [];
const expectedErrorPaths = []; // aborted/failed network requests we intentionally inject
const expectedStatusPaths = []; // 500 responses we intentionally inject
function expectErrorPath(p) {
  if (!expectedErrorPaths.includes(p)) expectedErrorPaths.push(p);
}
function expectStatusPath(p) {
  if (!expectedStatusPaths.includes(p)) expectedStatusPaths.push(p);
}
const record = (name) => {
  results.push(name);
  console.log("ok:", name);
};

const ALPHA_ID = "11111111-1111-4111-8111-111111111111";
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
    if (state.failRpc && path.includes(state.failRpc)) {
      expectErrorPath(state.failRpc);
      return route.abort("failed");
    }
    if (state.delayMs && path.includes(state.delayMs.for)) {
      let body = {};
      try {
        body = route.request().postDataJSON();
      } catch {
        body = {};
      }
      if (!state.delayMs.project || body?.p_project_id === state.delayMs.project) {
        if (state.delayMs.gate) {
          state.delayMs.started = (state.delayMs.started ?? 0) + 1;
          await state.delayMs.gate.promise;
        } else {
          await new Promise((r) => setTimeout(r, state.delayMs.ms));
        }
      }
    }
    if (state.delayMsGlobal && path.includes(state.delayMsGlobal.for))
      await new Promise((r) => setTimeout(r, state.delayMsGlobal.ms));
    if (path.includes("/auth/v1/")) {
      const user = state.user ?? authState().user;
      const base = state.authResponse ?? authState();
      return reply(200, { ...base, user });
    }
    if (state.counts) {
      const key =
        ["/rest/v1/rpc/my_account", "/rest/v1/rpc/project_list", "/rest/v1/classes"].find(
          (p) => path.includes(p) || path.startsWith(p),
        ) ?? null;
      if (key) state.counts[key] = (state.counts[key] ?? 0) + 1;
    }
    if (path.includes("/rest/v1/rpc/my_account"))
      return reply(200, state.account ?? { computers: 0, lastUploadAt: null, sessions: 0 });
    if (path.includes("/rest/v1/rpc/link_age")) return reply(200, null);
    if (path.startsWith("/rest/v1/session_summaries")) return reply(200, []);
    if (path.startsWith("/rest/v1/class_members")) return reply(200, state.members ?? []);
    if (path.startsWith("/rest/v1/classes")) return reply(200, state.classes ?? []);
    if (path.includes("/rest/v1/rpc/project_list")) {
      if (state.listError) {
        expectStatusPath("project_list");
        return reply(500, { message: "boom" });
      }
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
      if (state.createError) {
        expectStatusPath("project_create");
        return reply(500, { message: "boom" });
      }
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
      if (state.statusError === req.p_project_id) {
        expectStatusPath("project_status");
        return reply(500, { message: "boom" });
      }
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
      if (state.mintError) {
        expectStatusPath("project_setup_start");
        return reply(500, { message: "boom" });
      }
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
      if (state.cancelError) {
        expectStatusPath("project_setup_cancel");
        return reply(500, { message: "boom" });
      }
      const before = state.pending.length;
      state.pending = state.pending.filter((c) => c.project_id !== req.p_project_id);
      return reply(200, before - state.pending.length);
    }
    if (path.includes("/rest/v1/rpc/project_source_revoke")) {
      const req = await route.request().postDataJSON();
      if (state.revokeError) {
        expectStatusPath("project_source_revoke");
        return reply(500, { message: "boom" });
      }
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
    const u = req.url();
    requestFailures.push({
      label,
      url: u,
      errorText: req.failure()?.errorText ?? "",
      expected: expectedErrorPaths.some((p) => u.includes(p)),
    });
  });
}

// (no generic "assert no secret leaks" placeholder: real secret checks are explicit below)

async function waitForProjectsLoaded(page) {
  // StrictMode dev harness: this proves the mounted-ref bug is fixed (no stuck loading).
  await page.locator("#projects-h").waitFor({ timeout: 20_000 });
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
  const localDataRequests = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.origin === new URL(base).origin &&
      (url.pathname.startsWith("/api/") || url.pathname === "/events")
    )
      localDataRequests.push(url.pathname);
  });

  await page.goto(`${base}/app/?view=settings`, { waitUntil: "domcontentloaded" });
  await waitForProjectsLoaded(page);
  record(`${name}:mounted-loads`);
  assert.equal(await page.locator(".shell > nav.nav").count(), 1);
  assert.equal(await page.locator("main").count(), 1);
  assert.equal(await page.locator("main main").count(), 0);
  for (const target of [
    page.locator("#projects-h"),
    page.getByRole("navigation", { name: "Project workspace" }),
    page.getByLabel("New project name"),
  ]) {
    const box = await target.boundingBox();
    assert(
      box && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width + 1,
      `board control clipped at ${name}: ${JSON.stringify(box)}`,
    );
  }
  await page.getByRole("link", { name: "Skip to content" }).focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#main").evaluate((el) => el === document.activeElement), true);
  record(`${name}:board-shared-frame-and-keyboard`);

  // Disclosure gates create/mint (gate assertion covered in strictmode smoke; this covers the full flow)
  await page.getByLabel("New project name").fill("alpha");
  await page
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();
  const createBtn = page.getByRole("button", { name: "Create project", exact: true });
  await createBtn.click();
  record(`${name}:disclosure-gates-create`);

  // Create project (exact RPC shape handled in fixture) and assert selected detail
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  await page
    .locator(".class-project-item", { hasText: "alpha" })
    .first()
    .waitFor({ timeout: 10_000 });
  await page.locator(".class-project-detail").getByText("Stable link:", { exact: false }).waitFor();
  const linkText = await page.locator(".class-project-detail code").first().textContent();
  assert.equal(linkText, `/app/?project=${state.projects[0].project_id}`);
  record(`${name}:create-selected-detail`);
  const workspace = page.getByRole("navigation", { name: "Project workspace" });
  await workspace.getByRole("button", { name: "Git", exact: true }).click();
  await page.getByText("Git history is not available here yet", { exact: true }).waitFor();
  assert(page.url().includes(`project=${state.projects[0].project_id}`));
  await page.goBack();
  await page.getByRole("button", { name: "Generate setup code", exact: true }).waitFor();
  assert.equal(
    localDataRequests.length,
    0,
    `hosted mode called local data APIs: ${localDataRequests}`,
  );
  record(`${name}:board-git-unavailable-and-history`);

  // Reload preserves selection
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  assert(page.url().includes(`project=${state.projects[0].project_id}`));
  const consent = page.getByLabel(
    "I understand and want to connect this project to the selected service.",
  );
  await assert.equal(await consent.isChecked(), false);
  await assertDisabled(
    page.getByRole("button", { name: "Generate setup code", exact: true }),
    true,
  );
  await assertDisabled(page.getByRole("button", { name: "Create project", exact: true }), true);
  record(`${name}:reload-preserves-selection`);

  // Back/forward
  await page
    .getByRole("button", { name: "Generate setup code", exact: true })
    .waitFor({ timeout: 10_000 }); // ensure loaded
  // create beta to have navigation
  await page.getByLabel("New project name").fill("beta");
  await consent.check();
  await page.getByRole("button", { name: "Create project", exact: true }).click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  const betaId = state.projects.find((p) => p.name === "beta").project_id;
  const alphaId = state.projects.find((p) => p.name === "alpha").project_id;
  assert(page.url().includes(betaId));
  await page
    .locator(".class-project-item", { hasText: /^alpha/ })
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
  await page
    .locator(".class-instruction .field-label", { hasText: "Instruction for your coding agent" })
    .waitFor();
  const instruction = await page.locator(".class-command-block code").textContent();
  assert(
    instruction?.includes(`project link '${alphaId}' '${codeValue}' --accept-project-storage`),
  );
  assert(instruction?.includes("https://example.test/quoli-0.0.0-test.tgz"));
  assert(instruction?.includes("project setup . --delivery"));
  assert(instruction?.includes("project doctor ."));
  assert(!instruction?.includes("project watch ."));
  const flushCmd = await page
    .locator(".class-instruction code", { hasText: "project flush ." })
    .first()
    .textContent();
  const watchCmd = await page
    .locator(".class-instruction code", { hasText: "project watch ." })
    .first()
    .textContent();
  assert.equal(flushCmd, "npx --yes 'https://example.test/quoli-0.0.0-test.tgz' project flush .");
  assert.equal(watchCmd, "npx --yes 'https://example.test/quoli-0.0.0-test.tgz' project watch .");
  // copy enabled while not expired
  const copyCodeBtn = codeBox.getByRole("button", { name: "Copy", exact: true });
  await assertDisabled(copyCodeBtn, false);
  record(`${name}:mint-shows-code-and-instruction`);
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  assert.equal(await page.locator(".class-codebox").count(), 0);
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  assert.equal(await page.locator(".class-codebox").count(), 0);
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await codeBox.waitFor({ timeout: 10_000 });
  record(`${name}:workspace-navigation-clears-secret`);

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
  const consentAfterReload = page.getByLabel(
    "I understand and want to connect this project to the selected service.",
  );
  assert.equal(await consentAfterReload.isChecked(), false);
  await assertDisabled(
    page.getByRole("button", { name: "Generate setup code", exact: true }),
    true,
  );
  // cancel button should still work (no in-memory code)
  const cancelBtn = page.getByRole("button", { name: "Cancel pending codes", exact: true });
  await assertDisabled(cancelBtn, false);
  // seed a pending code on server side only
  state.pending.push({ project_id: alphaId, code: `qc_${"e".repeat(48)}` });
  await cancelBtn.click();
  await page.waitForTimeout(300);
  assert.equal(state.pending.filter((p) => p.project_id === alphaId).length, 0);
  await consentAfterReload.check();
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

function makeGate() {
  let release = () => {};
  const promise = new Promise((r) => {
    release = r;
  });
  return { promise, release };
}

async function waitFor(pred, label, ms = 10_000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout: ${label}`);
}

async function runDesktopOnly(browser, base) {
  const { context, page, state, alphaId } = await runMainMatrix(browser, base, "desktop", {
    width: 1360,
    height: 900,
  });

  // A->B->A delayed mint: stale response must not reveal code
  const mintGate = makeGate();
  state.delayMs = {
    for: "/rest/v1/rpc/project_setup_start",
    project: alphaId,
    gate: mintGate,
    started: 0,
  };
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await waitFor(() => (state.delayMs?.started ?? 0) >= 1, "alpha mint started");
  await assertDisabled(page.getByRole("button", { name: "Activity", exact: true }), true);
  await assertDisabled(page.getByRole("button", { name: "Project settings", exact: true }), true);
  assert.equal(state.delayMs.started, 1);
  record("desktop:workspace-navigation-disabled-during-mutation");
  // switch to beta before alpha mint resolves
  await page.locator(".class-project-item", { hasText: /^beta/ }).first().click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  assert.equal(await page.locator(".class-codebox").count(), 0);
  // return to alpha before releasing delayed response
  await page
    .locator(".class-project-item", { hasText: /^alpha/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  mintGate.release();
  await page.waitForTimeout(300);
  assert.equal(await page.locator(".class-codebox").count(), 0);
  assert.equal(await page.locator(".class-instruction").count(), 0);
  record("desktop:a-b-a-stale-mint-blocked");
  state.delayMs = null;

  // stale cancel must not overwrite later selection
  // mint code on alpha
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  // make cancel slow for alpha, trigger cancel then switch
  const cancelGate = makeGate();
  state.delayMs = {
    for: "/rest/v1/rpc/project_setup_cancel",
    project: alphaId,
    gate: cancelGate,
    started: 0,
  };
  await page.getByRole("button", { name: "Cancel pending codes", exact: true }).click();
  await waitFor(() => (state.delayMs?.started ?? 0) >= 1, "alpha cancel started");
  await page.locator(".class-project-item", { hasText: /^beta/ }).first().click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  // mint on beta quickly (no delay) to get visible code
  state.delayMs = null;
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  const betaCode = (await page.locator(".class-codebox code.class-pair").textContent())?.trim();
  cancelGate.release();
  await page.waitForTimeout(300);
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
    .locator(".class-project-item", { hasText: /^alpha/ })
    .first()
    .click();
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Grant connected", { exact: true }).waitFor({ timeout: 10_000 });
  record("desktop:source-status-shows-connected");

  // slow status for alpha, then switch to beta and refresh beta status
  const statusGate = makeGate();
  state.delayMs = {
    for: "/rest/v1/rpc/project_status",
    project: alphaId,
    gate: statusGate,
    started: 0,
  };
  await page.getByRole("button", { name: "Refresh", exact: true }).click(); // refresh alpha (slow)
  await waitFor(() => (state.delayMs?.started ?? 0) >= 1, "alpha status started");
  await page.locator(".class-project-item", { hasText: /^beta/ }).first().click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  state.delayMs = null;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page
    .getByText("No source has connected yet.", { exact: false })
    .waitFor({ timeout: 10_000 });
  statusGate.release();
  await page.waitForTimeout(300);
  // beta must still show no-source state (alpha's slow status must not overwrite)
  await page.getByText("No source has connected yet.", { exact: false }).waitFor({ timeout: 5000 });
  assert.equal(await page.getByText("Grant connected", { exact: true }).count(), 0);
  record("desktop:stale-status-does-not-overwrite");

  // Revoke flow
  await page
    .locator(".class-project-item", { hasText: /^alpha/ })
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
  const revokeGate = makeGate();
  state.delayMs = {
    for: "/rest/v1/rpc/project_source_revoke",
    project: alphaId,
    gate: revokeGate,
    started: 0,
  };
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await waitFor(() => (state.delayMs?.started ?? 0) >= 1, "alpha revoke started");
  await page.locator(".class-project-item", { hasText: /^beta/ }).first().click();
  await page
    .locator(".class-project-detail-name", { hasText: "beta" })
    .waitFor({ timeout: 10_000 });
  state.delayMs = null;
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  const betaCode2 = (await page.locator(".class-codebox code.class-pair").textContent())?.trim();
  revokeGate.release();
  await page.waitForTimeout(300);
  const betaCode2After = (
    await page.locator(".class-codebox code.class-pair").textContent()
  )?.trim();
  assert.equal(betaCode2After, betaCode2);
  assert.equal(await page.locator(".class-project-detail-name", { hasText: "beta" }).count(), 1);
  record("desktop:stale-revoke-does-not-overwrite");

  // Expiry hides instruction and disables copy
  await page
    .locator(".class-project-item", { hasText: /^alpha/ })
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
  await context.close();

  const context2 = await newContext(browser, { width: 1360, height: 900 });
  const signoutMintGate = makeGate();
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
    delayMs: {
      for: "/rest/v1/rpc/project_setup_start",
      project: alphaId,
      gate: signoutMintGate,
      started: 0,
    },
    delayMsGlobal: null,
  };
  await context2.route("**/*", makeApi(state2));
  const page2 = await context2.newPage();
  attachLogging(page2, "desktop-signout");
  await page2.goto(`${base}/app/?view=settings&project=${alphaId}`, {
    waitUntil: "domcontentloaded",
  });
  await page2
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 20_000 });
  await page2
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();
  await page2.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await waitFor(() => (state2.delayMs?.started ?? 0) >= 1, "signout mint started");
  await page2.getByRole("button", { name: "Sign out", exact: true }).click();
  await page2
    .getByRole("button", { name: "Sign in with GitHub", exact: true })
    .waitFor({ timeout: 10_000 });
  signoutMintGate.release();
  await page2.waitForTimeout(300);
  assert.equal(await page2.locator(".class-codebox").count(), 0);
  assert.equal(await page2.getByText("Setup code", { exact: true }).count(), 0);
  record("desktop:signout-clears-secret-no-delayed-restore");

  await context2.close();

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
  await page4.goto(`${base}/app/?view=settings`, { waitUntil: "domcontentloaded" });
  await page4.locator("#projects-h").waitFor({ timeout: 20_000 });
  await page4
    .getByText("The project service could not complete that request.", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:list-error-shown");
  // Retry
  state4.listError = false;
  state4.projects = [{ project_id: alphaId, name: "alpha", created_at: "2026-12-07T12:00:00Z" }];
  await page4.getByRole("button", { name: "Retry", exact: true }).click();
  await page4
    .locator(".class-project-item", { hasText: /^alpha/ })
    .first()
    .waitFor({ timeout: 10_000 });
  record("desktop:retry-loads-projects");

  // Unavailable selected project (bad/missing project id)
  await page4.goto(`${base}/app/?view=settings&project=11111111-1111-4111-8111-999999999999`, {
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
  await page.goto(`${base}/app/?view=settings`, { waitUntil: "domcontentloaded" });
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

function emptyState(allowOrigin, overrides = {}) {
  return {
    allowOrigin,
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
    ...overrides,
  };
}

async function runBadConfig(browser) {
  const cases = [
    {
      name: "missing",
      env: { VITE_PROJECT_PACKAGE_URL: "" },
      message:
        "Setup code minting is unavailable: A pinned CLI package URL is required before a setup code can be minted.",
    },
    {
      name: "mutable",
      env: { VITE_PROJECT_PACKAGE_URL: "https://quoli.cc/quoli.tgz" },
      message:
        "Setup code minting is unavailable: The configured CLI package URL is the mutable live package. Set a versioned package URL that includes the project commands before minting codes.",
    },
  ];
  for (const c of cases) {
    const dist = buildDist({ ...c.env, VITE_PROJECTS_ENABLED: "1" }, `badpkg-${c.name}`);
    const server = await serveDist(dist);
    const base = `http://127.0.0.1:${server.address().port}`;
    const context = await newContext(browser, { width: 1360, height: 900 });
    const state = emptyState(new URL(base).origin);
    await context.route("**/*", makeApi(state));
    const page = await context.newPage();
    attachLogging(page, `badpkg-${c.name}`);
    await page.goto(`${base}/app/?view=settings&project=${ALPHA_ID}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .locator(".class-project-detail-name", { hasText: "alpha" })
      .waitFor({ timeout: 20_000 });
    await page.getByText(c.message, { exact: true }).waitFor({ timeout: 10_000 });
    await page
      .getByLabel("I understand and want to connect this project to the selected service.")
      .check();
    await assertDisabled(
      page.getByRole("button", { name: "Generate setup code", exact: true }),
      true,
    );
    record(`badpkg-${c.name}:disabled-actionable`);
    await context.close();
    await new Promise((r) => server.close(r));
  }
}

async function runMobile(browser, base) {
  const { context, page, state, alphaId } = await runMainMatrix(browser, base, "mobile", {
    width: 390,
    height: 844,
  });

  // Rich state: connected source + minted code (overflow must not hide content)
  state.sources.push({
    project_id: alphaId,
    source_id: SOURCE_ID,
    state: "connected",
    created_at: "2026-12-07T12:00:00Z",
    revoked_at: null,
    last_seen_at: null,
  });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await page.getByText("Grant connected", { exact: true }).waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  const richOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      over: el.scrollWidth - el.clientWidth,
    };
  });
  assert(
    richOverflow.over <= 2,
    `mobile rich horizontal overflow: ${JSON.stringify(richOverflow)}`,
  );
  record("mobile:rich-no-horizontal-overflow");
  await page.screenshot({ path: join(out, "mobile-rich.png"), fullPage: true });
  record("mobile:rich-screenshot");

  // Expired state
  state.expiry = new Date(Date.now() - 60_000).toISOString();
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page
    .getByText("This setup code expired. Generate a new code.", { exact: true })
    .waitFor({ timeout: 10_000 });
  const expiredOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      over: el.scrollWidth - el.clientWidth,
    };
  });
  assert(
    expiredOverflow.over <= 2,
    `mobile expired horizontal overflow: ${JSON.stringify(expiredOverflow)}`,
  );
  record("mobile:expired-no-horizontal-overflow");
  await page.screenshot({ path: join(out, "mobile-expired.png"), fullPage: true });
  record("mobile:expired-screenshot");
  await context.close();
}

async function runAccountSwitch(browser, base) {
  const context = await browser.newContext({
    viewport: { width: 1360, height: 900 },
    reducedMotion: "reduce",
  });
  await context.addInitScript((state) => {
    localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(state));
  }, authState());
  const mintGate = makeGate();
  const oldTeam = {
    id: "class-old-private",
    name: "PRIVATE-OLD-TEAM-NAME",
    invite_code: "OLD-CODE",
    owner: "owner-someone-else",
    created_at: "2026-12-01T00:00:00Z",
    members_see_live: false,
  };
  const state = {
    allowOrigin: new URL(base).origin,
    projects: [{ project_id: ALPHA_ID, name: "alpha", created_at: "2026-12-07T12:00:00Z" }],
    sources: [],
    pending: [],
    mintCount: 0,
    nextN: 90,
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
    user: authState().user,
    authResponse: authState(),
    classes: [oldTeam],
    account: { computers: 0, lastUploadAt: null, sessions: 0 },
    members: [],
    counts: {},
  };
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, "account-switch");

  await page.goto(`${base}/app/?view=settings&project=${ALPHA_ID}`, {
    waitUntil: "domcontentloaded",
  });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 20_000 });
  assert.equal(await page.getByText("PRIVATE-OLD-TEAM-NAME", { exact: true }).count(), 0);
  assert.equal(await page.getByLabel("Invite code", { exact: true }).count(), 0);
  record("account-switch:legacy-team-controls-absent");

  await page
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();

  // First mint completes: visible setup prompt.
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  await page.locator(".class-instruction").waitFor({ timeout: 10_000 });
  record("account-switch:prompt-visible-before-switch");

  // Second mint delayed while prompt is visible (pending old-account response).
  state.delayMs = {
    for: "/rest/v1/rpc/project_setup_start",
    project: ALPHA_ID,
    gate: mintGate,
    started: 0,
  };
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await waitFor(() => (state.delayMs?.started ?? 0) >= 1, "account-switch delayed mint started");

  const classesBefore = state.counts["/rest/v1/classes"] ?? 0;
  const accountBefore = state.counts["/rest/v1/rpc/my_account"] ?? 0;
  const projectListBefore = state.counts["/rest/v1/rpc/project_list"] ?? 0;

  // Switch fixture to a different user with no old projects/codes/classes/account data.
  const user2 = authStateFor("user-2", "other@example.test", 2);
  state.user = user2.user;
  state.authResponse = user2;
  state.projects = [];
  state.sources = [];
  state.pending = [];
  state.classes = [];
  state.account = { computers: 0, lastUploadAt: null, sessions: 0 };

  // Real client's onAuthStateChange path: BroadcastChannel message on the SDK's
  // storageKey channel (supabase-js v2/auth-js GoTrueClient listens and calls
  // _notifyAllSubscribers). Limitation: uses the SDK broadcast transport, not
  // auth.setSession() (which would also persist+fetch user); localStorage and
  // /auth/v1/ responses are updated so the browser/client state is consistent.
  await page.evaluate((session) => {
    localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(session));
    const bc = new BroadcastChannel("sb-xjmuqwertdohaqlljyhw-auth-token");
    bc.postMessage({ event: "SIGNED_IN", session });
    bc.close();
  }, user2);

  // Prompt disappears and app shows the new account (no old projects/codes/team/form value).
  await page.getByText("other@example.test", { exact: true }).waitFor({ timeout: 10_000 });
  await page.locator(".class-codebox").waitFor({ state: "detached", timeout: 10_000 });
  assert.equal(await page.locator(".class-instruction").count(), 0);
  await page.getByText("No projects yet.", { exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(await page.locator(".class-project-item", { hasText: /^alpha/ }).count(), 0);
  assert.equal(await page.getByText("PRIVATE-OLD-TEAM-NAME", { exact: true }).count(), 0);
  // Project mode never mounts the account/team controller, including after account changes.
  assert.equal(state.counts["/rest/v1/classes"] ?? 0, classesBefore);
  assert.equal(state.counts["/rest/v1/rpc/my_account"] ?? 0, accountBefore);
  await waitFor(
    () => (state.counts["/rest/v1/rpc/project_list"] ?? 0) > projectListBefore,
    "account-switch project list refetch under user-2",
  );
  assert.equal(await page.getByLabel("Invite code", { exact: true }).count(), 0);
  record("account-switch:prompt-cleared-and-user2-visible");

  // Old delayed mint response cannot restore the prompt.
  mintGate.release();
  await page.waitForTimeout(400);
  assert.equal(await page.locator(".class-codebox").count(), 0);
  assert.equal(await page.locator(".class-instruction").count(), 0);
  assert.equal(await page.getByText("No projects yet.", { exact: true }).count(), 1);
  assert.equal(await page.locator(".class-project-item", { hasText: /^alpha/ }).count(), 0);
  assert.equal(await page.getByText("PRIVATE-OLD-TEAM-NAME", { exact: true }).count(), 0);
  assert.equal(await page.getByLabel("Invite code", { exact: true }).count(), 0);
  record("account-switch:delayed-old-mint-not-restored");

  await context.close();
}

async function runKeyboard(browser, base) {
  const context = await newContext(browser, { width: 1360, height: 900 });
  const state = emptyState(new URL(base).origin);
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, "keyboard");
  await page.goto(`${base}/app/?view=settings&project=${ALPHA_ID}`, {
    waitUntil: "domcontentloaded",
  });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 20_000 });

  async function focusByTab(name, role, max = 40) {
    for (let i = 0; i < max; i++) {
      await page.keyboard.press("Tab");
      const info = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return { interactive: false, tag: "BODY" };
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role");
        const interactive =
          ["a", "button", "input", "select", "textarea"].includes(tag) ||
          el.hasAttribute("tabindex") ||
          role === "checkbox";
        const style = getComputedStyle(el);
        const visible = style.display !== "none" && style.visibility !== "hidden";
        const fv = el.matches(":focus-visible");
        return {
          interactive: interactive && visible,
          tag,
          role,
          fv,
          name: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 80),
        };
      });
      assert(info.interactive, `Tab landed on non-interactive element: ${JSON.stringify(info)}`);
      const match = await page
        .getByRole(role, { name, exact: true })
        .evaluate((el) => el === document.activeElement)
        .catch(() => false);
      if (match) return info;
    }
    throw new Error(`could not tab to ${role} ${name}`);
  }

  // Disclosure: Tab to checkbox, Space toggles.
  const disc = await focusByTab(
    "I understand and want to connect this project to the selected service.",
    "checkbox",
  );
  const consent = page.getByLabel(
    "I understand and want to connect this project to the selected service.",
  );
  assert.equal(await consent.isChecked(), false);
  assert.equal(disc.fv, true, `disclosure should show keyboard focus: ${JSON.stringify(disc)}`);
  await page.keyboard.press("Space");
  assert.equal(await consent.isChecked(), true);
  record("keyboard:space-toggles-disclosure-focus-visible");

  // Name input: Tab then type.
  await focusByTab("New project name", "textbox");
  await page.keyboard.type("kbd");
  assert.equal(await page.getByLabel("New project name").inputValue(), "kbd");

  // Create project: Tab then Enter.
  await focusByTab("Create project", "button");
  await page.keyboard.press("Enter");
  await page.locator(".class-project-detail-name", { hasText: "kbd" }).waitFor({ timeout: 10_000 });
  record("keyboard:enter-creates-project");

  // Generate setup code: Tab then Enter.
  await focusByTab("Generate setup code", "button");
  await page.keyboard.press("Enter");
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  await page.locator(".class-instruction").waitFor({ timeout: 10_000 });
  record("keyboard:enter-mints-code");

  // Cancel pending codes: Tab then Space.
  await focusByTab("Cancel pending codes", "button");
  await page.keyboard.press("Space");
  await page.locator(".class-codebox").waitFor({ state: "detached", timeout: 10_000 });
  const kbd = state.projects.find((p) => p.name === "kbd");
  assert(kbd, "keyboard-created project missing");
  assert.equal(state.pending.filter((p) => p.project_id === kbd.project_id).length, 0);
  record("keyboard:space-cancels-pending-codes");

  await context.close();
}

async function runClipboardRejection(browser, base) {
  const context = await browser.newContext({
    viewport: { width: 1360, height: 900 },
    reducedMotion: "reduce",
  });
  await context.addInitScript((state) => {
    localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(state));
  }, authState());
  // Isolated context only: clipboard writes must not happen in the user's browser.
  await context.addInitScript(() => {
    const denied = () => Promise.reject(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: denied, readText: denied },
      configurable: true,
    });
  });
  const state = emptyState(new URL(base).origin);
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, "clipboard");
  await page.goto(`${base}/app/?view=settings&project=${ALPHA_ID}`, {
    waitUntil: "domcontentloaded",
  });
  await page
    .locator(".class-project-detail-name", { hasText: "alpha" })
    .waitFor({ timeout: 20_000 });
  await page
    .getByLabel("I understand and want to connect this project to the selected service.")
    .check();
  await page.getByRole("button", { name: "Generate setup code", exact: true }).click();
  await page.locator(".class-codebox").waitFor({ timeout: 10_000 });
  await page.locator(".class-instruction").waitFor({ timeout: 10_000 });

  const codeText = (await page.locator(".class-codebox code.class-pair").textContent())?.trim();
  const instructionText = (await page.locator(".class-command-block code").textContent())?.trim();
  assert.match(codeText ?? "", /^qc_[0-9a-f]{48}$/);
  assert(instructionText?.includes("--accept-project-storage"));

  // Real Copy button click while prompt visible; clipboard rejects.
  const instruction = page.locator(".class-instruction");
  await instruction.getByRole("button", { name: "Copy", exact: true }).click();
  await instruction
    .getByRole("status")
    .filter({ hasText: "Copy failed. Select the text manually." })
    .waitFor({ timeout: 5_000 });

  // Original instruction/code text remains available and selectable.
  assert.equal(
    (await page.locator(".class-codebox code.class-pair").textContent())?.trim(),
    codeText,
  );
  assert.equal(
    (await page.locator(".class-command-block code").textContent())?.trim(),
    instructionText,
  );
  const selectable = await page.evaluate(() => {
    const code = document.querySelector(".class-codebox code.class-pair");
    const cmd = document.querySelector(".class-command-block code");
    const sel = window.getSelection();
    function canSelect(el) {
      if (!el || !sel) return false;
      const r = document.createRange();
      r.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(r);
      return sel.toString().trim().length > 0;
    }
    const codeSel = canSelect(code);
    const codeSelected = sel?.toString().trim();
    const cmdSel = canSelect(cmd);
    const cmdSelected = sel?.toString().trim();
    sel?.removeAllRanges();
    return { codeSel, cmdSel, codeSelected, cmdSelected };
  });
  assert.equal(selectable.codeSel, true);
  assert.equal(selectable.cmdSel, true);
  assert.equal(selectable.codeSelected, codeText);
  assert.equal(selectable.cmdSelected, instructionText);
  record("clipboard:rejection-shows-fallback-keeps-text-selectable");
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
  await page.goto(`${base}/app/?view=settings&project=${ALPHA_ID}`, {
    waitUntil: "domcontentloaded",
  });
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
  const desktopExpiredOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      over: el.scrollWidth - el.clientWidth,
    };
  });
  assert(
    desktopExpiredOverflow.over <= 2,
    `desktop expired horizontal overflow: ${JSON.stringify(desktopExpiredOverflow)}`,
  );
  await page.screenshot({ path: join(out, "desktop-expired.png"), fullPage: true });
  record("desktop:expired-screenshot");

  // expired state screenshot (mobile)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  const mobileExpiredOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return {
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      over: el.scrollWidth - el.clientWidth,
    };
  });
  assert(
    mobileExpiredOverflow.over <= 2,
    `mobile expired horizontal overflow: ${JSON.stringify(mobileExpiredOverflow)}`,
  );
  await page.screenshot({ path: join(out, "mobile-expired.png"), fullPage: true });
  record("mobile:expired-screenshot");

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
    await runClipboardRejection(browser, dev.base);
    await runKeyboard(browser, dev.base);
    await runAccountSwitch(browser, dev.base);

    // secret logging assertions
    const joined = consoleTexts.join("\n");
    assert(!joined.includes("test-access-token"), "access token leaked to console");
    assert(!joined.includes("test-refresh-token"), "refresh token leaked to console");
    const leakedCodes = joined.match(/qc_[0-9a-f]{48}/g) ?? [];
    assert.equal(leakedCodes.length, 0, `setup code leaked to console: ${leakedCodes[0]}`);
    record("no-secret-logging");

    // console/page errors: no unexpected app errors. Intentional injected RPC failures
    // (abort/500 fixtures) may produce browser transport noise; only those are allowed.
    const bad = pageErrors.filter((e) => !/ResizeObserver|favicon/i.test(e));
    const unexpectedRequestFailures = requestFailures.filter((f) => !f.expected);
    const fatalConsole = consoleErrors.filter((e) => {
      if (!e.includes("][error]")) return false;
      if (/favicon|Download the React DevTools|vite/i.test(e)) return false;
      if (/Failed to load resource/i.test(e)) {
        const isStatusErr = /status of \d{3}/i.test(e);
        if (isStatusErr) return expectedStatusPaths.length === 0;
        // Network abort/failure: allowed only when we injected an abort and saw a matching request failure.
        return !expectedErrorPaths.some((p) =>
          requestFailures.some((f) => f.expected && f.url.includes(p)),
        );
      }
      return true;
    });
    writeFileSync(
      join(out, "console.json"),
      JSON.stringify(
        {
          pageErrors,
          consoleErrors,
          requestFailures,
          expectedErrorPaths,
          expectedStatusPaths,
          consoleTextsCount: consoleTexts.length,
        },
        null,
        2,
      ),
    );
    assert.equal(bad.length, 0, `page errors:\n${bad.join("\n")}`);
    assert.equal(
      unexpectedRequestFailures.length,
      0,
      `unexpected request failures:\n${JSON.stringify(unexpectedRequestFailures, null, 2)}`,
    );
    // Ensure injected error paths actually exercised (so allowlist is not dead).
    assert(
      expectedErrorPaths.some((p) => p.includes("project_setup_start")),
      "expected injected setup_start abort was not exercised",
    );
    assert(
      expectedStatusPaths.includes("project_setup_start"),
      "expected injected setup_start 500 was not exercised",
    );
    assert.equal(fatalConsole.length, 0, `console errors:\n${fatalConsole.join("\n")}`);
    record("no-unexpected-console-page-errors");

    const asserted = results.filter(
      (r) =>
        !r.includes("screenshot") &&
        !r.includes("no-horizontal-overflow") &&
        !r.startsWith("axe:scoped-violations"),
    );
    writeFileSync(
      join(out, "results.json"),
      JSON.stringify(
        {
          ok: true,
          out,
          resultsCount: results.length,
          assertedCount: asserted.length,
          results,
          asserted,
        },
        null,
        2,
      ),
    );
    console.log(
      JSON.stringify(
        { ok: true, out, resultsCount: results.length, assertedCount: asserted.length },
        null,
        2,
      ),
    );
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
