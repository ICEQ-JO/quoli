import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement, type KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { zeroTokens } from "../shared/model.ts";
import { chartKeys } from "../web/src/components/chart-keys.ts";
import { SpendChart } from "../web/src/components/SpendChart.tsx";

test("90-day spend chart has one tab entry and keeps unknown cost explicit", () => {
  const days = Array.from({ length: 90 }, (_, i) => ({
    date: new Date(Date.UTC(2026, 7, i + 1)).toISOString().slice(0, 10),
    tokens: { ...zeroTokens(), input: 10 },
    usd: null,
  }));
  const html = renderToStaticMarkup(createElement(SpendChart, { days }));
  assert.equal((html.match(/tabindex="0"/g) ?? []).length, 1);
  assert.equal((html.match(/tabindex="-1"/g) ?? []).length, 89);
  assert.equal((html.match(/Unpriced, no list price/g) ?? []).length, 90);
  assert.doesNotMatch(html, /\$0/);
  assert.match(
    html,
    /90-day period\. Arrow keys inspect dates; use Analytics for filters and day detail\./,
  );
});

test("90-day chart arrows explore within bounds; Tab and activation keep native behavior", () => {
  let focused = 89;
  let prevented = false;
  const buttons = Array.from({ length: 90 }, (_, i) => ({
    focus: () => {
      focused = i;
    },
  }));
  const press = (key: string) => {
    prevented = false;
    chartKeys(
      {
        key,
        preventDefault: () => {
          prevented = true;
        },
        currentTarget: { parentElement: { querySelectorAll: () => buttons } },
      } as unknown as KeyboardEvent<HTMLButtonElement>,
      focused,
      buttons.length,
    );
  };
  press("ArrowRight");
  assert.equal(focused, 89);
  assert.ok(prevented);
  for (let i = 88; i >= 0; i--) {
    press("ArrowLeft");
    assert.equal(focused, i);
  }
  press("ArrowLeft");
  assert.equal(focused, 0);
  press("End");
  assert.equal(focused, 89);
  press("Home");
  assert.equal(focused, 0);
  for (const key of ["Tab", "Enter", " "]) {
    press(key);
    assert.equal(prevented, false);
    assert.equal(focused, 0);
  }
});
