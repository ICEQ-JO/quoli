import { type ReactNode, useState } from "react";
import type { SessionDetail, SessionReview } from "../../../shared/model.ts";
import { ago, costKind, duration, money } from "../format.ts";
import { Link } from "../router.ts";
import { RenameSession, SessionName } from "./SessionName.tsx";
import { AgentTag, useNow } from "./ui.tsx";
import "./session-v2.css";

/** Compact session identity: what this session is, with secondary metadata on demand. */
export function SessionHeader({
  session,
  projectName,
  summaryHref,
  review,
  reviewHref,
}: {
  session: SessionDetail;
  projectName: string;
  /** The Summary URL for this session; its cost section is scrolled into view. */
  summaryHref: string;
  /** The session's changed files, the count Summary and Review show too; null while loading. */
  review: SessionReview | null;
  reviewHref: string;
}) {
  useNow();
  const [renaming, setRenaming] = useState(false);
  const unpriced = session.cost.unpriced;
  const when = new Date(session.startedAt).toLocaleString();
  const cost = costKind(session.cost, session.tokens);
  const meta: { key: string; node: ReactNode; title?: string }[] = [
    { key: "project", node: projectName, title: "Project" },
    { key: "agent", node: <AgentTag session={session} always /> },
  ];
  if (session.branch)
    meta.push({ key: "branch", node: session.branch, title: `Branch ${session.branch}` });
  meta.push({
    key: "when",
    node: `${ago(session.startedAt)} · ${duration(session.startedAt, session.endedAt ?? (session.live ? null : session.lastAt))}`,
    title: when,
  });
  meta.push({
    key: "calls",
    node: (
      <>
        {session.toolCount} {session.toolCount === 1 ? "call" : "calls"}
        {session.failures > 0 && <span className="fail"> · {session.failures} failed</span>}
      </>
    ),
  });
  if (review)
    meta.push({
      key: "files",
      node: (
        <Link
          to={reviewHref}
          title={
            review.source === "git"
              ? "Files that differ from where the session began, per Git. Open Changes"
              : "Files from the agent's recorded edits. Open Changes"
          }
        >
          {review.files.length} {review.files.length === 1 ? "file" : "files"} changed
        </Link>
      ),
    });
  if (session.models.length > 0)
    meta.push({
      key: "models",
      node: session.models.join(", "),
      title: session.models.join(", "),
    });

  return (
    <section className="session-head sv2-head" aria-label="Selected session">
      <div className="sh-row sv2-head-row">
        <span className={`sh-status ${session.live ? "live" : ""}`}>
          <i aria-hidden />
          {session.live ? "Live" : "Ended"}
        </span>
        <h1 title={session.title}>
          <SessionName session={session} />
        </h1>
        <button type="button" className="btn rename-session" onClick={() => setRenaming(true)}>
          Rename
        </button>
        {renaming && <RenameSession session={session} close={() => setRenaming(false)} />}
        <Link
          to={summaryHref}
          className="sh-cost"
          title={
            cost === "estimated"
              ? "Estimate from list prices. Open the cost breakdown."
              : cost === "no-usage"
                ? "No token usage reported for this session."
                : cost === "unpriced"
                  ? `Usage reported but no list price for: ${session.cost.unpriced.join(", ") || "this model"}. Open the cost breakdown.`
                  : "Cost unavailable. Open the cost breakdown."
          }
          onClick={() =>
            setTimeout(
              () => document.getElementById("sum-cost")?.scrollIntoView({ block: "start" }),
              50,
            )
          }
        >
          {cost === "estimated" ? (
            <>
              <b>{money(session.cost, session.tokens)}</b> est.
            </>
          ) : (
            <span className="faint">{money(session.cost, session.tokens)}</span>
          )}
        </Link>
      </div>
      <p className="sh-meta sv2-head-meta">
        {meta.map((m, i) => (
          <span
            key={m.key}
            className={`sh-meta-${m.key} ${m.key === "branch" || m.key === "models" ? "mono" : ""}`}
            title={m.title}
          >
            {i > 0 && (
              <span className="sv2-dot" aria-hidden>
                ·
              </span>
            )}
            {m.node}
          </span>
        ))}
      </p>
      <details className="sv2-session-details">
        <summary>Session details</summary>
        <p>
          {session.branch ? `Recorded branch: ${session.branch}. ` : "No branch recorded. "}
          {session.models.length ? `Models: ${session.models.join(", ")}` : "No model recorded."}
        </p>
      </details>
      {unpriced.length > 0 && (
        <span
          className="sh-warn sv2-head-warn"
          title={`No price for: ${unpriced.join(", ")}. Their tokens are not in the estimate.`}
        >
          ⚠ unpriced: {unpriced.join(", ")}
        </span>
      )}
    </section>
  );
}
