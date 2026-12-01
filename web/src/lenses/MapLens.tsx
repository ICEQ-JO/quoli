import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTypingTarget, modalOpen } from "../a11y.ts";
import { EmptyState, ErrorState, Icon } from "../components/ui.tsx";
import { navigate, paths } from "../router.ts";
import type { LensContext, Selection } from "../state.ts";
import { CodeCanvas, describeNode, type NodeFlags } from "./map/CodeCanvas.tsx";
import { Database } from "./map/Database.tsx";
import {
  EXPANSION_BATCH,
  EXPLORATION_LIMIT,
  neighbours,
  type PlacedNode,
  placeReach,
  relationLabel,
  revealNodes,
} from "./map/exploration.ts";
import { focusOf, type MapSelection, nodeOf } from "./map/graph.ts";
import { editorLink, Reader, type ReaderTarget } from "./map/Reader.tsx";
import { Routes } from "./map/Routes.tsx";
import { SessionReach, useSessionReach } from "./map/SessionReach.tsx";
import { StackBar } from "./map/StackBar.tsx";
import { searchGraph } from "./map/search.ts";
import "./map/map.css";
import "./map/exploration.css";

const MAP_KINDS = ["symbol", "file", "route", "table"] as const;
export function mapSelection(s: Selection): MapSelection | null {
  return s && (MAP_KINDS as readonly string[]).includes(s.kind) ? (s as MapSelection) : null;
}

