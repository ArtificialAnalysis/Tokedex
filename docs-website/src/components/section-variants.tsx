import type { ReactNode } from "react";
import { sectionsOf, type SectionId } from "@/lib/nav";

/**
 * Renders `render(section)` for each section whose sidebar lists `href`. Most
 * pages belong to one section. A shared page belongs to several, so it renders
 * a variant for each and CSS shows the one named by `<html data-doc-section>`:
 * SectionScript sets that attribute before first paint and the header keeps it
 * current, so a shared page shows the reader's last section without a
 * hydration mismatch or a flash of the other section. The wrappers are keyed
 * by section and use `display: contents`, so the variant the reader sees keeps
 * its DOM (and its scroll position) when they move between section and shared
 * pages.
 */
export function SectionVariants({ href, render }: { href: string; render: (section: SectionId) => ReactNode }) {
  const sections = sectionsOf(href);
  const shared = sections.length > 1;
  return (
    <>
      {sections.map((id) => (
        <div key={id} className="section-variant" data-section-variant={shared ? id : undefined}>
          {render(id)}
        </div>
      ))}
    </>
  );
}
