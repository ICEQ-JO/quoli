/** Pure helpers for hosted artifact graph requests/rendering. No DOM/React/Supabase. */

import type { CodeGraph } from "../../../shared/model.ts";
import { isSafeManifestPath } from "./hosted-code.ts";

export const MAX_GRAPH_PATHS = 32;
export const MAX_GRAPH_RESPONSE_BYTES = 2 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEAD = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SYMBOL_KINDS = new Set([
  "function",
  "method",
  "class",
  "component",
  "variable-function",
  "module",
]);
const ROUTE_SURFACES = new Set(["http", "page"]);
const ROUTE_BASIS = new Set(["derived", "inferred"]);
const ACCESS = new Set(["read", "write"]);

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

function validFramework(v: unknown): boolean {
  return (
    isObj(v) &&
    typeof v.name === "string" &&
    v.name.length > 0 &&
    (v.version === null || typeof v.version === "string") &&
    (v.package === null || typeof v.package === "string") &&
    typeof v.evidence === "string"
  );
}
function validPackage(v: unknown): boolean {
  return (
    isObj(v) &&
    typeof v.name === "string" &&
    typeof v.path === "string" &&
    (v.framework === null || typeof v.framework === "string")
  );
}
function validLanguage(v: unknown): boolean {
  return (
    isObj(v) &&
    typeof v.name === "string" &&
    isNonNegInt(v.files) &&
    typeof v.share === "number" &&
    v.share >= 0 &&
    v.share <= 1
  );
}

function validColumn(v: unknown): boolean {
  if (!isObj(v)) return false;
  if (typeof v.name !== "string" || v.name.length === 0) return false;
  if ("modelField" in v && v.modelField !== undefined && typeof v.modelField !== "string")
    return false;
  if (!(v.type === null || typeof v.type === "string")) return false;
  if (typeof v.pk !== "boolean") return false;
  if ("unique" in v && v.unique !== undefined && typeof v.unique !== "boolean") return false;
  if (!("references" in v)) return false;
  const r = (v as { references: unknown }).references;
  if (r === null) return true;
  if (!isObj(r)) return false;
  if (typeof r.table !== "string" || r.table.length === 0) return false;
  if (!("column" in r)) return false;
  return r.column === null || typeof r.column === "string";
}

function validSymbol(v: unknown, allowed: Set<string>): boolean {
  if (!isObj(v)) return false;
  return (
    typeof v.id === "string" &&
    v.id.length > 0 &&
    typeof v.file === "string" &&
    isSafeManifestPath(v.file) &&
    allowed.has(v.file) &&
    typeof v.name === "string" &&
    typeof v.qualifiedName === "string" &&
    typeof v.kind === "string" &&
    SYMBOL_KINDS.has(v.kind) &&
    isNonNegInt(v.startLine) &&
    v.startLine >= 1 &&
    isNonNegInt(v.endLine) &&
    v.endLine >= v.startLine &&
    typeof v.exported === "boolean"
  );
}
function validRoute(v: unknown, allowed: Set<string>): boolean {
  if (!isObj(v)) return false;
  if (!(typeof v.id === "string" && v.id.length > 0)) return false;
  if (!(typeof v.method === "string" && typeof v.path === "string")) return false;
  if (!(typeof v.file === "string" && isSafeManifestPath(v.file) && allowed.has(v.file)))
    return false;
  if (!(isNonNegInt(v.line) && v.line >= 1)) return false;
  if (typeof v.framework !== "string") return false;
  if (!("handler" in v) || !(v.handler === null || typeof v.handler === "string")) return false;
  if ("basis" in v && v.basis !== undefined && !ROUTE_BASIS.has(v.basis as string)) return false;
  if ("pathResolved" in v && v.pathResolved !== undefined && typeof v.pathResolved !== "boolean")
    return false;
  if ("surface" in v && v.surface !== undefined && !ROUTE_SURFACES.has(v.surface as string))
    return false;
  return true;
}
function validTable(v: unknown, allowed: Set<string>): boolean {
  if (!isObj(v)) return false;
  if (!(typeof v.id === "string" && v.id.length > 0)) return false;
  if (!(typeof v.name === "string" && v.name.length > 0)) return false;
  if (!(typeof v.file === "string" && isSafeManifestPath(v.file) && allowed.has(v.file)))
    return false;
  if (!(isNonNegInt(v.line) && v.line >= 1)) return false;
  if (typeof v.source !== "string") return false;
  if ("model" in v && v.model !== undefined && typeof v.model !== "string") return false;
  if ("nameIsModel" in v && v.nameIsModel !== undefined && typeof v.nameIsModel !== "boolean")
    return false;
  if (!Array.isArray(v.columns) || !v.columns.every(validColumn)) return false;
  return true;
}

