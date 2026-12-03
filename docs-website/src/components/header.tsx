"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Menu, Search, X } from "lucide-react";
import { GitHubIcon, Logo } from "./icons";
import { ThemeToggle } from "./theme-toggle";
import { CommandPalette } from "./command-palette";
import { SidebarNav } from "./sidebar-nav";
import { GITHUB_URL, SECTIONS, SITE_VERSION, normalizeHref, sectionsOf } from "@/lib/nav";
import { useRememberSection } from "@/lib/use-remember-section";
import { useFocusTrap } from "@/lib/use-focus-trap";
import type { DocMeta } from "@/lib/content";

export function Header({ searchIndex }: { searchIndex: DocMeta[] }) {
  const pathname = normalizeHref(usePathname() || "/");
  // One section for a section page; several for a shared page, none for the home page.
  const pageSections = sectionsOf(pathname);
  const ownSection = pageSections.length === 1 ? pageSections[0] : null;
  useRememberSection(ownSection);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const drawerRef = useFocusTrap<HTMLDivElement>(drawerOpen, closeDrawer);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Close the mobile drawer on route change and lock body scroll while open.
  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  useEffect(() => {
    document.body.style.overflow = drawerOpen ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [drawerOpen]);

  // On a shared page each of its sections' links carries is-shared and CSS highlights the one
  // named by <html data-doc-section>.
  function linkClass(id: string) {
    if (pageSections.length > 1) return "is-shared";
    return ownSection === id ? "is-active" : "";
  }

  return (
    <header className={`site-header ${scrolled ? "is-scrolled" : ""}`}>
      <div className="header-inner">
        <div className="header-left">
          <button
            type="button"
            className="icon-btn header-menu"
            aria-label="Open navigation menu"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen(true)}
          >
            <Menu size={20} aria-hidden />
          </button>
          <Logo />
          {SITE_VERSION ? <span className="version-badge">{SITE_VERSION}</span> : null}
        </div>

        <nav className="primary-nav" aria-label="Primary">
          {SECTIONS.map((s) => (
            <Link key={s.id} href={s.href} data-section={s.id} className={`primary-link ${linkClass(s.id)}`}>
              {s.title}
            </Link>
          ))}
        </nav>

        <div className="header-right">
          <button type="button" className="search-entry" onClick={() => setPaletteOpen(true)} aria-label="Search docs">
            <Search size={15} aria-hidden />
            <span className="search-entry-label">Search docs</span>
            <kbd className="kbd">⌘K</kbd>
          </button>
          <button
            type="button"
            className="icon-btn search-icon-btn"
            onClick={() => setPaletteOpen(true)}
            aria-label="Search docs"
          >
            <Search size={18} aria-hidden />
          </button>
          <a
            className="icon-btn"
            href={GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Tokedex on GitHub"
          >
            <GitHubIcon size={18} />
          </a>
          <ThemeToggle />
        </div>
      </div>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} index={searchIndex} />

      {/* Portal the drawer to <body>: the sticky header's backdrop-filter makes it
          the containing block for fixed descendants, which otherwise clips this
          full-viewport sheet to the 56px header box. On <body> it fills 100dvh. */}
      {drawerOpen && typeof document !== "undefined"
        ? createPortal(
            <div className="drawer-root">
              <div className="drawer-scrim" onClick={closeDrawer} aria-hidden />
              <div className="drawer" role="dialog" aria-modal="true" aria-label="Navigation" ref={drawerRef}>
                <div className="drawer-head">
                  <Logo />
                  <button type="button" className="icon-btn" aria-label="Close navigation menu" onClick={closeDrawer}>
                    <X size={20} aria-hidden />
                  </button>
                </div>
                {/* Search + Theme pinned at the top, above the scrolling nav */}
                <div className="drawer-tools">
                  <button
                    type="button"
                    className="drawer-search"
                    onClick={() => {
                      closeDrawer();
                      setPaletteOpen(true);
                    }}
                  >
                    <Search size={16} aria-hidden />
                    <span>Search docs</span>
                    <kbd className="kbd">⌘K</kbd>
                  </button>
                  <ThemeToggle />
                </div>
                <div className="drawer-body">
                  <nav className="drawer-primary" aria-label="Primary">
                    {SECTIONS.map((s) => (
                      <Link
                        key={s.id}
                        href={s.href}
                        data-section={s.id}
                        className={`drawer-primary-link ${linkClass(s.id)}`}
                        onClick={closeDrawer}
                      >
                        {s.title}
                      </Link>
                    ))}
                  </nav>
                  <SidebarNav onNavigate={closeDrawer} />
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </header>
  );
}
