import { DitherShader } from "./dither/index.ts";
import { useDark } from "./dither-scenes.tsx";

// Small isometric worlds in the same projection as the hero city: boxes are
// ray-cast, wires are drawn over them with a signal running along.
const PALETTE = [
  "transparent",
  "--brand",
  "--act-read",
  "--act-edit",
  "--act-search",
  "--act-run",
  "--act-agent",
] as const;

const KIT = `
const vec3 DIR = vec3(-0.6155, -0.6155, -0.4924);
const vec3 RIGHT = vec3(-0.7071, 0.7071, 0.0);
const vec3 UP = vec3(-0.3482, -0.3482, 0.8704);
// x: tone, y: palette slot, z: depth of the nearest box
void box(vec3 ro, vec3 lo, vec3 hi, float slot, inout vec3 hit) {
  vec3 a = (lo - ro) / DIR;
  vec3 b = (hi - ro) / DIR;
  vec3 near = min(a, b);
  vec3 far = max(a, b);
  float tn = max(max(near.x, near.y), near.z);
  float tf = min(min(far.x, far.y), far.z);
  if (tn > tf || tn >= hit.z) return;
  vec3 at = ro + DIR * tn;
  float top = step(near.x, near.z) * step(near.y, near.z);
  float east = (1.0 - top) * step(near.y, near.x);
  float tone = top > 0.5 ? mix(0.1, 0.62, q_dark) : (east > 0.5 ? mix(0.66, 0.34, q_dark) : mix(0.36, 0.16, q_dark));
  vec2 e = min(at.xy - lo.xy, hi.xy - at.xy);
  if (top > 0.5 && min(e.x, e.y) < 0.09) tone = mix(0.85, 0.95, q_dark);
  if (slot > 0.0) tone = top > 0.5 ? 1.0 : clamp(tone + 0.4, 0.0, 1.0);
  hit = vec3(tone, slot, tn);
}
vec2 project(vec3 p) { return vec2(dot(p, RIGHT), dot(p, UP)); }
void wire(vec2 sp, vec3 from, vec3 to, float arch, float slot, float t, inout vec3 hit) {
  vec2 a = project(from);
  vec2 b = project(to);
  vec2 m = (a + b) * 0.5 + vec2(0.0, arch * 2.0);
  vec2 prev = a;
  for (int i = 1; i <= 12; i++) {
    float k = float(i) / 12.0;
    vec2 next = mix(mix(a, m, k), mix(m, b, k), k);
    vec2 ab = next - prev;
    float along = clamp(dot(sp - prev, ab) / max(dot(ab, ab), 0.0001), 0.0, 1.0);
    if (length(sp - prev - ab * along) < 0.07) hit.xy = vec2(fract(k * 5.0 - t * 0.7) < 0.55 ? 1.0 : 0.3, slot);
    prev = next;
  }
  float p = fract(t * 0.35 + slot * 0.27);
  vec2 head = mix(mix(a, m, p), mix(m, b, p), p);
  vec2 d = abs(sp - head);
  if (max(d.x, d.y) < 0.17) hit.xy = vec2(1.0, slot);
}
`;

