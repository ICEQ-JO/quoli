import type { InfraMap } from "../shared/model.ts";
import {
  type ArtifactFileEnvelope,
  type ArtifactManifestEnvelope,
  validateArtifactInput,
} from "./codegraph/artifact-source.ts";
import { detectInfra } from "./infra.ts";

export interface ArtifactInfraMap extends InfraMap {
  source: {
    kind: "project-context-artifact";
    projectId: string;
    sourceId: string;
    revisionId: string;
    revisionDigest: string;
    headCommit: string | null;
  };
  coverage: {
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
}

// Conservative catalog for coverage notes only (not detector parity).
const CONFIG_NAME =
  /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$|(^|\/)Dockerfile(\.[\w-]+)?$|(^|\/)vercel\.json$|(^|\/)netlify\.toml$|(^|\/)railway\.(json|toml)$|(^|\/)fly\.toml$|(^|\/)wrangler\.(toml|jsonc?)$|(^|\/)serverless\.ya?ml$|(^|\/)render\.ya?ml$|(^|\/)package\.json$|\.tf$|^\.github\/workflows\/[^/]+\.ya?ml$/;

function isConfigCandidate(path: string): boolean {
  return CONFIG_NAME.test(path);
}

function evidencePath(evidence: string, admitted: ReadonlySet<string>): string | null {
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

function collectEvidenceFiles(map: InfraMap, admitted: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const s of map.services) {
    const p = evidencePath(s.evidence, admitted);
    if (p) out.add(p);
    else if (s.evidence !== "added by you") {
      throw new Error("Infra evidence references a non-admitted file");
    }
  }
  return [...out].sort();
}

export function buildInfraFromArtifact(
  manifestEnvelope: ArtifactManifestEnvelope,
  fileEnvelopes: ArtifactFileEnvelope[],
): ArtifactInfraMap {
  const v = validateArtifactInput(manifestEnvelope, fileEnvelopes);

  // Only actually admitted texts are visible to the detector. No manifest-only names.
  const list = [...v.files.keys()].sort();
  const read = (path: string): string | null => v.files.get(path) ?? null;
  const map = detectInfra({ list, read });

  const admitted = new Set(v.files.keys());
  const evidenceFiles = collectEvidenceFiles(map, admitted);

  const admittedConfigFiles = list.filter(isConfigCandidate);
  const evidenceSet = new Set(evidenceFiles);
  const admittedConfigWithoutEvidence = admittedConfigFiles.filter((p) => !evidenceSet.has(p));

  const notes: string[] = [];
  notes.push(
    "Static config facts only: no Docker runtime inspection, no Git/network/source filesystem reads, no command execution, no live metrics or provider API calls.",
  );
  notes.push(
    "Detector reads known config names; most are shallow-scanned (<=3 path segments) while render/Terraform/workflows follow their own detector rules. Unknown or deeper config is not analyzed.",
  );
  if (v.coverage.omissions > 0) {
    notes.push("Manifest reports omitted paths; omitted config cannot be analyzed.");
  }
  if (v.coverage.missingEligibleFiles.length > 0) {
    notes.push(
      "Some manifest-eligible text files were not admitted; missing config may leave the map incomplete.",
    );
  }
  if (admittedConfigWithoutEvidence.length > 0) {
    notes.push(
      "Some admitted config-name candidates produced no evidence (unrecognized content, unsupported shape, shallow-scan skip, or no detectable facts); presence does not mean fully understood.",
    );
  }
  if (map.services.length === 0) {
    notes.push(
      "No infrastructure facts were detected from admitted config. This is not proof the repository has no infrastructure.",
    );
  }
  if (map.services.some((s) => s.basis === "inferred")) {
    notes.push(
      "Some services/links are inferred from conventions (for example dependency names or deploy steps) and are not deployment proof.",
    );
  }

  // Safety: never expose live metrics/state/URLs/manual ownership from artifact path.
  for (const s of map.services) {
    s.metrics = null;
    s.url = null;
    s.manual = null;
  }

  return {
    ...map,
    source: {
      kind: "project-context-artifact",
      projectId: v.projectId,
      sourceId: v.sourceId,
      revisionId: v.revisionId,
      revisionDigest: v.revisionDigest,
      headCommit: v.headCommit,
    },
    coverage: {
      manifestFiles: v.coverage.manifestFiles,
      omissions: v.coverage.omissions,
      eligibleTextFiles: v.coverage.eligibleTextFiles,
      admittedFiles: v.coverage.admittedFiles,
      missingEligibleFiles: v.coverage.missingEligibleFiles,
      admittedConfigFiles,
      evidenceFiles,
      admittedConfigWithoutEvidence,
      notes,
    },
  };
}
