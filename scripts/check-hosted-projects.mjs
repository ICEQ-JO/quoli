// Bounded browser acceptance for hosted project onboarding preview (#139).
// Synthetic auth/RPC fixtures only. No real Supabase login/mutation, no private profiles.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const out =
  process.env.QUOLI_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), "quoli-hosted-projects-"));
mkdirSync(out, { recursive: true });

let chromium;
try {
  ({ chromium } = await import(process.env.QUOLI_PLAYWRIGHT_MODULE ?? "playwright-core"));
} catch (e) {
  console.log(
    `SKIP: playwright-core unavailable (${e?.message ?? e}). Set QUOLI_PLAYWRIGHT_MODULE to run.`,
  );
  process.exit(0);
}

const dist = resolve(
  process.env.QUOLI_HOSTED_DIST ?? mkdtempSync(join(tmpdir(), "quoli-hosted-dist-")),
);
const index = join(dist, "app", "index.html");
if (!existsSync(index)) {
  console.log(`Building temp preview dist in ${dist}...`);
  execFileSync("pnpm", ["exec", "vite", "build", "--outDir", dist], {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      VITE_PROJECTS_ENABLED: "1",
      VITE_PROJECT_PACKAGE_URL: "https://example.test/quoli-0.0.0-test.tgz",
      VITE_SUPABASE_URL: "https://xjmuqwertdohaqlljyhw.supabase.co",
      VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    },
  });
}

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
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  executablePath: process.env.QUOLI_CHROME ?? "/usr/bin/google-chrome-stable",
  headless: true,
});
const results = [];
const consoleErrors = [];
try {
  for (const [name, viewport] of [
    ["desktop", { width: 1360, height: 900 }],
    ["mobile", { width: 390, height: 844 }],
  ]) {
    const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
    await context.addInitScript(() => {
      const key = "sb-xjmuqwertdohaqlljyhw-auth-token";
      localStorage.setItem(
        key,
        JSON.stringify({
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
        }),
      );
    });
    const projects = [];
    const sources = [];
    let pending = [];
    let nextP = 1;
    let mintDelayFor = null;
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === new URL(base).origin) return route.continue();
      if (!url.hostname.endsWith("supabase.co"))
        return route.fulfill({ status: 403, body: "blocked external" });
      const path = url.pathname;
      const reply = (status, json) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(json) });
      if (path.includes("/auth/v1/"))
        return reply(200, {
          id: "user-1",
          email: "owner@example.test",
          user: { id: "user-1", email: "owner@example.test" },
          access_token: "test-access-token",
          refresh_token: "test-refresh-token",
          token_type: "bearer",
          expires_in: 3600,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        });
      if (path.includes("/rest/v1/rpc/my_account"))
        return reply(200, { computers: 0, lastUploadAt: null, sessions: 0 });
      if (path.includes("/rest/v1/rpc/link_age")) return reply(200, null);
      if (path.startsWith("/rest/v1/classes")) return reply(200, []);
      if (path.includes("/rest/v1/rpc/project_list")) {
        return reply(
          200,
          projects.map((p) => ({
            ...p,
            source_count: sources.filter((s) => s.project_id === p.project_id).length,
            active_source_count: sources.filter(
              (s) => s.project_id === p.project_id && s.state === "connected",
            ).length,
            last_source_connected_at:
              sources.filter((s) => s.project_id === p.project_id).at(-1)?.created_at ?? null,
          })),
        );
      }
      if (path.includes("/rest/v1/rpc/project_create")) {
        const req = await route.request().postDataJSON();
        const row = {
          project_id: `11111111-1111-4111-8111-${String(nextP++).padStart(12, "0")}`,
          name: req.p_name,
          consent: "full-project-v1",
          created_at: "2026-12-07T12:00:00Z",
        };
        projects.push({ project_id: row.project_id, name: row.name, created_at: row.created_at });
        return reply(200, [row]); // exact real RPC shape
      }
      if (path.includes("/rest/v1/rpc/project_status")) {
        const req = await route.request().postDataJSON();
        const p = projects.find((x) => x.project_id === req.p_project_id);
        if (!p) return reply(404, { message: "missing" });
        return reply(200, {
          project_id: p.project_id,
          name: p.name,
          created_at: p.created_at,
          sources: sources
            .filter((s) => s.project_id === p.project_id)
            .map(({ project_id: _, ...s }) => s),
        });
      }
      if (path.includes("/rest/v1/rpc/project_setup_start")) {
        const req = await route.request().postDataJSON();
        if (mintDelayFor === req.p_project_id) await new Promise((r) => setTimeout(r, 1500));
        const code = {
          code: `qc_${"d".repeat(47)}${pending.length % 10}`,
          expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        };
        pending.push({ project_id: req.p_project_id, code: code.code });
        // simulate source grant exchange for status realism when asked later by test
        return reply(200, code);
      }
      if (path.includes("/rest/v1/rpc/project_setup_cancel")) {
        const req = await route.request().postDataJSON();
        const before = pending.length;
        pending = pending.filter((c) => c.project_id !== req.p_project_id);
        return reply(200, before - pending.length);
      }
      if (path.includes("/rest/v1/rpc/project_source_revoke")) {
        const req = await route.request().postDataJSON();
        const s = sources.find(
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
      return reply(404, { message: "unhandled " + path });
    });

    const page = await context.newPage();
    page.on("pageerror", (e) => consoleErrors.push(`[${name}] ${e}`));
    await page.goto(`${base}/app/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "Projects" }).waitFor({ timeout: 15000 });
    results.push(`${name}:projects-visible`);

    // bad/missing package config message shown (we built with a valid synthetic URL) - check disclosure exists
    await page
      .getByLabel("I understand and want to connect this project to the selected service.")
      .waitFor();
    // create flow: exact RPC shape
    await page.getByLabel("New project name").fill("alpha");
    await page
      .getByLabel("I understand and want to connect this project to the selected service.")
      .check();
    await page.getByRole("button", { name: "Create project" }).click();
    await page.getByRole("button", { name: "alpha" }).waitFor({ timeout: 5000 });
    results.push(`${name}:create-selected`);

    // mint code
    await page.getByRole("button", { name: "Generate setup code" }).click();
    await page.getByText("Setup code").waitFor({ timeout: 5000 });
    await page.getByText("Instruction for your coding agent").waitFor();
    results.push(`${name}:minted`);

    // create second project and do A->B->A stale response test on desktop only
    if (name === "desktop") {
      await page.getByLabel("New project name").fill("beta");
      await page.getByRole("button", { name: "Create project" }).click();
      await page.getByRole("button", { name: "beta" }).waitFor({ timeout: 5000 });
      const alphaId = projects.find((p) => p.name === "alpha").project_id;
      mintDelayFor = alphaId;
      // select alpha and start mint (will be delayed)
      await page.getByRole("button", { name: "alpha" }).click();
      await page.getByRole("button", { name: "Generate setup code" }).click();
      // switch to beta before alpha mint resolves
      await page.getByRole("button", { name: "beta" }).click();
      await page.waitForTimeout(1700);
      // beta must not show alpha's code/instruction
      const hasCode = await page.locator(".class-codebox").count();
      assert.equal(hasCode, 0, "stale mint leaked into other project");
      results.push("desktop:a-b-a-stale-blocked");
      mintDelayFor = null;

      // cancel without in-memory code (beta selected, no code)
      await page.getByRole("button", { name: "Cancel pending codes" }).click();
      await page.waitForTimeout(300);
      results.push("desktop:cancel-without-code");
    }

    await page.screenshot({ path: join(out, `${name}.png`), fullPage: true });
    results.push(`${name}:screenshot`);
    await context.close();
  }
  writeFileSync(join(out, "results.json"), JSON.stringify({ results, consoleErrors }, null, 2));
  console.log(JSON.stringify({ ok: true, out, results, consoleErrors }, null, 2));
} finally {
  await browser.close();
  server.close();
}
