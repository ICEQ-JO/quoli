import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("app.quoli.cc's content security policy allows exactly the app page's inline scripts", () => {
  // Vercel builds on Linux (LF); a Windows checkout may have CRLF, which would change the hash.
  const html = readFileSync("web/studio/index.html", "utf8").replace(/\r\n/g, "\n");
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    (m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`,
  );
  const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
  const csp: string = vercel.headers
    .find((h: { has?: { value: string }[] }) => h.has?.[0]?.value === "app.quoli.cc")
    .headers.find((h: { key: string }) => h.key === "Content-Security-Policy").value;
  const scriptSrc = csp.split(";").find((d) => d.trim().startsWith("script-src")) ?? "";
  for (const hash of inline) assert.ok(scriptSrc.includes(hash), `script-src lacks ${hash}`);
  assert.equal(scriptSrc.match(/'sha256-/g)?.length ?? 0, inline.length);
  // The page reads Quoli on this computer, and nothing else.
  assert.match(csp, /connect-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("the new app host keeps root and deep links inside the isolated app", () => {
  const vercel = JSON.parse(readFileSync("vercel.json", "utf8"));
  const host = "app.quoli.cc";
  const appRoutes = vercel.rewrites.filter(
    (r: { has?: { value: string }[] }) => r.has?.[0]?.value === host,
  );
  assert.deepEqual(
    appRoutes.map((r: { source: string; destination: string }) => [r.source, r.destination]),
    [
      ["/", "/studio/index.html"],
      ["/:path*", "/studio/index.html"],
    ],
  );
  const home = vercel.redirects.find((r: { source: string }) => r.source === "/");
  assert.equal(home.destination, "/landing/");
  assert.equal(home.missing[0].value, host);
  for (const source of ["/studio", "/studio/:path*"]) {
    const redirect = vercel.redirects.find((r: { source: string }) => r.source === source);
    assert.equal(redirect.missing[0].value, host);
    assert.ok(redirect.destination.startsWith(`https://${host}/`));
  }
});
