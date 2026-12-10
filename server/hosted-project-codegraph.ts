import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCodeGraphFromArtifact } from "./codegraph/build.ts";
import {
  type Env,
  err,
  type Fetch,
  MAX_RESPONSE_BYTES,
  type Opts,
  readProjectArtifactFiles,
} from "./hosted-project-artifacts.ts";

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
  const read = await readProjectArtifactFiles(request, env, send, opts);
  if (read instanceof Response) return read;
  const { manifestEnvelope, files, signal, aborted } = read;

  if (signal.aborted) return aborted();

  // Build graph (no cache, no source/checkout fallback).
  let graph: unknown;
  try {
    const assets = codeGraphAssets();
    graph = await buildCodeGraphFromArtifact({
      manifest: {
        project_id: manifestEnvelope.project_id,
        source_id: manifestEnvelope.source_id,
        revision: {
          revision_id: manifestEnvelope.revision.revision_id,
          revision_digest: manifestEnvelope.revision.revision_digest,
        },
        manifest: manifestEnvelope.manifest,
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
