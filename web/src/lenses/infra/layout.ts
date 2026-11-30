export type Positions = Record<string, { x: number; y: number }>;

function key(root: string | null): string {
  return `quoli.infra.${root}`;
}

function isPosition(value: unknown): value is { x: number; y: number } {
  if (!value || typeof value !== "object") return false;
  const pos = value as { x?: unknown; y?: unknown };
  return Number.isFinite(pos.x) && Number.isFinite(pos.y);
}

/** Saved manual card positions for one project; malformed or non-finite entries are ignored. */
export function loadPositions(root: string | null): Positions {
  try {
    const raw = JSON.parse(localStorage.getItem(key(root)) ?? "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Positions = {};
    for (const [id, pos] of Object.entries(raw)) {
      if (isPosition(pos)) out[id] = { x: pos.x as number, y: pos.y as number };
    }
    return out;
  } catch {
    return {};
  }
}

export function savePositions(root: string | null, positions: Positions): void {
  try {
    localStorage.setItem(key(root), JSON.stringify(positions));
  } catch {}
}

export function clearPositions(root: string | null): void {
  try {
    localStorage.removeItem(key(root));
  } catch {}
}
