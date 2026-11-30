import { useEffect, useState } from "react";
import { DitherShader } from "./dither/index.ts";
import { fillStyle } from "./dither/style.ts";

const SKY = ["#101c28", "#172d43", "#315f85", "#a9d8f2"] as const;
const SKY_LIGHT = ["#f2f6f5", "#e0edf0", "#a9d8f2", "#315f85"] as const;

function useDark() {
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

const HERO_FIELD = `
float hero(vec2 uv, vec2 res, float t) {
  float aspect = res.x / res.y;
  vec2 p = vec2(uv.x * aspect, uv.y);
  vec2 c = (uv - 0.5) * vec2(aspect, 1.0);
  float sky = smoothstep(0.0, 1.0, uv.y) * 0.22;
  float ridge = 0.18 + 0.08 * sin(p.x * 1.7 + 0.2) + 0.04 * sin(p.x * 4.2 - 0.4);
  float hills = 1.0 - smoothstep(ridge - 0.01, ridge + 0.08, uv.y);
  float glow = exp(-dot(c - vec2(0.18, 0.12), c - vec2(0.18, 0.12)) * 3.5) * 0.55;
  float pulse = exp(-dot(c - vec2(-0.22, -0.05), c - vec2(-0.22, -0.05)) * 6.0) * (0.25 + 0.08 * sin(t * 0.8));
  float flow = 0.5 + 0.5 * snoise(vec2(p.x * 1.4 - t * 0.03, p.y * 1.8 + t * 0.02));
  float band = smoothstep(0.52, 0.56, flow) * smoothstep(0.72, 0.62, flow);
  float trace = band * smoothstep(0.15, 0.45, uv.y) * smoothstep(0.95, 0.65, uv.y) * 0.35;
  return clamp(sky + hills * 0.18 + glow + pulse + trace, 0.0, 1.0);
}
float field(vec2 uv, vec2 res, float t) { return hero(uv, res, t); }
`;

export function HeroDither() {
  const dark = useDark();
  const palette = dark ? SKY : SKY_LIGHT;
  return (
    <DitherShader
      className="hero-dither"
      field={HERO_FIELD}
      palette={palette}
      matrix="blue-noise"
      levels={24}
      speed={0.7}
      stillTime={2.4}
      aria-hidden="true"
    />
  );
}

const LENS_FIELD = `
float lens(vec2 uv, vec2 res, float t, float seed) {
  float aspect = res.x / res.y;
  vec2 p = vec2(uv.x * aspect, uv.y);
  vec2 c = (uv - 0.5) * vec2(aspect, 1.0);
  float n = fbm(p * 2.2 + vec2(seed, t * 0.03));
  float glow = exp(-dot(c, c) * (4.0 + seed)) * 0.7;
  float scan = smoothstep(0.48, 0.5, fract(uv.y * 18.0 - t * 0.08 + seed)) * 0.08;
  return clamp(n * 0.35 + glow + scan, 0.0, 1.0);
}
`;

function lensField(seed: number) {
  return `float field(vec2 uv, vec2 res, float t) { ${LENS_FIELD} return lens(uv, res, t, ${seed.toFixed(1)}); }`;
}

export function LensDither({ kind }: { kind: "agents" | "code" | "git" | "infra" }) {
  const dark = useDark();
  const seed = { agents: 0.7, code: 1.9, git: 3.1, infra: 4.4 }[kind];
  const ink = {
    agents: dark ? "#c7a8ff" : "#315f85",
    code: dark ? "#a9d8f2" : "#315f85",
    git: dark ? "#7dd3fc" : "#2a6a8a",
    infra: dark ? "#93c5fd" : "#3b6ea8",
  }[kind];
  const paper = dark ? "#101c28" : "#f2f6f5";
  return (
    <DitherShader
      className="lens-dither"
      field={lensField(seed)}
      palette={[paper, ink]}
      matrix="bayer4"
      levels={18}
      speed={0.6}
      stillTime={1.5 + seed}
      aria-hidden="true"
    />
  );
}

export function TraceLines() {
  return (
    <svg className="trace-lines" viewBox="0 0 1200 320" fill="none" aria-hidden="true">
      <path
        d="M40 250 C220 250, 220 90, 360 90 S520 220, 640 220 S820 70, 960 70 S1080 150, 1160 150"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="2"
      />
      <path
        d="M40 250 C220 250, 220 90, 360 90 S520 220, 640 220 S820 70, 960 70 S1080 150, 1160 150"
        stroke="currentColor"
        strokeOpacity="0.55"
        strokeWidth="2"
        strokeDasharray="8 14"
      >
        <animate
          attributeName="stroke-dashoffset"
          from="0"
          to="-44"
          dur="2.8s"
          repeatCount="indefinite"
        />
      </path>
      {[
        [40, 250, "Prompt"],
        [360, 90, "Agent"],
        [640, 220, "Code/Git"],
        [960, 70, "Infra"],
        [1160, 150, "Review"],
      ].map(([x, y, label]) => (
        <g key={String(label)} transform={`translate(${x} ${y})`}>
          <circle
            r="7"
            fill="currentColor"
            fillOpacity="0.12"
            stroke="currentColor"
            strokeOpacity="0.5"
          />
          <circle r="2.5" fill="currentColor" />
          <text
            x="0"
            y="-16"
            textAnchor="middle"
            fontSize="14"
            fill="currentColor"
            fillOpacity="0.72"
          >
            {label}
          </text>
        </g>
      ))}
    </svg>
  );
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

export function LensMini({ kind }: { kind: "agents" | "code" | "git" | "infra" }) {
  if (kind === "agents") {
    return (
      <div className="mini-demo mini-agents">
        {[
          ["Read", "src/checkout.ts", "dot-read"],
          ["Edit", "src/checkout.ts", "dot-edit"],
          ["Run", "pnpm test · exit 0", "dot-run"],
          ["Review", "edit after test · derived", "dot-warn"],
        ].map(([k, v, c]) => (
          <div className="mini-row" key={k}>
            <span className={`dot ${c}`} />
            <strong>{k}</strong>
            <span>{v}</span>
          </div>
        ))}
      </div>
    );
  }
  if (kind === "code") {
    return (
      <div className="mini-demo mini-code">
        <div className="mini-file">
          <span className="dot dot-edit" />
          src/checkout.ts <em>edited</em>
        </div>
        <pre className="mini-diff">
          <span className="diff-remove">- return checkout(customer)</span>
          {"\n"}
          <span className="diff-add">+ const order = await latestOrder(customer)</span>
          {"\n"}
          <span className="diff-add">+ return checkout(customer, order)</span>
        </pre>
      </div>
    );
  }
  if (kind === "git") {
    return (
      <div className="mini-demo mini-git">
        {(
          [
            ["main", "f3a1c2d", "release prep"],
            ["feat/orders", "8b2e1aa", "add order lookup", true],
            ["working tree", "2 files", "uncommitted", false, true],
          ] as Array<[string, string, string, boolean?, boolean?]>
        ).map(([branch, ref, msg, active, warn]) => (
          <div className={`mini-row ${active ? "active" : ""}`} key={String(branch)}>
            <span className={`dot ${warn ? "dot-edit" : "dot-run"}`} />
            <strong>{branch}</strong>
            <span>
              {ref} · {msg}
            </span>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="mini-demo mini-infra">
      {[
        ["web", "Next.js · declared"],
        ["api", "Node service · declared"],
        ["db", "Postgres · declared"],
        ["docker", "local metrics · available"],
      ].map(([name, meta]) => (
        <div className="mini-row" key={String(name)}>
          <span className="dot dot-read" />
          <strong>{name}</strong>
          <span>{meta}</span>
        </div>
      ))}
      <div className="mini-infra-note">Hosted providers: not connected (roadmap)</div>
    </div>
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
