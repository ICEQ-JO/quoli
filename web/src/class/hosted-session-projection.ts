/** Pure hosted session projection (no DOM/React/Supabase). */

import type { SessionEvent, SessionRef } from "./hosted-sessions.ts";

export const PROJECTION_MAX_REQUESTS = 100;
export const PROJECTION_MAX_EVENTS = 500;
export const PROJECTION_MAX_BYTES = 8 * 1024 * 1024;

export type ProjectionBoundReason =
  | "max_requests"
  | "max_events"
  | "max_bytes"
  | "rpc_error"
  | "invalid_response"
  | "page_gap";

export type ProjectionStatus = {
  state: "loading" | "ready" | "partial" | "error";
  /** When not ready/ok, why the view may be incomplete. null when complete. */
  reason: ProjectionBoundReason | null;
  pages: number;
  events: number;
  bytes: number;
  /** Human-safe message; never claims completeness when partial/error. */
  message: string;
};

export type ToolOutcome = "ok" | "failure" | "unknown";

export type PromptItem = {
  id: string;
  seq: number;
  recorded_at: string | null;
  received_at: string;
  text: string;
  source: SessionRef & { event_id: string; source_sequence: number };
};

export type CommandItem = {
  id: string;
  seq: number;
  recorded_at: string | null;
  received_at: string;
  tool_name: string;
  command: string | null;
  tool_use_id: string | null;
  outcome: ToolOutcome;
  result_text: string | null;
  error_text: string | null;
  correlation: "start" | "missing_start" | "ambiguous";
  source: SessionRef & { event_id: string; source_sequence: number };
  outcome_source: (SessionRef & { event_id: string; source_sequence: number }) | null;
};

export type FailureItem = {
  id: string;
  seq: number;
  recorded_at: string | null;
  received_at: string;
  tool_name: string | null;
  tool_use_id: string | null;
  message: string | null;
  is_interrupt: boolean | null;
  source: SessionRef & { event_id: string; source_sequence: number };
};

export type ChangeKind = "edit" | "write" | "unknown";

export type ChangeItem = {
  id: string;
  seq: number;
  recorded_at: string | null;
  received_at: string;
  kind: ChangeKind;
  tool_name: string;
  file_path: string | null;
  tool_use_id: string | null;
  outcome: ToolOutcome;
  correlation: "start" | "missing_start" | "ambiguous";
  // Inert recorded evidence. Never current repo state.
  before: string | null;
  after: string | null;
  content: string | null;
  raw_input: string | null;
  source: SessionRef & { event_id: string; source_sequence: number };
  outcome_source: (SessionRef & { event_id: string; source_sequence: number }) | null;
};

export type SessionProjection = {
  prompts: PromptItem[];
  commands: CommandItem[];
  failures: FailureItem[];
  changes: ChangeItem[];
};

export type BoundedReadResult = { events: SessionEvent[]; status: ProjectionStatus };

type BoundedReadArgs = {
  fetchPage: (cursor: { source_sequence: number; event_id: string } | null) => Promise<unknown>;
  parsePage: (
    data: unknown,
    cursor: { source_sequence: number; event_id: string } | null,
    seen: Set<string>,
  ) => {
    events: SessionEvent[];
    next_cursor: { source_sequence: number; event_id: string } | null;
  } | null;
  isCancelled: () => boolean;
  maxRequests?: number;
  maxEvents?: number;
  maxBytes?: number;
  measureBytes?: (data: unknown) => number;
};

function statusOf(
  state: ProjectionStatus["state"],
  reason: ProjectionBoundReason | null,
  pages: number,
  events: number,
  bytes: number,
): ProjectionStatus {
  return {
    state,
    reason,
    pages,
    events,
    bytes,
    message: projectionStatusMessage({ state, reason, pages, events, bytes, message: "" }),
  };
}

