export const PROJECT_CONTEXT_POLICY_VERSION = "project-context-manifest-v1";
export const PROJECT_CONTEXT_SCHEMA_VERSION = 1;
export const PROJECT_CONTEXT_MAX_FILES = 5000;
export const PROJECT_CONTEXT_MAX_MANIFEST_BYTES = 1024 * 1024;
export const PROJECT_CONTEXT_MAX_FILE_BYTES = 512 * 1024;
export const PROJECT_CONTEXT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const PROJECT_CONTEXT_STATUS = "inventory_ready" as const;

// PostgreSQL jsonb adds separator spaces; keep admission below its encoded limit.
export function projectContextManifestBytes(manifest: ProjectContextManifest): number {
  return (
    new TextEncoder().encode(JSON.stringify(manifest)).length +
    (manifest.files.length + manifest.omissions.length) * 20 +
    64
  );
}

export type ProjectContextWorktreeState = "clean" | "dirty" | "unknown";
export type ProjectContextFileKind =
  | "tracked"
  | "untracked"
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "conflicted"
  | "typechange";
export type ProjectContextOmissionReason =
  | "sensitive_name"
  | "outside_root"
  | "symlink"
  | "binary"
  | "oversized"
  | "unreadable"
  | "git_metadata"
  | "excluded_policy";

export interface ProjectContextFile {
  path: string;
  kind: ProjectContextFileKind;
  blob_sha: string | null;
  size_bytes: number;
  text: boolean;
  old_path: string | null;
}

export interface ProjectContextOmission {
  path: string;
  reason: ProjectContextOmissionReason;
}

export interface ProjectContextManifest {
  schema_version: typeof PROJECT_CONTEXT_SCHEMA_VERSION;
  policy_version: typeof PROJECT_CONTEXT_POLICY_VERSION;
  root_kind: "git-checkout";
  head_commit: string | null;
  worktree_state: ProjectContextWorktreeState;
  files: ProjectContextFile[];
  omissions: ProjectContextOmission[];
}

export interface ProjectContextPublishRequest {
  p_project_id: string;
  p_source_id: string;
  p_credential: string;
  p_manifest: ProjectContextManifest;
  p_client_sequence: number;
  p_client_recorded_at: string;
}

export interface ProjectContextPublishReply {
  schema_version: 1;
  project_id: string;
  source_id: string;
  revision_id: string;
  revision_digest: string;
  status: typeof PROJECT_CONTEXT_STATUS;
  duplicate: boolean;
}
