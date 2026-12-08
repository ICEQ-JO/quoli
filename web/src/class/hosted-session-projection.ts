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
  source: SessionRef & { event_id: string; source_sequence: number };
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
  // Inert recorded evidence. Never current repo state.
  before: string | null;
  after: string | null;
  content: string | null;
  raw_input: string | null;
  source: SessionRef & { event_id: string; source_sequence: number };
};

export type SessionProjection = {
  prompts: PromptItem[];
  commands: CommandItem[];
  failures: FailureItem[];
  changes: ChangeItem[];
};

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

type ToolStart = {
  tool_use_id: string | null;
  tool_name: string;
  input: Record<string, unknown> | null;
  command: string | null;
  file_path: string | null;
  e: SessionEvent;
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
};

export function projectSessionEvents(events: SessionEvent[]): SessionProjection {
  const prompts: PromptItem[] = [];
  const commands: CommandItem[] = [];
  const failures: FailureItem[] = [];
  const changes: ChangeItem[] = [];

  const startsById = new Map<string, ToolStart[]>();
  const startsUnkeyed: ToolStart[] = [];
  const outcomesById = new Map<string, OutcomeRecord[]>();
  const consumedOutcomeIds = new Map<string, number>();

  // First pass: collect starts and outcomes.
  const starts: ToolStart[] = [];
  for (const e of events) {
    const p = asObj(e.payload);
    if (!p) continue;
    const kind = asText(p.hook_event_name) ?? asText(p.type) ?? "";
    if (kind === "PreToolUse") {
      const tool_name = extractToolName(p) ?? "Tool";
      const input = extractToolInput(p);
      const start: ToolStart = {
        tool_use_id: extractToolUseId(p),
        tool_name,
        input,
        command: extractCommand(input, p),
        file_path: extractFilePath(input),
        e,
      };
      starts.push(start);
      if (start.tool_use_id) {
        const arr = startsById.get(start.tool_use_id) ?? [];
        arr.push(start);
        startsById.set(start.tool_use_id, arr);
      } else {
        startsUnkeyed.push(start);
      }
    } else if (kind === "PostToolUse" || kind === "PostToolUseFailure") {
      const id = extractToolUseId(p);
      const isFail = kind === "PostToolUseFailure" || p.is_interrupt === true;
      const rec: OutcomeRecord = {
        outcome: isFail ? "failure" : "ok",
        result_text: isFail ? null : extractResultText(p),
        error_text: isFail ? (extractErrorText(p) ?? extractResultText(p)) : null,
        is_interrupt: asBool(p.is_interrupt),
        tool_name: extractToolName(p),
      };
      if (id) {
        const arr = outcomesById.get(id) ?? [];
        arr.push(rec);
        outcomesById.set(id, arr);
      } else {
        // no tool_use_id: keep as uncorrelated; we still surface failures
        // store under a sentinel impossible key by pushing to failures/commands later via scan
        // handled in second pass over events
      }
    }
  }

  function takeOutcome(id: string | null): OutcomeRecord | null {
    if (!id) return null;
    const arr = outcomesById.get(id);
    if (!arr || arr.length === 0) return null;
    const idx = consumedOutcomeIds.get(id) ?? 0;
    if (idx >= arr.length) return arr[arr.length - 1] ?? null; // ambiguous duplicate; keep explicit last
    consumedOutcomeIds.set(id, idx + 1);
    return arr[idx];
  }

  // Build command/change items from starts.
  for (const start of starts) {
    const outcome = takeOutcome(start.tool_use_id);
    const out: OutcomeRecord = outcome ?? {
      outcome: "unknown",
      result_text: null,
      error_text: null,
      is_interrupt: null,
      tool_name: null,
    };
    const source = eventSource(start.e);

    if (isCommandTool(start.tool_name, start.command)) {
      commands.push({
        id: start.e.event_id,
        seq: start.e.source_sequence,
        recorded_at: start.e.recorded_at,
        received_at: start.e.received_at,
        tool_name: start.tool_name,
        command: start.command ? clip(start.command, 8000) : null,
        tool_use_id: start.tool_use_id,
        outcome: out.outcome,
        result_text: out.result_text ? clip(out.result_text, 8000) : null,
        error_text: out.error_text ? clip(out.error_text, 8000) : null,
        source,
      });
    }

    if (isChangeTool(start.tool_name)) {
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
      changes.push({
        id: start.e.event_id,
        seq: start.e.source_sequence,
        recorded_at: start.e.recorded_at,
        received_at: start.e.received_at,
        kind: changeKind(start.tool_name),
        tool_name: start.tool_name,
        file_path: start.file_path,
        tool_use_id: start.tool_use_id,
        outcome: out.outcome,
        before: before != null ? clip(before, 12000) : null,
        after: after != null ? clip(after, 12000) : null,
        content: content != null ? clip(content, 12000) : null,
        raw_input: input ? clip(jsonText(input) ?? "", 12000) || null : null,
        source,
      });
    }

    if (out.outcome === "failure") {
      failures.push({
        id: `${start.e.event_id}:failure`,
        seq: start.e.source_sequence,
        recorded_at: start.e.recorded_at,
        received_at: start.e.received_at,
        tool_name: start.tool_name,
        tool_use_id: start.tool_use_id,
        message: out.error_text ? clip(out.error_text, 4000) : null,
        is_interrupt: out.is_interrupt,
        source,
      });
    }
  }

  // Second pass: prompts and failures that have no start correlation (or no tool_use_id).
  for (const e of events) {
    const p = asObj(e.payload);
    if (!p) continue;
    const kind = asText(p.hook_event_name) ?? asText(p.type) ?? "";
    if (kind === "UserPromptSubmit") {
      const text = extractPrompt(p);
      if (text) {
        prompts.push({
          id: e.event_id,
          seq: e.source_sequence,
          recorded_at: e.recorded_at,
          received_at: e.received_at,
          text: clip(text, 8000),
          source: eventSource(e),
        });
      } else {
        prompts.push({
          id: e.event_id,
          seq: e.source_sequence,
          recorded_at: e.recorded_at,
          received_at: e.received_at,
          text: "(Prompt recorded, but no text was available.)",
          source: eventSource(e),
        });
      }
    } else if (kind === "PostToolUseFailure") {
      const id = extractToolUseId(p);
      // If no id, or id didn't match any start, surface as failure.
      const matchedStart = id ? (startsById.get(id)?.length ?? 0) > 0 : false;
      if (!id || !matchedStart) {
        failures.push({
          id: e.event_id,
          seq: e.source_sequence,
          recorded_at: e.recorded_at,
          received_at: e.received_at,
          tool_name: extractToolName(p),
          tool_use_id: id,
          message: clip(
            extractErrorText(p) ?? extractResultText(p) ?? "Tool failure recorded.",
            4000,
          ),
          is_interrupt: asBool(p.is_interrupt),
          source: eventSource(e),
        });
      }
    } else if (kind === "PostToolUse") {
      // Uncorrelated ok results without a start: don't invent a command/change; ignore for overview
      // (Activity tab still shows raw event).
    }
  }

  // de-dupe failures by id (can happen when start+outcome both added)
  const seenFail = new Set<string>();
  const dedupFailures = failures.filter((f) => {
    const k = `${f.source.event_id}:${f.tool_use_id ?? ""}:${f.message ?? ""}`;
    if (seenFail.has(k)) return false;
    seenFail.add(k);
    return true;
  });

  return { prompts, commands, failures: dedupFailures, changes };
}

export function countProjection(proj: SessionProjection): {
  prompts: number;
  commands: number;
  failures: number;
  changes: number;
} {
  return {
    prompts: proj.prompts.length,
    commands: proj.commands.length,
    failures: proj.failures.length,
    changes: proj.changes.length,
  };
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

export function isProjectionComplete(s: ProjectionStatus): boolean {
  return s.state === "ready" && s.reason === null;
}
