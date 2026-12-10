import type { ReactNode } from "react";

export function BoardHeader({ context, children }: { context: ReactNode; children: ReactNode }) {
  return (
    <header className="topbar">
      <div className="board-context">{context}</div>
      <div className="board-navigation">{children}</div>
    </header>
  );
}
