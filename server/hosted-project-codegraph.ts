import { parseFileReadEnvelope, parseManifestEnvelope } from "../web/src/class/hosted-code.ts";
import type { ArtifactFileEnvelope } from "./codegraph/artifact-source.ts";
import { buildCodeGraphFromArtifact } from "./codegraph/build.ts";
import { isSafeContextFilePath } from "./project-context-manifest.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PATHS = 32;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_RPC_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;

type Req = {
  project_id: string;
  source_id: string;
  revision_id: string;
  paths: string[];
};

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function err(status: number, message: string): Response {
  return json(status, { error: message });
}

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

function parseRequestBody(raw: string): Req | Response {
  if (raw.length > MAX_BODY_BYTES) return err(413, "Request is too large.");
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    return err(400, "Invalid JSON body.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input))
    return err(400, "Invalid request body.");
  const o = input as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  const expected = ["paths", "project_id", "revision_id", "source_id"];
  if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i]))
    return err(400, "Invalid request body.");
  if (!isUuid(o.project_id)) return err(400, "Invalid project_id.");
  if (!isUuid(o.source_id)) return err(400, "Invalid source_id.");
  if (!isUuid(o.revision_id)) return err(400, "Invalid revision_id.");
  if (!Array.isArray(o.paths) || o.paths.length < 1 || o.paths.length > MAX_PATHS)
    return err(400, "paths must contain 1 to 32 items.");
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const p of o.paths) {
    if (!isSafeContextFilePath(p)) return err(400, "Invalid path.");
    if (seen.has(p)) return err(400, "Duplicate path.");
    seen.add(p);
    paths.push(p);
  }
  return { project_id: o.project_id, source_id: o.source_id, revision_id: o.revision_id, paths };
}

function serviceConfig(env: Env): { url: string; key: string } | null {
  const url = env.SUPABASE_URL ?? env.VITE_SUPABASE_URL;
  const key =
    env.SUPABASE_ANON_KEY ??
    env.SUPABASE_PUBLISHABLE_KEY ??
    env.VITE_SUPABASE_ANON_KEY ??
    env.VITE_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return { url: u.toString().replace(/\/$/, ""), key };
  } catch {
    return null;
  }
}

async function readBoundedText(res: Response, max: number): Promise<string | null> {
  const text = await res.text();
  if (text.length > max) return null;
  return text;
}

