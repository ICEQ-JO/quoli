import { handleProjectCodegraph } from "../server/hosted-project-codegraph.ts";

export function POST(request: Request): Promise<Response> {
  return handleProjectCodegraph(request);
}

export function GET(request: Request): Promise<Response> {
  return handleProjectCodegraph(request);
}
