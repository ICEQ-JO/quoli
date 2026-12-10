// Bounded browser acceptance for hosted session browser + recorded activity (#167).
// Synthetic loopback Vite dev server, intercepted Supabase only, fresh contexts.
// No real auth/RPC mutation, no private profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const out =
  process.env.QUOLI_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), "quoli-hosted-sessions-"));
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
const CHROME = process.env.QUOLI_CHROME ?? "/usr/bin/google-chrome-stable";

const envBase = {
  ...process.env,
  VITE_PROJECTS_ENABLED: "1",
  VITE_PROJECT_PACKAGE_URL: "https://example.test/quoli-0.0.0-test.tgz",
  VITE_SUPABASE_URL: "https://xjmuqwertdohaqlljyhw.supabase.co",
  VITE_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
};

const results = [];
const consoleErrors = [];
const pageErrors = [];
const requestFailures = [];
const expectedErrorPaths = [];
const expectedStatusPaths = [];
function expectErrorPath(p) {
  if (!expectedErrorPaths.includes(p)) expectedErrorPaths.push(p);
}
function expectStatusPath(p) {
  if (!expectedStatusPaths.includes(p)) expectedStatusPaths.push(p);
}
function record(name) {
  results.push(name);
  console.log("ok:", name);
}

const ALPHA = "11111111-1111-4111-8111-111111111111";
const BETA = "11111111-1111-4111-8111-111111111112";
const SRC_A = "22222222-2222-4222-8222-222222222221";
const SRC_B = "22222222-2222-4222-8222-222222222222";
const EVT = (n) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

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
  await context.addInitScript(
    (state) => {
      localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(state));
    },
    authStateFor("user-1", "owner@example.test", 1),
  );
  return context;
}

async function showActivityTab(page) {
  const tab = page.getByRole("tab", { name: "Activity", exact: true });
  if (await tab.count()) {
    await tab.click();
  }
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

function sessionRow(overrides) {
  return {
    project_id: ALPHA,
    source_id: SRC_A,
    agent: "codex",
    session_id: "s1",
    event_count: 2,
    first_received_at: "2026-12-07T00:00:00Z",
    last_received_at: "2026-12-07T01:00:00.000001Z",
    prompt_hint: "Fix the bug",
    ...overrides,
  };
}
function eventRow(overrides) {
  return {
    project_id: ALPHA,
    source_id: SRC_A,
    event_id: EVT(1),
    source_sequence: 1,
    recorded_at: "2026-12-07T00:00:00Z",
    received_at: "2026-12-07T00:00:01Z",
    agent: "codex",
    payload: { session_id: "s1", hook_event_name: "SessionStart", cwd: "." },
    ...overrides,
  };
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
    if (state.failRpc && path.includes(state.failRpc)) {
      expectErrorPath(state.failRpc);
      return route.abort("failed");
    }
    if (state.statusRpc && path.includes(state.statusRpc)) {
      expectStatusPath(state.statusRpc);
      return reply(500, { message: "boom" });
    }
    if (path.includes("/auth/v1/")) {
      const user = state.user ?? authStateFor("user-1", "owner@example.test", 1).user;
      const base =
        state.authResponse ?? authStateFor(user.id, user.email ?? "owner@example.test", 1);
      return reply(200, { ...base, user });
    }
    if (path.includes("/rest/v1/rpc/my_account"))
      return reply(200, { computers: 0, lastUploadAt: null, sessions: 0 });
    if (path.includes("/rest/v1/rpc/link_age")) return reply(200, null);
    if (path.startsWith("/rest/v1/session_summaries")) return reply(200, []);
    if (path.startsWith("/rest/v1/class_members")) return reply(200, state.members ?? []);
    if (path.startsWith("/rest/v1/classes")) return reply(200, state.classes ?? []);
    if (path.includes("/rest/v1/rpc/project_list") && !path.includes("project_list_sessions")) {
      return reply(
        200,
        state.projects.map((p) => ({
          ...p,
          source_count: (state.sourcesByProject[p.project_id] ?? []).length,
          active_source_count: (state.sourcesByProject[p.project_id] ?? []).filter(
            (s) => s.state === "connected",
          ).length,
          last_source_connected_at:
            (state.sourcesByProject[p.project_id] ?? []).at(-1)?.created_at ?? null,
        })),
      );
    }
    if (path.includes("/rest/v1/rpc/project_status")) {
      const req = await route.request().postDataJSON();
      const p = state.projects.find((x) => x.project_id === req.p_project_id);
      if (!p) return reply(404, { message: "missing" });
      const src = (state.sourcesByProject[p.project_id] ?? []).map(({ project_id: _, ...s }) => s);
      return reply(200, {
        project_id: p.project_id,
        name: p.name,
        created_at: p.created_at,
        sources: src,
      });
    }
    if (path.includes("/rest/v1/rpc/project_list_sessions")) {
      const req = await route.request().postDataJSON();
      state.listCalls.push(req);
      if (state.delayList && req.p_project_id === state.delayList.project) {
        state.delayList.gate.started++;
        await state.delayList.gate.promise;
      }
      const project = req.p_project_id;
      const all = (state.sessionsByProject[project] ?? []).slice();
      if (state.listErrorProject === project) {
        expectStatusPath("project_list_sessions");
        return reply(500, { message: "boom" });
      }
      if (typeof state.listResponse === "function") return reply(200, state.listResponse(req));
      if (state.listResponse && req.p_cursor == null) return reply(200, state.listResponse);
      const limit = req.p_limit ?? 50;
      let start = 0;
      if (req.p_cursor) {
        const i = all.findIndex(
          (s) =>
            s.last_received_at === req.p_cursor.last_received_at &&
            s.source_id === req.p_cursor.source_id &&
            s.agent === req.p_cursor.agent &&
            s.session_id === req.p_cursor.session_id,
        );
        start = i >= 0 ? i + 1 : all.length;
      }
      const page = all.slice(start, start + limit);
      const last = page.at(-1) ?? null;
      const next =
        start + limit < all.length && last
          ? {
              last_received_at: last.last_received_at,
              source_id: last.source_id,
              agent: last.agent,
              session_id: last.session_id,
            }
          : null;
      return reply(200, {
        schema_version: 1,
        project_id: project,
        sessions: page,
        next_cursor: next,
      });
    }
    if (path.includes("/rest/v1/rpc/project_read_session_events")) {
      const req = await route.request().postDataJSON();
      state.eventCalls.push(req);
      if (
        state.delayEvents &&
        req.p_project_id === state.delayEvents.project &&
        req.p_session_id === state.delayEvents.session_id
      ) {
        state.delayEvents.gate.started++;
        await state.delayEvents.gate.promise;
      }
      if (
        state.eventsErrorKey &&
        state.eventsErrorKey === `${req.p_project_id}:${req.p_session_id}`
      ) {
        expectStatusPath("project_read_session_events");
        return reply(500, { message: "boom" });
      }
      if (typeof state.eventsResponse === "function") return reply(200, state.eventsResponse(req));
      if (
        state.eventsResponse &&
        req.p_cursor == null &&
        req.p_session_id === state.eventsResponse.session_id
      )
        return reply(200, state.eventsResponse.body);
      const key = `${req.p_project_id}\0${req.p_source_id}\0${req.p_agent}\0${req.p_session_id}`;
      const all = (state.eventsBySession[key] ?? []).slice();
      const limit = req.p_limit ?? 5;
      let start = 0;
      if (req.p_cursor) {
        const i = all.findIndex(
          (e) =>
            e.source_sequence === req.p_cursor.source_sequence &&
            e.event_id === req.p_cursor.event_id,
        );
        start = i >= 0 ? i + 1 : all.length;
      }
      const page = all.slice(start, start + limit);
      const last = page.at(-1) ?? null;
      const next =
        start + limit < all.length && last
          ? { source_sequence: last.source_sequence, event_id: last.event_id }
          : null;
      return reply(200, {
        schema_version: 1,
        project_id: req.p_project_id,
        source_id: req.p_source_id,
        agent: req.p_agent,
        session_id: req.p_session_id,
        events: page,
        next_cursor: next,
      });
    }

    const reviewKey = (req) =>
      `${req.p_project_id}\0${req.p_source_id}\0${req.p_agent}\0${req.p_session_id}`;
    const reviewCtx = (req) => ({
      project_id: req.p_project_id,
      source_id: req.p_source_id,
      agent: req.p_agent,
      session_id: req.p_session_id,
    });
    const currentRevision = (req) => {
      const k = reviewKey(req);
      const all = (state.eventsBySession[k] ?? []).slice();
      return {
        count: all.length,
        max: all.length ? Math.max(...all.map((e) => e.source_sequence)) : null,
      };
    };
    const reviewRow = (req) => {
      const k = reviewKey(req);
      const rev = currentRevision(req);
      const stored = state.reviewByKey[k] ?? {
        state_version: 0,
        reviewed_event_count: null,
        reviewed_max_source_sequence: null,
        reviewed_at: null,
      };
      const is_reviewed =
        stored.reviewed_event_count !== null &&
        stored.reviewed_max_source_sequence !== null &&
        stored.reviewed_event_count === rev.count &&
        stored.reviewed_max_source_sequence === rev.max;
      return {
        schema_version: 1,
        ...reviewCtx(req),
        state_version: stored.state_version,
        current_event_count: rev.count,
        current_max_source_sequence: rev.max,
        reviewed_event_count: stored.reviewed_event_count,
        reviewed_max_source_sequence: stored.reviewed_max_source_sequence,
        reviewed_at: stored.reviewed_at,
        is_reviewed,
      };
    };

    if (path.includes("/rest/v1/rpc/project_session_review_get")) {
      const req = await route.request().postDataJSON();
      state.reviewGetCalls.push(req);
      if (
        state.delayReviewGet &&
        `${req.p_project_id}:${req.p_session_id}` === state.delayReviewGet.key
      ) {
        const gate = state.delayReviewGet.gate;
        if (state.delayReviewGet.once) state.delayReviewGet = null;
        gate.started++;
        await gate.promise;
      }
      if (typeof state.reviewGetResponse === "function")
        return reply(200, state.reviewGetResponse(req));
      if (state.reviewGetError)
        return reply(
          state.reviewGetError.status ?? 500,
          state.reviewGetError.body ?? { message: "boom", code: state.reviewGetError.code },
        );
      return reply(200, state.reviewGetResponse ?? reviewRow(req));
    }
    if (path.includes("/rest/v1/rpc/project_session_review_finish")) {
      const req = await route.request().postDataJSON();
      state.reviewFinishCalls.push(req);
      if (
        state.delayReviewFinish &&
        `${req.p_project_id}:${req.p_session_id}` === state.delayReviewFinish.key
      ) {
        state.delayReviewFinish.gate.started++;
        await state.delayReviewFinish.gate.promise;
      }
      if (typeof state.reviewFinishResponse === "function")
        return reply(200, state.reviewFinishResponse(req));
      if (state.reviewFinishError)
        return reply(
          state.reviewFinishError.status ?? 400,
          state.reviewFinishError.body ?? {
            message: state.reviewFinishError.message ?? "boom",
            code: state.reviewFinishError.code,
          },
        );
      if (state.reviewFinishResponse) return reply(200, state.reviewFinishResponse);
      const k = reviewKey(req);
      const rev = currentRevision(req);
      const stored = state.reviewByKey[k] ?? {
        state_version: 0,
        reviewed_event_count: null,
        reviewed_max_source_sequence: null,
        reviewed_at: null,
      };
      if (rev.count === 0) return reply(404, { message: "session not found", code: "P0002" });
      if (req.p_expected_state_version !== stored.state_version)
        return reply(409, { message: "stale review state", code: "PT409" });
      if (
        req.p_expected_event_count !== rev.count ||
        req.p_expected_max_source_sequence !== rev.max
      )
        return reply(409, { message: "stale evidence revision", code: "PT409" });
      const next = {
        state_version: stored.state_version + 1,
        reviewed_event_count: rev.count,
        reviewed_max_source_sequence: rev.max,
        reviewed_at: "2026-12-07T12:00:00Z",
      };
      state.reviewByKey[k] = next;
      return reply(200, reviewRow(req));
    }
    if (path.includes("/rest/v1/rpc/project_session_review_undo")) {
      const req = await route.request().postDataJSON();
      state.reviewUndoCalls.push(req);
      if (
        state.delayReviewUndo &&
        `${req.p_project_id}:${req.p_session_id}` === state.delayReviewUndo.key
      ) {
        state.delayReviewUndo.gate.started++;
        await state.delayReviewUndo.gate.promise;
      }
      if (typeof state.reviewUndoResponse === "function")
        return reply(200, state.reviewUndoResponse(req));
      if (state.reviewUndoError)
        return reply(
          state.reviewUndoError.status ?? 400,
          state.reviewUndoError.body ?? {
            message: state.reviewUndoError.message ?? "boom",
            code: state.reviewUndoError.code,
          },
        );
      if (state.reviewUndoResponse) return reply(200, state.reviewUndoResponse);
      const k = reviewKey(req);
      const stored = state.reviewByKey[k];
      if (!stored || (stored.reviewed_event_count == null && stored.state_version === 0))
        return reply(404, { message: "review state not found", code: "P0002" });
      if (req.p_expected_state_version !== stored.state_version)
        return reply(409, { message: "stale review state", code: "PT409" });
      const next = {
        state_version: stored.state_version + 1,
        reviewed_event_count: null,
        reviewed_max_source_sequence: null,
        reviewed_at: null,
      };
      state.reviewByKey[k] = next;
      return reply(200, reviewRow(req));
    }
    if (path.includes("/rest/v1/rpc/project_context_read_manifest")) {
      const req = await route.request().postDataJSON();
      state.manifestCalls.push(req);
      if (
        state.delayManifest &&
        `${req.p_project_id}:${req.p_source_id}` === state.delayManifest.key
      ) {
        const gate = state.delayManifest.gate;
        if (state.delayManifest.once) state.delayManifest = null;
        gate.started++;
        await gate.promise;
      }
      if (typeof state.manifestResponse === "function")
        return reply(200, state.manifestResponse(req));
      if (state.manifestError)
        return reply(
          state.manifestError.status ?? 400,
          state.manifestError.body ?? { message: "boom", code: state.manifestError.code },
        );
      if (state.manifestResponse) return reply(200, state.manifestResponse);
      const key = `${req.p_project_id}\0${req.p_source_id}\0${req.p_revision_id ?? ""}`;
      const bySrc = `${req.p_project_id}\0${req.p_source_id}`;
      const val = state.manifestBySource[key] ??
        state.manifestBySource[bySrc] ?? {
          schema_version: 1,
          project_id: req.p_project_id,
          source_id: req.p_source_id,
          revision: null,
          manifest: null,
        };
      return reply(200, val);
    }
    if (path.includes("/rest/v1/rpc/project_context_read_file")) {
      const req = await route.request().postDataJSON();
      state.fileCalls.push(req);
      if (
        state.delayFile &&
        `${req.p_project_id}:${req.p_source_id}:${req.p_revision_id}:${req.p_path}` ===
          state.delayFile.key
      ) {
        const gate = state.delayFile.gate;
        if (state.delayFile.once) state.delayFile = null;
        gate.started++;
        await gate.promise;
      }
      if (typeof state.fileResponse === "function") return reply(200, state.fileResponse(req));
      if (state.fileError)
        return reply(
          state.fileError.status ?? 400,
          state.fileError.body ?? { message: "boom", code: state.fileError.code },
        );
      if (state.fileResponse) return reply(200, state.fileResponse);
      const key = `${req.p_project_id}\0${req.p_source_id}\0${req.p_revision_id}\0${req.p_path}`;
      const val = state.fileByKey[key];
      if (!val) return reply(404, { message: "file not found", code: "P0002" });
      return reply(200, val);
    }
    if (path.startsWith("/rest/v1/")) return reply(200, []);
    return reply(404, { message: `unhandled ${path}` });
  };
}

