import type { SupabaseClient } from "@supabase/supabase-js";
import {
  BackgroundVariant,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Position,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Service, ServiceKind } from "../../../shared/model.ts";
import { nodeA11y, quietNode } from "../a11y.ts";
import { Board } from "../lenses/Board.tsx";
import {
  type CodeRef,
  codeRefForSource,
  eligibleFiles,
  filterManifestFiles,
  MAX_RENDER_FILES,
  type ManifestEnvelope,
  parseManifestEnvelope,
  readCodeRef,
  sourceLabel,
  withCodeRef,
} from "./hosted-code.ts";
import { readBoundedResponseText } from "./hosted-code-graph.ts";
import {
  evidencePath,
  type HostedArtifactInfra,
  type InfraIdentity,
  infraCoverageSummary,
  infraRequestBody,
  MAX_INFRA_PATHS,
  MAX_INFRA_RESPONSE_BYTES,
  parseHostedInfraResponse,
  pruneInfraSelection,
  sameInfraIdentity,
  toggleInfraPath,
} from "./hosted-infra.ts";
import { formatError, type ProjectSource } from "./projects.ts";
import "../lenses/infra/infra.css";

type Props = {
  client: SupabaseClient;
  projectId: string;
  userId: string;
  active: boolean;
  sources: ProjectSource[] | null;
  sourcesError: string | null;
  sourcesLoading: boolean;
  onRefreshSources: () => void;
  onOpenConfig: (sourceId: string, revisionId: string, path: string) => void;
};

type ManifestState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; envelope: ManifestEnvelope };

type InfraState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; infra: HostedArtifactInfra; identity: InfraIdentity; paths: string[] };

const TIER: Record<ServiceKind, number> = {
  pipeline: 0,
  web: 1,
  api: 2,
  worker: 2,
  container: 2,
  function: 2,
  database: 3,
  cache: 3,
  queue: 3,
  external: 4,
};
const TIER_NAMES = ["Delivery", "Frontends", "Services", "Data", "Third-party"];
const ICON: Record<ServiceKind, React.ReactNode> = {
  pipeline: <path d="M3 8a5 5 0 019-3M13 8a5 5 0 01-9 3M12 2.5V5H9.5M4 13.5V11h2.5" />,
  web: (
    <>
      <rect x="2.5" y="3" width="11" height="10" rx="1.5" />
      <path d="M2.5 6h11" />
    </>
  ),
  api: <path d="M5.5 4L2.5 8l3 4M10.5 4l3 4-3 4" />,
  worker: (
    <>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M4.1 4.1l1.4 1.4M10.5 10.5l1.4 1.4M4.1 11.9l1.4-1.4M10.5 5.5l1.4-1.4" />
    </>
  ),
  container: (
    <>
      <path d="M8 2.5l5 2.7v5.6L8 13.5l-5-2.7V5.2z" />
      <path d="M3 5.2l5 2.7 5-2.7M8 7.9v5.6" />
    </>
  ),
  function: <path d="M6 13.5c1.5 0 2-1 2.3-3L9.7 5c.3-1.6.9-2.5 2.3-2.5M5.5 7.5h5" />,
  database: (
    <>
      <ellipse cx="8" cy="4.5" rx="4.5" ry="1.8" />
      <path d="M3.5 4.5v7c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8v-7M3.5 8c0 1 2 1.8 4.5 1.8s4.5-.8 4.5-1.8" />
    </>
  ),
  cache: <path d="M8 2.5l5.5 5.5L8 13.5 2.5 8z" />,
  queue: <path d="M3 4.5h10M3 8h10M3 11.5h10" />,
  external: <path d="M6.5 3.5h-3v9h9v-3M9 3h4v4M13 3L7.5 8.5" />,
};

function KindIcon({ kind }: { kind: ServiceKind }) {
  return (
    <svg className="svc-icon" viewBox="0 0 16 16" aria-hidden="true">
      {ICON[kind]}
    </svg>
  );
}

function sourceStateLabel(s: ProjectSource): string {
  return s.state === "connected" ? "Grant connected" : "Revoked";
}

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

