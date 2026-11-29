import { Handle, MarkerType, type Node, type NodeProps, Position } from "@xyflow/react";
import { useMemo, useState } from "react";
import type { CodeTable } from "../../../../shared/model.ts";
import { nodeA11y } from "../../a11y.ts";
import { Board } from "../Board.tsx";
import type { NodeFlags } from "./CodeCanvas.tsx";
import { schemaRelations } from "./schema.ts";

interface TableData extends Record<string, unknown> {
  table: CodeTable;
  flags: NodeFlags;
}
const LIMIT = 40;
export function Database({
  tables,
  selected,
  pick,
  flagsOf,
}: {
  tables: CodeTable[];
  selected: string | null;
  pick: (id: string) => void;
  flagsOf: (id: string, file: string) => NodeFlags;
}) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const matches = tables.filter((t) =>
    `${t.name} ${t.file} ${t.source} ${t.columns.map((c) => c.name).join(" ")}`
      .toLowerCase()
      .includes(q),
  );
  const visible = matches.slice(0, LIMIT);
  const relations = useMemo(() => schemaRelations(tables), [tables]);
  const ids = new Set(visible.map((t) => t.id));
  const current = tables.find((t) => t.id === selected);
  const nodes: Node<TableData>[] = visible.map((table, i) => ({
    id: table.id,
    type: "table",
    position: { x: (i % 3) * 390, y: Math.floor(i / 3) * 650 },
    selected: selected === table.id,
    style: { width: 310 },
    data: { table, flags: flagsOf(table.id, table.file) },
    ...nodeA11y(
      `${table.name}, ${table.source}, ${table.columns.length} columns, ${table.file}:${table.line}`,
      i === 0,
    ),
  }));
  const edges = relations.flatMap(({ table, column, target, reference }) =>
    target && ids.has(table.id) && ids.has(target.id)
      ? [
          {
            id: `${table.id}:${column.name}:${target.id}`,
            source: table.id,
            target: target.id,
            sourceHandle:
              visible.findIndex((t) => t.id === table.id) <
              visible.findIndex((t) => t.id === target.id)
                ? "source-right"
                : "source-left",
            targetHandle:
              visible.findIndex((t) => t.id === table.id) <
              visible.findIndex((t) => t.id === target.id)
                ? "target-left"
                : "target-right",
            label: `${column.name} → ${reference.column}`,
            markerEnd: { type: MarkerType.ArrowClosed, color: "var(--muted)" },
            style: { stroke: "var(--muted)" },
            labelStyle: { fill: "var(--text-2)", fontSize: 11 },
            labelBgStyle: { fill: "var(--panel)" },
          },
        ]
      : [],
  );
  return (
    <section className="cx-database" aria-label="Database schema">
      <header className="cx-schema-head">
        <h2>
          Database <span>{tables.length}</span>
        </h2>
        <p>
          Derived declarations · PK primary key · FK foreign key · UQ unique column. No live
          database connection.
        </p>
        <label htmlFor="schema-filter">Filter tables and columns</label>
        <input
          id="schema-filter"
          className="input"
          type="search"
          placeholder="Table, column, ORM or file…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <p className="cx-muted">
          Showing {visible.length} of {matches.length} matching declarations
          {matches.length > LIMIT ? "; filter to find the rest" : ""}. Lines connect explicit
          foreign keys to unambiguous declared columns.
        </p>
      </header>
      <div className="cx-schema-board">
        <Board
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          fitKey={`schema:${visible.map((t) => t.id).join("|")}`}
          fitMinZoom={0.65}
          onNodeClick={(n) => pick(n.id)}
          empty={
            <p className="cx-muted">
              {tables.length
                ? "No tables match this filter."
                : "No supported table declarations found. Add SQL or supported ORM models to this repository."}
            </p>
          }
          legend={<span>Schema relationships · derived from current source</span>}
        />
      </div>
      <section className="cx-schema-details" aria-label="Schema declarations and keys">
        <h3>{current ? current.name : "Read a declaration"}</h3>
        {!current && (
          <p className="cx-muted">
            Select a table to read its columns, keys and source. The same declarations are available
            as buttons below.
          </p>
        )}
        <div className="cx-schema-picks">
          {visible.map((t) => (
            <button
              key={t.id}
              type="button"
              className="btn"
              aria-pressed={selected === t.id}
              onClick={() => pick(t.id)}
            >
              {t.name}
            </button>
          ))}
        </div>
        {current && (
          <>
            <p className="cx-muted">
              {current.source} · {current.file}:{current.line}
              {current.nameIsModel ? " · Model identifier; physical table name unknown" : ""}. Only
              explicitly declared columns and keys are shown; implicit fields may be missing.
            </p>
            <table>
              <thead>
                <tr>
                  <th scope="col">Column</th>
                  <th scope="col">Type / declaration</th>
                  <th scope="col">Keys</th>
                  <th scope="col">References</th>
                </tr>
              </thead>
              <tbody>
                {current.columns.map((c) => {
                  const relation = relations.find(
                    (r) => r.table.id === current.id && r.column === c,
                  );
                  return (
                    <tr key={c.name}>
                      <td className="mono">{c.name}</td>
                      <td>{c.type ?? "Unknown"}</td>
                      <td>
                        {[c.pk && "PK", c.unique && "UQ", c.references && "FK"]
                          .filter(Boolean)
                          .join(" · ") || "—"}
                      </td>
                      <td>
                        {relation ? (
                          relation.target ? (
                            <button
                              type="button"
                              className="cx-source-link"
                              onClick={() => pick(relation.target?.id ?? "")}
                            >
                              {relation.reference.table}.{relation.reference.column}
                            </button>
                          ) : (
                            `${relation.reference.table}.${relation.reference.column ?? "?"} · target unresolved`
                          )
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </>
        )}
      </section>
    </section>
  );
}
function TableCard({ data, selected }: NodeProps<Node<TableData>>) {
  const t = data.table;
  return (
    <div
      className={`cx-schema-node ${selected ? "is-selected" : ""} ${data.flags.fileEdited ? "is-edited" : ""}`}
    >
      <Handle id="target-left" type="target" position={Position.Left} />
      <Handle id="target-right" type="target" position={Position.Right} />
      <header>
        <strong>{t.name}</strong>
        <small>
          {t.source}
          {t.nameIsModel ? " · Model name" : ""}
        </small>
        <small>
          {t.file}:{t.line}
        </small>
        {data.flags.fileEdited && <small>File edited · recorded</small>}
        {!data.flags.fileEdited && data.flags.read && <small>File read · recorded</small>}
      </header>
      <ul>
        {t.columns.slice(0, 16).map((c) => (
          <li key={c.name}>
            <span>
              {[c.pk && "PK", c.references && "FK", c.unique && "UQ"].filter(Boolean).join(" ")}
            </span>
            <b title={c.name}>{c.name}</b>
            <small title={c.type ?? "Unknown"}>{c.type ?? "Unknown"}</small>
          </li>
        ))}
      </ul>
      {t.columns.length > 16 && <p>+{t.columns.length - 16} columns · select to read all</p>}
      <Handle id="source-left" type="source" position={Position.Left} />
      <Handle id="source-right" type="source" position={Position.Right} />
    </div>
  );
}
const nodeTypes = { table: TableCard };
