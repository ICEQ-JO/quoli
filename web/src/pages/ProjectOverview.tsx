import type {
  CodeMap,
  GitState,
  InfraMap,
  Project,
  SessionSummary,
} from "../../../shared/model.ts";
import { ErrorState, Loading, SessionRow } from "../components/ui.tsx";
import { ago, plural } from "../format.ts";
import { Link, paths } from "../router.ts";
import { HookBadge } from "./Projects.tsx";
import "./supporting-v2.css";

export function ProjectOverview({
  project,
  sessions,
  error,
  retry,
  code,
  git,
  infra,
  allSessions,
}: {
  project: Project;
  sessions: SessionSummary[] | null;
  error: string | null;
  retry: () => void;
  code: CodeMap | null;
  git: GitState | null;
  infra: InfraMap | null;
  allSessions: boolean;
}) {
  const view = (lens: "map" | "git" | "infra") =>
    paths.board(project.id, null, { lens, selection: null });
  const live = sessions?.filter((s) => s.live) ?? [];
  return (
    <div className="project-overview">
      <header className="project-brief-head">
        <div>
          <h1>{allSessions ? "Sessions" : project.name}</h1>
          <p>
            {allSessions
              ? `Agent work recorded in ${project.name}.`
              : "Review recent agent work or explore the repository."}
          </p>
        </div>
        <HookBadge project={project} />
      </header>
      {!allSessions && (
        <div className="project-facts">
          <span>{plural(project.sessions, "recorded session")}</span>
          <span>{plural(live.length, "live session")}</span>
          <span>
            {project.lastActivity
              ? `Last activity ${ago(project.lastActivity)}`
              : "No activity recorded yet"}
          </span>
        </div>
      )}
      <div className={`project-work ${allSessions ? "sessions-only" : ""}`}>
        <section aria-labelledby="project-recent-title">
          <div className="project-section-head">
            <h2 id="project-recent-title">{allSessions ? "Recorded sessions" : "Recent work"}</h2>
            {!allSessions && (
              <Link to={`${paths.board(project.id)}?view=sessions`}>All sessions</Link>
            )}
          </div>
          {error && <ErrorState message={error} retry={retry} />}
          {!sessions && !error && <Loading label="Loading sessions…" />}
          {sessions?.length === 0 && (
            <div className="project-empty">
              <h3>No sessions yet</h3>
              <p>Start a coding agent in this repository. Recorded sessions will appear here.</p>
              <Link className="btn" to={paths.projects()}>
                Manage recording
              </Link>
            </div>
          )}
          {sessions && (
            <ul className="slist">
              {(allSessions ? sessions : sessions.slice(0, 6)).map((session) => (
                <SessionRow key={session.id} session={session} projects={[project]} />
              ))}
            </ul>
          )}
          {allSessions && sessions && project.sessions > sessions.length && (
            <p className="faint">
              Showing the newest {sessions.length} of {project.sessions} recorded sessions.
            </p>
          )}
        </section>
        {!allSessions && (
          <aside className="project-explore" aria-label="Explore repository">
            <h2>Explore this project</h2>
            <Link to={view("map")}>
              <strong>Code</strong>
              <span>Find a file, route or table, then follow its connections.</span>
              <small>{code ? plural(code.files.length, "file") : "Source on this computer"}</small>
            </Link>
            <Link to={view("git")}>
              <strong>Git history</strong>
              <span>Inspect branches, commits and current changes.</span>
              <small>
                {git
                  ? `${plural(git.changed, "uncommitted file")} · ${plural(git.commits.length, "loaded commit")}`
                  : "Local repository history"}
              </small>
            </Link>
            <Link to={view("infra")}>
              <strong>Infrastructure</strong>
              <span>Read service configuration and dependencies.</span>
              <small>
                {infra
                  ? plural(infra.services.length, "detected service")
                  : "Declared in repository files"}
              </small>
            </Link>
            <Link className="project-manage" to={paths.projects()}>
              Manage project & recording
            </Link>
          </aside>
        )}
      </div>
    </div>
  );
}
