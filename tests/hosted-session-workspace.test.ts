import assert from "node:assert/strict";
import test from "node:test";
import {
  emptyProjection,
  PROJECTION_MAX_BYTES,
  PROJECTION_MAX_EVENTS,
  PROJECTION_MAX_REQUESTS,
  projectionStatusMessage,
  projectSessionEvents,
  readSessionEventsBounded,
} from "../web/src/class/hosted-session-projection.ts";
import type { SessionEvent } from "../web/src/class/hosted-sessions.ts";
import { parseSessionEventsPage } from "../web/src/class/hosted-sessions.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const SID2 = "22222222-2222-4222-8222-222222222223";
const EID = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

const CTX = { project_id: PID, source_id: SID, agent: "codex" as const, session_id: "s1" };
function page(events: unknown[], next_cursor: unknown = null) {
  return {
    schema_version: 1,
    project_id: PID,
    source_id: SID,
    agent: "codex",
    session_id: "s1",
    events,
    next_cursor,
  };
}
function rawEv(seq: number, idNum: number) {
  return {
    project_id: PID,
    source_id: SID,
    event_id: EID(idNum),
    source_sequence: seq,
    recorded_at: "2026-12-07T00:00:00Z",
    received_at: "2026-12-07T00:00:01Z",
    agent: "codex",
    payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: `p${seq}` },
  };
}
async function readBounded(
  fetchPage: (cursor: { source_sequence: number; event_id: string } | null) => Promise<unknown>,
  opts: {
    isCancelled?: () => boolean;
    maxRequests?: number;
    maxEvents?: number;
    maxBytes?: number;
    measureBytes?: (d: unknown) => number;
  } = {},
) {
  return readSessionEventsBounded({
    fetchPage,
    parsePage: (data, cursor, seen) => parseSessionEventsPage(data, CTX, { after: cursor, seen }),
    isCancelled: opts.isCancelled ?? (() => false),
    maxRequests: opts.maxRequests,
    maxEvents: opts.maxEvents,
    maxBytes: opts.maxBytes,
    measureBytes: opts.measureBytes,
  });
}

function ev(
  overrides: Partial<SessionEvent> & {
    payload: Record<string, unknown>;
    source_sequence: number;
    event_id: string;
  },
): SessionEvent {
  return {
    project_id: PID,
    source_id: SID,
    agent: "codex",
    recorded_at: "2026-12-07T00:00:00Z",
    received_at: "2026-12-07T00:00:01Z",
    ...overrides,
  } as SessionEvent;
}

test("projectSessionEvents extracts prompts, commands, failures, and edit/write changes", () => {
  const events: SessionEvent[] = [
    ev({
      event_id: EID(1),
      source_sequence: 1,
      payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: "fix it" },
    }),
    ev({
      event_id: EID(2),
      source_sequence: 2,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "npm test" },
      },
    }),
    ev({
      event_id: EID(3),
      source_sequence: 3,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_response: { stdout: "ok" },
      },
    }),
    ev({
      event_id: EID(4),
      source_sequence: 4,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_use_id: "t2",
        tool_input: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
      },
    }),
    ev({
      event_id: EID(5),
      source_sequence: 5,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_use_id: "t2",
        tool_response: "ok",
      },
    }),
    ev({
      event_id: EID(6),
      source_sequence: 6,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_use_id: "t3",
        tool_input: { file_path: "src/b.ts", content: "hello" },
      },
    }),
    ev({
      event_id: EID(7),
      source_sequence: 7,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Write",
        tool_use_id: "t3",
        error: "denied",
      },
    }),
  ];
  const p = projectSessionEvents(events);
  assert.equal(p.prompts.length, 1);
  assert.equal(p.prompts[0].text, "fix it");
  assert.equal(p.commands.length, 1);
  assert.equal(p.commands[0].command, "npm test");
  assert.equal(p.commands[0].outcome, "ok");
  assert.equal(p.commands[0].result_text, "ok");
  assert.equal(p.changes.length, 2);
  assert.equal(p.changes[0].kind, "edit");
  assert.equal(p.changes[0].file_path, "src/a.ts");
  assert.equal(p.changes[0].before, "a");
  assert.equal(p.changes[0].after, "b");
  assert.equal(p.changes[0].outcome, "ok");
  assert.equal(p.changes[1].kind, "write");
  assert.equal(p.changes[1].file_path, "src/b.ts");
  assert.equal(p.changes[1].content, "hello");
  assert.equal(p.changes[1].outcome, "failure");
  assert.equal(p.failures.length, 1);
  assert.equal(p.failures[0].message, "denied");
  assert.equal(p.failures[0].tool_name, "Write");
});

