import { useEffect, useState } from "react";
import type { Overview, Project } from "../../../shared/model.ts";
import { modKey } from "../a11y.ts";
import { api, useData } from "../api.ts";
import { plural } from "../format.ts";
import { Link, paths } from "../router.ts";
import { sharingLabel } from "../scope.ts";
import { isInternalAgentWorktree } from "../worktrees.ts";
import { LiveStrip } from "./Live.tsx";
import { Mark } from "./Mark.tsx";
import { Icon } from "./ui.tsx";
import { WorkspaceNav } from "./WorkspaceNav.tsx";

interface Props {
  pathname: string;
  projects: Project[] | null;
  overview: Overview | null;
}

/** Stable workspace shell: calm navigation, project context, optional local details. */
export function NavSidebar({ pathname, projects, overview }: Props) {
  const [sync, refreshSync, syncError] = useData(`shell:sync:${pathname}`, api.sync);
  useEffect(() => {
    const timer = setInterval(refreshSync, 30_000);
    const onShow = () => document.visibilityState === "visible" && refreshSync();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [refreshSync]);
  const live = overview?.live ?? [];
  const liveIn = (id: string) => live.filter((s) => s.projectId === id).length;
  const [showInternal, setShowInternal] = useState(false);

  const projectLink = (p: Project, worktrees: number) => {
    const n = liveIn(p.id);
    const active = pathname.startsWith(`/projects/${p.id}`);
    return (
      <Link
        to={paths.board(p.id)}
        className={`nav-item nav-project ${active ? "active" : ""}`}
        aria-current={active ? "page" : undefined}
        title={worktrees ? `${p.root} · ${plural(worktrees, "worktree")}` : p.root}
      >
        <span className={`nav-dot ${n ? "live" : p.hookStatus}`} aria-hidden />
        <span className="nav-label">{p.name}</span>
        <span className="nav-count">
          {n ? `${n} live` : p.sessions}
          {!n && <span className="sr-only"> sessions</span>}
        </span>
      </Link>
    );
  };

  const item = (
    to: string,
    label: string,
    icon: React.ReactNode,
    active: boolean,
    aside?: React.ReactNode,
  ) => (
    <li>
      <Link
        to={to}
        className={`nav-item ${active ? "active" : ""}`}
        aria-label={label}
        aria-current={active ? "page" : undefined}
      >
        {icon}
        <span className="nav-label">{label}</span>
        {aside}
      </Link>
    </li>
  );

  return (
    <WorkspaceNav
      top={
        <>
          <Link to={paths.home()} className="nav-brand" aria-label="Quoli home">
            <Mark small />
            <span className="nav-wordmark">Quoli</span>
          </Link>
          <button
            type="button"
            className="nav-search"
            aria-label="Search"
            onClick={() => window.dispatchEvent(new Event("quoli:palette"))}
          >
            {Icon.search}
            <span>Search</span>
            <kbd>{modKey() === "⌘" ? "⌘K" : "Ctrl K"}</kbd>
          </button>
        </>
      }
    >
      <ul className="nav-list nav-primary">
        {item(paths.home(), "Home", Icon.home, pathname === "/")}
        {item(
          paths.sessions(),
          "Sessions",
          Icon.sessions,
          pathname.startsWith("/sessions"),
          live.length > 0 && (
            <span className="nav-live" title={`${live.length} live`}>
              <i aria-hidden />
              {live.length}
            </span>
          ),
        )}
        {item(paths.projects(), "Projects", Icon.projects, pathname === "/projects")}
        {item(paths.usage(), "Analytics", Icon.usage, pathname.startsWith("/usage"))}
      </ul>

      <div className="nav-section">
        <Link
          to={paths.projects()}
          className={`nav-heading ${pathname === "/projects" ? "active" : ""}`}
        >
          Repositories
        </Link>
        <Link
          to={`${paths.projects()}?connect`}
          className="nav-add"
          title="Connect a repository"
          aria-label="Connect a repository"
        >
          {Icon.plus}
        </Link>
      </div>

      <ul className="nav-list nav-projects">
        {projects === null && <li className="nav-note">Loading repositories…</li>}
        {projects?.length === 0 && (
          <li className="nav-note">
            <Link to={paths.projects()}>Connect a repository</Link>
          </li>
        )}
        {(() => {
          const hiddenInternal = (projects ?? []).filter(
            (p) => isInternalAgentWorktree(p) && !pathname.startsWith(`/projects/${p.id}`),
          ).length;
          const visibleProjects = (projects ?? []).filter(
            (p) =>
              showInternal ||
              !isInternalAgentWorktree(p) ||
              pathname.startsWith(`/projects/${p.id}`),
          );
          return (
            <>
              {visibleProjects
                .filter((p) => !p.worktreeOf || !visibleProjects.some((w) => w.id === p.worktreeOf))
                .map((p) => {
                  const worktrees = visibleProjects.filter((w) => w.worktreeOf === p.id);
                  return (
                    <li key={p.id}>
                      {projectLink(p, worktrees.length)}
                      {worktrees.length > 0 && (
                        <details className="nav-worktree-group">
                          <summary>
                            <span>{plural(worktrees.length, "worktree")}</span>
                          </summary>
                          <ul className="nav-worktrees" aria-label={`Worktrees of ${p.name}`}>
                            {worktrees.map((w) => (
                              <li key={w.id}>{projectLink(w, 0)}</li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </li>
                  );
                })}
              {hiddenInternal > 0 && (
                <li>
                  <button
                    type="button"
                    className="nav-item nav-note-btn"
                    onClick={() => setShowInternal((v) => !v)}
                    aria-pressed={showInternal}
                  >
                    <span className="nav-label">
                      {showInternal
                        ? "Hide internal worktrees"
                        : `Show ${hiddenInternal} internal worktrees`}
                    </span>
                  </button>
                </li>
              )}
            </>
          );
        })()}
      </ul>

      <LiveStrip live={live} />

      <ul className="nav-list nav-bottom">
        {item(paths.settings(), "Settings", Icon.settings, pathname.startsWith("/settings"))}
        <li>
          <button
            type="button"
            className="nav-item"
            onClick={() => window.dispatchEvent(new Event("quoli:shortcuts"))}
          >
            {Icon.keyboard}
            <span className="nav-label">Shortcuts</span>
            <kbd>?</kbd>
          </button>
        </li>
      </ul>

      <details className="nav-connection">
        <summary>
          <span
            className={`nav-dot ${syncError || sync?.lastError ? "connection-warning" : ""}`}
            aria-hidden
          />
          <span className="nav-label">This computer</span>
          {(syncError || sync?.lastError) && (
            <span className="sr-only"> — sync needs attention</span>
          )}
        </summary>
        <div className="nav-scope">
          <span>Detailed evidence stays on this computer.</span>
          <Link to={paths.settings("sync")}>{sharingLabel(sync, !!syncError)}</Link>
          <a href="https://quoli.cc/app/" target="_blank" rel="noreferrer">
            Account &amp; team ↗
          </a>
        </div>
      </details>
    </WorkspaceNav>
  );
}
