/** Pure helpers for hosted artifact graph requests/rendering. No DOM/React/Supabase. */

import type { CodeGraph } from "../../../shared/model.ts";
import { isSafeManifestPath, isSha } from "./hosted-code.ts";

export const MAX_GRAPH_PATHS = 32;
export const MAX_GRAPH_RESPONSE_BYTES = 2 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export type HostedGraphSource = {
  kind: "project-context-artifact";
  projectId: string;
  sourceId: string;
  revisionId: string;
  revisionDigest: string;
  headCommit: string | null;
};

export type HostedGraphCoverage = {
  manifestFiles: number;
  omissions: number;
  eligibleTextFiles: number;
  admittedFiles: number;
  missingEligibleFiles: string[];
  skippedFiles: number;
  unsupportedFiles: string[];
  unavailableReason: string | null;
};

export type HostedArtifactGraph = CodeGraph & {
  source: HostedGraphSource;
  coverage: HostedGraphCoverage;
};

export type GraphIdentity = {
  project_id: string;
  source_id: string;
  revision_id: string;
  revision_digest: string;
};

function isObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}
function isStrArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}
function isSafePathList(value: unknown, max: number): value is string[] {
  if (!Array.isArray(value) || value.length > max) return false;
  const seen = new Set<string>();
  for (const p of value) {
    if (!isSafeManifestPath(p) || seen.has(p)) return false;
    seen.add(p);
  }
  // sorted unique (same contract as manifest/endpoint expectations)
  for (let i = 1; i < value.length; i++) {
    if (value[i - 1] >= value[i]) return false;
  }
  return true;
}
function cmpUtf8(a: string, b: string): number {
  // byte-order comparison is not critical here; we only need deterministic rejection of obviously unsorted lists.
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
function isSortedUniqueSafePaths(value: unknown, max: number): value is string[] {
  if (!Array.isArray(value) || value.length > max) return false;
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const p = value[i];
    if (!isSafeManifestPath(p) || seen.has(p)) return false;
    seen.add(p);
    if (i > 0 && cmpUtf8(value[i - 1] as string, p) >= 0) return false;
  }
  return true;
}

function validSymbol(v: unknown): boolean {
  if (!isObj(v)) return false;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.file === "string" &&
    isSafeManifestPath(v.file) &&
    typeof v.name === "string" &&
    typeof v.qualifiedName === "string" &&
    typeof v.kind === "string" &&
    isNonNegInt(v.startLine) &&
    isNonNegInt(v.endLine) &&
    typeof v.exported === "boolean"
  );
}
function validRoute(v: unknown): boolean {
  if (!isObj(v)) return false;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.method === "string" &&
    typeof v.path === "string" &&
    typeof v.file === "string" &&
    isSafeManifestPath(v.file) &&
    isNonNegInt(v.line) &&
    typeof v.framework === "string"
  );
}
function validTable(v: unknown): boolean {
  if (!isObj(v)) return false;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.name === "string" &&
    typeof v.file === "string" &&
    isSafeManifestPath(v.file) &&
    isNonNegInt(v.line) &&
    typeof v.source === "string" &&
    Array.isArray(v.columns)
  );
}
function validEdge(v: unknown, ids: Set<string>): boolean {
  if (!isObj(v)) return false;
  if (
    typeof v.from !== "string" ||
    typeof v.to !== "string" ||
    (v.kind !== "import" && v.kind !== "call" && v.kind !== "route" && v.kind !== "query")
  )
    return false;
  if (!ids.has(v.from) || !ids.has(v.to)) return false;
  if (v.kind === "call") {
    if (v.certainty !== "resolved" && v.certainty !== "possible") return false;
  }
  if (v.kind === "route" && "certainty" in v && v.certainty !== undefined) return false;
  if (v.kind === "query") {
    if (v.access !== undefined && v.access !== "read" && v.access !== "write") return false;
  }
  return true;
}

function validCoverage(v: unknown): v is HostedGraphCoverage {
  if (!isObj(v)) return false;
  return (
    isNonNegInt(v.manifestFiles) &&
    isNonNegInt(v.omissions) &&
    isNonNegInt(v.eligibleTextFiles) &&
    isNonNegInt(v.admittedFiles) &&
    isStrArray(v.missingEligibleFiles) &&
    v.missingEligibleFiles.every(isSafeManifestPath) &&
    isNonNegInt(v.skippedFiles) &&
    isStrArray(v.unsupportedFiles) &&
    v.unsupportedFiles.every(isSafeManifestPath) &&
    (v.unavailableReason === null || typeof v.unavailableReason === "string")
  );
}

function validSource(v: unknown, id: GraphIdentity): v is HostedGraphSource {
  if (!isObj(v)) return false;
  return (
    v.kind === "project-context-artifact" &&
    v.projectId === id.project_id &&
    v.sourceId === id.source_id &&
    v.revisionId === id.revision_id &&
    v.revisionDigest === id.revision_digest &&
    (v.headCommit === null ||
      (typeof v.headCommit === "string" && /^[0-9a-f]{40,64}$/.test(v.headCommit)))
  );
}

function validStats(v: unknown): boolean {
  if (!isObj(v)) return false;
  const keys = [
    "files",
    "symbols",
    "imports",
    "calls",
    "possibleCalls",
    "parsed",
    "cached",
    "skipped",
    "ms",
  ];
  return keys.every((k) => isNonNegInt(v[k]));
}

