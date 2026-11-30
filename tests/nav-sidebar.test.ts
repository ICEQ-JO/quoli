import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Project } from "../shared/model.ts";

test("sidebar keeps worktrees collapsed on session entry and retains orphan worktrees", async (t) => {
  const browser = {
    location: { hostname: "127.0.0.1", pathname: "/", hash: "", search: "" },
    window: { addEventListener() {} },
  };
  for (const [key, value] of Object.entries(browser)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, key, before);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const { NavSidebar } = await import("../web/src/components/NavSidebar.tsx");
  const project = (id: string, worktreeOf?: string): Project => ({
    id,
    name: id,
    root: `/synthetic/${id}`,
    worktreeOf,
    sessions: 1,
    lastActivity: null,
    hookStatus: "not_connected",
    agents: [],
    connectedAt: null,
    github: null,
  });
  const html = renderToStaticMarkup(
    createElement(NavSidebar, {
      pathname: "/projects/parent/sessions/s1",
      projects: [project("parent"), project("child", "parent"), project("orphan", "missing")],
      overview: null,
    }),
  );
  assert.match(
    html,
    /<details class="nav-worktree-group"><summary><span>1 worktree<\/span><\/summary>/,
  );
  assert.match(html, /href="\/projects\/child"/);
  assert.match(html, /href="\/projects\/orphan"/);
  assert.match(html, /<details class="nav-connection">/);
  for (const name of ["Home", "Sessions", "Projects", "Analytics"])
    assert.ok(html.includes(`>${name}</span>`));
});
