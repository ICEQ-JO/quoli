import type { CodeEdge } from "../../../../shared/model.ts";
import type { GraphIndex } from "./graph.ts";

export interface ReachNode {
  hops: number;
  /** The relationship proving this step; following it leads back toward a changed symbol. */
  edge: CodeEdge;
  via: string;
}

export const isTestFile = (file: string) =>
  /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/.test(
    file,
  );

/** Reverse resolved calls/routes only. Queries attach tables; tables never lead to other callers. */
export function sessionReach(idx: GraphIndex, changed: Set<string>, hops: number) {
  const nodes = new Map<string, ReachNode>();
  const visited = new Set([...changed].filter((id) => idx.symbols.has(id)));
  let frontier = [...visited];
  for (let depth = 1; depth <= Math.min(5, Math.max(0, Math.floor(hops))); depth++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const edge of idx.into.get(id) ?? []) {
        if (edge.certainty !== "resolved" || (edge.kind !== "call" && edge.kind !== "route"))
          continue;
        if (visited.has(edge.from) || (!idx.symbols.has(edge.from) && !idx.routes.has(edge.from)))
          continue;
        visited.add(edge.from);
        nodes.set(edge.from, { hops: depth, edge, via: id });
        next.push(edge.from);
      }
      for (const edge of idx.out.get(id) ?? []) {
        if (edge.kind !== "query" || edge.certainty !== "resolved" || !idx.tables.has(edge.to))
          continue;
        if (!visited.has(edge.to)) {
          visited.add(edge.to);
          nodes.set(edge.to, { hops: depth, edge, via: id });
        }
      }
    }
    frontier = next;
  }
  const symbols = [...nodes.keys()].flatMap((id) => {
    const s = idx.symbols.get(id);
    return s ? [s] : [];
  });
  return {
    nodes,
    callers: symbols.filter((s) => s.kind !== "module").length,
    routes: [...nodes.keys()].filter((id) => idx.routes.has(id)).length,
    components: symbols.filter((s) => s.kind === "component").length,
    tables: [...nodes.keys()].filter((id) => idx.tables.has(id)).length,
    tests: new Set(symbols.filter((s) => isTestFile(s.file)).map((s) => s.file)).size,
  };
}
