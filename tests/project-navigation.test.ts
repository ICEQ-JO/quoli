import assert from "node:assert/strict";
import { test } from "node:test";
import { projectLanding } from "../web/src/pages/project-navigation.ts";

test("project landing preserves explicit code and selection bookmarks and separates session scope", () => {
  assert.equal(projectLanding("", null), "overview");
  assert.equal(projectLanding("?view=sessions", null), "sessions");
  assert.equal(projectLanding("?lens=map", null), null);
  assert.equal(projectLanding("?lens=git&sel=commit:abc", null), null);
  assert.equal(projectLanding("?sel=file:src/a.ts", null), null);
  assert.equal(projectLanding("?view=sessions", "session-a"), null);
  assert.equal(projectLanding("", "session-b"), null);
});
