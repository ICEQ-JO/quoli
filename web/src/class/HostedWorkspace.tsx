import type { SupabaseClient } from "@supabase/supabase-js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Project } from "../../../shared/model.ts";
import { NavSidebar } from "../components/NavSidebar.tsx";
import { HostedCode } from "./HostedCode.tsx";
import { HostedInfra } from "./HostedInfra.tsx";
import { HostedSessions } from "./HostedSessions.tsx";
import { codeRefForFile, withCodeRef } from "./hosted-code.ts";
import {
  formatError,
  type ProjectRow,
  type ProjectSource,
  parseProjectRows,
  readProjectId,
  withProjectId,
} from "./projects.ts";

type Props = { client: SupabaseClient; userId: string; onSignOut: () => void };

type HostedLens = "overview" | "changes" | "activity" | "code" | "infra" | "git";

const LENSES: { id: HostedLens; label: string; hint: string }[] = [
  { id: "overview", label: "Overview", hint: "Session overview" },
  { id: "changes", label: "Changes", hint: "Reviewed changes" },
  { id: "activity", label: "Activity", hint: "Recorded activity" },
  { id: "code", label: "Code", hint: "Code graph and source" },
  { id: "infra", label: "Infrastructure", hint: "Declared services" },
  { id: "git", label: "Git", hint: "Not available in hosted view" },
];

function readLens(search: string): HostedLens {
  const v = new URLSearchParams(search).get("lens");
  if (v === "changes" || v === "activity" || v === "code" || v === "infra" || v === "git") return v;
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
    setSelectedId(id);
    const next = withProjectId(new URL(location.href), id);
    next.searchParams.delete("lens");
    next.searchParams.delete("view");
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

  // Sources for code/infra
  const [sources, setSources] = useState<ProjectSource[] | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [sourcesLoading, setSourcesLoading] = useState(false);
  const loadSources = useCallback(async () => {
    if (!selectedId) {
      setSources(null);
      return;
    }
    setSourcesLoading(true);
    setSourcesError(null);
    try {
      const { data, error } = await client.rpc("project_list_sources", {
        p_project_id: selectedId,
      });
      if (!mounted.current) return;
      if (error) {
        setSourcesError(formatError(error));
        setSources(null);
      } else {
        setSources(Array.isArray(data) ? (data as ProjectSource[]) : []);
      }
    } catch {
      if (!mounted.current) return;
      setSourcesError(formatError(null));
      setSources(null);
    } finally {
      if (mounted.current) setSourcesLoading(false);
    }
  }, [client, selectedId]);
  useEffect(() => {
    void loadSources();
  }, [loadSources]);

  const accountSlot = (
    <div style={{ padding: "8px 12px", borderTop: "1px solid var(--line)" }}>
      <button type="button" className="btn" onClick={onSignOut} style={{ width: "100%" }}>
        Sign out
      </button>
    </div>
  );

  return (
    <div className="shell">
      {/* biome-ignore lint/a11y/useValidAnchor: a real in-page link that also moves focus */}
      <a
        href="#main"
        className="skip-link"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("main")?.focus();
        }}
      >
        Skip to content
      </a>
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
                  // For other links in hosted, just navigate by setting search params minimally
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
      <main className="shell-main" id="main" tabIndex={-1}>
        {!selectedId && (
          <div className="page">
            <div className="page-head">
              <h1>Projects</h1>
            </div>
            {listError && <p className="form-error">{listError}</p>}
            {projects === null && <p className="faint">Loading projects…</p>}
            {projects && projects.length === 0 && (
              <p className="faint">No projects yet. Connect one from the local Quoli app.</p>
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
              {(lens === "overview" || lens === "changes" || lens === "activity") && (
                <HostedSessions client={client} projectId={selected.project_id} />
              )}
              {lens === "code" && (
                <HostedCode
                  client={client}
                  projectId={selected.project_id}
                  userId={userId}
                  active={lens === "code"}
                  sources={sources}
                  sourcesError={sourcesError}
                  sourcesLoading={sourcesLoading}
                  onRefreshSources={loadSources}
                />
              )}
              {lens === "infra" && (
                <HostedInfra
                  client={client}
                  projectId={selected.project_id}
                  userId={userId}
                  active={lens === "infra"}
                  sources={sources}
                  sourcesError={sourcesError}
                  sourcesLoading={sourcesLoading}
                  onRefreshSources={loadSources}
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
      </main>
    </div>
  );
}
