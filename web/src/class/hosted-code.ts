/** Hosted Code reader helpers. Pure/synthetic-testable; no DOM/React/Supabase. */

import type { ProjectSource } from "./projects.ts";

export const MAX_FILE_BYTES = 524_288;
export const MAX_RENDER_FILES = 200;
export const MAX_MANIFEST_BYTES = 1_048_576;

export type CodeRef = {
  source_id: string;
  revision_id: string | null;
  path: string | null;
};

export type ManifestFile = {
  path: string;
  kind:
    | "tracked"
    | "untracked"
    | "modified"
    | "added"
    | "deleted"
    | "renamed"
    | "conflicted"
    | "typechange";
  blob_sha: string | null;
  size_bytes: number;
  text: boolean;
  old_path: string | null;
};

export type ManifestOmission = {
  path: string;
  reason:
    | "sensitive_name"
    | "outside_root"
    | "symlink"
    | "binary"
    | "oversized"
    | "unreadable"
    | "git_metadata"
    | "excluded_policy";
};

export type Manifest = {
  schema_version: 1;
  policy_version: "project-context-manifest-v1";
  root_kind: "git-checkout";
  head_commit: string | null;
  worktree_state: "clean" | "dirty" | "unknown";
  files: ManifestFile[];
  omissions: ManifestOmission[];
};

export type ManifestRevision = {
  revision_id: string;
  revision_digest: string;
  status: "inventory_ready";
  client_sequence: number;
  client_recorded_at: string;
  received_at: string;
  file_count: number;
  admitted_count: number;
  omission_count: number;
  total_bytes: number;
};

export type ManifestEnvelope = {
  schema_version: 1;
  project_id: string;
  source_id: string;
  revision: ManifestRevision | null;
  manifest: Manifest | null;
};

export type FileReadEnvelope = {
  schema_version: 1;
  project_id: string;
  source_id: string;
  revision_id: string;
  revision_digest: string;
  path: string;
  client_content_sha256: string;
  stored_sha256: string;
  redaction_applied: boolean;
  size_bytes: number;
  admitted_at: string;
  content_text: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{64}$/;
const HEAD = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const ISO_TZ =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;
const KINDS = new Set([
  "tracked",
  "untracked",
  "modified",
  "added",
  "deleted",
  "renamed",
  "conflicted",
  "typechange",
]);
const REASONS = new Set([
  "sensitive_name",
  "outside_root",
  "symlink",
  "binary",
  "oversized",
  "unreadable",
  "git_metadata",
  "excluded_policy",
]);

function isObj(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function hasOnlyKeys(v: Record<string, unknown>, keys: string[]): boolean {
  const k = Object.keys(v);
  return k.length === keys.length && keys.every((x) => k.includes(x));
}
export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}
export function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value);
}
export function isSha(value: unknown): value is string {
  return typeof value === "string" && SHA.test(value);
}
function charLen(value: string): number {
  return Array.from(value).length;
}
function normTs(value: string): string {
  const m = ISO_TZ.exec(value);
  const tz = m?.[8] ?? "";
  return /^[+-]\d{2}$/.test(tz) ? `${value}:00` : value;
}
function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_TZ.exec(value);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const sec = Number(m[6]);
  if (mo < 1 || mo > 12 || h > 23 || mi > 59 || sec > 59) return false;
  const maxDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d < 1 || d > maxDay) return false;
  const t = Date.parse(normTs(value));
  return !Number.isNaN(t);
}
function isSafeInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function isSafeManifestPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (charLen(value) < 1 || charLen(value) > 512) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-char rejection for path safety
  if (/[\x00-\x1f\x7f\\:]/.test(value) || value.startsWith("/")) return false;
  const parts = value.split("/");
  if (parts.length === 0) return false;
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}
function cmpUtf8(a: string, b: string): number {
  const aa = utf8Bytes(a);
  const bb = utf8Bytes(b);
  const len = Math.min(aa.length, bb.length);
  for (let i = 0; i < len; i++) {
    const da = aa[i];
    const db = bb[i];
    if (da !== db) return da - db;
  }
  return aa.length - bb.length;
}
function isWellFormedText(value: string): boolean {
  if (value.includes("\0")) return false;
  // Reject unpaired surrogates.
  const maybe = (value as unknown as { toWellFormed?: () => string }).toWellFormed;
  if (typeof maybe === "function") return value === maybe.call(value);
  return !/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(value);
}

