import type { Commit, GitState } from "../../../../shared/model.ts";

/** Commits a recorded session reported creating, in graph order. */
export function recordedSessionCommits(git: GitState | null, sessionId: string | null): Commit[] {
  if (!git || !sessionId) return [];
  return git.commits.filter((c) => c.sessions?.includes(sessionId));
}
