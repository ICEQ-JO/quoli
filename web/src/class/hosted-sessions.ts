/** Hosted session browser helpers. Pure/synthetic-testable; no DOM/React/Supabase. */

import { AGENT_KINDS, AGENT_NAMES, type AgentKind } from "../../../shared/model.ts";

export const SESSION_LIST_LIMIT = 50;
export const SESSION_EVENT_LIMIT = 5;
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;

export type Agent = AgentKind;
export const AGENTS = AGENT_KINDS;

export type SessionRow = {
  project_id: string;
  source_id: string;
  agent: Agent;
  session_id: string;
  event_count: number;
  first_received_at: string;
  last_received_at: string;
  prompt_hint: string | null;
};

export type SessionListPage = {
  schema_version: 1;
  project_id: string;
  sessions: SessionRow[];
  next_cursor: SessionListCursor | null;
};

export type SessionListCursor = {
  last_received_at: string;
  source_id: string;
  agent: Agent;
  session_id: string;
};

export type EventCursor = { source_sequence: number; event_id: string };

export type SessionEvent = {
  project_id: string;
  source_id: string;
  event_id: string;
  source_sequence: number;
  recorded_at: string | null;
  received_at: string;
  agent: Agent;
  payload: Record<string, unknown>;
};

export type SessionEventsPage = {
  schema_version: 1;
  project_id: string;
  source_id: string;
  agent: Agent;
  session_id: string;
  events: SessionEvent[];
  next_cursor: EventCursor | null;
};

export type SessionRef = {
  source_id: string;
  agent: Agent;
  session_id: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Accept documented +00 and actual PG +00:00, explicit tz, valid calendar, <=6 fraction digits.
const ISO_TZ =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}
function charLen(value: string): number {
  return Array.from(value).length;
}
function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_TZ.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const sec = Number(m[6]);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return false;
  const maxDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d < 1 || d > maxDay) return false;
  const tz = m[8];
  const norm = /^[+-]\d{2}$/.test(tz) ? `${value}:00` : value;
  const t = Date.parse(norm);
  return !Number.isNaN(t);
}
function isOpaqueTimestamp(value: unknown): value is string {
  return isIsoTimestamp(value);
}
function normTs(value: string): string {
  const m = ISO_TZ.exec(value);
  const tz = m?.[8] ?? "";
  return /^[+-]\d{2}$/.test(tz) ? `${value}:00` : value;
}
function tsMicros(value: string): { ms: number; frac: number } {
  const m = ISO_TZ.exec(value);
  const ms = Date.parse(normTs(value));
  const frac = Number((m?.[7] ?? "").padEnd(6, "0"));
  return { ms, frac };
}
function cmpTsDesc(a: string, b: string): number {
  const ta = tsMicros(a);
  const tb = tsMicros(b);
  if (ta.ms !== tb.ms) return tb.ms - ta.ms;
  if (ta.frac !== tb.frac) return tb.frac - ta.frac;
  return 0;
}
function isAgent(value: unknown): value is Agent {
  return typeof value === "string" && (AGENTS as readonly string[]).includes(value);
}
function isSessionId(value: unknown): value is string {
  return typeof value === "string" && charLen(value) >= 1 && charLen(value) <= 256;
}
function isCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
  );
}
function isPositiveCount(value: unknown): value is number {
  return isCount(value) && (value as number) >= 1;
}
function withinMaxBytes(value: unknown): boolean {
  try {
    const json = JSON.stringify(value);
    const bytes =
      typeof Buffer !== "undefined"
        ? Buffer.byteLength(json, "utf8")
        : new TextEncoder().encode(json).length;
    return bytes <= MAX_PAGE_BYTES;
  } catch {
    // JSON.stringify may throw on circular values; treat as invalid.
    return false;
  }
}
function isSafeSeq(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 9007199254740991
  );
}
function isObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function hasOnlyKeys(v: Record<string, unknown>, keys: string[]): boolean {
  const k = Object.keys(v);
  return k.length === keys.length && keys.every((x) => k.includes(x));
}

