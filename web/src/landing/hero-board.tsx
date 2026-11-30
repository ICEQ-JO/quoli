import { type PointerEvent, useEffect, useRef, useState } from "react";
import { DitherShader, useFrameLoop, usePrefersReducedMotion } from "./dither/index.ts";
import { useDark } from "./dither-scenes.tsx";

// One synthetic session. `cell` is the file (block) the step touched; `kind` indexes the palette.
const STEPS = [
  { cell: [1, 8], kind: 0, verb: "Prompt", detail: "“fix the checkout total”" },
  { cell: [3, 5], kind: 3, verb: "Search", detail: "latestOrder · 4 matches" },
  { cell: [2, 2], kind: 1, verb: "Read", detail: "src/orders.ts" },
  { cell: [6, 3], kind: 1, verb: "Read", detail: "src/checkout.ts" },
  { cell: [9, 1], kind: 5, verb: "Subagent", detail: "map the callers" },
  { cell: [6, 3], kind: 2, verb: "Edit", detail: "src/checkout.ts" },
  { cell: [8, 6], kind: 2, verb: "Edit", detail: "tests/checkout.test.ts" },
  { cell: [5, 8], kind: 4, verb: "Run", detail: "pnpm test · exit 0" },
] as const;
const END = STEPS.length - 0.001;
const HOLD = 3; // steps' worth of stillness before the replay starts again

// Order matters: STEPS.kind indexes the entries after the paper.
const PALETTE = [
  "transparent",
  "--brand",
  "--act-read",
  "--act-edit",
  "--act-search",
  "--act-run",
  "--act-agent",
] as const;
// STEPS.kind → paletteColor position (brand, read, edit, search, run, agent).
const KIND_SLOT = [0, 1, 2, 3, 4, 5];

const glslSteps = STEPS.map(
  (s, i) => `if (i == ${i}) return vec3(${s.cell[0]}.0, ${s.cell[1]}.0, ${KIND_SLOT[s.kind]}.0);`,
).join("\n  ");

