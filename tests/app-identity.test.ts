import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AGENT_NAMES } from "../shared/model.ts";
import { Mark } from "../web/src/components/Mark.tsx";

test("the shared mark keeps its geometry at both sizes and inherits theme colour", () => {
  const full = renderToStaticMarkup(createElement(Mark));
  const small = renderToStaticMarkup(createElement(Mark, { small: true }));
  const geometry = full.match(/d="([^"]+)" fill=/)?.[1];
  assert.ok(geometry);
  assert.equal(geometry, small.match(/d="([^"]+)" fill=/)?.[1]);
  assert.match(full, /fill="currentColor"/);
  // The enclosing brand link supplies the accessible name, avoiding duplicate announcements.
  assert.match(full, /aria-hidden="true"/);
});

test("every recorder, including Claude Code, has an explicit default label", async () => {
  // ui imports the browser router; no navigation or effects run during this render.
  Object.assign(globalThis, {
    location: { hostname: "127.0.0.1", pathname: "/", hash: "" },
    window: { addEventListener() {} },
  });
  const { AgentTag } = await import("../web/src/components/ui.tsx");
  for (const agent of Object.keys(AGENT_NAMES) as (keyof typeof AGENT_NAMES)[]) {
    const html = renderToStaticMarkup(
      createElement(AgentTag, { session: { agent, agentVersion: "test-version" } }),
    );
    assert.ok(html.includes(`>${AGENT_NAMES[agent]}</span>`));
    assert.ok(html.includes(`Recorded from ${AGENT_NAMES[agent]} test-version`));
  }
});
