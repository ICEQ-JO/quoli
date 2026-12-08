import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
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
  projectContextManifestBytes,
} from "../shared/project-context.ts";
import { validateRepo } from "./connect.ts";
import { nativePath } from "./paths.ts";
import { redact } from "./redact.ts";

const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
};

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

function gitNulBuffers(root: string, args: string[], max?: number): Buffer[] | null {
  let out: Buffer;
  try {
    out = runGit(root, args, max);
  } catch {
    return null;
  }
  if (out.length === 0) return [];
  const parts: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < out.length; i++) {
    if (out[i] === 0) {
      parts.push(out.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < out.length) parts.push(out.subarray(start));
  return parts;
}

function decodeUtf8Strict(buf: Buffer): string | null {
  try {
    // TextDecoder fatal rejects invalid UTF-8.
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function cmpUtf8(a: string, b: string): number {
  return Buffer.from(a, "utf8").compare(Buffer.from(b, "utf8"));
}

function hasControlOrUnsafe(path: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control chars in paths
  return /[\x00-\x1f\x7f\\:]/.test(path) || path.startsWith("/");
}

function segments(path: string): string[] {
  return path.split("/");
}

function validPathShape(path: string): boolean {
  if (!path || unicodeLen(path) > 512) return false;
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
  const top = gitText(root, ["rev-parse", "--show-toplevel"]);
  const topReal = top ? nativePath(top) : null;
  if (!topReal || topReal !== root) throw new Error("Not a git repository top level");
  const common = gitText(root, ["rev-parse", "--git-common-dir"]);
  if (!common) throw new Error("Not a git repository top level");
  return root;
}

function insideRoot(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]/);
  return !(parts[0] === "..");
}

function isBinaryOrInvalidUtf8(content: Buffer): boolean {
  const n = content.length;
  for (let i = 0; i < n; i++) if (content[i] === 0) return true;
  return decodeUtf8Strict(content) === null;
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

interface StageEntry {
  oid: string;
  mode: string;
  stage: number;
  path: string;
}

function parseStatus(tokens: string[]): {
  entries: Map<string, StatusEntry>;
  nestedRepo: string[];
} {
  const out = new Map<string, StatusEntry>();
  const nestedRepo: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (entry.length < 3) continue;
    const xy = entry.slice(0, 2);
    let path = entry.slice(3);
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
      let newPath = path;
      let oldPath = tokens[i + 1] ?? "";
      i++;
      if (newPath.endsWith("/")) {
        nestedRepo.push(newPath.slice(0, -1));
        newPath = newPath.slice(0, -1);
      }
      if (oldPath.endsWith("/")) {
        nestedRepo.push(oldPath.slice(0, -1));
        oldPath = oldPath.slice(0, -1);
      }
      if (newPath)
        out.set(newPath, { kind: "renamed", path: newPath, oldPath: oldPath || undefined });
      continue;
    }
    if (path.endsWith("/")) {
      nestedRepo.push(path.slice(0, -1));
      path = path.slice(0, -1);
    }
    if (path) out.set(path, { kind, path });
  }
  return { entries: out, nestedRepo };
}

function parseStage(tokens: string[]): Map<string, StageEntry[]> {
  const out = new Map<string, StageEntry[]>();
  for (const token of tokens) {
    // format: "<mode> <oid> <stage>\t<path>" but with -z it's "<mode> <oid> <stage>\t<path>"
    const tab = token.indexOf("\t");
    if (tab < 0) continue;
    const meta = token.slice(0, tab);
    const path = token.slice(tab + 1);
    const parts = meta.split(" ");
    if (parts.length < 3) continue;
    const [mode, oid, stageStr] = parts;
    const stage = Number(stageStr);
    if (!mode || !oid || !Number.isInteger(stage) || !path) continue;
    const list = out.get(path) ?? [];
    list.push({ oid, mode, stage, path });
    out.set(path, list);
  }
  return out;
}

