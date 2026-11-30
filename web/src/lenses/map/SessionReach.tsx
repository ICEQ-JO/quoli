import { useEffect, useMemo, useState } from "react";
import type { CodeGraph, ToolCall } from "../../../../shared/model.ts";
import { api } from "../../api.ts";
import { plural } from "../../format.ts";
import { Link, paths } from "../../router.ts";
import type { GraphState } from "../../state.ts";
import { describeNode } from "./CodeCanvas.tsx";
import { editedSymbols, editOf } from "./edits.ts";
import { EXPLORATION_LIMIT } from "./exploration.ts";
import { indexGraph } from "./graph.ts";
import { sessionReach } from "./reach.ts";
import "./reach.css";

const MAX_EDIT_FILES = 24;

/** Match only successful recorded replacements against current local source, never Git attribution. */
export function useSessionReach(root: string | null, calls: ToolCall[], graph: CodeGraph | null) {
  const idx = useMemo(() => (graph ? indexGraph(graph) : null), [graph]);
  const [hops, setHops] = useState(2);
  const pieces = useMemo(() => {
    const files = new Map<string, string[]>();
    for (const call of calls) {
      const edit = editOf(call);
      if (edit) files.set(edit.file, [...(files.get(edit.file) ?? []), ...edit.added]);
    }
    return files;
  }, [calls]);
  const [loaded, setLoaded] = useState<{
    root: string;
    pieces: typeof pieces;
    graph: CodeGraph;
    texts: Map<string, string>;
  } | null>(null);
  useEffect(() => {
    if (!root || !graph) return;
    let live = true;
    const files = [...pieces].filter(([, text]) => text.length).slice(0, MAX_EDIT_FILES);
    Promise.all(
      files.map(([file]) =>
        api.file(root, file).then(
          (r) => [file, r.content] as const,
          () => [file, null] as const,
        ),
      ),
    ).then((texts) => {
      if (live)
        setLoaded({
          root,
          pieces,
          graph,
          texts: new Map(texts.filter((t) => t[1] !== null) as [string, string][]),
        });
    });
    return () => {
      live = false;
    };
  }, [root, graph, pieces]);
  const ready = loaded?.root === root && loaded?.pieces === pieces && loaded?.graph === graph;
  const edits = useMemo(() => {
    const symbols = new Set<string>();
    const byFile = new Map<string, Set<string>>();
    if (ready && idx && loaded) {
      for (const [file, added] of pieces) {
        const text = loaded.texts.get(file);
        if (text === undefined) continue;
        const found = editedSymbols(text, idx.byFile.get(file) ?? [], added);
        if (found.size) byFile.set(file, found);
        for (const id of found) symbols.add(id);
      }
    }
    return { symbols, byFile };
  }, [ready, idx, loaded, pieces]);
  const reach = useMemo(
    () => (idx ? sessionReach(idx, edits.symbols, hops) : null),
    [idx, edits, hops],
  );
  return {
    idx,
    edits,
    reach,
    hops,
    setHops,
    pending: !ready,
    unmatched: pieces.size - edits.byFile.size,
  };
}

type Impact = ReturnType<typeof useSessionReach>;

export function SessionReach({
  impact,
  graphState,
  projectId,
  sessionId,
  reveal,
}: {
  impact: Impact;
  graphState: GraphState;
  projectId: string;
  sessionId: string;
  reveal?: () => void;
}) {
  const { idx, edits, reach, hops, setHops } = impact;
  const link = (id: string) => {
    const d = idx && describeNode(idx, id);
    return d ? (
      <Link
        to={paths.board(projectId, sessionId, { lens: "map", selection: { kind: d.kind, id } })}
      >
        {d.name}{" "}
        <small>
          {d.file}:{d.line}
        </small>
      </Link>
    ) : (
      id
    );
  };
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: bounded scroll region needs keyboard access
    <section className="session-reach" aria-label="Session reach" tabIndex={0}>
      <div className="reach-heading">
        <h3>
          What this session reaches <small>Derived from current source</small>
        </h3>
        <label>
          Within{" "}
          <select value={hops} onChange={(e) => setHops(Number(e.target.value))}>
            {[1, 2, 3, 4, 5].map((n) => (
              <option key={n} value={n}>
                {n} {n === 1 ? "hop" : "hops"}
              </option>
            ))}
          </select>
        </label>
      </div>
      {graphState.error ? (
        <p>
          Could not load code relationships.{" "}
          <button type="button" className="btn" onClick={graphState.retry}>
            Retry
          </button>
        </p>
      ) : !idx || impact.pending ? (
        <p role="status">Matching recorded edits to current source…</p>
      ) : (
        reach && (
          <>
            <p role="status">
              {edits.symbols.size} matched {edits.symbols.size === 1 ? "symbol" : "symbols"} ·
              reaches {plural(reach.callers, "caller")}, {plural(reach.routes, "route")},{" "}
              {plural(reach.components, "component")}, {plural(reach.tables, "table")},{" "}
              {plural(reach.tests, "test file")}.
            </p>
            <p className="reach-note">
              Resolved callers and route handlers are followed backwards; tables are queries made by
              those symbols. Components and test files can overlap callers. This is a static
              relationship, not proof of runtime impact or a test run.
            </p>
            {impact.unmatched > 0 && (
              <p className="reach-note">
                {impact.unmatched} edited files have no matched symbol. Whole-file writes,
                deletions, ambiguous or missing text and unsupported edits may be absent. At most{" "}
                {MAX_EDIT_FILES} files are read.
              </p>
            )}
            {(graphState.building ||
              graphState.graph?.truncated ||
              (graphState.graph?.stats.skipped ?? 0) > 0) && (
              <p className="reach-note">
                The index is rebuilding or has skipped source; this reach view is partial.
              </p>
            )}
            {edits.symbols.size > 0 && (
              <details>
                <summary>Inspect matched symbols and reach paths</summary>
                <ul>
                  {[...edits.symbols].slice(0, EXPLORATION_LIMIT).map((id) => (
                    <li key={id}>
                      {link(id)} <span>edit text matched · derived</span>
                    </li>
                  ))}
                  {[...reach.nodes].slice(0, EXPLORATION_LIMIT).map(([id, step]) => (
                    <li key={id}>
                      {link(id)}{" "}
                      <span>
                        {step.hops} {step.hops === 1 ? "hop" : "hops"} · {step.edge.kind} · via{" "}
                        {link(step.via)}
                        {step.edge.file
                          ? ` · evidence ${step.edge.file}:${step.edge.line ?? "?"}`
                          : ""}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="reach-note">
                  Lists show up to {EXPLORATION_LIMIT} matched and {EXPLORATION_LIMIT} reached
                  nodes. Follow “via” links to inspect each path.
                </p>
              </details>
            )}
            {reveal && edits.symbols.size > 0 && (
              <button type="button" className="btn" onClick={reveal}>
                Show reach on Map (up to {EXPLORATION_LIMIT} nodes)
              </button>
            )}
          </>
        )
      )}
    </section>
  );
}
