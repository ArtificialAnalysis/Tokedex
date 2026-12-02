import type { ReactNode } from "react";
import { SidebarNav } from "./sidebar-nav";
import { TableOfContents } from "./toc";

/** Three-zone docs scaffold: sticky sidebar · centered content · sticky TOC. */
export function DocShell({ children }: { children: ReactNode }) {
  return (
    <div className="docs-layout">
      <aside className="docs-sidebar">
        <div className="docs-sidebar-inner">
          <SidebarNav />
        </div>
      </aside>
      <main className="docs-main">{children}</main>
      <div className="docs-toc">
        <div className="docs-toc-inner">
          <TableOfContents />
        </div>
      </div>
    </div>
  );
}
