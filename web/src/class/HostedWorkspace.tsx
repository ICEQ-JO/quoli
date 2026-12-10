import type { SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Project } from "../../../shared/model.ts";
import { NavSidebar } from "../components/NavSidebar.tsx";
import { WorkspaceShell } from "../components/WorkspaceShell.tsx";
import { HostedCode } from "./HostedCode.tsx";
import { HostedInfra } from "./HostedInfra.tsx";
import { HostedSessions } from "./HostedSessions.tsx";
import { codeRefForFile, withCodeRef } from "./hosted-code.ts";
import {
  formatError,
  type ProjectRow,
  parseProjectRows,
  parseProjectStatus,
  type ProjectStatus,
  readProjectId,
  withProjectId,
} from "./projects.ts";

type Props = { client: SupabaseClient; userId: string; onSignOut: () => void };

type HostedLens = "overview" | "changes" | "activity" | "code" | "infra" | "git" | "settings";

const LENSES: { id: HostedLens; label: string; hint: string }[] = [
  { id: "overview", label: "Overview", hint: "Session overview" },
  { id: "changes", label: "Changes", hint: "Reviewed changes" },
  { id: "activity", label: "Activity", hint: "Recorded activity" },
  { id: "code", label: "Code", hint: "Code graph and source" },
  { id: "infra", label: "Infrastructure", hint: "Declared services" },
  { id: "settings", label: "Project settings", hint: "Project and sources" },
  { id: "git", label: "Git", hint: "Not available in hosted view" },
];

function readLens(search: string): HostedLens {
  const sp = new URLSearchParams(search);
  const v = sp.get("lens");
  if (v === "changes" || v === "activity" || v === "code" || v === "infra" || v === "git" || v === "settings") return v as HostedLens;
  // Backward compat with old ?view=
  const view = sp.get("view");
  if (view === "code") return "code";
  if (view === "infra") return "infra";
  if (view === "settings") return "settings";
  return "overview";
}