export function MapLens(ctx: LensContext) {
  const { graph, building, error, retry } = ctx.codeGraph;
  const impact = useSessionReach(ctx.root, ctx.calls, graph);
  const { idx, edits, reach } = impact;
  const sel = mapSelection(ctx.selection);
  const [placed, setPlaced] = useState<PlacedNode[]>([]);
  const [trail, setTrail] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [navOpen, setNavOpen] = useState(() =>
    typeof window === "undefined" ? true : window.innerWidth > 700,
  );
  const [readerOpen, setReaderOpen] = useState(true);
  const [showMap, setShowMap] = useState(false);
  const [fit, setFit] = useState(0);
  const [notice, setNotice] = useState("");
  const [view, setView] = useState<"explore" | "routes" | "database">("explore");
  const rootRef = useRef<HTMLDivElement>(null);
  const lastSelection = useRef<string | null>(null);
  const marks = useMemo(() => {
    const out = new Map<string, { edited: boolean; read: boolean }>();
    for (const call of ctx.calls)
      for (const file of call.files) {
        if (call.category === "edit" && call.status === "failed") continue;
        const value = out.get(file) ?? { edited: false, read: false };
        if (call.category === "edit" && call.status === "ok") value.edited = true;
        else if (call.category === "read" && call.status === "ok") value.read = true;
        out.set(file, value);
      }
    return out;
  }, [ctx.calls]);
  const editedFiles = useMemo(
    () => [...marks.entries()].filter(([, v]) => v.edited).map(([f]) => f),
    [marks],
  );
  const flagsOf = useCallback(
    (id: string, file: string): NodeFlags => ({
      edited: edits.symbols.has(id),
      reached: reach?.nodes.has(id) ?? false,
      fileEdited: marks.get(file)?.edited ?? false,
      read: marks.get(file)?.read ?? false,
    }),
    [edits, marks, reach],
  );

  useEffect(() => {
    if (!idx) return;
    if (!sel) {
      setPlaced([]);
      setTrail([]);
      lastSelection.current = null;
      return;
    }
    const key = `${sel.kind}:${sel.id}`;
    if (key === lastSelection.current) return;
    lastSelection.current = key;
    const ids = sel.kind === "file" ? focusOf(idx, sel) : nodeOf(idx, sel.id) ? [sel.id] : [];
    setPlaced((current) => revealNodes(current, ids));
    setTrail((current) => [...current.filter((id) => id !== sel.id), sel.id].slice(-12));
    setReaderOpen(true);
  }, [idx, sel]);

  const pick = useCallback(
    (id: string) => {
      if (!idx) return;
      const node = nodeOf(idx, id);
      if (node) ctx.select({ kind: node.type, id });
    },
    [idx, ctx.select],
  );
  const chooseFile = (file: string) => ctx.select({ kind: "file", id: file });
  const expand = (direction: "in" | "out") => {
    if (!idx || !sel || sel.kind === "file") return;
    const hidden = neighbours(idx, sel.id, direction).filter(
      (id) => !placed.some((p) => p.id === id),
    );
    setPlaced((current) =>
      revealNodes(current, hidden.slice(0, EXPANSION_BATCH), sel.id, direction === "in" ? -1 : 1),
    );
    setNotice(
      placed.length >= EXPLORATION_LIMIT
        ? `Exploration limit reached (${EXPLORATION_LIMIT}). Start a new exploration to follow another path.`
        : `Revealed up to ${Math.min(hidden.length, EXPANSION_BATCH)} related items. Existing nodes stayed in place.`,
    );
  };
  const overview = () => {
    setView("explore");
    setPlaced([]);
    setTrail([]);
    lastSelection.current = null;
    ctx.select(null);
    setNotice("");
  };
  const target = useMemo<ReaderTarget | null>(() => {
    if (!sel || !idx) return null;
    if (sel.kind === "file")
      return {
        file: sel.id,
        title: sel.id.split("/").pop() ?? sel.id,
        kind: "file",
        start: null,
        end: null,
      };
    const n = nodeOf(idx, sel.id),
      d = describeNode(idx, sel.id);
    if (!n || !d) return null;
    return {
      file: d.file,
      title: d.name,
      kind: d.icon,
      start: d.line,
      end: n.type === "symbol" ? n.symbol.endLine : d.line,
    };
  }, [idx, sel]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isTypingTarget(event.target as HTMLElement) ||
        modalOpen()
      )
        return;
      if (event.key === "/") {
        event.preventDefault();
        setNavOpen(true);
        requestAnimationFrame(() =>
          rootRef.current?.querySelector<HTMLInputElement>(".cx-navigation input")?.focus(),
        );
      } else if (event.key === "o" && target && ctx.root) {
        window.location.href = editorLink("vscode", ctx.root, target.file, target.start ?? 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [target, ctx.root]);
  const fileCalls = target ? ctx.calls.filter((c) => c.files.includes(target.file)) : [];
  const editedLines =
    target && idx
      ? [...(edits.byFile.get(target.file) ?? [])].flatMap((id) => {
          const s = idx.symbols.get(id);
          return s ? [[s.startLine, s.endLine] as [number, number]] : [];
        })
      : [];
  const edges =
    idx && sel && sel.kind !== "file"
      ? [...new Set([...(idx.into.get(sel.id) ?? []), ...(idx.out.get(sel.id) ?? [])])]
      : [];
  const relevantTests =
    target && graph
      ? graph.edges
          .filter(
            (e) =>
              e.kind === "import" &&
              e.to === target.file &&
              /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/.test(
                e.from,
              ),
          )
          .map((e) => e.from)
      : [];
  const allFiles = useMemo(() => {
    const files = new Map(graph?.files.map((f) => [f.path, f]) ?? []);
    for (const f of ctx.code?.files ?? [])
      if (!files.has(f.path))
        files.set(f.path, { path: f.path, language: "Not symbol-indexed", lines: f.lines ?? 0 });
    return [...files.values()];
  }, [graph, ctx.code]);
  const hits = graph && query.trim() ? searchGraph({ ...graph, files: allFiles }, query, 50) : [];
  const overviewVisible = placed.length === 0 && !sel;

  if (!graph || !idx)
    return (
      <div className="map" ref={rootRef}>
        <StackBar graph={null} building={building} />
        <div className="map-state">
          {error ? (
            <ErrorState title="Could not read the code" message={error} retry={retry} />
          ) : (
            <p className="state" role="status">
              {building ? "Reading code relationships…" : "Loading code…"}
            </p>
          )}
        </div>
      </div>
    );
  const selectedNode = sel && sel.kind !== "file" ? nodeOf(idx, sel.id) : null;
  const endpoint = selectedNode?.type === "route" ? selectedNode.route : null;
  return (
    <div
      className={`map code-exploration ${target && view === "explore" && !showMap ? "source-first" : ""}`}
      ref={rootRef}
    >
      <div className="cx-index">
        <StackBar graph={graph} building={building} />
      </div>
      <details className="cx-index-details">
        <summary>
          Source index · {graph.stats.files} files{building ? " · updating" : ""}
        </summary>
        <StackBar graph={graph} building={building} />
      </details>
      <div className="cx-toolbar">
        <fieldset className="segmented" aria-label="Map views">
          {(
            [
              ["explore", "Explore"],
              ["routes", "Routes"],
              ["database", "Database"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={view === id ? "active" : ""}
              aria-pressed={view === id}
              onClick={() => setView(id)}
            >
              {label}
            </button>
          ))}
        </fieldset>
        {view === "explore" && (
          <button
            type="button"
            className="icon-btn"
            aria-label="Browse code"
            aria-pressed={navOpen}
            onClick={() => setNavOpen(!navOpen)}
          >
            {Icon.panel}
          </button>
        )}
        {sel && (
          <button type="button" className="btn cx-reset" onClick={overview}>
            Start over
          </button>
        )}
        <h2>Understand this code</h2>
        {view === "explore" && target && (
          <button
            type="button"
            className="btn"
            aria-pressed={showMap}
            onClick={() => setShowMap((v) => !v)}
          >
            {showMap ? "Read source" : "Explore connections"}
          </button>
        )}
        {view === "explore" && showMap && placed.length > 0 && (
          <>
            <button type="button" className="btn" onClick={() => window.history.back()}>
              Back
            </button>
            <button type="button" className="btn" onClick={() => setFit((n) => n + 1)}>
              Fit exploration
            </button>
          </>
        )}
        {(showMap || view !== "explore" || !readerOpen) && (
          <button type="button" className="btn" onClick={() => setReaderOpen(!readerOpen)}>
            {readerOpen ? "Hide source" : "Show source"}
          </button>
        )}
      </div>
      {ctx.session && (
        <SessionReach
          impact={impact}
          graphState={ctx.codeGraph}
          projectId={ctx.projectId}
          sessionId={ctx.session.id}
          reveal={() => {
            setShowMap(true);
            const ids = [...edits.symbols, ...(reach?.nodes.keys() ?? [])];
            if (reach) setPlaced(placeReach(edits.symbols, reach.nodes));
            if (ids[0]) pick(ids[0]);
            setFit((n) => n + 1);
            setNotice(
              `Showing ${Math.min(ids.length, EXPLORATION_LIMIT)} of ${ids.length} matched and reached nodes.`,
            );
          }}
        />
      )}
      <div className="cx-body">
        {navOpen && view === "explore" && (
          <aside className="cx-navigation" aria-label="Code starting points">
            <label htmlFor="cx-search">Find code</label>
            <input
              id="cx-search"
              placeholder="Route, function, table or file…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query.trim() ? (
              <section>
                <h3>Search results</h3>
                {hits.length ? (
                  hits.map((h) => (
                    <button
                      type="button"
                      key={`${h.kind}:${h.id}`}
                      onClick={() => ctx.select({ kind: h.kind, id: h.id })}
                    >
                      <strong>{h.label}</strong>
                      <small>{h.detail}</small>
                    </button>
                  ))
                ) : (
                  <p className="cx-muted">No indexed matches. Try a shorter name.</p>
                )}
              </section>
            ) : (
              <>
                {ctx.session && (
                  <section>
                    <h3>Files edited in this session</h3>
                    {[...marks]
                      .filter(([, v]) => v.edited)
                      .slice(0, 50)
                      .map(([file]) => (
                        <button type="button" key={file} onClick={() => chooseFile(file)}>
                          <strong>{file}</strong>
                          <small>Recorded edit · inspect source or diff</small>
                        </button>
                      ))}
                    {![...marks.values()].some((v) => v.edited) && (
                      <p className="cx-muted">
                        No successful recorded edits at this point in the replay.
                      </p>
                    )}
                  </section>
                )}
                <section>
                  <h3>
                    Routes & pages <span>{graph.routes?.length ?? 0}</span>
                  </h3>
                  {(graph.routes ?? []).slice(0, 50).map((r) => (
                    <button type="button" key={r.id} onClick={() => pick(r.id)}>
                      <strong>
                        {r.surface === "page" ? `Page ${r.path}` : `${r.method} ${r.path}`}
                      </strong>
                      <small>
                        {r.framework} ·{" "}
                        {r.basis === "inferred"
                          ? "inferred from file convention"
                          : r.pathResolved === false
                            ? "prefix unresolved"
                            : "declared in source"}
                      </small>
                    </button>
                  ))}
                  {!graph.routes?.length && (
                    <p className="cx-muted">
                      No supported literal routes or pages found. Start with a function or file
                      below.
                    </p>
                  )}
                </section>
                <section>
                  <h3>
                    Tables <span>{graph.tables?.length ?? 0}</span>
                  </h3>
                  {(graph.tables ?? []).slice(0, 50).map((t) => (
                    <button type="button" key={t.id} onClick={() => pick(t.id)}>
                      <strong>{t.name}</strong>
                      <small>
                        {t.source} · {t.columns.length} columns
                      </small>
                    </button>
                  ))}
                </section>
                <section>
                  <h3>Exported functions</h3>
                  {graph.symbols
                    .filter((s) => s.exported && s.kind !== "module" && s.kind !== "class")
                    .slice(0, 30)
                    .map((s) => (
                      <button type="button" key={s.id} onClick={() => pick(s.id)}>
                        <strong>{s.qualifiedName}</strong>
                        <small>{s.file}</small>
                      </button>
                    ))}
                </section>
                <section>
                  <h3>
                    Files <span>{allFiles.length}</span>
                  </h3>
                  {allFiles.slice(0, 30).map((f) => (
                    <button type="button" key={f.path} onClick={() => chooseFile(f.path)}>
                      <strong>{f.path}</strong>
                      <small>{f.language}</small>
                    </button>
                  ))}
                </section>
                <p className="cx-muted">
                  Lists show the first 30 functions/files or 50 routes/tables. Search indexed code
                  to find more.
                </p>
              </>
            )}
          </aside>
        )}
        <section className="cx-workspace" aria-label="Persistent code exploration">
          {view === "routes" ? (
            <Routes routes={graph.routes ?? []} selected={sel?.id ?? null} pick={pick} />
          ) : view === "database" ? (
            <Database
              tables={graph.tables ?? []}
              selected={sel?.id ?? null}
              pick={pick}
              flagsOf={flagsOf}
            />
          ) : target && !showMap ? (
            <div className="cx-source-heading">
              <h2>{target.title}</h2>
              <p>Read the source, inspect recorded edits or compare the current Git diff.</p>
            </div>
          ) : overviewVisible ? (
            <div className="cx-overview">
              {ctx.session ? (
                <>
                  <h2>Review what this session changed.</h2>
                  <p>Start from recorded file edits, then follow connections in current source.</p>
                  {editedFiles.length > 0 ? (
                    <>
                      <h3>Changed files (start here)</h3>
                      <div className="cx-overview-actions">
                        {editedFiles.slice(0, 12).map((file) => (
                          <button
                            type="button"
                            key={file}
                            className="btn"
                            onClick={() => chooseFile(file)}
                            title={`Open ${file} in the source panel`}
                          >
                            {file}
                          </button>
                        ))}
                      </div>
                      {editedFiles.length > 12 && (
                        <p className="cx-muted">
                          Showing first 12. Use the left panel “Files edited in this session” for
                          more, or search.
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="cx-muted">
                      No successful recorded edits at this replay point. Pick a route, table, or
                      file in the left panel to explore the project.
                    </p>
                  )}
                  <div className="cx-overview-summary">
                    <span>
                      <b>{editedFiles.length}</b> file{editedFiles.length === 1 ? "" : "s"} edited
                      in this session
                    </span>
                  </div>
                  <h3>Or explore the project</h3>
                  <p className="cx-muted">
                    Use the left panel to find routes, tables, functions, or files. Press{" "}
                    <kbd>/</kbd> to focus the code search box.
                  </p>
                </>
              ) : (
                <>
                  <h2>Explore the project.</h2>
                  <p>
                    Pick a starting point: a route or page, a table, a function, or a file. Follow
                    connections and read source in place.
                  </p>
                  <div className="cx-overview-summary">
                    <span>
                      <b>{graph.routes?.length ?? 0}</b> declared routes
                    </span>
                    <span>
                      <b>{graph.tables?.length ?? 0}</b> table declarations
                    </span>
                    <span>
                      <b>{graph.symbols.filter((s) => s.kind !== "module").length}</b> indexed
                      symbols
                    </span>
                  </div>
                  <h3>Quick starts</h3>
                  <p className="cx-muted">
                    Open the left panel to browse routes, tables, functions, and files. Press{" "}
                    <kbd>/</kbd> to focus the code search box. Select any item to see it on the map
                    and in the source panel.
                  </p>
                </>
              )}
              {graph.stack.packages.length > 0 && (
                <>
                  <h3>Project structure</h3>
                  {graph.stack.packages.slice(0, 10).map((p) => (
                    <p key={p.path}>
                      <code>{p.path || "."}</code> · {p.name}
                    </p>
                  ))}
                </>
              )}
              <p className="cx-muted">
                The map shows current source relationships (static). File activity (read/edited) is
                recorded; matches and reach are derived. Not a runtime trace.
              </p>
            </div>
          ) : (
            <>
              <nav className="cx-trail" aria-label="Exploration trail">
                {trail.map((id) => (
                  <button
                    type="button"
                    key={id}
                    className={sel?.id === id ? "active" : ""}
                    onClick={() => (nodeOf(idx, id) ? pick(id) : chooseFile(id))}
                  >
                    {describeNode(idx, id)?.name ?? id}
                  </button>
                ))}
              </nav>
              <div className="cx-selection-hint" role="note">
                {sel?.kind === "file" ? (
                  <>
                    <strong>Selected file:</strong> {sel.id}. Next: browse symbols in the canvas,
                    use search in the left panel to add functions, or open source to inspect/read
                    the file.
                  </>
                ) : selectedNode ? (
                  <>
                    <strong>Selected:</strong> {describeNode(idx, selectedNode.id)?.name ?? sel?.id}
                    . Next: expand “Who uses this” / “What this uses”, click a connection to follow
                    it, or open source to inspect the file.
                  </>
                ) : (
                  <>Select an item in the left panel or canvas to explore.</>
                )}
              </div>
              <div className="cx-expansion">
                {sel?.kind === "file" && (
                  <small>File view starts with up to 12 functions. Search to add others.</small>
                )}
                {selectedNode &&
                  (["in", "out"] as const).map((direction) => {
                    const all = neighbours(idx, selectedNode.id, direction);
                    const hidden = all.filter((id) => !placed.some((p) => p.id === id)).length;
                    return (
                      <button
                        type="button"
                        className="btn"
                        key={direction}
                        disabled={!hidden || placed.length >= EXPLORATION_LIMIT}
                        onClick={() => expand(direction)}
                      >
                        {direction === "in" ? "Who uses this" : "What this uses"} · {hidden} more
                      </button>
                    );
                  })}
                <small>
                  {placed.length}/{EXPLORATION_LIMIT} nodes · reveal up to {EXPANSION_BATCH} at a
                  time
                </small>
              </div>
              <div className="cx-board">
                {placed.length ? (
                  <CodeCanvas
                    idx={idx}
                    placed={placed}
                    selected={sel?.id ?? null}
                    pick={pick}
                    flagsOf={flagsOf}
                    fitKey={`${ctx.projectId}:${placed[0]?.id}:${fit}`}
                  />
                ) : (
                  <EmptyState title="Read this file in the source panel">
                    No indexed symbols are available for this selection.
                  </EmptyState>
                )}
              </div>
              {endpoint && (!endpoint.handler || endpoint.pathResolved === false) && (
                <p className="cx-warning">
                  {!endpoint.handler ? "The handler could not be resolved. " : ""}
                  {endpoint.pathResolved === false
                    ? "This is the declared path; its mounted prefix is unresolved."
                    : ""}
                </p>
              )}
              <div className="cx-relations">
                <h3>
                  Connections in source <span>{edges.length}</span>
                </h3>
                {edges.slice(0, 80).map((e) => {
                  const outgoing = e.from === sel?.id;
                  const id = outgoing ? e.to : e.from;
                  const d = describeNode(idx, id);
                  return (
                    <button
                      type="button"
                      key={`${e.from}:${e.to}:${e.kind}:${e.access ?? ""}:${e.file ?? ""}:${e.line ?? ""}`}
                      onClick={() => {
                        setPlaced((p) => revealNodes(p, [id], sel?.id, outgoing ? 1 : -1));
                        pick(id);
                      }}
                    >
                      <span>
                        {e.certainty === "possible" ? "Possible: " : ""}
                        {outgoing
                          ? relationLabel(e)
                          : e.kind === "query"
                            ? `${e.access === "write" ? "written" : "read"} by`
                            : e.kind === "route"
                              ? "handler for"
                              : "called by"}{" "}
                        <strong>{d?.name ?? id}</strong>
                      </span>
                      <small>
                        {e.file ?? (outgoing ? target?.file : d?.file)}
                        {e.line ? `:${e.line}` : ""}
                      </small>
                    </button>
                  );
                })}
                {!edges.length && (
                  <p>
                    No resolved connections were found for this selection. Dynamic calls and
                    external libraries can be missing.
                  </p>
                )}
                {edges.length > 80 && (
                  <p>Showing 80 connections. Use the expansion controls to continue exploring.</p>
                )}
              </div>
              {!!relevantTests.length && (
                <section className="cx-tests">
                  <h3>Tests importing this file · not evidence of a test run</h3>
                  {[...new Set(relevantTests)].slice(0, 30).map((file) => (
                    <button
                      type="button"
                      className="btn"
                      key={file}
                      onClick={() => chooseFile(file)}
                    >
                      {file}
                    </button>
                  ))}
                </section>
              )}
            </>
          )}
        </section>
        {readerOpen && target && (view !== "explore" || !overviewVisible) && (
          <div className="cx-reader">
            {ctx.root && (
              <Reader
                root={ctx.root}
                target={target}
                editedLines={editedLines}
                calls={fileCalls}
                refreshKey={ctx.session?.toolCalls.length ?? 0}
                onClose={() => setReaderOpen(false)}
                onOpenCall={(id) =>
                  navigate(
                    paths.board(ctx.projectId, ctx.session?.id, {
                      lens: "agents",
                      selection: { kind: "tool", id },
                    }),
                  )
                }
              />
            )}
          </div>
        )}
      </div>
      <p className="cx-status" role="status">
        {notice ||
          (target
            ? `Source: ${target.title}. Use the panel to read code/diffs; relationships are derived, file activity is recorded.`
            : ctx.session
              ? "Start from a changed file (left panel) or search, then expand connections on the map."
              : "Choose a starting point (route, table, function, or file). No session needed.")}
      </p>
    </div>
  );
}