type ServiceNodeData = { service: Service; selected: boolean; onOpen: () => void };
function ServiceNode({ data }: NodeProps<Node<ServiceNodeData>>) {
  const s = data.service;
  return (
    <article
      className={`service-node kind-${s.kind}${data.selected ? " selected" : ""}`}
      aria-label={`${s.name} service`}
    >
      <Handle type="target" position={Position.Left} />
      <div className="svc-head">
        <KindIcon kind={s.kind} />
        <span className="svc-name" title={s.name}>
          {s.name}
        </span>
        <span className="svc-platform">{s.platform}</span>
      </div>
      <div className="svc-sub">
        <span>{s.kind}</span>
        {s.sourceDir && <span title={s.sourceDir}>{s.sourceDir}</span>}
        {s.ports.length > 0 && <span>{s.ports.join(" · ")}</span>}
      </div>
      <div className="svc-metrics">
        <span>
          <span className="state">state</span> unknown
        </span>
        <span>metrics unavailable</span>
      </div>
      <div className="svc-basis" title={s.evidence}>
        {s.basis === "inferred" ? "Inferred from config" : "Static config"} ·{" "}
        <code>{s.evidence}</code>
      </div>
      <button
        type="button"
        className="btn sm"
        style={{ marginTop: 8 }}
        onClick={(e) => {
          e.stopPropagation();
          data.onOpen();
        }}
      >
        Open config
      </button>
      <Handle type="source" position={Position.Right} />
    </article>
  );
}
function TierNode({ data }: NodeProps<Node<{ label: string }>>) {
  return (
    <div className="tier-node" aria-hidden="true">
      {data.label}
    </div>
  );
}
const nodeTypes = { service: ServiceNode, tier: TierNode };

function serviceHeight(s: Service): number {
  let h = 190;
  if (s.ports.length > 0) h += 18;
  if (s.sourceDir) h += 18;
  h += Math.min(4, Math.ceil(s.evidence.length / 24)) * 16;
  h += Math.min(2, Math.ceil(s.name.length / 16)) * 16;
  return h;
}

function makeBoard(
  infra: HostedArtifactInfra,
  selectedId: string | null,
  onOpen: (service: Service) => void,
): { nodes: Node[]; edges: Edge[] } {
  const services = infra.services;
  const nodes: Node[] = [];
  const W = 260;
  const GAP = 90;
  let first = true;
  const used = [...new Set(services.map((s) => TIER[s.kind]))].sort((a, b) => a - b);
  const columns = [
    [0, 1, 2],
    [3, 4],
  ]
    .map((tiers) => tiers.filter((t) => used.includes(t)))
    .filter((tiers) => tiers.length);
  const placed = new Set<number>(columns.flat());
  const leftovers = used.filter((t) => !placed.has(t));
  if (leftovers.length) columns.push(leftovers);
  if (columns.length === 0 && services.length > 0) columns.push([TIER[services[0].kind] ?? 2]);
  columns.forEach((tiers, col) => {
    let y = 0;
    for (const tier of tiers) {
      const tierServices = services.filter((x) => TIER[x.kind] === tier);
      if (tierServices.length === 0) continue;
      nodes.push({
        id: `__tier__:${tier}`,
        type: "tier",
        position: { x: col * (W + GAP), y },
        data: { label: TIER_NAMES[tier] ?? "Services" },
        draggable: false,
        ...quietNode,
      });
      y += 34;
      for (const s of tierServices) {
        const selected = selectedId === s.id;
        nodes.push({
          id: s.id,
          type: "service",
          position: { x: col * (W + GAP), y },
          data: { service: s, selected, onOpen: () => onOpen(s) },
          style: { width: W },
          ariaLabel: `${s.name}. ${s.kind} service. ${s.basis}. ${s.platform}.`,
          ariaRole: "group",
          focusable: false,
        });
        first = false;
        y += serviceHeight(s) + 28;
      }
      y += 20;
    }
  });
  const ids = new Set(services.map((s) => s.id));
  const edges: Edge[] = infra.links
    .filter((l) => ids.has(l.from) && ids.has(l.to))
    .map((l) => {
      const color =
        l.kind === "deploys" ? "var(--ok)" : l.kind === "calls" ? "var(--muted)" : "var(--text-2)";
      return {
        id: `${l.from}->${l.to}:${l.kind}`,
        source: l.from,
        target: l.to,
        focusable: false,
        style: {
          stroke: color,
          strokeWidth: 1.4,
          strokeDasharray: l.basis === "inferred" ? "5 4" : undefined,
        },
        markerEnd: { type: MarkerType.ArrowClosed, color },
      };
    });
  return { nodes, edges };
}

