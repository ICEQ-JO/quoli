import { DitherShader } from "./dither/index.ts";
import { fillStyle } from "./dither/style.ts";

// Order matters: a field's slot picks the entry after the paper (0 brand … 5 agent).
const PALETTE = [
  "--paper",
  "--brand",
  "--act-read",
  "--act-edit",
  "--act-search",
  "--act-run",
  "--act-agent",
] as const;

// Each source defines `vec2 art(vec2 uv, vec2 res, float t)` returning tone and slot.
const FIELDS = {
  // five stations joined by one thread, a signal travelling round them
  thread: `
vec2 node(int i) {
  float a = float(i) * 1.2566 + 0.3;
  return vec2(cos(a) * 1.25, sin(a) * 0.8);
}
vec2 art(vec2 uv, vec2 res, float t) {
  vec2 p = (uv - 0.5) * res / min(res.x / 3.2, res.y / 2.5);
  float tone = 0.12 * exp(-dot(p, p) * 0.7);
  float slot = 0.0;
  for (int i = 0; i < 5; i++) {
    vec2 a = node(i);
    vec2 b = node(i == 4 ? 0 : i + 1);
    vec2 ab = b - a;
    float k = clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0);
    float line = 1.0 - smoothstep(0.012, 0.03, length(p - a - ab * k));
    tone = max(tone, line * 0.6);
    float head = fract(t * 0.22) * 5.0 - float(i);
    if (head > 0.0 && head < 1.0) {
      float d = length(p - a - ab * head);
      if (d < 0.12) { tone = 1.0; slot = 2.0; }
    }
    float d = length(p - a);
    float ring = 1.0 - smoothstep(0.015, 0.04, abs(d - 0.2 - 0.05 * sin(t * 1.4 + float(i))));
    if (max(ring, 1.0 - smoothstep(0.09, 0.12, d)) > 0.3) {
      tone = 1.0;
      slot = float(i == 0 ? 0 : i);
    }
  }
  return vec2(tone, slot);
}`,
  // a staircase of work: shipped steps solid, the next one filling, planned ones outlined
  steps: `
vec2 art(vec2 uv, vec2 res, float t) {
  float x = uv.x * 6.0;
  float i = floor(x);
  float f = fract(x);
  float h = 0.18 + i * 0.13;
  float inside = step(0.08, f) * step(f, 0.88) * step(uv.y, h) * step(0.04, uv.y);
  vec2 px = vec2(f * res.x / 6.0, (h - uv.y) * res.y);
  float rim = step(min(min(px.x - 0.08 * res.x / 6.0, 0.88 * res.x / 6.0 - px.x), px.y), 2.0);
  float body = 0.5 + 0.4 * uv.y / h;
  if (i < 2.0) return vec2(inside * body, 0.0);
  if (i < 3.0) {
    float level = h * (0.35 + 0.65 * fract(t * 0.18));
    return vec2(inside * max(rim, step(uv.y, level) * 0.9), 2.0);
  }
  float shimmer = 0.1 + 0.12 * step(0.8, fract((uv.x + uv.y) * 5.0 - t * 0.35));
  return vec2(inside * max(rim * 0.8, shimmer), 0.0);
}`,
  // evidence stays inside the machine; only a small summary leaves, through one gate
  vault: `
vec2 art(vec2 uv, vec2 res, float t) {
  float z = min(res.x / 3.4, res.y / 2.2);
  vec2 p = (uv - 0.5) * res / z;
  vec2 box = abs(p - vec2(-0.45, 0.0)) - vec2(0.95, 0.8);
  float d = max(box.x, box.y);
  float gate = step(abs(p.y), 0.14) * step(0.3, p.x);
  float wall = (1.0 - smoothstep(0.02, 0.05, abs(d))) * (1.0 - gate);
  float tone = wall;
  float slot = 0.0;
  if (d < -0.1) {
    tone = 0.08;
    for (int i = 0; i < 9; i++) {
      float s = float(i);
      vec2 q = vec2(-0.45, 0.0) + vec2(0.75 * sin(t * (0.3 + 0.05 * s) + s * 2.1),
                                       0.6 * cos(t * (0.4 + 0.03 * s) + s * 1.3));
      vec2 e = abs(p - q);
      if (max(e.x, e.y) < 0.09) { tone = 0.9; slot = mod(s, 5.0) + 1.0; }
    }
  }
  float go = fract(t * 0.2);
  vec2 out_ = abs(p - vec2(0.45 + go * 1.15, 0.0));
  if (max(out_.x, out_.y) < 0.07) { tone = 1.0; slot = 4.0; }
  if (p.x > 0.55 && abs(p.y) < 0.02) tone = max(tone, step(0.5, fract(p.x * 7.0 - t)) * 0.6);
  return vec2(tone, slot);
}`,
  // code you can read: lines typing themselves out and scrolling by
  source: `
vec2 art(vec2 uv, vec2 res, float t) {
  float y = (1.0 - uv.y) * res.y / 9.0 + t * 0.8;
  float row = floor(y);
  float indent = 0.08 + 0.07 * floor(hash21(vec2(row, 1.0)) * 3.0);
  float len = indent + 0.2 + 0.55 * hash21(vec2(row, 5.0));
  float word = step(0.18, fract(uv.x * 14.0 + hash21(vec2(row, 9.0)) * 3.0));
  float on = step(indent, uv.x) * step(uv.x, len) * word * step(fract(y), 0.5);
  float pick = hash21(vec2(row, 3.0));
  float slot = pick > 0.86 ? 2.0 : (pick > 0.74 ? 4.0 : 0.0);
  float fade = smoothstep(0.0, 0.25, uv.y) * smoothstep(1.0, 0.75, uv.y);
  return vec2(on * (0.35 + 0.65 * fade), slot);
}`,
  // a slow horizon of signal behind the closing band
  tide: `
vec2 art(vec2 uv, vec2 res, float t) {
  float x = uv.x * res.x / 160.0;
  float tone = 0.0;
  float slot = 0.0;
  for (int i = 0; i < 4; i++) {
    float s = float(i);
    float y = 0.62 - s * 0.13 + 0.09 * sin(x * (1.3 + s * 0.35) + t * (0.5 + s * 0.12) + s * 2.0);
    if (uv.y < y) {
      tone = 0.1 + s * 0.09 + 0.55 * smoothstep(0.035, 0.0, y - uv.y);
      slot = y - uv.y < 0.02 && i == 2 ? 2.0 : 0.0;
    }
  }
  return vec2(tone, slot);
}`,
} as const;

export type ArtKind = keyof typeof FIELDS;

export function PageArt({ kind, className = "" }: { kind: ArtKind; className?: string }) {
  return (
    <DitherShader
      className={`page-art ${className}`.trim()}
      field={`${FIELDS[kind]}
float field(vec2 uv, vec2 res, float t) { return art(uv, res, t).x; }`}
      colorField={`
vec4 colorField(vec2 uv, vec2 res, float t) { return paletteColor(art(uv, res, t).y / 5.0); }`}
      palette={PALETTE}
      matrix="bayer4"
      stillTime={3}
    />
  );
}

// A dithered dissolve where one band of the page meets the next.
export function Edge({ flip = false }: { flip?: boolean }) {
  return (
    <div
      className={`band-edge${flip ? " is-flipped" : ""}`}
      aria-hidden="true"
      style={fillStyle("gradient", {
        color: "var(--tint)",
        edge: flip ? "top" : "bottom",
        length: 16,
        from: 1,
        to: 0,
      })}
    />
  );
}
