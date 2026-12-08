import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { CodeGraph } from "../../shared/model.ts";
import { isManifest, manifestWithinBudget } from "../project-context-manifest.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_FILES = 32;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

export interface ArtifactManifestEnvelope {
  project_id: string;
  source_id: string;
  revision: {
    revision_id: string;
    revision_digest: string;
    manifest_hash?: string;
    status?: string;
    client_sequence?: number;
    client_recorded_at?: string;
  };
  manifest: unknown;
}

export interface ArtifactFileEnvelope {
  project_id: string;
  source_id: string;
  revision_id: string;
  revision_digest: string;
  path: string;
  content_text: string;
  client_content_sha256: string;
  stored_sha256: string;
  redaction_applied?: boolean;
  size_bytes: number;
}

export interface ArtifactCodeGraph extends CodeGraph {
  source: {
    kind: "project-context-artifact";
    projectId: string;
    sourceId: string;
    revisionId: string;
    revisionDigest: string;
    manifestHash: string | null;
    headCommit: string | null;
  };
  coverage: {
    manifestFiles: number;
    omissions: number;
    eligibleTextFiles: number;
    admittedFiles: number;
    missingEligibleFiles: string[];
    unavailableReason: string | null;
  };
}

function err(msg: string): never {
  throw new Error(msg);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function assertUuid(v: unknown, name: string): string {
  if (typeof v !== "string" || !UUID.test(v)) err(`Invalid ${name}`);
  return v;
}
function assertDigest(v: unknown, name: string): string {
  if (typeof v !== "string" || !DIGEST.test(v)) err(`Invalid ${name}`);
  return v;
}

function isSafePath(path: unknown): path is string {
  if (typeof path !== "string" || !path || [...path].length > 512) return false;
  if (isAbsolute(path) || path.includes("\\") || path.includes("\0")) return false;
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars
  if (/[\x00-\x1f\x7f:]/.test(path)) return false;
  return true;
}

function isWellFormedString(s: string): boolean {
  const maybe = (s as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybe === "function") return maybe.call(s);
  // fallback: unpaired surrogates
  return !/\uD800[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    s,
  );
}

export function validateArtifactInput(
  manifestEnvelope: ArtifactManifestEnvelope,
  fileEnvelopes: ArtifactFileEnvelope[],
): {
  projectId: string;
  sourceId: string;
  revisionId: string;
  revisionDigest: string;
  manifestHash: string | null;
  headCommit: string | null;
  manifest: import("../../shared/project-context.ts").ProjectContextManifest;
  files: Map<string, string>;
  coverage: ArtifactCodeGraph["coverage"];
} {
  const projectId = assertUuid(manifestEnvelope?.project_id, "project_id");
  const sourceId = assertUuid(manifestEnvelope?.source_id, "source_id");
  const revisionId = assertUuid(manifestEnvelope?.revision?.revision_id, "revision_id");
  const revisionDigest = assertDigest(
    manifestEnvelope?.revision?.revision_digest,
    "revision_digest",
  );
  const manifestHash =
    manifestEnvelope?.revision?.manifest_hash == null
      ? null
      : assertDigest(manifestEnvelope.revision.manifest_hash, "manifest_hash");
  if (!isManifest(manifestEnvelope.manifest)) err("Invalid manifest");
  const manifest = manifestEnvelope.manifest;
  const manifestText = JSON.stringify(manifest);
  if (!manifestWithinBudget(manifestText, manifest)) err("Manifest exceeds limit");
  // Do not compare local compact manifest hash to server canonical digest.
  if (manifestHash !== null) {
    const local = `sha256:${sha256(manifestText)}`;
    // manifest_hash, when present, must be a plausible digest for this manifest.
    if (local !== manifestHash) err("Manifest hash mismatch");
  }

  const headCommit = manifest.head_commit;
  const eligible = new Set(
    manifest.files
      .filter((f) => f.kind !== "deleted" && f.text && isSafePath(f.path))
      .map((f) => f.path),
  );

  if (!Array.isArray(fileEnvelopes)) err("Invalid file envelopes");
  if (fileEnvelopes.length > MAX_FILES) err("Too many file envelopes");

  const files = new Map<string, string>();
  let total = 0;
  for (const env of fileEnvelopes) {
    if (!env || typeof env !== "object") err("Invalid file envelope");
    if (env.project_id !== projectId) err("File envelope identity mismatch");
    if (env.source_id !== sourceId) err("File envelope identity mismatch");
    if (env.revision_id !== revisionId) err("File envelope revision mismatch");
    if (env.revision_digest !== revisionDigest) err("File envelope revision mismatch");
    if (!isSafePath(env.path)) err("Invalid file path");
    if (!eligible.has(env.path)) err("File path is not eligible in manifest");
    if (files.has(env.path)) err("Duplicate file envelope path");
    if (typeof env.content_text !== "string") err("Invalid file content");
    if (!isWellFormedString(env.content_text)) err("Invalid file content");
    if (env.content_text.includes("\0")) err("Invalid file content");
    const bytes = Buffer.byteLength(env.content_text, "utf8");
    if (bytes > MAX_FILE_BYTES) err("File content exceeds limit");
    if (typeof env.size_bytes !== "number" || env.size_bytes !== bytes) err("File size mismatch");
    if (typeof env.client_content_sha256 !== "string" || !HEX64.test(env.client_content_sha256))
      err("Invalid file hash");
    if (typeof env.stored_sha256 !== "string" || !HEX64.test(env.stored_sha256))
      err("Invalid file hash");
    const actual = sha256(env.content_text);
    if (actual !== env.stored_sha256) err("File hash mismatch");
    if (actual !== env.client_content_sha256 && env.redaction_applied === false)
      err("File hash mismatch");
    total += bytes;
    if (total > MAX_TOTAL_BYTES) err("Aggregate file content exceeds limit");
    files.set(env.path, env.content_text);
  }

  const missingEligibleFiles = [...eligible].filter((p) => !files.has(p)).sort();
  return {
    projectId,
    sourceId,
    revisionId,
    revisionDigest,
    manifestHash,
    headCommit,
    manifest,
    files,
    coverage: {
      manifestFiles: manifest.files.length,
      omissions: manifest.omissions.length,
      eligibleTextFiles: eligible.size,
      admittedFiles: files.size,
      missingEligibleFiles,
      unavailableReason:
        missingEligibleFiles.length > 0 || manifest.omissions.length > 0
          ? "partial artifact: some eligible files are missing or omitted"
          : null,
    },
  };
}
