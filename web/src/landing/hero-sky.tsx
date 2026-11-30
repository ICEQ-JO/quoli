import { DitherShader } from "./dither/index.ts";
import { useDark } from "./dither-scenes.tsx";
import { REPO, useStars } from "./ui.tsx";

// Stepped pixel clouds (Quoli's block language, not soft noise) drifting at two
// depths, a few stars blinking, and a dissolve into the page at the bottom.
const SKY = `
float bayer2(vec2 a) { a = floor(a); return fract(a.x * 0.5 + a.y * a.y * 0.75); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float cloudAt(vec2 q, float size, float speed, float seed, float t) {
  vec2 b = floor((q + vec2(t * speed, 0.0)) / vec2(size * 2.0, size));
  float n = snoise(b * vec2(0.055, 0.17) + seed) + 0.28 * snoise(b * vec2(0.17, 0.4) - seed);
  return smoothstep(0.5, 0.78, n);
}
float shade(vec2 uv, vec2 res, float t) {
  vec2 q = uv * res;
  float v = 0.0;
  v = max(v, cloudAt(q, 6.0, 2.5, 4.0, t) * 1.0);
  v = max(v, cloudAt(q, 4.0, 5.0, 19.0, t) * 2.0);
  // a calm pool behind the city so its blocks keep their edges
  vec2 pool = (uv - vec2(0.73, 0.55)) * vec2(3.1, 2.5);
  v = mix(v, q_dark > 0.5 ? 0.0 : 2.0, 1.0 - smoothstep(0.55, 1.15, length(pool)));
  float c = 1.0 + clamp(floor(v + bayer4(gl_FragCoord.xy)), 0.0, 2.0);
  // melt into the page
  if (smoothstep(0.02, 0.24, uv.y) < bayer4(gl_FragCoord.xy)) c = 0.0;
  vec2 cell = floor(q / 3.0);
  if (uv.y > 0.45 && hash21(cell + 7.0) > 0.998 && sin(t * 1.7 + hash21(cell) * 30.0) > 0.4) c = 3.0;
  return c;
}
`;

export function HeroSky() {
  const dark = useDark();
  return (
    <DitherShader
      className="hero-sky"
      field={`${SKY}
float field(vec2 uv, vec2 res, float t) { return 1.0; }`}
      colorField={`
vec4 colorField(vec2 uv, vec2 res, float t) { return paletteColor(shade(uv, res, t) / 3.0); }`}
      palette={["--paper", "--paper", "--sky-1", "--sky-2", "--sky-3"]}
      uniforms={{ q_dark: dark ? 1 : 0 }}
      matrix="bayer4"
      stillTime={4}
    />
  );
}

const STAR = "M5 0h1v2h1v2h4v1h-1v1H9v1H8v2h1v2H7v-1H6V9H5v1H4v1H2V9h1V7H2V6H1V5H0V4h4V2h1z";

// A solid pixel star turning above the city; the whole thing asks for a star.
export function FloatingStar() {
  const count = useStars();
  return (
    <a className="sky-star" href={REPO}>
      <span className="sky-star-stage" aria-hidden="true">
        <span className="sky-star-body">
          {Array.from({ length: 10 }, (_, i) => (
            <svg
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed stack
              key={i}
              viewBox="0 0 11 11"
              shapeRendering="crispEdges"
              style={{ transform: `translateZ(${i * 1.6 - 8}px)` }}
              className={i === 9 ? "is-face" : undefined}
              aria-hidden="true"
            >
              <path d={STAR} />
            </svg>
          ))}
        </span>
      </span>
      <span className="sky-star-label">
        {count === null ? "Star us on GitHub" : `${count.toLocaleString("en")} stars. Add yours`}
      </span>
    </a>
  );
}
