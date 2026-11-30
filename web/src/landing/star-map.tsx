import { StarButton, useStars } from "./ui.tsx";

// The Quoli mark as squares [column, row, width, height] on an 18-unit grid.
const MARK = [
  [5, 1, 7, 2],
  [5, 3, 9, 1],
  [2, 4, 12, 1],
  [2, 5, 4, 1],
  [11, 5, 3, 4],
  [2, 6, 3, 5],
  [8, 9, 3, 2],
  [2, 11, 4, 1],
  [10, 11, 3, 2],
  [2, 12, 8, 1],
  [5, 13, 5, 2],
  [14, 14, 3, 3],
] as const;
const CELLS = MARK.flatMap(([x, y, w, h]) =>
  Array.from({ length: w * h }, (_, i) => [x + (i % w), y + Math.floor(i / w)] as const),
);
// Stars scatter over the mark in a fixed order, so each new one lands somewhere new.
const ORDER = CELLS.map((_, i) => i).sort((a, b) => ((a * 53) % 97) - ((b * 53) % 97));

export function StarMap() {
  const count = useStars();
  const rank = new Map(ORDER.map((cell, i) => [cell, i]));
  return (
    <section className="star-section" id="open-source" aria-labelledby="open-title">
      <div className="star-copy">
        <h2 id="open-title">Free and open source.</h2>
        <p>
          Quoli is MIT licensed. Read exactly what it records, build on it, and star it if it helps.
        </p>
        {count !== null && (
          <p className="star-tally">
            <strong>{count.toLocaleString("en")}</strong> {count === 1 ? "star" : "stars"} so far.
            Each one lights a square of the Q.
          </p>
        )}
        <StarButton className="star-cta" />
      </div>
      <svg className="star-map" viewBox="0 0 19 19" shapeRendering="crispEdges" aria-hidden="true">
        {CELLS.map(([x, y], i) => {
          const order = rank.get(i) ?? 0;
          const state =
            count !== null && order < count ? "is-lit" : order === count ? "is-next" : "";
          return (
            <rect
              key={`${x}-${y}`}
              className={state}
              x={x + 0.14}
              y={y + 0.14}
              width="0.72"
              height="0.72"
              style={{ animationDelay: `${-((x * 7 + y * 13) % 40) / 10}s` }}
            />
          );
        })}
      </svg>
    </section>
  );
}