function validEdge(v: unknown, ids: Set<string>, files: Set<string>): boolean {
  if (!isObj(v)) return false;
  if (typeof v.from !== "string" || typeof v.to !== "string") return false;
  const kind = v.kind;
  if (kind !== "import" && kind !== "call" && kind !== "route" && kind !== "query") return false;
  if (v.certainty !== "resolved" && v.certainty !== "possible") return false;
  if (
    "file" in v &&
    v.file !== undefined &&
    !(typeof v.file === "string" && isSafeManifestPath(v.file) && files.has(v.file))
  )
    return false;
  if ("line" in v && v.line !== undefined && !(isNonNegInt(v.line) && v.line >= 1)) return false;
  if (kind === "import") return files.has(v.from) && files.has(v.to);
  if (!ids.has(v.from) || !ids.has(v.to)) return false;
  if (kind === "query") {
    if ("access" in v && v.access !== undefined && !ACCESS.has(v.access as string)) return false;
  } else if ("access" in v && v.access !== undefined) return false;
  return true;
}

function validCoverageShape(v: unknown): v is HostedGraphCoverage {
  if (!isObj(v)) return false;
  if (
    !(
      isNonNegInt(v.manifestFiles) &&
      isNonNegInt(v.omissions) &&
      isNonNegInt(v.eligibleTextFiles) &&
      isNonNegInt(v.admittedFiles) &&
      isNonNegInt(v.skippedFiles)
    )
  )
    return false;
  if (!(isStrArray(v.missingEligibleFiles) && v.missingEligibleFiles.every(isSafeManifestPath)))
    return false;
  if (!(isStrArray(v.unsupportedFiles) && v.unsupportedFiles.every(isSafeManifestPath)))
    return false;
  if (!(v.unavailableReason === null || typeof v.unavailableReason === "string")) return false;
  return true;
}

function validCoverage(
  v: HostedGraphCoverage,
  selected: Set<string>,
  graphFiles: Set<string>,
): boolean {
  if (v.manifestFiles > 5000 || v.eligibleTextFiles > 5000) return false;
  if (v.eligibleTextFiles > v.manifestFiles) return false;
  if (v.admittedFiles > v.eligibleTextFiles) return false;
  if (v.admittedFiles > selected.size) return false;
  if (selected.size > MAX_GRAPH_PATHS) return false;
  if (v.skippedFiles > v.admittedFiles) return false;
  if (v.omissions > v.manifestFiles) return false;
  const missing = v.missingEligibleFiles;
  if (new Set(missing).size !== missing.length) return false;
  for (const p of missing) {
    if (graphFiles.has(p)) return false;
    if (!selected.has(p)) return false;
  }
  if (v.admittedFiles + missing.length !== v.eligibleTextFiles) return false;
  const unsupported = v.unsupportedFiles;
  if (new Set(unsupported).size !== unsupported.length) return false;
  for (const p of unsupported) {
    if (!selected.has(p)) return false;
    if (!graphFiles.has(p)) return false;
  }
  if (unsupported.length > v.admittedFiles) return false;
  // disjoint missing vs unsupported
  const missSet = new Set(missing);
  for (const p of unsupported) if (missSet.has(p)) return false;
  for (const p of graphFiles) {
    if (!selected.has(p)) return false;
  }
  return true;
}

