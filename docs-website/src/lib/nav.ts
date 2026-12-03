/**
 * Information architecture for the Tokedex docs site. The NAV data + site
 * constants live in `nav-data.mjs` (runtime-neutral, shared with the plain-node
 * build script so the generated llms.txt / sitemap can't drift); this module
 * re-exports them with types and adds the section, sidebar, breadcrumb and
 * pager helpers.
 */
import {
  NAV as NAV_DATA,
  SECTIONS as SECTIONS_DATA,
  CANONICAL_URL as CANONICAL,
  SITE_NAME as NAME,
  SITE_VERSION as VERSION,
  SITE_DESCRIPTION as DESCRIPTION,
  GITHUB_URL as GH_URL,
} from "./nav-data.mjs";

export type NavLink = {
  title: string;
  href: string;
};

export type NavSection = {
  /** Eyebrow group label. Omitted for ungrouped top-level links. */
  label?: string;
  /** Collapsible disclosure group. */
  collapsible?: boolean;
  items: NavLink[];
};

export type SectionId = "gateway" | "sdk" | "cli";

/** A top-level section: its header link and its sidebar's groups in order. */
export type Section = NavLink & { id: SectionId; groups: NavSection[] };

export const GITHUB_URL: string = GH_URL;
export const SITE_NAME: string = NAME;
export const SITE_VERSION: string | null = VERSION;
export const CANONICAL_URL: string = CANONICAL;
export const SITE_DESCRIPTION: string = DESCRIPTION;

/** Every page once, in reading order (static routes, sitemap, llms.txt). */
export const NAV: NavSection[] = NAV_DATA as NavSection[];

/** The Gateway, SDK and CLI sections, in header order. */
export const SECTIONS: Section[] = SECTIONS_DATA as Section[];

/** The section a shared page shows when the reader has not visited another. */
export const DEFAULT_SECTION: SectionId = "gateway";

/** sessionStorage key, and <html> data attribute, for the last section visited. */
export const SECTION_STORAGE_KEY = "docs-section";
export const SECTION_ATTRIBUTE = "data-doc-section";

export function getSection(id: SectionId): Section {
  return SECTIONS.find((s) => s.id === id) ?? SECTIONS[0];
}

/** The sections whose sidebar lists `href`: one for most pages, several for a shared page. */
export function sectionsOf(href: string): SectionId[] {
  const h = normalizeHref(href);
  return SECTIONS.filter((s) => s.groups.some((g) => g.items.some((it) => it.href === h))).map((s) => s.id);
}

/** The pages of a section in sidebar order. */
function sectionPages(id: SectionId): NavLink[] {
  return getSection(id).groups.flatMap((g) => g.items);
}

/** Previous and next page within one section's sidebar order. */
export function getPager(href: string, section: SectionId): { prev: NavLink | null; next: NavLink | null } {
  const pages = sectionPages(section);
  const i = pages.findIndex((l) => l.href === normalizeHref(href));
  if (i === -1) return { prev: null, next: null };
  return {
    prev: i > 0 ? pages[i - 1] : null,
    next: i < pages.length - 1 ? pages[i + 1] : null,
  };
}

/** The section, then the page. Empty for a page outside every section. */
export function getBreadcrumb(href: string, section: SectionId): NavLink[] {
  const h = normalizeHref(href);
  const link = sectionPages(section).find((l) => l.href === h);
  if (!link) return [];
  const { title, href: home } = getSection(section);
  return [{ title, href: home }, link];
}

export function normalizeHref(href: string): string {
  if (href === "" || href === "/") return "/";
  return href.replace(/\/+$/, "");
}
