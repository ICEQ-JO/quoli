import { useState } from "react";
import type { CodeRoute } from "../../../../shared/model.ts";

export function Routes({
  routes,
  selected,
  pick,
}: {
  routes: CodeRoute[];
  selected: string | null;
  pick: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(100);
  const q = query.trim().toLowerCase();
  const matches = routes.filter((r) =>
    `${r.method} ${r.path} ${r.framework} ${r.file}`.toLowerCase().includes(q),
  );
  return (
    <section className="cx-catalog" aria-label="Routes">
      <header>
        <h2>
          Routes <span>{routes.length}</span>
        </h2>
        <p>
          Derived from source declarations. Methods and paths describe code, not runtime
          availability.
        </p>
      </header>
      <label htmlFor="route-filter">Filter routes</label>
      <input
        id="route-filter"
        className="input"
        type="search"
        placeholder="Method, path, framework or file…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setLimit(100);
        }}
      />
      <section
        className="cx-catalog-scroll"
        aria-label="Route declarations"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard access to the horizontally scrolling table
        tabIndex={0}
      >
        <table>
          <thead>
            <tr>
              <th scope="col">Route / page</th>
              <th scope="col">Framework</th>
              <th scope="col">Source</th>
              <th scope="col">Resolution</th>
            </tr>
          </thead>
          <tbody>
            {matches.slice(0, limit).map((r) => (
              <tr key={r.id} aria-selected={selected === r.id}>
                <td>
                  <button type="button" className="cx-source-link mono" onClick={() => pick(r.id)}>
                    {r.surface === "page" ? `Page ${r.path}` : `${r.method} ${r.path}`}
                  </button>
                </td>
                <td>
                  {r.framework}
                  {r.basis === "inferred" && <small> · inferred from file convention</small>}
                </td>
                <td className="mono">
                  {r.file}:{r.line}
                </td>
                <td>
                  {r.pathResolved === false ? "Prefix unresolved · " : ""}
                  {r.handler ? "Handler linked" : "Handler unresolved"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {!matches.length && (
        <p className="cx-muted">
          {routes.length
            ? "No routes match this filter."
            : "No supported literal route declarations found. Try a function or file in Explore."}
        </p>
      )}
      <p className="cx-muted">
        Showing {Math.min(limit, matches.length)} of {matches.length} matching routes.{" "}
        {matches.length > limit && (
          <button type="button" className="btn" onClick={() => setLimit((n) => n + 100)}>
            Show 100 more
          </button>
        )}
      </p>
    </section>
  );
}