function validSource(v: unknown, id: GraphIdentity): v is HostedGraphSource {
  if (!isObj(v)) return false;
  return (
    v.kind === "project-context-artifact" &&
    v.projectId === id.project_id &&
    v.sourceId === id.source_id &&
    v.revisionId === id.revision_id &&
    v.revisionDigest === id.revision_digest &&
    (v.headCommit === null || (typeof v.headCommit === "string" && HEAD.test(v.headCommit)))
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
  allowedPaths: readonly string[],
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
  const allowed = new Set<string>();
  for (const p of allowedPaths) {
    if (!isSafeManifestPath(p) || allowed.has(p)) return null;
    allowed.add(p);
  }
  if (allowed.size < 1 || allowed.size > MAX_GRAPH_PATHS) return null;

  if (!validSource(value.source, id)) return null;
  if (!validCoverageShape(value.coverage)) return null;
  if (value.commit !== null && !(typeof value.commit === "string" && HEAD.test(value.commit)))
    return null;
  if (typeof value.generatedAt !== "string" || Number.isNaN(Date.parse(value.generatedAt)))
    return null;
  if (typeof value.truncated !== "boolean") return null;
  if (!validStats(value.stats)) return null;
  if (
    !isObj(value.stack) ||
    !Array.isArray(value.stack.frameworks) ||
    !Array.isArray(value.stack.packages)
  )
    return null;
  if (!value.stack.frameworks.every(validFramework) || !value.stack.packages.every(validPackage))
    return null;
  if ("languages" in value.stack && value.stack.languages !== undefined) {
    if (!Array.isArray(value.stack.languages) || !value.stack.languages.every(validLanguage))
      return null;
  }
  if (!Array.isArray(value.files) || !Array.isArray(value.symbols) || !Array.isArray(value.edges))
    return null;
  if (!Array.isArray(value.routes) || !Array.isArray(value.tables)) return null;

  if (value.files.length > 5000 || value.symbols.length > 20000 || value.edges.length > 50000)
    return null;
  if (value.routes.length > 5000 || value.tables.length > 5000) return null;

  const filePaths = new Set<string>();
  for (const f of value.files) {
    if (
      !isObj(f) ||
      !isSafeManifestPath(f.path) ||
      !allowed.has(f.path) ||
      typeof f.language !== "string" ||
      !isNonNegInt(f.lines)
    )
      return null;
    if (filePaths.has(f.path)) return null;
    filePaths.add(f.path);
  }
  if (!validCoverage(value.coverage, allowed, filePaths)) return null;

  const ids = new Set<string>();
  for (const s of value.symbols) {
    if (!validSymbol(s, allowed)) return null;
    const sid = (s as { id: string }).id;
    if (ids.has(sid)) return null;
    ids.add(sid);
  }
  for (const r of value.routes) {
    if (!validRoute(r, allowed)) return null;
    const rid = (r as { id: string }).id;
    if (ids.has(rid)) return null;
    ids.add(rid);
  }
  for (const t of value.tables) {
    if (!validTable(t, allowed)) return null;
    const tid = (t as { id: string }).id;
    if (ids.has(tid)) return null;
    ids.add(tid);
  }
  for (const e of value.edges) {
    if (!validEdge(e, ids, filePaths)) return null;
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
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_GRAPH_PATHS) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!isSafeManifestPath(p) || seen.has(p)) return null;
    seen.add(p);
    out.push(p);
  }
  out.sort();
  // preserve sorted deterministic request
  return { project_id, source_id, revision_id, paths: out };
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

export async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<
  | { ok: true; text: string }
  | { ok: false; reason: "aborted" | "too_large" | "invalid" | "network" }
> {
  const len = res.headers.get("content-length");
  if (len) {
    const n = Number(len);
    if (Number.isFinite(n) && n > maxBytes) {
      void res.body?.cancel().catch(() => {});
      return { ok: false, reason: "too_large" };
    }
  }
  if (!res.body) {
    if (signal.aborted) return { ok: false, reason: "aborted" };
    return { ok: true, text: "" };
  }
  if (signal.aborted) {
    void res.body.cancel().catch(() => {});
    return { ok: false, reason: "aborted" };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  let onAbort: (() => void) | null = null;
  const abortP = new Promise<never>((_, rej) => {
    onAbort = () => rej(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    for (;;) {
      if (signal.aborted) throw new Error("aborted");
      const part = await Promise.race([reader.read(), abortP]);
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(part.value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return { ok: false, reason: signal.aborted ? "aborted" : "network" };
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {}
  }
  try {
    const merged = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.byteLength;
    }
    return { ok: true, text: decoder.decode(merged) };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
export function graphCoverageSummary(c: HostedGraphCoverage): string {
  const parts: string[] = [];
  parts.push(`${c.admittedFiles} of ${c.eligibleTextFiles} eligible text files included`);
  if (c.missingEligibleFiles.length)
    parts.push(`${c.missingEligibleFiles.length} missing file body`);
  if (c.skippedFiles) parts.push(`${c.skippedFiles} skipped by analysis`);
  if (c.unsupportedFiles.length)
    parts.push(`${c.unsupportedFiles.length} unsupported for graph analysis`);
  if (c.omissions) parts.push(`${c.omissions} manifest omission${c.omissions === 1 ? "" : "s"}`);
  return parts.join(" · ");
}
