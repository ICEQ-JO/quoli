import { useEffect, useState } from "react";
import {
  AGENT_NAMES,
  type Collision,
  type CollisionSide,
  type SessionSummary,
} from "../../../shared/model.ts";
import { api, useData, useLiveEvents } from "../api.ts";
import { setFirstRunSkipped } from "../components/FirstRun.tsx";
import { LiveRow } from "../components/Live.tsx";
import { ReviewAcknowledgement } from "../components/ReviewAcknowledgement.tsx";
import { SessionName } from "../components/SessionName.tsx";
import { SpendChart } from "../components/SpendChart.tsx";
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
import { ago, compact, money, plural, tokenSum, usd } from "../format.ts";
import { isAcknowledged, useReviewVersion } from "../review-progress.ts";
import { Link, paths, useLocation } from "../router.ts";
import "./home-v2.css";

/** Home: review-first view of actionable agent work, live activity, and trends. */
export function DashboardPage() {
  useReviewVersion();
  const { search } = useLocation();
  const reviewView = new URLSearchParams(search).get("review");
  const [shown, setShown] = useState(25);
  const [notice, setNotice] = useState<SessionSummary | null>(null);
  useEffect(() => {
    if (notice) document.querySelector<HTMLButtonElement>("[data-review-notice] button")?.focus();
  }, [notice]);
  const [overview, refresh, error] = useData("overview", api.overview);
  const [projects, refreshProjects] = useData("projects", api.projects);
  const [usage, refreshUsage, usageError] = useData("usage:14", () => api.usage(14));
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
  if (overview.counts.projects === 0) {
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
  }

  const { live } = overview;
  const reviewed = overview.needsReview.filter(({ session }) => isAcknowledged(session));
  const needsReview = overview.needsReview.filter(({ session }) => !isAcknowledged(session));
  const queue = reviewView === "reviewed" ? reviewed : needsReview;
  const attention = new Set([
    ...live.map((s) => s.id),
    ...needsReview.map(({ session }) => session.id),
  ]);
  const recent = overview.recent.filter((s) => !attention.has(s.id));
  const budgets = settings?.settings;
  const reviewPreview = queue.slice(0, reviewView ? shown : 4);

  return (
    <div className="page wide home-page">
      <PageHead title="Home">Completed work, live activity and capture health.</PageHead>
      {error && <ErrorState title="Showing the last data we had" message={error} retry={refresh} />}

      <div className="home-main-grid">
        <section className="panel home-lead" aria-labelledby="home-review">
          <div className="home-lead__head">
            <div className="home-lead__title">
              <h2 id="home-review">
                {reviewView === "reviewed" ? "Reviewed by you" : "Work needing review"}
              </h2>
              <span className="home-count">{queue.length}</span>
            </div>
            <p className="home-lead__meta">Derived from recorded signals · last 7 days</p>
          </div>
          <nav className="home-review-views" aria-label="Personal review queue">
            <Link
              to="/?review=pending"
              aria-current={reviewView !== "reviewed" ? "page" : undefined}
            >
              Pending ({needsReview.length})
            </Link>
            <Link
              to="/?review=reviewed"
              aria-current={reviewView === "reviewed" ? "page" : undefined}
            >
              Reviewed by you ({reviewed.length})
            </Link>
          </nav>
          <p className="home-lead__sub">
            Derived signals guide inspection, not correctness. Personal progress stays in this
            browser; new recorded events or usage reopen reviewed work.
          </p>
          {notice &&
            overview.needsReview.some(
              ({ session }) =>
                session.id === notice.id && session.evidenceKey === notice.evidenceKey,
            ) &&
            isAcknowledged(notice) && (
              <div className="home-review-notice" data-review-notice role="status">
                <span>Session reviewed for now.</span>
                <ReviewAcknowledgement
                  session={notice}
                  onChange={() => {
                    setNotice(null);
                    document
                      .querySelector<HTMLAnchorElement>(".home-review-views a[aria-current]")
                      ?.focus();
                  }}
                />
              </div>
            )}

          {queue.length === 0 ? (
            <EmptyState
              title={reviewView === "reviewed" ? "No personal reviews yet" : "Nothing pending"}
            >
              <span>
                {reviewView === "reviewed"
                  ? "Use Reviewed for now after inspecting a session."
                  : "No unacknowledged session in the last 7 days meets review criteria."}
              </span>
            </EmptyState>
          ) : (
            <>
              <ul className="home-review-list">
                {reviewPreview.map(({ session, reasons, hasEdits }) => {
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
                            <span className="fail">{plural(session.failures, "failed call")}</span>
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
                          className="btn home-review-cta"
                          to={paths.board(session.projectId, session.id, {
                            lens: hasEdits ? "review" : "summary",
                            selection: null,
                          })}
                        >
                          {hasEdits ? "Open changes" : "Inspect session"}
                        </Link>
                        <ReviewAcknowledgement
                          session={session}
                          onChange={(done) => {
                            setNotice(done ? session : null);
                            if (!done)
                              document
                                .querySelector<HTMLAnchorElement>(
                                  ".home-review-views a[aria-current]",
                                )
                                ?.focus();
                          }}
                        />
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="home-review-foot">
                <span>
                  Showing {reviewPreview.length} of {queue.length}
                </span>
                {!reviewView && (
                  <Link to="/?review=pending" className="panel-link">
                    View full review queue
                  </Link>
                )}
                {reviewView && reviewPreview.length < queue.length && (
                  <button type="button" className="btn" onClick={() => setShown(shown + 25)}>
                    Show next {Math.min(25, queue.length - shown)}
                  </button>
                )}
              </div>
            </>
          )}
          {(overview.captureHealth?.length ?? 0) > 0 && (
            <details className="home-health">
              <summary>Capture &amp; pricing attention ({overview.captureHealth.length})</summary>
              <p className="faint">
                Missing usage and prices affect coverage, not whether code changed.
              </p>
              <ul className="home-review-list">
                {overview.captureHealth.map(({ session, reasons }) => (
                  <li key={session.id} className="home-health-item">
                    <Link to={paths.board(session.projectId, session.id)}>
                      <SessionName session={session} />
                    </Link>
                    <span className="faint">{reasons.join(" · ")}</span>
                    {reasons.some((r) => r.includes("prices")) && (
                      <Link to={paths.settings("prices")}>Inspect prices</Link>
                    )}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>

        <div className="home-stack">
          <section className="panel spend" aria-labelledby="home-trends">
            <div className="sec-head">
              <h2 id="home-trends">Spend trend</h2>
              <span className="faint">14 days · estimated list prices</span>
              <Link to={paths.usage()} className="panel-link">
                Analytics
              </Link>
            </div>
            {usageError ? (
              <ErrorState message={usageError} retry={refreshUsage} />
            ) : usage && usage.days.length > 0 ? (
              <>
                <SpendChart
                  days={usage.days}
                  budget={budgets?.budgetDailyUsd ?? null}
                  height={132}
                />
                <p className="home-trends-note">
                  Recorded usage only. Missing prices or missing usage are not counted as $0 spend.
                </p>
              </>
            ) : usage ? (
              <p className="panel-note">No usage recorded in the last 14 days.</p>
            ) : (
              <Loading label="Loading spend trend…" lines={2} />
            )}
            {usage &&
              (overview.cost.week.unpriced.length > 0 ||
                overview.cost.weekSessions.noUsage > 0 ||
                overview.cost.weekSessions.unpriced > 0) && (
                <p className="panel-note home-cost-provenance">
                  {overview.cost.week.unpriced.length > 0 && (
                    <>
                      No price for {overview.cost.week.unpriced.join(", ")}; tokens excluded from
                      cost totals. <Link to={paths.settings("prices")}>Edit prices</Link>
                    </>
                  )}
                  {overview.cost.week.unpriced.length > 0 &&
                    (overview.cost.weekSessions.noUsage > 0 ||
                      overview.cost.weekSessions.unpriced > 0) && <br />}
                  {(overview.cost.weekSessions.noUsage > 0 ||
                    overview.cost.weekSessions.unpriced > 0) && (
                    <>
                      Last 7 days: {overview.cost.weekSessions.estimated} estimated,{" "}
                      {overview.cost.weekSessions.unpriced} unpriced,{" "}
                      {overview.cost.weekSessions.noUsage} with no usage reported.
                    </>
                  )}
                </p>
              )}
          </section>

          <section className="panel home-costs-panel" aria-labelledby="home-costs">
            <div className="sec-head">
              <h2 id="home-costs">Estimated spend</h2>
              <span className="faint">recorded usage</span>
            </div>
            <dl className="home-costs">
              <div className="home-cost-row">
                <dt>Today</dt>
                <dd>
                  <span className="num">{money(overview.cost.today, overview.tokens.today)}</span>
                  <span className="faint">{compact(tokenSum(overview.tokens.today))} tokens</span>
                </dd>
              </div>
              <div className="home-cost-row">
                <dt>Last 7 days</dt>
                <dd>
                  <span className="num">{money(overview.cost.week, overview.tokens.week)}</span>
                  <span className="faint">{compact(tokenSum(overview.tokens.week))} tokens</span>
                </dd>
              </div>
              <div className="home-cost-row">
                <dt>This month</dt>
                <dd>
                  <span className="num">
                    {usage ? usd(usage.spend.month) : usageError ? "Unavailable" : "…"}
                  </span>
                </dd>
              </div>
            </dl>
            {(budgets?.budgetDailyUsd || budgets?.budgetMonthlyUsd) && (
              <p className="home-trends-note">
                Budgets: {budgets?.budgetDailyUsd ? `daily ${usd(budgets.budgetDailyUsd)}` : null}
                {budgets?.budgetDailyUsd && budgets?.budgetMonthlyUsd ? " · " : ""}
                {budgets?.budgetMonthlyUsd ? `monthly ${usd(budgets.budgetMonthlyUsd)}` : null}.
                Local guidance only. <Link to={paths.settings()}>Manage budgets</Link>
              </p>
            )}
          </section>

          <section className="panel home-live-compact" aria-labelledby="home-live">
            <div className="sec-head">
              <h2 id="home-live">Live now</h2>
              {live.length > 0 && <span className="sec-count">{live.length}</span>}
              <Link to={paths.sessions()} className="panel-link">
                Sessions
              </Link>
            </div>
            {live.length === 0 ? (
              <p className="panel-note">No sessions reporting live activity.</p>
            ) : (
              <ul className="slist">
                {live.slice(0, 4).map((s) => (
                  <LiveRow key={s.id} s={s} projects={projects} />
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      <div className="home-stack">
        <section className="panel" aria-labelledby="home-recent">
          <div className="home-recent-head">
            <h2 id="home-recent">Recent activity</h2>
            <Link to={paths.sessions()} className="panel-link">
              All sessions
            </Link>
          </div>
          {recent.length === 0 ? (
            <EmptyState title="No other recent sessions">
              <span>Live sessions and sessions needing review appear above.</span>
            </EmptyState>
          ) : (
            <ul className="slist">
              {recent.slice(0, 4).map((s) => (
                <SessionRow key={s.id} session={s} projects={projects} />
              ))}
            </ul>
          )}
        </section>

        {overview.collisions.length > 0 && <CollisionsPanel collisions={overview.collisions} />}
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
