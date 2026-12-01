// Browser acceptance for the real app. Requires a separately running, isolated synthetic demo.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const base = new URL(process.env.QUOLI_TEST_URL ?? "http://127.0.0.1:4792");
assert.equal(base.hostname, "127.0.0.1", "Use a loopback synthetic demo only");
const home = resolve(process.env.QUOLI_HOME ?? "");
const fromTemp = relative(tmpdir(), home);
assert(
  fromTemp && !fromTemp.startsWith("..") && !resolve(home).endsWith("/.quoli"),
  "Set QUOLI_HOME to the isolated demo directory under the temporary directory",
);
const token = readFileSync(join(home, "token"), "utf8").trim();
const headers = { "X-Quoli-Token": token };
const get = async (path) => {
  const response = await fetch(new URL(path, base), { headers });
  assert(response.ok, `${path}: ${response.status}`);
  return response.json();
};
const projects = await get("/api/projects");
const sessions = await get("/api/sessions");
assert(
  projects.length && projects.every((p) => !relative(home, p.root).startsWith("..")),
  "Every project must be inside the isolated demo home",
);
assert(
  sessions.length >= 2 && sessions.every((s) => s.id.startsWith("demo-")),
  "Demo-only sessions required",
);
const settings = await get("/api/settings");
assert.equal(settings.settings.livePrices, false, "Disable live pricing before starting the demo");
const { chromium } = await import(process.env.QUOLI_PLAYWRIGHT_MODULE ?? "playwright-core");
const browser = await chromium.launch({
  executablePath: process.env.QUOLI_CHROME ?? "/usr/bin/google-chrome-stable",
  headless: true,
});
const out = process.env.QUOLI_SCREENSHOT_DIR ?? mkdtempSync(join(tmpdir(), "quoli-v2-browser-"));
mkdirSync(out, { recursive: true });
const results = [];
const accessibility = [];
try {
  const primary = sessions.find((s) => s.id === "demo-refunds") ?? sessions[0];
  const secondary = sessions.find((s) => s.projectId === primary.projectId && s.id !== primary.id);
  assert(secondary, "Two sessions in one project exercise identity switching");
  for (const [width, theme] of [
    [1440, "dark"],
    [390, "light"],
  ]) {
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 900 },
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    const errors = [];
    const external = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin === base.origin) return route.continue();
      external.push(url.origin);
      return route.abort();
    });
    await page.addInitScript(
      ({ token, theme }) => {
        localStorage.setItem("quoli.token", token);
        localStorage.setItem("quoli.theme", theme);
      },
      { token, theme },
    );
    const visit = async (name, path, selector) => {
      await page.goto(new URL(path, base).href);
      await page.locator(selector).first().waitFor({ timeout: 60000 });
      await page.evaluate(() => document.fonts.ready);
      if (process.env.QUOLI_AXE === "1") {
        await page.addScriptTag({ path: resolve("node_modules/axe-core/axe.min.js") });
        const violations = await page.evaluate(async () =>
          (
            await window.axe.run(document, {
              runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
            })
          ).violations.map((v) => ({
            id: v.id,
            impact: v.impact,
            targets: v.nodes.map((n) => n.target),
          })),
        );
        accessibility.push(...violations.map((violation) => ({ page: name, width, ...violation })));
      }
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `${name} overflow at ${width}`,
      );
      if (process.env.QUOLI_CAPTURE === "1")
        await page.screenshot({ path: join(out, `${width}-${theme}-${name}.png`) });
      results.push({ width, theme, page: name });
      console.log(`${width} ${name} passed`);
    };
    const hit = async (locator, label) => {
      await locator.waitFor();
      const metrics = await locator.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const target = document.elementFromPoint(
          r.x + Math.min(r.width / 2, 100),
          r.y + Math.min(r.height / 2, 15),
        );
        return {
          top: r.top,
          bottom: r.bottom,
          visible:
            r.top >= 0 &&
            r.bottom <= innerHeight &&
            r.width > 0 &&
            (target === el || el.contains(target)),
        };
      });
      assert(metrics.visible, `${label} hidden or covered at ${width}: ${JSON.stringify(metrics)}`);
      results.push({ width, action: label, ...metrics });
    };
    const capture = async (name) => {
      if (process.env.QUOLI_CAPTURE === "1")
        await page.screenshot({ path: join(out, `${width}-${theme}-${name}.png`) });
    };
    await visit("home", "/", ".home-page");
    await hit(page.locator(".home-review-cta").first(), "first review action");
    await page.locator(".nav-search").focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByRole("dialog").count(), 0);
    await visit("project", `/projects/${primary.projectId}`, ".project-overview");
    await page.getByRole("tab", { name: "Sessions", exact: true }).click();
    await page.getByRole("heading", { name: "Recorded sessions", exact: true }).waitFor();
    await page.goBack();
    await page.locator(".project-overview").waitFor();
    await visit("sessions", "/sessions", ".sessions-page");
    await page.locator("#s-q").fill("not-a-real-session-xyz");
    await page.getByText("No session matches these filters", { exact: true }).waitFor();
    await visit("projects", "/projects", ".projects-page");
    for (const [lens, selector] of [
      ["summary", ".summary"],
      ["review", ".rv-line"],
      ["agents", ".agents-lens"],
      ["map", ".code-exploration"],
      ["git", ".g-history-head"],
      ["infra", ".infra-service-row"],
    ]) {
      await visit(
        lens,
        `/projects/${primary.projectId}/sessions/${primary.id}?lens=${lens}`,
        selector,
      );
      assert.equal(
        await page.locator(".session-head h1").getAttribute("title"),
        primary.title,
        `Wrong session in ${lens}`,
      );
      if (lens === "review") {
        await hit(page.locator(".rv-line").first(), "first diff evidence");
        await page.locator(".rv-detail .rv-check input").first().check();
        assert(
          await page.evaluate(
            (id) => JSON.parse(localStorage.getItem(`quoli.reviewed.${id}`) ?? "[]").length > 0,
            primary.id,
          ),
        );
        const otherPath = `/projects/${secondary.projectId}/sessions/${secondary.id}?lens=review`;
        await page.evaluate((path) => {
          history.pushState(null, "", path);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, otherPath);
        await page.waitForFunction(
          (title) => document.querySelector(".session-head h1")?.title === title,
          secondary.title,
        );
        assert.equal(
          await page.evaluate((id) => localStorage.getItem(`quoli.reviewed.${id}`), secondary.id),
          null,
        );
      }
      if (lens === "map") {
        await page.locator(".cx-overview-actions button").first().click();
        await hit(page.locator(".source-first .rd-line").first(), "first source line");
        await capture("source-selected");
        await page.getByRole("button", { name: "Explore connections", exact: true }).click();
        await page.locator(".cx-board").waitFor();
        await page.getByRole("button", { name: "Read source", exact: true }).click();
        await page.locator(".source-first .rd-code").waitFor();
      }
      if (lens === "git") {
        await page.locator(".g-row:not(.worktree)").first().click();
        await hit(page.locator(".g-detail-subject"), "selected commit");
        await capture("commit-selected");
      }
      if (lens === "infra") {
        await page.locator(".infra-service-row").first().click();
        const config = page.getByRole("button", { name: "Open config in Code", exact: true });
        await hit(config, "selected service config action");
        await capture("service-selected");
        await config.click();
        await page.locator(".source-first .rd-code").waitFor();
        assert(page.url().includes("lens=map"));
      }
    }
    await visit(
      "other-session",
      `/projects/${secondary.projectId}/sessions/${secondary.id}?lens=summary`,
      ".summary",
    );
    assert.equal(await page.locator(".session-head h1").getAttribute("title"), secondary.title);
    await visit("analytics", "/usage", ".spend-chart");
    await visit("trends", "/usage?view=trends", ".analysis-nav");
    for (const section of ["general", "appearance", "data", "sync", "prices", "alerts"]) {
      await visit(`settings-${section}`, `/settings/${section}`, ".settings-body");
    }
    assert.deepEqual(errors, [], `Browser exceptions at ${width}`);
    assert.deepEqual(external, [], `External requests at ${width}`);
    await context.close();
  }
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(join(out, "accessibility.json"), JSON.stringify(accessibility, null, 2));
  assert.deepEqual(accessibility, [], `Accessibility findings: ${JSON.stringify(accessibility)}`);
  const routes = results.filter((r) => r.page).length;
  console.log(
    `${routes} route/viewport and ${results.length - routes} action geometry checks passed; plus project Back, keyboard search, session identity, review persistence and network checks. Results: ${out}`,
  );
} finally {
  await browser.close();
}
