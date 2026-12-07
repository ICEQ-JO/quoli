import assert from "node:assert/strict";
import test from "node:test";
import {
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

function sessionRow(overrides: Record<string, unknown> = {}): any {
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

test("summarizeEvent renders Claude-shaped recorded kinds and keeps full details", () => {
  const prompt = summarizeEvent({ hook_event_name: "UserPromptSubmit", prompt: "hello" });
  assert.equal(prompt.kind, "Prompt");
  assert.equal(prompt.detail, "hello");
  assert.match(prompt.full ?? "", /hello/);

  const res = summarizeEvent({
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_response: { stdout: "real stdout\nSECOND_LINE", stderr: "" },
  });
  assert.equal(res.kind, "Tool result");
  assert.match(res.extra ?? "", /real stdout/);
  assert.match(res.full ?? "", /SECOND_LINE/);

  const fail = summarizeEvent({
    hook_event_name: "PostToolUseFailure",
    tool_name: "Bash",
    error: "Command failed\nFULL_TRACE",
    is_interrupt: false,
  });
  assert.equal(fail.kind, "Tool failure");
  assert.match(fail.extra ?? "", /Command failed/);
  assert.match(fail.full ?? "", /FULL_TRACE/);
});

test("parseSessionListPage rejects wrong-row cursor and non-advancing/repeated pages", () => {
  const a = sessionRow({ session_id: "a", last_received_at: "2026-12-07T03:00:00.000001Z" });
  const b = sessionRow({ session_id: "b", last_received_at: "2026-12-07T02:00:00.000001Z" });
  const c = sessionRow({ session_id: "c", last_received_at: "2026-12-07T01:00:00.000001Z" });
  const cursorA = {
    last_received_at: a.last_received_at,
    source_id: a.source_id,
    agent: a.agent as any,
    session_id: a.session_id,
  };
  const cursorB = {
    last_received_at: b.last_received_at,
    source_id: b.source_id,
    agent: b.agent as any,
    session_id: b.session_id,
  };
  assert.equal(
    parseSessionListPage(
      { schema_version: 1, project_id: PID, sessions: [a, b], next_cursor: cursorA },
      PID,
    ),
    null,
  );
  assert.ok(
    parseSessionListPage(
      { schema_version: 1, project_id: PID, sessions: [a, b], next_cursor: cursorB },
      PID,
    ),
  );
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [b, c],
        next_cursor: {
          last_received_at: c.last_received_at,
          source_id: c.source_id,
          agent: c.agent as any,
          session_id: c.session_id,
        },
      },
      PID,
      { after: cursorB },
    ),
    null,
  );
  assert.ok(
    parseSessionListPage(
      { schema_version: 1, project_id: PID, sessions: [c], next_cursor: null },
      PID,
      { after: cursorB, seen: new Set([sessionKey(a), sessionKey(b)]) },
    ),
  );
  assert.equal(
    parseSessionListPage(
      { schema_version: 1, project_id: PID, sessions: [c], next_cursor: null },
      PID,
      { after: cursorB, seen: new Set([sessionKey(c)]) },
    ),
    null,
  );
});

test("parseSessionEventsPage rejects wrong-row cursor and non-advancing pages", () => {
  const ctx = { project_id: PID, source_id: SID, agent: "codex" as const, session_id: "s1" };
  const ev = (n: number) => ({
    project_id: PID,
    source_id: SID,
    event_id: n === 1 ? EID : EID2,
    source_sequence: n,
    recorded_at: "2026-12-07T00:00:00Z",
    received_at: "2026-12-07T00:00:01Z",
    agent: "codex",
    payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: `p${n}` },
  });
  assert.equal(
    parseSessionEventsPage(
      {
        schema_version: 1,
        ...ctx,
        events: [ev(1), ev(2)],
        next_cursor: { source_sequence: 1, event_id: EID },
      },
      ctx,
    ),
    null,
  );
  assert.ok(
    parseSessionEventsPage(
      {
        schema_version: 1,
        ...ctx,
        events: [ev(1), ev(2)],
        next_cursor: { source_sequence: 2, event_id: EID2 },
      },
      ctx,
    ),
  );
  assert.equal(
    parseSessionEventsPage({ schema_version: 1, ...ctx, events: [ev(1)], next_cursor: null }, ctx, {
      after: { source_sequence: 1, event_id: EID },
    }),
    null,
  );
});