export function sessionKey(ref: SessionRef): string {
  return `${ref.source_id}\0${ref.agent}\0${ref.session_id}`;
}

export function sameSession(a: SessionRef | null, b: SessionRef | null): boolean {
  if (!a || !b) return a === b;
  return a.source_id === b.source_id && a.agent === b.agent && a.session_id === b.session_id;
}

export function parseSessionListCursor(value: unknown): SessionListCursor | null {
  if (!isObj(value)) return null;
  if (!hasOnlyKeys(value, ["last_received_at", "source_id", "agent", "session_id"])) return null;
  if (!isOpaqueTimestamp(value.last_received_at)) return null;
  if (!isUuid(value.source_id)) return null;
  if (!isAgent(value.agent)) return null;
  if (!isSessionId(value.session_id)) return null;
  return {
    last_received_at: value.last_received_at,
    source_id: value.source_id,
    agent: value.agent,
    session_id: value.session_id,
  };
}

export function parseSessionRow(value: unknown, projectId: string): SessionRow | null {
  if (!isObj(value)) return null;
  if (!isUuid(value.project_id) || value.project_id !== projectId) return null;
  if (!isUuid(value.source_id) || !isAgent(value.agent) || !isSessionId(value.session_id))
    return null;
  if (!isPositiveCount(value.event_count)) return null;
  if (!isOpaqueTimestamp(value.first_received_at) || !isOpaqueTimestamp(value.last_received_at))
    return null;
  if (
    value.prompt_hint !== null &&
    (typeof value.prompt_hint !== "string" || charLen(value.prompt_hint) > 240)
  )
    return null;
  return {
    project_id: value.project_id,
    source_id: value.source_id,
    agent: value.agent,
    session_id: value.session_id,
    event_count: value.event_count,
    first_received_at: value.first_received_at,
    last_received_at: value.last_received_at,
    prompt_hint: value.prompt_hint as string | null,
  };
}

export function parseSessionListPage(
  value: unknown,
  projectId: string,
  opts: { after?: SessionListCursor | null; seen?: Set<string> } = {},
): SessionListPage | null {
  if (!withinMaxBytes(value)) return null;
  if (!isObj(value)) return null;
  if (!hasOnlyKeys(value, ["schema_version", "project_id", "sessions", "next_cursor"])) return null;
  if (value.schema_version !== 1) return null;
  if (!isUuid(value.project_id) || value.project_id !== projectId) return null;
  if (!Array.isArray(value.sessions) || value.sessions.length > SESSION_LIST_LIMIT) return null;
  const sessions: SessionRow[] = [];
  const seen = new Set<string>(opts.seen ?? []);
  for (const row of value.sessions) {
    const parsed = parseSessionRow(row, projectId);
    if (!parsed) return null;
    const k = sessionKey(parsed);
    if (seen.has(k)) return null;
    seen.add(k);
    sessions.push(parsed);
  }
  const next = value.next_cursor === null ? null : parseSessionListCursor(value.next_cursor);
  if (value.next_cursor !== null && !next) return null;
  const last = sessions.at(-1) ?? null;
  if (
    next &&
    (!last || !sameSession(next, last) || next.last_received_at !== last.last_received_at)
  )
    return null; // cursor must be last row (identity + timestamp)
  if (!sessionsOrdered(sessions)) return null;
  if (opts.after) {
    if (sessions.some((r) => sameSession(r, opts.after!))) return null;
    const first = sessions[0];
    if (first && !listRowAfterCursor(first, opts.after)) return null;
  }
  return { schema_version: 1, project_id: projectId, sessions, next_cursor: next };
}

