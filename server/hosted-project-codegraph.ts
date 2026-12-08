import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFileReadEnvelope, parseManifestEnvelope } from "../web/src/class/hosted-code.ts";
import type { ArtifactFileEnvelope } from "./codegraph/artifact-source.ts";
import { buildCodeGraphFromArtifact } from "./codegraph/build.ts";
import { isSafeContextFilePath } from "./project-context-manifest.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PATHS = 32;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_RPC_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ADMITTED_BYTES = 8 * 1024 * 1024;
const TOTAL_MS = 20_000; // safely below Vercel function maxDuration (30s)

type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;
type Opts = { totalMs?: number };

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

function parseRequestBody(raw: unknown): Req | Response {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return err(400, "Invalid request body.");
  const o = raw as Record<string, unknown>;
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

function abortPromise(signal: AbortSignal): Promise<never> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise((_, rej) => {
    signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
  });
}

async function readBoundedUtf8(
  res: Response,
  maxBytes: number,
  signal: AbortSignal,
  requestBody = false,
  requestSignal?: AbortSignal,
): Promise<string | Response> {
  const over = () => err(413, requestBody ? "Request is too large." : "Response is too large.");
  const bad = () => {
    if (requestSignal?.aborted) return err(400, "Request was aborted.");
    return err(
      requestBody ? 400 : 502,
      requestBody ? "Invalid request body." : "Context service unavailable.",
    );
  };
  const len = res.headers.get("content-length");
  if (len) {
    const n = Number(len);
    if (Number.isFinite(n) && n > maxBytes) {
      void res.body?.cancel().catch(() => {});
      return over();
    }
  }
  if (!res.body) return signal.aborted ? bad() : "";
  if (signal.aborted) {
    void res.body.cancel().catch(() => {});
    return bad();
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = abortPromise(signal);
  try {
    for (;;) {
      if (signal.aborted) throw new Error("aborted");
      const part = await Promise.race([reader.read(), onAbort]);
      if (part.done) break;
      total += part.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return over();
      }
      chunks.push(part.value);
    }
  } catch {
    void reader.cancel().catch(() => {});
    return bad();
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return bad();
  }
}

async function readRequestBody(
  request: Request,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown | Response> {
  const len = request.headers.get("content-length");
  if (len) {
    const n = Number(len);
    if (Number.isFinite(n) && n > maxBytes) return err(413, "Request is too large.");
  }
  const text = await readBoundedUtf8(
    new Response(request.body, { headers: request.headers }),
    maxBytes,
    signal,
    true,
    request.signal,
  );
  if (text instanceof Response) return text;
  try {
    return JSON.parse(text);
  } catch {
    return err(400, "Invalid JSON body.");
  }
}

function missingFileError(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const o = value as Record<string, unknown>;
  return o.code === "P0002" && o.message === "file not found";
}

async function rpc(
  send: Fetch,
  cfg: { url: string; key: string },
  bearer: string,
  name: "project_context_read_manifest" | "project_context_read_file",
  body: Record<string, unknown>,
  signal: AbortSignal,
  requestSignal?: AbortSignal,
): Promise<{ ok: true; value: unknown } | { ok: false; response: Response; missingFile: boolean }> {
  const unavailable = () => {
    if (requestSignal?.aborted)
      return { ok: false as const, response: err(400, "Request was aborted."), missingFile: false };
    return {
      ok: false as const,
      response: err(502, "Context service unavailable."),
      missingFile: false,
    };
  };
  if (signal.aborted) return unavailable();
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
      signal,
    });
  } catch {
    return unavailable();
  }
  const text = await readBoundedUtf8(res, MAX_RPC_BYTES, signal, false, requestSignal);
  if (text instanceof Response) return { ok: false, response: text, missingFile: false };
  let value: unknown = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    return unavailable();
  }
  if (!res.ok) {
    if (res.status === 401 || res.status === 403)
      return { ok: false, response: err(403, "Not authorized."), missingFile: false };
    const missingFile = name === "project_context_read_file" && missingFileError(value);
    if (missingFile)
      return { ok: false, response: err(404, "Requested file was not found."), missingFile: true };
    if (res.status === 404)
      return {
        ok: false,
        response: err(404, "Requested context was not found."),
        missingFile: false,
      };
    if (res.status === 400 || res.status === 409)
      return { ok: false, response: err(400, "Request was rejected."), missingFile: false };
    return unavailable();
  }
  return { ok: true, value };
}

