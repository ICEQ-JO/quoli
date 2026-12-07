/** Pure hosted session review-state helpers (no DOM/React/Supabase). */

import { AGENT_KINDS, type AgentKind } from "../../../shared/model.ts";
import { isUuid, type SessionRef } from "./hosted-sessions.ts";

export type ReviewState = {
  schema_version: 1;
  project_id: string;
  source_id: string;
  agent: SessionRef["agent"];
  session_id: string;
  state_version: number;
  current_event_count: number;
  current_max_source_sequence: number | null;
  reviewed_event_count: number | null;
  reviewed_max_source_sequence: number | null;
  reviewed_at: string | null;
  is_reviewed: boolean;
};

const AGENTS = new Set<string>(AGENT_KINDS);
function isAgent(v: unknown): v is AgentKind {
  return typeof v === "string" && AGENTS.has(v);
}
function isSessionId(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 1) return false;
  let n = 0;
  for (const _ of v) {
    n++;
    if (n > 256) return false;
  }
  return true;
}
function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function hasOnly(v: Record<string, unknown>, keys: string[]): boolean {
  const k = Object.keys(v);
  return k.length === keys.length && keys.every((x) => k.includes(x));
}
function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 9007199254740991;
}
function isSafePosInt(v: unknown): v is number {
  return isSafeInt(v) && v >= 1;
}
function isIsoTs(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::\d{2})?)$/.exec(
      v,
    );
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6]);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || s > 59) return false;
  const maxDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d < 1 || d > maxDay) return false;
  const tz = m[8];
  const norm = /^[+-]\d{2}$/.test(tz) ? `${v}:00` : v;
  return !Number.isNaN(Date.parse(norm));
}

const KEYS = [
  "schema_version",
  "project_id",
  "source_id",
  "agent",
  "session_id",
  "state_version",
  "current_event_count",
  "current_max_source_sequence",
  "reviewed_event_count",
  "reviewed_max_source_sequence",
  "reviewed_at",
  "is_reviewed",
];

export function parseReviewState(
  value: unknown,
  ctx: { project_id: string; source_id: string; agent: string; session_id: string },
): ReviewState | null {
  if (!isObj(value) || !hasOnly(value, KEYS)) return null;
  if (value.schema_version !== 1) return null;
  if (!isUuid(value.project_id) || value.project_id !== ctx.project_id) return null;
  if (!isUuid(value.source_id) || value.source_id !== ctx.source_id) return null;
  if (!isAgent(value.agent) || value.agent !== ctx.agent) return null;
  if (!isSessionId(value.session_id) || value.session_id !== ctx.session_id) return null;
  if (!isSafeInt(value.state_version)) return null;
  if (!isSafeInt(value.current_event_count)) return null;

  const max = value.current_max_source_sequence;
  if (max !== null && !isSafePosInt(max)) return null;
  if (value.current_event_count === 0 && max !== null) return null;
  if (value.current_event_count > 0 && !isSafePosInt(max)) return null;

  const re = value.reviewed_event_count;
  const rm = value.reviewed_max_source_sequence;
  const ra = value.reviewed_at;
  const anchorNull = re === null && rm === null && ra === null;
  const anchorFull = re !== null && rm !== null && ra !== null;
  if (!anchorNull && !anchorFull) return null;
  if (anchorFull) {
    if (!isSafePosInt(re) || !isSafePosInt(rm) || !isIsoTs(ra)) return null;
    if (value.state_version === 0) return null;
    if ((re as number) > value.current_event_count) return null;
    if ((rm as number) > (max as number)) return null;
  }

  if (typeof value.is_reviewed !== "boolean") return null;
  const derived = re !== null && rm !== null && re === value.current_event_count && rm === max;
  if (value.is_reviewed !== derived) return null;
  // anchor must be internally consistent with "no evidence means cannot be reviewed"
  if (value.is_reviewed && value.current_event_count === 0) return null;

  return {
    schema_version: 1,
    project_id: value.project_id,
    source_id: value.source_id,
    agent: value.agent,
    session_id: value.session_id,
    state_version: value.state_version,
    current_event_count: value.current_event_count,
    current_max_source_sequence: max as number | null,
    reviewed_event_count: (re as number | null) ?? null,
    reviewed_max_source_sequence: (rm as number | null) ?? null,
    reviewed_at: (ra as string | null) ?? null,
    is_reviewed: value.is_reviewed,
  };
}

export function sameReviewEvidence(a: ReviewState, b: ReviewState): boolean {
  return (
    a.state_version === b.state_version &&
    a.current_event_count === b.current_event_count &&
    a.current_max_source_sequence === b.current_max_source_sequence &&
    a.reviewed_event_count === b.reviewed_event_count &&
    a.reviewed_max_source_sequence === b.reviewed_max_source_sequence &&
    a.reviewed_at === b.reviewed_at &&
    a.is_reviewed === b.is_reviewed
  );
}

export function reviewChanged(before: ReviewState, after: ReviewState): boolean {
  return !sameReviewEvidence(before, after);
}

export function canMarkReviewed(state: ReviewState | null): boolean {
  return !!state && !state.is_reviewed && state.current_event_count > 0;
}

export function canUndoReview(state: ReviewState | null): boolean {
  return !!state && state.reviewed_event_count !== null && state.state_version > 0;
}

export function reviewStatusLabel(state: ReviewState): string {
  if (state.current_event_count === 0) return "No stored evidence yet";
  if (state.is_reviewed) return "Reviewed at this evidence revision";
  if (state.reviewed_event_count !== null) return "Review reopened (new evidence)";
  return "Not reviewed";
}

export function reviewDetail(state: ReviewState): string {
  if (state.current_event_count === 0) {
    return "No stored evidence is recorded for this session.";
  }
  const ev = `${state.current_event_count} recorded event${state.current_event_count === 1 ? "" : "s"}`;
  if (state.is_reviewed) {
    return `You marked this session reviewed at ${ev}. This records a personal review decision, not proof that every change is correct.`;
  }
  if (state.reviewed_event_count !== null) {
    return `Stored evidence changed after your last review (${ev} now). Refresh and review the new evidence before marking it reviewed.`;
  }
  return `${ev} stored. Review the recorded evidence, then mark it reviewed when you are done.`;
}
