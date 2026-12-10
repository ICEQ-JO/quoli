import type { SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ago } from "../format.ts";
import { HostedCodeGraph } from "./HostedCodeGraph.tsx";
import {
  type CodeRef,
  codeRefForFile,
  codeRefForSource,
  eligibleFiles,
  filterManifestFiles,
  hashVerifyLabel,
  MAX_RENDER_FILES,
  type ManifestEnvelope,
  type ManifestFile,
  missingFileMessage,
  parseFileReadEnvelope,
  parseManifestEnvelope,
  readCodeRef,
  redactionLabel,
  sha256Hex,
  sourceLabel,
  utf8ByteLength,
  withCodeRef,
} from "./hosted-code.ts";
import {
  graphRequestBody,
  type HostedArtifactGraph,
  MAX_GRAPH_PATHS,
  MAX_GRAPH_RESPONSE_BYTES,
  parseHostedGraphResponse,
  pruneGraphSelection,
  readBoundedResponseText,
  sameGraphIdentity,
  toggleGraphPath,
} from "./hosted-code-graph.ts";
import { formatError, type ProjectSource } from "./projects.ts";

type Props = {
  client: SupabaseClient;
  projectId: string;
  userId: string;
  active: boolean;
  sources: ProjectSource[] | null;
  sourcesError: string | null;
  sourcesLoading: boolean;
  onRefreshSources: () => void;
};

type ManifestState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; envelope: ManifestEnvelope };

type FileState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "missing"; message: string }
  | { kind: "error"; message: string }
  | {
      kind: "ready";
      content: string;
      sizeBytes: number;
      storedSha256: string;
      clientSha256: string;
      redactionApplied: boolean;
      admittedAt: string;
      revisionDigest: string;
      computedSha256: string;
    };

function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

function cleanCodeUrl() {
  const next = withCodeRef(new URL(location.href), null);
  history.replaceState(null, "", next.pathname + next.search + next.hash);
}

function sourceStateLabel(s: ProjectSource): string {
  return s.state === "connected" ? "Grant connected" : "Revoked";
}

