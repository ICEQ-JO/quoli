/** Hosted project onboarding helpers. Pure/synthetic-testable; no DOM/React/Supabase. */

export const PROJECT_CONSENT = "full-project-v1";
export const SETUP_CODE_TTL_MS = 10 * 60 * 1000;
export const STATUS_POLL_MS = 15_000;

export type ProjectRow = {
  project_id: string;
  name: string;
  created_at: string;
  source_count: number;
  active_source_count: number;
  last_source_connected_at: string | null;
};

export type ProjectSource = {
  source_id: string;
  state: "connected" | "revoked";
  created_at: string;
  revoked_at: string | null;
  last_seen_at: string | null;
};

export type ProjectStatus = {
  project_id: string;
  name: string;
  created_at: string;
  sources: ProjectSource[];
};

export type SetupCode = { code: string; expires_at: string };
export type CreatedProject = { project_id: string; name: string; created_at: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^qc_[0-9a-f]{48}$/;
const NAME_MAX = 120;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function isName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= NAME_MAX &&
    !/[\p{Cc}]/u.test(value)
  );
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function parseCreatedProject(value: unknown): CreatedProject | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!isUuid(v.project_id) || !isName(v.name) || !isIsoDate(v.created_at)) return null;
  return { project_id: v.project_id, name: v.name, created_at: v.created_at };
}

export function parseProjectRow(value: unknown): ProjectRow | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!isUuid(v.project_id) || !isName(v.name) || !isIsoDate(v.created_at)) return null;
  if (!isCount(v.source_count) || !isCount(v.active_source_count)) return null;
  if (v.last_source_connected_at !== null && !isIsoDate(v.last_source_connected_at)) return null;
  return {
    project_id: v.project_id,
    name: v.name,
    created_at: v.created_at,
    source_count: v.source_count,
    active_source_count: v.active_source_count,
    last_source_connected_at: v.last_source_connected_at as string | null,
  };
}

export function parseProjectRows(value: unknown): ProjectRow[] {
  if (!Array.isArray(value)) return [];
  return value.map(parseProjectRow).filter((r): r is ProjectRow => r !== null);
}

export function parseSetupCode(value: unknown): SetupCode | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.code !== "string" || !CODE.test(v.code) || !isIsoDate(v.expires_at)) return null;
  return { code: v.code, expires_at: v.expires_at };
}

function parseSource(value: unknown): ProjectSource | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!isUuid(v.source_id) || (v.state !== "connected" && v.state !== "revoked")) return null;
  if (!isIsoDate(v.created_at)) return null;
  if (v.revoked_at !== null && !isIsoDate(v.revoked_at)) return null;
  if (v.last_seen_at !== null && !isIsoDate(v.last_seen_at)) return null;
  return {
    source_id: v.source_id,
    state: v.state,
    created_at: v.created_at,
    revoked_at: v.revoked_at as string | null,
    last_seen_at: v.last_seen_at as string | null,
  };
}

export function parseProjectStatus(value: unknown): ProjectStatus | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!isUuid(v.project_id) || !isName(v.name) || !isIsoDate(v.created_at)) return null;
  if (!Array.isArray(v.sources)) return null;
  const sources = v.sources.map(parseSource);
  if (sources.some((s) => s === null)) return null;
  return {
    project_id: v.project_id,
    name: v.name,
    created_at: v.created_at,
    sources: sources as ProjectSource[],
  };
}

export function projectPath(projectId: string): string {
  return `/app/?project=${encodeURIComponent(projectId)}`;
}

export function readProjectId(search: string): string | null {
  const id = new URLSearchParams(search).get("project");
  return id && isUuid(id) ? id : null;
}

export function withProjectId(url: URL, projectId: string | null): URL {
  const next = new URL(url.toString());
  if (projectId) next.searchParams.set("project", projectId);
  else next.searchParams.delete("project");
  return next;
}

