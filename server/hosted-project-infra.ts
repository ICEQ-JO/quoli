import {
  type Env,
  err,
  type Fetch,
  MAX_RESPONSE_BYTES,
  type Opts,
  readProjectArtifactFiles,
} from "./hosted-project-artifacts.ts";
import { buildInfraFromArtifact } from "./infra-artifact.ts";

export async function handleProjectInfra(
  request: Request,
  env: Env = process.env,
  send: Fetch = fetch,
  opts: Opts = {},
): Promise<Response> {
  const read = await readProjectArtifactFiles(request, env, send, opts);
  if (read instanceof Response) return read;
  const { manifestEnvelope, files, signal, aborted } = read;

  if (signal.aborted) return aborted();

  let infra: unknown;
  try {
    infra = buildInfraFromArtifact(
      {
        project_id: manifestEnvelope.project_id,
        source_id: manifestEnvelope.source_id,
        revision: {
          revision_id: manifestEnvelope.revision.revision_id,
          revision_digest: manifestEnvelope.revision.revision_digest,
        },
        manifest: manifestEnvelope.manifest,
      },
      files,
    );
  } catch {
    return err(400, "Infrastructure could not be built from the selected context.");
  }

  if (signal.aborted) return aborted();

  let body: string;
  try {
    body = JSON.stringify(infra);
  } catch {
    return err(500, "Infrastructure could not be serialized.");
  }
  if (Buffer.byteLength(body, "utf8") > MAX_RESPONSE_BYTES)
    return err(413, "Infrastructure response is too large.");
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