function fail(reason: string): never {
  throw new Error(reason);
}

export interface CapturedContext {
  manifest: ProjectContextManifest;
  recordedAt: string;
  selectedFile?: { path: string; contentText: string };
  selectedFiles?: Array<{ path: string; contentText: string }>;
}

function normalizeGitPath(s: string): { path: string; nestedRepo: boolean } {
  if (s.endsWith("/")) return { path: s.slice(0, -1), nestedRepo: true };
  return { path: s, nestedRepo: false };
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

function observe(path: string, st: Stats, observed: Map<string, Stats>): void {
  const previous = observed.get(path);
  if (previous && !sameIdentity(previous, st))
    fail("Checkout changed during capture; retry the publish");
  observed.set(path, st);
}

function parentInsideRoot(
  root: string,
  abs: string,
  nestedRepoDirs: Set<string>,
  observed: Map<string, Stats>,
): boolean {
  // Walk parent segments and ensure no symlink escapes root and no nested git boundary exists.
  const rel = relative(root, abs);
  if (!rel || rel === "." || isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..") return false;
  const parts = rel.split(/[\\/]/);
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    cur = `${cur}/${seg}`;
    const relDir = parts.slice(0, i + 1).join("/");
    if (nestedRepoDirs.has(relDir)) return false;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
    if (!st.isDirectory()) return false;
    observe(cur, st, observed);
    let real: string;
    try {
      real = realpathSync.native(cur);
    } catch {
      return false;
    }
    if (!insideRoot(root, real)) return false;
    // Independent nested git boundary (dir contains .git file/dir). Cache result.
    try {
      const gitEntry = lstatSync(`${cur}/.git`);
      if (gitEntry.isDirectory() || gitEntry.isFile() || gitEntry.isSymbolicLink()) {
        nestedRepoDirs.add(relDir);
        return false;
      }
    } catch {
      // no .git entry
    }
  }
  return true;
}

function readBoundedRegularFile(
  abs: string,
  expected: Stats,
  checkBoundary: () => boolean,
): Buffer | null {
  // Fail closed when O_NOFOLLOW is unavailable.
  const O_NOFOLLOW = constants.O_NOFOLLOW;
  if (O_NOFOLLOW === undefined) return null;
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (!sameIdentity(st, expected)) fail("Checkout changed during capture; retry the publish");
    // shortcut: path APIs cannot defeat hostile ancestor swaps; use descriptor-relative opens if that threat must be supported.
    if (!checkBoundary()) fail("Checkout changed during capture; retry the publish");
    if (st.size > PROJECT_CONTEXT_MAX_FILE_BYTES) return null;
    const buf = Buffer.allocUnsafe(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    if (off !== st.size) return null;
    const st2 = fstatSync(fd);
    if (!sameIdentity(st2, st)) fail("Checkout changed during capture; retry the publish");
    return buf;
  } finally {
    closeSync(fd);
  }
}

export function captureProjectContext(
  rootInput: string,
  opts: { afterProbe?: (path: string) => void; selectPath?: string; selectPaths?: string[] } = {},
): CapturedContext {
  const root = canonicalRoot(rootInput);
  const selectPath = opts.selectPath;
  const selectPaths = opts.selectPaths;
  if (selectPath !== undefined && selectPaths !== undefined)
    throw new Error("Selected file path is not eligible for publication");
  const wantPaths: string[] = [];
  if (selectPath !== undefined) wantPaths.push(selectPath);
  if (selectPaths !== undefined) {
    if (!Array.isArray(selectPaths) || selectPaths.length < 1 || selectPaths.length > 32)
      throw new Error("Selected file list is not eligible for publication");
    for (const p of selectPaths) {
      if (typeof p !== "string" || !validPathShape(p) || sensitiveName(p) || redactionChanges(p))
        throw new Error("Selected file path is not eligible for publication");
      wantPaths.push(p);
    }
  }
  const seenWant = new Set<string>();
  for (const p of wantPaths) {
    if (seenWant.has(p)) throw new Error("Selected file list contains duplicate paths");
    seenWant.add(p);
  }
  wantPaths.sort(cmpUtf8);
  const wantSet = new Set(wantPaths);
  const observed = new Map<string, Stats>();
  observe(root, lstatSync(root), observed);
  const recordedAt = new Date().toISOString();
  const head = gitText(root, ["rev-parse", "HEAD"]) || null;
  if (head !== null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head))
    fail("Unsupported checkout state");

  const statusRaw = gitNulBuffers(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (!statusRaw) fail("Unable to inspect checkout status");
  const trackedRaw = gitNulBuffers(root, ["ls-files", "-z"]);
  if (!trackedRaw) fail("Unable to inspect tracked files");

  const statusTokens: string[] = [];
  for (const b of statusRaw) {
    const s = decodeUtf8Strict(b);
    if (s === null) fail("Checkout contains a path that cannot be represented safely");
    statusTokens.push(s);
  }
  const trackedTokens: string[] = [];
  const nestedRepoCandidates = new Set<string>();
  for (const b of trackedRaw) {
    const s = decodeUtf8Strict(b);
    if (s === null) fail("Checkout contains a path that cannot be represented safely");
    const norm = normalizeGitPath(s);
    if (norm.nestedRepo) nestedRepoCandidates.add(norm.path);
    else trackedTokens.push(norm.path);
  }
  const parsedStatus = parseStatus(statusTokens);
  const status = parsedStatus.entries;
  for (const p of parsedStatus.nestedRepo) nestedRepoCandidates.add(p);
  // Query index provenance only after excluding sensitive/unsafe names.
  const provenancePaths = [...new Set([...trackedTokens, ...status.keys()])].filter(
    (path) => validPathShape(path) && !sensitiveName(path) && !redactionChanges(path),
  );
  const stageArgs = ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...provenancePaths];
  const stageRaw = provenancePaths.length ? gitNulBuffers(root, stageArgs) : [];
  if (!stageRaw) fail("Unable to inspect tracked files");
  const stageTokens = stageRaw.map((raw) => {
    const value = decodeUtf8Strict(raw);
    if (value === null) fail("Checkout contains a path that cannot be represented safely");
    return value;
  });
  const stage = parseStage(stageTokens);

  // Mark nested repos / submodule-like tracked entries.
  // A gitlink in stage is mode 160000.
  for (const [p, entries] of stage.entries()) {
    if (entries.some((e) => e.mode === "160000")) nestedRepoCandidates.add(p);
  }

  const dirty = statusTokens.length > 0;
  const worktree_state: ProjectContextWorktreeState = dirty ? "dirty" : "clean";

  const candidates = new Set<string>();
  for (const p of trackedTokens) if (p) candidates.add(p);
  for (const p of nestedRepoCandidates) if (p) candidates.add(p);
  for (const [p, s] of status.entries()) {
    candidates.add(p);
    if (s.oldPath) candidates.add(s.oldPath);
  }
  for (const s of status.values())
    if (s.kind === "renamed" && s.oldPath) candidates.delete(s.oldPath);

  const all = [...candidates];
  all.sort(cmpUtf8);

  const files: ProjectContextFile[] = [];
  const omissions: ProjectContextOmission[] = [];
  const seen = new Set<string>();
  const nestedRepoDirs = new Set<string>(nestedRepoCandidates);
  let totalBytes = 0;
  let selectedFile: { path: string; contentText: string } | undefined;
  const selectedFiles: Array<{ path: string; contentText: string }> = [];
  let selectedBytes = 0;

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
    if (!validPathShape(path) || redactionChanges(path))
      fail("Checkout contains a path that cannot be represented safely");
    if (sensitiveName(path)) {
      addOmission(path, "sensitive_name");
      continue;
    }
    if (segments(path).some((p) => p.toLowerCase() === ".git")) {
      addOmission(path, "git_metadata");
      continue;
    }

    const stEntry = status.get(path);
    const kind: ProjectContextFileKind = stEntry ? stEntry.kind : "tracked";
    const oldPath = stEntry?.kind === "renamed" ? (stEntry.oldPath ?? null) : null;
    if (oldPath !== null) {
      if (!validPathShape(oldPath) || redactionChanges(oldPath))
        fail("Checkout contains a path that cannot be represented safely");
      if (sensitiveName(oldPath))
        fail("Checkout contains a path that cannot be represented safely");
    }

    if (nestedRepoCandidates.has(path) && kind !== "deleted") {
      // Nested independent repo / submodule marker: never read bytes.
      addOmission(path, "outside_root");
      continue;
    }

    if (kind === "deleted") {
      addFile({ path, kind, blob_sha: null, size_bytes: 0, text: false, old_path: null });
      continue;
    }

    const abs = `${root}/${path}`;
    if (!insideRoot(root, abs)) {
      addOmission(path, "outside_root");
      continue;
    }
    if (!parentInsideRoot(root, abs, nestedRepoDirs, observed)) {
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
      try {
        const gitEntry = lstatSync(`${abs}/.git`);
        if (gitEntry.isDirectory() || gitEntry.isFile() || gitEntry.isSymbolicLink()) {
          nestedRepoDirs.add(path);
          addOmission(path, "outside_root");
          continue;
        }
      } catch {}
      const nested = gitText(abs, ["rev-parse", "--is-inside-work-tree"]);
      if (nested === "true") {
        nestedRepoDirs.add(path);
        addOmission(path, "outside_root");
      } else addOmission(path, "unreadable");
      continue;
    }
    if (!lst.isFile()) {
      addOmission(path, "unreadable");
      continue;
    }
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

    const content = readBoundedRegularFile(abs, lst, () => {
      observe(root, lstatSync(root), observed);
      return (
        realpathSync.native(root) === root &&
        parentInsideRoot(root, abs, nestedRepoDirs, observed) &&
        realpathSync.native(abs) === real
      );
    });
    if (content === null) {
      if (constants.O_NOFOLLOW === undefined)
        fail("Checkout cannot be captured safely on this platform");
      addOmission(path, "unreadable");
      continue;
    }
    // Final identity check after read.
    let lst2: ReturnType<typeof lstatSync>;
    try {
      lst2 = lstatSync(abs);
    } catch {
      fail("Checkout changed during capture; retry the publish");
    }
    if (!sameIdentity(lst2, lst) || !lst2.isFile())
      fail("Checkout changed during capture; retry the publish");
    let real2: string;
    try {
      real2 = realpathSync.native(abs);
    } catch {
      fail("Checkout changed during capture; retry the publish");
    }
    if (real2 !== real) fail("Checkout changed during capture; retry the publish");
    observe(abs, lst2, observed);
    opts.afterProbe?.(path);

    if (content.length > PROJECT_CONTEXT_MAX_FILE_BYTES) {
      addOmission(path, "oversized");
      continue;
    }
    if (isBinaryOrInvalidUtf8(content)) {
      addOmission(path, "binary");
      continue;
    }

    // Git-reported provenance ID when appropriate, else null.
    let blob_sha: string | null = null;
    const stageEntries = stage.get(path) ?? [];
    if (kind === "tracked" && stageEntries.length === 1 && stageEntries[0].stage === 0) {
      blob_sha = stageEntries[0].oid;
    }

    totalBytes += content.length;
    if (totalBytes > PROJECT_CONTEXT_MAX_TOTAL_BYTES)
      fail("Checkout inventory exceeds the supported limit");
    addFile({ path, kind, blob_sha, size_bytes: content.length, text: true, old_path: oldPath });
    if (wantSet.has(path)) {
      const decoded = decodeUtf8Strict(content);
      if (decoded === null) fail("Selected file is not eligible for publication");
      const redacted = redact(decoded);
      selectedBytes += Buffer.byteLength(redacted, "utf8");
      if (selectedBytes > 8 * 1024 * 1024)
        fail("Selected file content exceeds the supported limit");
      const item = { path, contentText: redacted };
      selectedFiles.push(item);
      if (selectPath !== undefined && path === selectPath) selectedFile = item;
    }
  }

  files.sort((a, b) => cmpUtf8(a.path, b.path));
  omissions.sort((a, b) => cmpUtf8(a.path, b.path));
  // disjointness/uniqueness
  const filePaths = new Set<string>();
  for (const f of files) {
    if (filePaths.has(f.path)) fail("Checkout inventory is invalid");
    filePaths.add(f.path);
  }
  const omissionPaths = new Set<string>();
  for (const o of omissions) {
    if (filePaths.has(o.path) || omissionPaths.has(o.path)) fail("Checkout inventory is invalid");
    omissionPaths.add(o.path);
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

  const count = manifest.files.length + manifest.omissions.length;
  if (count > PROJECT_CONTEXT_MAX_FILES) fail("Checkout inventory exceeds the supported limit");
  if (projectContextManifestBytes(manifest) > PROJECT_CONTEXT_MAX_MANIFEST_BYTES) {
    fail("Checkout inventory exceeds the supported limit");
  }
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

  // Final observable Git checks after scanning.
  const statusRaw2 = gitNulBuffers(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (!statusRaw2) fail("Checkout changed during capture; retry the publish");
  if (
    Buffer.concat(statusRaw2.map((b) => Buffer.concat([b, Buffer.from([0])]))).toString("hex") !==
    Buffer.concat(statusRaw.map((b) => Buffer.concat([b, Buffer.from([0])]))).toString("hex")
  ) {
    fail("Checkout changed during capture; retry the publish");
  }
  const head2 = gitText(root, ["rev-parse", "HEAD"]) || null;
  if (head2 !== head) fail("Checkout changed during capture; retry the publish");
  const trackedRaw2 = gitNulBuffers(root, ["ls-files", "-z"]);
  if (!trackedRaw2) fail("Checkout changed during capture; retry the publish");
  if (
    Buffer.concat(trackedRaw2.map((b) => Buffer.concat([b, Buffer.from([0])]))).toString("hex") !==
    Buffer.concat(trackedRaw.map((b) => Buffer.concat([b, Buffer.from([0])]))).toString("hex")
  ) {
    fail("Checkout changed during capture; retry the publish");
  }

  const stageRaw2 = provenancePaths.length ? gitNulBuffers(root, stageArgs) : [];
  if (
    !stageRaw2 ||
    stageRaw2.length !== stageRaw.length ||
    stageRaw2.some((entry, i) => !entry.equals(stageRaw[i]))
  )
    fail("Checkout changed during capture; retry the publish");
  for (const [path, st] of observed) {
    let current: Stats;
    try {
      current = lstatSync(path);
    } catch {
      fail("Checkout changed during capture; retry the publish");
    }
    if (!sameIdentity(st, current)) fail("Checkout changed during capture; retry the publish");
  }

  if (wantPaths.length > 0) {
    const got = new Set(selectedFiles.map((f) => f.path));
    for (const p of wantPaths)
      if (!got.has(p)) fail("Selected file is not eligible for publication");
    selectedFiles.sort((a, b) => cmpUtf8(a.path, b.path));
  }
  if (selectPath !== undefined) selectedFile = selectedFiles.find((f) => f.path === selectPath);
  return {
    manifest,
    recordedAt,
    ...(selectedFile ? { selectedFile } : {}),
    ...(wantPaths.length > 0 ? { selectedFiles } : {}),
  };
}