function listRowAfterCursor(row: SessionRow, cursor: SessionListCursor): boolean {
  // last_received_at desc: row must be older-or-equal in time? no - next page is "after cursor" in desc order.
  const tc = cmpTsDesc(row.last_received_at, cursor.last_received_at); // negative => row is later than cursor
  if (tc < 0) return false; // row is newer than cursor => not after cursor
  if (tc > 0) return true; // row older than cursor => after cursor
  // same instant (including microseconds): backend order authoritative for opaque tie keys; only duplicates rejected.
  return !sameSession(row, cursor);
}

function sessionsOrdered(rows: SessionRow[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    const t = cmpTsDesc(prev.last_received_at, cur.last_received_at);
    if (t > 0) return false; // prev is older than cur => wrong for desc
    if (t < 0) continue; // prev newer than cur => ok
    // same instant: don't impose JS lexical ordering on opaque tie keys; only reject duplicates.
    if (sameSession(prev, cur)) return false;
  }
  return true;
}

export function parseEventCursor(value: unknown): EventCursor | null {
  if (!isObj(value)) return null;
  if (!hasOnlyKeys(value, ["source_sequence", "event_id"])) return null;
  if (!isSafeSeq(value.source_sequence) || !isUuid(value.event_id)) return null;
  return { source_sequence: value.source_sequence, event_id: value.event_id };
}

export function parseSessionEvent(
  value: unknown,
  ctx: { project_id: string; source_id: string; agent: Agent; session_id: string },
): SessionEvent | null {
  if (!isObj(value)) return null;
  if (!isUuid(value.project_id) || value.project_id !== ctx.project_id) return null;
  if (!isUuid(value.source_id) || value.source_id !== ctx.source_id) return null;
  if (!isAgent(value.agent) || value.agent !== ctx.agent) return null;
  if (!isUuid(value.event_id)) return null;
  if (!isSafeSeq(value.source_sequence)) return null;
  if (!isOpaqueTimestamp(value.recorded_at)) return null;
  if (!isOpaqueTimestamp(value.received_at)) return null;
  if (!isObj(value.payload)) return null;
  const payloadSession = value.payload.session_id;
  if (payloadSession !== ctx.session_id) return null;
  return {
    project_id: value.project_id,
    source_id: value.source_id,
    event_id: value.event_id,
    source_sequence: value.source_sequence,
    recorded_at: value.recorded_at as string,
    received_at: value.received_at,
    agent: value.agent,
    payload: value.payload,
  };
}

export function parseSessionEventsPage(
  value: unknown,
  ctx: { project_id: string; source_id: string; agent: Agent; session_id: string },
  opts: { after?: EventCursor | null; seen?: Set<string> } = {},
): SessionEventsPage | null {
  if (!withinMaxBytes(value)) return null;
  if (!isObj(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "schema_version",
      "project_id",
      "source_id",
      "agent",
      "session_id",
      "events",
      "next_cursor",
    ])
  )
    return null;
  if (value.schema_version !== 1) return null;
  if (!isUuid(value.project_id) || value.project_id !== ctx.project_id) return null;
  if (!isUuid(value.source_id) || value.source_id !== ctx.source_id) return null;
  if (!isAgent(value.agent) || value.agent !== ctx.agent) return null;
  if (!isSessionId(value.session_id) || value.session_id !== ctx.session_id) return null;
  if (!Array.isArray(value.events) || value.events.length > SESSION_EVENT_LIMIT) return null;
  const events: SessionEvent[] = [];
  const seen = new Set<string>(opts.seen ?? []);
  for (const row of value.events) {
    const parsed = parseSessionEvent(row, ctx);
    if (!parsed) return null;
    const k = eventAnchor(parsed);
    if (seen.has(k)) return null;
    seen.add(k);
    events.push(parsed);
  }
  const next = value.next_cursor === null ? null : parseEventCursor(value.next_cursor);
  if (value.next_cursor !== null && !next) return null;
  const last = events.at(-1) ?? null;
  if (
    next &&
    (!last || last.source_sequence !== next.source_sequence || last.event_id !== next.event_id)
  )
    return null; // cursor must be last row
  for (let i = 1; i < events.length; i++) {
    const p = events[i - 1];
    const c = events[i];
    if (
      p.source_sequence > c.source_sequence ||
      (p.source_sequence === c.source_sequence && p.event_id >= c.event_id)
    )
      return null;
  }
  if (opts.after) {
    if (
      events.some(
        (e) =>
          e.source_sequence === opts.after?.source_sequence && e.event_id === opts.after?.event_id,
      )
    )
      return null;
    const first = events[0];
    if (first && !eventAfterCursor(first, opts.after)) return null;
  }
  return {
    schema_version: 1,
    project_id: ctx.project_id,
    source_id: ctx.source_id,
    agent: ctx.agent,
    session_id: ctx.session_id,
    events,
    next_cursor: next,
  };
}

