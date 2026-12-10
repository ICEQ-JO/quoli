import type { ReactNode } from "react";

/** Shared navigation frame; local and hosted controllers supply their own real data. */
export function WorkspaceNav({ top, children }: { top: ReactNode; children: ReactNode }) {
  return (
    <nav className="nav" aria-label="Workspace">
      <div className="nav-top">{top}</div>
      {children}
    </nav>
  );
}