test("projectSessionEvents keeps unknown outcomes explicit when result is missing", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(1),
      source_sequence: 1,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "echo hi" },
      },
    }),
  ]);
  assert.equal(p.commands.length, 1);
  assert.equal(p.commands[0].outcome, "unknown");
  assert.equal(p.commands[0].result_text, null);
  assert.equal(p.commands[0].error_text, null);
});

test("projectSessionEvents correlates by tool_use_id and does not invent cross-id matches", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(1),
      source_sequence: 1,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "first" },
      },
    }),
    ev({
      event_id: EID(2),
      source_sequence: 2,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t2",
        tool_input: { command: "second" },
      },
    }),
    // result for t2 arrives before t1 result (out of order outcomes)
    ev({
      event_id: EID(3),
      source_sequence: 3,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "t2",
        tool_response: { stdout: "two" },
      },
    }),
    ev({
      event_id: EID(4),
      source_sequence: 4,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        tool_use_id: "t1",
        error: "boom",
      },
    }),
  ]);
  assert.equal(p.commands.length, 2);
  const first = p.commands.find((c) => c.tool_use_id === "t1");
  const second = p.commands.find((c) => c.tool_use_id === "t2");
  assert.equal(first?.outcome, "failure");
  assert.equal(first?.error_text, "boom");
  assert.equal(second?.outcome, "ok");
  assert.equal(second?.result_text, "two");
});

test("projectSessionEvents surfaces failure without matching start as explicit failure", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(1),
      source_sequence: 1,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        tool_use_id: "missing",
        error: "lost",
      },
    }),
  ]);
  assert.equal(p.failures.length, 1);
  assert.equal(p.failures[0].tool_use_id, "missing");
  assert.match(p.failures[0].message ?? "", /lost/);
});

test("projectSessionEvents keeps source provenance separate per event", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(1),
      source_sequence: 1,
      source_id: SID,
      payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: "a" },
    }),
    ev({
      event_id: EID(2),
      source_sequence: 2,
      source_id: SID2,
      payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: "b" },
    }),
  ]);
  assert.equal(p.prompts[0].source.source_id, SID);
  assert.equal(p.prompts[1].source.source_id, SID2);
  assert.notEqual(p.prompts[0].source.source_id, p.prompts[1].source.source_id);
});

test("projectSessionEvents treats hostile strings as inert text", () => {
  const hostile = "<img src=x onerror=alert(1)><script>alert(1)</script>";
  const p = projectSessionEvents([
    ev({
      event_id: EID(1),
      source_sequence: 1,
      payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: hostile },
    }),
    ev({
      event_id: EID(2),
      source_sequence: 2,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_use_id: "t1",
        tool_input: { file_path: "x.html", content: hostile },
      },
    }),
  ]);
  assert.equal(p.prompts[0].text, hostile);
  assert.equal(p.changes[0].content, hostile);
});

test("projection status messages do not claim completeness for partial/error states", () => {
  const partial = {
    state: "partial" as const,
    reason: "max_events" as const,
    pages: 3,
    events: 500,
    bytes: 100,
    message: "",
  };
  const msg = projectionStatusMessage(partial);
  assert.match(msg, /partial/i);
  assert.doesNotMatch(msg, /complete/);
  const err = projectionStatusMessage({
    state: "error",
    reason: "rpc_error",
    pages: 0,
    events: 0,
    bytes: 0,
    message: "",
  });
  assert.match(err, /incomplete|could not/i);
  const ready = projectionStatusMessage({
    state: "ready",
    reason: null,
    pages: 1,
    events: 1,
    bytes: 1,
    message: "",
  });
  assert.match(ready, /Loaded 1 recorded event/);
});

test("projection bounds constants are fixed", () => {
  assert.equal(PROJECTION_MAX_REQUESTS, 100);
  assert.equal(PROJECTION_MAX_EVENTS, 500);
  assert.equal(PROJECTION_MAX_BYTES, 8 * 1024 * 1024);
  assert.deepEqual(emptyProjection(), { prompts: [], commands: [], failures: [], changes: [] });
});

test("ambiguous duplicate tool_use_id does not correlate by position or reuse last outcome", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(10),
      source_sequence: 10,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "first" },
      },
    }),
    ev({
      event_id: EID(11),
      source_sequence: 11,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "second" },
      },
    }),
    ev({
      event_id: EID(12),
      source_sequence: 12,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_response: { stdout: "only-once" },
      },
    }),
  ]);
  // ambiguous: 2 starts share tool_use_id with 1 outcome => no positional/last-result correlation
  const starts = p.commands.filter((c) => c.correlation === "start");
  assert.equal(starts.length, 2);
  assert.equal(starts[0].command, "first");
  assert.equal(starts[0].outcome, "unknown");
  assert.equal(starts[0].result_text, null);
  assert.equal(starts[1].command, "second");
  assert.equal(starts[1].outcome, "unknown");
  assert.equal(starts[1].result_text, null);
  // no fabricated command evidence from outcome without command input
  assert.equal(p.commands.filter((c) => c.correlation !== "start").length, 0);
});

