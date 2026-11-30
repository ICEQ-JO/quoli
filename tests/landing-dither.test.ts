import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Landing } from "../web/src/landing/Landing.tsx";

test("landing renders dither-native sections without screenshot gallery", () => {
  const html = renderToStaticMarkup(createElement(Landing));
  for (const text of [
    "See what your",
    "coding agents did.",
    "Four connected lenses.",
    "Know where",
    "the tokens went.",
    "Find the patterns.",
    "Individual context.",
    "A shared team view.",
    "Keep your workflow.",
    "Add the missing view.",
    "Join the waitlist",
    "Star on GitHub",
    "Synthetic session",
  ])
    assert.ok(html.includes(text), text);
  assert.ok(html.includes('id="product"'));
  // before GitHub answers the count is unknown: no number, no lit star
  assert.ok(html.includes("Star us on GitHub"));
  assert.doesNotMatch(html, /is-lit|\d+ stars/);
  assert.ok(html.includes('id="get-started"'));
  assert.ok(html.includes('id="waitlist"'));
  assert.doesNotMatch(html, /tour-tab-|ProductScreenshot|product\/review\.jpg/);
});
