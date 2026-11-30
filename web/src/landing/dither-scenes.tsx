import { useEffect, useState } from "react";
import { fillStyle } from "./dither/style.ts";

export function useDark() {
  const [dark, setDark] = useState(
    () => typeof document !== "undefined" && document.documentElement.dataset.mode === "dark",
  );
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setDark(root.dataset.mode === "dark");
    read();
    const obs = new MutationObserver(read);
    obs.observe(root, { attributes: true, attributeFilter: ["data-mode"] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

function DitherFill({
  variant = "gradient",
  color = "var(--brand)",
  edge = "bottom",
  className = "",
}: {
  variant?: "gradient" | "dotted" | "hatched" | "solid";
  color?: string;
  edge?: "top" | "bottom" | "left" | "right";
  className?: string;
}) {
  return (
    <div
      className={className}
      aria-hidden="true"
      style={{
        position: "absolute",
        inset: 0,
        ...fillStyle(variant, { color, edge, length: 18, from: 0.9, to: 0.08 }),
      }}
    />
  );
}

export function UsageDemo() {
  const bars = [38, 62, 45, 88, 54, 71, 49];
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  return (
    <div
      className="demo-panel"
      role="img"
      aria-label="Synthetic usage chart showing estimated daily spend and token mix"
    >
      <div className="demo-head">
        <strong>Estimated spend</strong>
        <span>Synthetic demo · not an invoice</span>
      </div>
      <div className="usage-bars">
        {bars.map((h, i) => (
          <div className="usage-bar-col" key={days[i]}>
            <div className="usage-bar-track">
              <div className="usage-bar-fill" style={{ height: `${h}%` }}>
                <DitherFill color="var(--brand)" edge="bottom" />
              </div>
            </div>
            <span>{days[i]}</span>
          </div>
        ))}
      </div>
      <div className="usage-stats">
        <div>
          <span>Input</span>
          <strong>1.8M</strong>
        </div>
        <div>
          <span>Output</span>
          <strong>420k</strong>
        </div>
        <div>
          <span>Cache</span>
          <strong>63%</strong>
        </div>
        <div>
          <span>Est. cost</span>
          <strong>$24.10</strong>
        </div>
      </div>
    </div>
  );
}

export function InsightsDemo() {
  const rows = [
    ["Possible loop", "same test failed 3x", "inspect"],
    ["Edit churn", "checkout.ts edited 5 times", "review"],
    ["Long search", "14 searches before edit", "context"],
  ];
  return (
    <div
      className="demo-panel"
      role="img"
      aria-label="Synthetic insights showing possible loop, edit churn and long search signals"
    >
      <div className="demo-head">
        <strong>Session signals</strong>
        <span>Synthetic demo · investigate, not verdict</span>
      </div>
      <div className="insight-rows">
        {rows.map(([k, v, tag]) => (
          <div className="insight-row" key={k}>
            <div className="insight-dot">
              <DitherFill color="var(--accent)" edge="left" variant="dotted" />
            </div>
            <div>
              <strong>{k}</strong>
              <span>{v}</span>
            </div>
            <em>{tag}</em>
          </div>
        ))}
      </div>
      <div className="insight-foot">
        Signals link to recorded steps. Unknown patterns can be missed.
      </div>
    </div>
  );
}

export function TeamDemo() {
  return (
    <div
      className="demo-panel team-demo"
      role="img"
      aria-label="Illustration: local detailed evidence stays on developer machines; opt-in summaries flow to team dashboard"
    >
      <div className="team-demo-grid">
        <div className="team-demo-local">
          <div className="team-demo-box">
            <DitherFill color="var(--brand)" edge="top" variant="hatched" />
            <strong>Developer machine</strong>
            <span>Prompts, code, commands, tool output</span>
            <em>stays local</em>
          </div>
          <div className="team-demo-box">
            <DitherFill color="var(--brand)" edge="top" variant="hatched" />
            <strong>Developer machine</strong>
            <span>Detailed session evidence</span>
            <em>stays local</em>
          </div>
        </div>
        <div className="team-demo-flow">
          <span>opt-in summaries only</span>
          <div className="flow-line" />
        </div>
        <div className="team-demo-shared">
          <div className="team-demo-box shared">
            <DitherFill color="var(--accent)" edge="bottom" />
            <strong>Team dashboard</strong>
            <span>Agent, model, repo, branch, activity, estimated spend</span>
            <em>no source code uploaded</em>
          </div>
        </div>
      </div>
    </div>
  );
}
