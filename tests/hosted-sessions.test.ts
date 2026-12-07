import assert from "node:assert/strict";
import test from "node:test";
import {
  formatAgent,
  parseSessionEventsPage,
  parseSessionListPage,
  readSessionRef,
  sessionKey,
  summarizeEvent,
  withoutSessionParams,
  withSessionRef,
} from "../web/src/class/hosted-sessions.ts";

const PID = "11111111-1111-4111-8111-111111111111";
const SID = "22222222-2222-4222-8222-222222222222";
const SID2 = "22222222-2222-4222-8222-222222222223";
const EID = "33333333-3333-4333-8333-333333333333";
const EID2 = "33333333-3333-4333-8333-333333333334";

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    project_id: PID,
    source_id: SID,
    agent: "codex",
    session_id: "s1",
    event_count: 2,
    first_received_at: "2026-12-07T00:00:00Z",
    last_received_at: "2026-12-07T01:00:00.000001Z",
    prompt_hint: "Fix the bug",
    ...overrides,
  };
}

test("parseSessionListPage accepts valid page and keeps opaque cursor timestamp", () => {
  const page = parseSessionListPage(
    {
      schema_version: 1,
      project_id: PID,
      sessions: [sessionRow()],
      next_cursor: {
        last_received_at: "2026-12-07T01:00:00.000001Z",
        source_id: SID,
        agent: "codex",
        session_id: "s1",
      },
    },
    PID,
  );
  assert.ok(page);
  assert.equal(page.next_cursor?.last_received_at, "2026-12-07T01:00:00.000001Z");
  assert.equal(sessionKey(page.sessions[0]), `${SID}\0codex\0s1`);
});

test("parseSessionListPage rejects schema/identity/order/count/cursor problems", () => {
  const good = sessionRow();
  assert.equal(
    parseSessionListPage(
      { ...{ schema_version: 2, project_id: PID, sessions: [good], next_cursor: null } },
      PID,
    ),
    null,
  );
  assert.equal(
    parseSessionListPage(
      { schema_version: 1, project_id: SID, sessions: [good], next_cursor: null },
      PID,
    ),
    null,
  );
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [{ ...good, agent: "claude" }],
        next_cursor: null,
      },
      PID,
    ),
    null,
  );
  // wrong order (asc)
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [
          sessionRow({ last_received_at: "2026-12-07T00:00:00Z", session_id: "a" }),
          sessionRow({ last_received_at: "2026-12-07T01:00:00Z", session_id: "b" }),
        ],
        next_cursor: null,
      },
      PID,
    ),
    null,
  );
  // cursor not on page
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [good],
        next_cursor: {
          last_received_at: good.last_received_at,
          source_id: SID,
          agent: "codex",
          session_id: "other",
        },
      },
      PID,
    ),
    null,
  );
  // too many rows
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: Array.from({ length: 51 }, (_, i) =>
          sessionRow({
            session_id: `s${i}`,
            last_received_at: `2026-12-07T01:00:${String(59 - i).padStart(2, "0")}Z`,
          }),
        ),
        next_cursor: null,
      },
      PID,
    ),
    null,
  );
  // extra key
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [good],
        next_cursor: null,
        extra: true,
      } as unknown,
      PID,
    ),
    null,
  );
});

test("session identity is namespaced by source+agent+session_id", () => {
  const rows = [
    sessionRow({
      source_id: SID,
      agent: "codex",
      session_id: "same",
      last_received_at: "2026-12-07T02:00:00Z",
    }),
    sessionRow({
      source_id: SID2,
      agent: "codex",
      session_id: "same",
      last_received_at: "2026-12-07T01:00:00Z",
    }),
  ];
  const page = parseSessionListPage(
    { schema_version: 1, project_id: PID, sessions: rows, next_cursor: null },
    PID,
  );
  assert.ok(page);
  assert.equal(page.sessions.length, 2);
  assert.notEqual(sessionKey(page.sessions[0]), sessionKey(page.sessions[1]));
});