export function parseManifestFile(value: unknown): ManifestFile | null {
  if (!isObj(value)) return null;
  if (!hasOnlyKeys(value, ["path", "kind", "blob_sha", "size_bytes", "text", "old_path"]))
    return null;
  if (!isSafeManifestPath(value.path)) return null;
  if (typeof value.kind !== "string" || !KINDS.has(value.kind)) return null;
  if (value.blob_sha !== null && !(typeof value.blob_sha === "string" && HEAD.test(value.blob_sha)))
    return null;
  if (!isSafeInt(value.size_bytes, 0, MAX_FILE_BYTES)) return null;
  if (typeof value.text !== "boolean") return null;
  if (value.old_path !== null && !isSafeManifestPath(value.old_path)) return null;
  if (value.kind === "renamed") {
    if (value.old_path === null) return null;
  } else if (value.old_path !== null) return null;
  if (value.kind === "deleted") {
    if (value.text !== false || value.size_bytes !== 0 || value.blob_sha !== null) return null;
  }
  return {
    path: value.path,
    kind: value.kind as ManifestFile["kind"],
    blob_sha: value.blob_sha as string | null,
    size_bytes: value.size_bytes,
    text: value.text,
    old_path: value.old_path as string | null,
  };
}

export function parseManifestOmission(value: unknown): ManifestOmission | null {
  if (!isObj(value)) return null;
  if (!hasOnlyKeys(value, ["path", "reason"])) return null;
  if (!isSafeManifestPath(value.path)) return null;
  if (typeof value.reason !== "string" || !REASONS.has(value.reason)) return null;
  return { path: value.path, reason: value.reason as ManifestOmission["reason"] };
}

function sortedUniquePaths(items: { path: string }[]): boolean {
  for (let i = 0; i < items.length; i++) {
    const p = items[i].path;
    const prev = i > 0 ? items[i - 1].path : null;
    if (prev !== null && cmpUtf8(prev, p) >= 0) return false;
  }
  return true;
}

export function parseManifest(value: unknown): Manifest | null {
  if (!isObj(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "schema_version",
      "policy_version",
      "root_kind",
      "head_commit",
      "worktree_state",
      "files",
      "omissions",
    ])
  )
    return null;
  if (value.schema_version !== 1) return null;
  if (value.policy_version !== "project-context-manifest-v1") return null;
  if (value.root_kind !== "git-checkout") return null;
  if (
    value.head_commit !== null &&
    !(typeof value.head_commit === "string" && HEAD.test(value.head_commit))
  )
    return null;
  if (
    value.worktree_state !== "clean" &&
    value.worktree_state !== "dirty" &&
    value.worktree_state !== "unknown"
  )
    return null;
  if (!Array.isArray(value.files) || !Array.isArray(value.omissions)) return null;
  if (value.files.length > 5000 || value.omissions.length > 5000) return null;
  if (value.files.length + value.omissions.length > 5000) return null;
  if (utf8ByteLength(JSON.stringify(value)) > MAX_MANIFEST_BYTES) return null;
  const files: ManifestFile[] = [];
  const omissions: ManifestOmission[] = [];
  const seen = new Set<string>();
  for (const f of value.files) {
    const p = parseManifestFile(f);
    if (!p) return null;
    if (seen.has(p.path)) return null;
    seen.add(p.path);
    files.push(p);
  }
  for (const o of value.omissions) {
    const p = parseManifestOmission(o);
    if (!p) return null;
    if (seen.has(p.path)) return null;
    seen.add(p.path);
    omissions.push(p);
  }
  if (!sortedUniquePaths(files) || !sortedUniquePaths(omissions)) return null;
  return {
    schema_version: 1,
    policy_version: "project-context-manifest-v1",
    root_kind: "git-checkout",
    head_commit: value.head_commit as string | null,
    worktree_state: value.worktree_state,
    files,
    omissions,
  };
}