export function HostedInfra({
  client,
  projectId,
  userId,
  active,
  sources,
  sourcesError,
  sourcesLoading,
  onRefreshSources,
  onOpenConfig,
}: Props) {
  const mounted = useMounted();
  const [ref, setRef] = useState<CodeRef | null>(() => {
    const parsed = readCodeRef(location.search);
    if (parsed) return { source_id: parsed.source_id, revision_id: parsed.revision_id, path: null };
    if (
      new URLSearchParams(location.search).has("code_source") ||
      new URLSearchParams(location.search).has("code_revision")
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
  const [search, setSearch] = useState("");
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [infraState, setInfraState] = useState<InfraState>({ kind: "idle" });
  const [pickedService, setPickedService] = useState<string | null>(null);
  const manifestReq = useRef(0);
  const manifestEpoch = useRef(0);
  const infraReq = useRef(0);
  const infraEpoch = useRef(0);
  const infraAbort = useRef<AbortController | null>(null);
  const selectedPathsRef = useRef<string[]>([]);
  selectedPathsRef.current = selectedPaths;

  const clearInfra = useCallback(() => {
    infraEpoch.current += 1;
    infraReq.current += 1;
    infraAbort.current?.abort();
    infraAbort.current = null;
    setInfraState({ kind: "idle" });
  }, []);

  useEffect(() => {
    return () => {
      infraAbort.current?.abort();
      infraAbort.current = null;
    };
  }, []);

  const setRefUrl = useCallback(
    (next: CodeRef | null, mode: "push" | "replace" = "push") => {
      const prev = refState.current;
      const sameRev =
        !!prev &&
        !!next &&
        prev.source_id === next.source_id &&
        ((prev.revision_id ?? null) === (next.revision_id ?? null) ||
          (!prev.revision_id && !!next.revision_id));
      manifestEpoch.current += 1;
      if (!sameRev) {
        clearInfra();
        setSelectedPaths([]);
        setManifest({ kind: "idle" });
        setSearch("");
      }
      setRef(
        next ? { source_id: next.source_id, revision_id: next.revision_id, path: null } : null,
      );
      const url = withCodeRef(
        new URL(location.href),
        next ? { source_id: next.source_id, revision_id: next.revision_id, path: null } : null,
      );
      const href = url.pathname + url.search + url.hash;
      if (mode === "replace") history.replaceState(null, "", href);
      else history.pushState(null, "", href);
    },
    [clearInfra],
  );

  useEffect(() => {
    const onPop = () => {
      const next = readCodeRef(location.search);
      const nextRef = next
        ? { source_id: next.source_id, revision_id: next.revision_id, path: null }
        : null;
      const prev = refState.current;
      const same =
        (prev?.source_id ?? null) === (nextRef?.source_id ?? null) &&
        (prev?.revision_id ?? null) === (nextRef?.revision_id ?? null);
      if (same) return;
      manifestEpoch.current += 1;
      clearInfra();
      setRef(nextRef);
      setManifest({ kind: "idle" });
      setSelectedPaths([]);
      setSearch("");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [clearInfra]);

  // Sync source/revision from URL when this view becomes active (other mounted view may have changed it).
  // biome-ignore lint/correctness/useExhaustiveDependencies: sync only on activation; clearInfra is stable
  useEffect(() => {
    if (!active) return;
    const next = readCodeRef(location.search);
    const nextRef = next
      ? { source_id: next.source_id, revision_id: next.revision_id, path: null }
      : null;
    const prev = refState.current;
    const same =
      (prev?.source_id ?? null) === (nextRef?.source_id ?? null) &&
      (prev?.revision_id ?? null) === (nextRef?.revision_id ?? null);
    if (same) return;
    manifestEpoch.current += 1;
    clearInfra();
    setRef(nextRef);
    setManifest({ kind: "idle" });
    setSelectedPaths([]);
    setSearch("");
    // clearInfra is stable; omitted to satisfy lint.
  }, [active]);

  const selectedSource = useMemo(() => {
    if (!ref || !sources) return null;
    return sources.find((s) => s.source_id === ref.source_id) ?? null;
  }, [ref, sources]);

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
    void loadManifest(ref.source_id, ref.revision_id);
  }, [ref, loadManifest]);

  const manifestReady = manifest.kind === "ready" ? manifest.envelope : null;
  const files = useMemo(() => {
    if (!manifestReady?.manifest) return [];
    return eligibleFiles(manifestReady.manifest);
  }, [manifestReady]);
  const omissions = manifestReady?.manifest?.omissions ?? [];
  const filtered = useMemo(() => filterManifestFiles(files, search), [files, search]);
  const visibleFiles = filtered.slice(0, MAX_RENDER_FILES);
  const eligiblePathSet = useMemo(() => new Set(files.map((f) => f.path)), [files]);

  useEffect(() => {
    setSelectedPaths((cur) => {
      const next = pruneInfraSelection(cur, eligiblePathSet);
      return next.length === cur.length && next.every((p, i) => p === cur[i]) ? cur : next;
    });
  }, [eligiblePathSet]);

  useEffect(() => {
    if (infraState.kind !== "ready") return;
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
    if (!current || !sameInfraIdentity(current, infraState.identity)) clearInfra();
  }, [infraState, manifestReady, ref, projectId, clearInfra]);

  const openSource = (sourceId: string) => {
    if (!sourceId) return;
    setRefUrl(codeRefForSource(sourceId));
  };

  const togglePath = (path: string) => {
    setSelectedPaths((cur) => {
      const next = toggleInfraPath(cur, path, eligiblePathSet);
      if (next !== cur) clearInfra();
      return next;
    });
  };

  const generateInfra = async () => {
    const rev = manifestReady?.revision;
    if (!ref || !rev || !manifestReady?.manifest) return;
    if (ref.source_id !== manifestReady.source_id) return;
    const revId = ref.revision_id ?? rev.revision_id;
    if (rev.revision_id !== revId) return;
    const paths = pruneInfraSelection(
      selectedPathsRef.current,
      new Set(eligibleFiles(manifestReady.manifest).map((f) => f.path)),
    );
    if (paths.length < 1 || paths.length > MAX_INFRA_PATHS) return;
    const identity: InfraIdentity = {
      project_id: projectId,
      source_id: ref.source_id,
      revision_id: rev.revision_id,
      revision_digest: rev.revision_digest,
    };
    const body = infraRequestBody({ ...identity, paths });
    if (!body) {
      setInfraState({ kind: "error", message: "Selected files could not be validated." });
      return;
    }

    const id = ++infraReq.current;
    const epoch = ++infraEpoch.current;
    infraAbort.current?.abort();
    const ac = new AbortController();
    infraAbort.current = ac;
    setInfraState({ kind: "loading" });
    setPickedService(null);

    const projectAtCall = projectId;
    const userAtCall = userId;
    const sourceAtCall = ref.source_id;
    const revAtCall = rev.revision_id;
    const digestAtCall = rev.revision_digest;
    const pathsAtCall = [...paths];

    const stale = () =>
      !mounted.current ||
      id !== infraReq.current ||
      epoch !== infraEpoch.current ||
      (ac.signal.aborted && !timedOut) ||
      projectRef.current !== projectAtCall ||
      userRef.current !== userAtCall ||
      refState.current?.source_id !== sourceAtCall ||
      (refState.current?.revision_id ?? revAtCall) !== revAtCall;

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, 20_000);
    try {
      const testGetSession = (
        globalThis as unknown as {
          __quoliGetSession?: () => Promise<{
            data: { session: { access_token?: string } | null };
            error: unknown;
          }>;
        }
      ).__quoliGetSession;
      const sessionPromise = testGetSession ? testGetSession() : client.auth.getSession();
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
        if (mounted.current && id === infraReq.current && epoch === infraEpoch.current)
          setInfraState({ kind: "error", message: "Infrastructure request timed out. Try again." });
        return;
      }
      if (stale()) return;
      const token = sessionData.session?.access_token;
      if (sessionError || !token) {
        setInfraState({
          kind: "error",
          message: "Sign in is required before loading infrastructure.",
        });
        return;
      }

      const res = await fetch("/api/project-infra", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      if (timedOut) {
        if (mounted.current && id === infraReq.current && epoch === infraEpoch.current)
          setInfraState({ kind: "error", message: "Infrastructure request timed out. Try again." });
        return;
      }
      if (stale()) return;
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        let msg = "Infrastructure could not be loaded.";
        if (res.status === 401 || res.status === 403)
          msg = "Sign in is required, or this project is not available.";
        else if (res.status === 413)
          msg = "The selected infrastructure response is too large. Select fewer files.";
        else if (res.status === 400)
          msg = "The infrastructure request was rejected. Refresh and try again.";
        else if (res.status === 404)
          msg = "The selected published source was not found. Refresh sources.";
        if (!stale()) setInfraState({ kind: "error", message: msg });
        return;
      }

      const read = await readBoundedResponseText(res, MAX_INFRA_RESPONSE_BYTES, ac.signal);
      const current = mounted.current && id === infraReq.current && epoch === infraEpoch.current;
      if (timedOut) {
        if (current)
          setInfraState({ kind: "error", message: "Infrastructure request timed out. Try again." });
        return;
      }
      if (stale()) return;
      if (!read.ok) {
        if (read.reason === "aborted") return;
        setInfraState({
          kind: "error",
          message:
            read.reason === "too_large"
              ? "The infrastructure response was too large to display."
              : "The infrastructure response was invalid.",
        });
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(read.text);
      } catch {
        if (!stale())
          setInfraState({ kind: "error", message: "The infrastructure response was invalid." });
        return;
      }
      const parsed = parseHostedInfraResponse(raw, identity, pathsAtCall);
      if (stale()) return;
      if (!parsed) {
        setInfraState({
          kind: "error",
          message: "The infrastructure response did not match the selected source.",
        });
        return;
      }
      if (
        projectRef.current !== projectAtCall ||
        userRef.current !== userAtCall ||
        refState.current?.source_id !== sourceAtCall ||
        (refState.current?.revision_id ?? revAtCall) !== revAtCall ||
        manifestReady?.revision?.revision_digest !== digestAtCall
      ) {
        return;
      }
      const currentPaths = pruneInfraSelection(
        selectedPathsRef.current,
        new Set(eligibleFiles(manifestReady.manifest).map((f) => f.path)),
      );
      if (
        currentPaths.length !== pathsAtCall.length ||
        currentPaths.some((p, i) => p !== pathsAtCall[i])
      )
        return;
      setInfraState({ kind: "ready", infra: parsed, identity, paths: pathsAtCall });
    } catch (e) {
      const current = mounted.current && id === infraReq.current && epoch === infraEpoch.current;
      if (timedOut) {
        if (current)
          setInfraState({ kind: "error", message: "Infrastructure request timed out. Try again." });
        return;
      }
      if (ac.signal.aborted || stale()) return;
      if (current) {
        setInfraState({
          kind: "error",
          message:
            e instanceof TypeError
              ? "Infrastructure request did not complete. Try again."
              : "Infrastructure could not be loaded.",
        });
      }
    } finally {
      clearTimeout(timeout);
    }
  };

  const refresh = () => {
    manifestEpoch.current += 1;
    clearInfra();
    setSelectedPaths([]);
    setManifest({ kind: "idle" });
    if (ref) void loadManifest(ref.source_id, ref.revision_id);
  };

  const ready = infraState.kind === "ready" ? infraState.infra : null;
  const openConfig = useCallback(
    (service: Service) => {
      if (infraState.kind !== "ready") return;
      const admitted = new Set(infraState.paths);
      const path = evidencePath(service.evidence, admitted);
      if (!path) return;
      onOpenConfig(infraState.identity.source_id, infraState.identity.revision_id, path);
    },
    [infraState, onOpenConfig],
  );

  const board = useMemo(() => {
    if (!ready) return null;
    return makeBoard(ready, pickedService, openConfig);
  }, [ready, pickedService, openConfig]);

  const picked = ready?.services.find((s) => s.id === pickedService) ?? null;

  return (
    <section className="class-code" aria-label="Published infrastructure">
      <div className="class-code-head">
        <div>
          <h3 className="class-subhead">Infrastructure</h3>
          <p className="faint">
            Derived static config map from selected published files. Not a live checkout,
            deployment, or runtime view.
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
            Refresh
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
            Same stored source selection as Code. Revoked sources may still keep retained published
            artifacts.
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
                  const checked = selectedPaths.includes(f.path);
                  return (
                    <li key={f.path} className="class-code-file-row">
                      <label className="class-graph-pick" title="Select file for infrastructure">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => togglePath(f.path)}
                          aria-label={`Select ${f.path} for infrastructure`}
                          disabled={!checked && selectedPaths.length >= MAX_INFRA_PATHS}
                        />
                      </label>
                      <span className="class-code-file" aria-hidden="true">
                        <span className="class-code-file-path">{f.path}</span>
                        <span className="faint">
                          {f.kind} · {f.size_bytes} B
                        </span>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <section className="class-graph-controls" aria-label="Infrastructure selection">
                <p className="faint" aria-live="polite">
                  {selectedPaths.length} of {MAX_INFRA_PATHS} files selected for infrastructure.
                </p>
                <div className="class-code-actions">
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void generateInfra()}
                    disabled={
                      infraState.kind === "loading" ||
                      !manifestReady?.revision ||
                      selectedPaths.length < 1
                    }
                  >
                    {infraState.kind === "loading" ? "Generating…" : "Generate infrastructure map"}
                  </button>
                  {selectedPaths.length > 0 && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        clearInfra();
                        setSelectedPaths([]);
                      }}
                    >
                      Clear selection
                    </button>
                  )}
                </div>
                <p className="faint class-code-note">
                  Select 1 to {MAX_INFRA_PATHS} eligible published files, then generate. The request
                  uses the signed-in owner session and only reads selected stored artifacts.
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
          {ref && manifestReady?.revision && infraState.kind === "idle" && (
            <p className="faint">
              Select published config files and generate a static infrastructure map. No files are
              read until you generate.
            </p>
          )}
          {infraState.kind === "loading" && (
            <p className="faint" role="status">
              Generating infrastructure map from selected published files…
            </p>
          )}
          {infraState.kind === "error" && (
            <p className="form-error" role="alert">
              {infraState.message}
            </p>
          )}

          {ready && manifestReady?.revision && ref && (
            <section className="class-infra-result" aria-label="Infrastructure result">
              <div className="class-graph-head">
                <div>
                  <p className="field-label">Derived infrastructure map</p>
                  <p className="faint class-code-note">
                    Static config facts only. No live metrics, no provider calls, no
                    deployment/runtime proof.
                  </p>
                </div>
              </div>

              <section className="class-graph-meta" aria-label="Infrastructure coverage">
                <p className="faint">{infraCoverageSummary(ready.coverage)}</p>
                {ready.coverage.missingEligibleFiles.length > 0 && (
                  <details className="class-code-omissions">
                    <summary>
                      Missing stored file bodies ({ready.coverage.missingEligibleFiles.length})
                    </summary>
                    <ul className="class-code-omit-list">
                      {ready.coverage.missingEligibleFiles.slice(0, MAX_RENDER_FILES).map((p) => (
                        <li key={p}>
                          <code>{p}</code>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {ready.coverage.admittedConfigWithoutEvidence.length > 0 && (
                  <details className="class-code-omissions">
                    <summary>
                      Config-name files without detected evidence (
                      {ready.coverage.admittedConfigWithoutEvidence.length})
                    </summary>
                    <ul className="class-code-omit-list">
                      {ready.coverage.admittedConfigWithoutEvidence
                        .slice(0, MAX_RENDER_FILES)
                        .map((p) => (
                          <li key={p}>
                            <code>{p}</code>
                          </li>
                        ))}
                    </ul>
                  </details>
                )}
                {ready.coverage.notes.length > 0 && (
                  <section className="class-infra-notes" aria-label="Coverage notes">
                    {ready.coverage.notes.map((n) => (
                      <p key={n} className="faint class-code-note">
                        {n}
                      </p>
                    ))}
                  </section>
                )}
              </section>

              {ready.services.length === 0 ? (
                <p className="faint class-code-empty" role="status">
                  No infrastructure facts were detected from the selected admitted config. This is
                  not proof the repository has no infrastructure.
                </p>
              ) : (
                <>
                  <div className="class-graph-panel">
                    <div className="class-graph-canvas class-infra-canvas">
                      <Board
                        nodes={board?.nodes ?? []}
                        edges={board?.edges ?? []}
                        nodeTypes={nodeTypes}
                        fitKey={`${ready.source.projectId}:${ready.source.revisionId}:${ready.services.length}:${ready.links.length}`}
                        fitMinZoom={0.15}
                        variant={BackgroundVariant.Dots}
                        onNodeClick={(n) => {
                          if (n.type === "service") setPickedService(n.id);
                        }}
                        empty={<p className="faint">No services to map.</p>}
                        legend={
                          <>
                            <span>Solid: derived</span>
                            <span>Dashed: inferred</span>
                            <span>No live metrics</span>
                          </>
                        }
                      />
                    </div>
                  </div>

                  <section className="class-graph-provenance" aria-label="Selected service">
                    <p className="field-label">Service details</p>
                    {picked ? (
                      <div className="class-graph-provenance-body">
                        <p>
                          <strong>{picked.name}</strong>{" "}
                          <span className="faint">({picked.kind})</span>
                        </p>
                        <p className="faint">
                          Platform: {picked.platform} · Basis: {picked.basis}
                        </p>
                        <p className="faint class-code-filepath">
                          <code>{picked.evidence}</code>
                        </p>
                        <p className="faint">
                          Static config fact only. No deployment, ownership, health, traffic, or
                          runtime proof.
                        </p>
                        <button type="button" className="btn" onClick={() => openConfig(picked)}>
                          Open config file
                        </button>
                      </div>
                    ) : (
                      <p className="faint">
                        Select a service from the map or list to see details and open its stored
                        config.
                      </p>
                    )}
                  </section>

                  <details className="class-code-omissions" open>
                    <summary>
                      Services and dependencies ({ready.services.length} services,{" "}
                      {ready.links.length} links)
                    </summary>
                    <ul className="class-graph-node-list">
                      {ready.services.map((s) => {
                        const ep = evidencePath(s.evidence, new Set(ready.coverage.evidenceFiles));
                        return (
                          <li key={s.id}>
                            <button
                              type="button"
                              className={`class-graph-node-pick${pickedService === s.id ? " on" : ""}`}
                              aria-pressed={pickedService === s.id}
                              onClick={() => setPickedService(s.id)}
                            >
                              <span className="class-code-file-path">{s.name}</span>
                              <span className="faint">
                                {s.kind} · {s.platform} · {s.basis}
                              </span>
                            </button>
                            <div className="faint class-infra-service-meta">
                              <span>
                                Evidence: <code>{s.evidence}</code>
                              </span>
                              {s.ports.length > 0 ? (
                                <span> · Ports: {s.ports.join(", ")}</span>
                              ) : null}
                              {s.sourceDir ? (
                                <span>
                                  {" "}
                                  · Source dir: <code>{s.sourceDir}</code>
                                </span>
                              ) : null}
                              <span> · Metrics: unknown</span>
                            </div>
                            {ep && (
                              <button
                                type="button"
                                className="btn class-infra-open"
                                onClick={() => openConfig(s)}
                              >
                                Open stored config
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {ready.links.length > 0 && (
                      <div className="class-infra-links">
                        <p className="field-label">Dependencies</p>
                        <ul className="class-code-omit-list">
                          {ready.links.map((l) => (
                            <li key={`${l.from}\0${l.to}\0${l.kind}`}>
                              <code>{l.from}</code>{" "}
                              <span className="faint">
                                {l.kind} ({l.basis})
                              </span>{" "}
                              <code>{l.to}</code>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </details>
                </>
              )}

              <details className="class-code-omissions">
                <summary>Source provenance</summary>
                <dl className="class-code-meta">
                  <div>
                    <dt>Project</dt>
                    <dd>
                      <code>{ready.source.projectId}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Source</dt>
                    <dd>
                      <code>{ready.source.sourceId}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Revision</dt>
                    <dd>
                      <code>{ready.source.revisionId}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Digest</dt>
                    <dd>
                      <code>{ready.source.revisionDigest}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Head commit (recorded)</dt>
                    <dd>{ready.source.headCommit ?? "unknown"}</dd>
                  </div>
                </dl>
                <p className="faint class-code-note">
                  Provenance is recorded client metadata. It is not proof the checkout or deployment
                  still exists.
                </p>
              </details>
            </section>
          )}
        </div>
      </div>
    </section>
  );
}
