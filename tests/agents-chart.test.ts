import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionDetail, ToolCall } from "../shared/model.ts";
import {
  agentCounts,
  chartBar,
  chartBounds,
  formatDuration,
  laneBars,
  layoutBars,
  MIN_BAR_WIDTH,
} from "../web/src/lenses/agents/chart.ts";

let n = 0;
const call = (over: Partial<ToolCall> = {}): ToolCall => ({
  id: `c${n++}`,
  agentId: "main",
  name: "Bash",
  category: "run",
  startedAt: "2026-01-01T00:00:00Z",
  endedAt: "2026-01-01T00:00:01Z",
  status: "ok",
  summary: "",
  files: [],
  input: null,
  output: null,
  ...over,
});

const session = (over: Partial<SessionDetail> = {}): SessionDetail =>
  ({
    id: "s1",
    agent: "claude-code",
    agentVersion: null,
    projectId: "p1",
    root: "/r",
    title: "t",
    branch: null,
    startedAt: "2026-01-01T00:00:00Z",
    endedAt: "2026-01-01T00:10:00Z",
    lastAt: "2026-01-01T00:10:00Z",
    live: false,
    toolCount: 0,
    filesTouched: 0,
    failures: 0,
    loops: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    models: [],
    cost: { usd: null, unpriced: [] },
    trace: "",
    agents: [
      {
        id: "main",
        kind: "main",
        type: null,
        parentToolUseId: null,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    turns: [],
    toolCalls: [],
    files: {},
    usage: [],
    report: {} as SessionDetail["report"],
    context: {
      sizes: [],
      peak: null,
      current: null,
      compactions: [],
      instructions: [],
      commands: [],
      modelSwitches: [],
    } as SessionDetail["context"],
    ...over,
  }) as SessionDetail;

test("agentCounts counts main and subagents separately and does not count parent as subagent", () => {
  const s = session({
    agents: [
      {
        id: "main",
        kind: "main",
        type: null,
        parentToolUseId: null,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "s1",
        kind: "subagent",
        type: "Explore",
        parentToolUseId: "t1",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        id: "s2",
        kind: "subagent",
        type: "Plan",
        parentToolUseId: "t2",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  assert.deepEqual(agentCounts(s), { main: 1, subagents: 2 });
});

test("chartBounds uses recorded timestamps and handles unknown ends via session times", () => {
  const s = session({
    startedAt: "2026-01-01T00:00:00Z",
    lastAt: "2026-01-01T00:05:00Z",
    endedAt: null,
  });
  const bounds = chartBounds([call({ startedAt: "2026-01-01T00:01:00Z", endedAt: null })], s);
  assert.ok(bounds);
  assert.equal(bounds.start, Date.parse("2026-01-01T00:00:00Z"));
  assert.equal(bounds.end, Date.parse("2026-01-01T00:05:00Z"));
});

test("chartBar marks unknown/zero, clamps to end boundary, and uses a single min width", () => {
  const bounds = {
    start: Date.parse("2026-01-01T00:00:00Z"),
    end: Date.parse("2026-01-01T00:10:00Z"),
  };
  const unknown = chartBar(
    call({ startedAt: "2026-01-01T00:01:00Z", endedAt: null, status: "running" }),
    bounds,
  );
  assert.ok(unknown);
  assert.equal(unknown.unknownEnd, true);
  assert.ok(unknown.width >= MIN_BAR_WIDTH);

  const zero = chartBar(
    call({ startedAt: "2026-01-01T00:02:00Z", endedAt: "2026-01-01T00:02:00Z" }),
    bounds,
  );
  assert.ok(zero);
  assert.equal(zero.zero, true);
  assert.equal(zero.unknownEnd, false);
  assert.equal(zero.width, MIN_BAR_WIDTH);
  assert.equal(zero.widened, true);

  const nearEnd = chartBar(
    call({ startedAt: "2026-01-01T00:09:59.900Z", endedAt: "2026-01-01T00:09:59.950Z" }),
    bounds,
  );
  assert.ok(nearEnd);
  assert.ok(nearEnd.left + nearEnd.width <= 1.000001);
  assert.ok(nearEnd.width >= MIN_BAR_WIDTH);
});

test("layoutBars stacks by displayed extents with no collision tolerance", () => {
  const bounds = { start: 0, end: 1000 };
  const a = chartBar(
    call({ id: "a", startedAt: "1970-01-01T00:00:00.000Z", endedAt: "1970-01-01T00:00:00.500Z" }),
    bounds,
  );
  const b = chartBar(
    call({ id: "b", startedAt: "1970-01-01T00:00:00.200Z", endedAt: "1970-01-01T00:00:00.700Z" }),
    bounds,
  );
  const c = chartBar(
    call({ id: "c", startedAt: "1970-01-01T00:00:00.800Z", endedAt: "1970-01-01T00:00:00.900Z" }),
    bounds,
  );
  assert.ok(a && b && c);
  const laid = layoutBars([a, b, c]);
  assert.equal(laid.find((x) => x.call.id === "a")?.row, 0);
  assert.equal(laid.find((x) => x.call.id === "b")?.row, 1);
  assert.equal(laid.find((x) => x.call.id === "c")?.row, 0);
  for (let i = 0; i < laid.length; i++) {
    for (let j = i + 1; j < laid.length; j++) {
      const x = laid[i];
      const y = laid[j];
      if (x.row !== y.row) continue;
      const overlap = x.left < y.left + y.width && y.left < x.left + x.width;
      assert.equal(overlap, false, `${x.call.id} overlaps ${y.call.id} in row ${x.row}`);
    }
  }
});

test("short/zero-duration nearby calls in a long session do not share a displayed row", () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  const bounds = { start, end: start + 10 * 60 * 1000 }; // 10 minutes
  const calls = Array.from({ length: 6 }, (_, i) =>
    call({
      id: `n${i}`,
      startedAt: new Date(start + i * 2).toISOString(),
      endedAt: new Date(start + i * 2 + 1).toISOString(), // 1ms
    }),
  );
  calls[2] = { ...calls[2], endedAt: calls[2].startedAt }; // zero duration
  const bars = calls.map((c) => {
    const bar = chartBar(c, bounds);
    assert.ok(bar);
    return bar;
  });
  const laid = layoutBars(bars);
  for (let i = 0; i < laid.length; i++) {
    for (let j = i + 1; j < laid.length; j++) {
      const a = laid[i];
      const b = laid[j];
      if (a.row !== b.row) continue;
      const overlap = a.left < b.left + b.width && b.left < a.left + a.width;
      assert.equal(overlap, false, `${a.call.id} overlaps ${b.call.id}`);
    }
  }
  // They must remain visible: every call gets a bar with at least the minimum display width.
  assert.equal(laid.length, 6);
  for (const b of laid) assert.ok(b.width >= MIN_BAR_WIDTH);
});

test("laneBars returns at least one row for empty lanes", () => {
  const bounds = { start: 0, end: 1000 };
  const lane = {
    agent: {
      id: "main",
      kind: "main" as const,
      type: null,
      parentToolUseId: null,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    calls: [],
  };
  assert.deepEqual(laneBars(lane, bounds), { bars: [], rows: 1 });
});

test("formatDuration reports unknown end honestly", () => {
  assert.equal(formatDuration(call({ endedAt: null, status: "running" })), "Running, end unknown");
  assert.equal(formatDuration(call({ endedAt: null, status: "ok" })), "End unknown");
  assert.equal(
    formatDuration(call({ startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:00Z" })),
    "0ms",
  );
  assert.equal(
    formatDuration(
      call({ startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02.500Z" }),
    ),
    "2.5s",
  );
});