test("mixed sources with same tool_use_id never cross-correlate", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(20),
      source_sequence: 20,
      source_id: SID,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "from-a" },
      },
    }),
    ev({
      event_id: EID(21),
      source_sequence: 21,
      source_id: SID2,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_response: { stdout: "from-b" },
      },
    }),
  ]);
  const starts = p.commands.filter((c) => c.correlation === "start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].command, "from-a");
  assert.equal(starts[0].outcome, "unknown");
  assert.equal(starts[0].source.source_id, SID);
  // outcome-only from other source is not correlated; no command input so not surfaced as command evidence
  assert.equal(p.commands.filter((c) => c.correlation !== "start").length, 0);
});

test("failure provenance comes from PostToolUseFailure event, not synthesized from start", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(30),
      source_sequence: 30,
      recorded_at: "2026-12-07T00:00:01Z",
      received_at: "2026-12-07T00:00:02Z",
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "ls" },
      },
    }),
    ev({
      event_id: EID(31),
      source_sequence: 31,
      recorded_at: "2026-12-07T00:00:03Z",
      received_at: "2026-12-07T00:00:04Z",
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        tool_use_id: "t1",
        error: "nope",
        is_interrupt: false,
      },
    }),
  ]);
  assert.equal(p.failures.length, 1);
  assert.equal(p.failures[0].id, EID(31));
  assert.equal(p.failures[0].seq, 31);
  assert.equal(p.failures[0].recorded_at, "2026-12-07T00:00:03Z");
  assert.equal(p.failures[0].source.event_id, EID(31));
  // command keeps start provenance but shows failure outcome
  assert.equal(p.commands.length, 1);
  assert.equal(p.commands[0].source.event_id, EID(30));
  assert.equal(p.commands[0].outcome, "failure");
  assert.equal(p.commands[0].outcome_source?.event_id, EID(31));
});

test("missing-start PostToolUse with tool_input surfaces outcome-only command/change evidence", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(40),
      source_sequence: 40,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "echo hi" },
        tool_response: { stdout: "hi" },
      },
    }),
    ev({
      event_id: EID(41),
      source_sequence: 41,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Edit",
        tool_use_id: "t2",
        tool_input: { file_path: "a.ts", old_string: "a", new_string: "b" },
        tool_response: "ok",
      },
    }),
  ]);
  assert.equal(p.commands.length, 1);
  assert.equal(p.commands[0].correlation, "missing_start");
  assert.equal(p.commands[0].command, "echo hi");
  assert.equal(p.commands[0].outcome, "ok");
  assert.equal(p.commands[0].source.event_id, EID(40));
  assert.equal(p.changes.length, 1);
  assert.equal(p.changes[0].correlation, "missing_start");
  assert.equal(p.changes[0].file_path, "a.ts");
  assert.equal(p.changes[0].before, "a");
});

test("failure-only command/change with input surfaces outcome-only evidence", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(50),
      source_sequence: 50,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "rm -rf /tmp/nope" },
        error: "denied",
      },
    }),
    ev({
      event_id: EID(51),
      source_sequence: 51,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUseFailure",
        tool_name: "Write",
        tool_use_id: "t2",
        tool_input: { file_path: "x.txt", content: "hello" },
        error: "disk full",
      },
    }),
  ]);
  assert.equal(p.failures.length, 2);
  assert.equal(p.commands.length, 1);
  assert.equal(p.commands[0].correlation, "missing_start");
  assert.equal(p.commands[0].outcome, "failure");
  assert.equal(p.commands[0].command, "rm -rf /tmp/nope");
  assert.equal(p.changes.length, 1);
  assert.equal(p.changes[0].correlation, "missing_start");
  assert.equal(p.changes[0].outcome, "failure");
  assert.equal(p.changes[0].content, "hello");
});

test("bounded reader stops at request cap and reports partial", async () => {
  let calls = 0;
  const res = await readBounded(
    async (cursor) => {
      calls++;
      const seq = cursor ? cursor.source_sequence + 1 : 1;
      return page([rawEv(seq, seq)], { source_sequence: seq, event_id: EID(seq) });
    },
    { maxRequests: 2, maxEvents: 99, maxBytes: 10_000_000 },
  );
  assert.ok(res);
  assert.equal(calls, 2);
  assert.equal(res.status.state, "partial");
  assert.equal(res.status.reason, "max_requests");
  assert.equal(res.status.pages, 2);
  assert.equal(res.events.length, 2);
});

