import { AGENT_KINDS } from "../../../shared/model.ts";
import { Link, navigate, useLocation } from "../router.ts";

export type AnalysisView = "spend" | "trends";

export function useAnalysis() {
  const { pathname, search } = useLocation();
  const q = new URLSearchParams(search);
  const days = [7, 30, 90].includes(Number(q.get("days"))) ? Number(q.get("days")) : 30;
  const agent = AGENT_KINDS.find((a) => a === q.get("agent")) ?? "";
  const project = q.get("project") ?? "";
  const model = q.get("model") ?? "";
  const view: AnalysisView = q.get("view") === "trends" ? "trends" : "spend";
  const set = (key: string, value: string | number) => {
    if (value) q.set(key, String(value));
    else q.delete(key);
    navigate(`${pathname}${q.size ? `?${q}` : ""}`);
  };
  return { days, agent, project, model, view, set } as const;
}

export function analysisHref(view: AnalysisView, search: string) {
  const q = new URLSearchParams(search);
  if (view === "trends") q.set("view", "trends");
  else q.delete("view");
  return `/usage${q.size ? `?${q}` : ""}`;
}

/** /insights bookmarks redirect here, keeping filters and marking the trends view. */
export function insightsRedirect(search: string) {
  const q = new URLSearchParams(search);
  q.set("view", "trends");
  return `/usage?${q}`;
}

export function AnalysisNav() {
  const { search } = useLocation();
  const { model, view } = useAnalysis();
  return (
    <>
      <nav className="analysis-nav" aria-label="Analysis views">
        <Link
          to={analysisHref("spend", search)}
          aria-current={view === "spend" ? "page" : undefined}
        >
          Spend &amp; tokens
        </Link>
        <Link
          to={analysisHref("trends", search)}
          aria-current={view === "trends" ? "page" : undefined}
        >
          Session trends
        </Link>
      </nav>
      {model && (
        <p className="faint">
          Model filter: Spend &amp; tokens counts matching token/usage rows; Session trends includes
          sessions that used the model, while session totals can include other models.
        </p>
      )}
    </>
  );
}
