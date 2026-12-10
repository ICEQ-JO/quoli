/** Pure helpers for hosted artifact infra requests/rendering. No DOM/React/Supabase. */

import type { Basis, InfraMap, Link, Service, ServiceKind } from "../../../shared/model.ts";
import { isSafeManifestPath } from "./hosted-code.ts";

export const MAX_INFRA_PATHS = 32;
export const MAX_INFRA_RESPONSE_BYTES = 2 * 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEAD = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const SERVICE_KINDS = new Set<ServiceKind>([
  "web",
  "api",
  "worker",
  "database",
  "cache",
  "queue",
  "container",
  "function",
  "pipeline",
  "external",
]);
const LINK_KINDS = new Set(["depends_on", "calls", "deploys"]);
const BASIS = new Set<Basis>(["recorded", "derived", "inferred"]);

export type HostedInfraSource = {
  kind: "project-context-artifact";
  projectId: string;
  sourceId: string;
  revisionId: string;
  revisionDigest: string;
  headCommit: string | null;
};

export type HostedInfraCoverage = {
  manifestFiles: number;
  omissions: number;
  eligibleTextFiles: number;
  admittedFiles: number;
  missingEligibleFiles: string[];
  admittedConfigFiles: string[];
  evidenceFiles: string[];
  admittedConfigWithoutEvidence: string[];
  notes: string[];
};

export type HostedArtifactInfra = InfraMap & {
  source: HostedInfraSource;
  coverage: HostedInfraCoverage;
};

