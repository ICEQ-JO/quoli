import { useEffect, useState } from "react";
import type { Overview, Project } from "../../../shared/model.ts";
import { modKey } from "../a11y.ts";
import { api, useData } from "../api.ts";
import { plural } from "../format.ts";
import { paths, Link as RouterLink } from "../router.ts";
import { sharingLabel } from "../scope.ts";
import { isInternalAgentWorktree } from "../worktrees.ts";
import { LiveStrip } from "./Live.tsx";
import { Mark } from "./Mark.tsx";
import { Icon } from "./ui.tsx";

export type NavSidebarMode = "local" | "hosted";

export interface NavSidebarProps {
  pathname: string;
  projects: Project[] | null;
  overview: Overview | null;
  mode?: NavSidebarMode;
  linkTo?: (
    to: string,
    className?: string,
    children?: React.ReactNode,
    opts?: { title?: string; "aria-label"?: string; "aria-current"?: "page" | undefined },
  ) => React.ReactNode;
  onSearch?: () => void;
  onShortcuts?: () => void;
  homeHref?: string;
  projectsHref?: string;
  projectsConnectHref?: string;
  sessionsHref?: string;
  usageHref?: string;
  settingsHref?: string;
  showLocalNav?: boolean;
  showRepositories?: boolean;
  accountSlot?: React.ReactNode;
}

