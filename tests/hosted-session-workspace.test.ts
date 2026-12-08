import assert from "node:assert/strict";
import test from "node:test";
import {
  emptyProjection,
  isProjectionComplete,
  PROJECTION_MAX_BYTES,
  PROJECTION_MAX_EVENTS,
  PROJECTION_MAX_REQUESTS,
  projectionStatusMessage,
  projectSessionEvents,
} from "../web/src/class/hosted-session-projection.ts";
import type { SessionEvent } from "../web/src/class/hosted-sessions.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const SID2 = "22222222-2222-4222-8222-222222222223";
const EID = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`;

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
  assert.equal(
    isProjectionComplete({
      state: "ready",
      reason: null,
      pages: 1,
      events: 1,
      bytes: 1,
      message: "",
    }),
    true,
  );
  assert.equal(
    isProjectionComplete({
      state: "partial",
      reason: "max_events",
      pages: 1,
      events: 1,
      bytes: 1,
      message: "",
    }),
    false,
  );
});

test("projection bounds constants are fixed", () => {
  assert.equal(PROJECTION_MAX_REQUESTS, 100);
  assert.equal(PROJECTION_MAX_EVENTS, 500);
  assert.equal(PROJECTION_MAX_BYTES, 8 * 1024 * 1024);
  assert.deepEqual(emptyProjection(), { prompts: [], commands: [], failures: [], changes: [] });
});
