import type { ReactNode } from "react";
import { DocShell } from "@/components/doc-shell";

/**
 * The docs shell lives in this route-group layout, above the [...slug] segment,
 * so the sidebar and its scroll container stay mounted while the reader moves
 * between pages. Inside the page, they would remount on every navigation and
 * the sidebar would scroll back to the top.
 */
export default function DocsLayout({ children }: { children: ReactNode }) {
  return <DocShell>{children}</DocShell>;
}