function codeGraphAssets(): { grammarDir: string; runtimeWasm: string } {
  // Vercel function / packaged runtime: includeFiles are placed under cwd.
  const cwd = process.cwd();
  const fromCwd = {
    grammarDir: join(cwd, "node_modules", "@vscode", "tree-sitter-wasm", "wasm"),
    runtimeWasm: join(cwd, "node_modules", "web-tree-sitter", "web-tree-sitter.wasm"),
  };
  if (existsSync(fromCwd.runtimeWasm) && existsSync(fromCwd.grammarDir)) return fromCwd;

  // Repo/dev: resolve relative to this module.
  const here = dirname(fileURLToPath(import.meta.url));
  const modules = join(here, "..", "..", "node_modules");
  return {
    grammarDir: join(modules, "@vscode", "tree-sitter-wasm", "wasm"),
    runtimeWasm: join(modules, "web-tree-sitter", "web-tree-sitter.wasm"),
  };
}

export async function handleProjectCodegraph(
  request: Request,
  env: Env = process.env,
  send: Fetch = fetch,
  opts: Opts = {},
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

  const deadline = AbortSignal.timeout(opts.totalMs ?? TOTAL_MS);
  const signal = AbortSignal.any([request.signal, deadline]);
  const aborted = () =>
    err(
      request.signal.aborted ? 400 : 502,
      request.signal.aborted ? "Request was aborted." : "Context service unavailable.",
    );

  if (signal.aborted) return aborted();

  const raw = await readRequestBody(request, MAX_BODY_BYTES, signal);
  if (raw instanceof Response) return raw;
  const parsed = parseRequestBody(raw);
  if (parsed instanceof Response) return parsed;

  // 1) Manifest (owner auth enforced by RPC).
  const manifestRes = await rpc(
    send,
    cfg,
    bearer,
    "project_context_read_manifest",
    {
      p_project_id: parsed.project_id,
      p_source_id: parsed.source_id,
      p_revision_id: parsed.revision_id,
    },
    signal,
    request.signal,
  );
  if (!manifestRes.ok) return manifestRes.response;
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

  // 2) File reads (bounded, exact revision binding, shared deadline/signal).
  const files: ArtifactFileEnvelope[] = [];
  let admittedBytes = 0;
  for (const path of parsed.paths) {
    if (signal.aborted) return aborted();
    const fileRes = await rpc(
      send,
      cfg,
      bearer,
      "project_context_read_file",
      {
        p_project_id: parsed.project_id,
        p_source_id: parsed.source_id,
        p_revision_id: parsed.revision_id,
        p_path: path,
      },
      signal,
      request.signal,
    );
    if (!fileRes.ok) {
      if (fileRes.missingFile) {
        // Missing stored file body remains honest partial coverage.
        continue;
      }
      return fileRes.response;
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
    admittedBytes += fileEnv.size_bytes;
    if (admittedBytes > MAX_ADMITTED_BYTES) return err(413, "Selected files exceed size limit.");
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

  if (signal.aborted) return aborted();

  // 3) Build graph (no cache, no source/checkout fallback).
  let graph: unknown;
  try {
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

  if (signal.aborted) return aborted();

  let body: string;
  try {
    body = JSON.stringify(graph);
  } catch {
    return err(500, "Graph could not be serialized.");
  }
  if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BYTES)
    return err(413, "Graph response is too large.");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