export function HostedWorkspace({ client, userId, onSignOut }: Props) {
  const [projects, setProjects] = useState<ProjectRow[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const req = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadProjects = useCallback(async () => {
    const id = ++req.current;
    try {
      const { data, error } = await client.rpc("project_list");
      if (!mounted.current || id !== req.current) return;
      if (error) {
        setListError(formatError(error));
        setProjects(null);
      } else {
        setProjects(parseProjectRows(data));
      }
    } catch {
      if (!mounted.current || id !== req.current) return;
      setListError(formatError(null));
      setProjects(null);
    }
  }, [client]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  const [selectedId, setSelectedId] = useState<string | null>(() => readProjectId(location.search));
  const [lens, setLensState] = useState<HostedLens>(() => readLens(location.search));

  useEffect(() => {
    const onPop = () => {
      setSelectedId(readProjectId(location.search));
      setLensState(readLens(location.search));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const selectProject = (id: string | null) => {
    selEpoch.current += 1;
    setSelectedId(id);
    setStatus(null);
    setStatusError(null);
    setStatusLoading(false);
    setLensState("overview");
    const next = withProjectId(new URL(location.href), id);
    next.searchParams.delete("lens");
    next.searchParams.delete("view");
    next.searchParams.delete("source");
    next.searchParams.delete("agent");
    next.searchParams.delete("session");
    next.searchParams.delete("tab");
    next.searchParams.delete("code_source");
    next.searchParams.delete("code_revision");
    next.searchParams.delete("code_path");
    history.pushState(null, "", next.pathname + next.search + next.hash);
  };
  const setLens = (l: HostedLens) => {
    setLensState(l);
    const next = new URL(location.href);
    if (l === "overview") next.searchParams.delete("lens");
    else next.searchParams.set("lens", l);
    if (l === "overview" || l === "changes" || l === "activity") {
      next.searchParams.set("tab", l);
    } else {
      next.searchParams.delete("tab");
    }
    history.pushState(null, "", next.pathname + next.search + next.hash);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };

  const navProjects: Project[] | null = useMemo(() => {
    if (!projects) return null;
    return projects.map((p) => ({
      id: p.project_id,
      name: p.name,
      root: p.name,
      sessions: p.source_count ?? 0,
      lastActivity: p.last_source_connected_at,
      hookStatus: "not_connected" as const,
      agents: [],
      connectedAt: p.created_at,
      github: null,
      worktreeOf: null,
    }));
  }, [projects]);

  const selected = projects?.find((p) => p.project_id === selectedId) ?? null;

  // Project status (sources) with epoch/guarding, reusing the proven controller pattern
  const [status, setStatus] = useState<ProjectStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const statusReq = useRef(0);
  const selEpoch = useRef(0);

  const loadStatus = useCallback(
    async (projectId: string) => {
      const id = ++statusReq.current;
      const epoch = selEpoch.current;
      setStatusLoading(true);
      setStatusError(null);
      try {
        const { data, error } = await client.rpc("project_status", { p_project_id: projectId });
        if (!mounted.current || id !== statusReq.current || epoch !== selEpoch.current) return;
        if (error) {
          setStatusError(formatError(error));
          setStatus(null);
          setStatusLoading(false);
          return;
        }
        const parsed = parseProjectStatus(data);
        if (!mounted.current || id !== statusReq.current || epoch !== selEpoch.current) return;
        if (!parsed || parsed.project_id !== projectId) {
          setStatusError("The project service returned an unexpected response.");
          setStatus(null);
          setStatusLoading(false);
          return;
        }
        setStatus(parsed);
        setStatusError(null);
        setStatusLoading(false);
      } catch {
        if (!mounted.current || id !== statusReq.current || epoch !== selEpoch.current) return;
        setStatusError(formatError(null));
        setStatus(null);
        setStatusLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    selEpoch.current += 1;
    if (!selectedId) {
      setStatus(null);
      setStatusError(null);
      setStatusLoading(false);
      return;
    }
    void loadStatus(selectedId);
  }, [selectedId, loadStatus]);

  const accountSlot = (
    <div style={{ padding: "8px 12px", borderTop: "1px solid var(--line)" }}>
      <button type="button" className="btn" onClick={onSignOut} style={{ width: "100%" }}>
        Sign out
      </button>
    </div>
  );

  return (
    <WorkspaceShell
      nav={
        <NavSidebar
          pathname={location.pathname + location.search}
          projects={navProjects}
          overview={null}
          mode="hosted"
          showLocalNav={false}
          showRepositories={true}
          homeHref="/app/"
          projectsHref="/app/"
          onSearch={() => {
            /* hosted search not implemented in this increment */
          }}
          onShortcuts={() => window.dispatchEvent(new Event("quoli:shortcuts"))}
          linkTo={(to, className, children, opts) => {
            let href = "/app/";
            if (to.startsWith("?")) href = `/app/${to}`;
            else if (to === "/") href = "/app/";
            else href = to;
            return (
              <a
                href={href}
                className={className}
                title={opts?.title}
                aria-label={opts?.["aria-label"]}
                aria-current={opts?.["aria-current"]}
                onClick={(e) => {
                  e.preventDefault();
                  if (to.startsWith("?project=")) {
                    const sp = new URLSearchParams(to.slice(1));
                    selectProject(sp.get("project"));
                  } else if (to === "?" || to === "/app/" || to === "/") {
                    selectProject(null);
                  } else {
                    window.history.pushState(null, "", href);
                    window.dispatchEvent(new PopStateEvent("popstate"));
                  }
                }}
              >
                {children}
              </a>
            );
          }}
          accountSlot={accountSlot}
        />
      }
      mainClassName="shell-main"
    >
        {!selectedId && (
          <div className="page">
            <div className="page-head">
              <h1>Projects</h1>
            </div>
            {listError && <p className="form-error">{listError}</p>}
            {projects === null && <p className="faint">Loading projects…</p>}
            {projects && projects.length === 0 && (
              <p className="faint">No projects yet. Create and connect projects using the Project settings flow (see settings) or your existing hosted project setup.</p>
            )}
            {projects && projects.length > 0 && (
              <ul className="list">
                {projects.map((p) => (
                  <li key={p.project_id}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => selectProject(p.project_id)}
                    >
                      {p.name}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {selectedId && selected && (
          <div className="app" style={{ gridTemplateColumns: "1fr", gridTemplateRows: "auto 1fr" }}>
            <header className="topbar">
              <div className="board-context">
                <select
                  className="project-select"
                  value={selected.project_id}
                  onChange={(e) => selectProject(e.target.value)}
                  aria-label="Project"
                  title={selected.name}
                >
                  {(projects ?? []).map((p) => (
                    <option key={p.project_id} value={p.project_id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <span className="board-scope">Hosted</span>
              </div>
              <div className="board-navigation">
                <div className="lenses" role="tablist" aria-label="Hosted views">
                  {LENSES.map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      role="tab"
                      className={lens === l.id ? "active" : ""}
                      aria-selected={lens === l.id}
                      onClick={() => setLens(l.id)}
                      title={l.hint}
                    >
                      {l.label}
                    </button>
                  ))}
                </div>
              </div>
            </header>
            <main className="canvas" id="hosted-canvas" tabIndex={-1}>
              {lens === "git" && (
                <div className="page">
                  <p className="faint">Git history is not available in hosted view.</p>
                </div>
              )}
              {lens === "settings" && (
                <div className="page">
                  <h2>Project settings</h2>
                  <p className="faint">Project: {selected.name}</p>
                  {statusLoading && <p className="faint">Loading status…</p>}
                  {statusError && <p className="form-error">{statusError}</p>}
                  {status && (
                    <>
                      <h3>Sources</h3>
                      {status.sources.length === 0 && <p className="faint">No sources connected.</p>}
                      <ul>
                        {status.sources.map((s) => (
                          <li key={s.source_id}>{s.source_id.slice(0, 8)}… — {s.state}</li>
                        ))}
                      </ul>
                    </>
                  )}
                  <p className="faint">Full project onboarding/setup controls remain available in the existing hosted project management flow; this settings view is a minimal in-shell summary for this increment.</p>
                </div>
              )}
              {(lens === "overview" || lens === "changes" || lens === "activity") && (
                <HostedSessions client={client} projectId={selected.project_id} />
              )}
              {lens === "code" && (
                <HostedCode
                  client={client}
                  projectId={selected.project_id}
                  userId={userId}
                  active={lens === "code"}
                  sources={status?.sources ?? null}
                  sourcesError={statusError}
                  sourcesLoading={statusLoading}
                  onRefreshSources={() => selectedId && loadStatus(selectedId)}
                />
              )}
              {lens === "infra" && (
                <HostedInfra
                  client={client}
                  projectId={selected.project_id}
                  userId={userId}
                  active={lens === "infra"}
                  sources={status?.sources ?? null}
                  sourcesError={statusError}
                  sourcesLoading={statusLoading}
                  onRefreshSources={() => selectedId && loadStatus(selectedId)}
                  onOpenConfig={(sourceId, revisionId, path) => {
                    const url = withCodeRef(
                      new URL(location.href),
                      codeRefForFile(sourceId, revisionId, path),
                    );
                    url.searchParams.set("lens", "code");
                    history.pushState(null, "", url.pathname + url.search + url.hash);
                    setLens("code");
                  }}
                />
              )}
            </main>
          </div>
        )}
        {selectedId && !selected && projects && (
          <div className="page">
            <p className="form-error">Project not found.</p>
          </div>
        )}
    </WorkspaceShell>
  );
}
