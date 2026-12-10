import type { ReactNode } from "react";

type Props = {
  nav: ReactNode;
  children: ReactNode;
  mainId?: string;
  mainTabIndex?: number;
  mainClassName?: string;
};

export function WorkspaceShell({ nav, children, mainId, mainTabIndex, mainClassName }: Props) {
  return (
    <div className="shell">
      {/* biome-ignore lint/a11y/useValidAnchor: a real in-page link that also moves focus */}
      <a
        href="#main"
        className="skip-link"
        onClick={(e) => {
          e.preventDefault();
          const el = document.getElementById(mainId ?? "main");
          el?.focus();
        }}
      >
        Skip to content
      </a>
      {nav}
      <main className={mainClassName ?? "shell-main"} id={mainId} tabIndex={mainTabIndex}>
        {children}
      </main>
    </div>
  );
}
