import { useMemo, useState } from "react";
import type { LensContext } from "../state.ts";
import { type CallFilter, matchesFilter, subagentUnits } from "./agents/helpers.ts";
import { TimeChart } from "./agents/TimeChart.tsx";
import { Timeline } from "./agents/Timeline.tsx";
import { setAgentsView, useAgentsView } from "./agents/view.ts";
import "./agents/agents.css";

export function AgentsLens(ctx: LensContext) {
  const { session, calls, selection, select } = ctx;
  const view = useAgentsView();
  const [filter, setFilter] = useState<CallFilter>("all");

  const mainId = session?.agents.find((a) => a.kind === "main")?.id ?? "main";
  const counts = useMemo(() => {
    const all = session?.toolCalls ?? [];
    const n = (f: CallFilter) => all.filter((c) => matchesFilter(c, f, mainId)).length;
    return {
      all: all.length,
      failed: n("failed"),
      edits: n("edits"),
      commands: n("commands"),
      subagents: n("subagents"),
      subagentAgents: subagentUnits(session?.agents ?? [], all, mainId).agents,
    };
  }, [session, mainId]);

  const toolbar = session && (
    <div className="ag-toolbar">
      {view === "timeline" ? (
        <fieldset className="segmented ag-filters">
          <legend className="sr-only">Show calls</legend>
          <span className="ag-unit" aria-hidden="true">
            Calls
          </span>
          {FILTERS.map(([f, label]) => (
            <button
              type="button"
              key={f}
              aria-pressed={filter === f}
              className={`${filter === f ? "active" : ""} ${f === "failed" && counts.failed ? "has-fail" : ""}`}
              disabled={f !== "all" && counts[f] === 0}
              onClick={() => setFilter(f)}
              title={
                f === "subagents"
                  ? `${counts.subagentAgents} ${counts.subagentAgents === 1 ? "subagent" : "subagents"} ran; ${counts.subagents} calls started them or were made by them`
                  : `${counts[f]} ${counts[f] === 1 ? "call" : "calls"}`
              }
            >
              {label}
              <span className="seg-count">
                {counts[f]}
                <span className="sr-only"> {counts[f] === 1 ? "call" : "calls"}</span>
              </span>
            </button>
          ))}
        </fieldset>
      ) : (
        <span className="faint ag-toolbar-note">Time chart from recorded start and end times</span>
      )}
      <fieldset className="segmented">
        <legend className="sr-only">Agents view</legend>
        {(["timeline", "chart"] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={view === v}
            className={view === v ? "active" : ""}
            onClick={() => setAgentsView(v)}
          >
            {v === "timeline" ? "Steps" : "Time chart"}
          </button>
        ))}
      </fieldset>
    </div>
  );

  return (
    <div className="agents-lens">
      {toolbar}
      <div className="ag-body">
        {view === "timeline" && session ? (
          <Timeline
            session={session}
            visible={new Set(calls.map((c) => c.id))}
            selection={selection}
            cursorId={calls.at(-1)?.id ?? null}
            select={select}
            filter={filter}
          />
        ) : session ? (
          <TimeChart
            session={session}
            visible={new Set(calls.map((c) => c.id))}
            selection={selection}
            cursorId={calls.at(-1)?.id ?? null}
            select={select}
          />
        ) : (
          <div className="board-empty">
            Select a session to see recorded prompts, tool calls, and subagents in time order.
          </div>
        )}
      </div>
    </div>
  );
}

const FILTERS: [CallFilter, string][] = [
  ["all", "All"],
  ["failed", "Failed"],
  ["edits", "Edits"],
  ["commands", "Commands"],
  ["subagents", "Subagent calls"],
];