async function rpc(
  send: Fetch,
  cfg: { url: string; key: string },
  bearer: string,
  name: "project_context_read_manifest" | "project_context_read_file",
  body: Record<string, unknown>,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; missing?: boolean }> {
  let res: Response;
  try {
    res = await send(`${cfg.url}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: cfg.key,
        Authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return { ok: false, status: 502 };
  }
  const text = await readBoundedText(res, MAX_RPC_BYTES);
  if (text === null) return { ok: false, status: 502 };
  let value: unknown = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    return { ok: false, status: res.ok ? 502 : res.status };
  }
  if (!res.ok) {
    const msg =
      value && typeof value === "object" && typeof (value as any).message === "string"
        ? String((value as any).message).toLowerCase()
        : "";
    const code = value && typeof value === "object" ? (value as any).code : null;
    const missing = code === "P0002" || msg.includes("file not found");
    return { ok: false, status: res.status, missing };
  }
  return { ok: true, value };
}

function genericRpcError(
  out: { ok: false; status: number; missing?: boolean },
  missingAllowed: boolean,
): Response {
  if (missingAllowed && out.missing) return err(404, "Requested file was not found.");
  if (out.status === 401 || out.status === 403) return err(403, "Not authorized.");
  if (out.status === 404) return err(404, "Requested context was not found.");
  if (out.status === 400 || out.status === 409) return err(400, "Request was rejected.");
  return err(502, "Context service unavailable.");
}

export async function handleProjectCodegraph(
  request: Request,
  env: Env = process.env,
  send: Fetch = fetch,
): Promise<Response> {
  if (request.method !== "POST")
    return new Response(JSON.stringify({ error: "Use POST." }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", Allow: "POST" },
    });

  const host = request.headers.get("host");
  let sameOrigin = false;
  try {
    sameOrigin = !!host && new URL(request.headers.get("origin") ?? "").host === host;
  } catch {}
  if (!sameOrigin || request.headers.get("content-type")?.split(";")[0] !== "application/json")
    return err(403, "Open the Quoli website directly to use this feature.");

  const auth = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  const bearer = m?.[1]?.trim() ?? "";
  if (!bearer || bearer.length > 4096) return err(401, "Sign in required.");

  const cfg = serviceConfig(env);
  if (!cfg) return err(503, "Project service is not configured.");

  const raw = await request.text();
  const parsed = parseRequestBody(raw);
  if (parsed instanceof Response) return parsed;

  // 1) Manifest (owner auth enforced by RPC).
  const manifestRes = await rpc(send, cfg, bearer, "project_context_read_manifest", {
    p_project_id: parsed.project_id,
    p_source_id: parsed.source_id,
    p_revision_id: parsed.revision_id,
  });
  if (!manifestRes.ok) return genericRpcError(manifestRes, false);
  const manifestEnv = parseManifestEnvelope(manifestRes.value, {
    project_id: parsed.project_id,
    source_id: parsed.source_id,
    revision_id: parsed.revision_id,
  });
  if (!manifestEnv?.revision || !manifestEnv.manifest)
    return err(404, "Requested context was not found.");
  if (manifestEnv.revision.revision_id !== parsed.revision_id)
    return err(404, "Requested context was not found.");

  const eligible = new Set(
    manifestEnv.manifest.files
      .filter((f) => f.kind !== "deleted" && f.text && isSafeContextFilePath(f.path))
      .map((f) => f.path),
  );
  for (const p of parsed.paths) {
    if (!eligible.has(p)) return err(400, "Requested path is not available in this revision.");
  }

  // 2) File reads (bounded, exact revision binding).
  const files: ArtifactFileEnvelope[] = [];
  for (const path of parsed.paths) {
    const fileRes = await rpc(send, cfg, bearer, "project_context_read_file", {
      p_project_id: parsed.project_id,
      p_source_id: parsed.source_id,
      p_revision_id: parsed.revision_id,
      p_path: path,
    });
    if (!fileRes.ok) {
      if (fileRes.missing) {
        // Missing stored file body remains honest partial coverage.
        continue;
      }
      return genericRpcError(fileRes, false);
    }
    const fileEnv = parseFileReadEnvelope(fileRes.value, {
      project_id: parsed.project_id,
      source_id: parsed.source_id,
      revision_id: parsed.revision_id,
      path,
      revision_digest: manifestEnv.revision.revision_digest,
    });
    if (!fileEnv) return err(502, "Context service returned invalid file data.");
    // Exact revision digest binding across manifest and file reads.
    if (fileEnv.revision_digest !== manifestEnv.revision.revision_digest)
      return err(502, "Context service returned invalid file data.");
    files.push({
      project_id: fileEnv.project_id,
      source_id: fileEnv.source_id,
      revision_id: fileEnv.revision_id,
      revision_digest: fileEnv.revision_digest,
      path: fileEnv.path,
      content_text: fileEnv.content_text,
      client_content_sha256: fileEnv.client_content_sha256,
      stored_sha256: fileEnv.stored_sha256,
      redaction_applied: fileEnv.redaction_applied,
      size_bytes: fileEnv.size_bytes,
    });
  }

  // 3) Build graph (no cache, no source/checkout fallback).
  let graph: unknown;
  try {
    const { codeGraphAssets } = await import("./codegraph/index.ts");
    const assets = codeGraphAssets();
    graph = await buildCodeGraphFromArtifact({
      manifest: {
        project_id: manifestEnv.project_id,
        source_id: manifestEnv.source_id,
        revision: {
          revision_id: manifestEnv.revision.revision_id,
          revision_digest: manifestEnv.revision.revision_digest,
        },
        manifest: manifestEnv.manifest,
      },
      files,
      grammarDir: assets.grammarDir,
      runtimeWasm: assets.runtimeWasm,
    });
  } catch {
    return err(400, "Graph could not be built from the selected context.");
  }

  let body: string;
  try {
    body = JSON.stringify(graph);
  } catch {
    return err(500, "Graph could not be serialized.");
  }
  if (body.length > MAX_RESPONSE_BYTES) return err(413, "Graph response is too large.");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