export function HostedCode({
  client,
  projectId,
  userId,
  active,
  sources,
  sourcesError,
  sourcesLoading,
  onRefreshSources,
}: Props) {
  const mounted = useMounted();
  const [ref, setRef] = useState<CodeRef | null>(() => {
    const parsed = readCodeRef(location.search);
    if (parsed) return parsed;
    if (
      new URLSearchParams(location.search).has("code_source") ||
      new URLSearchParams(location.search).has("code_revision") ||
      new URLSearchParams(location.search).has("code_path")
    ) {
      cleanCodeUrl();
    }
    return null;
  });
  const refState = useRef<CodeRef | null>(ref);
  refState.current = ref;
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  const userRef = useRef(userId);
  userRef.current = userId;

  const [manifest, setManifest] = useState<ManifestState>({ kind: "idle" });
  const [fileState, setFileState] = useState<FileState>({ kind: "idle" });
  const [search, setSearch] = useState("");
  const [focusLine, setFocusLine] = useState<number | null>(null);
  const preRef = useRef<HTMLPreElement | null>(null);
  const manifestReadyRef = useRef<ManifestEnvelope | null>(null);
  const manifestReq = useRef(0);
  const fileReq = useRef(0);
  const manifestEpoch = useRef(0);
  const fileEpoch = useRef(0);

  type GraphState =
    | { kind: "idle" }
    | { kind: "loading" }
    | { kind: "error"; message: string }
    | {
        kind: "ready";
        graph: HostedArtifactGraph;
        identity: {
          project_id: string;
          source_id: string;
          revision_id: string;
          revision_digest: string;
        };
        paths: string[];
      };
  const [graphPaths, setGraphPaths] = useState<string[]>([]);
  const [graphState, setGraphState] = useState<GraphState>({ kind: "idle" });
  const graphReq = useRef(0);
  const graphEpoch = useRef(0);
  const graphAbort = useRef<AbortController | null>(null);
  const graphPathsRef = useRef<string[]>([]);
  graphPathsRef.current = graphPaths;

  const clearGraph = useCallback(() => {
    graphEpoch.current += 1;
    graphReq.current += 1;
    graphAbort.current?.abort();
    graphAbort.current = null;
    setGraphState({ kind: "idle" });
  }, []);

  const setRefUrl = useCallback((next: CodeRef | null, mode: "push" | "replace" = "push") => {
    const prev = refState.current;
    const sameSource = !!prev && !!next && prev.source_id === next.source_id;
    const sameRev =
      sameSource &&
      ((prev.revision_id ?? null) === (next.revision_id ?? null) ||
        // allow pinning null->concrete revision id for same source
        (!!prev.revision_id === false && !!next.revision_id));
    manifestEpoch.current += 1;
    fileEpoch.current += 1;
    if (!sameRev) {
      graphEpoch.current += 1;
      graphReq.current += 1;
      graphAbort.current?.abort();
      graphAbort.current = null;
      setGraphState({ kind: "idle" });
      setGraphPaths([]);
      setManifest({ kind: "idle" });
      setSearch("");
      setFocusLine(null);
    }
    setRef(next);
    setFileState({ kind: "idle" });
    const url = withCodeRef(new URL(location.href), next);
    const href = url.pathname + url.search + url.hash;
    if (mode === "replace") history.replaceState(null, "", href);
    else history.pushState(null, "", href);
  }, []);

  useEffect(() => {
    const onPop = () => {
      const next = readCodeRef(location.search);
      const prev = refState.current;
      const same =
        (prev?.source_id ?? null) === (next?.source_id ?? null) &&
        (prev?.revision_id ?? null) === (next?.revision_id ?? null) &&
        (prev?.path ?? null) === (next?.path ?? null);
      if (same) return;
      manifestEpoch.current += 1;
      fileEpoch.current += 1;
      graphEpoch.current += 1;
      graphReq.current += 1;
      graphAbort.current?.abort();
      graphAbort.current = null;
      setRef(next);
      setManifest({ kind: "idle" });
      setFileState({ kind: "idle" });
      setGraphState({ kind: "idle" });
      setGraphPaths([]);
      setSearch("");
      setFocusLine(null);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // Sync source/revision/path from URL when this view becomes active.
  useEffect(() => {
    if (!active) return;
    const next = readCodeRef(location.search);
    const prev = refState.current;
    const same =
      (prev?.source_id ?? null) === (next?.source_id ?? null) &&
      (prev?.revision_id ?? null) === (next?.revision_id ?? null) &&
      (prev?.path ?? null) === (next?.path ?? null);
    if (same) return;
    manifestEpoch.current += 1;
    fileEpoch.current += 1;
    graphEpoch.current += 1;
    graphReq.current += 1;
    graphAbort.current?.abort();
    graphAbort.current = null;
    setRef(next);
    setManifest({ kind: "idle" });
    setFileState({ kind: "idle" });
    setGraphState({ kind: "idle" });
    setGraphPaths([]);
    setSearch("");
    setFocusLine(null);
  }, [active]);

  // When project/account changes this component is remounted by key; this is defensive.
  useEffect(() => {
    manifestEpoch.current += 1;
    fileEpoch.current += 1;
    graphEpoch.current += 1;
    graphAbort.current?.abort();
    graphAbort.current = null;
  }, []);
  useEffect(() => {
    return () => {
      graphAbort.current?.abort();
      graphAbort.current = null;
    };
  }, []);

  const selectedSource = useMemo(() => {
    if (!ref || !sources) return null;
    return sources.find((s) => s.source_id === ref.source_id) ?? null;
  }, [ref, sources]);

  // Clear invalid source selection once sources are known.
  useEffect(() => {
    if (!ref || !sources) return;
    if (sources.some((s) => s.source_id === ref.source_id)) return;
    setRefUrl(null, "replace");
  }, [ref, sources, setRefUrl]);

  const loadManifest = useCallback(
    async (sourceId: string, revisionId: string | null) => {
      const id = ++manifestReq.current;
      const epoch = manifestEpoch.current;
      const projectAtCall = projectId;
      const userAtCall = userId;
      setManifest({ kind: "loading" });
      try {
        const { data, error } = await client.rpc("project_context_read_manifest", {
          p_project_id: projectId,
          p_source_id: sourceId,
          p_revision_id: revisionId,
        });
        if (
          !mounted.current ||
          id !== manifestReq.current ||
          epoch !== manifestEpoch.current ||
          projectRef.current !== projectAtCall ||
          userRef.current !== userAtCall ||
          refState.current?.source_id !== sourceId ||
          (refState.current?.revision_id ?? null) !== (revisionId ?? null)
        )
          return;
        if (error) {
          setManifest({ kind: "error", message: formatError(error) });
          return;
        }
        const parsed = parseManifestEnvelope(data, {
          project_id: projectId,
          source_id: sourceId,
          revision_id: revisionId,
        });
        if (
          !mounted.current ||
          id !== manifestReq.current ||
          epoch !== manifestEpoch.current ||
          projectRef.current !== projectAtCall ||
          userRef.current !== userAtCall ||
          refState.current?.source_id !== sourceId ||
          (refState.current?.revision_id ?? null) !== (revisionId ?? null)
        )
          return;
        if (!parsed) {
          setManifest({
            kind: "error",
            message: "The project service returned an unexpected response.",
          });
          return;
        }
        // If URL had no revision and server returned latest, pin revision in state only when needed for file reads.
        setManifest({ kind: "ready", envelope: parsed });
      } catch {
        if (
          !mounted.current ||
          id !== manifestReq.current ||
          epoch !== manifestEpoch.current ||
          projectRef.current !== projectAtCall ||
          userRef.current !== userAtCall ||
          refState.current?.source_id !== sourceId ||
          (refState.current?.revision_id ?? null) !== (revisionId ?? null)
        )
          return;
        setManifest({ kind: "error", message: formatError(null) });
      }
    },
    [client, mounted, projectId, userId],
  );

  useEffect(() => {
    if (!ref) return;
    const ready = manifestReadyRef.current;
    if (
      ready?.revision &&
      ready.source_id === ref.source_id &&
      (ref.revision_id == null || ready.revision.revision_id === ref.revision_id)
    ) {
      return;
    }
    void loadManifest(ref.source_id, ref.revision_id);
  }, [ref, loadManifest]);

  const loadFile = useCallback(
    async (sourceId: string, revisionId: string, path: string, revisionDigest: string) => {
      const id = ++fileReq.current;
      const epoch = fileEpoch.current;
      const projectAtCall = projectId;
      const userAtCall = userId;
      setFileState({ kind: "loading" });
      try {
        const { data, error } = await client.rpc("project_context_read_file", {
          p_project_id: projectId,
          p_source_id: sourceId,
          p_revision_id: revisionId,
          p_path: path,
        });
        if (
          !mounted.current ||
          id !== fileReq.current ||
          epoch !== fileEpoch.current ||
          projectRef.current !== projectAtCall ||
          userRef.current !== userAtCall ||
          refState.current?.source_id !== sourceId ||
          refState.current?.revision_id !== revisionId ||
          refState.current?.path !== path
        )
          return;
        if (error) {
          if (missingFileMessage(error)) {
            setFileState({
              kind: "missing",
              message:
                "This file is listed in the manifest inventory, but its stored text is not available for this revision. Inventory metadata is not proof file bytes were published.",
            });
          } else {
            setFileState({ kind: "error", message: formatError(error) });
          }
          return;
        }
        const parsed = parseFileReadEnvelope(data, {
          project_id: projectId,
          source_id: sourceId,
          revision_id: revisionId,
          path,
          revision_digest: revisionDigest,
        });
        if (
          !mounted.current ||
          id !== fileReq.current ||
          epoch !== fileEpoch.current ||
          projectRef.current !== projectAtCall ||
          userRef.current !== userAtCall ||
          refState.current?.source_id !== sourceId ||
          refState.current?.revision_id !== revisionId ||
          refState.current?.path !== path
        )
          return;
        if (!parsed) {
          setFileState({
            kind: "error",
            message: "The project service returned an unexpected response.",
          });
          return;
        }
        const computed = await sha256Hex(parsed.content_text).catch(() => null);
        if (
          !mounted.current ||
          id !== fileReq.current ||
          epoch !== fileEpoch.current ||
          projectRef.current !== projectAtCall ||
          userRef.current !== userAtCall ||
          refState.current?.source_id !== sourceId ||
          refState.current?.revision_id !== revisionId ||
          refState.current?.path !== path
        )
          return;
        if (!computed) {
          setFileState({
            kind: "error",
            message:
              "Stored text hash could not be verified in this browser. The unverified file content is not shown.",
          });
          return;
        }
        if (computed !== parsed.stored_sha256) {
          setFileState({
            kind: "error",
            message:
              "Stored text hash mismatch. The file content is not shown because it could not be verified against the stored hash.",
          });
          return;
        }
        setFileState({
          kind: "ready",
          content: parsed.content_text,
          sizeBytes: parsed.size_bytes,
          storedSha256: parsed.stored_sha256,
          clientSha256: parsed.client_content_sha256,
          redactionApplied: parsed.redaction_applied,
          admittedAt: parsed.admitted_at,
          revisionDigest: parsed.revision_digest,
          computedSha256: computed,
        });
      } catch {
        if (
          !mounted.current ||
          id !== fileReq.current ||
          epoch !== fileEpoch.current ||
          projectRef.current !== projectAtCall ||
          userRef.current !== userAtCall ||
          refState.current?.source_id !== sourceId ||
          refState.current?.revision_id !== revisionId ||
          refState.current?.path !== path
        )
          return;
        setFileState({ kind: "error", message: formatError(null) });
      }
    },
    [client, mounted, projectId, userId],
  );

  useEffect(() => {
    if (fileState.kind !== "ready" || !focusLine || !preRef.current) return;
    const lineHeight = 18; // approx 12px * 1.5
    preRef.current.scrollTop = Math.max(0, (focusLine - 1) * lineHeight - 24);
  }, [fileState, focusLine]);

  useEffect(() => {
    const manifestReadyNow = manifest.kind === "ready" ? manifest.envelope : null;
    const rev = manifestReadyNow?.revision;
    if (!ref?.path || !ref.revision_id || !rev || !manifestReadyNow?.manifest) {
      if (!ref?.path) setFileState({ kind: "idle" });
      return;
    }
    if (rev.revision_id !== ref.revision_id) {
      setFileState({ kind: "error", message: "The selected revision is not available." });
      return;
    }
    const eligible = eligibleFiles(manifestReadyNow.manifest).some((f) => f.path === ref.path);
    if (!eligible) {
      setFileState({
        kind: "error",
        message: "The selected file is not in the admitted text inventory for this revision.",
      });
      return;
    }
    void loadFile(ref.source_id, ref.revision_id, ref.path, rev.revision_digest);
  }, [ref, manifest, loadFile]);

  const manifestReady = manifest.kind === "ready" ? manifest.envelope : null;
  manifestReadyRef.current = manifestReady;
  const files = useMemo(() => {
    if (!manifestReady?.manifest) return [];
    return eligibleFiles(manifestReady.manifest);
  }, [manifestReady]);
  const omissions = manifestReady?.manifest?.omissions ?? [];
  const filtered = useMemo(() => filterManifestFiles(files, search), [files, search]);
  const visibleFiles = filtered.slice(0, MAX_RENDER_FILES);
  const activeRevisionId = ref?.revision_id ?? manifestReady?.revision?.revision_id ?? null;
  const eligiblePathSet = useMemo(() => new Set(files.map((f) => f.path)), [files]);

  useEffect(() => {
    setGraphPaths((cur) => {
      const next = pruneGraphSelection(cur, eligiblePathSet);
      return next.length === cur.length && next.every((p, i) => p === cur[i]) ? cur : next;
    });
  }, [eligiblePathSet]);

  useEffect(() => {
    if (graphState.kind !== "ready") return;
    const rev = manifestReady?.revision;
    const current =
      ref && rev
        ? {
            project_id: projectId,
            source_id: ref.source_id,
            revision_id: rev.revision_id,
            revision_digest: rev.revision_digest,
          }
        : null;
    if (!current || !sameGraphIdentity(current, graphState.identity)) {
      clearGraph();
    }
  }, [graphState, manifestReady, ref, projectId, clearGraph]);

  const openSource = (sourceId: string) => {
    if (!sourceId) return;
    setRefUrl(codeRefForSource(sourceId));
  };

  const openFile = (file: ManifestFile) => {
    if (!ref || !manifestReady?.revision) return;
    setFocusLine(null);
    // Bind file to the exact revision shown.
    setRefUrl(codeRefForFile(ref.source_id, manifestReady.revision.revision_id, file.path));
  };

  const toggleGraphFile = (path: string) => {
    setGraphPaths((cur) => {
      const next = toggleGraphPath(cur, path, eligiblePathSet);
      if (next !== cur) {
        graphEpoch.current += 1;
        graphReq.current += 1;
        graphAbort.current?.abort();
        graphAbort.current = null;
        setGraphState({ kind: "idle" });
      }
      return next;
    });
  };

  const generateGraph = async () => {
    const rev = manifestReady?.revision;
    if (!ref || !rev || !manifestReady?.manifest) return;
    if (ref.source_id !== manifestReady.source_id) return;
    const revId = ref.revision_id ?? rev.revision_id;
    if (rev.revision_id !== revId) return;
    const paths = pruneGraphSelection(
      graphPathsRef.current,
      new Set(eligibleFiles(manifestReady.manifest).map((f) => f.path)),
    );
    if (paths.length < 1 || paths.length > MAX_GRAPH_PATHS) return;
    const identity = {
      project_id: projectId,
      source_id: ref.source_id,
      revision_id: rev.revision_id,
      revision_digest: rev.revision_digest,
    };
    const body = graphRequestBody({ ...identity, paths });
    if (!body) {
      setGraphState({ kind: "error", message: "Selected files could not be validated." });
      return;
    }

    const id = ++graphReq.current;
    const epoch = ++graphEpoch.current;
    graphAbort.current?.abort();
    const ac = new AbortController();
    graphAbort.current = ac;
    setGraphState({ kind: "loading" });

    const projectAtCall = projectId;
    const userAtCall = userId;
    const sourceAtCall = ref.source_id;
    const revAtCall = rev.revision_id;
    const digestAtCall = rev.revision_digest;
    const pathsAtCall = [...paths];

    const stale = () => {
      return (
        !mounted.current ||
        id !== graphReq.current ||
        epoch !== graphEpoch.current ||
        (ac.signal.aborted && !timedOut) ||
        projectRef.current !== projectAtCall ||
        userRef.current !== userAtCall ||
        refState.current?.source_id !== sourceAtCall ||
        (refState.current?.revision_id ?? revAtCall) !== revAtCall
      );
    };

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, 20_000);
    try {
      const sessionPromise = client.auth.getSession();
      const { data: sessionData, error: sessionError } = await Promise.race([
        sessionPromise,
        new Promise<never>((_, rej) => {
          const onAbort = () => rej(new Error("aborted"));
          if (ac.signal.aborted) return rej(new Error("aborted"));
          ac.signal.addEventListener("abort", onAbort, { once: true });
          void sessionPromise
            .finally(() => ac.signal.removeEventListener("abort", onAbort))
            .catch(() => {});
        }),
      ]);
      if (timedOut) {
        if (mounted.current && id === graphReq.current && epoch === graphEpoch.current)
          setGraphState({ kind: "error", message: "Graph request timed out. Try again." });
        return;
      }
      if (stale()) return;
      const token = sessionData.session?.access_token;
      if (sessionError || !token) {
        setGraphState({ kind: "error", message: "Sign in is required before loading a graph." });
        return;
      }

      const res = await fetch("/api/project-codegraph", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (timedOut) {
        if (mounted.current && id === graphReq.current && epoch === graphEpoch.current)
          setGraphState({ kind: "error", message: "Graph request timed out. Try again." });
        return;
      }
      if (stale()) return;

      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        if (timedOut) {
          if (mounted.current && id === graphReq.current && epoch === graphEpoch.current)
            setGraphState({ kind: "error", message: "Graph request timed out. Try again." });
          return;
        }
        if (stale()) return;
        let msg = "Graph could not be loaded.";
        if (res.status === 401 || res.status === 403)
          msg = "Sign in is required, or this project is not available.";
        else if (res.status === 413) msg = "The selected graph is too large. Select fewer files.";
        else if (res.status === 400) msg = "The graph request was rejected. Refresh and try again.";
        else if (res.status === 404)
          msg = "The selected published source was not found. Refresh sources.";
        setGraphState({ kind: "error", message: msg });
        return;
      }

      const read = await readBoundedResponseText(res, MAX_GRAPH_RESPONSE_BYTES, ac.signal);
      const current = mounted.current && id === graphReq.current && epoch === graphEpoch.current;
      if (timedOut) {
        if (current)
          setGraphState({ kind: "error", message: "Graph request timed out. Try again." });
        return;
      }
      if (stale()) return;
      if (!read.ok) {
        if (read.reason === "aborted") return;
        setGraphState({
          kind: "error",
          message:
            read.reason === "too_large"
              ? "The graph response was too large to display."
              : "The graph response was invalid.",
        });
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(read.text);
      } catch {
        if (stale()) return;
        setGraphState({ kind: "error", message: "The graph response was invalid." });
        return;
      }
      const graph = parseHostedGraphResponse(raw, identity, pathsAtCall);
      if (stale()) return;
      if (!graph) {
        setGraphState({
          kind: "error",
          message: "The graph response did not match the selected source.",
        });
        return;
      }
      // guard against A-B-A: selection/path identity must still match.
      if (
        projectRef.current !== projectAtCall ||
        userRef.current !== userAtCall ||
        refState.current?.source_id !== sourceAtCall ||
        (refState.current?.revision_id ?? revAtCall) !== revAtCall ||
        manifestReady?.revision?.revision_digest !== digestAtCall
      ) {
        return;
      }
      const currentPaths = pruneGraphSelection(
        graphPathsRef.current,
        new Set(eligibleFiles(manifestReady.manifest).map((f) => f.path)),
      );
      if (
        currentPaths.length !== pathsAtCall.length ||
        currentPaths.some((p, i) => p !== pathsAtCall[i])
      ) {
        return;
      }
      setGraphState({ kind: "ready", graph, identity, paths: pathsAtCall });
    } catch (e) {
      const current = mounted.current && id === graphReq.current && epoch === graphEpoch.current;
      if (timedOut) {
        if (current)
          setGraphState({ kind: "error", message: "Graph request timed out. Try again." });
        return;
      }
      if (ac.signal.aborted || stale()) return;
      if (current) {
        setGraphState({
          kind: "error",
          message:
            e instanceof TypeError
              ? "Graph request did not complete. Try again."
              : "Graph could not be loaded.",
        });
      }
    } finally {
      clearTimeout(timeout);
    }
  };

  const refresh = () => {
    manifestEpoch.current += 1;
    fileEpoch.current += 1;
    graphEpoch.current += 1;
    graphReq.current += 1;
    graphAbort.current?.abort();
    graphAbort.current = null;
    setGraphState({ kind: "idle" });
    setGraphPaths([]);
    setManifest({ kind: "idle" });
    setFileState({ kind: "idle" });
    if (ref) void loadManifest(ref.source_id, ref.revision_id);
  };

  return (
    <section className="class-code" aria-label="Published code">
      <div className="class-code-head">
        <div>
          <h3 className="class-subhead">Code</h3>
          <p className="faint">
            Stored source snapshot for this project. Read-only; not a live checkout or deployment.
          </p>
        </div>
        <div className="class-code-actions">
          <button
            type="button"
            className="btn"
            onClick={onRefreshSources}
            disabled={sourcesLoading}
          >
            {sourcesLoading ? "Refreshing…" : "Refresh sources"}
          </button>
          <button
            type="button"
            className="btn"
            onClick={refresh}
            disabled={!ref || manifest.kind === "loading"}
          >
            Refresh code
          </button>
        </div>
      </div>

      {sourcesError && (
        <p className="form-error" role="alert">
          {sourcesError}
        </p>
      )}

      <div className="class-code-layout">
        <div className="class-code-side">
          <label className="field">
            <span className="field-label">Source</span>
            <select
              className="input"
              value={ref?.source_id ?? ""}
              onChange={(e) => openSource(e.target.value)}
              aria-label="Published source"
            >
              <option value="">Select a source</option>
              {(sources ?? []).map((s) => (
                <option key={s.source_id} value={s.source_id}>
                  {sourceLabel(s)} ({sourceStateLabel(s).toLowerCase()})
                </option>
              ))}
            </select>
          </label>
          <p className="faint class-code-note">
            Revoked sources may still keep retained published artifacts.
          </p>

          {!sourcesLoading && sources?.length === 0 && (
            <p className="faint class-code-empty">
              No published code artifacts are available. Artifacts must be explicitly published for
              this project. No local files are read here.
            </p>
          )}

          {ref && selectedSource && (
            <div className="class-code-source-meta">
              <p className="faint">
                <span
                  className={`class-pill ${selectedSource.state === "connected" ? "ok" : "muted"}`}
                >
                  {sourceStateLabel(selectedSource)}
                </span>{" "}
                <span className="faint">
                  {selectedSource.state === "revoked"
                    ? "Retained published artifacts may still exist."
                    : "Published source."}
                </span>
              </p>
              <details className="class-code-omissions">
                <summary>Source details</summary>
                <dl className="class-code-meta">
                  <div>
                    <dt>Source</dt>
                    <dd>
                      <code>{selectedSource.source_id}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Last seen</dt>
                    <dd>
                      {selectedSource.last_seen_at
                        ? ago(selectedSource.last_seen_at)
                        : "No evidence received yet"}
                    </dd>
                  </div>
                  {selectedSource.revoked_at && (
                    <div>
                      <dt>Revoked</dt>
                      <dd>{ago(selectedSource.revoked_at)}</dd>
                    </div>
                  )}
                </dl>
              </details>
            </div>
          )}

          {manifest.kind === "loading" && <p className="faint">Loading code inventory…</p>}
          {manifest.kind === "error" && (
            <p className="form-error" role="alert">
              {manifest.message}
            </p>
          )}

          {manifestReady && !manifestReady.revision && (
            <p className="faint class-code-empty">
              No published code inventory was found for this source. Artifacts must be explicitly
              published before they can be read here.
            </p>
          )}

          {manifestReady?.revision && manifestReady.manifest && (
            <div className="class-code-manifest">
              <label className="field">
                <span className="field-label">Find file</span>
                <input
                  className="input"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter by path"
                  aria-label="Filter files"
                />
              </label>
              <p className="faint" aria-live="polite">
                Showing {Math.min(visibleFiles.length, filtered.length)} of {filtered.length}{" "}
                matching admitted text files
                {filtered.length !== files.length ? ` (${files.length} total eligible)` : ""}.
              </p>
              {files.length === 0 && (
                <p className="faint">No admitted text files are available in this inventory.</p>
              )}
              <ul className="class-code-files">
                {visibleFiles.map((f) => {
                  const fileActive =
                    ref?.path === f.path &&
                    activeRevisionId === manifestReady.revision?.revision_id;
                  const checked = graphPaths.includes(f.path);
                  return (
                    <li key={f.path} className="class-code-file-row">
                      <label className="class-graph-pick" title="Select file for graph">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleGraphFile(f.path)}
                          aria-label={`Select ${f.path} for graph`}
                          disabled={!checked && graphPaths.length >= MAX_GRAPH_PATHS}
                        />
                      </label>
                      <button
                        type="button"
                        className={`class-code-file${fileActive ? " on" : ""}`}
                        aria-pressed={fileActive}
                        onClick={() => openFile(f)}
                      >
                        <span className="class-code-file-path">{f.path}</span>
                        <span className="faint">
                          {f.kind} · {f.size_bytes} B
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
              <section className="class-graph-controls" aria-label="Graph selection">
                <p className="faint" aria-live="polite">
                  {graphPaths.length} of {MAX_GRAPH_PATHS} files selected for graph.
                </p>
                <div className="class-code-actions">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void generateGraph()}
                    disabled={
                      graphState.kind === "loading" ||
                      !manifestReady?.revision ||
                      graphPaths.length < 1
                    }
                  >
                    {graphState.kind === "loading" ? "Generating graph…" : "Generate graph"}
                  </button>
                  {graphPaths.length > 0 && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        graphEpoch.current += 1;
                        graphReq.current += 1;
                        graphAbort.current?.abort();
                        graphAbort.current = null;
                        setGraphState({ kind: "idle" });
                        setGraphPaths([]);
                      }}
                    >
                      Clear selection
                    </button>
                  )}
                </div>
                <p className="faint class-code-note">
                  Select 1 to {MAX_GRAPH_PATHS} eligible files, then generate a derived graph. No
                  files are uploaded automatically.
                </p>
              </section>
              {filtered.length > visibleFiles.length && (
                <p className="faint">
                  List capped to {MAX_RENDER_FILES} rows. Refine the filter to narrow results.
                </p>
              )}
              {omissions.length > 0 && (
                <details className="class-code-omissions">
                  <summary>Omissions ({omissions.length})</summary>
                  <ul className="class-code-omit-list">
                    {omissions.slice(0, MAX_RENDER_FILES).map((o) => (
                      <li key={`${o.path}\0${o.reason}`}>
                        <code>{o.path}</code> <span className="faint">— {o.reason}</span>
                      </li>
                    ))}
                  </ul>
                  {omissions.length > MAX_RENDER_FILES && (
                    <p className="faint">List capped to {MAX_RENDER_FILES} rows.</p>
                  )}
                </details>
              )}
              <details className="class-code-omissions">
                <summary>Inventory details</summary>
                <dl className="class-code-meta">
                  <div>
                    <dt>Revision</dt>
                    <dd>
                      <code>{manifestReady.revision.revision_id}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Digest</dt>
                    <dd>
                      <code>{manifestReady.revision.revision_digest}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>{manifestReady.revision.status}</dd>
                  </div>
                  <div>
                    <dt>Client sequence</dt>
                    <dd>{manifestReady.revision.client_sequence}</dd>
                  </div>
                  <div>
                    <dt>Client recorded</dt>
                    <dd>{manifestReady.revision.client_recorded_at}</dd>
                  </div>
                  <div>
                    <dt>Received</dt>
                    <dd>{manifestReady.revision.received_at}</dd>
                  </div>
                  <div>
                    <dt>Files/omissions</dt>
                    <dd>
                      {manifestReady.revision.admitted_count}/
                      {manifestReady.revision.omission_count}
                    </dd>
                  </div>
                  <div>
                    <dt>Worktree (recorded)</dt>
                    <dd>{manifestReady.manifest.worktree_state}</dd>
                  </div>
                  <div>
                    <dt>Head commit (recorded)</dt>
                    <dd>{manifestReady.manifest.head_commit ?? "unknown"}</dd>
                  </div>
                </dl>
                <p className="faint class-code-note">
                  Manifest metadata is recorded client provenance. It is not proof the checkout,
                  file bytes, or deployment still exist.
                </p>
              </details>
            </div>
          )}
        </div>

        <div className="class-code-main">
          {!ref && <p className="faint">Select a source to load its latest published inventory.</p>}
          {ref && !ref.path && manifestReady?.revision && (
            <p className="faint">
              Select a file from the inventory. File bytes are read only when you select a file.
            </p>
          )}

          {graphState.kind === "loading" && (
            <p className="faint" role="status">
              Generating graph from selected published files…
            </p>
          )}
          {graphState.kind === "error" && (
            <p className="form-error" role="alert">
              {graphState.message}
            </p>
          )}
          {graphState.kind === "ready" && manifestReady?.revision && ref && (
            <HostedCodeGraph
              key={`${graphState.identity.project_id}:${graphState.identity.source_id}:${graphState.identity.revision_id}:${graphState.identity.revision_digest}:${graphState.paths.join("|")}`}
              graph={graphState.graph}
              onOpenSource={(path, line) => {
                const rev = manifestReady.revision;
                if (!rev) return;
                setFocusLine(typeof line === "number" && line > 0 ? line : null);
                setRefUrl(codeRefForFile(ref.source_id, rev.revision_id, path));
              }}
            />
          )}

          {ref?.path && !activeRevisionId && manifest.kind === "loading" && (
            <p className="faint">Loading selected revision…</p>
          )}
          {ref?.path && ref.revision_id && fileState.kind === "idle" && (
            <p className="faint">Ready to load the selected file.</p>
          )}
          {fileState.kind === "loading" && <p className="faint">Loading stored file…</p>}
          {fileState.kind === "missing" && (
            <div className="class-inline-error" role="status">
              <p className="form-error">{fileState.message}</p>
            </div>
          )}
          {fileState.kind === "error" && (
            <p className="form-error" role="alert">
              {fileState.message}
            </p>
          )}
          {fileState.kind === "ready" && ref?.path && (
            <article className="class-code-viewer" aria-label="Selected file">
              <div className="class-code-viewer-head">
                <div>
                  <p className="field-label">Selected file</p>
                  <p className="class-code-filepath">
                    <code>{ref.path}</code>
                  </p>
                </div>
              </div>
              <p className="faint class-code-note">{redactionLabel(fileState.redactionApplied)}</p>
              {focusLine && (
                <p className="faint class-code-note">
                  Source line: <code>{focusLine}</code> (from graph provenance).
                </p>
              )}
              {(() => {
                const v = hashVerifyLabel({
                  computed: fileState.computedSha256,
                  stored: fileState.storedSha256,
                  client: fileState.clientSha256,
                  redactionApplied: fileState.redactionApplied,
                });
                return <p className={`faint class-code-verify is-${v.tone}`}>{v.text}</p>;
              })()}
              <pre className="class-code-pre" ref={preRef}>
                <code>{fileState.content}</code>
              </pre>
              <details className="class-code-omissions">
                <summary>File details</summary>
                <dl className="class-code-meta class-code-meta-compact">
                  <div>
                    <dt>Revision</dt>
                    <dd>
                      <code>{ref.revision_id}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Revision digest</dt>
                    <dd>
                      <code>{fileState.revisionDigest}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Stored bytes</dt>
                    <dd>{fileState.sizeBytes}</dd>
                  </div>
                  <div>
                    <dt>UTF-8 bytes</dt>
                    <dd>{utf8ByteLength(fileState.content)}</dd>
                  </div>
                  <div>
                    <dt>Client hash (recorded)</dt>
                    <dd>
                      <code>{fileState.clientSha256}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Stored hash</dt>
                    <dd>
                      <code>{fileState.storedSha256}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Admitted</dt>
                    <dd>{fileState.admittedAt}</dd>
                  </div>
                </dl>
              </details>
            </article>
          )}
        </div>
      </div>
    </section>
  );
}
