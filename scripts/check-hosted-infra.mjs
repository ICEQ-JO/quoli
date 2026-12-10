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
const SID2 = "55555555-5555-4555-8555-555555555555";
const RID = "33333333-3333-4333-8333-333333333333";
const RID2 = "44444444-4444-4444-8444-444444444444";
const DIG1 = `sha256:${"1".repeat(64)}`;
const DIG2 = `sha256:${"2".repeat(64)}`;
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
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timeout: ${label}`);
}

const files = {
  "docker-compose.yml":
    'services:\n  api:\n    build: ./apps/api\n    ports: ["3000:3000"]\n    depends_on: [db]\n  db:\n    image: postgres:16\n',
  "apps/api/Dockerfile": "FROM node:20\nWORKDIR /app\n",
  ".github/workflows/ci.yml":
    "name: CI\non: [push]\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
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
  const total = Object.values(files).reduce((n, s) => n + Buffer.byteLength(s, "utf8"), 0);
  const count = Object.keys(files).length;
  return {
    revision_id: id,
    revision_digest: digest,
    status: "inventory_ready",
    client_sequence: id === RID2 ? 2 : 1,
    client_recorded_at: "2026-12-08T00:00:00Z",
    received_at: "2026-12-08T00:00:01Z",
    file_count: count,
    admitted_count: count,
    omission_count: 0,
    total_bytes: total,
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
      missingEligibleFiles: opts.missing?.length
        ? opts.missing
        : Object.keys(files).filter((p) => !paths.includes(p)),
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
          {
            source_id: SID2,
            state: "connected",
            created_at: "2026-12-08T00:01:00Z",
            revoked_at: null,
            last_seen_at: "2026-12-08T00:01:00Z",
          },
        ],
      });
    if (path.includes("/rest/v1/rpc/project_context_read_manifest")) {
      const req = await route.request().postDataJSON();
      if (req.p_project_id !== PID) return send(404, { code: "P0002", message: "not found" });
      if (req.p_source_id === SID) return send(200, manifestEnvelope(state.rev ?? revision()));
      if (req.p_source_id === SID2)
        return send(200, { ...manifestEnvelope(revision(RID2, DIG2)), source_id: SID2 });
      return send(404, { code: "P0002", message: "not found" });
    }
    if (path.includes("/rest/v1/rpc/project_context_read_file")) {
      const req = await route.request().postDataJSON();
      if (req.p_path === "missing.yml")
        return send(404, { code: "P0002", message: "file not found" });
      if (!files[req.p_path]) return send(404, { code: "P0002", message: "file not found" });
      const rev = req.p_revision_id === RID2 ? revision(RID2, DIG2) : (state.rev ?? revision());
      const sid = req.p_source_id === SID2 ? SID2 : SID;
      return send(200, { ...fileEnvelope(req.p_path, rev), source_id: sid });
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
  const sourceSelect = page
    .getByRole("region", { name: "Published infrastructure" })
    .getByLabel("Published source");
  await sourceSelect.waitFor({ timeout: 10_000 });
  await sourceSelect.selectOption(SID);
  await page.getByText("Dockerfile").first().waitFor({ timeout: 10_000 });
  return { page, pageErrors };
}

async function selectAndGenerate(page, names) {
  for (const name of names) {
    const box = page.getByRole("checkbox", {
      name: `Select ${name} for infrastructure`,
      exact: true,
    });
    await box.waitFor({ timeout: 10_000 });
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

  // 1) Nonempty services/link/provenance + pipeline node + keyboard + desktop screenshot + axe
  {
    const state = {
      infraCalls: [],
      rev: revision(),
      infraBody: null,
    };
    // fixture includes pipeline + api/db (mixed tiers) and a deploy link
    state.infraBody = {
      services: [
        {
          ports: [],
          metrics: null,
          url: null,
          manual: null,
          id: "gha:ci",
          name: "CI",
          kind: "pipeline",
          platform: "github-actions",
          sourceDir: null,
          basis: "derived",
          evidence: ".github/workflows/ci.yml",
        },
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
      ],
      links: [
        { from: "compose:api", to: "compose:db", kind: "depends_on", basis: "derived" },
        { from: "gha:ci", to: "compose:api", kind: "deploys", basis: "inferred" },
      ],
      source: {
        kind: "project-context-artifact",
        projectId: PID,
        sourceId: SID,
        revisionId: RID,
        revisionDigest: DIG1,
        headCommit: "a".repeat(40),
      },
      coverage: {
        manifestFiles: 4,
        omissions: 0,
        eligibleTextFiles: 4,
        admittedFiles: 3,
        missingEligibleFiles: ["notes.txt"],
        admittedConfigFiles: [
          "docker-compose.yml",
          "apps/api/Dockerfile",
          ".github/workflows/ci.yml",
        ],
        evidenceFiles: ["docker-compose.yml", ".github/workflows/ci.yml"],
        admittedConfigWithoutEvidence: ["apps/api/Dockerfile"],
        notes: [
          "Static config facts only: no Docker runtime inspection, no Git/network/source filesystem reads, no command execution, no live metrics or provider API calls.",
          "Detector reads known config names; most are shallow-scanned (<=3 path segments) while render/Terraform/workflows follow their own detector rules. Unknown or deeper config is not analyzed.",
          "Some services/links are inferred from conventions (for example dependency names or deploy steps) and are not deployment proof.",
        ],
      },
    };
    const context = await newContext(browser, { width: 1280, height: 800 });
    const { page, pageErrors } = await startApp(vite, context, state);
    await selectAndGenerate(page, [
      "docker-compose.yml",
      "apps/api/Dockerfile",
      ".github/workflows/ci.yml",
    ]);
    await page.getByText("Derived infrastructure map").waitFor({ timeout: 10_000 });
    // actual canvas nodes exist (not just list)
    await page.locator('.react-flow__node[data-id="gha:ci"]').waitFor({ timeout: 10_000 });
    await page.locator('.react-flow__node[data-id="compose:api"]').waitFor({ timeout: 10_000 });
    await page.locator('.react-flow__node[data-id="compose:db"]').waitFor({ timeout: 10_000 });
    await page
      .locator('.react-flow__edge[data-id="gha:ci->compose:api:deploys"]')
      .waitFor({ timeout: 10_000 });
    await page
      .locator('.react-flow__edge[data-id="compose:api->compose:db:depends_on"]')
      .waitFor({ timeout: 10_000 });
    await page.getByText("depends_on").first().waitFor({ timeout: 10_000 });
    await page.getByText("Static config facts only.").first().waitFor();
    record("nonempty services + pipeline node + links + provenance");

    // success-state screenshots before error/provenance interactions
    await page.screenshot({ path: join(out, "infra-desktop.png"), fullPage: true });
    const desktopOverflow = await page.evaluate(() => ({
      scroll: document.body.scrollWidth,
      client: document.body.clientWidth,
    }));
    expect(desktopOverflow.scroll <= desktopOverflow.client + 2, "no horizontal overflow desktop");
    const desktopAxe = await scopedAxe(page, 'section[aria-label="Published infrastructure"]');
    expect(
      desktopAxe.filter((v) => v.impact === "serious" || v.impact === "critical").length === 0,
      `axe desktop: ${JSON.stringify(desktopAxe)}`,
    );
    record("desktop success screenshot + overflow + scoped axe clean");

    // keyboard alternative / open config
    const serviceButton = page.getByRole("button", { name: /api\s+api · docker-compose/i }).first();
    await serviceButton.focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Open config file" }).first().click();
    await page.getByRole("heading", { name: "Code" }).waitFor({ timeout: 10_000 });
    await page.getByText("docker-compose.yml").first().waitFor({ timeout: 10_000 });
    await page.goBack();
    await page.waitForTimeout(400);
    if (
      !(await page
        .getByRole("region", { name: "Published infrastructure" })
        .getByText("Derived infrastructure map")
        .isVisible()
        .catch(() => false))
    ) {
      await page.getByRole("button", { name: "Infrastructure" }).first().click();
    }
    // back should return to infra view; regenerate if navigation cleared volatile map state
    if (
      !(await page
        .getByRole("region", { name: "Published infrastructure" })
        .getByText("Derived infrastructure map")
        .isVisible()
        .catch(() => false))
    ) {
      await selectAndGenerate(page, [
        "docker-compose.yml",
        "apps/api/Dockerfile",
        ".github/workflows/ci.yml",
      ]);
    }
    await page
      .getByRole("region", { name: "Published infrastructure" })
      .getByText("Derived infrastructure map")
      .waitFor({ timeout: 10_000 });
    record("keyboard open config to exact stored file and back");

    // source selection sync: Code SID -> SID2, Infrastructure sees SID2; then Infra SID2 -> SID, Code sees SID
    await page.getByRole("button", { name: "Code" }).click();
    const codeRegion = page.getByRole("region", { name: "Published code" });
    await codeRegion.getByLabel("Published source").selectOption(SID2);
    await codeRegion.getByText("Dockerfile").first().waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Infrastructure" }).click();
    const infraRegion = page.getByRole("region", { name: "Published infrastructure" });
    await waitFor(
      async () => (await infraRegion.getByLabel("Published source").inputValue()) === SID2,
      "infra sees SID2 after code change",
    );
    await page.getByRole("button", { name: "Code" }).click();
    await waitFor(
      async () => (await codeRegion.getByLabel("Published source").inputValue()) === SID2,
      "code keeps SID2",
    );
    await page.getByRole("button", { name: "Infrastructure" }).click();
    await infraRegion.getByLabel("Published source").selectOption(SID);
    await infraRegion.getByText("Dockerfile").first().waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Code" }).click();
    await waitFor(
      async () => (await codeRegion.getByLabel("Published source").inputValue()) === SID,
      "code sees SID after infra change",
    );
    record("source selection sync both directions");
    expect(pageErrors.length === 0, `page errors: ${pageErrors.join("\n")}`);
    await context.close();
  }

  // 2) Mobile success state + partial/missing/empty/malformed/auth states
  {
    const state = { infraCalls: [], rev: revision(), missing: null };
    const context = await newContext(browser, { width: 390, height: 800 });
    const { page } = await startApp(vite, context, state);
    await selectAndGenerate(page, [
      "docker-compose.yml",
      "apps/api/Dockerfile",
      ".github/workflows/ci.yml",
    ]);
    await page.getByText("Derived infrastructure map").waitFor({ timeout: 10_000 });
    await page.locator('.react-flow__node[data-id="compose:api"]').waitFor({ timeout: 10_000 });
    // capture successful mobile state before error cases
    await page.screenshot({ path: join(out, "infra-mobile.png"), fullPage: true });
    const mobileOverflow = await page.evaluate(() => ({
      scroll: document.body.scrollWidth,
      client: document.body.clientWidth,
    }));
    expect(mobileOverflow.scroll <= mobileOverflow.client + 2, "no horizontal overflow mobile");
    const mobileAxe = await scopedAxe(page, 'section[aria-label="Published infrastructure"]');
    expect(
      mobileAxe.filter((v) => v.impact === "serious" || v.impact === "critical").length === 0,
      `axe mobile: ${JSON.stringify(mobileAxe)}`,
    );
    record("mobile success screenshot + overflow + scoped axe clean");

    await page.getByText("Missing stored file bodies").waitFor({ timeout: 10_000 });
    await page.getByText("missing file body").first().waitFor();
    record("partial missing coverage shown");

    // no facts
    state.missing = null;
    state.infraBody = null;
    state.infraRaw = null;
    state.infraStatus = null;
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["notes.txt"]);
    await page
      .getByText("No infrastructure facts were detected from the selected admitted config.")
      .waitFor({ timeout: 10_000 });
    record("no-facts state distinct");

    // malformed
    state.infraRaw = "not json";
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.getByText("The infrastructure response was invalid.").waitFor({ timeout: 10_000 });
    record("malformed response handled");

    // auth error (separate evidence)
    state.infraRaw = null;
    state.infraStatus = 401;
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page
      .getByText("Sign in is required, or this project is not available.")
      .waitFor({ timeout: 10_000 });
    record("auth error handled");
    await page.screenshot({ path: join(out, "infra-mobile-error.png"), fullPage: true });
    await context.close();
  }

  // 3) Real A-B-A stale response / delayed preflight / timeout recovery
  {
    const gateA = makeGate();
    const gateB = makeGate();
    const state = { infraCalls: [], rev: revision() };
    const context = await newContext(browser, { width: 1280, height: 800 });
    const { page } = await startApp(vite, context, state);
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.getByText("Derived infrastructure map").waitFor({ timeout: 10_000 });

    state.delayInfra = { gate: gateA, once: true };
    state.infraBody = makeInfra(["docker-compose.yml"], { rev: revision() });
    state.infraBody.services[0].name = "stale-api";
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await waitFor(() => gateA.started > 0, "A started");
    state.delayInfra = { gate: gateB, once: true };
    state.infraBody = makeInfra(["docker-compose.yml", "apps/api/Dockerfile"], { rev: revision() });
    state.infraBody.services[0].name = "fresh-api";
    await page.getByRole("button", { name: "Clear selection" }).click();
    await selectAndGenerate(page, ["docker-compose.yml", "apps/api/Dockerfile"]);
    await waitFor(() => gateB.started > 0, "B started");
    gateA.release();
    await page.waitForTimeout(200);
    gateB.release();
    await page.getByText("fresh-api").first().waitFor({ timeout: 10_000 });
    expect((await page.getByText("stale-api").count()) === 0, "stale A-B-A response not rendered");
    record("A-B-A stale response discarded");

    // delayed getSession preflight: no old request after selection changes
    state.infraBody = null;
    state.delayInfra = null;
    await page.getByRole("button", { name: "Clear selection" }).click();
    await page.evaluate(() => {
      window.__quoliGetSession = () =>
        new Promise((resolve) => {
          window.__releaseGetSession = () =>
            resolve({ data: { session: { access_token: "late-token" } }, error: null });
        });
    });
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.waitForTimeout(200);
    const callsBefore = state.infraCalls.length;
    await page.getByRole("button", { name: "Clear selection" }).click(); // selection change aborts
    await page.evaluate(() => window.__releaseGetSession());
    await page.waitForTimeout(300);
    expect(
      state.infraCalls.length === callsBefore,
      "delayed preflight must not send old request after selection change",
    );
    record("delayed preflight aborted before request");

    // rejecting getSession preflight => generic recoverable error, no unhandled page errors
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    await page.evaluate(() => {
      window.__quoliGetSession = () => Promise.reject(new Error("boom"));
    });
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.getByText("Infrastructure could not be loaded.").waitFor({ timeout: 10_000 });
    expect(
      pageErrors.filter((e) => /Unhandled/i.test(e)).length === 0,
      `unhandled errors: ${pageErrors}`,
    );
    record("preflight rejection shows generic recoverable error");
    await page.evaluate(() => {
      delete window.__quoliGetSession;
    });

    // after-headers stalled body timeout -> retry (real fetch body stalls)
    state.infraBody = null;
    state.delayInfra = null;
    await page.getByRole("button", { name: "Clear selection" }).click();
    await page.clock.install({ time: Date.now() });
    await page.evaluate(() => {
      const original = window.fetch.bind(window);
      let first = true;
      window.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input.url;
        if (first && String(url).includes("/api/project-infra")) {
          first = false;
          return new Response(
            new ReadableStream({
              start() {
                /* never close */
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return original(input, init);
      };
      window.__restoreFetch = () => {
        window.fetch = original;
      };
    });
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await page.clock.fastForward(20_100);
    await page
      .getByText("Infrastructure request timed out. Try again.")
      .waitFor({ timeout: 10_000 });
    await page.evaluate(() => window.__restoreFetch());
    await page.getByRole("button", { name: "Generate infrastructure map" }).click();
    await page.getByText("Derived infrastructure map").waitFor({ timeout: 10_000 });
    record("after-headers body timeout recovery works");
    await context.close();
  }

  // 4) real sign-out and in-session account switch discard delayed response
  {
    const gate = makeGate();
    const state = { infraCalls: [], rev: revision(), delayInfra: { gate, once: true } };
    const context = await newContext(
      browser,
      { width: 1280, height: 800 },
      "user-1",
      "owner@example.test",
    );
    const { page } = await startApp(vite, context, state);
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await waitFor(() => gate.started > 0, "delayed request started");
    await page.getByRole("button", { name: "Sign out" }).click();
    gate.release();
    await page.waitForTimeout(500);
    expect(
      (await page.getByText("Derived infrastructure map").count()) === 0,
      "stale delayed response after sign-out must not render",
    );
    record("real sign-out discards delayed response");
    await context.close();
  }
  {
    const gate = makeGate();
    const state = { infraCalls: [], rev: revision(), delayInfra: { gate, once: true } };
    const context = await newContext(
      browser,
      { width: 1280, height: 800 },
      "user-1",
      "owner@example.test",
    );
    const { page } = await startApp(vite, context, state);
    await selectAndGenerate(page, ["docker-compose.yml"]);
    await waitFor(() => gate.started > 0, "delayed request started before account switch");
    await page.evaluate(() => {
      const next = {
        access_token:
          "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJ1c2VyLTIiLCJlbWFpbCI6Im90aGVyQGV4YW1wbGUudGVzdCIsInJvbGUiOiJhdXRoZW50aWNhdGVkIiwiYXVkIjoiYXV0aGVudGljYXRlZCIsImV4cCI6NDEwMjQ0NDgwMH0.sig",
        refresh_token: "r2",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: 4102444800,
        user: {
          id: "user-2",
          email: "other@example.test",
          aud: "authenticated",
          role: "authenticated",
          app_metadata: {},
          user_metadata: {},
        },
      };
      localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(next));
      const bc = new BroadcastChannel("sb-xjmuqwertdohaqlljyhw-auth-token");
      bc.postMessage({ event: "SIGNED_IN", session: next });
      bc.close();
    });
    gate.release();
    await page.waitForTimeout(600);
    expect(
      (await page.getByText("Derived infrastructure map").count()) === 0,
      "stale delayed response after account switch must not render",
    );
    record("in-session account switch discards delayed response");
    await context.close();
  }

  console.log(`Infra harness checks passed: ${results.length}`);
  console.log(`screenshots: ${out}`);
} finally {
  await browser?.close().catch(() => {});
  await vite.kill().catch(() => {});
}
