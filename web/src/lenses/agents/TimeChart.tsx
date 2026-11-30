import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import type { SessionDetail, ToolCall } from "../../../../shared/model.ts";
import { onRoveKey, toolLabel } from "../../a11y.ts";
import { CATEGORY, clock, compact, plural, tokenSum } from "../../format.ts";
import type { Selection } from "../../state.ts";
import { agentCounts, chartBounds, chartLanes, formatDuration, laneBars } from "./chart.ts";
import { took } from "./helpers.ts";
import { KindIcon } from "./Timeline.tsx";

interface Props {
  session: SessionDetail;
  visible: Set<string>;
  selection: Selection;
  cursorId: string | null;
  select: (s: Selection) => void;
}

function useNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 720px)");
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

export function TimeChart({ session, visible, selection, cursorId, select }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const all = useMemo(
    () => [...session.toolCalls].sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    [session],
  );
  const lanes = useMemo(() => chartLanes(session, all), [session, all]);
  const bounds = useMemo(() => chartBounds(all, session), [all, session]);
  const counts = useMemo(() => agentCounts(session), [session]);
  const narrow = useNarrow();
  const selectedId = selection?.kind === "tool" ? selection.id : null;
  const focusId = selectedId ?? cursorId;
  const tabId: string | undefined =
    (all.some((c) => c.id === selectedId) ? selectedId : all[0]?.id) ?? undefined;

  useEffect(() => {
    if (!focusId || !root.current) return;
    const scope = narrow ? ".ag-chart-list" : ".ag-chart-plot";
    for (const el of root.current.querySelectorAll<HTMLElement>(`${scope} [data-call-id]`)) {
      if (el.dataset.callId === focusId) {
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        return;
      }
    }
  }, [focusId, narrow]);

  if (all.length === 0) {
    return (
      <div className="ag ag-chart" ref={root}>
        <div className="ag-chart-empty">
          <p>No tool calls were recorded for this session yet.</p>
          <p className="faint">
            {counts.main} main agent · {plural(counts.subagents, "subagent")}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="ag ag-chart" ref={root}>
      <div className="ag-chart-inner">
        <div className="ag-chart-head">
          <div>
            <p className="ag-chart-summary">
              <strong>{plural(all.length, "call")}</strong>
              <span className="faint">
                {" "}
                · {counts.main} main agent · {plural(counts.subagents, "subagent")}
              </span>
              {bounds && (
                <span className="faint">
                  {" "}
                  · {clock(new Date(bounds.start).toISOString())}–
                  {clock(new Date(bounds.end).toISOString())}
                </span>
              )}
            </p>
            <p className="faint ag-chart-note">
              Bars use recorded start and end times. Unknown ends are marked.
            </p>
          </div>
          {/* biome-ignore lint/a11y/useSemanticElements: visual legend, not a form fieldset */}
          <div className="ag-chart-legend" role="group" aria-label="Legend">
            {(["read", "edit", "run", "search", "agent", "web"] as const).map((c) => (
              <span
                key={c}
                className="ag-chart-key"
                style={{ "--c": CATEGORY[c].color } as CSSProperties}
              >
                {CATEGORY[c].label}
              </span>
            ))}
            <span className="ag-chart-key failed">failed</span>
            <span className="ag-chart-key unknown">unknown end</span>
          </div>
        </div>

        {/* biome-ignore lint/a11y/useSemanticElements: scrollable region, not a form fieldset */}
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable region must be keyboard reachable */}
        <div className="ag-chart-scroll" role="region" aria-label="Session time chart" tabIndex={0}>
          <div className="ag-chart-plot" data-rove-scope>
            <TimeAxis bounds={bounds} />
            {bounds ? (
              lanes.map((lane) => (
                <ChartLaneRow
                  key={lane.agent.id}
                  lane={lane}
                  bounds={bounds}
                  visible={visible}
                  selectedId={selectedId}
                  tabId={tabId}
                  narrow={narrow}
                  select={select}
                />
              ))
            ) : (
              <p className="ag-chart-empty">Recorded timestamps are missing for these calls.</p>
            )}
          </div>
        </div>

        <section className="ag-chart-list" aria-label="Time chart list alternative" data-rove-scope>
          <p className="ag-chart-list-title">List view</p>
          <ul className="ag-chart-list-items">
            {all.map((call) => {
              const future = !visible.has(call.id);
              const selected = selectedId === call.id;
              return (
                <li key={call.id}>
                  <button
                    type="button"
                    data-call-id={call.id}
                    className={`ag-chart-list-row rove ${selected ? "selected" : ""} ${future ? "future" : ""}`}
                    tabIndex={narrow && tabId === call.id ? 0 : -1}
                    aria-label={`${toolLabel(call, took(call))}${future ? ". After replay cursor" : ""}`}
                    onKeyDown={onRoveKey}
                    onClick={() => select({ kind: "tool", id: call.id })}
                  >
                    <KindIcon category={call.category} />
                    <span className="ag-chart-list-main">
                      <span className="ag-chart-list-name">{call.name.replace(/^mcp__/, "")}</span>
                      <span className="ag-chart-list-meta faint">
                        {laneName(session, call.agentId)} · {clock(call.startedAt)} ·{" "}
                        {formatDuration(call)}
                      </span>
                    </span>
                    <span className={`ag-chart-status ${call.status}${future ? " future" : ""}`}>
                      {future ? "After replay cursor" : statusLabel(call)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </div>
  );
}

function TimeAxis({ bounds }: { bounds: ReturnType<typeof chartBounds> }) {
  if (!bounds) return null;
  const ticks = axisTicks(bounds.start, bounds.end);
  return (
    <div className="ag-axis" aria-hidden="true">
      <div className="ag-lane-label ag-axis-label">Time</div>
      <div className="ag-axis-track">
        {ticks.map((tick) => (
          <div key={tick.at} className="ag-axis-tick" style={{ left: `${tick.pos * 100}%` }}>
            <span>{tick.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function axisTicks(start: number, end: number): { at: number; pos: number; label: string }[] {
  const span = Math.max(1, end - start);
  const count = 5;
  return Array.from({ length: count }, (_, i) => {
    const pos = i / (count - 1);
    const at = start + span * pos;
    return { at, pos, label: clock(new Date(at).toISOString()) };
  });
}

function ChartLaneRow({
  lane,
  bounds,
  visible,
  selectedId,
  tabId,
  narrow,
  select,
}: {
  lane: ReturnType<typeof chartLanes>[number];
  bounds: NonNullable<ReturnType<typeof chartBounds>>;
  visible: Set<string>;
  selectedId: string | null;
  tabId: string | undefined;
  narrow: boolean;
  select: (s: Selection) => void;
}) {
  const { bars, rows } = useMemo(() => laneBars(lane, bounds), [lane, bounds]);
  const height = Math.max(44, rows * 30 + 14);
  return (
    <div className="ag-lane" style={{ minHeight: height }}>
      <div className="ag-lane-label">
        <div className="ag-lane-title">
          {lane.agent.kind === "main"
            ? "Main agent"
            : `Subagent · ${lane.agent.type ?? lane.agent.id.slice(0, 8)}`}
        </div>
        <div className="ag-lane-meta faint">
          {plural(lane.calls.length, "call")} · {compact(tokenSum(lane.agent.tokens))} tokens
        </div>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: visual lane group, not a form fieldset */}
      <div
        className="ag-lane-track"
        style={{ height }}
        role="group"
        aria-label={`${lane.agent.kind === "main" ? "Main agent" : "Subagent"} lane`}
      >
        {bars.length === 0 ? (
          <div className="ag-lane-empty faint">No calls</div>
        ) : (
          bars.map((bar) => {
            const call = bar.call;
            const future = !visible.has(call.id);
            const selected = selectedId === call.id;
            const cat = CATEGORY[call.category];
            const label = `${toolLabel(call, took(call))}. ${clock(call.startedAt)}. ${formatDuration(call)}${bar.zero ? ". Zero duration" : ""}${bar.widened && !bar.zero ? ". Minimum display width; duration is shorter" : ""}${future ? ". After replay cursor" : ""}`;
            return (
              <button
                key={call.id}
                type="button"
                data-call-id={call.id}
                className={`ag-bar rove ${call.status} ${selected ? "selected" : ""} ${future ? "future" : ""} ${bar.unknownEnd ? "unknown-end" : ""}`}
                style={
                  {
                    "--c": cat.color,
                    left: `${bar.left * 100}%`,
                    width: `${bar.width * 100}%`,
                    top: 7 + bar.row * 30,
                  } as CSSProperties
                }
                aria-label={label}
                aria-pressed={selected}
                tabIndex={!narrow && tabId === call.id ? 0 : -1}
                onKeyDown={onRoveKey}
                onClick={() => select({ kind: "tool", id: call.id })}
                title={label}
              >
                <span className="ag-bar-name">{call.name.replace(/^mcp__/, "")}</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

function laneName(session: SessionDetail, agentId: string): string {
  const agent = session.agents.find((a) => a.id === agentId);
  if (!agent) return agentId;
  return agent.kind === "main" ? "Main agent" : `Subagent ${agent.type ?? agent.id.slice(0, 8)}`;
}

function statusLabel(call: ToolCall): string {
  if (call.status === "failed") return "Failed";
  if (call.status === "running") return "Running";
  return took(call) || "OK";
}
