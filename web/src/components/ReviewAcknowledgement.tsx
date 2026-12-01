import { useId, useState } from "react";
import type { SessionSummary } from "../../../shared/model.ts";
import { acknowledge, isAcknowledged, useReviewVersion } from "../review-progress.ts";
import "./ReviewAcknowledgement.css";

export function ReviewAcknowledgement({
  session,
  onChange,
}: {
  session: SessionSummary;
  onChange?: (done: boolean) => void;
}) {
  useReviewVersion();
  const description = useId();
  const [error, setError] = useState<string | null>(null);
  const done = isAcknowledged(session);
  if (session.live || !session.evidenceKey) return null;
  return (
    <div className="review-ack">
      <button
        type="button"
        className="btn"
        aria-describedby={description}
        onClick={() => {
          try {
            acknowledge(session, !done);
            setError(null);
            onChange?.(!done);
          } catch {
            setError(
              "Could not save personal progress in this browser. Try allowing local storage.",
            );
          }
        }}
      >
        {done ? "Undo personal review" : "Reviewed for now"}
      </button>
      <span className="faint" id={description}>
        {done
          ? "Reviewed by you. New recorded evidence reopens it."
          : "This browser only · not approval"}
      </span>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
