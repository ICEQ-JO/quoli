import type { Commit, GitState } from "../../../../shared/model.ts";

/** Commits a recorded session reported creating, in graph order. */
export function recordedSessionCommits(git: GitState | null, sessionId: string | null): Commit[] {
  if (!git || !sessionId) return [];
  return git.commits.filter((c) => c.sessions?.includes(sessionId));
}

/** Top offset for a commit row in the virtualized git graph, or null when absent. */
export function commitRowTop(
  commits: Pick<Commit, "sha">[],
  sha: string,
  lead: number,
  row: number,
): number | null {
  const i = commits.findIndex((c) => c.sha === sha);
  return i < 0 ? null : (lead + i) * row;
}
