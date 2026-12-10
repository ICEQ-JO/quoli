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

const CONFIG_NAME =
  /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$|(^|\/)Dockerfile(\.[\w-]+)?$|(^|\/)vercel\.json$|(^|\/)netlify\.toml$|(^|\/)railway\.(json|toml)$|(^|\/)fly\.toml$|(^|\/)wrangler\.(toml|jsonc?)$|(^|\/)serverless\.ya?ml$|(^|\/)render\.ya?ml$|(^|\/)package\.json$|\.tf$|^\.github\/workflows\/[^/]+\.ya?ml$/;
const SHALLOW = (p: string) => p.split("/").length <= 3;

function isSupportedConfigPath(path: string): boolean {
  if (!CONFIG_NAME.test(path)) return false;
  // Mirrors detector: render/tf/workflows are not shallow-limited; others are.
  if (/(^|\/)render\.ya?ml$/.test(path)) return true;
  if (path.endsWith(".tf")) return true;
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return true;
  return SHALLOW(path);
}

function evidencePath(evidence: string): string | null {
  if (evidence === "added by you") return null;
  const idx = evidence.indexOf(" → ");
  return idx >= 0 ? evidence.slice(0, idx) : evidence;
}

function collectEvidenceFiles(map: InfraMap): string[] {
  const out = new Set<string>();
  for (const s of map.services) {
    const p = evidencePath(s.evidence);
    if (p) out.add(p);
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

  const evidenceFiles = collectEvidenceFiles(map);
  const admitted = new Set(v.files.keys());
  for (const p of evidenceFiles) {
    if (!admitted.has(p)) throw new Error("Infra evidence references a non-admitted file");
  }
  // Also ensure service sourceDir/ids don't imply source fs; detector only derives from admitted paths.
  // Evidence is the provenance claim we expose.

  const admittedConfigFiles = list.filter(isSupportedConfigPath);
  const evidenceSet = new Set(evidenceFiles);
  const admittedConfigWithoutEvidence = admittedConfigFiles.filter((p) => !evidenceSet.has(p));

  const notes: string[] = [];
  notes.push(
    "Static config facts only: no Docker runtime inspection, no Git/network/source filesystem reads, no command execution, no live metrics or provider API calls.",
  );
  notes.push(
    "Detector reads known shallow config names (most <=3 path segments; render.tf/workflows follow their own detector rules). Unknown or deeper config is not analyzed.",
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
      "Some admitted detector-supported config files produced no evidence (unrecognized content, unsupported shape, or no detectable facts); presence does not mean fully understood.",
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
