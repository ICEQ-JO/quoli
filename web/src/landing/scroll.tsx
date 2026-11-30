import { useEffect, useState } from "react";
import { DitherShader } from "./dither/index.ts";

export const STOPS = [
  ["top", "Start"],
  ["product", "Four lenses"],
  ["usage", "Spend and signals"],
  ["collaborate", "Teams"],
  ["open-source", "Open source"],
  ["get-started", "Get started"],
  ["faq", "Questions"],
  ["explore", "Explore"],
] as const;

const REVEAL = [
  ".trail > h2",
  ".trail > .section-lead",
  ".trail-rail li",
  ".section-head",
  ".chapter",
  ".review > section",
  ".team-demo",
  ".trust-facts > div",
  ".star-copy",
  ".star-map",
  ".start-head",
  ".start-grid li",
  ".faq-intro",
  ".faq-list",
  ".door",
  ".closing-grid",
].join(",");

// Sections arrive as you reach them, the lens thread draws itself, and the
// current stop is tracked. Without JavaScript, or with reduced motion, nothing
// is ever hidden.
export function useScrollStory(active: boolean) {
  const [stop, setStop] = useState<string>("top");
  useEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const seen = new IntersectionObserver(
      (entries) => {
        for (const entry of entries)
          if (entry.isIntersecting) {
            entry.target.classList.add("is-in");
            seen.unobserve(entry.target);
          }
      },
      { rootMargin: "0px 0px -12% 0px" },
    );
    if (!still)
      for (const el of document.querySelectorAll<HTMLElement>(REVEAL)) {
        if (el.getBoundingClientRect().top < window.innerHeight * 0.9) continue;
        const index = Array.prototype.indexOf.call(el.parentElement?.children ?? [], el);
        el.style.setProperty("--wait", `${Math.min(index, 4) * 90}ms`);
        el.classList.add("reveal");
        seen.observe(el);
      }
    let frame = 0;
    const measure = () => {
      frame = 0;
      const max = root.scrollHeight - window.innerHeight;
      // not on <html>: the dither engine re-reads colours whenever its style changes
      document
        .querySelector<HTMLElement>(".nav-progress")
        ?.style.setProperty("--scroll", String(max > 0 ? window.scrollY / max : 0));
      const thread = document.querySelector<HTMLElement>(".chapters");
      if (thread) {
        const box = thread.getBoundingClientRect();
        const done = (window.innerHeight * 0.6 - box.top) / box.height;
        thread.style.setProperty("--drawn", String(still ? 1 : Math.min(Math.max(done, 0), 1)));
      }
      let current: string = STOPS[0][0];
      for (const [id] of STOPS) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top < window.innerHeight * 0.45) current = id;
      }
      setStop(current);
    };
    const onScroll = () => {
      frame ||= requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      seen.disconnect();
      // never leave anything hidden behind
      for (const el of document.querySelectorAll(".reveal")) el.classList.remove("reveal", "is-in");
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [active]);
  return stop;
}

export function SectionRail({ stop }: { stop: string }) {
  return (
    <nav className="section-rail" aria-label="On this page">
      {STOPS.map(([id, label]) => (
        <a key={id} href={`#${id}`} aria-current={stop === id ? "location" : undefined}>
          <span>{label}</span>
        </a>
      ))}
    </nav>
  );
}

// A stream of activity-coloured dots flowing through the empty middle of the bar.
const STREAM = `
vec2 stream(vec2 uv, vec2 res, float t) {
  float x = uv.x * res.x;
  float y = uv.y * res.y - res.y * 0.5;
  float lane = floor((y + 15.0) / 6.0);
  float run = (x - t * (14.0 + 7.0 * hash21(vec2(lane, 2.0)))) / 7.0;
  float on = step(0.62, hash21(vec2(floor(run), lane))) * step(abs(mod(y + 15.0, 6.0) - 3.0), 1.1) * step(abs(y), 12.0);
  float wave = 0.5 + 0.5 * sin(x * 0.035 - t * 1.4 + lane);
  float ends = smoothstep(0.0, 0.22, uv.x) * smoothstep(1.0, 0.78, uv.x);
  float pick = hash21(vec2(floor(run), lane + 9.0));
  float slot = pick > 0.9 ? 2.0 : pick > 0.82 ? 3.0 : pick > 0.76 ? 4.0 : pick > 0.7 ? 5.0 : 0.0;
  return vec2(on * ends * (0.35 + 0.65 * wave), slot);
}
`;

export function NavStream() {
  return (
    <DitherShader
      className="nav-stream"
      field={`${STREAM}
float field(vec2 uv, vec2 res, float t) { return stream(uv, res, t).x; }`}
      colorField={`
vec4 colorField(vec2 uv, vec2 res, float t) { return paletteColor(stream(uv, res, t).y / 4.0); }`}
      palette={["transparent", "--brand", "--act-read", "--act-edit", "--act-run", "--act-agent"]}
      matrix="bayer4"
      cell={2}
      stillTime={3}
    />
  );
}