function eventAfterCursor(row: SessionEvent, cursor: EventCursor): boolean {
  if (row.source_sequence !== cursor.source_sequence)
    return row.source_sequence > cursor.source_sequence;
  // same sequence: backend order authoritative for tie key; only duplicate/nonprogress rejected.
  return row.event_id !== cursor.event_id;
}

export const SESSION_PARAMS = ["source", "agent", "session"] as const;

export function readSessionRef(search: string): SessionRef | null {
  const sp = new URLSearchParams(search);
  const source = sp.get("source");
  const agent = sp.get("agent");
  const session = sp.get("session");
  if (source == null && agent == null && session == null) return null;
  if (!isUuid(source) || !isAgent(agent) || !isSessionId(session)) return null;
  return { source_id: source, agent, session_id: session };
}

export function withSessionRef(url: URL, ref: SessionRef | null): URL {
  const next = new URL(url.toString());
  for (const k of SESSION_PARAMS) next.searchParams.delete(k);
  if (ref) {
    next.searchParams.set("source", ref.source_id);
    next.searchParams.set("agent", ref.agent);
    next.searchParams.set("session", ref.session_id);
  }
  return next;
}

export function withoutSessionParams(url: URL): URL {
  const next = new URL(url.toString());
  for (const k of SESSION_PARAMS) next.searchParams.delete(k);
  return next;
}

export function shortId(value: string): string {
  return value.length <= 12 ? value : `${value.slice(0, 8)}…`;
}

export function formatAgent(agent: Agent): string {
  return AGENT_NAMES[agent];
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t ? t : null;
}
function clip(text: string, max = 280): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
function fullText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value == null) return null;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return null;
  }
}

export type EventSummary = {
  kind: string;
  detail: string | null;
  extra: string | null;
  full: string | null;
};

function firstPrompt(value: unknown): string | null {
  if (typeof value === "string") return asText(value);
  if (!isObj(value)) return null;
  // Common shapes: {prompt:"..."}, {text:"..."}, content blocks array etc. Keep it bounded.
  for (const k of ["prompt", "text", "message", "content"]) {
    const v = value[k];
    if (typeof v === "string" && v.trim()) return clip(v.trim());
  }
  if (Array.isArray(value.content)) {
    for (const item of value.content) {
      if (isObj(item) && typeof item.text === "string" && item.text.trim())
        return clip(item.text.trim());
    }
  }
  return null;
}

function textFromUnknown(value: unknown): string | null {
  if (typeof value === "string") return value.trim() ? value : null;
  if (Array.isArray(value)) {
    const parts = value
      .map((v) =>
        isObj(v) && typeof v.text === "string" ? v.text : typeof v === "string" ? v : null,
      )
      .filter((v): v is string => !!v && !!v.trim());
    if (parts.length) return parts.join("\n");
  }
  if (isObj(value)) {
    for (const k of [
      "stdout",
      "stderr",
      "text",
      "message",
      "error",
      "content",
      "output",
      "result",
    ]) {
      const v = value[k];
      if (typeof v === "string" && v.trim()) return v;
    }
  }
  return null;
}