// An isometric city of files, ray-cast per dither cell. Both field and colorField share trace().
const CITY = `
vec3 stepAt(int i) {
  ${glslSteps}
  return vec3(0.0);
}
const vec3 DIR = vec3(-0.6155, -0.6155, -0.4924);
const vec3 RIGHT = vec3(-0.7071, 0.7071, 0.0);
const vec3 UP = vec3(-0.3482, -0.3482, 0.8704);
const vec3 CENTER = vec3(5.5, 5.5, 0.6);
const float GRID = 11.0;

float zoom(vec2 res) { return min(res.x / 14.4, res.y / 10.0); }
vec2 screenOf(vec3 p) { return vec2(dot(p - CENTER, RIGHT), dot(p - CENTER, UP)); }

// x: height, y: palette slot of the latest touch (-1 untouched), z: how fresh
vec3 fileAt(vec2 c, float t) {
  float h = 0.18 + 1.25 * pow(hash21(c + 3.1), 2.0);
  // two waves crossing the repository, so the city never sits still
  h += 0.16 * sin(t * 1.5 - (c.x + c.y) * 0.75) + 0.1 * sin(t * 0.9 + (c.x - c.y) * 0.9);
  float slot = -1.0;
  float fresh = 0.0;
  for (int i = 0; i < ${STEPS.length}; i++) {
    vec3 s = stepAt(i);
    float age = q_progress - float(i);
    if (age > 0.0 && all(equal(s.xy, c))) {
      slot = s.z;
      float rise = smoothstep(0.0, 0.5, age);
      h = max(h, 1.1) + 0.8 * rise;
      fresh = exp(-max(age - 0.5, 0.0) * 0.9) * rise;
    }
  }
  vec2 d = screenOf(vec3(c + 0.5, 0.4)) - q_pointer;
  h += 0.9 * exp(-dot(d, d) * 0.7) * q_hover;
  return vec3(h, slot, fresh);
}

// returns x: tone, y: palette slot
vec2 trace(vec2 uv, vec2 res, float t) {
  vec2 sp = (uv - 0.5) * res / zoom(res);
  vec3 p0 = CENTER + RIGHT * sp.x + UP * sp.y;
  vec3 ro = p0 + DIR * ((3.4 - p0.z) / DIR.z);
  vec2 cell = floor(ro.xy);
  float tone = 0.0;
  float slot = 0.0;
  bool hit = false;
  for (int n = 0; n < 14; n++) {
    if (!hit && cell.x >= 0.0 && cell.y >= 0.0 && cell.x < GRID && cell.y < GRID) {
      vec3 f = fileAt(cell, t);
      vec3 lo = vec3(cell + 0.15, 0.0);
      vec3 hi = vec3(cell + 0.85, f.x);
      vec3 a = (lo - ro) / DIR;
      vec3 b = (hi - ro) / DIR;
      vec3 near = min(a, b);
      vec3 far = max(a, b);
      float tn = max(max(near.x, near.y), near.z);
      float tf = min(min(far.x, far.y), far.z);
      if (tn <= tf && tf > 0.0) {
        hit = true;
        vec3 at = ro + DIR * tn;
        float top = step(near.x, near.z) * step(near.y, near.z);
        float sideX = (1.0 - top) * step(near.y, near.x);
        // shade: dark mode lights the roof, light mode keeps it pale
        float roof = mix(0.06, 0.52, q_dark);
        float east = mix(0.56, 0.26, q_dark);
        float south = mix(0.26, 0.1, q_dark);
        tone = top > 0.5 ? roof : (sideX > 0.5 ? east : south);
        // lines of code on the walls
        if (top < 0.5) tone *= 0.55 + 0.45 * step(0.3, fract(at.z * 4.0));
        // crisp roof rim
        vec2 e = min(at.xy - lo.xy, hi.xy - at.xy);
        if (top > 0.5 && min(e.x, e.y) < 0.075) tone = mix(0.75, 0.85, q_dark);
        if (f.y >= 0.0) {
          slot = f.y;
          tone = top > 0.5 ? 1.0 : clamp(tone + 0.3 + 0.3 * f.z, 0.0, 1.0);
        }
      }
    }
    // next grid line the ray crosses
    vec2 edge = (cell - ro.xy) / DIR.xy;
    if (edge.x < edge.y) cell.x -= 1.0; else cell.y -= 1.0;
  }
  if (!hit) {
    // ground: a survey grid that dissolves away from the city
    vec3 g = ro + DIR * (-ro.z / DIR.z);
    vec2 line = abs(fract(g.xy) - 0.5);
    float fade = 1.0 - smoothstep(4.5, 9.5, length(g.xy - CENTER.xy));
    float ripple = pow(0.5 + 0.5 * sin(length(g.xy - CENTER.xy) * 1.4 - t * 2.2), 6.0);
    tone = (step(0.46, max(line.x, line.y)) * (0.2 + 0.4 * ripple) + 0.02) * fade;
    // the glow an edit leaves on the ground around it
    for (int i = 0; i < ${STEPS.length}; i++) {
      vec3 s = stepAt(i);
      if (q_progress > float(i) && s.z == 2.0) {
        float glow = exp(-dot(g.xy - s.xy - 0.5, g.xy - s.xy - 0.5) * 0.9) * 0.65;
        if (glow > tone) { tone = glow; slot = 2.0; }
      }
    }
  }
  // the agent: an arc from file to file, with a bright head
  for (int i = 1; i < ${STEPS.length}; i++) {
    float k = clamp((q_progress - float(i) + 1.0 - 0.35) / 0.65, 0.0, 1.0);
    if (k <= 0.0) continue;
    vec3 from = stepAt(i - 1);
    vec3 to = stepAt(i);
    vec2 a = screenOf(vec3(from.xy + 0.5, 2.1));
    vec2 b = screenOf(vec3(to.xy + 0.5, 2.1));
    vec2 m = (a + b) * 0.5 + vec2(0.0, 1.5);
    float age = q_progress - float(i);
    vec2 prev = a;
    for (int j = 1; j <= 10; j++) {
      float q = k * float(j) / 10.0;
      vec2 next = mix(mix(a, m, q), mix(m, b, q), q);
      vec2 ab = next - prev;
      float along = clamp(dot(sp - prev, ab) / max(dot(ab, ab), 0.0001), 0.0, 1.0);
      float dist = length(sp - prev - ab * along);
      float dash = step(0.35, fract(q * 9.0 - t * 0.8));
      if (dist < 0.075 && (dash > 0.5 || age < 0.2)) {
        tone = age < 1.0 ? 1.0 : 0.7;
        slot = to.z;
      }
      prev = next;
    }
    if (age < 0.0 || i == int(floor(q_progress))) {
      float d = length(sp - prev);
      float ring = smoothstep(0.09, 0.0, abs(d - 0.3 - 0.5 * fract(t * 0.9))) * (1.0 - fract(t * 0.9));
      float head = max(1.0 - smoothstep(0.12, 0.34, d), ring);
      if (head > 0.15) { tone = head; slot = to.z; }
    }
  }
  return vec2(tone, slot);
}
float field(vec2 uv, vec2 res, float t) { return trace(uv, res, t).x; }
`;