export function parseManifestRevision(value: unknown): ManifestRevision | null {
  if (!isObj(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "revision_id",
      "revision_digest",
      "status",
      "client_sequence",
      "client_recorded_at",
      "received_at",
      "file_count",
      "admitted_count",
      "omission_count",
      "total_bytes",
    ])
  )
    return null;
  if (!isUuid(value.revision_id)) return null;
  if (!isDigest(value.revision_digest)) return null;
  if (value.status !== "inventory_ready") return null;
  if (!isSafeInt(value.client_sequence, 1, 9007199254740991)) return null;
  if (!isIsoTimestamp(value.client_recorded_at) || !isIsoTimestamp(value.received_at)) return null;
  if (!isSafeInt(value.file_count, 0, 5000)) return null;
  if (!isSafeInt(value.admitted_count, 0, 5000)) return null;
  if (!isSafeInt(value.omission_count, 0, 5000)) return null;
  if (value.file_count !== value.admitted_count + value.omission_count) return null;
  if (!isSafeInt(value.total_bytes, 0, 536_870_912)) return null;
  return {
    revision_id: value.revision_id,
    revision_digest: value.revision_digest,
    status: "inventory_ready",
    client_sequence: value.client_sequence,
    client_recorded_at: value.client_recorded_at,
    received_at: value.received_at,
    file_count: value.file_count,
    admitted_count: value.admitted_count,
    omission_count: value.omission_count,
    total_bytes: value.total_bytes,
  };
}

export function parseManifestEnvelope(
  value: unknown,
  ctx: { project_id: string; source_id: string; revision_id?: string | null },
): ManifestEnvelope | null {
  if (!isObj(value)) return null;
  if (!hasOnlyKeys(value, ["schema_version", "project_id", "source_id", "revision", "manifest"]))
    return null;
  if (value.schema_version !== 1) return null;
  if (!isUuid(value.project_id) || value.project_id !== ctx.project_id) return null;
  if (!isUuid(value.source_id) || value.source_id !== ctx.source_id) return null;
  if ((value.revision === null) !== (value.manifest === null)) return null;
  if (ctx.revision_id && value.revision === null) return null;
  if (value.revision === null) {
    return {
      schema_version: 1,
      project_id: ctx.project_id,
      source_id: ctx.source_id,
      revision: null,
      manifest: null,
    };
  }
  const revision = parseManifestRevision(value.revision);
  const manifest = parseManifest(value.manifest);
  if (!revision || !manifest) return null;
  if (ctx.revision_id && revision.revision_id !== ctx.revision_id) return null;
  if (manifest.files.length !== revision.admitted_count) return null;
  if (manifest.omissions.length !== revision.omission_count) return null;
  const total = manifest.files.reduce((n, f) => n + f.size_bytes, 0);
  if (total !== revision.total_bytes) return null;
  return {
    schema_version: 1,
    project_id: ctx.project_id,
    source_id: ctx.source_id,
    revision,
    manifest,
  };
}