test("timestamp/session/event contract validation", () => {
  const row = sessionRow({
    last_received_at: "2026-12-07T01:00:00.000001+00:00",
    first_received_at: "2026-12-07T00:00:00+00",
  });
  assert.ok(
    parseSessionListPage(
      { schema_version: 1, project_id: PID, sessions: [row], next_cursor: null },
      PID,
    ),
  );
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [sessionRow({ last_received_at: "2026-12-07" })],
        next_cursor: null,
      },
      PID,
    ),
    null,
  );
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [sessionRow({ last_received_at: "2026-12-07T01:00:00" })],
        next_cursor: null,
      },
      PID,
    ),
    null,
  );
  assert.equal(
    parseSessionListPage(
      {
        schema_version: 1,
        project_id: PID,
        sessions: [sessionRow({ last_received_at: "2026-12-07T01:00:00.1234567Z" })],
        next_cursor: null,
      },
      PID,
    ),
    null,
  );
  const emojiSession = "😀".repeat(256);
  assert.ok(
    readSessionRef(`?source=${SID}&agent=codex&session=${encodeURIComponent(emojiSession)}`),
  );
  assert.equal(
    readSessionRef(`?source=${SID}&agent=codex&session=${encodeURIComponent("😀".repeat(257))}`),
    null,
  );
  const ctx = { project_id: PID, source_id: SID, agent: "codex" as const, session_id: "s1" };
  const base = {
    project_id: PID,
    source_id: SID,
    event_id: EID,
    source_sequence: 1,
    received_at: "2026-12-07T00:00:01Z",
    agent: "codex",
  };
  assert.equal(
    parseSessionEventsPage(
      {
        schema_version: 1,
        ...ctx,
        events: [{ ...base, recorded_at: null, payload: { session_id: "s1" } }],
        next_cursor: null,
      },
      ctx,
    ),
    null,
  );
  assert.equal(
    parseSessionEventsPage(
      {
        schema_version: 1,
        ...ctx,
        events: [
          { ...base, recorded_at: "2026-12-07T00:00:00Z", payload: { hook_event_name: "X" } },
        ],
        next_cursor: null,
      },
      ctx,
    ),
    null,
  );
});

test("parseSessionListPage accepts forward-back-forward pages when seen history is page-scoped (contract)", () => {
  const a = sessionRow({ session_id: "a", last_received_at: "2026-12-07T03:00:00.000001Z" });
  const b = sessionRow({ session_id: "b", last_received_at: "2026-12-07T02:00:00.000001Z" });
  const c = sessionRow({ session_id: "c", last_received_at: "2026-12-07T01:00:00.000001Z" });
  const _cursorA = {
    last_received_at: a.last_received_at,
    source_id: a.source_id,
    agent: a.agent,
    session_id: a.session_id,
  };
  const cursorB = {
    last_received_at: b.last_received_at,
    source_id: b.source_id,
    agent: b.agent,
    session_id: b.session_id,
  };
  const page1 = parseSessionListPage(
    { schema_version: 1, project_id: PID, sessions: [a, b], next_cursor: cursorB },
    PID,
    { after: null, seen: new Set() },
  );
  assert.ok(page1);
  const seenBefore2 = new Set([sessionKey(a), sessionKey(b)]);
  const page2 = parseSessionListPage(
    { schema_version: 1, project_id: PID, sessions: [c], next_cursor: null },
    PID,
    { after: cursorB, seen: seenBefore2 },
  );
  assert.ok(page2);
  // back to page 1 (no forward seen history), then forward to page 2 again
  const page1Again = parseSessionListPage(
    { schema_version: 1, project_id: PID, sessions: [a, b], next_cursor: cursorB },
    PID,
    { after: null, seen: new Set() },
  );
  assert.ok(page1Again);
  const page2Again = parseSessionListPage(
    { schema_version: 1, project_id: PID, sessions: [c], next_cursor: null },
    PID,
    { after: cursorB, seen: new Set([sessionKey(a), sessionKey(b)]) },
  );
  assert.ok(page2Again);
});

