import { useEffect, useMemo, useState } from "react";
import type { CodeGraph, ToolCall } from "../../../../shared/model.ts";
import { api } from "../../api.ts";
import { plural } from "../../format.ts";
import { Link, paths } from "../../router.ts";
import type { GraphState } from "../../state.ts";
import { describeNode } from "./CodeCanvas.tsx";
import { editedSymbols, editsOf } from "./edits.ts";
import { computeFileStatuses, type FileEditStatus } from "./impactStates.ts";
import { EXPLORATION_LIMIT } from "./exploration.ts";
import { indexGraph } from "./graph.ts";
import { sessionReach } from "./reach.ts";
import "./reach.css";

const MAX_EDIT_FILES = 24;


/** Match only successful recorded replacements against current local source, never Git attribution. */
export function useSessionReach(root: string | null, calls: ToolCall[], graph: CodeGraph | null) {
  const idx = useMemo(() => (graph ? indexGraph(graph) : null), [graph]);
  const [hops, setHops] = useState(2);

  const fileEdits = useMemo(() => {
    const m = new Map<string, { added: string[]; whole: boolean }>();
    for (const call of calls) {
      const edits = editsOf(call);
      for (const edit of edits) {
        const prev = m.get(edit.file) ?? { added: [], whole: false };
        prev.added = prev.added.concat(edit.added);
        prev.whole = prev.whole || edit.whole;
        m.set(edit.file, prev);
      }
    }
    return m;
  }, [calls]);

  const fetchable = useMemo(
    () =>
      [...fileEdits.entries()].filter(([, v]) => !v.whole && v.added.length > 0).map(([f]) => f),
    [fileEdits],
  );
  const attempted = useMemo(() => fetchable.slice(0, MAX_EDIT_FILES), [fetchable]);
  const omittedByCap = useMemo(() => fetchable.slice(MAX_EDIT_FILES), [fetchable]);

  const fetchIdentity = useMemo(() => {
    return attempted
      .map((f) => {
        const info = fileEdits.get(f);
        return `${f}|${info?.whole ? "1" : "0"}|${info?.added?.length ?? 0}|${info?.added?.join("\0") ?? ""}`;
      })
      .join("\n");
  }, [attempted, fileEdits]);

  const [loaded, setLoaded] = useState<{
    root: string;
    fetchIdentity: string;
    graph: CodeGraph;
    texts: Map<string, string>;
    failed: Set<string>;
  } | null>(null);
  const [retryTick, setRetryTick] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryTick triggers refetch
  useEffect(() => {
    if (!root || !graph) return;
    const projectRoot: string = root;
    const g: CodeGraph = graph;
    let live = true;
    Promise.all(
      attempted.map((file) =>
        api.file(projectRoot, file).then(
          (res) => ({ file, ok: true as const, content: res.content }),
          () => ({ file, ok: false as const, content: null }),
        ),
      ),
    ).then((results) => {
      if (!live) return;
      const texts = new Map<string, string>();
      const failed = new Set<string>();
      for (const r of results) {
        if (r.ok && r.content != null) texts.set(r.file, r.content);
        else failed.add(r.file);
      }
      setLoaded({ root: projectRoot, fetchIdentity, graph: g, texts, failed });
    });
    return () => {
      live = false;
    };
  }, [root, graph, attempted, fetchIdentity, retryTick]);

  const ready =
    !!loaded &&
    loaded.root === root &&
    loaded.fetchIdentity === fetchIdentity &&
    loaded.graph === graph;

  const retrySource = () => setRetryTick((n) => n + 1);

  const edits = useMemo(() => {
    const symbols = new Set<string>();
    const byFile = new Map<string, Set<string>>();
    if (ready && idx && loaded) {
      for (const file of attempted) {
        const info = fileEdits.get(file);
        if (!info || info.whole || info.added.length === 0) continue;
        const text = loaded.texts.get(file);
        if (text === undefined) continue; // read failed
        const found = editedSymbols(text, idx.byFile.get(file) ?? [], info.added);
        if (found.size) byFile.set(file, found);
        for (const id of found) symbols.add(id);
      }
    }
    return { symbols, byFile };
  }, [ready, idx, loaded, attempted, fileEdits]);

  const reach = useMemo(
    () => (idx ? sessionReach(idx, edits.symbols, hops) : null),
    [idx, edits, hops],
  );

  const fileStatuses: FileEditStatus[] = useMemo(
    () =>
      computeFileStatuses(
        fileEdits,
        omittedByCap,
        ready,
        loaded?.failed ?? new Set<string>(),
        edits.byFile ? new Set(edits.byFile.keys()) : new Set<string>(),
      ),
    [fileEdits, omittedByCap, ready, loaded, edits],
  );

  const matchedFiles = fileStatuses.filter((f) => f.kind === "matched").length;
  const wholeFiles = fileStatuses.filter((f) => f.kind === "whole");
  const noAddedTextFiles = fileStatuses.filter((f) => f.kind === "no-added-text");
  const overCapFiles = fileStatuses.filter((f) => f.kind === "over-cap");
  const readFailedFiles = fileStatuses.filter((f) => f.kind === "read-failed");
  const noMatchFiles = fileStatuses.filter((f) => f.kind === "no-match");

  return {
    idx,
    edits,
    reach,
    hops,
    setHops,
    pending: !ready,
    retrySource,
    fileEdits,
    fileStatuses,
    recordedCount: fileEdits.size,
    matchedFiles,
    wholeFiles,
    noAddedTextFiles,
    overCapFiles,
    readFailedFiles,
    noMatchFiles,
    maxEditFiles: MAX_EDIT_FILES,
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
  const { idx, edits, reach, hops, setHops, pending, retrySource } = impact;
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
    <section className="session-reach" aria-label="Impact and reach for this session" tabIndex={0}>
      <div className="reach-heading">
        <h3>
          What this session reaches{" "}
          <small>Derived from current source (recorded edits matched to files on disk)</small>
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
        <p className="reach-msg reach-msg--warn">
          Could not load code relationships.{" "}
          <button type="button" className="btn" onClick={graphState.retry}>
            Retry
          </button>
        </p>
      ) : !idx || pending ? (
        <p role="status" className="reach-msg">
          Matching recorded edits to current source…
        </p>
      ) : (
        reach && (
          <>
            {impact.recordedCount === 0 ? (
              <p role="status" className="reach-msg">
                No recorded edit actions in this view. Files changed only by commands or other tools
                may not appear here.
              </p>
            ) : (
              <>
                <p role="status" className="reach-msg">
                  <strong>{edits.symbols.size}</strong> matched{" "}
                  {edits.symbols.size === 1 ? "symbol" : "symbols"} from{" "}
                  <strong>{impact.matchedFiles}</strong>{" "}
                  {impact.matchedFiles === 1 ? "file" : "files"} with matched edit text · reaches{" "}
                  {plural(reach.callers, "caller")}, {plural(reach.routes, "route")},{" "}
                  {plural(reach.components, "component")}, {plural(reach.tables, "table")},{" "}
                  {plural(reach.tests, "test file")}.
                </p>
                <p className="reach-note">
                  Reach follows resolved static relationships in current source. This is not proof
                  of runtime impact, a test run, or exclusive authorship.
                </p>
                {edits.symbols.size === 0 && impact.matchedFiles === 0 && (
                  <p className="reach-note reach-note--strong">
                    No symbols matched from edit text yet — possible impact may still exist (see
                    file notes below).
                  </p>
                )}
                <section className="reach-breakdown" aria-label="Edit coverage breakdown">
                  {impact.wholeFiles.length > 0 && (
                    <div className="reach-note">
                      <strong>
                        File-level only changes (whole file, deletions, or uncertain rename/move):
                      </strong>{" "}
                      {impact.wholeFiles.length} {impact.wholeFiles.length === 1 ? "file" : "files"}{" "}
                      — symbol reach not attributed from this evidence.
                      <details className="reach-filelist">
                        <summary>Show files</summary>
                        <ul>
                          {impact.wholeFiles.slice(0, 20).map((f) => (
                            <li key={f.file}>
                              <Link
                                to={paths.board(projectId, sessionId, {
                                  lens: "map",
                                  selection: { kind: "file", id: f.file },
                                })}
                              >
                                {f.file}
                              </Link>
                            </li>
                          ))}
                        </ul>
                        {impact.wholeFiles.length > 20 && (
                          <p className="reach-note">And {impact.wholeFiles.length - 20} more.</p>
                        )}
                      </details>
                    </div>
                  )}
                  {impact.noAddedTextFiles.length > 0 && (
                    <div className="reach-note">
                      <strong>No added text to match:</strong> {impact.noAddedTextFiles.length}{" "}
                      {impact.noAddedTextFiles.length === 1 ? "file" : "files"} (e.g. deletions or
                      empty edits) — cannot match symbols from recorded text.
                      <details className="reach-filelist">
                        <summary>Show files</summary>
                        <ul>
                          {impact.noAddedTextFiles.slice(0, 20).map((f) => (
                            <li key={f.file}>
                              <Link
                                to={paths.board(projectId, sessionId, {
                                  lens: "map",
                                  selection: { kind: "file", id: f.file },
                                })}
                              >
                                {f.file}
                              </Link>
                            </li>
                          ))}
                        </ul>
                        {impact.noAddedTextFiles.length > 20 && (
                          <p className="reach-note">
                            And {impact.noAddedTextFiles.length - 20} more.
                          </p>
                        )}
                      </details>
                    </div>
                  )}
                  {impact.readFailedFiles.length > 0 && (
                    <div className="reach-note">
                      <strong>Couldn’t read current file:</strong> {impact.readFailedFiles.length}{" "}
                      {impact.readFailedFiles.length === 1 ? "file" : "files"} — source may be
                      missing, moved, or unreadable on disk.{" "}
                      <button type="button" className="btn btn--inline" onClick={retrySource}>
                        Retry loading source files
                      </button>
                      <details className="reach-filelist">
                        <summary>Show files</summary>
                        <ul>
                          {impact.readFailedFiles.slice(0, 20).map((f) => (
                            <li key={f.file}>
                              <Link
                                to={paths.board(projectId, sessionId, {
                                  lens: "map",
                                  selection: { kind: "file", id: f.file },
                                })}
                              >
                                {f.file}
                              </Link>
                            </li>
                          ))}
                        </ul>
                        {impact.readFailedFiles.length > 20 && (
                          <p className="reach-note">
                            And {impact.readFailedFiles.length - 20} more.
                          </p>
                        )}
                      </details>
                    </div>
                  )}
                  {impact.overCapFiles.length > 0 && (
                    <div className="reach-note">
                      <strong>Not scanned (limit):</strong> {impact.overCapFiles.length} more{" "}
                      {impact.overCapFiles.length === 1 ? "file" : "files"} beyond the first{" "}
                      {impact.maxEditFiles} with matchable edit text were not read.
                      <details className="reach-filelist">
                        <summary>Show files</summary>
                        <ul>
                          {impact.overCapFiles.slice(0, 20).map((f) => (
                            <li key={f.file}>
                              <Link
                                to={paths.board(projectId, sessionId, {
                                  lens: "map",
                                  selection: { kind: "file", id: f.file },
                                })}
                              >
                                {f.file}
                              </Link>
                            </li>
                          ))}
                        </ul>
                        {impact.overCapFiles.length > 20 && (
                          <p className="reach-note">And {impact.overCapFiles.length - 20} more.</p>
                        )}
                      </details>
                    </div>
                  )}
                  {impact.noMatchFiles.length > 0 && (
                    <div className="reach-note">
                      <strong>No symbol match in current source:</strong>{" "}
                      {impact.noMatchFiles.length}{" "}
                      {impact.noMatchFiles.length === 1 ? "file" : "files"} — edit text not found
                      uniquely (moved, changed again, or ambiguous).
                      <details className="reach-filelist">
                        <summary>Show files</summary>
                        <ul>
                          {impact.noMatchFiles.slice(0, 20).map((f) => (
                            <li key={f.file}>
                              <Link
                                to={paths.board(projectId, sessionId, {
                                  lens: "map",
                                  selection: { kind: "file", id: f.file },
                                })}
                              >
                                {f.file}
                              </Link>
                            </li>
                          ))}
                        </ul>
                        {impact.noMatchFiles.length > 20 && (
                          <p className="reach-note">And {impact.noMatchFiles.length - 20} more.</p>
                        )}
                      </details>
                    </div>
                  )}
                </section>
              </>
            )}
            {(graphState.building ||
              graphState.graph?.truncated ||
              (graphState.graph?.stats.skipped ?? 0) > 0) && (
              <p className="reach-note">
                The code index is rebuilding or skipped some source; reach may be partial.
              </p>
            )}
            {edits.symbols.size > 0 && (
              <details>
                <summary>Inspect matched symbols and reach paths</summary>
                <ul>
                  {[...edits.symbols].slice(0, EXPLORATION_LIMIT).map((id) => (
                    <li key={id}>
                      {link(id)}{" "}
                      <span className="reach-evidence">
                        Matched edit text · derived from current source
                      </span>
                    </li>
                  ))}
                  {[...reach.nodes].slice(0, EXPLORATION_LIMIT).map(([id, step]) => (
                    <li key={id}>
                      {link(id)}{" "}
                      <span className="reach-evidence">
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
