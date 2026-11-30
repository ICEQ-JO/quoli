import assert from "node:assert/strict";
import test from "node:test";
import { computeFileStatuses } from "../web/src/lenses/map/impactStates.ts";

test("computeFileStatuses: multi-file aggregation and kinds", () => {
  const fileEdits = new Map<string, { added: string[]; whole: boolean }>([
    ["a.ts", { added: ["x"], whole: false }],
    ["b.ts", { added: [], whole: true }],
    ["c.ts", { added: [], whole: false }],
  ]);
  const statuses = computeFileStatuses(fileEdits, [], true, new Set(), new Set(["a.ts"]));
  const byFile = new Map(statuses.map((s) => [s.file, s.kind]));
  assert.equal(byFile.get("a.ts"), "matched");
  assert.equal(byFile.get("b.ts"), "whole");
  assert.equal(byFile.get("c.ts"), "no-added-text");
});

test("computeFileStatuses: whole=true never seeds symbols (whole wins)", () => {
  const fileEdits = new Map<string, { added: string[]; whole: boolean }>([
    ["w.ts", { added: ["some text"], whole: true }],
  ]);
  const statuses = computeFileStatuses(fileEdits, [], true, new Set(), new Set(["w.ts"]));
  assert.equal(statuses[0].kind, "whole");
});

test("computeFileStatuses: read failure then success via retry changes status", () => {
  const fileEdits = new Map<string, { added: string[]; whole: boolean }>([
    ["f.ts", { added: ["needle"], whole: false }],
  ]);
  // first: failed
  const failed = computeFileStatuses(fileEdits, [], true, new Set(["f.ts"]), new Set());
  assert.equal(failed[0].kind, "read-failed");
  // retry success, now matched
  const ok = computeFileStatuses(fileEdits, [], true, new Set(), new Set(["f.ts"]));
  assert.equal(ok[0].kind, "matched");
});

test("computeFileStatuses: cap marks over-cap", () => {
  const fileEdits = new Map<string, { added: string[]; whole: boolean }>([
    ["d.ts", { added: ["x"], whole: false }],
  ]);
  const statuses = computeFileStatuses(fileEdits, ["d.ts"], true, new Set(), new Set());
  assert.equal(statuses[0].kind, "over-cap");
});

test("computeFileStatuses: no-match when ready but not matched", () => {
  const fileEdits = new Map<string, { added: string[]; whole: boolean }>([
    ["e.ts", { added: ["x"], whole: false }],
  ]);
  const statuses = computeFileStatuses(fileEdits, [], true, new Set(), new Set());
  assert.equal(statuses[0].kind, "no-match");
});

test("computeFileStatuses: pending/not ready yields no-match classification placeholder", () => {
  const fileEdits = new Map<string, { added: string[]; whole: boolean }>([
    ["g.ts", { added: ["x"], whole: false }],
  ]);
  const statuses = computeFileStatuses(fileEdits, [], false, new Set(), new Set());
  assert.equal(statuses[0].kind, "no-match");
});
