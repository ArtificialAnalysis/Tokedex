import { useEffect } from "react";
import { SECTION_ATTRIBUTE, SECTION_STORAGE_KEY, type SectionId } from "./nav";

/**
 * Records the section of the page being read (null on a shared page or the
 * home page, which leave it unchanged): on <html>, where CSS uses it to pick a
 * shared page's sidebar, breadcrumb and pager, and in sessionStorage, where
 * SectionScript reads it back before paint after a reload.
 */
export function useRememberSection(section: SectionId | null) {
  useEffect(() => {
    if (!section) return;
    document.documentElement.setAttribute(SECTION_ATTRIBUTE, section);
    try {
      sessionStorage.setItem(SECTION_STORAGE_KEY, section);
    } catch {
      /* storage blocked: the attribute still holds for this page view */
    }
  }, [section]);
}