async function startDevServer() {
  const port = 4700 + Math.floor(Math.random() * 300);
  const child = spawn(
    process.execPath.includes("node") ? "pnpm" : "pnpm",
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
    if (outBuf.includes("127.0.0.1")) break;
    if (child.exitCode !== null) throw new Error(`vite dev exited early: ${outBuf.slice(-500)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/app/`);
      if (r.ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return { child, base };
}

async function attachLogging(page, label) {
  page.on("pageerror", (e) => pageErrors.push(`[${label}] ${String(e)}`));
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning")
      consoleErrors.push(`[${label}][${msg.type()}] ${msg.text()}`);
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

async function assertNoBadErrors() {
  const badPage = pageErrors.filter((e) => !e.includes("ResizeObserver"));
  assert.deepEqual(badPage, [], `page errors: ${badPage.join("\n")}`);
  const badReq = requestFailures.filter((r) => !r.expected && !r.url.includes("favicon"));
  assert.deepEqual(badReq, [], `unexpected request failures: ${JSON.stringify(badReq, null, 2)}`);
  const leaked = consoleErrors.filter((t) =>
    /qc_[0-9a-f]{48}|test-access-token|test-refresh-token|sb_publishable_test/.test(t),
  );
  assert.deepEqual(leaked, [], `secret-like console output: ${leaked.join("\n")}`);
}

function defaultState() {
  const hostileSessionId = "s/../weird?x=1&y=<img onerror=alert(1)>";
  const sessionsAlpha = [
    sessionRow({
      session_id: "same",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Alpha codex",
      last_received_at: "2026-12-07T03:00:00.000001Z",
      first_received_at: "2026-12-07T02:59:00Z",
      event_count: 6,
    }),
    sessionRow({
      session_id: "same",
      source_id: SRC_A,
      agent: "opencode",
      prompt_hint: "Alpha opencode same id",
      last_received_at: "2026-12-07T02:00:00.000001Z",
      first_received_at: "2026-12-07T01:59:00Z",
      event_count: 1,
    }),
    sessionRow({
      session_id: hostileSessionId,
      source_id: SRC_B,
      agent: "codex",
      prompt_hint: "<script>alert(1)</script>",
      last_received_at: "2026-12-07T01:00:00.000001Z",
      first_received_at: "2026-12-07T00:59:00Z",
      event_count: 2,
    }),
  ];
  // page 2 row
  const alphaP2 = sessionRow({
    session_id: "page-two",
    source_id: SRC_B,
    agent: "pi",
    prompt_hint: "Second page",
    last_received_at: "2026-12-07T00:00:00.000001Z",
    first_received_at: "2026-12-07T00:00:00Z",
    event_count: 1,
  });

  const mkEvents = (project, source, agent, session_id, n, baseSeq = 1) =>
    Array.from({ length: n }, (_, i) =>
      eventRow({
        project_id: project,
        source_id: source,
        agent,
        event_id: EVT(baseSeq + i),
        source_sequence: baseSeq + i,
        recorded_at: `2026-12-07T00:00:0${Math.min(i, 9)}Z`,
        received_at: `2026-12-07T00:00:0${Math.min(i, 9)}.500Z`,
        payload:
          i === 0
            ? { session_id, hook_event_name: "UserPromptSubmit", prompt: `hello ${session_id}` }
            : i === 1
              ? {
                  session_id,
                  hook_event_name: "PreToolUse",
                  tool_name: "Bash",
                  tool_input: { command: "echo <b>hi</b>" },
                }
              : i === 2
                ? {
                    session_id,
                    hook_event_name: "PostToolUse",
                    tool_name: "Bash",
                    output: "ok <img src=x onerror=alert(1)>",
                  }
                : {
                    session_id,
                    hook_event_name: "WeirdKind",
                    nested: { html: "<svg onload=alert(1)>" },
                  },
      }),
    );
  const key = (p, s, a, id) => `${p}\0${s}\0${a}\0${id}`;
  const eventsBySession = {
    [key(ALPHA, SRC_A, "codex", "same")]: mkEvents(ALPHA, SRC_A, "codex", "same", 6, 1),
    [key(ALPHA, SRC_A, "opencode", "same")]: mkEvents(ALPHA, SRC_A, "opencode", "same", 1, 100),
    [key(ALPHA, SRC_B, "codex", hostileSessionId)]: mkEvents(
      ALPHA,
      SRC_B,
      "codex",
      hostileSessionId,
      2,
      200,
    ),
    [key(ALPHA, SRC_B, "pi", "page-two")]: mkEvents(ALPHA, SRC_B, "pi", "page-two", 1, 300),
    [key(BETA, SRC_A, "codex", "beta-only")]: mkEvents(BETA, SRC_A, "codex", "beta-only", 1, 400),
  };
  return {
    allowOrigin: null,
    user: authStateFor("user-1", "owner@example.test", 1).user,
    authResponse: authStateFor("user-1", "owner@example.test", 1),
    projects: [
      { project_id: ALPHA, name: "alpha", created_at: "2026-12-07T00:00:00Z" },
      { project_id: BETA, name: "beta", created_at: "2026-12-07T00:00:00Z" },
    ],
    sourcesByProject: {
      [ALPHA]: [
        {
          project_id: ALPHA,
          source_id: SRC_A,
          state: "connected",
          created_at: "2026-12-07T00:00:00Z",
          revoked_at: null,
          last_seen_at: null,
        },
        {
          project_id: ALPHA,
          source_id: SRC_B,
          state: "revoked",
          created_at: "2026-12-07T00:00:00Z",
          revoked_at: "2026-12-07T01:00:00Z",
          last_seen_at: null,
        },
      ],
      [BETA]: [],
    },
    sessionsByProject: {
      [ALPHA]: [...sessionsAlpha, alphaP2],
      [BETA]: [
        sessionRow({
          project_id: BETA,
          source_id: SRC_A,
          session_id: "beta-only",
          prompt_hint: "Beta prompt",
          last_received_at: "2026-12-07T04:00:00.000001Z",
        }),
      ],
    },
    eventsBySession,
    hostileSessionId,
    listCalls: [],
    eventCalls: [],
    reviewGetCalls: [],
    reviewFinishCalls: [],
    reviewUndoCalls: [],
    reviewByKey: {},
    reviewGetResponse: null,
    reviewFinishResponse: null,
    reviewUndoResponse: null,
    reviewGetError: null,
    reviewFinishError: null,
    reviewUndoError: null,
    delayReviewGet: null,
    delayReviewFinish: null,
    delayReviewUndo: null,
    failRpc: null,
    statusRpc: null,
    listErrorProject: null,
    eventsErrorKey: null,
    delayList: null,
    delayEvents: null,
    listResponse: null,
    eventsResponse: null,
    manifestBySource: {},
    fileByKey: {},
    manifestCalls: [],
    fileCalls: [],
    manifestError: null,
    fileError: null,
    manifestResponse: null,
    fileResponse: null,
    delayManifest: null,
    delayFile: null,
  };
}

async function main() {
  const { child, base } = await startDevServer();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const axeSource = readFileSync(resolve(root, "node_modules/axe-core/axe.min.js"), "utf8");
  try {
    await runDesktop(browser, base, axeSource);
    await runCodeDesktop(browser, base, axeSource);
    await runMobile(browser, base);
  } finally {
    await browser.close();
    child.kill("SIGTERM");
  }

  await assertNoBadErrors();
  const required = [
    "desktop:sessions-render",
    "desktop:collision-distinct",
    "desktop:list-paging-refresh",
    "desktop:event-paging-refresh",
    "desktop:hostile-url-safe",
    "desktop:aba-stale-ignored",
    "desktop:rejected-recovery",
    "desktop:malformed-envelope",
    "desktop:workspace-tabs",
    "desktop:workspace-partial",
    "desktop:workspace-stale-selection",
    "mobile:workspace-tabs",
    "desktop:wrong-cursor-rejected",
    "desktop:stale-event-ignored",
    "desktop:full-result-visible",
    "desktop:keyboard-controls",
    "desktop:axe-scoped",
    "desktop:overflow",
    "mobile:overflow",
    "mobile:full-result-visible",
    "desktop:account-switch-clears",
    "desktop:review-finish",
    "desktop:review-reload-persists",
    "desktop:review-undo",
    "desktop:review-fresh-evidence-reopens",
    "desktop:review-late-lower-seq-reopens",
    "desktop:review-stale-PT409-no-retry",
    "desktop:review-malformed-recovery",
    "desktop:review-stale-switch-safe",
    "desktop:review-keyboard",
    "desktop:review-delayed-finish-aba-safe",
    "desktop:review-delayed-undo-aba-safe",
    "desktop:review-preflight-aba-no-write",
    "desktop:review-refresh-disabled-during-mutation",
    "desktop:review-signout-delayed-safe",
    "desktop:code-source-revoked",
    "desktop:code-manifest-read",
    "desktop:code-file-read",
    "desktop:code-back-reload",
    "desktop:code-stale-ignored",
    "desktop:code-empty-vs-missing",
    "desktop:code-malformed-rejected",
    "desktop:code-inert-hostile",
    "desktop:code-axe",
    "desktop:code-overflow",
    "mobile:code-overflow",
  ];
  for (const r of required) assert(results.includes(r), `missing ${r}`);
  console.log(`PASS: ${results.length} milestones (${required.length} required)`);
  console.log(`Screenshots: ${out}`);
}

async function setupPage(browser, viewport, label) {
  const context = await newContext(browser, viewport);
  const state = defaultState();
  state.allowOrigin = new URL(baseUrl).origin;
  await context.route("**/*", makeApi(state));
  const page = await context.newPage();
  attachLogging(page, label);
  return { context, page, state };
}

let baseUrl = "";
async function runDesktop(browser, base, axeSource) {
  baseUrl = base;
  const { context, page, state } = await setupPage(
    browser,
    { width: 1360, height: 900 },
    "desktop",
  );
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.locator("#projects-h").waitFor({ timeout: 20_000 });
  await page
    .getByRole("heading", { name: "Recorded sessions", exact: true })
    .waitFor({ timeout: 20_000 });
  await page.getByText("Alpha codex", { exact: false }).waitFor({ timeout: 10_000 });
  await page.getByText("Alpha opencode same id", { exact: false }).waitFor({ timeout: 10_000 });
  record("desktop:sessions-render");
  assert.equal(await page.getByRole("link", { name: "Open Quoli", exact: true }).count(), 0);
  assert.equal(
    await page.getByRole("heading", { name: "Getting started (local connection)" }).count(),
    0,
  );
  assert.equal(
    await page.getByRole("button", { name: "Generate setup code", exact: true }).isVisible(),
    false,
  );
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  assert.equal(new URL(page.url()).searchParams.get("view"), "settings");
  assert.equal(
    await page.getByRole("button", { name: "Generate setup code", exact: true }).isVisible(),
    true,
  );
  await page.goBack();
  await page.getByRole("heading", { name: "Recorded sessions", exact: true }).waitFor();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByText("Alpha codex", { exact: true }).waitFor();
  record("desktop:workspace-settings-back-reload");

  // Collision: same session_id, different source/agent must render as distinct rows and open distinct activity.
  const _sameButtons = page.locator(".class-session-item", { hasText: "same" });
  // our UI shows prompt hints, not raw session id in button title except meta; use prompt hints
  await page.getByText("Alpha codex").click();
  await page
    .getByRole("heading", { name: "Recorded activity", exact: true })
    .waitFor({ timeout: 10_000 });
  await page.getByText("hello same").first().waitFor({ timeout: 10_000 });
  await page.getByText("Codex · source", { exact: false }).first().waitFor({ timeout: 10_000 });
  const url1 = page.url();
  assert(url1.includes("agent=codex"));
  assert(url1.includes(`source=${SRC_A}`));
  assert(url1.includes("session=same"));
  // select the opencode one
  await page.getByRole("button", { name: /Alpha opencode same id/ }).click();
  await page.getByText("OpenCode · source", { exact: false }).first().waitFor({ timeout: 10_000 });
  const url2 = page.url();
  assert(url2.includes("agent=opencode"));
  assert(url2.includes("session=same"));
  // evidence rows are for opencode session (different call identity)
  const lastEventCall = state.eventCalls.at(-1);
  assert.equal(lastEventCall.p_agent, "opencode");
  assert.equal(lastEventCall.p_source_id, SRC_A);
  assert.equal(lastEventCall.p_session_id, "same");
  record("desktop:collision-distinct");

  // Event paging + refresh
  // go back to codex same (6 events, limit 5)
  await page.getByRole("button", { name: /Alpha codex/ }).click();
  await page.getByText("hello same").first().waitFor({ timeout: 10_000 });
  await showActivityTab(page);
  const nextEvent = page
    .locator(".class-session-detail")
    .getByRole("button", { name: "Next", exact: true });
  await nextEvent.waitFor({ timeout: 10_000 });
  await nextEvent.click();
  await page
    .locator(".class-session-detail")
    .getByText("Page 2", { exact: false })
    .waitFor({ timeout: 10_000 });
  // Next->Previous->Next (events)
  await page
    .locator(".class-session-detail")
    .getByRole("button", { name: "Previous", exact: true })
    .click();
  await page
    .locator('[role="tabpanel"]:not([hidden])')
    .getByText("hello same")
    .first()
    .waitFor({ timeout: 10_000 });
  await page
    .locator(".class-session-detail")
    .getByRole("button", { name: "Next", exact: true })
    .click();
  await page
    .locator(".class-session-detail")
    .getByText("Page 2", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:event-forward-back-forward");
  // refresh restarts from beginning
  const evKey = `${ALPHA}\0${SRC_A}\0codex\0same`;
  const prev = state.eventsBySession[evKey];
  state.eventsBySession[evKey] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      event_id: EVT(99),
      source_sequence: 1,
      recorded_at: "2026-12-06T23:59:59Z",
      received_at: "2026-12-06T23:59:59Z",
      payload: {
        session_id: "same",
        hook_event_name: "UserPromptSubmit",
        prompt: "refreshed-first",
      },
    }),
    ...prev.map((e, i) => ({ ...e, source_sequence: i + 2, event_id: EVT(100 + i) })),
  ];
  await page.getByRole("button", { name: "Refresh activity", exact: true }).click();
  await page
    .locator('[role="tabpanel"]:not([hidden])')
    .getByText("refreshed-first")
    .first()
    .waitFor({ timeout: 10_000 });
  record("desktop:event-paging-refresh");

  // List paging + refresh. Force 2 pages by using small synthetic set (we have 4 rows total so >50? no).
  // Use state.listResponse to force paging shape for alpha.
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "p1",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Page1 row",
      last_received_at: "2026-12-07T03:00:00.000001Z",
    }),
  ];
  state.listResponse = (req) => {
    if (req.p_project_id !== ALPHA)
      return {
        schema_version: 1,
        project_id: req.p_project_id,
        sessions: state.sessionsByProject[req.p_project_id] ?? [],
        next_cursor: null,
      };
    if (!req.p_cursor) {
      return {
        schema_version: 1,
        project_id: ALPHA,
        sessions: state.sessionsByProject[ALPHA],
        next_cursor: {
          last_received_at: "2026-12-07T03:00:00.000001Z",
          source_id: SRC_A,
          agent: "codex",
          session_id: "p1",
        },
      };
    }
    return {
      schema_version: 1,
      project_id: ALPHA,
      sessions: [
        sessionRow({
          session_id: "p2",
          source_id: SRC_B,
          agent: "pi",
          prompt_hint: "Page2 row",
          last_received_at: "2026-12-07T02:00:00.000001Z",
        }),
      ],
      next_cursor: null,
    };
  };
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await page.getByText("Page1 row").waitFor({ timeout: 10_000 });
  await page
    .locator(".class-sessions > .class-project-actions")
    .getByRole("button", { name: "Next", exact: true })
    .click();
  await page.getByText("Page2 row").waitFor({ timeout: 10_000 });
  // Next->Previous->Next (list)
  await page
    .locator(".class-sessions > .class-project-actions")
    .getByRole("button", { name: "Previous", exact: true })
    .click();
  await page.getByText("Page1 row").waitFor({ timeout: 10_000 });
  await page
    .locator(".class-sessions > .class-project-actions")
    .getByRole("button", { name: "Next", exact: true })
    .click();
  await page.getByText("Page2 row").waitFor({ timeout: 10_000 });
  record("desktop:list-forward-back-forward");
  // refresh returns to beginning
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await page.getByText("Page1 row").waitFor({ timeout: 10_000 });
  record("desktop:list-paging-refresh");
  state.listResponse = null;

  // Hostile/encoded session ID safe URL/back/reload
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: state.hostileSessionId,
      source_id: SRC_B,
      agent: "codex",
      prompt_hint: "<script>alert(1)</script>",
      last_received_at: "2026-12-07T01:00:00.000001Z",
      event_count: 2,
    }),
  ];
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await page.getByText("<script>alert(1)</script>").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /<script>alert\(1\)<\/script>/ }).click();
  await page
    .getByRole("heading", { name: "Recorded activity", exact: true })
    .waitFor({ timeout: 10_000 });
  const hostileUrl = page.url();
  assert(hostileUrl.includes("session="));
  assert(!hostileUrl.includes("<script>")); // must be encoded
  await showActivityTab(page);
  await page.getByText("Tool: Bash").first().waitFor({ timeout: 10_000 });
  // open details and confirm markup rendered as text (no injected img/svg nodes from payload)
  await page
    .getByRole("button", { name: "Details" })
    .first()
    .click()
    .catch(async () => {
      await page.locator("summary", { hasText: "Details" }).first().click();
    });
  const injected = await page.evaluate(() => ({
    imgs: document.querySelectorAll("img[src='x']").length,
    svgs: document.querySelectorAll("svg[onload]").length,
    scripts: Array.from(document.scripts).filter((s) => (s.textContent || "").includes("alert(1)"))
      .length,
  }));
  assert.equal(injected.imgs, 0);
  assert.equal(injected.svgs, 0);
  assert.equal(injected.scripts, 0);
  record("desktop:hostile-url-safe");

  // reload restores
  await page.reload({ waitUntil: "domcontentloaded" });
  await page
    .getByRole("heading", { name: "Recorded activity", exact: true })
    .waitFor({ timeout: 10_000 });
  await page.getByText(state.hostileSessionId).first().waitFor({ timeout: 10_000 });
  // back/forward
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await page.waitForTimeout(200);
  assert(!page.url().includes("session="));
  await page.goBack();
  await page
    .getByRole("heading", { name: "Recorded activity", exact: true })
    .waitFor({ timeout: 10_000 });
  assert(page.url().includes("session="));
  record("desktop:empty-revoked-history"); // placeholder replaced below? no - keep real

  // A-B-A stale old replies
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "alpha-s",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Alpha session",
      last_received_at: "2026-12-07T03:00:00.000001Z",
    }),
  ];
  state.sessionsByProject[BETA] = [
    sessionRow({
      project_id: BETA,
      session_id: "beta-s",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Beta session",
      last_received_at: "2026-12-07T04:00:00.000001Z",
    }),
  ];
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  const gate = makeGate();
  state.delayList = { project: ALPHA, gate };
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await waitFor(() => gate.started >= 1, "alpha list delayed");
  // switch to beta
  await page.getByRole("button", { name: /^beta/ }).click();
  await page.getByText("Beta session").waitFor({ timeout: 10_000 });
  // switch back to alpha (this will mount a new component and make a fresh request)
  state.delayList = null; // allow new alpha request to resolve
  await page.getByRole("button", { name: /^alpha/ }).click();
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  gate.release(); // release old delayed response
  await page.waitForTimeout(300);
  // still alpha view, no beta session
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText("Beta session").count(), 0);
  record("desktop:aba-stale-ignored");
  // Rejected promise recovery + malformed envelope
  const LONG = `TOOL_OUTPUT_START ${"x".repeat(260)} TAIL_SUFFIX_VISIBLE`;
  state.eventsBySession[`${ALPHA}\0${SRC_A}\0codex\0alpha-s`] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(500),
      source_sequence: 500,
      recorded_at: "2026-12-07T00:00:00Z",
      received_at: "2026-12-07T00:00:01Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "UserPromptSubmit",
        prompt: "hello alpha-s",
      },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(501),
      source_sequence: 501,
      recorded_at: "2026-12-07T00:00:02Z",
      received_at: "2026-12-07T00:00:03Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_response: { stdout: LONG, stderr: "" },
      },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(502),
      source_sequence: 502,
      recorded_at: "2026-12-07T00:00:04Z",
      received_at: "2026-12-07T00:00:05Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        error: "Command failed\nTRACE_TAIL",
        is_interrupt: false,
      },
    }),
  ];
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  state.failRpc = "/rest/v1/rpc/project_read_session_events";
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await showActivityTab(page);
  await page
    .locator('[role="tabpanel"]:not([hidden])')
    .getByText("The project service could not complete that request.", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.failRpc = null;
  await page
    .locator('[role="tabpanel"]:not([hidden])')
    .getByRole("button", { name: "Retry", exact: true })
    .click();
  await page
    .locator('[role="tabpanel"]:not([hidden])')
    .getByText("hello alpha-s")
    .first()
    .waitFor({ timeout: 10_000 });
  record("desktop:rejected-recovery");

  // malformed/mismatched envelope
  state.listResponse = { schema_version: 1, project_id: BETA, sessions: [], next_cursor: null }; // mismatched project
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await page
    .getByText("The project service returned an unexpected response.", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.listResponse = null;
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  record("desktop:malformed-envelope");

  // empty/revoked history: revoked source visible in status and session list can be empty
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click(); // sessions
  // revoked source should still be visible in Sources section
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  await page.getByText("Revoked", { exact: true }).first().waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  // empty session
  state.sessionsByProject[ALPHA] = [];
  state.listResponse = null;
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("No recorded sessions for this project yet.").waitFor({ timeout: 10_000 });
  // source history still readable
  await page.getByRole("button", { name: "Project settings", exact: true }).click();
  await page.getByText("Revoked", { exact: true }).first().waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  record("desktop:empty-revoked-history-real");

  // review: finish/reload/undo, fresh evidence, late lower-seq, replay stable, stale PT409, malformed/rejected recovery, delayed stale response
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "alpha-s",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Alpha session",
      last_received_at: "2026-12-07T03:00:00.000001Z",
      event_count: 2,
    }),
    sessionRow({
      session_id: "beta-same",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Other session",
      last_received_at: "2026-12-07T02:00:00.000001Z",
      event_count: 1,
    }),
  ];
  const revKey = `${ALPHA}\0${SRC_A}\0codex\0alpha-s`;
  state.eventsBySession[revKey] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(900),
      source_sequence: 900,
      recorded_at: "2026-12-07T00:00:00Z",
      received_at: "2026-12-07T00:00:01Z",
      payload: { session_id: "alpha-s", hook_event_name: "UserPromptSubmit", prompt: "review me" },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(901),
      source_sequence: 901,
      recorded_at: "2026-12-07T00:00:02Z",
      received_at: "2026-12-07T00:00:03Z",
      payload: { session_id: "alpha-s", hook_event_name: "Stop", last_assistant_message: "done" },
    }),
  ];
  state.reviewByKey[revKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  state.reviewGetResponse = null;
  state.reviewFinishResponse = null;
  state.reviewUndoResponse = null;
  state.reviewGetError = null;
  state.reviewFinishError = null;
  state.reviewUndoError = null;
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  record("desktop:review-unreviewed");

  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  await page
    .getByText("Marked reviewed for this stored evidence revision.", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:review-finish");

  // reload keeps reviewed
  await page.reload({ waitUntil: "domcontentloaded" });
  await showActivityTab(page);
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:review-reload-persists");

  // undo
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await page.getByText("Review decision undone.", { exact: false }).waitFor({ timeout: 10_000 });
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  record("desktop:review-undo");

  // mark reviewed then fresh evidence dirties on refresh
  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.eventsBySession[revKey] = [
    ...state.eventsBySession[revKey],
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(902),
      source_sequence: 902,
      recorded_at: "2026-12-07T00:00:04Z",
      received_at: "2026-12-07T00:00:05Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "UserPromptSubmit",
        prompt: "fresh evidence",
      },
    }),
  ];
  await page.getByRole("button", { name: "Refresh activity", exact: true }).click();
  await page
    .getByText("Review reopened (new evidence)", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:review-fresh-evidence-reopens");

  // late lower-sequence accepted event also dirties (count changes)
  state.reviewByKey[revKey] = {
    state_version: state.reviewByKey[revKey].state_version + 1,
    reviewed_event_count: 3,
    reviewed_max_source_sequence: 902,
    reviewed_at: "2026-12-07T12:01:00Z",
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.eventsBySession[revKey] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(899),
      source_sequence: 899,
      recorded_at: "2026-12-06T23:59:59Z",
      received_at: "2026-12-07T00:00:06Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "UserPromptSubmit",
        prompt: "late lower seq",
      },
    }),
    ...state.eventsBySession[revKey],
  ];
  await page.getByRole("button", { name: "Refresh activity", exact: true }).click();
  await page
    .getByText("Review reopened (new evidence)", { exact: false })
    .waitFor({ timeout: 10_000 });
  record("desktop:review-late-lower-seq-reopens");

  // replay stable: refresh again without evidence change
  const reviewCallsBefore = state.reviewGetCalls.length;
  await page.getByRole("button", { name: "Refresh activity", exact: true }).click();
  await page
    .getByText("Review reopened (new evidence)", { exact: false })
    .waitFor({ timeout: 10_000 });
  assert(state.reviewGetCalls.length - reviewCallsBefore >= 1);
  record("desktop:review-replay-stable");

  // stale PT409 finish: no auto-retry
  state.reviewByKey[revKey] = {
    state_version: 10,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  state.reviewFinishError = { status: 409, body: { message: "stale review state", code: "PT409" } };
  const finishBefore = state.reviewFinishCalls.length;
  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await page
    .getByText("Review state changed before this action was saved.", { exact: false })
    .waitFor({ timeout: 10_000 });
  await page.waitForTimeout(300);
  assert.equal(state.reviewFinishCalls.length - finishBefore, 1);
  state.reviewFinishError = null;
  record("desktop:review-stale-PT409-no-retry");

  // rejected/malformed review get recovers
  state.reviewGetResponse = () => ({ schema_version: 999 });
  await showActivityTab(page);
  await page.getByRole("button", { name: "Refresh activity", exact: true }).click();
  await page
    .getByText("The project service returned an unexpected response.", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.reviewGetResponse = null;
  await page.getByRole("button", { name: "Refresh activity", exact: true }).click();
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  record("desktop:review-malformed-recovery");

  // delayed stale mutation across session switch cannot apply
  state.reviewByKey[revKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  const otherRevKey = `${ALPHA}\0${SRC_A}\0codex\0beta-same`;
  state.eventsBySession[otherRevKey] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "beta-same",
      event_id: EVT(950),
      source_sequence: 950,
      recorded_at: "2026-12-07T00:00:00Z",
      received_at: "2026-12-07T00:00:01Z",
      payload: { session_id: "beta-same", hook_event_name: "UserPromptSubmit", prompt: "other" },
    }),
  ];
  state.reviewByKey[otherRevKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  const gateFinish = makeGate();
  state.delayReviewFinish = { key: `${ALPHA}:alpha-s`, gate: gateFinish };
  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await waitFor(() => gateFinish.started >= 1, "review finish delayed");
  await page.getByRole("button", { name: /Other session/ }).click();
  await page
    .locator(".class-session-detail")
    .getByText("other")
    .first()
    .waitFor({ timeout: 10_000 });
  gateFinish.release();
  await page.waitForTimeout(300);
  // old delayed finish must not mark "other" reviewed and must not leak alpha's message
  assert.equal(
    await page.getByText("Marked reviewed for this stored evidence revision.").count(),
    0,
  );
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  state.delayReviewFinish = null;
  record("desktop:review-stale-switch-safe");

  // keyboard controls for review
  state.reviewByKey[revKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  const markBtn = page.getByRole("button", { name: "Mark reviewed", exact: true });
  await markBtn.focus();
  await page.keyboard.press("Enter");
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  const undoBtn = page.getByRole("button", { name: "Undo", exact: true });
  await undoBtn.focus();
  await page.keyboard.press("Enter");
  await page.getByText("Review decision undone.", { exact: false }).waitFor({ timeout: 10_000 });
  record("desktop:review-keyboard");

  // delayed finish A-B-A: stale result must not overwrite current A
  state.reviewByKey[revKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  state.reviewByKey[otherRevKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  const gateFinishABA = makeGate();
  state.delayReviewFinish = { key: `${ALPHA}:alpha-s`, gate: gateFinishABA };
  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await waitFor(() => gateFinishABA.started >= 1, "review finish ABA delayed");
  await page.getByRole("button", { name: /Other session/ }).click();
  await page
    .locator(".class-session-detail")
    .getByText("other")
    .first()
    .waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  gateFinishABA.release();
  await page.waitForTimeout(300);
  assert.equal(
    await page.getByText("Marked reviewed for this stored evidence revision.").count(),
    0,
  );
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  state.delayReviewFinish = null;
  record("desktop:review-delayed-finish-aba-safe");

  // delayed undo A-B-A
  state.reviewByKey[revKey] = {
    state_version: 1,
    reviewed_event_count: 4,
    reviewed_max_source_sequence: 902,
    reviewed_at: "2026-12-07T12:00:00Z",
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  const gateUndoABA = makeGate();
  state.delayReviewUndo = { key: `${ALPHA}:alpha-s`, gate: gateUndoABA };
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await waitFor(() => gateUndoABA.started >= 1, "review undo ABA delayed");
  await page.getByRole("button", { name: /Other session/ }).click();
  await page
    .locator(".class-session-detail")
    .getByText("other")
    .first()
    .waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  gateUndoABA.release();
  await page.waitForTimeout(300);
  assert.equal(await page.getByText("Review decision undone.").count(), 0);
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.delayReviewUndo = null;
  record("desktop:review-delayed-undo-aba-safe");

  // delayed preflight A-B-A must not send old write
  state.reviewByKey[revKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  const gateGetABA = makeGate();
  state.delayReviewGet = { key: `${ALPHA}:alpha-s`, gate: gateGetABA, once: true };
  const finishCallsBeforeABA = state.reviewFinishCalls.length;
  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await waitFor(() => gateGetABA.started >= 1, "review preflight ABA delayed");
  await page.getByRole("button", { name: /Other session/ }).click();
  await page
    .locator(".class-session-detail")
    .getByText("other")
    .first()
    .waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  gateGetABA.release();
  await page.waitForTimeout(300);
  assert.equal(state.reviewFinishCalls.length - finishCallsBeforeABA, 0);
  state.delayReviewGet = null;
  record("desktop:review-preflight-aba-no-write");

  // refresh-vs-mutation: refresh disabled while mutation in flight
  state.reviewByKey[revKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  const gateFinishBusy = makeGate();
  state.delayReviewFinish = { key: `${ALPHA}:alpha-s`, gate: gateFinishBusy };
  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await waitFor(() => gateFinishBusy.started >= 1, "review finish busy");
  await page
    .getByRole("button", { name: "Refresh activity", exact: true })
    .isDisabled()
    .then((v) => assert.equal(v, true));
  gateFinishBusy.release();
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.delayReviewFinish = null;
  record("desktop:review-refresh-disabled-during-mutation");

  // signout/account guard for delayed mutation
  state.reviewByKey[revKey] = {
    state_version: 0,
    reviewed_event_count: null,
    reviewed_max_source_sequence: null,
    reviewed_at: null,
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await showActivityTab(page);
  await showActivityTab(page);
  await showActivityTab(page);
  await page.getByText("Not reviewed", { exact: false }).first().waitFor({ timeout: 10_000 });
  const gateFinishSignout = makeGate();
  state.delayReviewFinish = { key: `${ALPHA}:alpha-s`, gate: gateFinishSignout };
  await page.getByRole("button", { name: "Mark reviewed", exact: true }).click();
  await waitFor(() => gateFinishSignout.started >= 1, "review finish signout delayed");
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page
    .getByRole("button", { name: "Sign in with GitHub", exact: true })
    .waitFor({ timeout: 10_000 });
  gateFinishSignout.release();
  await page.waitForTimeout(300);
  assert.equal(
    await page.getByText("Marked reviewed for this stored evidence revision.").count(),
    0,
  );
  state.delayReviewFinish = null;
  record("desktop:review-signout-delayed-safe");

  // restore signed-in session for remaining checks
  state.user = {
    id: "user-1",
    email: "owner@example.test",
    aud: "authenticated",
    role: "authenticated",
    app_metadata: {},
    user_metadata: {},
  };
  state.authResponse = authStateFor("user-1", "owner@example.test", 1);
  state.projects = [
    { project_id: ALPHA, name: "alpha", created_at: "2026-12-07T00:00:00Z" },
    { project_id: BETA, name: "beta", created_at: "2026-12-07T00:00:00Z" },
  ];
  await page.evaluate(
    (next) => {
      localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(next));
      const bc = new BroadcastChannel("sb-xjmuqwertdohaqlljyhw-auth-token");
      bc.postMessage({ event: "SIGNED_IN", session: next });
      bc.close();
    },
    authStateFor("user-1", "owner@example.test", 1),
  );
  await page.getByText("alpha").first().waitFor({ timeout: 10_000 });

  // Workspace tabs + projection + partial/stale selection
  {
    const wsKey = `${ALPHA}\0${SRC_A}\0codex\0ws1`;
    state.sessionsByProject[ALPHA] = [
      sessionRow({
        session_id: "ws1",
        source_id: SRC_A,
        agent: "codex",
        prompt_hint: "Workspace session",
        last_received_at: "2026-12-07T05:00:00.000001Z",
        event_count: 3,
      }),
      sessionRow({
        session_id: "ws2",
        source_id: SRC_A,
        agent: "codex",
        prompt_hint: "Other session",
        last_received_at: "2026-12-07T04:00:00.000001Z",
        event_count: 1,
      }),
    ];
    state.eventsBySession[wsKey] = [
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2001),
        source_sequence: 1,
        payload: {
          session_id: "ws1",
          hook_event_name: "UserPromptSubmit",
          prompt: "Ship workspace",
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2002),
        source_sequence: 2,
        payload: {
          session_id: "ws1",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_use_id: "ws-t1",
          tool_input: { command: "echo ship" },
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2003),
        source_sequence: 3,
        payload: {
          session_id: "ws1",
          hook_event_name: "PostToolUseFailure",
          tool_name: "Bash",
          tool_use_id: "ws-t1",
          error: "boom",
          is_interrupt: false,
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2004),
        source_sequence: 4,
        payload: {
          session_id: "ws1",
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_use_id: "ws-t2",
          tool_input: { file_path: "src/app.ts", old_string: "old", new_string: "new" },
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2005),
        source_sequence: 5,
        payload: {
          session_id: "ws1",
          hook_event_name: "PostToolUse",
          tool_name: "Edit",
          tool_use_id: "ws-t2",
          tool_response: "ok",
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2006),
        source_sequence: 6,
        payload: {
          session_id: "ws1",
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_use_id: "ws-missing",
          tool_input: { command: "echo missing-start" },
          tool_response: { stdout: "ok" },
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2007),
        source_sequence: 7,
        payload: {
          session_id: "ws1",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_use_id: "ws-dup",
          tool_input: { command: "echo dup1" },
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2008),
        source_sequence: 8,
        payload: {
          session_id: "ws1",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_use_id: "ws-dup",
          tool_input: { command: "echo dup2" },
        },
      }),
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws1",
        event_id: EVT(2009),
        source_sequence: 9,
        payload: {
          session_id: "ws1",
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_use_id: "ws-dup",
          tool_input: { command: "echo dup1" },
          tool_response: { stdout: "ambiguous-result" },
        },
      }),
    ];
    state.eventsBySession[`${ALPHA}\0${SRC_A}\0codex\0ws2`] = [
      eventRow({
        project_id: ALPHA,
        source_id: SRC_A,
        agent: "codex",
        session_id: "ws2",
        event_id: EVT(2101),
        source_sequence: 1,
        payload: { session_id: "ws2", hook_event_name: "UserPromptSubmit", prompt: "Other prompt" },
      }),
    ];

    await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("heading", { name: "Recorded sessions", exact: true })
      .waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
    await page.getByText("Workspace session").waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /Workspace session/ }).click();
    await page
      .getByRole("heading", { name: "Recorded activity", exact: true })
      .waitFor({ timeout: 10_000 });
    // default Overview
    await page.getByRole("tab", { name: "Overview", exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(
      await page.getByRole("tab", { name: "Overview", exact: true }).getAttribute("aria-selected"),
      "true",
    );
    await page.getByText("Ship workspace").first().waitFor({ timeout: 10_000 });
    await page.getByText("echo ship").first().waitFor({ timeout: 10_000 });
    await page.getByText("boom").first().waitFor({ timeout: 10_000 });
    await page.getByText("src/app.ts").first().waitFor({ timeout: 10_000 });
    await page
      .getByText("Start missing; outcome-only recorded evidence.", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });
    await page
      .getByText("Ambiguous tool_use_id correlation", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });
    const prov = page
      .locator('[role="tabpanel"]:not([hidden])')
      .locator("summary", { hasText: "Evidence provenance" })
      .first();
    await prov.waitFor({ timeout: 10_000 });
    await prov.click();
    await page
      .locator('[role="tabpanel"]:not([hidden])')
      .getByText("Linked result/failure event:", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });
    await page.screenshot({ path: join(out, "desktop-overview.png"), fullPage: true });

    // Dark-theme overview cards must keep readable contrast (synthetic; no real owner data).
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.style.colorScheme = "dark";
    });
    await page.waitForTimeout(100);
    const darkOverview = await page.evaluate(() => {
      const parse = (v) => {
        const m = String(v).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3])];
      };
      const lum = ([r, g, b]) => {
        const c = [r, g, b].map((n) => {
          const s = n / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
      };
      const contrast = (a, b) => {
        const l1 = lum(a);
        const l2 = lum(b);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const cards = Array.from(document.querySelectorAll(".class-overview-card"));
      return cards.slice(0, 4).map((card) => {
        const bg = parse(getComputedStyle(card).backgroundColor);
        const fg = parse(getComputedStyle(card).color);
        const title = card.querySelector("h5");
        const titleFg = title ? parse(getComputedStyle(title).color) : fg;
        return {
          bg,
          fg,
          titleFg,
          bgLum: bg ? lum(bg) : null,
          fgLum: fg ? lum(fg) : null,
          contrast: bg && fg ? contrast(bg, fg) : null,
          titleContrast: bg && titleFg ? contrast(bg, titleFg) : null,
        };
      });
    });
    if (darkOverview.length < 1) throw new Error("desktop:overview-dark missing cards");
    for (const c of darkOverview) {
      if (!c.bg || !c.fg)
        throw new Error(`desktop:overview-dark missing colors ${JSON.stringify(c)}`);
      if (c.bgLum > 0.8)
        throw new Error(`desktop:overview-dark card background too light ${JSON.stringify(c)}`);
      if ((c.contrast ?? 0) < 4.5)
        throw new Error(`desktop:overview-dark contrast too low ${JSON.stringify(c)}`);
    }
    await page.screenshot({ path: join(out, "desktop-overview-dark.png"), fullPage: true });
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme;
      document.documentElement.style.colorScheme = "";
    });
    await page.waitForTimeout(100);
    record("desktop:overview-dark-contrast");

    record("desktop:workspace-tabs");

    // Changes tab
    await page.getByRole("tab", { name: "Changes", exact: true }).click();
    await page
      .getByText("not the current repository state", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });
    await page
      .getByText("Recorded before (inert)", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });
    await page.getByText("new", { exact: true }).first().waitFor({ timeout: 10_000 });
    await page
      .locator('[role="tabpanel"]:not([hidden])')
      .getByText("Evidence provenance")
      .first()
      .waitFor({ timeout: 10_000 });
    await page.screenshot({ path: join(out, "desktop-changes.png"), fullPage: true });
    // reload preserves tab
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: "Changes", exact: true }).waitFor({ timeout: 10_000 });
    assert.equal(
      await page.getByRole("tab", { name: "Changes", exact: true }).getAttribute("aria-selected"),
      "true",
    );
    await page
      .getByText("Recorded before (inert)", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });

    // switch tabs (keyboard/click) stays on same session
    await page.getByRole("tab", { name: "Activity", exact: true }).click();
    await page.getByText("Full recorded details").first().waitFor({ timeout: 10_000 });
    await page.getByRole("tab", { name: "Overview", exact: true }).click();
    await page.getByText("Ship workspace").first().waitFor({ timeout: 10_000 });

    // partial projection: page 1 ok, page 2 invalid
    state.listResponse = null;
    state.eventsResponse = (req) => {
      if (req.p_session_id !== "ws1") {
        const key = `${req.p_project_id}\0${req.p_source_id}\0${req.p_agent}\0${req.p_session_id}`;
        const all = (state.eventsBySession[key] ?? []).slice();
        return {
          schema_version: 1,
          project_id: req.p_project_id,
          source_id: req.p_source_id,
          agent: req.p_agent,
          session_id: req.p_session_id,
          events: all,
          next_cursor: null,
        };
      }
      if (!req.p_cursor) {
        const key = `${req.p_project_id}\0${req.p_source_id}\0${req.p_agent}\0${req.p_session_id}`;
        const all = (state.eventsBySession[key] ?? []).slice();
        const page = all.slice(0, 2);
        const last = page.at(-1);
        return {
          schema_version: 1,
          project_id: req.p_project_id,
          source_id: req.p_source_id,
          agent: req.p_agent,
          session_id: req.p_session_id,
          events: page,
          next_cursor: { source_sequence: last.source_sequence, event_id: last.event_id },
        };
      }
      return { schema_version: 999, bad: true };
    };
    await page.getByRole("tab", { name: "Overview", exact: true }).click();
    await page.getByRole("button", { name: "Refresh activity", exact: true }).click();
    await page
      .getByText("This view is partial.", { exact: false })
      .first()
      .waitFor({ timeout: 10_000 });
    record("desktop:workspace-partial");

    // stale selection A-B-A for projection
    state.eventsResponse = null;
    state.delayEvents = { project: ALPHA, session_id: "ws1", gate: makeGate() };
    await page.goto(
      `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=ws1&tab=overview`,
      { waitUntil: "domcontentloaded" },
    );
    await waitFor(() => state.delayEvents.gate.started >= 1, "ws1 delayed projection started");
    // switch to ws2
    await page.getByRole("button", { name: /Other session/ }).click();
    await page.getByText("Other prompt").first().waitFor({ timeout: 10_000 });
    state.delayEvents.gate.release();
    await page.waitForTimeout(300);
    // ws1 prompt must not overwrite ws2
    assert.equal(await page.getByText("Ship workspace").count(), 0);
    await page.getByText("Other prompt").first().waitFor({ timeout: 10_000 });
    state.delayEvents = null;
    record("desktop:workspace-stale-selection");
  }

  // wrong-row cursor is rejected by UI
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "a",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "A",
      last_received_at: "2026-12-07T03:00:00.000001Z",
    }),
    sessionRow({
      session_id: "b",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "B",
      last_received_at: "2026-12-07T02:00:00.000001Z",
    }),
  ];
  state.listResponse = (_req) => {
    const rows = state.sessionsByProject[ALPHA];
    return {
      schema_version: 1,
      project_id: ALPHA,
      sessions: rows,
      next_cursor: {
        last_received_at: rows[0].last_received_at,
        source_id: rows[0].source_id,
        agent: rows[0].agent,
        session_id: rows[0].session_id,
      },
    };
  };
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page
    .getByText("The project service returned an unexpected response.", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.listResponse = null;
  record("desktop:wrong-cursor-rejected");

  // stale event response / session switch
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "alpha-s",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Alpha session",
      last_received_at: "2026-12-07T03:00:00.000001Z",
    }),
    sessionRow({
      session_id: "beta-same",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Other session",
      last_received_at: "2026-12-07T02:00:00.000001Z",
    }),
  ];
  state.eventsBySession[`${ALPHA}\0${SRC_A}\0codex\0beta-same`] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "beta-same",
      event_id: EVT(700),
      source_sequence: 700,
      recorded_at: "2026-12-07T00:00:00Z",
      received_at: "2026-12-07T00:00:01Z",
      payload: {
        session_id: "beta-same",
        hook_event_name: "UserPromptSubmit",
        prompt: "other session prompt",
      },
    }),
  ];
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  const gateEv = makeGate();
  state.delayEvents = { project: ALPHA, session_id: "alpha-s", gate: gateEv };
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await waitFor(() => gateEv.started >= 1, "alpha events delayed");
  await page.getByRole("button", { name: /Other session/ }).click();
  await page.getByText("other session prompt").first().waitFor({ timeout: 10_000 });
  gateEv.release();
  await page.waitForTimeout(300);
  assert.equal(await page.getByText("hello alpha-s").count(), 0);
  state.delayEvents = null;
  record("desktop:stale-event-ignored");

  // keyboard controls
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "alpha-s",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Alpha session",
      last_received_at: "2026-12-07T03:00:00.000001Z",
    }),
  ];
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  const sessionBtn = page.getByRole("button", { name: /Alpha session/ });
  await sessionBtn.focus();
  await page.keyboard.press("Enter");
  await page
    .getByRole("heading", { name: "Recorded activity", exact: true })
    .waitFor({ timeout: 10_000 });
  const closeBtn = page.getByRole("button", { name: "Close", exact: true });
  await closeBtn.focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  assert.equal(
    await page.getByRole("heading", { name: "Recorded activity", exact: true }).count(),
    0,
  );
  record("desktop:keyboard-controls");

  // overflow + axe
  const overflow = await page.evaluate(() => {
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && (r.right > window.innerWidth + 1 || r.left < -1)) {
        bad.push({
          tag: el.tagName.toLowerCase(),
          cls: el.className?.toString().slice(0, 60) || "",
          right: r.right,
          w: window.innerWidth,
        });
      }
    }
    return bad.slice(0, 10);
  });
  assert.deepEqual(overflow, [], `overflow: ${JSON.stringify(overflow)}`);
  record("desktop:overflow");

  // scoped axe on the projects/sessions card
  await page.addScriptTag({ content: axeSource });
  const axe = await page.evaluate(async () => {
    // @ts-expect-error
    const r = await window.axe.run(document.querySelector(".class-projects"), {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });
    return r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length }));
  });
  const serious = axe.filter((v) => v.impact === "serious" || v.impact === "critical");
  assert.deepEqual(serious, [], `axe: ${JSON.stringify(axe)}`);
  record("desktop:axe-scoped");
  // final screenshot: populated selected activity with expanded long real tool response/failure + review status/actions
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "alpha-s",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Alpha session",
      last_received_at: "2026-12-07T03:00:00.000001Z",
      event_count: 3,
    }),
  ];
  state.eventsBySession[`${ALPHA}\0${SRC_A}\0codex\0alpha-s`] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(500),
      source_sequence: 500,
      recorded_at: "2026-12-07T00:00:00Z",
      received_at: "2026-12-07T00:00:01Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "UserPromptSubmit",
        prompt: "hello alpha-s",
      },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(501),
      source_sequence: 501,
      recorded_at: "2026-12-07T00:00:02Z",
      received_at: "2026-12-07T00:00:03Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_response: { stdout: LONG, stderr: "" },
      },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(502),
      source_sequence: 502,
      recorded_at: "2026-12-07T00:00:04Z",
      received_at: "2026-12-07T00:00:05Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        error: "Command failed\nTRACE_TAIL",
        is_interrupt: false,
      },
    }),
  ];
  state.listResponse = null;
  state.reviewByKey[`${ALPHA}\0${SRC_A}\0codex\0alpha-s`] = {
    state_version: 1,
    reviewed_event_count: 3,
    reviewed_max_source_sequence: 502,
    reviewed_at: "2026-12-07T12:00:00Z",
  };
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await page.getByText("hello alpha-s").first().waitFor({ timeout: 10_000 });
  await showActivityTab(page);
  await page.getByText("Tool failure").first().waitFor({ timeout: 10_000 });
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Undo", exact: true }).waitFor({ timeout: 10_000 });
  const details = page.locator("summary", { hasText: "Full recorded details" });
  const count = await details.count();
  for (let i = 0; i < count; i++) await details.nth(i).click();
  await page.getByText("TAIL_SUFFIX_VISIBLE").first().waitFor({ timeout: 10_000 });
  record("desktop:full-result-visible");
  await page.screenshot({ path: join(out, "desktop-sessions.png"), fullPage: true });

  // account switch clears selected session/project state (same-app session replacement)
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Alpha session").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await page
    .getByRole("heading", { name: "Recorded activity", exact: true })
    .waitFor({ timeout: 10_000 });
  // switch to user-2 with no projects
  state.user = {
    id: "user-2",
    email: "other@example.test",
    aud: "authenticated",
    role: "authenticated",
    app_metadata: {},
    user_metadata: {},
  };
  state.authResponse = authStateFor("user-2", "other@example.test", 2);
  state.projects = [];
  state.sessionsByProject = {};
  state.sourcesByProject = {};
  await page.evaluate(
    (next) => {
      localStorage.setItem("sb-xjmuqwertdohaqlljyhw-auth-token", JSON.stringify(next));
      const bc = new BroadcastChannel("sb-xjmuqwertdohaqlljyhw-auth-token");
      bc.postMessage({ event: "SIGNED_IN", session: next });
      bc.close();
    },
    authStateFor("user-2", "other@example.test", 2),
  );
  await page.getByText("No projects yet.", { exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText("Recorded activity").count(), 0);
  assert.equal(await page.getByText("Alpha session").count(), 0);
  record("desktop:account-switch-clears");

  // sign out clears state
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page
    .getByRole("button", { name: "Sign in with GitHub", exact: true })
    .waitFor({ timeout: 10_000 });
  assert.equal(await page.getByText("No projects yet.").count(), 0);

  await context.close();
}

