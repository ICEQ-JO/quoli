import { createHash, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOSTED_SUPABASE } from "../shared/hosted.ts";
import { validateRepo } from "./connect.ts";
import { home } from "./db.ts";

export const PROJECT_CONSENT = "full-project-v1";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^qc_[0-9a-f]{48}$/;
const CREDENTIAL = /^qp_[0-9a-f]{64}$/;

export interface ProjectService {
  url: string;
  publishableKey: string;
}

export interface ProjectLink {
  version: 1;
  root: string;
  projectId: string;
  sourceId: string;
  projectName: string;
  credential: string;
  service: ProjectService;
  consent: typeof PROJECT_CONSENT;
}

/** A separately selected destination; legacy summary-sync credentials never authorize detail. */
export function projectService(service: ProjectService): ProjectService {
  let url: URL;
  try {
    url = new URL(service.url);
  } catch {
    throw new Error("Invalid project service URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !service.publishableKey ||
    service.publishableKey.length > 4096 ||
    /[\r\n]/.test(service.publishableKey)
  )
    throw new Error(
      "Use an HTTPS service origin (HTTP is allowed only for local development) and its public key",
    );
  return { url: url.origin, publishableKey: service.publishableKey };
}

export const projectLinkFile = (root: string) =>
  join(home(), "project-connections", `${createHash("sha256").update(root).digest("hex")}.json`);

function validLink(value: unknown, root: string): value is ProjectLink {
  if (!value || typeof value !== "object") return false;
  const v = value as ProjectLink;
  if (
    v.version !== 1 ||
    v.root !== root ||
    v.consent !== PROJECT_CONSENT ||
    !UUID.test(v.projectId) ||
    !UUID.test(v.sourceId) ||
    !CREDENTIAL.test(v.credential) ||
    typeof v.projectName !== "string" ||
    !v.projectName.trim() ||
    v.projectName.length > 120 ||
    /\p{Cc}/u.test(v.projectName) ||
    !v.service ||
    typeof v.service.url !== "string" ||
    typeof v.service.publishableKey !== "string"
  )
    return false;
  try {
    projectService(v.service);
    return true;
  } catch {
    return false;
  }
}

/** Missing/corrupt bindings never fall back to machine-wide capture or summary credentials. */
export function loadProjectLink(root: string): ProjectLink | null {
  try {
    const value: unknown = JSON.parse(readFileSync(projectLinkFile(root), "utf8"));
    return validLink(value, root) ? value : null;
  } catch {
    return null;
  }
}

export async function readProjectReply(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Project service returned an empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) throw new Error("Project service response is too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Exchanges only setup information. No session history or source files are read or uploaded. */
export async function linkProject(
  root: string,
  projectId: string,
  code: string,
  consent: string,
  selected: ProjectService,
  { fetchImpl = fetch }: { fetchImpl?: typeof fetch } = {},
): Promise<ProjectLink> {
  if (consent !== PROJECT_CONSENT) throw new Error("Accept full project storage before connecting");
  if (!UUID.test(projectId) || !CODE.test(code))
    throw new Error("Invalid project ID or setup code");
  root = validateRepo(root);
  const file = projectLinkFile(root);
  if (existsSync(file))
    throw new Error(
      "This checkout already has a project connection; inspect it before reconnecting",
    );
  const service = projectService(selected);
  let response: Response;
  try {
    response = await fetchImpl(`${service.url}/rest/v1/rpc/project_exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: service.publishableKey },
      body: JSON.stringify({ p_project_id: projectId, p_code: code, p_consent: consent }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error("Could not reach the selected project service; no local connection was saved");
  }
  // Never reflect a service error body: it may echo a setup code or credential.
  if (!response.ok)
    throw new Error(
      `Project connection refused (${response.status}); get a new code from the project page`,
    );
  let body: Record<string, unknown>;
  try {
    body = (await readProjectReply(response)) as Record<string, unknown>;
  } catch {
    throw new Error("Invalid project service response; no local connection was saved");
  }
  const link = {
    version: 1,
    root,
    projectId: body?.project_id,
    sourceId: body?.source_id,
    projectName: body?.project_name,
    credential: body?.credential,
    service,
    consent,
  };
  if (!validLink(link, root) || link.projectId !== projectId)
    throw new Error("Project service returned an invalid or mismatched connection");
  const dir = join(home(), "project-connections");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pending = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(pending, `${JSON.stringify(link)}\n`, { mode: 0o600, flag: "wx" });
    // A concurrent setup must not silently replace a different project's grant.
    linkSync(pending, file);
  } finally {
    rmSync(pending, { force: true });
  }
  return link;
}

export async function projectLinkCli(args: string[]): Promise<number> {
  if (args.length !== 4 || args[0] !== "link" || args[3] !== "--accept-project-storage") {
    console.error("Usage: quoli project link <project-id> <setup-code> --accept-project-storage");
    console.error(
      "This authorizes ongoing cloud storage of this project's supported evidence and context. Existing history is not uploaded by linking.",
    );
    return 1;
  }
  try {
    const link = await linkProject(process.cwd(), args[1], args[2], PROJECT_CONSENT, {
      url: process.env.QUOLI_PROJECT_SERVICE_URL ?? HOSTED_SUPABASE.url,
      publishableKey: process.env.QUOLI_PROJECT_PUBLISHABLE_KEY ?? HOSTED_SUPABASE.publishableKey,
    });
    console.log(
      `Project grant saved for ${link.projectName}. Capture and cloud delivery are not enabled by this command yet.`,
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Project connection failed");
    return 1;
  }
}
