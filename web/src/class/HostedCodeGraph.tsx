import { useCallback, useMemo, useState } from "react";
import { CodeCanvas, describeNode, type NodeFlags } from "../lenses/map/CodeCanvas.tsx";
import { Database } from "../lenses/map/Database.tsx";
import { EXPLORATION_LIMIT, type PlacedNode, revealNodes } from "../lenses/map/exploration.ts";
import { indexGraph, nodeOf } from "../lenses/map/graph.ts";
import { Routes } from "../lenses/map/Routes.tsx";
import type { HostedArtifactGraph } from "./hosted-code-graph.ts";
import { graphCoverageSummary } from "./hosted-code-graph.ts";
import "../lenses/map/map.css";
import "../lenses/map/exploration.css";

type View = "graph" | "routes" | "database";

const VIEWS: { id: View; label: string }[] = [
  { id: "graph", label: "Graph" },
  { id: "routes", label: "Routes" },
  { id: "database", label: "Database" },
];

function neutralFlags(): NodeFlags {
  return { edited: false, fileEdited: false, read: false, reached: false };
}

function initialPlacement(ids: string[]): PlacedNode[] {
  // Stable, simple layout: place in columns without session-reach semantics.
  const out: PlacedNode[] = [];
  const cols = 3;
  for (const id of ids) {
    if (out.length >= EXPLORATION_LIMIT) break;
    const i = out.length;
    out.push({ id, x: (i % cols) * 300, y: Math.floor(i / cols) * 120 });
  }
  return out;
}