export async function readSessionEventsBounded(
  args: BoundedReadArgs,
): Promise<BoundedReadResult | null> {
  const maxRequests = args.maxRequests ?? PROJECTION_MAX_REQUESTS;
  const maxEvents = args.maxEvents ?? PROJECTION_MAX_EVENTS;
  const maxBytes = args.maxBytes ?? PROJECTION_MAX_BYTES;
  const measure = args.measureBytes ?? utf8ByteSize;
  const seenIds = new Set<string>();
  const all: SessionEvent[] = [];
  let cursor: { source_sequence: number; event_id: string } | null = null;
  let pages = 0;
  let bytes = 0;

  while (true) {
    if (args.isCancelled()) return null;
    if (pages >= maxRequests)
      return { events: all, status: statusOf("partial", "max_requests", pages, all.length, bytes) };
    if (all.length >= maxEvents)
      return { events: all, status: statusOf("partial", "max_events", pages, all.length, bytes) };
    if (bytes >= maxBytes)
      return { events: all, status: statusOf("partial", "max_bytes", pages, all.length, bytes) };

    let data: unknown;
    try {
      data = await args.fetchPage(cursor);
    } catch {
      if (args.isCancelled()) return null;
      return {
        events: all,
        status: statusOf(
          all.length > 0 ? "partial" : "error",
          "rpc_error",
          pages,
          all.length,
          bytes,
        ),
      };
    }
    if (args.isCancelled()) return null;

    const pageBytes = measure(data);
    if (bytes + pageBytes > maxBytes) {
      // do not admit this page; retained bytes stay unchanged
      return { events: all, status: statusOf("partial", "max_bytes", pages, all.length, bytes) };
    }

    const parsed = args.parsePage(data, cursor, seenIds);
    if (args.isCancelled()) return null;
    if (!parsed) {
      return {
        events: all,
        status: statusOf(
          all.length > 0 ? "partial" : "error",
          "invalid_response",
          pages,
          all.length,
          bytes,
        ),
      };
    }

    pages += 1;
    bytes += pageBytes; // admitted page only
    for (const e of parsed.events) {
      const k = `${e.source_sequence}:${e.event_id}`;
      if (seenIds.has(k)) {
        return { events: all, status: statusOf("partial", "page_gap", pages, all.length, bytes) };
      }
      seenIds.add(k);
      all.push(e);
      if (all.length >= maxEvents) {
        if (parsed.next_cursor || parsed.events.indexOf(e) < parsed.events.length - 1) {
          return {
            events: all,
            status: statusOf("partial", "max_events", pages, all.length, bytes),
          };
        }
        break;
      }
    }

    if (!parsed.next_cursor) {
      return { events: all, status: statusOf("ready", null, pages, all.length, bytes) };
    }
    if (all.length >= maxEvents) {
      return { events: all, status: statusOf("partial", "max_events", pages, all.length, bytes) };
    }
    cursor = parsed.next_cursor;
  }
}