// Each scene defines `vec3 scene(vec3 ro, vec2 sp, float t)`.
const SCENES = {
  // an agent hopping between files, each hop coloured by what it did
  agents: `
vec3 spot(int i) {
  if (i == 0) return vec3(-3.0, 2.0, 0.9);
  if (i == 1) return vec3(-1.0, -2.0, 1.5);
  if (i == 2) return vec3(1.0, 1.0, 2.0);
  if (i == 3) return vec3(3.0, -1.0, 1.2);
  return vec3(3.0, 3.0, 0.8);
}
vec3 scene(vec3 ro, vec2 sp, float t) {
  vec3 hit = vec3(0.0, 0.0, 999.0);
  box(ro, vec3(-4.2, -3.2, -0.5), vec3(4.2, 4.2, 0.0), 0.0, hit);
  for (int i = 0; i < 5; i++) {
    vec3 s = spot(i);
    float lit = step(abs(mod(t * 0.9, 5.0) - float(i) - 0.5), 0.5);
    float slot = lit > 0.5 ? mod(float(i), 4.0) + 1.0 : 0.0;
    box(ro, vec3(s.xy - 0.7, 0.0), vec3(s.xy + 0.7, s.z + 0.35 * lit), slot, hit);
  }
  for (int i = 0; i < 4; i++) {
    wire(sp, spot(i) + vec3(0.0, 0.0, 0.2), spot(i + 1) + vec3(0.0, 0.0, 0.2), 1.1, mod(float(i), 4.0) + 1.0, t, hit);
  }
  return hit;
}`,
  // one file opened up into its lines; the edited ones slide out in orange
  code: `
vec3 scene(vec3 ro, vec2 sp, float t) {
  vec3 hit = vec3(0.0, 0.0, 999.0);
  for (int n = 0; n < 6; n++) {
    float i = float(n);
    vec2 c = vec2(i < 3.0 ? -3.3 : 3.3, mod(i, 3.0) * 2.4 - 2.4);
    box(ro, vec3(c - 0.8, -0.2), vec3(c + 0.8, 0.5 + 0.6 * hash21(c)), 0.0, hit);
  }
  for (int n = 0; n < 9; n++) {
    float i = float(n);
    float edited = step(2.5, i) * step(i, 4.5);
    float out_ = edited * (0.7 + 0.5 * sin(t * 1.2 + i));
    float z = i * 0.52;
    box(ro, vec3(-1.3 + out_, -1.3, z), vec3(1.3 + out_, 1.3, z + 0.3), edited * 2.0, hit);
  }
  return hit;
}`,
  // a main line of commits and a branch that leaves it and comes home
  git: `
vec3 scene(vec3 ro, vec2 sp, float t) {
  vec3 hit = vec3(0.0, 0.0, 999.0);
  box(ro, vec3(-5.5, 1.3, -0.1), vec3(5.5, 1.7, 0.1), 0.0, hit);
  box(ro, vec3(-2.6, -2.2, 0.9), vec3(2.6, -1.8, 1.1), 2.0, hit);
  for (int n = 0; n < 5; n++) {
    float x = float(n) * 2.4 - 4.8;
    float bob = 0.15 * sin(t * 1.5 - float(n));
    box(ro, vec3(x - 0.55, 0.95, 0.1), vec3(x + 0.55, 2.05, 1.1 + bob), 0.0, hit);
  }
  for (int n = 0; n < 3; n++) {
    float x = float(n) * 2.1 - 2.1;
    float bob = 0.2 * sin(t * 1.5 - float(n) * 1.7);
    box(ro, vec3(x - 0.55, -2.55, 1.1), vec3(x + 0.55, -1.45, 2.1 + bob), 2.0, hit);
  }
  wire(sp, vec3(-4.8, 1.5, 1.2), vec3(-2.6, -2.0, 1.6), 0.5, 2.0, t, hit);
  wire(sp, vec3(2.6, -2.0, 1.6), vec3(4.8, 1.5, 1.2), 0.5, 2.0, t, hit);
  return hit;
}`,
  // services as stacks, wired together, requests travelling between them
  infra: `
void stack(vec3 ro, vec2 c, float layers, float slot, float t, inout vec3 hit) {
  box(ro, vec3(c - 1.25, -0.4), vec3(c + 1.25, 0.0), 0.0, hit);
  for (int n = 0; n < 5; n++) {
    float i = float(n);
    if (i >= layers) break;
    float live = step(abs(mod(t * 1.6 + c.x, layers) - i - 0.5), 0.5);
    box(ro, vec3(c - 0.85, 0.15 + i * 0.6), vec3(c + 0.85, 0.55 + i * 0.6), live * slot, hit);
  }
}
vec3 scene(vec3 ro, vec2 sp, float t) {
  vec3 hit = vec3(0.0, 0.0, 999.0);
  stack(ro, vec2(2.9, -2.9), 3.0, 1.0, t, hit);
  stack(ro, vec2(0.0, 0.0), 5.0, 4.0, t, hit);
  stack(ro, vec2(-2.9, 2.9), 2.0, 2.0, t, hit);
  wire(sp, vec3(2.9, -2.9, 1.9), vec3(0.0, 0.0, 3.1), 1.0, 1.0, t, hit);
  wire(sp, vec3(0.0, 0.0, 3.1), vec3(-2.9, 2.9, 1.3), 1.0, 4.0, t, hit);
  return hit;
}`,
  // shelves of research, one volume pulled out to be read
  library: `
vec3 scene(vec3 ro, vec2 sp, float t) {
  vec3 hit = vec3(0.0, 0.0, 999.0);
  box(ro, vec3(-5.0, -1.4, -0.4), vec3(5.0, 1.4, 0.0), 0.0, hit);
  for (int n = 0; n < 11; n++) {
    float i = float(n);
    float x = i * 0.85 - 4.6;
    float picked = step(abs(mod(floor(t * 0.5) * 4.0, 11.0) - i), 0.5);
    float h = 1.6 + 1.2 * hash21(vec2(i, 3.0));
    float pull = picked * 1.1;
    box(ro, vec3(x, -0.9 + pull, 0.0), vec3(x + 0.6, 0.9 + pull, h + picked * 0.5), picked * 2.0, hit);
  }
  return hit;
}`,
} as const;

export type DioramaKind = keyof typeof SCENES;

export function Diorama({ kind, className = "" }: { kind: DioramaKind; className?: string }) {
  const dark = useDark();
  const source = `${KIT}${SCENES[kind]}
vec3 at(vec2 uv, vec2 res, float t) {
  float z = min(res.x / 13.0, res.y / 8.6);
  vec2 sp = (uv - 0.5) * res / z;
  vec3 focus = vec3(0.0, 0.0, 1.0);
  sp += project(focus);
  vec3 p0 = RIGHT * sp.x + UP * sp.y;
  vec3 ro = p0 - DIR * 20.0;
  return scene(ro, sp, t);
}
float field(vec2 uv, vec2 res, float t) { return at(uv, res, t).x; }`;
  return (
    <DitherShader
      className={`diorama ${className}`.trim()}
      field={source}
      colorField={`
vec4 colorField(vec2 uv, vec2 res, float t) { return paletteColor(at(uv, res, t).y / 5.0); }`}
      palette={PALETTE}
      uniforms={{ q_dark: dark ? 1 : 0 }}
      matrix="bayer4"
      cell={2}
      stillTime={2.6}
    />
  );
}
