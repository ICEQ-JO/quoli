import { createHash } from "node:crypto";
import type { CodeGraph } from "../../shared/model.ts";
import {
  isManifest,
  isSafeContextFilePath,
  manifestWithinBudget,
} from "../project-context-manifest.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MAX_FILES = 32;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;

/** Projection of the real admitted-manifest RPC fields needed by the graph adapter. */
export interface ArtifactManifestEnvelope {
  project_id: string;
  source_id: string;
  revision: {
    revision_id: string;
    revision_digest: string;
  };
  manifest: unknown;
}

/** Projection of real admitted-file read RPC fields needed by the graph adapter. */
export interface ArtifactFileEnvelope {
  project_id: string;
  source_id: string;
  revision_id: string;
  revision_digest: string;
  path: string;
  content_text: string;
  client_content_sha256: string;
  stored_sha256: string;
  redaction_applied: boolean;
  size_bytes: number;
}

export interface ArtifactCodeGraph extends CodeGraph {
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
    skippedFiles: number;
    unsupportedFiles: string[];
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

export function validateArtifactInput(
  manifestEnvelope: ArtifactManifestEnvelope,
  fileEnvelopes: ArtifactFileEnvelope[],
): {
  projectId: string;
  sourceId: string;
  revisionId: string;
  revisionDigest: string;
  headCommit: string | null;
  manifest: import("../../shared/project-context.ts").ProjectContextManifest;
  files: Map<string, string>;
  coverage: Pick<
    ArtifactCodeGraph["coverage"],
    "manifestFiles" | "omissions" | "eligibleTextFiles" | "admittedFiles" | "missingEligibleFiles"
  >;
} {
  const projectId = assertUuid(manifestEnvelope?.project_id, "project_id");
  const sourceId = assertUuid(manifestEnvelope?.source_id, "source_id");
  const revisionId = assertUuid(manifestEnvelope?.revision?.revision_id, "revision_id");
  const revisionDigest = assertDigest(
    manifestEnvelope?.revision?.revision_digest,
    "revision_digest",
  );
  if (!isManifest(manifestEnvelope.manifest)) err("Invalid manifest");
  const manifest = manifestEnvelope.manifest;
  const manifestText = JSON.stringify(manifest);
  if (!manifestWithinBudget(manifestText, manifest)) err("Manifest exceeds limit");
  // Never compare revision_digest to compact JSON.

  const headCommit = manifest.head_commit;
  const eligible = new Set(
    manifest.files
      .filter((f) => f.kind !== "deleted" && f.text && isSafeContextFilePath(f.path))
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
    if (!isSafeContextFilePath(env.path)) err("Invalid file path");
    if (!eligible.has(env.path)) err("File path is not eligible in manifest");
    if (files.has(env.path)) err("Duplicate file envelope path");
    if (typeof env.content_text !== "string") err("Invalid file content");
    if (!(env.content_text as unknown as { isWellFormed(): boolean }).isWellFormed())
      err("Invalid file content");
    if (env.content_text.includes("\0")) err("Invalid file content");
    const bytes = Buffer.byteLength(env.content_text, "utf8");
    if (bytes > MAX_FILE_BYTES) err("File content exceeds limit");
    if (typeof env.size_bytes !== "number" || env.size_bytes !== bytes) err("File size mismatch");
    if (typeof env.redaction_applied !== "boolean") err("Invalid redaction_applied");
    if (typeof env.client_content_sha256 !== "string" || !HEX64.test(env.client_content_sha256))
      err("Invalid file hash");
    if (typeof env.stored_sha256 !== "string" || !HEX64.test(env.stored_sha256))
      err("Invalid file hash");
    const actual = sha256(env.content_text);
    if (actual !== env.stored_sha256) err("File hash mismatch");
    if (env.redaction_applied === false) {
      if (env.client_content_sha256 !== env.stored_sha256) err("File hash mismatch");
    } else {
      if (env.client_content_sha256 === env.stored_sha256) err("File hash mismatch");
    }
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
    headCommit,
    manifest,
    files,
    coverage: {
      manifestFiles: manifest.files.length,
      omissions: manifest.omissions.length,
      eligibleTextFiles: eligible.size,
      admittedFiles: files.size,
      missingEligibleFiles,
    },
  };
}
