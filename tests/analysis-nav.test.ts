import assert from "node:assert/strict";
import { test } from "node:test";

test("insights redirect and analysis view links preserve shared context", async () => {
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  const windowDesc = Object.getOwnPropertyDescriptor(globalThis, "window");
  const historyDesc = Object.getOwnPropertyDescriptor(globalThis, "history");
  const storageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { pathname: "/usage", search: "", hash: "", hostname: "127.0.0.1" },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
  });
  Object.defineProperty(globalThis, "history", {
    configurable: true,
    value: { replaceState() {}, pushState() {} },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  try {
    const { analysisHref, insightsRedirect } = await import(
      "../web/src/components/AnalysisNav.tsx"
    );
    const { parseRoute } = await import("../web/src/router.ts");

    assert.equal(
      insightsRedirect("?days=7&agent=codex&project=p1&model=gpt-5&zone=UTC"),
      "/usage?days=7&agent=codex&project=p1&model=gpt-5&zone=UTC&view=trends",
    );
    assert.equal(insightsRedirect(""), "/usage?view=trends");
    assert.equal(insightsRedirect("?view=spend&days=30"), "/usage?view=trends&days=30");

    const search = "?days=90&agent=claude-code&project=p1&model=claude-opus-4-6";
    assert.equal(analysisHref("trends", search), `/usage?${search.slice(1)}&view=trends`);
    assert.equal(analysisHref("spend", `${search}&view=trends`), `/usage?${search.slice(1)}`);
    assert.equal(analysisHref("spend", ""), "/usage");

    assert.deepEqual(parseRoute("/insights"), { name: "insights" });
    assert.deepEqual(parseRoute("/usage"), { name: "usage" });
  } finally {
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
    if (windowDesc) Object.defineProperty(globalThis, "window", windowDesc);
    else Reflect.deleteProperty(globalThis, "window");
    if (historyDesc) Object.defineProperty(globalThis, "history", historyDesc);
    else Reflect.deleteProperty(globalThis, "history");
    if (storageDesc) Object.defineProperty(globalThis, "localStorage", storageDesc);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