export function HostedCodeGraph({
  graph,
  onOpenSource,
}: {
  graph: HostedArtifactGraph;
  onOpenSource: (file: string, line: number | null) => void;
}) {
  const idx = useMemo(() => indexGraph(graph), [graph]);
  const [view, setView] = useState<View>("graph");
  const [selected, setSelected] = useState<string | null>(null);

  const cappedIds = useMemo(() => {
    const ids: string[] = [];
    for (const r of graph.routes ?? []) ids.push(r.id);
    for (const t of graph.tables ?? []) ids.push(t.id);
    for (const s of graph.symbols) {
      if (s.kind === "module") continue;
      ids.push(s.id);
    }
    if (ids.length === 0) for (const s of graph.symbols) ids.push(s.id);
    return ids.slice(0, EXPLORATION_LIMIT);
  }, [graph]);

  const [placed, setPlaced] = useState<PlacedNode[]>(() =>
    initialPlacement(cappedIds.slice(0, Math.min(24, cappedIds.length))),
  );
  const placedIds = useMemo(() => new Set(placed.map((p) => p.id)), [placed]);

  const selectedDesc = useMemo(
    () => (selected ? describeNode(idx, selected) : null),
    [idx, selected],
  );
  const selectedNode = useMemo(() => (selected ? nodeOf(idx, selected) : null), [idx, selected]);

  const pick = useCallback(
    (id: string) => {
      setSelected(id);
      const d = describeNode(idx, id);
      if (d) onOpenSource(d.file, d.line);
    },
    [idx, onOpenSource],
  );

  const showMore = useCallback(() => {
    const hidden = cappedIds.filter((id) => !placedIds.has(id));
    if (hidden.length === 0) return;
    const origin = placed[placed.length - 1]?.id;
    setPlaced((cur) => revealNodes(cur, hidden.slice(0, 12), origin, 1));
  }, [cappedIds, placedIds, placed]);

  const flagsOf = useCallback((_id: string, _file: string) => neutralFlags(), []);
  const coverage = graph.coverage;
  const routes = graph.routes ?? [];
  const tables = graph.tables ?? [];
  const hiddenCount = Math.max(0, cappedIds.length - placed.length);

  return (
    <section className="class-graph" aria-label="Published code graph">
      <div className="class-graph-head">
        <div>
          <p className="field-label">Derived source graph</p>
          <p className="faint class-code-note">
            Built from selected published source files. Static source relationships only; not a live
            checkout, runtime trace, or deployment proof.
          </p>
        </div>
        <section className="class-graph-tabs" aria-label="Graph view">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              aria-pressed={view === v.id}
              className={`btn${view === v.id ? " is-on" : ""}`}
              onClick={() => setView(v.id)}
            >
              {v.label}
            </button>
          ))}
        </section>
      </div>

      <section className="class-graph-meta" aria-label="Graph coverage">
        <p className="faint">{graphCoverageSummary(coverage)}</p>
        {coverage.missingEligibleFiles.length > 0 && (
          <details className="class-code-omissions">
            <summary>Missing stored file bodies ({coverage.missingEligibleFiles.length})</summary>
            <ul className="class-code-omit-list">
              {coverage.missingEligibleFiles.slice(0, 200).map((p) => (
                <li key={p}>
                  <code>{p}</code>
                </li>
              ))}
            </ul>
          </details>
        )}
        {coverage.unsupportedFiles.length > 0 && (
          <details className="class-code-omissions">
            <summary>Unsupported for graph analysis ({coverage.unsupportedFiles.length})</summary>
            <ul className="class-code-omit-list">
              {coverage.unsupportedFiles.slice(0, 200).map((p) => (
                <li key={p}>
                  <code>{p}</code>
                </li>
              ))}
            </ul>
          </details>
        )}
        {coverage.unavailableReason && (
          <p className="faint class-code-note">Coverage: {coverage.unavailableReason}.</p>
        )}
      </section>

      {view === "graph" && (
        <div className="class-graph-panel">
          {placed.length === 0 ? (
            <p className="faint">
              No graph nodes were produced for the selected files. Try Routes or Database, or select
              different files.
            </p>
          ) : (
            <>
              <div className="class-graph-canvas code-exploration">
                <CodeCanvas
                  idx={idx}
                  placed={placed}
                  selected={selected}
                  pick={pick}
                  flagsOf={flagsOf}
                  fitKey={`${graph.source.projectId}:${graph.source.revisionId}:${placed.length}:${view}`}
                  fitMinZoom={0.15}
                  legend={
                    <>
                      <span>Static source relationships</span>
                      <span>Dashed edges: possible relationship</span>
                    </>
                  }
                />
              </div>
              <div className="class-graph-canvas-actions">
                {hiddenCount > 0 && (
                  <button type="button" className="btn" onClick={showMore}>
                    Show {Math.min(hiddenCount, 12)} more nodes
                  </button>
                )}
                <p className="faint">
                  Showing {placed.length} of {cappedIds.length} graph nodes on the canvas (graph
                  limit {EXPLORATION_LIMIT}).
                </p>
              </div>
            </>
          )}

          <section className="class-graph-provenance" aria-label="Selected node provenance">
            <p className="field-label">Node provenance</p>
            {selectedDesc && selectedNode ? (
              <div className="class-graph-provenance-body">
                <p>
                  <strong>{selectedDesc.name}</strong>{" "}
                  <span className="faint">({selectedDesc.kind})</span>
                </p>
                <p className="faint class-code-filepath">
                  <code>
                    {selectedDesc.file}:{selectedDesc.line}
                  </code>
                </p>
                <p className="faint">
                  Source location is from the selected published revision. Selecting it opens the
                  stored source file in the reader.
                </p>
                <button
                  type="button"
                  className="btn"
                  onClick={() => onOpenSource(selectedDesc.file, selectedDesc.line)}
                >
                  Open source file
                </button>
              </div>
            ) : (
              <p className="faint">Select a node to see its source file and line.</p>
            )}
          </section>

          <details className="class-code-omissions">
            <summary>Node list (keyboard alternative, {cappedIds.length} shown)</summary>
            <p className="faint class-code-note">
              List is capped to {EXPLORATION_LIMIT} nodes for readability.
            </p>
            <ul className="class-graph-node-list">
              {cappedIds.map((id) => {
                const d = describeNode(idx, id);
                if (!d) return null;
                return (
                  <li key={id}>
                    <button
                      type="button"
                      className={`class-graph-node-pick${selected === id ? " on" : ""}`}
                      aria-pressed={selected === id}
                      onClick={() => pick(id)}
                    >
                      <span className="class-code-file-path">{d.name}</span>
                      <span className="faint">
                        {d.kind} · {d.file}:{d.line}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </details>
        </div>
      )}

      {view === "routes" && (
        <div className="class-graph-panel">
          <Routes routes={routes} selected={selected} pick={pick} />
          <p className="faint class-code-note">
            Routes are derived from the selected published source files. Selecting a route opens its
            stored source file.
          </p>
        </div>
      )}

      {view === "database" && (
        <div className="class-graph-panel">
          <Database tables={tables} selected={selected} pick={pick} flagsOf={flagsOf} />
          <p className="faint class-code-note">
            Tables are derived from the selected published source files. Selecting a table opens its
            stored source file.
          </p>
        </div>
      )}
    </section>
  );
}