export function parseHostedGraphResponse(
  value: unknown,
  id: GraphIdentity,
): HostedArtifactGraph | null {
  if (!isObj(value)) return null;
  if (
    typeof id.project_id !== "string" ||
    !UUID.test(id.project_id) ||
    typeof id.source_id !== "string" ||
    !UUID.test(id.source_id) ||
    typeof id.revision_id !== "string" ||
    !UUID.test(id.revision_id) ||
    typeof id.revision_digest !== "string" ||
    !DIGEST.test(id.revision_digest)
  )
    return null;
  if (!validSource(value.source, id)) return null;
  if (!validCoverage(value.coverage)) return null;
  if (
    value.commit !== null &&
    !(typeof value.commit === "string" && /^[0-9a-f]{40,64}$/.test(value.commit))
  )
    return null;
  if (typeof value.generatedAt !== "string" || Number.isNaN(Date.parse(value.generatedAt)))
    return null;
  if (typeof value.truncated !== "boolean") return null;
  if (!validStats(value.stats)) return null;
  if (
    !isObj(value.stack) ||
    !isStrArray(value.stack.frameworks) ||
    !Array.isArray(value.stack.packages)
  )
    return null;
  if (!Array.isArray(value.files) || !Array.isArray(value.symbols) || !Array.isArray(value.edges))
    return null;
  if (!Array.isArray(value.routes) || !Array.isArray(value.tables)) return null;

  // cap to avoid hostile huge payloads in the browser
  if (value.files.length > 5000 || value.symbols.length > 20000 || value.edges.length > 50000)
    return null;
  if (value.routes.length > 5000 || value.tables.length > 5000) return null;

  const filePaths = new Set<string>();
  for (const f of value.files) {
    if (
      !isObj(f) ||
      !isSafeManifestPath(f.path) ||
      typeof f.language !== "string" ||
      !isNonNegInt(f.lines)
    )
      return null;
    if (filePaths.has(f.path)) return null;
    filePaths.add(f.path);
  }

  const ids = new Set<string>();
  for (const s of value.symbols) {
    if (!validSymbol(s)) return null;
    if (ids.has((s as { id: string }).id)) return null;
    ids.add((s as { id: string }).id);
  }
  for (const r of value.routes) {
    if (!validRoute(r)) return null;
    const rid = (r as { id: string }).id;
    if (ids.has(rid)) return null;
    ids.add(rid);
  }
  for (const t of value.tables) {
    if (!validTable(t)) return null;
    const tid = (t as { id: string }).id;
    if (ids.has(tid)) return null;
    ids.add(tid);
  }
  // edges may reference file paths (imports) or node ids; import edges use file paths as from/to
  for (const e of value.edges) {
    if (!isObj(e)) return null;
    const kind = e.kind;
    if (kind === "import") {
      if (typeof e.from !== "string" || typeof e.to !== "string") return null;
      if (!isSafeManifestPath(e.from) || !isSafeManifestPath(e.to)) return null;
      continue;
    }
    if (!validEdge(e, ids)) return null;
  }

  return value as unknown as HostedArtifactGraph;
}

export function toggleGraphPath(selected: string[], path: string, eligible: Set<string>): string[] {
  if (!eligible.has(path) || !isSafeManifestPath(path)) return selected;
  if (selected.includes(path)) return selected.filter((p) => p !== path);
  if (selected.length >= MAX_GRAPH_PATHS) return selected;
  return [...selected, path].sort();
}

export function pruneGraphSelection(selected: string[], eligible: Set<string>): string[] {
  const out: string[] = [];
  for (const p of selected) {
    if (eligible.has(p) && isSafeManifestPath(p) && !out.includes(p)) out.push(p);
  }
  out.sort();
  return out.slice(0, MAX_GRAPH_PATHS);
}

export function graphRequestBody(id: {
  project_id: string;
  source_id: string;
  revision_id: string;
  paths: string[];
}): { project_id: string; source_id: string; revision_id: string; paths: string[] } | null {
  const { project_id, source_id, revision_id, paths } = id;
  if (!UUID.test(project_id) || !UUID.test(source_id) || !UUID.test(revision_id)) return null;
  if (!isSortedUniqueSafePaths(paths, MAX_GRAPH_PATHS) || paths.length < 1) return null;
  return { project_id, source_id, revision_id, paths: [...paths] };
}

export function sameGraphIdentity(a: GraphIdentity | null, b: GraphIdentity | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.project_id === b.project_id &&
    a.source_id === b.source_id &&
    a.revision_id === b.revision_id &&
    a.revision_digest === b.revision_digest
  );
}

export function graphCoverageSummary(c: HostedGraphCoverage): string {
  const parts: string[] = [];
  parts.push(`${c.admittedFiles}/${c.eligibleTextFiles} eligible text files included`);
  if (c.missingEligibleFiles.length)
    parts.push(`${c.missingEligibleFiles.length} missing file body`);
  if (c.skippedFiles) parts.push(`${c.skippedFiles} skipped by analysis`);
  if (c.unsupportedFiles.length)
    parts.push(`${c.unsupportedFiles.length} unsupported for graph analysis`);
  if (c.omissions) parts.push(`${c.omissions} manifest omission${c.omissions === 1 ? "" : "s"}`);
  return parts.join(" · ");
}