const CITY_COLOR = `
vec4 colorField(vec2 uv, vec2 res, float t) { return paletteColor(trace(uv, res, t).y / 5.0); }
`;

export function HeroBoard() {
  const dark = useDark();
  const reduced = usePrefersReducedMotion();
  const [clock, setClock] = useState(0.6);
  const [playing, setPlaying] = useState(true);
  const [pointer, setPointer] = useState<[number, number] | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useFrameLoop(
    (_, delta) => {
      if (delta > 0) setClock((c) => (c + delta * 0.8) % (STEPS.length + HOLD));
    },
    { enabled: playing && !reduced, fps: 24, target: root },
  );
  // Reduced motion shows the finished session; the step buttons still scrub it.
  useEffect(() => {
    if (reduced) setClock(END);
  }, [reduced]);

  const progress = Math.min(clock, END);
  const current = Math.floor(progress);
  const step = STEPS[current] ?? STEPS[0];

  const follow = (event: PointerEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const zoom = Math.min(box.width / 14.4, box.height / 10);
    setPointer([
      (event.clientX - box.left - box.width / 2) / zoom,
      (box.height / 2 - (event.clientY - box.top)) / zoom,
    ]);
  };

  return (
    <div className="hero-board" ref={root}>
      <div className="hero-city" onPointerMove={follow} onPointerLeave={() => setPointer(null)}>
        <DitherShader
          className="hero-city-dither"
          field={CITY}
          colorField={CITY_COLOR}
          palette={PALETTE}
          uniforms={{
            q_pointer: pointer ?? [0, 0],
            q_hover: pointer ? 1 : 0,
            q_progress: progress + 0.001,
            q_dark: dark ? 1 : 0,
          }}
          matrix="bayer4"
          cell={2}
          animate={playing}
          stillTime={2}
          role="img"
          aria-hidden={false}
          aria-label="Illustration of a repository as a city of files. A synthetic agent session moves between them, and edited files stay lit orange."
        />
      </div>
      <div className="replay">
        <p className="replay-now">
          <span className={`replay-key kind-${step.kind}`} />
          <strong>{step.verb}</strong>
          <code>{step.detail}</code>
        </p>
        <div className="replay-track">
          {!reduced && (
            <button type="button" className="replay-play" onClick={() => setPlaying(!playing)}>
              {playing ? "Pause" : "Play"}
            </button>
          )}
          {STEPS.map((s, i) => (
            <button
              type="button"
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed list
              key={i}
              className={`replay-step kind-${s.kind}${i <= current ? " is-done" : ""}`}
              aria-label={`Step ${i + 1}: ${s.verb} ${s.detail}`}
              aria-current={i === current ? "step" : undefined}
              onClick={() => {
                setPlaying(false);
                setClock(Math.min(i + 0.999, END));
              }}
            />
          ))}
        </div>
        <small>Synthetic session · each block is a file</small>
      </div>
    </div>
  );
}
