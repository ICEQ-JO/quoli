import {
  type ProjectContextManifest,
  projectContextManifestBytes,
} from "../shared/project-context.ts";
import { redact } from "./redact.ts";

export function manifestWithinBudget(text: string, manifest: ProjectContextManifest): boolean {
  return (
    Buffer.byteLength(text, "utf8") <= 1024 * 1024 &&
    projectContextManifestBytes(manifest) <= 1024 * 1024
  );
}

const FILE_KIND = new Set([
  "tracked",
  "untracked",
  "modified",
  "added",
  "deleted",
  "renamed",
  "conflicted",
  "typechange",
]);
const OMISSION_REASON = new Set([
  "sensitive_name",
  "outside_root",
  "symlink",
  "binary",
  "oversized",
  "unreadable",
  "git_metadata",
  "excluded_policy",
]);

function redactionStable(path: string): boolean {
  // Use existing redact helper; reject secret-shaped values that redact would mask.
  return redact(path) === path;
}
function sensitiveManifestPath(path: string): boolean {
  const parts = path.split("/");
  for (const p of parts) if (p.toLowerCase() === ".git") return true;
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  if (base.startsWith(".env")) return true;
  if (base.startsWith("id_rsa")) return true;
  if (base.startsWith("id_ed25519")) return true;
  if (["credentials", "credentials.json", "secrets", "secrets.json"].includes(base)) return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  return false;
}
function representablePath(path: unknown): path is string {
  if (typeof path !== "string" || !path || [...path].length > 512) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in paths
  if (/[\x00-\x1f\x7f\\:]/.test(path) || path.startsWith("/")) return false;
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return false;
  if (!redactionStable(path)) return false;
  return true;
}
export function isSafeContextFilePath(path: unknown): path is string {
  return representablePath(path) && !sensitiveManifestPath(path);
}
function safeOmissionPath(path: unknown): path is string {
  // Sensitive-name omissions are allowed; secret-shaped/redacted-unstable names are not.
  return representablePath(path);
}

export function isManifest(value: unknown): value is ProjectContextManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort();
  const expected = [
    "files",
    "head_commit",
    "omissions",
    "policy_version",
    "root_kind",
    "schema_version",
    "worktree_state",
  ];
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i])) return false;
  if (v.schema_version !== 1 || v.policy_version !== "project-context-manifest-v1") return false;
  if (v.root_kind !== "git-checkout") return false;
  if (
    !(
      v.head_commit === null ||
      (typeof v.head_commit === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(v.head_commit))
    )
  )
    return false;
  if (!["clean", "dirty", "unknown"].includes(String(v.worktree_state))) return false;
  if (!Array.isArray(v.files) || !Array.isArray(v.omissions)) return false;
  if (v.files.length + v.omissions.length > 5000) return false;
  let total = 0;
  let prev: string | null = null;
  for (const f of v.files) {
    if (!f || typeof f !== "object" || Array.isArray(f)) return false;
    const r = f as Record<string, unknown>;
    const fk = Object.keys(r).sort();
    const fe = ["blob_sha", "kind", "old_path", "path", "size_bytes", "text"];
    if (fk.length !== fe.length || fk.some((k, i) => k !== fe[i])) return false;
    if (!isSafeContextFilePath(r.path) || !FILE_KIND.has(String(r.kind))) return false;
    if (
      prev !== null &&
      !(Buffer.from(prev, "utf8").compare(Buffer.from(r.path as string, "utf8")) < 0)
    )
      return false;
    prev = r.path as string;
    if (
      !(
        r.blob_sha === null ||
        (typeof r.blob_sha === "string" && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(r.blob_sha))
      )
    )
      return false;
    if (
      typeof r.size_bytes !== "number" ||
      !Number.isInteger(r.size_bytes) ||
      r.size_bytes < 0 ||
      r.size_bytes > 512 * 1024
    )
      return false;
    if (typeof r.text !== "boolean") return false;
    if (r.kind === "renamed") {
      if (!isSafeContextFilePath(r.old_path)) return false;
    } else {
      if (r.old_path !== null) return false;
    }
    if (r.kind === "deleted") {
      if (r.text !== false || r.size_bytes !== 0 || r.blob_sha !== null) return false;
    } else {
      if (r.text !== true) return false;
    }
    total += r.size_bytes;
  }
  if (total > 512 * 1024 * 1024) return false;
  prev = null;
  for (const o of v.omissions) {
    if (!o || typeof o !== "object" || Array.isArray(o)) return false;
    const r = o as Record<string, unknown>;
    const ok = Object.keys(r).sort();
    const oe = ["path", "reason"];
    if (ok.length !== oe.length || ok.some((k, i) => k !== oe[i])) return false;
    if (!safeOmissionPath(r.path) || !OMISSION_REASON.has(String(r.reason))) return false;
    if (
      prev !== null &&
      !(Buffer.from(prev, "utf8").compare(Buffer.from(r.path as string, "utf8")) < 0)
    )
      return false;
    prev = r.path as string;
  }
  const fileSet = new Set((v.files as Array<{ path: string }>).map((x) => x.path));
  for (const o of v.omissions as Array<{ path: string }>) if (fileSet.has(o.path)) return false;
  return true;
}
