import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { AGENT_KINDS, type AgentKind } from "../shared/model.ts";
import { loadProjectLink } from "./project-link.ts";
import { ProjectOutbox } from "./project-outbox.ts";
import { loadProjectPolicy, projectPolicyFile } from "./project-setup.ts";

const MAX_BODY = 2 * 1024 * 1024;

function readBounded(stream: NodeJS.ReadableStream, max: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | null) => {
      if (done) return;
      done = true;
      try {
        (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
      } catch {}
      resolve(value);
    };
    stream.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > max) {
        finish(null);
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    stream.on("end", () => finish(Buffer.concat(chunks)));
    stream.on("error", () => finish(null));
    (stream as NodeJS.ReadableStream & { resume?: () => void }).resume?.();
  });
}

function arg(name: string, args: string[]): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Internal: durably admits one Claude hook event for an explicitly delivery-enabled project. */
export async function projectRecordCli(args: string[]): Promise<number> {
  try {
    const policyFile = arg("--policy", args);
    if (typeof policyFile !== "string" || !policyFile || !isAbsolute(policyFile)) return 1;
    let rootValue: unknown;
    try {
      rootValue = (JSON.parse(readFileSync(policyFile, "utf8")) as { root?: unknown })?.root;
    } catch {
      return 1;
    }
    if (typeof rootValue !== "string") return 1;
    const policy = loadProjectPolicy(rootValue);
    if (!policy || policy.mode !== "delivery") return 1;
    if (projectPolicyFile(policy.root) !== policyFile) return 1;
    if (!loadProjectLink(policy.root)) return 1;

    const body = await readBounded(process.stdin, MAX_BODY);
    if (body === null) return 1;
    let event: unknown;
    try {
      event = JSON.parse(body.toString("utf8"));
    } catch {
      return 1;
    }
    if (!event || typeof event !== "object" || Array.isArray(event)) return 1;
    const record = event as Record<string, unknown>;
    const agentValue = record.agent;
    const agent: AgentKind =
      typeof agentValue === "string" && (AGENT_KINDS as readonly string[]).includes(agentValue)
        ? (agentValue as AgentKind)
        : "claude-code";
    const outbox = new ProjectOutbox(policy.root);
    try {
      outbox.enqueue(record, agent);
    } finally {
      outbox.close();
    }
    return 0;
  } catch {
    return 1;
  }
}
