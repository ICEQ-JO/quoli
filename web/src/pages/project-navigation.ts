/** Explicit lens/selection bookmarks retain their destination; a bare project opens its brief. */
export function projectLanding(search: string, sessionId: string | null) {
  if (sessionId) return null;
  const q = new URLSearchParams(search);
  if (q.get("view") === "sessions") return "sessions";
  if (q.has("lens") || q.has("sel")) return null;
  return "overview";
}