test("bounded reader stops at event cap and does not claim complete", async () => {
  let calls = 0;
  const res = await readBounded(
    async (cursor) => {
      calls++;
      const seq = cursor ? cursor.source_sequence + 1 : 1;
      return page([rawEv(seq, seq)], { source_sequence: seq, event_id: EID(seq) });
    },
    { maxRequests: 10, maxEvents: 2, maxBytes: 10_000_000 },
  );
  assert.ok(res);
  assert.equal(res.status.state, "partial");
  assert.equal(res.status.reason, "max_events");
  assert.equal(res.events.length, 2);
  assert.equal(calls, 2);
});

test("bounded reader counts retained bytes only for admitted pages", async () => {
  let calls = 0;
  const res = await readBounded(
    async () => {
      calls++;
      if (calls === 1) return page([rawEv(1, 1)], { source_sequence: 1, event_id: EID(1) });
      return page([rawEv(2, 2)], null); // would be over byte cap
    },
    {
      maxRequests: 10,
      maxEvents: 99,
      maxBytes: 150,
      measureBytes: (_d: unknown) => (calls === 1 ? 100 : 100),
    },
  );
  assert.ok(res);
  assert.equal(calls, 2);
  assert.equal(res.status.state, "partial");
  assert.equal(res.status.reason, "max_bytes");
  assert.equal(res.events.length, 1);
  assert.equal(res.status.bytes, 100); // discarded page not counted
});

test("bounded reader reports invalid page as partial when some rows admitted", async () => {
  let calls = 0;
  const res = await readBounded(async () => {
    calls++;
    if (calls === 1) return page([rawEv(1, 1)], { source_sequence: 1, event_id: EID(1) });
    return { schema_version: 999 };
  });
  assert.ok(res);
  assert.equal(res.status.state, "partial");
  assert.equal(res.status.reason, "invalid_response");
  assert.equal(res.events.length, 1);
});

test("bounded reader reports rejected fetch as error when nothing admitted", async () => {
  const res = await readBounded(async () => {
    throw new Error("boom");
  });
  assert.ok(res);
  assert.equal(res.status.state, "error");
  assert.equal(res.status.reason, "rpc_error");
  assert.equal(res.events.length, 0);
});

test("bounded reader stops on cancellation and makes no further requests", async () => {
  let calls = 0;
  let cancelled = false;
  const res = await readBounded(
    async (_cursor) => {
      calls++;
      if (calls === 1) {
        cancelled = true;
        return page([rawEv(1, 1)], { source_sequence: 1, event_id: EID(1) });
      }
      throw new Error("should not be called");
    },
    { isCancelled: () => cancelled && calls >= 1 },
  );
  // cancellation detected before second fetch
  assert.equal(res, null);
  assert.equal(calls, 1);
});

test("bounded reader returns ready on terminal page", async () => {
  let calls = 0;
  const res = await readBounded(async (cursor) => {
    calls++;
    if (!cursor) return page([rawEv(1, 1)], { source_sequence: 1, event_id: EID(1) });
    return page([rawEv(2, 2)], null);
  });
  assert.ok(res);
  assert.equal(res.status.state, "ready");
  assert.equal(res.status.reason, null);
  assert.equal(res.events.length, 2);
  assert.equal(calls, 2);
});

test("ambiguous duplicate-id outcome with input surfaces outcome-only evidence as ambiguous, not missing-start", () => {
  const p = projectSessionEvents([
    ev({
      event_id: EID(60),
      source_sequence: 60,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "first" },
      },
    }),
    ev({
      event_id: EID(61),
      source_sequence: 61,
      payload: {
        session_id: "s1",
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "second" },
      },
    }),
    ev({
      event_id: EID(62),
      source_sequence: 62,
      payload: {
        session_id: "s1",
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_use_id: "t1",
        tool_input: { command: "first" },
        tool_response: { stdout: "ok" },
      },
    }),
  ]);
  const starts = p.commands.filter((c) => c.correlation === "start");
  const ambiguous = p.commands.filter((c) => c.correlation === "ambiguous");
  assert.equal(starts.length, 2);
  assert.ok(starts.every((c) => c.outcome === "unknown"));
  assert.equal(ambiguous.length, 1);
  assert.equal(ambiguous[0].command, "first");
  assert.equal(ambiguous[0].outcome, "ok");
  assert.equal(ambiguous[0].source.event_id, EID(62));
});
