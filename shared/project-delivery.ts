import type { AgentKind } from "./model.ts";

export const PROJECT_BATCH_VERSION = 1;
export const PROJECT_EVENT_BYTES = 256 * 1024;
export const PROJECT_BATCH_BYTES = 512 * 1024;
export const PROJECT_BATCH_EVENTS = 100;

export interface ProjectEnvelope {
  event_id: string;
  source_sequence: number;
  recorded_at: string;
  agent: AgentKind;
  payload: Record<string, unknown>;
}

export interface ProjectBatch {
  schema_version: typeof PROJECT_BATCH_VERSION;
  events: ProjectEnvelope[];
}
