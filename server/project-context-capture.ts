import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import {
  PROJECT_CONTEXT_MAX_FILE_BYTES,
  PROJECT_CONTEXT_MAX_FILES,
  PROJECT_CONTEXT_MAX_MANIFEST_BYTES,
  PROJECT_CONTEXT_MAX_TOTAL_BYTES,
  PROJECT_CONTEXT_POLICY_VERSION,
  PROJECT_CONTEXT_SCHEMA_VERSION,
  type ProjectContextFile,
  type ProjectContextFileKind,
  type ProjectContextManifest,
  type ProjectContextOmission,
  type ProjectContextOmissionReason,
  type ProjectContextWorktreeState,
} from "../shared/project-context.ts";
import { validateRepo } from "./connect.ts";
import { git } from "./ingest.ts";
import { nativePath } from "./paths.ts";
import { redact } from "./redact.ts";

type GitEnv = { GIT_DIR?: string; GIT_WORK_TREE?: string; GIT_INDEX_FILE?: string };
const GIT_ENV: GitEnv = { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined };

function runGit(root: string, args: string[], max = 16 * 1024 * 1024): Buffer {
  return execFileSync("git", args, {
    cwd: root,
    env: { ...process.env, ...GIT_ENV },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    maxBuffer: max,
  });
}

function gitText(root: string, args: string[], max?: number): string | null {
  try {
    return runGit(root, args, max).toString("utf8").trim();
  } catch {
    return null;
  }
}

function gitNul(root: string, args: string[], max?: number): string[] | null {
  let out: Buffer;
  try {
    out = runGit(root, args, max);
  } catch {
    return null;
  }
  if (out.length === 0) return [];
  // git -z output ends with NUL
  const raw = out.toString("utf8");
  const parts = raw.split("\0");
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function cmpUtf8(a: string, b: string): number {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.compare(bb);
}

function hasControlOrUnsafe(path: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in paths
  return /[\x00-\x1f\x7f\\:]/.test(path) || path.startsWith("/");
}

function segments(path: string): string[] {
  return path.split("/");
}

function validPathShape(path: string): boolean {
  if (!path || path.length > 512) return false;
  if (hasControlOrUnsafe(path)) return false;
  const parts = segments(path);
  if (!parts.length) return false;
  for (const p of parts) if (!p || p === "." || p === "..") return false;
  return true;
}

function sensitiveName(path: string): boolean {
  const parts = segments(path);
  for (const p of parts) if (p.toLowerCase() === ".git") return true;
  const base = (parts[parts.length - 1] ?? "").toLowerCase();
  if (base.startsWith(".env")) return true;
  if (base.startsWith("id_rsa")) return true;
  if (base.startsWith("id_ed25519")) return true;
  if (["credentials", "credentials.json", "secrets", "secrets.json"].includes(base)) return true;
  if (/\.(pem|key|p12|pfx)$/.test(base)) return true;
  return false;
}

function redactionChanges(path: string): boolean {
  return redact(path) !== path;
}

function unicodeLen(s: string): number {
  return [...s].length;
}

function canonicalRoot(input: string): string {
  const root = validateRepo(input);
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (!top || nativePath(top) !== root) throw new Error("Not a git repository top level");
  const common = gitText(root, ["rev-parse", "--git-common-dir"]);
  // Ensure we are in a normal checkout; git-common-dir exists for worktrees too, which is fine.
  if (!common) throw new Error("Not a git repository top level");
  return root;
}

function insideRoot(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function detectObjectFormat(root: string): "sha1" | "sha256" {
  const fmt = gitText(root, ["rev-parse", "--show-object-format"]);
  return fmt === "sha256" ? "sha256" : "sha1";
}

function blobSha(content: Buffer, format: "sha1" | "sha256"): string {
  const head = Buffer.from(`blob ${content.length}\0`, "utf8");
  return createHash(format).update(head).update(content).digest("hex");
}

function isBinary(content: Buffer): boolean {
  // NUL byte check over a bounded prefix is sufficient and cheap.
  const n = Math.min(content.length, 8192);
  for (let i = 0; i < n; i++) if (content[i] === 0) return true;
  return false;
}

type StatusKind =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "conflicted"
  | "typechange"
  | "untracked";
interface StatusEntry {
  kind: StatusKind;
  path: string;
  oldPath?: string;
}

function parseStatus(tokens: string[]): Map<string, StatusEntry> {
  const out = new Map<string, StatusEntry>();
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry.length < 3) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    const unmerged = ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(xy);
    const isRename = xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C";
    const isDelete = xy[0] === "D" || xy[1] === "D";
    const isAdd = xy[0] === "A" || xy[1] === "A" || xy === "??";
    const isType = xy[0] === "T" || xy[1] === "T";
    let kind: StatusKind;
    if (xy === "??") kind = "untracked";
    else if (unmerged) kind = "conflicted";
    else if (isRename) kind = "renamed";
    else if (isDelete) kind = "deleted";
    else if (isAdd) kind = "added";
    else if (isType) kind = "typechange";
    else kind = "modified";

    if (isRename) {
      const newPath = path;
      const oldPath = tokens[i + 1] ?? "";
      i++;
      if (newPath)
        out.set(newPath, { kind: "renamed", path: newPath, oldPath: oldPath || undefined });
      continue;
    }
    if (path) out.set(path, { kind, path });
  }
  return out;
}