test("parseSessionEventsPage validates identity, order, cursor and payload session match", () => {
  const ctx = { project_id: PID, source_id: SID, agent: "codex" as const, session_id: "s1" };
  const ev = {
    project_id: PID,
    source_id: SID,
    event_id: EID,
    source_sequence: 1,
    recorded_at: "2026-12-07T00:00:00Z",
    received_at: "2026-12-07T00:00:01Z",
    agent: "codex",
    payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: "hi" },
  };
  const page = parseSessionEventsPage(
    {
      schema_version: 1,
      project_id: PID,
      source_id: SID,
      agent: "codex",
      session_id: "s1",
      events: [ev],
      next_cursor: null,
    },
    ctx,
  );
  assert.ok(page);
  assert.equal(page.events[0].event_id, EID);

  // mismatched identity
  assert.equal(
    parseSessionEventsPage(
      {
        schema_version: 1,
        project_id: PID,
        source_id: SID2,
        agent: "codex",
        session_id: "s1",
        events: [ev],
        next_cursor: null,
      },
      ctx,
    ),
    null,
  );
  // payload session mismatch
  assert.equal(
    parseSessionEventsPage(
      {
        schema_version: 1,
        project_id: PID,
        source_id: SID,
        agent: "codex",
        session_id: "s1",
        events: [{ ...ev, payload: { session_id: "other" } }],
        next_cursor: null,
      },
      ctx,
    ),
    null,
  );
  // wrong order
  const ev2 = { ...ev, event_id: EID2, source_sequence: 2 };
  assert.equal(
    parseSessionEventsPage(
      {
        schema_version: 1,
        project_id: PID,
        source_id: SID,
        agent: "codex",
        session_id: "s1",
        events: [ev2, ev],
        next_cursor: null,
      },
      ctx,
    ),
    null,
  );
  // bad cursor key
  assert.equal(
    parseSessionEventsPage(
      {
        schema_version: 1,
        project_id: PID,
        source_id: SID,
        agent: "codex",
        session_id: "s1",
        events: [ev],
        next_cursor: { source_sequence: 1, event_id: EID, extra: 1 },
      },
      ctx,
    ),
    null,
  );
});

test("readSessionRef/withSessionRef keep arbitrary encoded session ids and reject invalid params", () => {
  const base = new URL("https://example.test/app/?project=11111111-1111-4111-8111-111111111111");
  const ref = {
    source_id: SID,
    agent: "opencode" as const,
    session_id: "sess/with spaces?&=+\n\tweird",
  };
  // withSessionRef uses URLSearchParams which encodes; read should round trip
  const next = withSessionRef(base, ref);
  assert.equal(next.searchParams.get("project"), PID);
  const read = readSessionRef(next.search);
  assert.deepEqual(read, ref);

  assert.equal(readSessionRef("?source=bad&agent=codex&session=s1"), null);
  assert.equal(readSessionRef(`?source=${SID}&agent=codex`), null);
  assert.equal(readSessionRef(`?source=${SID}&agent=codex&session=`), null);

  const cleaned = withoutSessionParams(
    new URL(`https://example.test/app/?project=${PID}&source=${SID}&agent=codex&session=s1`),
  );
  assert.equal(cleaned.searchParams.get("project"), PID);
  assert.equal(cleaned.searchParams.get("session"), null);
});

test("summarizeEvent renders recorded kinds as plain text summaries", () => {
  assert.deepEqual(summarizeEvent({ hook_event_name: "UserPromptSubmit", prompt: "hello" }), {
    kind: "Prompt",
    detail: "hello",
    extra: null,
  });
  const tool = summarizeEvent({
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "echo hi" },
  });
  assert.equal(tool.kind, "Tool call");
  assert.match(tool.detail ?? "", /Bash/);
  assert.match(tool.extra ?? "", /command: echo hi/);

  const res = summarizeEvent({ hook_event_name: "PostToolUse", tool_name: "Bash", output: "ok" });
  assert.equal(res.kind, "Tool result");
  assert.equal(res.extra, "ok");

  const unknown = summarizeEvent({ hook_event_name: "Weird", payload: "<img onerror=alert(1)>" });
  assert.equal(unknown.kind, "Weird");
  assert.match(unknown.extra ?? "", /<img onerror=alert\(1\)>/); // preserved as text, never HTML
  assert.equal(formatAgent("claude-code"), "Claude Code");
});
