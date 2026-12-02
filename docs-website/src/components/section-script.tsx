import { DEFAULT_SECTION, SECTIONS, SECTION_ATTRIBUTE, SECTION_STORAGE_KEY } from "@/lib/nav";

/**
 * Runs before hydration (in <head>) to put the reader's last-visited section
 * on <html>, so a shared page paints that section's sidebar, breadcrumb and
 * pager from the start. sessionStorage keeps it across reloads in this tab; a
 * reader who lands on a shared page in a new visit gets the default section.
 */
export function SectionScript() {
  const ids = JSON.stringify(SECTIONS.map((section) => section.id));
  const js = `(function(){try{var s=sessionStorage.getItem(${JSON.stringify(SECTION_STORAGE_KEY)});document.documentElement.setAttribute(${JSON.stringify(SECTION_ATTRIBUTE)},${ids}.indexOf(s)>=0?s:${JSON.stringify(DEFAULT_SECTION)});}catch(e){}})();`;
  return <script dangerouslySetInnerHTML={{ __html: js }} />;
}
