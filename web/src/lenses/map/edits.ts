import type { CodeSymbol, ToolCall } from "../../../../shared/model.ts";

export interface FileEdit {
  file: string;
  /** New text of each replacement; blank pieces (pure deletions) are dropped. */
  added: string[];
  /** True when the whole file changed, so no symbol can be singled out. */
  whole: boolean;
}

/** The text an Edit, MultiEdit or Write call put into its file, as recorded. */
export function editOf(call: ToolCall): FileEdit | null {
  return editsOf(call)[0] ?? null;
}

/** File-level edit evidence from one successful edit call, limited to admitted files. */
export function editsOf(call: ToolCall): FileEdit[] {
  if (call.category !== "edit" || call.status !== "ok") return [];
  const admitted = new Set(call.files);
  if (admitted.size === 0) return [];
  const input = asRecord(call.input);
  const patch = patchText(input);
  if (patch !== null) return patchEdits(patch, admitted);

  const file = call.files[0];
  if (!file || !admitted.has(file)) return [];
  const added = replacementAdded(input);
  return [{ file, added: added.filter((a) => a.trim()), whole: typeof input.content === "string" }];
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function replacementAdded(input: Record<string, unknown>): string[] {
  const added: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string") added.push(v);
  };
  push(input.new_string);
  push(input.newString);
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) {
      const r = asRecord(e);
      push(r.new_string);
      push(r.newString);
    }
  }
  return added;
}

function patchText(input: Record<string, unknown>): string | null {
  for (const key of ["patch", "input", "command"] as const) {
    const v = input[key];
    if (typeof v === "string" && v.includes("*** Begin Patch")) return v;
  }
  return null;
}

interface PatchSection {
  kind: "add" | "update" | "delete";
  path: string;
  moveTo: string | null;
  lines: string[];
}

function parsePatch(text: string): PatchSection[] | null {
  const lines = text.split(/\r?\n/);
  const begin = lines.findIndex((l) => l.startsWith("*** Begin Patch"));
  if (begin < 0) return null;
  const end = lines.findIndex((l, i) => i > begin && l.startsWith("*** End Patch"));
  if (end < 0) return null;

  const sections: PatchSection[] = [];
  let current: PatchSection | null = null;
  for (const line of lines.slice(begin + 1, end)) {
    const head = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (head) {
      current = {
        kind: head[1].toLowerCase() as PatchSection["kind"],
        path: head[2].trim(),
        moveTo: null,
        lines: [],
      };
      sections.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("*** Move to: ")) {
      current.moveTo = line.slice("*** Move to: ".length).trim();
      continue;
    }
    if (line.startsWith("*** End of File")) continue;
    current.lines.push(line);
  }
  return sections;
}

function patchEdits(text: string, admitted: Set<string>): FileEdit[] {
  const sections = parsePatch(text);
  if (sections === null) return [];
  const out: FileEdit[] = [];
  const byFile = new Map<string, FileEdit>();
  for (const section of sections) {
    const file = resolvePatchFile(section, admitted);
    if (!file) continue;
    const edit = byFile.get(file) ?? { file, added: [], whole: false };
    if (!byFile.has(file)) {
      byFile.set(file, edit);
      out.push(edit);
    }
    if (section.kind === "add" || section.kind === "delete") {
      edit.whole = true;
      edit.added = [];
      continue;
    }
    if (section.moveTo && !admittedMatch(section.moveTo, admitted)) {
      // Rename target not unambiguously recorded: keep file-level evidence only.
      edit.whole = true;
      edit.added = [];
      continue;
    }
    // Update: capture added replacement text only from supported hunks.
    for (const piece of addedPieces(section.lines)) edit.added.push(piece);
    edit.added = edit.added.filter((a) => a.trim());
  }
  return out;
}

function resolvePatchFile(section: PatchSection, admitted: Set<string>): string | null {
  if (section.kind === "update" && section.moveTo) {
    const target = admittedMatch(section.moveTo, admitted);
    if (target) return target;
    return admittedMatch(section.path, admitted);
  }
  return admittedMatch(section.path, admitted);
}

function admittedMatch(path: string, admitted: Set<string>): string | null {
  if (admitted.has(path)) return path;
  const tail = `/${path}`;
  let found: string | null = null;
  for (const file of admitted) {
    if (file === path || file.endsWith(tail) || path.endsWith(`/${file}`)) {
      if (found && found !== file) return null;
      found = file;
    }
  }
  return found;
}

function addedPieces(lines: string[]): string[] {
  const pieces: string[] = [];
  let block: string[] = [];
  let inHunk = false;
  const flush = () => {
    if (block.length > 0) {
      pieces.push(block.join("\n"));
      block = [];
    }
  };
  for (const line of lines) {
    if (line.startsWith("@@")) {
      flush();
      inHunk = true;
      continue;
    }
    if (line.startsWith("***")) {
      flush();
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) {
      block.push(line.slice(1));
      continue;
    }
    if (line.startsWith("-") || line.startsWith(" ") || line === "") {
      flush();
      continue;
    }
    flush();
  }
  flush();
  return pieces;
}

/**
 * Symbols whose lines contain text an edit added. Derived by finding the new text in the file as it
 * is now, so a later edit that moved or removed it hides it. The innermost symbol wins: a method
 * is marked, not its class.
 */
export function editedSymbols(text: string, symbols: CodeSymbol[], added: string[]): Set<string> {
  const hit = new Set<string>();
  for (const piece of added) {
    const at = text.indexOf(piece);
    if (at < 0 || text.indexOf(piece, at + 1) !== -1) continue;
    const first = text.slice(0, at).split("\n").length;
    const last = first + piece.replace(/\n+$/, "").split("\n").length - 1;
    const inside = symbols.filter(
      (s) => s.kind !== "module" && s.startLine <= last && s.endLine >= first,
    );
    for (const s of inside) {
      const wraps = inside.some(
        (o) =>
          o !== s &&
          o.startLine >= s.startLine &&
          o.endLine <= s.endLine &&
          (o.startLine > s.startLine || o.endLine < s.endLine),
      );
      if (!wraps) hit.add(s.id);
    }
  }
  return hit;
}