function kindFor(status: StatusKind): ProjectContextFileKind {
  return status;
}

function fail(reason: string): never {
  throw new Error(reason);
}

export interface CapturedContext {
  manifest: ProjectContextManifest;
  recordedAt: string;
  observed: string;
}

export function captureProjectContext(rootInput: string): CapturedContext {
  const root = canonicalRoot(rootInput);
  const recordedAt = new Date().toISOString();
  const head = gitText(root, ["rev-parse", "HEAD"]) || null;
  if (head !== null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head))
    fail("Unsupported checkout state");
  const format = detectObjectFormat(root);

  const statusTokens = gitNul(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!statusTokens) fail("Unable to inspect checkout status");
  const trackedTokens = gitNul(root, ["ls-files", "-z"]);
  if (!trackedTokens) fail("Unable to inspect tracked files");
  // Second status read for observable change detection.
  const statusTokens2 = gitNul(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (!statusTokens2 || statusTokens2.join("\0") !== statusTokens.join("\0"))
    fail("Checkout changed during capture; retry the publish");
  const head2 = gitText(root, ["rev-parse", "HEAD"]) || null;
  if (head2 !== head) fail("Checkout changed during capture; retry the publish");

  const status = parseStatus(statusTokens);
  const dirty = statusTokens.length > 0;
  const worktree_state: ProjectContextWorktreeState = dirty ? "dirty" : "clean";

  // Collect candidate paths: tracked + untracked/dirty paths from status.
  const candidates = new Set<string>();
  for (const p of trackedTokens) if (p) candidates.add(p);
  for (const [p, s] of status.entries()) {
    candidates.add(p);
    if (s.oldPath) candidates.add(s.oldPath);
  }
  // Remove oldPath-only entries from candidate file list? old_path is metadata on renamed entry.
  for (const s of status.values())
    if (s.kind === "renamed" && s.oldPath) candidates.delete(s.oldPath);

  const all = [...candidates];
  all.sort(cmpUtf8);

  const files: ProjectContextFile[] = [];
  const omissions: ProjectContextOmission[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  const addOmission = (path: string, reason: ProjectContextOmissionReason) => {
    if (!validPathShape(path) || redactionChanges(path))
      fail("Checkout contains a path that cannot be represented safely");
    if (seen.has(path)) return;
    seen.add(path);
    omissions.push({ path, reason });
  };

  const addFile = (file: ProjectContextFile) => {
    if (seen.has(file.path)) return;
    seen.add(file.path);
    files.push(file);
  };

  for (const path of all) {
    if (files.length + omissions.length >= PROJECT_CONTEXT_MAX_FILES)
      fail("Checkout inventory exceeds the supported limit");
    if (!path) continue;
    if (!validPathShape(path) || redactionChanges(path)) {
      // unsafe/unrepresentable path
      // if it is sensitive-shaped but also unrepresentable, still stop
      fail("Checkout contains a path that cannot be represented safely");
    }
    if (sensitiveName(path)) {
      addOmission(path, "sensitive_name");
      continue;
    }
    // .git internals should not appear, but guard.
    if (segments(path).some((p) => p.toLowerCase() === ".git")) {
      addOmission(path, "git_metadata");
      continue;
    }

    const stEntry = status.get(path);
    const kind: ProjectContextFileKind = stEntry ? kindFor(stEntry.kind) : "tracked";
    const oldPath = stEntry?.kind === "renamed" ? (stEntry.oldPath ?? null) : null;
    if (oldPath !== null) {
      if (!validPathShape(oldPath) || redactionChanges(oldPath))
        fail("Checkout contains a path that cannot be represented safely");
      if (sensitiveName(oldPath))
        fail("Checkout contains a path that cannot be represented safely");
    }

    if (kind === "deleted") {
      // do not stat/read
      addFile({ path, kind, blob_sha: null, size_bytes: 0, text: false, old_path: null });
      continue;
    }

    const abs = `${root}/${path}`;
    if (!insideRoot(root, abs)) {
      addOmission(path, "outside_root");
      continue;
    }
    let lst: ReturnType<typeof lstatSync>;
    try {
      lst = lstatSync(abs);
    } catch {
      addOmission(path, "unreadable");
      continue;
    }
    if (lst.isSymbolicLink()) {
      addOmission(path, "symlink");
      continue;
    }
    if (lst.isDirectory()) {
      // likely submodule or nested repo marker; treat as omission.
      const nested = gitText(abs, ["rev-parse", "--is-inside-work-tree"]);
      if (nested === "true") addOmission(path, "outside_root");
      else addOmission(path, "unreadable");
      continue;
    }
    if (!lst.isFile()) {
      addOmission(path, "unreadable");
      continue;
    }
    // outside-root via realpath
    let real: string;
    try {
      real = realpathSync.native(abs);
    } catch {
      addOmission(path, "unreadable");
      continue;
    }
    if (!insideRoot(root, real)) {
      addOmission(path, "outside_root");
      continue;
    }
    if (lst.size > PROJECT_CONTEXT_MAX_FILE_BYTES) {
      addOmission(path, "oversized");
      continue;
    }
    let content: Buffer;
    try {
      content = readFileSync(abs);
    } catch {
      addOmission(path, "unreadable");
      continue;
    }
    let lst2: ReturnType<typeof lstatSync>;
    try {
      lst2 = lstatSync(abs);
    } catch {
      fail("Checkout changed during capture; retry the publish");
    }
    if (lst2.size !== lst.size || lst2.mtimeMs !== lst.mtimeMs) {
      fail("Checkout changed during capture; retry the publish");
    }
    if (content.length > PROJECT_CONTEXT_MAX_FILE_BYTES) {
      addOmission(path, "oversized");
      continue;
    }
    if (isBinary(content)) {
      addOmission(path, "binary");
      continue;
    }
    // text admitted
    const sha = blobSha(content, format);
    totalBytes += content.length;
    if (totalBytes > PROJECT_CONTEXT_MAX_TOTAL_BYTES)
      fail("Checkout inventory exceeds the supported limit");
    addFile({
      path,
      kind,
      blob_sha: sha,
      size_bytes: content.length,
      text: true,
      old_path: oldPath,
    });
  }

  // ensure deleted entries from status whose path wasn't in candidates (shouldn't happen) handled
  for (const s of status.values()) {
    if (s.kind !== "deleted") continue;
    if (seen.has(s.path)) continue;
    if (files.length + omissions.length >= PROJECT_CONTEXT_MAX_FILES)
      fail("Checkout inventory exceeds the supported limit");
    if (!validPathShape(s.path) || redactionChanges(s.path))
      fail("Checkout contains a path that cannot be represented safely");
    if (sensitiveName(s.path)) {
      addOmission(s.path, "sensitive_name");
      continue;
    }
    addFile({
      path: s.path,
      kind: "deleted",
      blob_sha: null,
      size_bytes: 0,
      text: false,
      old_path: null,
    });
  }

  files.sort((a, b) => cmpUtf8(a.path, b.path));
  omissions.sort((a, b) => cmpUtf8(a.path, b.path));

  // disjointness / uniqueness
  const filePaths = new Set<string>();
  for (const f of files) {
    if (filePaths.has(f.path)) fail("Checkout inventory is invalid");
    filePaths.add(f.path);
  }
  for (const o of omissions) {
    if (filePaths.has(o.path) || seenCount(omissions, o.path) > 1)
      fail("Checkout inventory is invalid");
  }

  const manifest: ProjectContextManifest = {
    schema_version: PROJECT_CONTEXT_SCHEMA_VERSION,
    policy_version: PROJECT_CONTEXT_POLICY_VERSION,
    root_kind: "git-checkout",
    head_commit: head,
    worktree_state,
    files,
    omissions,
  };

  // final validation / bounds
  const count = manifest.files.length + manifest.omissions.length;
  if (count > PROJECT_CONTEXT_MAX_FILES) fail("Checkout inventory exceeds the supported limit");
  const json = JSON.stringify(manifest);
  if (Buffer.byteLength(json, "utf8") > PROJECT_CONTEXT_MAX_MANIFEST_BYTES)
    fail("Checkout inventory exceeds the supported limit");
  // unicode codepoint length guard (defensive; paths already bounded)
  for (const f of manifest.files) {
    if (unicodeLen(f.path) > 512) fail("Checkout inventory exceeds the supported limit");
    if (f.old_path && unicodeLen(f.old_path) > 512)
      fail("Checkout inventory exceeds the supported limit");
  }
  for (const o of manifest.omissions) {
    if (unicodeLen(o.path) > 512) fail("Checkout inventory exceeds the supported limit");
  }
  const sum = manifest.files.reduce((n, f) => n + f.size_bytes, 0);
  if (sum > PROJECT_CONTEXT_MAX_TOTAL_BYTES) fail("Checkout inventory exceeds the supported limit");

  const observed = JSON.stringify({ head, status: statusTokens, count, sum });
  return { manifest, recordedAt, observed };
}

function seenCount(omissions: ProjectContextOmission[], path: string): number {
  let n = 0;
  for (const o of omissions) if (o.path === path) n++;
  return n;
}