export function packageUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "A pinned CLI package URL is required before a setup code can be minted.";
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    return "The CLI package URL must be a plain https URL with no credentials or query.";
  }
  const name = url.pathname.split("/").pop() ?? "";
  if (!name.endsWith(".tgz")) return "The CLI package URL must point to a .tgz package.";
  // Mutable /quoli.tgz does not contain project setup commands. Require an explicit versioned name.
  if (/^quoli\.tgz$/i.test(name)) {
    return "The configured CLI package URL is the mutable live package. Set a versioned package URL that includes the project commands before minting codes.";
  }
  if (!/\d+\.\d+\.\d+/.test(name)) {
    return "The CLI package URL must be version-pinned (include a package version).";
  }
  return null;
}

export function serviceUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "The project service URL is invalid.";
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    return "The project service URL must be an https origin (http is allowed only for loopback development).";
  }
  return null;
}

export function publishableKeyProblem(value: string): string | null {
  if (!value || value.length > 4096 || /[\r\n]/.test(value)) {
    return "The project service public key is missing or invalid.";
  }
  return null;
}

/** POSIX single-quote escaping. Safe for sh/bash/zsh when the value has no NUL/newline. */
export function shQuotePosix(value: string): string {
  if (value.includes("\0") || value.includes("\r") || value.includes("\n")) {
    throw new Error("Command values cannot contain control characters.");
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export type CommandInputs = {
  packageUrl: string;
  projectId: string;
  setupCode: string;
  serviceUrl: string;
  publishableKey: string;
  defaultServiceUrl: string;
  defaultPublishableKey: string;
};

export function buildProjectCommand(packageUrl: string, args: string): string {
  if (packageUrlProblem(packageUrl)) throw new Error("Invalid package URL.");
  if (!args.trim() || /[\r\n\0]/.test(args)) throw new Error("Invalid command.");
  return `npx --yes ${shQuotePosix(packageUrl)} ${args}`;
}

export function buildProjectInstruction(input: CommandInputs): string {
  if (packageUrlProblem(input.packageUrl)) throw new Error("Invalid package URL.");
  if (!isUuid(input.projectId)) throw new Error("Invalid project id.");
  if (!/^qc_[0-9a-f]{48}$/.test(input.setupCode)) throw new Error("Invalid setup code.");
  if (serviceUrlProblem(input.serviceUrl)) throw new Error("Invalid service URL.");
  if (publishableKeyProblem(input.publishableKey)) throw new Error("Invalid service key.");

  const pkg = shQuotePosix(input.packageUrl);
  const pid = shQuotePosix(input.projectId);
  const code = shQuotePosix(input.setupCode);
  const isDefault =
    input.serviceUrl === input.defaultServiceUrl &&
    input.publishableKey === input.defaultPublishableKey;
  const env = isDefault
    ? ""
    : `QUOLI_PROJECT_SERVICE_URL=${shQuotePosix(input.serviceUrl)} QUOLI_PROJECT_PUBLISHABLE_KEY=${shQuotePosix(input.publishableKey)} `;
  const lines = [
    `cd <your-git-checkout>`,
    `${env}npx --yes ${pkg} project link ${pid} ${code} --accept-project-storage`,
    `${buildProjectCommand(input.packageUrl, "project setup . --delivery")}`,
    `${buildProjectCommand(input.packageUrl, "project doctor .")}`,
  ];
  return lines.join("\n");
}

export function isExpired(expiresAt: string, now = Date.now()): boolean {
  const t = Date.parse(expiresAt);
  return Number.isNaN(t) || t <= now;
}

export function expiryLabel(expiresAt: string, now = Date.now()): string {
  const ms = Date.parse(expiresAt) - now;
  if (Number.isNaN(ms) || ms <= 0) return "Expired";
  const mins = Math.ceil(ms / 60000);
  return `Expires in ${mins} min`;
}

export function formatError(_err: unknown): string {
  // Never surface raw service bodies; they may contain secrets.
  return "The project service could not complete that request. Try again, or create a new setup code if this one was already used.";
}

export function canMintCode(packageUrl: string): boolean {
  return packageUrlProblem(packageUrl) === null;
}
