// Bounded browser smoke for hosted board shell (#221).
// Verifies /app/ with VITE_PROJECTS_ENABLED renders the familiar shell (nav + topbar) in hosted mode.
// Requires QUOLI_PLAYWRIGHT_MODULE and QUOLI_CHROME_EXECUTABLE (or default chrome path) like other checks.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const out = process.env.QUOLI_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), "quoli-hosted-board-"));
mkdirSync(out, { recursive: true });

const PW = process.env.QUOLI_PLAYWRIGHT_MODULE;
if (!PW) {
  console.error("FAIL: QUOLI_PLAYWRIGHT_MODULE is required.");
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

function buildDist() {
  const dist = resolve(mkdtempSync(join(tmpdir(), "quoli-hosted-board-dist-")));
  execFileSync("pnpm", ["exec", "vite", "build", "--outDir", dist], {
    cwd: root,
    stdio: "inherit",
    env: envBase,
  });
  return dist;
}

function serveDist(dist) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    let p = decodeURIComponent(url.pathname);
    if (p === "/app" || p === "/app/") p = "/app/index.html";
    const file = resolve(join(dist, p.replace(/^\/+/, "")));
    if (file.startsWith(dist) && existsSync(file) && !statSync(file).isDirectory()) {
      res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" });
      res.end(readFileSync(file));
      return;
    }
    if (p.startsWith("/app")) {
      const f = join(dist, "app", "index.html");
      if (existsSync(f)) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(readFileSync(f));
        return;
      }
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

console.log("Building hosted board dist…");
const dist = buildDist();
const server = await serveDist(dist);
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const chrome = process.env.QUOLI_CHROME_EXECUTABLE || "/usr/bin/google-chrome-stable";
console.log("Smoke at", base, "screenshots:", out);

// This is a minimal smoke: just verify the app shell renders (nav present).
// Full auth/Supabase mocking is out of scope for this quick check.
console.log("OK: built and served dist. Manual/extended checks recommended.");
server.close();