export function parseFileReadEnvelope(
  value: unknown,
  ctx: {
    project_id: string;
    source_id: string;
    revision_id: string;
    path: string;
    revision_digest?: string;
  },
): FileReadEnvelope | null {
  if (!isObj(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "schema_version",
      "project_id",
      "source_id",
      "revision_id",
      "revision_digest",
      "path",
      "client_content_sha256",
      "stored_sha256",
      "redaction_applied",
      "size_bytes",
      "admitted_at",
      "content_text",
    ])
  )
    return null;
  if (value.schema_version !== 1) return null;
  if (!isUuid(value.project_id) || value.project_id !== ctx.project_id) return null;
  if (!isUuid(value.source_id) || value.source_id !== ctx.source_id) return null;
  if (!isUuid(value.revision_id) || value.revision_id !== ctx.revision_id) return null;
  if (!isDigest(value.revision_digest)) return null;
  if (ctx.revision_digest && value.revision_digest !== ctx.revision_digest) return null;
  if (!isSafeManifestPath(value.path) || value.path !== ctx.path) return null;
  if (!isSha(value.client_content_sha256) || !isSha(value.stored_sha256)) return null;
  if (typeof value.redaction_applied !== "boolean") return null;
  if (!isSafeInt(value.size_bytes, 0, MAX_FILE_BYTES)) return null;
  if (!isIsoTimestamp(value.admitted_at)) return null;
  if (typeof value.content_text !== "string") return null;
  if (!isWellFormedText(value.content_text)) return null;
  const bytes = utf8ByteLength(value.content_text);
  if (bytes !== value.size_bytes || bytes > MAX_FILE_BYTES) return null;
  if (value.redaction_applied === false && value.client_content_sha256 !== value.stored_sha256)
    return null;
  return {
    schema_version: 1,
    project_id: ctx.project_id,
    source_id: ctx.source_id,
    revision_id: ctx.revision_id,
    revision_digest: value.revision_digest,
    path: ctx.path,
    client_content_sha256: value.client_content_sha256,
    stored_sha256: value.stored_sha256,
    redaction_applied: value.redaction_applied,
    size_bytes: value.size_bytes,
    admitted_at: value.admitted_at,
    content_text: value.content_text,
  };
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export async function sha256Hex(text: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const bytes = new TextEncoder().encode(text);
  const digest = await subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function sameCodeRef(a: CodeRef | null, b: CodeRef | null): boolean {
  if (!a || !b) return a === b;
  return a.source_id === b.source_id && a.revision_id === b.revision_id && a.path === b.path;
}

export function readCodeRef(search: string): CodeRef | null {
  const sp = new URLSearchParams(search);
  const source = sp.get("code_source");
  const revision = sp.get("code_revision");
  const path = sp.get("code_path");
  if (!source && !revision && !path) return null;
  if (!source || !isUuid(source)) return null;
  if (revision !== null && !isUuid(revision)) return null;
  if (path !== null && !isSafeManifestPath(path)) return null;
  // revision is required when path is selected; path requires revision.
  if (path && !revision) return null;
  return { source_id: source, revision_id: revision, path };
}

export function withCodeRef(url: URL, ref: CodeRef | null): URL {
  const next = new URL(url.toString());
  next.searchParams.delete("code_source");
  next.searchParams.delete("code_revision");
  next.searchParams.delete("code_path");
  if (ref) {
    next.searchParams.set("code_source", ref.source_id);
    if (ref.revision_id) next.searchParams.set("code_revision", ref.revision_id);
    if (ref.revision_id && ref.path) next.searchParams.set("code_path", ref.path);
  }
  return next;
}

export function hasCodeParams(search: string): boolean {
  const sp = new URLSearchParams(search);
  return sp.has("code_source") || sp.has("code_revision") || sp.has("code_path");
}

export function codeRefForSource(sourceId: string): CodeRef {
  return { source_id: sourceId, revision_id: null, path: null };
}

export function codeRefForFile(sourceId: string, revisionId: string, path: string): CodeRef {
  return { source_id: sourceId, revision_id: revisionId, path };
}

export function eligibleFiles(manifest: Manifest): ManifestFile[] {
  return manifest.files.filter(
    (f) => f.text && f.kind !== "deleted" && f.size_bytes <= MAX_FILE_BYTES,
  );
}

export function filterManifestFiles(files: ManifestFile[], query: string): ManifestFile[] {
  const q = query.trim().toLowerCase();
  if (!q) return files;
  return files.filter((f) => f.path.toLowerCase().includes(q));
}

export function sourceLabel(source: ProjectSource): string {
  const short = source.source_id.slice(0, 8);
  return source.state === "revoked" ? `Revoked source ${short}` : `Connected source ${short}`;
}

export function missingFileMessage(err: unknown): boolean {
  if (!isObj(err)) return false;
  const code = err.code;
  const msg = err.message;
  // Supabase/PostgREST may surface P0002 / 404 / "file not found"; keep generic match.
  return (
    code === "P0002" || (typeof msg === "string" && msg.toLowerCase().includes("file not found"))
  );
}

export function redactionLabel(applied: boolean): string {
  return applied
    ? "Server redaction changed stored text before persistence."
    : "No server redaction change was recorded; this is not proof no secret exists.";
}

export function hashVerifyLabel(args: {
  computed: string | null;
  stored: string;
  client: string;
  redactionApplied: boolean;
}): { tone: "ok" | "warn" | "muted"; text: string } {
  if (!args.computed) {
    return {
      tone: "muted",
      text: "Stored-text hash could not be computed in this browser; not verified.",
    };
  }
  if (args.computed !== args.stored) {
    return {
      tone: "warn",
      text: "Stored-text hash mismatch: the displayed text does not match the stored hash.",
    };
  }
  if (args.redactionApplied && args.client !== args.stored) {
    return {
      tone: "ok",
      text: "Stored-text hash matches. Client hash differs because server redaction changed the stored text.",
    };
  }
  if (!args.redactionApplied && args.client === args.stored && args.computed === args.client) {
    return { tone: "ok", text: "Stored-text hash matches the recorded client hash." };
  }
  return { tone: "ok", text: "Stored-text hash matches the stored hash." };
}