test("event cursor/history allows forward-back-forward when seen is page-scoped", () => {
  const ctx = { project_id: PID, source_id: SID, agent: "codex" as const, session_id: "s1" };
  const ev = (n: number) => ({
    project_id: PID,
    source_id: SID,
    event_id: `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`,
    source_sequence: n,
    recorded_at: "2026-12-07T00:00:00Z",
    received_at: "2026-12-07T00:00:01Z",
    agent: "codex",
    payload: { session_id: "s1", hook_event_name: "UserPromptSubmit", prompt: `p${n}` },
  });
  const page1 = parseSessionEventsPage(
    {
      schema_version: 1,
      ...ctx,
      events: [ev(1)],
      next_cursor: { source_sequence: 1, event_id: ev(1).event_id },
    },
    ctx,
    { after: null, seen: new Set() },
  );
  assert.ok(page1);
  const seenBefore2 = new Set([`1:${ev(1).event_id}`]);
  const page2 = parseSessionEventsPage(
    { schema_version: 1, ...ctx, events: [ev(2)], next_cursor: null },
    ctx,
    { after: { source_sequence: 1, event_id: ev(1).event_id }, seen: seenBefore2 },
  );
  assert.ok(page2);
  const page1Again = parseSessionEventsPage(
    {
      schema_version: 1,
      ...ctx,
      events: [ev(1)],
      next_cursor: { source_sequence: 1, event_id: ev(1).event_id },
    },
    ctx,
    { after: null, seen: new Set() },
  );
  assert.ok(page1Again);
  const page2Again = parseSessionEventsPage(
    { schema_version: 1, ...ctx, events: [ev(2)], next_cursor: null },
    ctx,
    {
      after: { source_sequence: 1, event_id: ev(1).event_id },
      seen: new Set([`1:${ev(1).event_id}`]),
    },
  );
  assert.ok(page2Again);
});

test("full details are not truncated at 12000 chars", () => {
  const long = `${"A".repeat(12050)}TAIL12000`;
  const ev = summarizeEvent({
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_response: { stdout: long },
  });
  assert.ok((ev.full ?? "").includes("TAIL12000"));
});

test("timestamp compare handles +00 and mixed offsets and microseconds", () => {
  const a = sessionRow({ session_id: "a", last_received_at: "2026-12-07T03:00:00.000002+00:00" });
  const b = sessionRow({ session_id: "b", last_received_at: "2026-12-07T03:00:00.000001+00" });
  const c = sessionRow({ session_id: "c", last_received_at: "2026-12-07T02:59:59.999999Z" });
  const page = parseSessionListPage(
    { schema_version: 1, project_id: PID, sessions: [a, b, c], next_cursor: null },
    PID,
  );
  assert.ok(page);
  assert.deepEqual(
    page.sessions.map((s) => s.session_id),
    ["a", "b", "c"],
  );
});

test("session cursor requires exact last-row timestamp identity", () => {
  const a = sessionRow({ session_id: "a", last_received_at: "2026-12-07T03:00:00.000001Z" });
  const b = sessionRow({ session_id: "b", last_received_at: "2026-12-07T02:00:00.000001Z" });
  const wrongTs = {
    last_received_at: "2026-12-07T02:00:00.000002Z",
    source_id: b.source_id,
    agent: b.agent,
    session_id: b.session_id,
  };
  assert.equal(
    parseSessionListPage(
      { schema_version: 1, project_id: PID, sessions: [a, b], next_cursor: wrongTs as any },
      PID,
    ),
    null,
  );
});
