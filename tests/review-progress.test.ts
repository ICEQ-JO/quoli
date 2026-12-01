import assert from "node:assert/strict";
import { test } from "node:test";
import { isAcknowledged, saveAcknowledgement } from "../web/src/review-progress.ts";

test("personal snapshot acknowledgement is scoped, reversible, and invalidated by new evidence", () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  };
  const session = Object.freeze({ id: "s", projectId: "p", evidenceKey: "snapshot-1" });
  assert.equal(isAcknowledged(session, storage), false);
  saveAcknowledgement(session, true, storage);
  assert.equal(isAcknowledged(session, storage), true);
  assert.equal(isAcknowledged({ ...session, evidenceKey: "snapshot-2" }, storage), false);
  assert.equal(isAcknowledged({ ...session, projectId: "another" }, storage), false);
  assert.equal(isAcknowledged({ ...session, id: "another" }, storage), false);
  saveAcknowledgement(session, false, storage);
  assert.equal(data.size, 0);
  assert.throws(() => saveAcknowledgement({ id: "s", projectId: "p" }, true, storage));
  assert.equal(
    isAcknowledged(session, {
      getItem: () => {
        throw Error("blocked");
      },
    }),
    false,
  );
  assert.throws(() =>
    saveAcknowledgement(session, true, {
      ...storage,
      setItem: () => {
        throw Error("blocked");
      },
    }),
  );
});
