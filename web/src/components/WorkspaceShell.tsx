import type { ReactNode } from "react";

type Props = {
  nav: ReactNode;
  children: ReactNode;
  mainId?: string;
  mainTabIndex?: number;
  mainClassName?: string;
  board?: boolean;
};

export function WorkspaceShell({
  nav,
  children,
  mainId,
  mainTabIndex,
  mainClassName,
  board = false,
}: Props) {
  const Main = board ? "div" : "main";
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
      <Main
        className={mainClassName ?? "shell-main"}
        id={mainId ?? (board ? undefined : "main")}
        tabIndex={mainTabIndex ?? (board ? undefined : -1)}
      >
        {children}
      </Main>
    </div>
  );
}