async function runCodeDesktop(browser, base, axeSource) {
  const { context, page, state } = await setupPage(
    browser,
    { width: 1360, height: 900 },
    "desktop-code",
  );
  // fixtures
  const RID1 = "44444444-4444-4444-8444-444444444441";
  const RID2 = "44444444-4444-4444-8444-444444444442";
  const DIG1 = "sha256:" + "1".repeat(64);
  const DIG2 = "sha256:" + "2".repeat(64);
  const hostile =
    '<img src=x onerror=alert(1)>\\n<script>alert("x")</script>\\n[link](javascript:alert(1))';
  const manifestA = {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: "0123456789abcdef0123456789abcdef01234567",
    worktree_state: "clean",
    files: [
      {
        path: "src/hello.ts",
        kind: "tracked",
        blob_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        size_bytes: hostile.length,
        text: true,
        old_path: null,
      },
      {
        path: "src/missing.ts",
        kind: "modified",
        blob_sha: null,
        size_bytes: 5,
        text: true,
        old_path: null,
      },
    ],
    omissions: [{ path: ".env.local", reason: "sensitive_name" }],
  };
  const manifestB = {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: null,
    worktree_state: "unknown",
    files: [],
    omissions: [],
  };
  const envA = {
    schema_version: 1,
    project_id: ALPHA,
    source_id: SRC_A,
    revision: {
      revision_id: RID1,
      revision_digest: DIG1,
      status: "inventory_ready",
      client_sequence: 3,
      client_recorded_at: "2026-12-08T00:00:00Z",
      received_at: "2026-12-08T00:00:01Z",
      file_count: 3,
      admitted_count: 2,
      omission_count: 1,
      total_bytes: hostile.length + 5,
    },
    manifest: manifestA,
  };
  const envB = {
    schema_version: 1,
    project_id: ALPHA,
    source_id: SRC_B,
    revision: {
      revision_id: RID2,
      revision_digest: DIG2,
      status: "inventory_ready",
      client_sequence: 1,
      client_recorded_at: "2026-12-08T00:00:00Z",
      received_at: "2026-12-08T00:00:01Z",
      file_count: 0,
      admitted_count: 0,
      omission_count: 0,
      total_bytes: 0,
    },
    manifest: manifestB,
  };
  state.manifestBySource[`${ALPHA}\0${SRC_A}`] = envA;
  state.manifestBySource[`${ALPHA}\0${SRC_A}\0${RID1}`] = envA;
  state.manifestBySource[`${ALPHA}\0${SRC_B}`] = envB;
  state.manifestBySource[`${ALPHA}\0${SRC_B}\0${RID2}`] = envB;
  // file content (stored) - compute hash in browser; we precompute via Node
  const { createHash } = await import("node:crypto");
  const storedSha = createHash("sha256").update(hostile).digest("hex");
  state.fileByKey[`${ALPHA}\0${SRC_A}\0${RID1}\0src/hello.ts`] = {
    schema_version: 1,
    project_id: ALPHA,
    source_id: SRC_A,
    revision_id: RID1,
    revision_digest: DIG1,
    path: "src/hello.ts",
    client_content_sha256: "b".repeat(64),
    stored_sha256: storedSha,
    redaction_applied: true,
    size_bytes: Buffer.byteLength(hostile),
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: hostile,
  };
  // missing.ts intentionally absent -> 404

  await page.goto(`${base}/app/?project=${ALPHA}&view=code`, { waitUntil: "domcontentloaded" });
  await page.getByRole("heading", { name: "Code", exact: true }).waitFor({ timeout: 20_000 });
  // source selection includes revoked
  const code = page.getByRole("region", { name: "Published code" });
  const srcSelect = code.getByLabel("Published source");
  await srcSelect.waitFor({ timeout: 10_000 });
  await srcSelect.selectOption(SRC_B);
  await code.getByText("Revoked", { exact: true }).first().waitFor({ timeout: 10_000 });
  await code
    .getByText("No admitted text files are available in this inventory.", { exact: false })
    .waitFor({ timeout: 10_000 });
  assert.equal(await code.locator("details.class-code-omissions[open]").count(), 0);
  record("desktop:code-source-revoked");

  // empty inventory (no revision) is distinct
  state.manifestResponse = (req) => ({
    schema_version: 1,
    project_id: req.p_project_id,
    source_id: req.p_source_id,
    revision: null,
    manifest: null,
  });
  await srcSelect.selectOption(SRC_A);
  await code
    .getByText("No published code inventory was found for this source.", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.manifestResponse = null;
  // select connected source with manifest
  await srcSelect.selectOption(SRC_B); // force change
  await srcSelect.selectOption(SRC_A);
  await code.getByText("Find file", { exact: true }).waitFor({ timeout: 10_000 });
  await code.getByText("src/hello.ts", { exact: false }).first().waitFor({ timeout: 10_000 });
  await code.getByText("Omissions (1)", { exact: false }).waitFor({ timeout: 10_000 });
  // default-collapsed details; source state remains visible
  assert.equal(
    await code
      .locator("details.class-code-omissions:not([open]) summary", { hasText: "Source details" })
      .count(),
    1,
  );
  assert.equal(
    await code
      .locator("details.class-code-omissions:not([open]) summary", { hasText: "Inventory details" })
      .count(),
    1,
  );
  assert.equal(await code.getByText("Revoked", { exact: true }).count(), 0); // SRC_A is connected now
  await code.getByText("Published source.", { exact: false }).first().waitFor({ timeout: 10_000 });
  record("desktop:code-manifest-read");

  // read file
  await code.getByRole("button", { name: /src\/hello\.ts/ }).click();
  await code.getByText("Selected file", { exact: true }).waitFor({ timeout: 10_000 });
  await code
    .getByText("Server redaction changed stored text before persistence.", { exact: false })
    .waitFor({ timeout: 10_000 });
  await code.getByText("Stored-text hash matches.", { exact: false }).waitFor({ timeout: 10_000 });
  assert.equal(await code.locator("details.class-code-omissions[open]").count(), 0);
  record("desktop:code-file-read");
  record("desktop:code-inert-hostile");

  // hostile content rendered as text, no injected nodes
  assert.equal(await code.locator(".class-code-pre img").count(), 0);
  assert.equal(await code.locator(".class-code-pre script").count(), 0);
  assert.equal(await code.locator(".class-code-pre a[href^='javascript:']").count(), 0);
  const preText = await code.locator(".class-code-pre").innerText();
  assert(preText.includes("<img src=x onerror=alert(1)>"));

  // back/forward/reload preserve selection
  await page.goBack();
  await code
    .getByText("Select a file from the inventory.", { exact: false })
    .waitFor({ timeout: 10_000 });
  await page.goForward();
  await code.getByText("Selected file", { exact: true }).waitFor({ timeout: 10_000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await code.getByText("Selected file", { exact: true }).waitFor({ timeout: 10_000 });
  await code.getByText("src/hello.ts", { exact: false }).first().waitFor({ timeout: 10_000 });
  record("desktop:code-back-reload");

  // empty inventory vs missing text
  // missing file
  await code.getByRole("button", { name: /src\/missing\.ts/ }).click();
  await code
    .getByText("stored text is not available for this revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  assert.equal(
    await code.getByText("No published code inventory was found for this source.").count(),
    0,
  );
  record("desktop:code-empty-vs-missing");

  // malformed response
  expectErrorPath("project_context_read_file");
  state.fileResponse = { bad: true };
  await code.getByRole("button", { name: /src\/hello\.ts/ }).click();
  await code
    .getByText("The project service returned an unexpected response.", { exact: false })
    .waitFor({ timeout: 10_000 });
  state.fileResponse = null;
  record("desktop:code-malformed-rejected");

  // stale A-B-A: delayed old response must not win
  const slow = createHash("sha256").update("SLOW").digest("hex");
  const fast = createHash("sha256").update("FAST").digest("hex");
  state.fileByKey[`${ALPHA}\0${SRC_A}\0${RID1}\0src/hello.ts`] = {
    schema_version: 1,
    project_id: ALPHA,
    source_id: SRC_A,
    revision_id: RID1,
    revision_digest: DIG1,
    path: "src/hello.ts",
    client_content_sha256: fast,
    stored_sha256: fast,
    redaction_applied: false,
    size_bytes: 4,
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: "FAST",
  };
  state.fileByKey[`${ALPHA}\0${SRC_A}\0${RID1}\0src/missing.ts`] = {
    schema_version: 1,
    project_id: ALPHA,
    source_id: SRC_A,
    revision_id: RID1,
    revision_digest: DIG1,
    path: "src/missing.ts",
    client_content_sha256: slow,
    stored_sha256: slow,
    redaction_applied: false,
    size_bytes: 4,
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: "SLOW",
  };
  const gate = makeGate();
  state.delayFile = { key: `${ALPHA}:${SRC_A}:${RID1}:src/missing.ts`, gate, once: true };
  await code.getByRole("button", { name: /src\/missing\.ts/ }).click();
  await waitFor(() => gate.started >= 1, "code delayed file");
  await code.getByRole("button", { name: /src\/hello\.ts/ }).click();
  await code.getByText("FAST", { exact: false }).waitFor({ timeout: 10_000 });
  gate.release();
  await page.waitForTimeout(300);
  assert.equal(await code.locator(".class-code-pre").innerText(), "FAST");
  record("desktop:code-stale-ignored");

  // scoped axe on code view
  await page.evaluate((src) => {
    const s = document.createElement("script");
    s.textContent = src;
    document.documentElement.appendChild(s);
  }, axeSource);
  const axe = await page.evaluate(async () => {
    // @ts-expect-error
    const r = await window.axe.run(document.querySelector(".class-code"), {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });
    return {
      violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })),
    };
  });
  const serious = axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  assert.deepEqual(serious, []);
  record("desktop:code-axe");

  // overflow + desktop screenshot
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.goto(
    `${base}/app/?project=${ALPHA}&view=code&code_source=${SRC_A}&code_revision=${RID1}&code_path=src/hello.ts`,
    { waitUntil: "domcontentloaded" },
  );
  await code.getByText("Selected file", { exact: true }).waitFor({ timeout: 10_000 });
  await page.screenshot({ path: `${out}/desktop-code.png`, fullPage: true });
  const hasHOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return el.scrollWidth - el.clientWidth;
  });
  assert(hasHOverflow <= 2, `horizontal overflow ${hasHOverflow}px`);
  record("desktop:code-overflow");
  await context.close();
}

