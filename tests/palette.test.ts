import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("project palette explains the recorded-search minimum before any query runs", async () => {
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  const window = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { hostname: "127.0.0.1", pathname: "/", hash: "" },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { addEventListener() {} },
  });
  try {
    const { PaletteView } = await import("../web/src/components/Palette.tsx");
    const props = { items: [], close() {}, placeholder: "Search" };
    const project = renderToStaticMarkup(
      createElement(PaletteView, { ...props, remote: async () => [] }),
    );
    assert.match(
      project,
      /Type at least 2 characters to search recorded prompts, commands and errors/,
    );
    assert.match(project, /No local matches\. Recorded evidence search is incomplete/);
    assert.doesNotMatch(project, /Nothing matches/);
    const navigation = renderToStaticMarkup(createElement(PaletteView, props));
    assert.match(navigation, /This computer · navigation, projects and session titles/);
    assert.doesNotMatch(
      navigation,
      /Type at least 2 characters|Recorded evidence search is incomplete/,
    );
  } finally {
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
    if (window) Object.defineProperty(globalThis, "window", window);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