export function NavSidebar(props: NavSidebarProps) {
  const {
    pathname,
    projects,
    overview,
    mode = "local",
    linkTo,
    onSearch,
    onShortcuts,
    homeHref = paths.home(),
    projectsHref = paths.projects(),
    projectsConnectHref = `${paths.projects()}?connect`,
    sessionsHref = paths.sessions(),
    usageHref = paths.usage(),
    settingsHref = paths.settings(),
    showLocalNav = true,
    showRepositories = true,
    accountSlot,
  } = props;

  const isHosted = mode === "hosted";

  const renderLink = (
    to: string,
    className?: string,
    children?: React.ReactNode,
    title?: string,
    ariaLabel?: string,
    ariaCurrent?: "page" | undefined,
  ) => {
    if (linkTo) return linkTo(to, className, children, { title, "aria-label": ariaLabel, "aria-current": ariaCurrent });
    return (
      <RouterLink to={to} className={className} title={title} aria-label={ariaLabel} aria-current={ariaCurrent}>
        {children}
      </RouterLink>
    );
  };

  const [sync, refreshSync, syncError] = useData(`shell:sync:${pathname}`, () => (isHosted ? Promise.resolve(null as never) : api.sync()));
  useEffect(() => {
    if (isHosted) return;
    const timer = setInterval(refreshSync, 30_000);
    const onShow = () => document.visibilityState === "visible" && refreshSync();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [refreshSync, isHosted]);
  const live = overview?.live ?? [];
  const liveIn = (id: string) => live.filter((s) => s.projectId === id).length;
  const [showInternal, setShowInternal] = useState(false);

  const projectLink = (p: Project, worktrees: number) => {
    const n = liveIn(p.id);
    const active = pathname.startsWith(`/projects/${p.id}`) || pathname.includes(`project=${p.id}`);
    const href = p.id ? (isHosted ? `?project=${encodeURIComponent(p.id)}` : paths.board(p.id)) : homeHref;
    const title = worktrees ? `${p.root} · ${plural(worktrees, "worktree")}` : p.root;
    return renderLink(
      href,
      `nav-item nav-project ${active ? "active" : ""}`,
      <>
        <span className={`nav-dot ${n ? "live" : p.hookStatus}`} aria-hidden />
        <span className="nav-label">{p.name}</span>
        {!isHosted && (
          <span className="nav-count">
            {n ? `${n} live` : p.sessions}
            {!n && <span className="sr-only"> sessions</span>}
          </span>
        )}
      </>,
      title,
      undefined,
      active ? "page" : undefined,
    );
  };

  const item = (
    to: string,
    label: string,
    icon: React.ReactNode,
    active: boolean,
    aside?: React.ReactNode,
  ) =>
    renderLink(to, `nav-item ${active ? "active" : ""}`, <>
      {icon}
      <span className="nav-label">{label}</span>
      {aside}
    </>, undefined, label, active ? "page" : undefined);

  const handleSearch = () => {
    if (onSearch) onSearch();
    else window.dispatchEvent(new Event("quoli:palette"));
  };
  const handleShortcuts = () => {
    if (onShortcuts) onShortcuts();
    else window.dispatchEvent(new Event("quoli:shortcuts"));
  };

  return (
    <nav className="nav" aria-label="Workspace">
      <div className="nav-top">
        {renderLink(homeHref, "nav-brand", <>
          <Mark small />
          <span className="nav-wordmark">Quoli</span>
        </>, undefined, "Quoli home", undefined)}
        <button type="button" className="nav-search" aria-label="Search" onClick={handleSearch}>
          {Icon.search}
          <span>Search</span>
          <kbd>{modKey() === "⌘" ? "⌘K" : "Ctrl K"}</kbd>
        </button>
      </div>

      {showLocalNav && !isHosted && (
        <ul className="nav-list nav-primary">
          <li>{item(homeHref, "Home", Icon.home, pathname === "/")}</li>
          <li>{item(
            sessionsHref,
            "Sessions",
            Icon.sessions,
            pathname.startsWith("/sessions"),
            live.length > 0 && (
              <span className="nav-live" title={`${live.length} live`}>
                <i aria-hidden />
                {live.length}
              </span>
            ),
          )}</li>
          <li>{item(projectsHref, "Projects", Icon.projects, pathname === "/projects")}</li>
          <li>{item(usageHref, "Analytics", Icon.usage, pathname.startsWith("/usage"))}</li>
        </ul>
      )}

      {showRepositories && (
        <>
          <div className="nav-section">
            {renderLink(projectsHref, `nav-heading ${pathname === "/projects" || pathname.includes("project=") ? "active" : ""}`, isHosted ? "Projects" : "Repositories")}
            {!isHosted && renderLink(projectsConnectHref, "nav-add", Icon.plus, "Connect a repository", "Connect a repository", undefined)}
          </div>
          <ul className="nav-list nav-projects">
            {projects === null && <li className="nav-note">Loading projects…</li>}
            {projects?.length === 0 && (
              <li className="nav-note">{isHosted ? "No projects yet." : <RouterLink to={projectsHref}>Connect a repository</RouterLink>}</li>
            )}
            {(() => {
              const hiddenInternal = (projects ?? []).filter(
                (p) => isInternalAgentWorktree(p) && !pathname.startsWith(`/projects/${p.id}`) && !pathname.includes(`project=${p.id}`),
              ).length;
              const visibleProjects = (projects ?? []).filter(
                (p) =>
                  showInternal ||
                  !isInternalAgentWorktree(p) ||
                  pathname.startsWith(`/projects/${p.id}`) ||
                  pathname.includes(`project=${p.id}`),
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
                          {showInternal ? "Hide internal worktrees" : `Show ${hiddenInternal} internal worktrees`}
                        </span>
                      </button>
                    </li>
                  )}
                </>
              );
            })()}
          </ul>
        </>
      )}

      {!isHosted && <LiveStrip live={live} />}

      <ul className="nav-list nav-bottom">
        {!isHosted && <li>{item(settingsHref, "Settings", Icon.settings, pathname.startsWith("/settings"))}</li>}
        <li>
          <button type="button" className="nav-item" onClick={handleShortcuts}>
            {Icon.keyboard}
            <span className="nav-label">Shortcuts</span>
            <kbd>?</kbd>
          </button>
        </li>
      </ul>

      {accountSlot
        ? accountSlot
        : !isHosted && (
            <details className="nav-connection">
              <summary>
                <span className={`nav-dot ${syncError || (sync as { lastError?: string } | null)?.lastError ? "connection-warning" : ""}`} aria-hidden />
                <span className="nav-label">This computer</span>
                {(syncError || (sync as { lastError?: string } | null)?.lastError) && <span className="sr-only"> — sync needs attention</span>}
              </summary>
              <div className="nav-scope">
                <span>Detailed evidence stays on this computer.</span>
                <RouterLink to={paths.settings("sync")}>{sharingLabel(sync as never, !!syncError)}</RouterLink>
                <a href="https://quoli.cc/app/" target="_blank" rel="noreferrer">
                  Account &amp; team ↗
                </a>
              </div>
            </details>
          )}
    </nav>
  );
}
