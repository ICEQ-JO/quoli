import {
  BackgroundVariant,
  type Edge,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Position,
} from "@xyflow/react";
import { useCallback, useMemo, useState } from "react";
import type { InfraMap, Link, Service, ServiceKind } from "../../../shared/model.ts";
import { nodeA11y, plural, quietNode } from "../a11y.ts";
import { Loading } from "../components/ui.tsx";
import { bytes } from "../format.ts";
import { navigate, paths } from "../router.ts";
import { editedUnder, isSelected, type LensContext } from "../state.ts";
import { Board } from "./Board.tsx";
import { clearPositions, loadPositions, type Positions, savePositions } from "./infra/layout.ts";
import { ServiceForm } from "./infra/ServiceForm.tsx";
import { isAdded, providers, splitInfra } from "./infra/split.ts";
import "./infra/infra.css";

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

const W = 236;
const GAP = 90;
const configFile = (s: Service) => (isAdded(s) ? null : s.evidence.split(" → ")[0] || null);

export function InfraLens(ctx: LensContext) {
  return <InfraLensView key={ctx.root ?? "__no-root__"} {...ctx} />;
}

function InfraLensView(ctx: LensContext) {
  const { infra, touched, selection, select, root, session, projectId, refreshInfra } = ctx;
  const [moved, setMoved] = useState<Positions>(() => loadPositions(root));
  const [reset, setReset] = useState(0);
  const [heights, setHeights] = useState<Record<string, number>>({});
  const [showMap, setShowMap] = useState(false);
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const measured = useCallback((id: string, h: number) => {
    setHeights((prev) => (Math.abs((prev[id] ?? 0) - h) < 1 ? prev : { ...prev, [id]: h }));
  }, []);
  const resetLayout = useCallback(() => {
    clearPositions(root);
    setMoved({});
    setReset((n) => n + 1);
  }, [root]);

  const split = useMemo(() => (infra ? splitInfra(infra) : null), [infra]);
  const services = useMemo(() => (infra ? infra.services : []), [infra]);
  const selectedService = useMemo(
    () =>
      selection?.kind === "service" ? (services.find((s) => s.id === selection.id) ?? null) : null,
    [selection, services],
  );
  const openConfig = (service: Service) => {
    const file = configFile(service);
    if (!file) return;
    navigate(
      paths.board(projectId, session?.id, { lens: "map", selection: { kind: "file", id: file } }),
    );
  };

  const { nodes, edges } = useMemo(() => {
    if (!infra || !split) return { nodes: [], edges: [] };
    const running = split.services;
    const runningIds = new Set(running.map((s) => s.id));
    const out: Node[] = [];
    let first = true;
    const used = [...new Set(running.map((s) => TIER[s.kind]))].sort();
    const columns = [
      [1, 2],
      [3, 4],
    ]
      .map((tiers) => tiers.filter((t) => used.includes(t)))
      .filter((tiers) => tiers.length);
    columns.forEach((tiers, col) => {
      let y = 0;
      for (const tier of tiers) {
        out.push({
          id: `tier:${tier}`,
          type: "tier",
          position: { x: col * (W + GAP), y },
          data: { label: TIER_NAMES[tier] },
          draggable: false,
          ...quietNode,
        });
        y += 32;
        for (const s of running.filter((x) => TIER[x.kind] === tier)) {
          out.push({
            id: s.id,
            type: "service",
            position: moved[s.id] ?? { x: col * (W + GAP), y },
            data: {
              service: s,
              changed: editedUnder(touched, s.sourceDir),
              selected: isSelected(selection, "service", s.id),
            },
            style: { width: W },
            ...nodeA11y(serviceLabel(s, editedUnder(touched, s.sourceDir).length), first),
          });
          first = false;
          y +=
            (heights[s.id] ??
              (s.basis === "inferred" || isAdded(s) ? 150 : 128) +
                (s.metrics ? 70 : 0) +
                Math.max(0, Math.ceil(s.name.length / 16) - 1) * 20) + 22;
        }
        y += 28;
      }
    });
    const edgeItems: Edge[] = infra.links
      .filter((l) => runningIds.has(l.from) && runningIds.has(l.to))
      .map((l) => {
        const color =
          l.kind === "deploys"
            ? "var(--ok)"
            : l.kind === "calls"
              ? "var(--muted)"
              : "var(--text-2)";
        return {
          id: `${l.from}->${l.to}`,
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
    return { nodes: out, edges: edgeItems };
  }, [infra, split, touched, selection, moved, heights]);

  if (!infra) {
    return (
      <div className="infra-lens infra-v2">
        <div className="infra-loading">
          <Loading label="Reading infrastructure files…" lines={4} />
        </div>
      </div>
    );
  }

  return (
    <div className="infra-lens infra-v2">
      <header className="infra-head">
        <div>
          <h2>Services & configuration</h2>
          <p className="infra-lead">Inspect a service, its configuration and dependencies.</p>
        </div>
        <div className="infra-head-actions">
          <button
            type="button"
            className="btn"
            onClick={() => setShowMap((v) => !v)}
            aria-pressed={showMap}
          >
            {showMap ? "Hide map" : "Show map"}
          </button>
          {showMap && (
            <button
              type="button"
              className="btn"
              onClick={resetLayout}
              disabled={Object.keys(moved).length === 0}
            >
              Reset map layout
            </button>
          )}
        </div>
      </header>

      <div className={`infra-work ${showMap ? "map-open" : ""}`}>
        <section className="infra-list-pane" aria-label="Services and pipelines">
          <div className="infra-pane-head">
            <h3>
              Services <span className="sec-count">{services.length}</span>
            </h3>
            {!adding && (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setAdding(true);
                  setEditingId(null);
                }}
              >
                Add service
              </button>
            )}
          </div>
          {adding && (
            <ServiceForm
              projectId={projectId}
              onDone={(changed) => {
                setAdding(false);
                if (changed) refreshInfra();
              }}
            />
          )}
          {services.length === 0 ? (
            <p className="infra-empty-note">
              No services detected in repository files. Add one, or connect config such as compose,
              Dockerfile, Vercel, Fly, or Railway.
            </p>
          ) : (
            <ul className="infra-service-list">
              {services.map((s) => (
                <li key={s.id}>
                  <button
                    type="button"
                    className={`infra-service-row ${isSelected(selection, "service", s.id) ? "selected" : ""}`}
                    onClick={() => {
                      setEditingId(null);
                      select({ kind: "service", id: s.id });
                    }}
                  >
                    <KindIcon kind={s.kind} />
                    <span className="infra-service-main">
                      <span className="infra-service-name">{s.name}</span>
                      <span className="infra-service-meta">
                        {s.kind} · {s.platform}
                        {s.metrics ? ` · ${s.metrics.state}` : ""}
                      </span>
                    </span>
                    <span className="infra-service-badges">
                      {isAdded(s) && <span className="infra-badge">Added</span>}
                      {s.basis === "inferred" && <span className="infra-badge">Inferred</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <ProviderSection infra={infra} />
        </section>

        <section className="infra-detail-pane" aria-label="Selected service details">
          {selectedService ? (
            <ServiceDetail
              service={selectedService}
              infra={infra}
              touched={touched}
              projectId={projectId}
              sessionId={session?.id ?? null}
              editing={editingId === selectedService.id}
              onEdit={() => setEditingId(selectedService.id)}
              onCloseEdit={() => setEditingId(null)}
              onChanged={() => {
                setEditingId(null);
                refreshInfra();
              }}
              onSelectService={(id) => select({ kind: "service", id })}
              onOpenConfig={() => openConfig(selectedService)}
            />
          ) : (
            <div className="infra-detail-empty">
              <p className="infra-kicker">Selected service</p>
              <h3>Pick a service to inspect</h3>
              <p>
                Select a service from the list to see config source, dependencies, Docker status,
                and available actions.
              </p>
            </div>
          )}
        </section>

        {showMap && (
          <section className="infra-map-pane" aria-label="Infrastructure map">
            <div className="infra-pane-head">
              <h3>Optional map</h3>
              <p className="infra-muted">
                Declared relationships in current config. Drag cards to arrange.
              </p>
            </div>
            <div className="infra-board">
              <Board
                nodes={nodes}
                edges={edges}
                nodeTypes={nodeTypes}
                draggable
                onMeasured={measured}
                variant={BackgroundVariant.Dots}
                fitKey={`infra:${root}:${infra.services.length}:${session?.id ?? ""}:${reset}`}
                onNodeClick={(n) => n.type === "service" && select({ kind: "service", id: n.id })}
                onNodeDragStop={(n) => {
                  const next = { ...moved, [n.id]: n.position };
                  setMoved(next);
                  savePositions(root, next);
                }}
                onPaneClick={() => select(null)}
                empty={
                  split?.services.length
                    ? null
                    : "No running services detected. Pipelines and config sources are listed on the left."
                }
                legend={
                  <>
                    <span className="lg line">declared in config</span>
                    <span className="lg dashed">inferred</span>
                    <span className="lg changed">code changed by this session</span>
                  </>
                }
              />
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

function ProviderSection({ infra }: { infra: InfraMap }) {
  const list = providers(infra);
  const used = list.filter((p) => p.seenIn.length + p.added.length > 0);
  const absent = list.filter((p) => p.seenIn.length + p.added.length === 0);
  return (
    <details className="infra-providers">
      <summary>
        Hosting providers detected <span className="sec-count">{used.length}</span>
      </summary>
      {used.length === 0 ? (
        <p className="infra-muted">No hosting provider detected in repository files.</p>
      ) : (
        <ul className="providers">
          {used.map((p) => (
            <li key={p.id}>
              <span className="prov-name">{p.name}</span>
              <span className="prov-state">
                <span title={(p.added.length ? p.added : p.seenIn).join("\n")}>
                  {p.added.length ? `added: ${p.added[0]}` : `config: ${p.seenIn[0]}`}
                  {(p.added.length || p.seenIn.length) > 1
                    ? ` +${(p.added.length || p.seenIn.length) - 1}`
                    : ""}
                </span>
                <span className="prov-tag">Not connected</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {absent.length > 0 && (
        <p className="infra-muted infra-providers-absent">
          Not detected: {absent.map((p) => p.name).join(" · ")}
        </p>
      )}
    </details>
  );
}

function ServiceDetail({
  service,
  infra,
  touched,
  projectId,
  sessionId,
  editing,
  onEdit,
  onCloseEdit,
  onChanged,
  onSelectService,
  onOpenConfig,
}: {
  service: Service;
  infra: InfraMap;
  touched: LensContext["touched"];
  projectId: string;
  sessionId: string | null;
  editing: boolean;
  onEdit: () => void;
  onCloseEdit: () => void;
  onChanged: () => void;
  onSelectService: (id: string) => void;
  onOpenConfig: () => void;
}) {
  const file = configFile(service);
  const changed = editedUnder(touched, service.sourceDir);
  const deps = infra.links.filter((l) => l.from === service.id || l.to === service.id);
  const nameById = new Map(infra.services.map((s) => [s.id, s]));
  return (
    <div className="infra-detail">
      <div className="infra-detail-head">
        <h3>{service.name}</h3>
        <p className="infra-detail-meta">
          <span>{service.kind}</span>
          <span>·</span>
          <span>{service.platform}</span>
          <span>·</span>
          <span>
            {isAdded(service)
              ? "Added by you"
              : service.basis === "inferred"
                ? "Inferred from source"
                : "Declared in config"}
          </span>
        </p>
      </div>

      <div className="infra-detail-actions">
        {file && (
          <button type="button" className="btn primary sm" onClick={onOpenConfig}>
            Open config in Code
          </button>
        )}
        {(service.manual || !isAdded(service)) && (
          <button type="button" className="btn sm" onClick={onEdit}>
            {service.manual ? "Edit service" : "Edit details"}
          </button>
        )}
      </div>

      {editing && (
        <ServiceForm
          projectId={projectId}
          service={service}
          onDone={(changedValue) => {
            if (changedValue) onChanged();
            else onCloseEdit();
          }}
        />
      )}

      <dl className="infra-facts">
        <div>
          <dt>Config source</dt>
          <dd>
            {isAdded(service) ? (
              "Added by you in Quoli"
            ) : file ? (
              <button type="button" className="infra-file-link mono" onClick={onOpenConfig}>
                {service.evidence}
              </button>
            ) : (
              <span className="mono">{service.evidence}</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Source directory</dt>
          <dd>
            {service.sourceDir !== null ? (
              <span className="mono">{service.sourceDir || "./"}</span>
            ) : (
              "Not declared"
            )}
          </dd>
        </div>
        <div>
          <dt>Ports</dt>
          <dd>
            {service.ports.length ? (
              <span className="mono">{service.ports.join(", ")}</span>
            ) : (
              "Not declared"
            )}
          </dd>
        </div>
        <div>
          <dt>Docker status</dt>
          <dd>
            {service.metrics ? (
              <span className="infra-docker-status">
                <span className={`state ${service.metrics.state === "running" ? "up" : ""}`}>
                  {service.metrics.state}
                </span>
                <span>CPU {service.metrics.cpuPercent?.toFixed(1) ?? "—"}%</span>
                <span>MEM {bytes(service.metrics.memoryBytes)}</span>
                <span className="infra-muted">· {service.metrics.source}</span>
              </span>
            ) : service.platform === "docker-compose" || service.platform === "docker" ? (
              "No live Docker status available"
            ) : (
              "No live Docker status available"
            )}
          </dd>
        </div>
        <div>
          <dt>Dependencies</dt>
          <dd>
            {deps.length ? (
              <ul className="infra-deps">
                {deps.map((l) => (
                  <li key={`${l.from}:${l.to}:${l.kind}`}>
                    <DependencyLink
                      link={l}
                      service={service}
                      nameById={nameById}
                      onSelect={onSelectService}
                    />
                  </li>
                ))}
              </ul>
            ) : (
              "No declared dependencies"
            )}
          </dd>
        </div>
        {service.url && (
          <div>
            <dt>Dashboard link</dt>
            <dd>
              <a href={service.url} target="_blank" rel="noreferrer noopener" className="mono">
                {service.url}
              </a>
            </dd>
          </div>
        )}
        {changed.length > 0 && (
          <div>
            <dt>Changed in this session</dt>
            <dd>
              <ul className="infra-deps">
                {changed.slice(0, 8).map((filePath) => (
                  <li key={filePath}>
                    <button
                      type="button"
                      className="infra-file-link mono"
                      onClick={() =>
                        navigate(
                          paths.board(projectId, sessionId, {
                            lens: "map",
                            selection: { kind: "file", id: filePath },
                          }),
                        )
                      }
                    >
                      {filePath}
                    </button>
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function DependencyLink({
  link,
  service,
  nameById,
  onSelect,
}: {
  link: Link;
  service: Service;
  nameById: Map<string, Service>;
  onSelect: (id: string) => void;
}) {
  const outgoing = link.from === service.id;
  const otherId = outgoing ? link.to : link.from;
  const other = nameById.get(otherId);
  const label =
    link.kind === "deploys"
      ? outgoing
        ? "deploys"
        : "deployed by"
      : link.kind === "calls"
        ? outgoing
          ? "calls"
          : "called by"
        : outgoing
          ? "depends on"
          : "dependency of";
  return (
    <span className="infra-dep">
      <span className="infra-dep-kind">{label}</span>
      {other ? (
        <button type="button" className="infra-file-link" onClick={() => onSelect(other.id)}>
          {other.name}
        </button>
      ) : (
        <span className="mono">{otherId}</span>
      )}
      {link.basis === "inferred" && <span className="infra-badge">Inferred</span>}
    </span>
  );
}

function serviceLabel(s: Service, changed: number): string {
  const parts = [s.name, `${s.kind} on ${s.platform}`];
  if (s.metrics) parts.push(`${s.metrics.state}`);
  if (s.sourceDir !== null) parts.push(`source ${s.sourceDir || "repository root"}`);
  if (changed) parts.push(`${plural(changed, "file")} changed by this session`);
  if (s.basis === "inferred") parts.push("inferred");
  if (isAdded(s)) parts.push("added by you");
  return parts.join(", ");
}

function ServiceNode({ data }: NodeProps) {
  const {
    service: s,
    changed,
    selected,
  } = data as { service: Service; changed: string[]; selected: boolean };
  return (
    <div
      className={`service-node kind-${s.kind} ${changed.length ? "changed" : ""} ${selected ? "selected" : ""}`}
    >
      <Handle type="target" position={Position.Left} className="h" />
      <div className="svc-head">
        <KindIcon kind={s.kind} />
        <span className="svc-name" title={s.name}>
          {s.name}
        </span>
        <span className="svc-platform">{s.platform}</span>
      </div>
      <div className="svc-sub">
        <span>{s.kind}</span>
        {s.sourceDir !== null && <span className="mono">{s.sourceDir || "./"}</span>}
        {s.ports.length > 0 && (
          <span className="mono">:{s.ports.map((p) => p.split(":")[0]).join(", :")}</span>
        )}
      </div>
      <div className="svc-metrics">
        {s.metrics ? (
          <>
            <span className={`state ${s.metrics.state === "running" ? "up" : ""}`}>
              {s.metrics.state}
            </span>
            <span>CPU {s.metrics.cpuPercent?.toFixed(1) ?? "—"}%</span>
            <span>MEM {bytes(s.metrics.memoryBytes)}</span>
          </>
        ) : (
          <span className="faint">
            {s.platform === "docker-compose" || s.platform === "docker"
              ? "Not running in local Docker"
              : "No live status available"}
          </span>
        )}
      </div>
      {changed.length > 0 && (
        <div className="svc-changed">
          ✎ {plural(changed.length, "file")} changed by this session
        </div>
      )}
      {s.basis === "inferred" && <div className="svc-basis">inferred from {s.evidence}</div>}
      {isAdded(s) && <div className="svc-basis">added by you</div>}
      <Handle type="source" position={Position.Right} className="h" />
    </div>
  );
}

function TierNode({ data }: NodeProps) {
  return <div className="tier-node">{(data as { label: string }).label}</div>;
}

const nodeTypes = { service: ServiceNode, tier: TierNode };
