import { handleProjectInfra } from "../server/hosted-project-infra.ts";

export function POST(request: Request): Promise<Response> {
  return handleProjectInfra(request);
}

export function GET(request: Request): Promise<Response> {
  return handleProjectInfra(request);
}
