export type FileEditKind =
  | "matched"
  | "whole"
  | "no-added-text"
  | "over-cap"
  | "read-failed"
  | "no-match";

export interface FileEditStatus {
  file: string;
  kind: FileEditKind;
}

export function computeFileStatuses(
  fileEdits: Map<string, { added: string[]; whole: boolean }>,
  omittedByCap: string[],
  ready: boolean,
  failedFiles: Set<string>,
  matchedFileSet: Set<string>,
): FileEditStatus[] {
  const out: FileEditStatus[] = [];
  for (const [file, info] of fileEdits) {
    if (info.whole) {
      out.push({ file, kind: "whole" });
      continue;
    }
    if (info.added.length === 0) {
      out.push({ file, kind: "no-added-text" });
      continue;
    }
    if (omittedByCap.includes(file)) {
      out.push({ file, kind: "over-cap" });
      continue;
    }
    if (ready && failedFiles.has(file)) {
      out.push({ file, kind: "read-failed" });
      continue;
    }
    if (ready && matchedFileSet.has(file)) {
      out.push({ file, kind: "matched" });
      continue;
    }
    out.push({ file, kind: "no-match" });
  }
  return out;
}
