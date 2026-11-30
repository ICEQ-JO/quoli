import type { AgentNode, SessionDetail, ToolCall } from "../../../../shared/model.ts";

// Single minimum display width (fraction of track) so short calls stay visible and clickable.
export const MIN_BAR_WIDTH = 0.028;

export interface ChartLane {
  agent: AgentNode;
  calls: ToolCall[];
}

export interface ChartBounds {
  start: number;
  end: number;
}

export interface ChartBar {
  call: ToolCall;
  /** 0..1 within bounds, using the displayed width. */
  left: number;
  /** 0..1 within bounds. Always >= MIN_BAR_WIDTH so short calls stay visible/clickable. */
  width: number;
  /** Recorded end was missing. */
  unknownEnd: boolean;
  /** Recorded duration is zero. */
  zero: boolean;
  /** Display width is wider than the recorded duration. */
  widened: boolean;
  /** Vertical slot within the lane to keep overlaps readable. */
  row: number;
}

const t = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const n = Date.parse(iso);
  return Number.isFinite(n) ? n : null;
};

/** Chart lanes: main first, then subagents in session order, only agents present in session. */
export function chartLanes(session: SessionDetail, calls: ToolCall[]): ChartLane[] {
  const byAgent = new Map<string, ToolCall[]>();
  for (const c of calls) byAgent.set(c.agentId, [...(byAgent.get(c.agentId) ?? []), c]);
  const main = session.agents.filter((a) => a.kind === "main");
  const subs = session.agents.filter((a) => a.kind === "subagent");
  return [...main, ...subs].map((agent) => ({ agent, calls: byAgent.get(agent.id) ?? [] }));
}

export function agentCounts(session: SessionDetail): { main: number; subagents: number } {
  let main = 0;
  let subagents = 0;
  for (const a of session.agents) {
    if (a.kind === "subagent") subagents++;
    else main++;
  }
  return { main, subagents };
}

/**
 * Time bounds from recorded timestamps only. Unknown ends extend to the latest recorded time so
 * the bar is visible, but are marked unknownEnd. Returns null when there are no usable times.
 */
export function chartBounds(calls: ToolCall[], session: SessionDetail): ChartBounds | null {
  let start = Infinity;
  let end = -Infinity;
  const see = (n: number | null) => {
    if (n === null) return;
    if (n < start) start = n;
    if (n > end) end = n;
  };
  for (const c of calls) {
    see(t(c.startedAt));
    see(t(c.endedAt));
  }
  see(t(session.startedAt));
  see(t(session.endedAt));
  see(t(session.lastAt));
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (end < start) end = start;
  return { start, end };
}

export function chartBar(call: ToolCall, bounds: ChartBounds): ChartBar | null {
  const start = t(call.startedAt);
  if (start === null) return null;
  const rawEnd = t(call.endedAt);
  const unknownEnd = rawEnd === null;
  let end = rawEnd ?? bounds.end;
  if (end < start) end = start;
  const zero = !unknownEnd && end === start;
  const span = Math.max(1, bounds.end - bounds.start);
  const rawLeft = clamp((start - bounds.start) / span, 0, 1);
  const rawRight = clamp((end - bounds.start) / span, 0, 1);
  const recordedWidth = Math.max(0, rawRight - rawLeft);
  const width = clamp(Math.max(recordedWidth, MIN_BAR_WIDTH), MIN_BAR_WIDTH, 1);
  const left = clamp(rawLeft, 0, 1 - width);
  return { call, left, width, unknownEnd, zero, widened: width > recordedWidth + 1e-6, row: 0 };
}

/** Assign vertical rows so overlapping displayed bars in one lane remain visible and clickable. */
export function layoutBars(bars: ChartBar[]): ChartBar[] {
  const items = bars
    .map((bar) => ({ bar, start: bar.left, end: bar.left + bar.width }))
    .sort(
      (a, b) =>
        a.start - b.start ||
        a.end - b.end ||
        (t(a.bar.call.startedAt) ?? 0) - (t(b.bar.call.startedAt) ?? 0) ||
        a.bar.call.id.localeCompare(b.bar.call.id),
    );
  // End position per row using displayed extents; no tolerance for collisions.
  const rows: number[] = [];
  return items.map(({ bar, start, end }) => {
    let row = rows.findIndex((rowEnd) => start >= rowEnd);
    if (row === -1) {
      row = rows.length;
      rows.push(end);
    } else {
      rows[row] = Math.max(rows[row], end);
    }
    return { ...bar, row };
  });
}

export function laneBars(lane: ChartLane, bounds: ChartBounds): { bars: ChartBar[]; rows: number } {
  const bars = lane.calls.map((c) => chartBar(c, bounds)).filter((b): b is ChartBar => b !== null);
  const laid = layoutBars(bars);
  const rows = laid.reduce((m, b) => Math.max(m, b.row + 1), 1);
  return { bars: laid, rows };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function formatDuration(call: ToolCall): string {
  const start = t(call.startedAt);
  const end = t(call.endedAt);
  if (start === null) return "Unknown time";
  if (end === null) return call.status === "running" ? "Running, end unknown" : "End unknown";
  const ms = Math.max(0, end - start);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