function toolSummary(payload: Record<string, unknown>): {
  name: string | null;
  input: string | null;
  fullInput: string | null;
} {
  const name = asText(payload.tool_name) ?? asText(payload.tool) ?? asText(payload.name);
  let input: string | null = null;
  const raw = payload.tool_input ?? payload.input ?? payload.arguments;
  const fullInput = fullText(raw);
  if (typeof raw === "string") input = clip(raw.trim(), 240);
  else if (isObj(raw)) {
    // show a small stable hint: command/file/path/url/query keys first
    for (const k of ["command", "file_path", "path", "url", "query", "pattern", "description"]) {
      const v = raw[k];
      if (typeof v === "string" && v.trim()) {
        input = clip(`${k}: ${v.trim()}`, 240);
        break;
      }
    }
    if (!input) input = clip(fullInput ?? "", 240) || null;
  }
  return { name, input, fullInput };
}

function resultSummary(payload: Record<string, unknown>): {
  short: string | null;
  full: string | null;
} {
  // Claude PostToolUse uses tool_response; PostToolUseFailure uses error.
  const candidates: unknown[] = [
    payload.tool_response,
    payload.tool_result,
    payload.result,
    payload.output,
    payload.error,
    payload.message,
    payload.text,
  ];
  for (const v of candidates) {
    if (v == null) continue;
    const t = textFromUnknown(v);
    if (t) return { short: clip(t.trim(), 320), full: fullText(v) };
    const f = fullText(v);
    if (f && f !== "{}" && f !== "[]") return { short: clip(f, 320), full: f };
  }
  return { short: null, full: null };
}

export function summarizeEvent(payload: Record<string, unknown>): EventSummary {
  const kind = asText(payload.hook_event_name) ?? asText(payload.type) ?? "Recorded event";
  const full = fullText(payload);
  if (kind === "UserPromptSubmit") {
    const prompt = firstPrompt(payload.prompt) ?? firstPrompt(payload);
    return { kind: "Prompt", detail: prompt ?? "Prompt recorded.", extra: null, full };
  }
  if (kind === "PreToolUse") {
    const { name, input, fullInput } = toolSummary(payload);
    return {
      kind: "Tool call",
      detail: name ? `Tool: ${name}` : "Tool call recorded.",
      extra: input,
      full: fullInput && fullInput !== input ? fullInput : full,
    };
  }
  if (kind === "PostToolUse" || kind === "PostToolUseFailure") {
    const { name } = toolSummary(payload);
    const outcome = resultSummary(payload);
    const isFail = kind === "PostToolUseFailure" || payload.is_interrupt === true;
    return {
      kind: isFail ? "Tool failure" : "Tool result",
      detail: name ? `Tool: ${name}` : isFail ? "Tool failure recorded." : "Tool result recorded.",
      extra: outcome.short,
      full: outcome.full ?? full,
    };
  }
  if (kind === "Stop") {
    const msg = asText(payload.last_assistant_message);
    return {
      kind: "Reply",
      detail: msg ? clip(msg, 320) : "Recorded reply.",
      extra: null,
      full: msg ?? full,
    };
  }
  if (kind === "SessionStart" || kind === "SessionEnd") {
    return {
      kind: kind === "SessionStart" ? "Session start" : "Session end",
      detail: null,
      extra: null,
      full,
    };
  }
  // Unknown kind: show kind and a bounded safe JSON excerpt as summary; full details still available.
  let extra: string | null = null;
  try {
    const s = JSON.stringify(payload);
    if (s && s !== "{}") extra = clip(s, 500);
  } catch {
    extra = null;
  }
  return { kind, detail: null, extra, full };
}

export function eventAnchor(e: SessionEvent): string {
  return `${e.source_sequence}:${e.event_id}`;
}

export function formatError(_err: unknown): string {
  return "The project service could not complete that request. Try again.";
}