export type InfraIdentity = {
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

export function evidencePath(evidence: string, admitted: ReadonlySet<string>): string | null {
  if (typeof evidence !== "string" || evidence.length === 0) return null;
  if (evidence === "added by you") return null;
  if (admitted.has(evidence)) return evidence;
  const sep = " → ";
  let best: string | null = null;
  let pos = evidence.indexOf(sep);
  while (pos !== -1) {
    const candidate = evidence.slice(0, pos);
    if (admitted.has(candidate) && (best === null || candidate.length > best.length))
      best = candidate;
    pos = evidence.indexOf(sep, pos + sep.length);
  }
  return best;
}

function validPorts(v: unknown): v is string[] {
  return (
    Array.isArray(v) && v.every((p) => typeof p === "string" && p.length > 0 && p.length <= 128)
  );
}

function validService(v: unknown, admitted: Set<string>): v is Service {
  if (!isObj(v)) return false;
  // IDs can include disambiguated legal config paths (up to 512 codepoints) plus a prefix.
  if (typeof v.id !== "string" || v.id.length === 0 || v.id.length > 1024) return false;
  if (typeof v.name !== "string" || v.name.length === 0 || v.name.length > 256) return false;
  if (typeof v.kind !== "string" || !SERVICE_KINDS.has(v.kind as ServiceKind)) return false;
  if (typeof v.platform !== "string" || v.platform.length === 0 || v.platform.length > 256)
    return false;
  if (
    v.sourceDir !== null &&
    (typeof v.sourceDir !== "string" || v.sourceDir.length === 0 || v.sourceDir.length > 512)
  )
    return false;
  if (!validPorts(v.ports)) return false;
  if (typeof v.basis !== "string" || !BASIS.has(v.basis as Basis)) return false;
  if (typeof v.evidence !== "string" || v.evidence.length === 0 || v.evidence.length > 1024)
    return false;
  // artifact path must never expose live metrics/state/URLs/manual ownership
  if (v.metrics !== null) return false;
  if (v.url !== null) return false;
  if (v.manual !== null) return false;
  // evidence must resolve to an admitted selected path (or not be a fake admitted marker)
  const ep = evidencePath(v.evidence, admitted);
  if (!ep) return false;
  return true;
}

function validLink(v: unknown, serviceIds: Set<string>): v is Link {
  if (!isObj(v)) return false;
  if (typeof v.from !== "string" || !serviceIds.has(v.from)) return false;
  if (typeof v.to !== "string" || !serviceIds.has(v.to)) return false;
  if (typeof v.kind !== "string" || !LINK_KINDS.has(v.kind)) return false;
  if (typeof v.basis !== "string" || !BASIS.has(v.basis as Basis)) return false;
  return true;
}

function validCoverageShape(v: unknown): v is HostedInfraCoverage {
  if (!isObj(v)) return false;
  if (
    !(
      isNonNegInt(v.manifestFiles) &&
      isNonNegInt(v.omissions) &&
      isNonNegInt(v.eligibleTextFiles) &&
      isNonNegInt(v.admittedFiles)
    )
  )
    return false;
  if (!(isStrArray(v.missingEligibleFiles) && v.missingEligibleFiles.every(isSafeManifestPath)))
    return false;
  if (!(isStrArray(v.admittedConfigFiles) && v.admittedConfigFiles.every(isSafeManifestPath)))
    return false;
  if (!(isStrArray(v.evidenceFiles) && v.evidenceFiles.every(isSafeManifestPath))) return false;
  if (
    !(
      isStrArray(v.admittedConfigWithoutEvidence) &&
      v.admittedConfigWithoutEvidence.every(isSafeManifestPath)
    )
  )
    return false;
  if (!(Array.isArray(v.notes) && v.notes.every((n) => typeof n === "string" && n.length > 0)))
    return false;
  return true;
}

function validCoverage(v: HostedInfraCoverage, selected: Set<string>): boolean {
  if (v.manifestFiles > 5000 || v.eligibleTextFiles > 5000) return false;
  if (v.manifestFiles + v.omissions > 5000) return false;
  if (v.eligibleTextFiles > v.manifestFiles) return false;
  if (v.admittedFiles > v.eligibleTextFiles) return false;
  if (v.admittedFiles > selected.size) return false;
  if (v.admittedFiles + v.missingEligibleFiles.length !== v.eligibleTextFiles) return false;
  if (v.evidenceFiles.length > v.admittedFiles) return false;
  if (v.admittedConfigFiles.length > v.admittedFiles) return false;
  if (new Set(v.missingEligibleFiles).size !== v.missingEligibleFiles.length) return false;
  if (new Set(v.admittedConfigFiles).size !== v.admittedConfigFiles.length) return false;
  if (new Set(v.evidenceFiles).size !== v.evidenceFiles.length) return false;
  if (new Set(v.admittedConfigWithoutEvidence).size !== v.admittedConfigWithoutEvidence.length)
    return false;
  const missingSet = new Set(v.missingEligibleFiles);
  for (const p of v.evidenceFiles) {
    if (!selected.has(p) || missingSet.has(p)) return false;
  }
  for (const p of v.admittedConfigFiles) {
    if (!selected.has(p) || missingSet.has(p)) return false;
  }
  const configSet = new Set(v.admittedConfigFiles);
  for (const p of v.admittedConfigWithoutEvidence) {
    if (!configSet.has(p) || missingSet.has(p)) return false;
  }
  const evidenceSet = new Set(v.evidenceFiles);
  for (const p of v.admittedConfigWithoutEvidence) if (evidenceSet.has(p)) return false;
  // evidenceFiles are admitted files that produced evidence; config-name catalog is conservative.
  return true;
}

function validSource(v: unknown, id: InfraIdentity): v is HostedInfraSource {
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

export function parseHostedInfraResponse(
  value: unknown,
  id: InfraIdentity,
  allowedPaths: readonly string[],
): HostedArtifactInfra | null {
  if (!isObj(value)) return null;
  if (
    !UUID.test(id.project_id) ||
    !UUID.test(id.source_id) ||
    !UUID.test(id.revision_id) ||
    !DIGEST.test(id.revision_digest)
  )
    return null;
  const allowed = new Set<string>();
  for (const p of allowedPaths) {
    if (!isSafeManifestPath(p) || allowed.has(p)) return null;
    allowed.add(p);
  }
  if (allowed.size < 1 || allowed.size > MAX_INFRA_PATHS) return null;

  if (!validSource(value.source, id)) return null;
  if (!validCoverageShape(value.coverage)) return null;
  if (!validCoverage(value.coverage, allowed)) return null;
  if (!Array.isArray(value.services) || !Array.isArray(value.links)) return null;
  if (value.services.length > 500 || value.links.length > 2000) return null;

  const serviceIds = new Set<string>();
  const services: Service[] = [];
  for (const s of value.services) {
    if (!validService(s, allowed)) return null;
    if (serviceIds.has(s.id)) return null;
    serviceIds.add(s.id);
    services.push(s);
  }
  const links: Link[] = [];
  const linkKeys = new Set<string>();
  for (const l of value.links) {
    if (!validLink(l, serviceIds)) return null;
    const k = `${l.from}\0${l.to}\0${l.kind}`;
    if (linkKeys.has(k)) return null;
    linkKeys.add(k);
    links.push(l);
  }

  // ensure evidenceFiles cover all service evidences that resolve to a path
  const evidenceSet = new Set(value.coverage.evidenceFiles);
  for (const s of services) {
    const ep = evidencePath(s.evidence, allowed);
    if (!ep || !evidenceSet.has(ep)) return null;
  }

  return {
    services,
    links,
    source: value.source as HostedInfraSource,
    coverage: value.coverage,
  };
}

export function toggleInfraPath(selected: string[], path: string, eligible: Set<string>): string[] {
  if (!eligible.has(path) || !isSafeManifestPath(path)) return selected;
  if (selected.includes(path)) return selected.filter((p) => p !== path);
  if (selected.length >= MAX_INFRA_PATHS) return selected;
  return [...selected, path].sort();
}

export function pruneInfraSelection(selected: string[], eligible: Set<string>): string[] {
  const out: string[] = [];
  for (const p of selected) {
    if (eligible.has(p) && isSafeManifestPath(p) && !out.includes(p)) out.push(p);
  }
  out.sort();
  return out.slice(0, MAX_INFRA_PATHS);
}

export function infraRequestBody(id: {
  project_id: string;
  source_id: string;
  revision_id: string;
  paths: string[];
}): { project_id: string; source_id: string; revision_id: string; paths: string[] } | null {
  const { project_id, source_id, revision_id, paths } = id;
  if (!UUID.test(project_id) || !UUID.test(source_id) || !UUID.test(revision_id)) return null;
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_INFRA_PATHS) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!isSafeManifestPath(p) || seen.has(p)) return null;
    seen.add(p);
    out.push(p);
  }
  out.sort();
  return { project_id, source_id, revision_id, paths: out };
}

export function sameInfraIdentity(a: InfraIdentity | null, b: InfraIdentity | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.project_id === b.project_id &&
    a.source_id === b.source_id &&
    a.revision_id === b.revision_id &&
    a.revision_digest === b.revision_digest
  );
}

export function infraCoverageSummary(c: HostedInfraCoverage): string {
  const parts: string[] = [];
  parts.push(`${c.admittedFiles} of ${c.eligibleTextFiles} eligible text files included`);
  if (c.missingEligibleFiles.length)
    parts.push(`${c.missingEligibleFiles.length} missing file body`);
  if (c.admittedConfigFiles.length)
    parts.push(
      `${c.admittedConfigFiles.length} admitted config-name file${c.admittedConfigFiles.length === 1 ? "" : "s"}`,
    );
  if (c.admittedConfigWithoutEvidence.length)
    parts.push(
      `${c.admittedConfigWithoutEvidence.length} config file${c.admittedConfigWithoutEvidence.length === 1 ? "" : "s"} without evidence`,
    );
  if (c.omissions) parts.push(`${c.omissions} manifest omission${c.omissions === 1 ? "" : "s"}`);
  return parts.join(" · ");
}
