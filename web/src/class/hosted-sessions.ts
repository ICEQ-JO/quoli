/** Hosted session browser helpers. Pure/synthetic-testable; no DOM/React/Supabase. */

export const SESSION_LIST_LIMIT = 50;
export const SESSION_EVENT_LIMIT = 5;

export type Agent = "claude-code" | "codex" | "opencode" | "pi";
export const AGENTS: Agent[] = ["claude-code", "codex", "opencode", "pi"];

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
// Keep cursor timestamps opaque; only validate shape enough to reject junk.
const ISO_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}
function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}
function isOpaqueTimestamp(value: unknown): value is string {
  return typeof value === "string" && ISO_TZ.test(value) && !Number.isNaN(Date.parse(value));
}
function isAgent(value: unknown): value is Agent {
  return typeof value === "string" && (AGENTS as string[]).includes(value);
}
function isSessionId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256;
}
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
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
  if (!isCount(value.event_count)) return null;
  if (!isIsoDate(value.first_received_at) || !isIsoDate(value.last_received_at)) return null;
  if (value.prompt_hint !== null && typeof value.prompt_hint !== "string") return null;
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

export function parseSessionListPage(value: unknown, projectId: string): SessionListPage | null {
  if (!isObj(value)) return null;
  if (!hasOnlyKeys(value, ["schema_version", "project_id", "sessions", "next_cursor"])) return null;
  if (value.schema_version !== 1) return null;
  if (!isUuid(value.project_id) || value.project_id !== projectId) return null;
  if (!Array.isArray(value.sessions) || value.sessions.length > SESSION_LIST_LIMIT) return null;
  const sessions: SessionRow[] = [];
  for (const row of value.sessions) {
    const parsed = parseSessionRow(row, projectId);
    if (!parsed) return null;
    sessions.push(parsed);
  }
  const next = value.next_cursor === null ? null : parseSessionListCursor(value.next_cursor);
  if (value.next_cursor !== null && !next) return null;
  if (next && !includesSession(sessions, next)) return null; // cursor must be a real row on this page
  if (!sessionsOrdered(sessions)) return null;
  return { schema_version: 1, project_id: projectId, sessions, next_cursor: next };
}

function includesSession(rows: SessionRow[], ref: SessionRef): boolean {
  return rows.some((r) => sameSession(r, ref));
}

function cmpSession(a: SessionRow, b: SessionRow): number {
  // last_received_at desc, source_id desc, agent desc, session_id desc
  if (a.last_received_at !== b.last_received_at)
    return a.last_received_at < b.last_received_at ? 1 : -1;
  if (a.source_id !== b.source_id) return a.source_id < b.source_id ? 1 : -1;
  if (a.agent !== b.agent) return a.agent < b.agent ? 1 : -1;
  if (a.session_id !== b.session_id) return a.session_id < b.session_id ? 1 : -1;
  return 0;
}
function sessionsOrdered(rows: SessionRow[]): boolean {
  for (let i = 1; i < rows.length; i++) {
    if (cmpSession(rows[i - 1], rows[i]) >= 0) return false; // strict desc, no dupes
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
  if (value.recorded_at !== null && !isIsoDate(value.recorded_at)) return null;
  if (!isIsoDate(value.received_at)) return null;
  if (!isObj(value.payload)) return null;
  const payloadSession = value.payload.session_id;
  if (payloadSession !== undefined && payloadSession !== ctx.session_id) return null;
  return {
    project_id: value.project_id,
    source_id: value.source_id,
    event_id: value.event_id,
    source_sequence: value.source_sequence,
    recorded_at: (value.recorded_at as string | null) ?? null,
    received_at: value.received_at,
    agent: value.agent,
    payload: value.payload,
  };
}

export function parseSessionEventsPage(
  value: unknown,
  ctx: { project_id: string; source_id: string; agent: Agent; session_id: string },
): SessionEventsPage | null {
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
  for (const row of value.events) {
    const parsed = parseSessionEvent(row, ctx);
    if (!parsed) return null;
    events.push(parsed);
  }
  const next = value.next_cursor === null ? null : parseEventCursor(value.next_cursor);
  if (value.next_cursor !== null && !next) return null;
  if (
    next &&
    !events.some((e) => e.source_sequence === next.source_sequence && e.event_id === next.event_id)
  )
    return null;
  for (let i = 1; i < events.length; i++) {
    const p = events[i - 1];
    const c = events[i];
    if (
      p.source_sequence > c.source_sequence ||
      (p.source_sequence === c.source_sequence && p.event_id >= c.event_id)
    )
      return null;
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
  switch (agent) {
    case "claude-code":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
  }
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t ? t : null;
}
function _asString(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
function clip(text: string, max = 280): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export type EventSummary = {
  kind: string;
  detail: string | null;
  extra: string | null;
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

function toolSummary(payload: Record<string, unknown>): {
  name: string | null;
  input: string | null;
} {
  const name = asText(payload.tool_name) ?? asText(payload.tool) ?? asText(payload.name);
  let input: string | null = null;
  const raw = payload.tool_input ?? payload.input ?? payload.arguments;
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
    if (!input) {
      try {
        input = clip(JSON.stringify(raw), 240);
      } catch {
        input = null;
      }
    }
  }
  return { name, input };
}

function resultSummary(payload: Record<string, unknown>): string | null {
  for (const k of ["tool_result", "result", "output", "error", "message", "text"]) {
    const v = payload[k];
    if (typeof v === "string" && v.trim()) return clip(v.trim(), 320);
    if (isObj(v)) {
      for (const kk of ["text", "message", "error", "output"]) {
        const vv = v[kk];
        if (typeof vv === "string" && vv.trim()) return clip(vv.trim(), 320);
      }
    }
  }
  return null;
}

export function summarizeEvent(payload: Record<string, unknown>): EventSummary {
  const kind = asText(payload.hook_event_name) ?? asText(payload.type) ?? "Recorded event";
  if (kind === "UserPromptSubmit") {
    const prompt = firstPrompt(payload.prompt) ?? firstPrompt(payload);
    return { kind: "Prompt", detail: prompt ?? "Prompt recorded.", extra: null };
  }
  if (kind === "PreToolUse") {
    const { name, input } = toolSummary(payload);
    return {
      kind: "Tool call",
      detail: name ? `Tool: ${name}` : "Tool call recorded.",
      extra: input,
    };
  }
  if (kind === "PostToolUse") {
    const { name } = toolSummary(payload);
    const outcome = resultSummary(payload);
    return {
      kind: "Tool result",
      detail: name ? `Tool: ${name}` : "Tool result recorded.",
      extra: outcome,
    };
  }
  if (kind === "SessionStart" || kind === "SessionEnd") {
    return {
      kind: kind === "SessionStart" ? "Session start" : "Session end",
      detail: null,
      extra: null,
    };
  }
  // Unknown kind: show kind and a bounded safe JSON excerpt as expandable detail.
  let extra: string | null = null;
  try {
    const s = JSON.stringify(payload);
    if (s && s !== "{}") extra = clip(s, 500);
  } catch {
    extra = null;
  }
  return { kind, detail: null, extra };
}

export function eventAnchor(e: SessionEvent): string {
  return `${e.source_sequence}:${e.event_id}`;
}

export function formatError(_err: unknown): string {
  return "The project service could not complete that request. Try again.";
}
