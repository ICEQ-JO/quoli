import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { clearPositions, loadPositions, savePositions } from "../web/src/lenses/infra/layout.ts";

class MemoryStorage {
  store = new Map<string, string>();
  getItem(key: string) {
    return this.store.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.store.set(key, String(value));
  }
  removeItem(key: string) {
    this.store.delete(key);
  }
  clear() {
    this.store.clear();
  }
}

const storage = new MemoryStorage();

beforeEach(() => {
  storage.clear();
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  storage.clear();
});

test("loadPositions ignores malformed and non-finite coordinates", () => {
  localStorage.setItem(
    "quoli.infra./repo",
    JSON.stringify({
      ok: { x: 10, y: 20 },
      nan: { x: NaN, y: 1 },
      inf: { x: 1, y: Infinity },
      str: { x: "1", y: 2 },
      miss: { x: 1 },
      bad: null,
    }),
  );
  assert.deepEqual(loadPositions("/repo"), { ok: { x: 10, y: 20 } });
});

test("loadPositions treats malformed storage payloads as empty", () => {
  localStorage.setItem("quoli.infra./repo", "[1,2,3]");
  assert.deepEqual(loadPositions("/repo"), {});
  localStorage.setItem("quoli.infra./repo", "null");
  assert.deepEqual(loadPositions("/repo"), {});
  localStorage.setItem("quoli.infra./repo", "{not json");
  assert.deepEqual(loadPositions("/repo"), {});
});

test("saved positions are scoped to the current project", () => {
  savePositions("/a", { svc: { x: 1, y: 2 } });
  savePositions("/b", { svc: { x: 9, y: 9 } });
  assert.deepEqual(loadPositions("/a"), { svc: { x: 1, y: 2 } });
  assert.deepEqual(loadPositions("/b"), { svc: { x: 9, y: 9 } });
});

test("clearPositions removes only the current project's saved layout", () => {
  savePositions("/a", { svc: { x: 1, y: 2 } });
  savePositions("/b", { svc: { x: 9, y: 9 } });
  clearPositions("/a");
  assert.deepEqual(loadPositions("/a"), {});
  assert.deepEqual(loadPositions("/b"), { svc: { x: 9, y: 9 } });
});

test("storage errors are ignored", () => {
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
      removeItem() {
        throw new Error("blocked");
      },
    },
    configurable: true,
    writable: true,
  });
  assert.deepEqual(loadPositions("/repo"), {});
  assert.doesNotThrow(() => savePositions("/repo", { svc: { x: 1, y: 2 } }));
  assert.doesNotThrow(() => clearPositions("/repo"));
});
