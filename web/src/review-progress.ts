import { useSyncExternalStore } from "react";
import type { SessionSummary } from "../../shared/model.ts";

type Snapshot = Pick<SessionSummary, "id" | "projectId" | "evidenceKey">;
const key = (s: Snapshot) => `quoli.reviewSnapshot.${s.projectId}.${s.id}`;
const CHANGE = "quoli:review-progress";
let revision = 0;
const subscribe = (changed: () => void) => {
  const onChange = () => {
    revision++;
    changed();
  };
  window.addEventListener(CHANGE, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGE, onChange);
    window.removeEventListener("storage", onChange);
  };
};
export function useReviewVersion() {
  return useSyncExternalStore(subscribe, () => revision);
}

export function isAcknowledged(s: Snapshot, storage?: Pick<Storage, "getItem">): boolean {
  try {
    return !!s.evidenceKey && (storage ?? localStorage).getItem(key(s)) === s.evidenceKey;
  } catch {
    return false;
  }
}

/** Personal presentation metadata only; never writes events, file marks or shared approval. */
export function saveAcknowledgement(
  s: Snapshot,
  acknowledged: boolean,
  storage: Pick<Storage, "setItem" | "removeItem">,
) {
  if (!s.evidenceKey)
    throw new Error("Update your local Quoli server to acknowledge this snapshot.");
  if (acknowledged) storage.setItem(key(s), s.evidenceKey);
  else storage.removeItem(key(s));
}

export function acknowledge(s: Snapshot, value: boolean) {
  saveAcknowledgement(s, value, localStorage);
  window.dispatchEvent(new Event(CHANGE));
}
