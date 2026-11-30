import type { Collision, CollisionSide } from "../../../shared/model.ts";
import { api, useData, useLiveEvents } from "../api.ts";
import { setFirstRunSkipped } from "../components/FirstRun.tsx";
import { LiveRow } from "../components/Live.tsx";
import { SessionName } from "../components/SessionName.tsx";
import { SpendChart } from "../components/SpendChart.tsx";
import { TraceLegend } from "../components/Trace.tsx";
import {
  AgentTag,
  EmptyState,
  ErrorState,
  LiveDot,
  Loading,
  PageHead,
  SessionRow,
  useNow,
} from "../components/ui.tsx";
import { ago, plural } from "../format.ts";
import { Link, paths } from "../router.ts";
import "./home-v2.css";

/** Home: review-first view of actionable agent work, live activity, and trends. */
export function DashboardPage() {
  const [overview, refresh, error] = useData("overview", api.overview);
  const [projects, refreshProjects] = useData("projects", api.projects);
  const [usage, refreshUsage] = useData("usage:14", () => api.usage(14));
  const [settings] = useData("settings", api.settings);
  useNow();
  useLiveEvents(() => {
    refresh();
    refreshProjects();
    refreshUsage();
  });

  if (!overview) {
    return (
      <div className="page">
        <PageHead title="Home" />
        {error ? <ErrorState message={error} retry={refresh} /> : <Loading />}
      </div>
    );
  }
  if (overview.counts.projects === 0)
    return (
      <div className="page">
        <PageHead title="Home" />
        <EmptyState title="No sessions yet">
          <p>
            Start your coding agent in a project Quoli records, and its sessions appear here as they
            happen.
          </p>
          <button type="button" className="btn" onClick={() => setFirstRunSkipped(false)}>
            Show the setup steps
          </button>
        </EmptyState>
      </div>
    );

  const { live, needsReview } = overview;
  const attention = new Set([
    ...live.map((s) => s.id),
    ...needsReview.map(({ session }) => session.id),
  ]);
  const recent = overview.recent.filter((s) => !attention.has(s.id));
  const budgets = settings?.settings;
  const reviewPreview = needsReview.slice(0, 6);
  const reviewOverflow = needsReview.length - reviewPreview.length;

  return (
    <div className="page wide">
      <PageHead title="Home">
        Review agent work that needs attention, see what is live, and track recent trends.
      </PageHead>
      {error && <ErrorState title="Showing the last data we had" message={error} retry={refresh} />}

      <section className="panel home-lead" aria-labelledby="home-review">
        <div className="home-lead__head">
          <h2 id="home-review">Work needing review</h2>
          <span className="sec-count">{needsReview.length}</span>
          <span
            className="faint"
            title="Derived from recorded events; never a claim that the work is correct"
          >
            Derived · last 7 days
          </span>
        </div>
        <p className="home-lead__sub">
          Completed agent sessions flagged by recorded signals (for example failed calls, broad
          edits, loops, missing usage, or long runs). Open changes to inspect the review lens for
          that session.
        </p>
        {needsReview.length === 0 ? (
          <EmptyState title="Nothing to review">
            <span>
              No session in the last 7 days flagged derived review reasons. New flags appear here
              when recorded signals meet review criteria.
            </span>
          </EmptyState>
        ) : (
          <>
            <ul className="home-review-list">
              {reviewPreview.map(({ session, reasons }) => {
                const project =
                  projects?.find((p) => p.id === session.projectId)?.name ?? "Unknown project";
                const when = session.live
                  ? "Live now"
                  : session.endedAt
                    ? ago(session.endedAt)
                    : ago(session.lastAt);
                return (
                  <li key={session.id} className="home-review-item">
                    <div className="home-review-main">
                      <Link
                        to={paths.board(session.projectId, session.id)}
                        className="home-review-title"
                        title={session.title}
                      >
                        <SessionName session={session} />
                      </Link>
                      <div className="home-review-meta">
                        <span title={session.root}>{project}</span>
                        <AgentTag session={session} />
                        {session.branch && (
                          <span className="mono" title={session.branch}>
                            {session.branch}
                          </span>
                        )}
                        <span>{when}</span>
                        <span>{plural(session.toolCount, "tool call")}</span>
                        {session.failures > 0 && (
                          <span className="fail">{session.failures} failed</span>
                        )}
                      </div>
                    </div>
                    <ul className="home-review-reasons" aria-label="Review reasons">
                      {reasons.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                    <div className="home-review-action">
                      <Link
                        className="btn"
                        to={paths.board(session.projectId, session.id, {
                          lens: "review",
                          selection: null,
                        })}
                      >
                        Open changes
                      </Link>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="home-review-foot">
              <span>
                Showing {reviewPreview.length} of {needsReview.length} session
                {needsReview.length === 1 ? "" : "s"} needing review (last 7 days).
              </span>
              {reviewOverflow > 0 && (
                <Link to={paths.sessions()} className="panel-link">
                  View all sessions
                </Link>
              )}
            </div>
          </>
        )}
      </section>

      <div className="home-columns">
        <div className="home-stack">
          <section className="panel home-live-compact" aria-labelledby="home-live">
            <div className="sec-head">
              <h2 id="home-live">Live now</h2>
              {live.length > 0 && <span className="sec-count">{live.length}</span>}
            </div>
            {live.length === 0 ? (
              <p className="panel-note">
                No sessions are reporting live activity. Open a recent session or start your coding
                agent in a recorded project.
              </p>
            ) : (
              <ul className="slist">
                {live.slice(0, 6).map((s) => (
                  <LiveRow key={s.id} s={s} projects={projects} />
                ))}
              </ul>
            )}
            {live.length > 6 && (
              <p className="panel-note">
                <Link to={paths.sessions()} className="panel-link">
                  View all sessions
                </Link>
              </p>
            )}
          </section>

          {overview.collisions.length > 0 && <CollisionsPanel collisions={overview.collisions} />}

          <section className="panel home-projects-compact" aria-labelledby="home-projects">
            <div className="sec-head">
              <h2 id="home-projects">Projects</h2>
              <Link to={paths.projects()} className="panel-link">
                Manage
              </Link>
            </div>
            {!projects ? (
              <Loading />
            ) : (
              <ul className="plist">
                {projects.slice(0, 6).map((p) => {
                  const liveHere = overview.live.some((s) => s.projectId === p.id);
                  return (
                    <li key={p.id}>
                      <LiveDot live={liveHere} />
                      <Link to={paths.board(p.id)} className="plist-name" title={p.root}>
                        {p.name}
                      </Link>
                      <span className="faint">{plural(p.sessions, "session")}</span>
                      <span className="faint">
                        {p.lastActivity ? ago(p.lastActivity) : "no events yet"}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
            {projects && projects.length > 6 && (
              <p className="panel-note">
                <Link to={paths.projects()} className="panel-link">
                  View all projects
                </Link>
              </p>
            )}
          </section>
        </div>

        <div className="home-stack">
          <section className="panel spend" aria-labelledby="home-trends">
            <div className="sec-head">
              <h2 id="home-trends">Spend trend (14 days)</h2>
              <span className="faint">estimated at list prices</span>
              <Link to={paths.usage()} className="panel-link">
                Usage details
              </Link>
            </div>
            {usage && usage.days.length > 0 ? (
              <>
                <SpendChart
                  days={usage.days}
                  budget={budgets?.budgetDailyUsd ?? null}
                  height={140}
                />
                <p className="home-trends-note">
                  Daily bars from recorded usage in the last 14 days. Missing prices or missing
                  usage mean those tokens are not counted in cost. Budgets are local guidance only.
                </p>
              </>
            ) : usage ? (
              <p className="panel-note">No usage recorded in the last 14 days.</p>
            ) : error && !overview ? null : (
              <Loading label="Loading spend trend…" lines={2} />
            )}
            {usage &&
              (overview.cost.week.unpriced.length > 0 ||
                overview.cost.weekSessions.noUsage > 0 ||
                overview.cost.weekSessions.unpriced > 0) && (
                <p className="panel-note">
                  {overview.cost.week.unpriced.length > 0 && (
                    <>
                      No price for {overview.cost.week.unpriced.join(", ")}; their tokens are not in
                      cost totals. <Link to={paths.settings("prices")}>Edit prices</Link>
                    </>
                  )}
                  {overview.cost.week.unpriced.length > 0 &&
                    (overview.cost.weekSessions.noUsage > 0 ||
                      overview.cost.weekSessions.unpriced > 0) && <br />}
                  {(overview.cost.weekSessions.noUsage > 0 ||
                    overview.cost.weekSessions.unpriced > 0) && (
                    <>
                      Last 7 days: {overview.cost.weekSessions.estimated} sessions estimated,{" "}
                      {overview.cost.weekSessions.unpriced} unpriced,{" "}
                      {overview.cost.weekSessions.noUsage} with no usage reported.
                    </>
                  )}
                </p>
              )}
          </section>

          <section className="panel" aria-labelledby="home-recent">
            <div className="home-recent-head">
              <h2 id="home-recent">Recent activity</h2>
              <Link to={paths.sessions()} className="panel-link">
                All sessions
              </Link>
            </div>
            {recent.length > 0 && <TraceLegend />}
            {recent.length === 0 ? (
              <EmptyState title="No other recent sessions">
                <span>
                  Live sessions and sessions needing review appear in their own sections above.
                </span>
              </EmptyState>
            ) : (
              <ul className="slist">
                {recent.slice(0, 6).map((s) => (
                  <SessionRow key={s.id} session={s} projects={projects} />
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function CollisionsPanel({ collisions }: { collisions: Collision[] }) {
  return (
    <section className="panel" aria-labelledby="home-collide">
      <div className="sec-head">
        <h2 id="home-collide">Agents on the same files</h2>
        <span className="sec-count">{collisions.length}</span>
        <span className="faint" title="Sessions in the same repository, worktrees included">
          Recorded overlap · inferred conflicts · last 24 hours
        </span>
      </div>
      <ul className="slist collisions">
        {collisions.map((c) => (
          <li key={`${c.a.sessionId}:${c.b.sessionId}`} className="collision">
            <p className="collision-pair">
              <CollisionLink c={c} side={c.a} />
              <span className="faint" aria-hidden="true">
                and
              </span>
              <CollisionLink c={c} side={c.b} />
            </p>
            <p className="collision-files">
              Both edited <FileList files={c.files} />
            </p>
            {c.conflicts && c.conflicts.length > 0 && (
              <p className="collision-conflict">
                Inferred merge conflict in <FileList files={c.conflicts} />{" "}
                <span className="faint">(from Git merge-tree)</span>
              </p>
            )}
            {c.conflicts && c.conflicts.length === 0 && (
              <p className="faint collision-note">
                Inferred: their committed work still merges cleanly.
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function CollisionLink({ c, side }: { c: Collision; side: CollisionSide }) {
  return (
    <Link
      to={paths.board(c.projectId, side.sessionId)}
      className="collision-side"
      title={side.title}
    >
      <LiveDot live={side.live} />
      <span>{AGENT_NAMES[side.agent]}</span>
      {side.branch && <code>{side.branch}</code>}
    </Link>
  );
}

function FileList({ files }: { files: string[] }) {
  const shown = files.slice(0, 3);
  return (
    <>
      {shown.map((f, i) => (
        <span key={f}>
          {i > 0 && (i === shown.length - 1 && files.length <= 3 ? " and " : ", ")}
          <code title={f}>{f.split("/").pop()}</code>
        </span>
      ))}
      {files.length > 3 && ` and ${plural(files.length - 3, "more file")}`}
    </>
  );
}