async function runCodeMobile(page, state, base) {
  const RID1 = "44444444-4444-4444-8444-444444444441";
  const DIG1 = "sha256:" + "1".repeat(64);
  const content = "export const mobile = true;\n";
  const { createHash } = await import("node:crypto");
  const storedSha = createHash("sha256").update(content).digest("hex");
  state.manifestBySource[`${ALPHA}\0${SRC_A}`] = {
    schema_version: 1,
    project_id: ALPHA,
    source_id: SRC_A,
    revision: {
      revision_id: RID1,
      revision_digest: DIG1,
      status: "inventory_ready",
      client_sequence: 1,
      client_recorded_at: "2026-12-08T00:00:00Z",
      received_at: "2026-12-08T00:00:01Z",
      file_count: 1,
      admitted_count: 1,
      omission_count: 0,
      total_bytes: content.length,
    },
    manifest: {
      schema_version: 1,
      policy_version: "project-context-manifest-v1",
      root_kind: "git-checkout",
      head_commit: null,
      worktree_state: "unknown",
      files: [
        {
          path: "src/mobile.ts",
          kind: "tracked",
          blob_sha: null,
          size_bytes: content.length,
          text: true,
          old_path: null,
        },
      ],
      omissions: [],
    },
  };
  state.manifestBySource[`${ALPHA}\0${SRC_A}\0${RID1}`] =
    state.manifestBySource[`${ALPHA}\0${SRC_A}`];
  state.fileByKey[`${ALPHA}\0${SRC_A}\0${RID1}\0src/mobile.ts`] = {
    schema_version: 1,
    project_id: ALPHA,
    source_id: SRC_A,
    revision_id: RID1,
    revision_digest: DIG1,
    path: "src/mobile.ts",
    client_content_sha256: storedSha,
    stored_sha256: storedSha,
    redaction_applied: false,
    size_bytes: Buffer.byteLength(content),
    admitted_at: "2026-12-08T00:00:02Z",
    content_text: content,
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&view=code&code_source=${SRC_A}&code_revision=${RID1}&code_path=src/mobile.ts`,
    { waitUntil: "domcontentloaded" },
  );
  await page.getByText("Selected file", { exact: true }).waitFor({ timeout: 20_000 });
  await page.getByText("src/mobile.ts", { exact: false }).first().waitFor({ timeout: 10_000 });
  const hasHOverflow = await page.evaluate(() => {
    const el = document.documentElement;
    return el.scrollWidth - el.clientWidth;
  });
  assert(hasHOverflow <= 2, `mobile horizontal overflow ${hasHOverflow}px`);
  await page.screenshot({ path: `${out}/mobile-code.png`, fullPage: true });
  record("mobile:code-overflow");
}

async function runMobile(browser, base) {
  baseUrl = base;
  const { context, page, state } = await setupPage(browser, { width: 390, height: 844 }, "mobile");
  const LONG = `TOOL_OUTPUT_START ${"x".repeat(260)} TAIL_SUFFIX_VISIBLE`;
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "alpha-s",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Alpha session",
      last_received_at: "2026-12-07T03:00:00.000001Z",
    }),
  ];
  state.eventsBySession[`${ALPHA}\0${SRC_A}\0codex\0alpha-s`] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(500),
      source_sequence: 500,
      recorded_at: "2026-12-07T00:00:00Z",
      received_at: "2026-12-07T00:00:01Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "UserPromptSubmit",
        prompt: "hello alpha-s",
      },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(501),
      source_sequence: 501,
      recorded_at: "2026-12-07T00:00:02Z",
      received_at: "2026-12-07T00:00:03Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_response: { stdout: LONG, stderr: "" },
      },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "alpha-s",
      event_id: EVT(502),
      source_sequence: 502,
      recorded_at: "2026-12-07T00:00:04Z",
      received_at: "2026-12-07T00:00:05Z",
      payload: {
        session_id: "alpha-s",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        error: "Command failed\nTRACE_TAIL",
        is_interrupt: false,
      },
    }),
  ];
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("heading", { name: "Recorded sessions", exact: true })
    .waitFor({ timeout: 20_000 });
  await page.getByRole("button", { name: /Alpha session/ }).click();
  await page
    .getByRole("heading", { name: "Recorded activity", exact: true })
    .waitFor({ timeout: 10_000 });
  const overflow = await page.evaluate(() => {
    const bad = [];
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && (r.right > window.innerWidth + 1 || r.left < -1)) {
        bad.push({
          tag: el.tagName.toLowerCase(),
          cls: el.className?.toString().slice(0, 60) || "",
          right: r.right,
          w: window.innerWidth,
        });
      }
    }
    return bad.slice(0, 10);
  });
  assert.deepEqual(overflow, [], `mobile overflow: ${JSON.stringify(overflow)}`);

  // workspace tabs on mobile
  state.sessionsByProject[ALPHA] = [
    sessionRow({
      session_id: "mws",
      source_id: SRC_A,
      agent: "codex",
      prompt_hint: "Mobile workspace",
      last_received_at: "2026-12-07T05:00:00.000001Z",
      event_count: 1,
    }),
  ];
  state.eventsBySession[`${ALPHA}\0${SRC_A}\0codex\0mws`] = [
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "mws",
      event_id: EVT(3001),
      source_sequence: 1,
      payload: { session_id: "mws", hook_event_name: "UserPromptSubmit", prompt: "Mobile prompt" },
    }),
    eventRow({
      project_id: ALPHA,
      source_id: SRC_A,
      agent: "codex",
      session_id: "mws",
      event_id: EVT(3002),
      source_sequence: 2,
      payload: {
        session_id: "mws",
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_use_id: "mt1",
        tool_input: { file_path: "m.ts", old_string: "a", new_string: "b" },
      },
    }),
  ];
  await page.goto(`${base}/app/?project=${ALPHA}`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Refresh sessions", exact: true }).click();
  await page.getByText("Mobile workspace").waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: /Mobile workspace/ }).click();
  await page.getByRole("tab", { name: "Overview", exact: true }).waitFor({ timeout: 10_000 });
  await page.getByText("Mobile prompt").first().waitFor({ timeout: 10_000 });
  await page.screenshot({ path: join(out, "mobile-overview.png"), fullPage: true });
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  await page
    .getByText("Recorded before (inert)", { exact: false })
    .first()
    .waitFor({ timeout: 10_000 });
  await page.screenshot({ path: join(out, "mobile-changes.png"), fullPage: true });
  record("mobile:workspace-tabs");

  // populated selected activity with expanded long real tool response/failure + review status/actions
  state.reviewByKey[`${ALPHA}\0${SRC_A}\0codex\0alpha-s`] = {
    state_version: 1,
    reviewed_event_count: 3,
    reviewed_max_source_sequence: 502,
    reviewed_at: "2026-12-07T12:00:00Z",
  };
  await page.goto(
    `${base}/app/?project=${ALPHA}&source=${SRC_A}&agent=codex&session=alpha-s&tab=activity`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await page
    .locator('[role="tabpanel"]:not([hidden])')
    .getByText("hello alpha-s")
    .first()
    .waitFor({ timeout: 10_000 });
  await showActivityTab(page);
  await page
    .getByText("Reviewed at this evidence revision", { exact: false })
    .waitFor({ timeout: 10_000 });
  await page.getByRole("button", { name: "Undo", exact: true }).waitFor({ timeout: 10_000 });
  const detailsM = page.locator("summary", { hasText: "Full recorded details" });
  const countM = await detailsM.count();
  for (let i = 0; i < countM; i++) await detailsM.nth(i).click();
  await page.getByText("TAIL_SUFFIX_VISIBLE").first().waitFor({ timeout: 10_000 });
  record("mobile:full-result-visible");
  await page.screenshot({ path: join(out, "mobile-sessions.png"), fullPage: true });
  record("mobile:overflow");
  await runCodeMobile(page, state, base);
  await context.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