export function utf8ByteSize(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== "string") return PROJECTION_MAX_BYTES + 1;
    if (typeof Buffer !== "undefined") return Buffer.byteLength(json, "utf8");
    return new TextEncoder().encode(json).length;
  } catch {
    return PROJECTION_MAX_BYTES + 1;
  }
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function asText(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}
function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}
function asBool(v: unknown): boolean | null {
  return typeof v === "boolean" ? v : null;
}
function clip(s: string, max = 12000): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [truncated for display]`;
}
function jsonText(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (v == null) return null;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return null;
  }
}
function firstString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}
function eventSource(e: SessionEvent): SessionRef & { event_id: string; source_sequence: number } {
  return {
    source_id: e.source_id,
    agent: e.agent,
    session_id: String((e.payload as Record<string, unknown>).session_id ?? ""),
    event_id: e.event_id,
    source_sequence: e.source_sequence,
  };
}

function eventScope(e: SessionEvent): string {
  const sid = String((e.payload as Record<string, unknown>).session_id ?? "");
  return `${e.project_id}\0${e.source_id}\0${e.agent}\0${sid}`;
}
function scopedToolKey(e: SessionEvent, toolUseId: string): string {
  return `${eventScope(e)}\0${toolUseId}`;
}

type ToolStart = {
  tool_use_id: string | null;
  tool_name: string;
  input: Record<string, unknown> | null;
  command: string | null;
  file_path: string | null;
  e: SessionEvent;
  scope: string;
};

function extractToolUseId(payload: Record<string, unknown>): string | null {
  const v = payload.tool_use_id ?? payload.toolUseId ?? payload.id;
  return typeof v === "string" && v.trim() ? v : null;
}
function extractToolName(payload: Record<string, unknown>): string | null {
  return asText(payload.tool_name) ?? asText(payload.tool) ?? asText(payload.name);
}
function extractToolInput(payload: Record<string, unknown>): Record<string, unknown> | null {
  return asObj(payload.tool_input) ?? asObj(payload.input) ?? asObj(payload.arguments);
}
function extractCommand(
  input: Record<string, unknown> | null,
  payload: Record<string, unknown>,
): string | null {
  if (input) {
    const c = asString(input.command);
    if (c?.trim()) return c;
  }
  // some shapes put command at top level
  const c = asString(payload.command);
  return c?.trim() ? c : null;
}
function extractFilePath(input: Record<string, unknown> | null): string | null {
  if (!input) return null;
  const p = firstString(input, ["file_path", "path", "filePath", "filename"]);
  return p;
}
function isCommandTool(name: string, command: string | null): boolean {
  const n = name.toLowerCase();
  if (
    n === "bash" ||
    n === "shell" ||
    n === "terminal" ||
    n === "run_command" ||
    n === "execute_command"
  )
    return true;
  // If it has a command field, surface it as command evidence.
  return (
    !!command &&
    (n.includes("bash") || n.includes("shell") || n.includes("command") || n.includes("exec"))
  );
}
function isEditTool(name: string): boolean {
  const n = name.toLowerCase();
  return n === "edit" || n === "multiedit" || n === "patch" || n === "apply_patch";
}
function isWriteTool(name: string): boolean {
  const n = name.toLowerCase();
  return n === "write" || n === "create" || n === "write_file" || n === "create_file";
}
function isChangeTool(name: string): boolean {
  return isEditTool(name) || isWriteTool(name);
}
function changeKind(name: string): ChangeKind {
  if (isEditTool(name)) return "edit";
  if (isWriteTool(name)) return "write";
  return "unknown";
}

function extractResultText(payload: Record<string, unknown>): string | null {
  const candidates: unknown[] = [
    payload.tool_response,
    payload.tool_result,
    payload.result,
    payload.output,
    payload.text,
    payload.message,
  ];
  for (const v of candidates) {
    if (v == null) continue;
    if (typeof v === "string") {
      if (v.trim()) return v;
      continue;
    }
    const obj = asObj(v);
    if (obj) {
      for (const k of [
        "stdout",
        "stderr",
        "text",
        "message",
        "content",
        "output",
        "result",
        "error",
      ]) {
        const t = obj[k];
        if (typeof t === "string" && t.trim()) return t;
      }
    }
    const j = jsonText(v);
    if (j && j !== "{}" && j !== "[]") return j;
  }
  return null;
}
function extractErrorText(payload: Record<string, unknown>): string | null {
  const candidates: unknown[] = [
    payload.error,
    payload.tool_response,
    payload.result,
    payload.output,
  ];
  for (const v of candidates) {
    if (v == null) continue;
    if (typeof v === "string") {
      if (v.trim()) return v;
      continue;
    }
    const obj = asObj(v);
    if (obj) {
      for (const k of ["error", "message", "stderr", "text"]) {
        const t = obj[k];
        if (typeof t === "string" && t.trim()) return t;
      }
    }
  }
  return null;
}

function extractPrompt(payload: Record<string, unknown>): string | null {
  const direct = payload.prompt;
  if (typeof direct === "string" && direct.trim()) return direct;
  if (asObj(direct)) {
    const t = firstString(direct as Record<string, unknown>, [
      "text",
      "prompt",
      "message",
      "content",
    ]);
    if (t) return t;
  }
  // fallback: sometimes message/content
  const msg = payload.message;
  if (typeof msg === "string" && msg.trim()) return msg;
  return null;
}

type OutcomeRecord = {
  outcome: ToolOutcome;
  result_text: string | null;
  error_text: string | null;
  is_interrupt: boolean | null;
  tool_name: string | null;
  tool_use_id: string | null;
  input: Record<string, unknown> | null;
  command: string | null;
  file_path: string | null;
  e: SessionEvent;
  scope: string;
};

function makeCommandFromStart(start: ToolStart, out: OutcomeRecord | null): CommandItem {
  return {
    id: start.e.event_id,
    seq: start.e.source_sequence,
    recorded_at: start.e.recorded_at,
    received_at: start.e.received_at,
    tool_name: start.tool_name,
    command: start.command ? clip(start.command, 8000) : null,
    tool_use_id: start.tool_use_id,
    outcome: out?.outcome ?? "unknown",
    result_text: out?.result_text ? clip(out.result_text, 8000) : null,
    error_text: out?.error_text ? clip(out.error_text, 8000) : null,
    correlation: "start",
    source: eventSource(start.e),
    outcome_source: out ? eventSource(out.e) : null,
  };
}

function makeChangeFromStart(start: ToolStart, out: OutcomeRecord | null): ChangeItem {
  const input = start.input;
  const before = input
    ? (asString(input.old_string) ?? asString(input.oldText) ?? asString(input.before))
    : null;
  const after = input
    ? (asString(input.new_string) ?? asString(input.newText) ?? asString(input.after))
    : null;
  const content = input
    ? (asString(input.content) ?? asString(input.file_text) ?? asString(input.new_source))
    : null;
  return {
    id: start.e.event_id,
    seq: start.e.source_sequence,
    recorded_at: start.e.recorded_at,
    received_at: start.e.received_at,
    kind: changeKind(start.tool_name),
    tool_name: start.tool_name,
    file_path: start.file_path,
    tool_use_id: start.tool_use_id,
    outcome: out?.outcome ?? "unknown",
    correlation: "start",
    before: before != null ? clip(before, 12000) : null,
    after: after != null ? clip(after, 12000) : null,
    content: content != null ? clip(content, 12000) : null,
    raw_input: input ? clip(jsonText(input) ?? "", 12000) || null : null,
    source: eventSource(start.e),
    outcome_source: out ? eventSource(out.e) : null,
  };
}

function outcomeCorrelation(
  out: OutcomeRecord,
  startsByKey: Map<string, ToolStart[]>,
): "missing_start" | "ambiguous" {
  if (!out.tool_use_id) return "missing_start";
  const key = scopedToolKey(out.e, out.tool_use_id);
  const starts = startsByKey.get(key) ?? [];
  return starts.length > 0 ? "ambiguous" : "missing_start";
}

function makeCommandFromOutcome(
  out: OutcomeRecord,
  startsByKey: Map<string, ToolStart[]>,
): CommandItem | null {
  const name = out.tool_name ?? "Tool";
  const command = out.command;
  const hasInput = !!out.input && Object.keys(out.input).length > 0;
  if (!command && !hasInput) return null;
  if (!isCommandTool(name, command) && !(command && hasInput)) {
    // only surface when it's clearly a command tool with some evidence
    if (!isCommandTool(name, command)) return null;
  }
  return {
    id: out.e.event_id,
    seq: out.e.source_sequence,
    recorded_at: out.e.recorded_at,
    received_at: out.e.received_at,
    tool_name: name,
    command: command ? clip(command, 8000) : null,
    tool_use_id: out.tool_use_id,
    outcome: out.outcome,
    result_text: out.result_text ? clip(out.result_text, 8000) : null,
    error_text: out.error_text ? clip(out.error_text, 8000) : null,
    correlation: outcomeCorrelation(out, startsByKey),
    source: eventSource(out.e),
    outcome_source: eventSource(out.e),
  };
}

function makeChangeFromOutcome(
  out: OutcomeRecord,
  startsByKey: Map<string, ToolStart[]>,
): ChangeItem | null {
  const name = out.tool_name ?? "Tool";
  if (!isChangeTool(name)) return null;
  const input = out.input;
  if (!input) return null;
  const before = asString(input.old_string) ?? asString(input.oldText) ?? asString(input.before);
  const after = asString(input.new_string) ?? asString(input.newText) ?? asString(input.after);
  const content =
    asString(input.content) ?? asString(input.file_text) ?? asString(input.new_source);
  const raw = clip(jsonText(input) ?? "", 12000) || null;
  if (before == null && after == null && content == null && !raw) return null;
  return {
    id: out.e.event_id,
    seq: out.e.source_sequence,
    recorded_at: out.e.recorded_at,
    received_at: out.e.received_at,
    kind: changeKind(name),
    tool_name: name,
    file_path: out.file_path,
    tool_use_id: out.tool_use_id,
    outcome: out.outcome,
    correlation: outcomeCorrelation(out, startsByKey),
    before: before != null ? clip(before, 12000) : null,
    after: after != null ? clip(after, 12000) : null,
    content: content != null ? clip(content, 12000) : null,
    raw_input: raw,
    source: eventSource(out.e),
    outcome_source: eventSource(out.e),
  };
}

export function projectSessionEvents(events: SessionEvent[]): SessionProjection {
  const prompts: PromptItem[] = [];
  const commands: CommandItem[] = [];
  const failures: FailureItem[] = [];
  const changes: ChangeItem[] = [];

  const startsByKey = new Map<string, ToolStart[]>();
  const outcomesByKey = new Map<string, OutcomeRecord[]>();
  const starts: ToolStart[] = [];
  const outcomes: OutcomeRecord[] = [];

  for (const e of events) {
    const p = asObj(e.payload);
    if (!p) continue;
    const kind = asText(p.hook_event_name) ?? asText(p.type) ?? "";
    if (kind === "PreToolUse") {
      const tool_name = extractToolName(p) ?? "Tool";
      const input = extractToolInput(p);
      const tool_use_id = extractToolUseId(p);
      const start: ToolStart = {
        tool_use_id,
        tool_name,
        input,
        command: extractCommand(input, p),
        file_path: extractFilePath(input),
        e,
        scope: eventScope(e),
      };
      starts.push(start);
      if (tool_use_id) {
        const key = scopedToolKey(e, tool_use_id);
        const arr = startsByKey.get(key) ?? [];
        arr.push(start);
        startsByKey.set(key, arr);
      }
    } else if (kind === "PostToolUse" || kind === "PostToolUseFailure") {
      const tool_use_id = extractToolUseId(p);
      const isFail = kind === "PostToolUseFailure" || p.is_interrupt === true;
      const input = extractToolInput(p);
      const rec: OutcomeRecord = {
        outcome: isFail ? "failure" : "ok",
        result_text: isFail ? null : extractResultText(p),
        error_text: isFail ? (extractErrorText(p) ?? extractResultText(p)) : null,
        is_interrupt: asBool(p.is_interrupt),
        tool_name: extractToolName(p),
        tool_use_id,
        input,
        command: extractCommand(input, p),
        file_path: extractFilePath(input),
        e,
        scope: eventScope(e),
      };
      outcomes.push(rec);
      if (tool_use_id) {
        const key = scopedToolKey(e, tool_use_id);
        const arr = outcomesByKey.get(key) ?? [];
        arr.push(rec);
        outcomesByKey.set(key, arr);
      }
    }
  }

  function unambiguousOutcome(start: ToolStart): OutcomeRecord | null {
    if (!start.tool_use_id) return null;
    const key = scopedToolKey(start.e, start.tool_use_id);
    const startsForKey = startsByKey.get(key) ?? [];
    const outcomesForKey = outcomesByKey.get(key) ?? [];
    if (startsForKey.length !== 1 || outcomesForKey.length !== 1) return null;
    const out = outcomesForKey[0];
    // identity scope is already in key; this is defensive
    if (out.scope !== start.scope) return null;
    return out;
  }

  const correlatedOutcomeEventIds = new Set<string>();

  for (const start of starts) {
    const out = unambiguousOutcome(start);
    if (out) correlatedOutcomeEventIds.add(out.e.event_id);
    if (isCommandTool(start.tool_name, start.command)) {
      commands.push(makeCommandFromStart(start, out));
    }
    if (isChangeTool(start.tool_name)) {
      changes.push(makeChangeFromStart(start, out));
    }
  }

  // Prompts and outcome-derived evidence/failures from actual outcome events.
  const seenFailureEvent = new Set<string>();
  for (const e of events) {
    const p = asObj(e.payload);
    if (!p) continue;
    const kind = asText(p.hook_event_name) ?? asText(p.type) ?? "";
    if (kind === "UserPromptSubmit") {
      const text = extractPrompt(p);
      prompts.push({
        id: e.event_id,
        seq: e.source_sequence,
        recorded_at: e.recorded_at,
        received_at: e.received_at,
        text: clip(text ?? "(Prompt recorded, but no text was available.)", 8000),
        source: eventSource(e),
      });
    }
  }

  for (const out of outcomes) {
    if (out.outcome === "failure") {
      if (!seenFailureEvent.has(out.e.event_id)) {
        seenFailureEvent.add(out.e.event_id);
        failures.push({
          id: out.e.event_id,
          seq: out.e.source_sequence,
          recorded_at: out.e.recorded_at,
          received_at: out.e.received_at,
          tool_name: out.tool_name,
          tool_use_id: out.tool_use_id,
          message: out.error_text
            ? clip(out.error_text, 4000)
            : "Failure recorded, but no message was available.",
          is_interrupt: out.is_interrupt,
          source: eventSource(out.e),
        });
      }
    }

    // Surface missing-start outcome-only command/change evidence when not unambiguously correlated.
    if (correlatedOutcomeEventIds.has(out.e.event_id)) continue;
    const cmd = makeCommandFromOutcome(out, startsByKey);
    if (cmd) commands.push(cmd);
    const change = makeChangeFromOutcome(out, startsByKey);
    if (change) changes.push(change);
  }

  // Keep stable order by source sequence then event id.
  const bySeq = <T extends { seq: number; id: string }>(a: T, b: T) =>
    a.seq !== b.seq ? a.seq - b.seq : a.id.localeCompare(b.id);
  prompts.sort(bySeq);
  commands.sort(bySeq);
  failures.sort(bySeq);
  changes.sort(bySeq);

  return { prompts, commands, failures, changes };
}

export function projectionStatusMessage(s: ProjectionStatus): string {
  if (s.state === "loading") return "Loading recorded session evidence…";
  if (s.state === "ready")
    return `Loaded ${s.events} recorded event${s.events === 1 ? "" : "s"} for this session.`;
  if (s.state === "error") {
    if (s.reason === "invalid_response")
      return "The project service returned an unexpected response. This view may be incomplete.";
    if (s.reason === "page_gap") return "A paging gap was detected. This view may be incomplete.";
    return "The project service could not load the full recorded session. This view may be incomplete.";
  }
  // partial
  if (s.reason === "max_requests")
    return `Stopped after ${s.pages} requests (limit ${PROJECTION_MAX_REQUESTS}). This view is partial.`;
  if (s.reason === "max_events")
    return `Stopped after ${s.events} events (limit ${PROJECTION_MAX_EVENTS}). This view is partial.`;
  if (s.reason === "max_bytes")
    return `Stopped after ${formatBytes(s.bytes)} of retained data (limit ${formatBytes(PROJECTION_MAX_BYTES)}). This view is partial.`;
  if (s.reason === "page_gap") return "A paging gap was detected. This view is partial.";
  if (s.reason === "invalid_response")
    return "The project service returned an unexpected response. This view is partial.";
  if (s.reason === "rpc_error")
    return "The project service could not load more recorded events. This view is partial.";
  return "This view is partial.";
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
}

export function emptyProjection(): SessionProjection {
  return { prompts: [], commands: [], failures: [], changes: [] };
}
