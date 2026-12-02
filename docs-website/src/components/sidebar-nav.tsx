"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { getSection, normalizeHref, type NavSection } from "@/lib/nav";
import { SectionVariants } from "./section-variants";

/**
 * The current section's sidebar. It renders inside the docs layout (and the
 * mobile drawer), so it stays mounted across page changes and keeps its scroll
 * position; it scrolls only to bring the active page into view when that page
 * is out of sight (a direct load, the pager, search, back or forward).
 */
export function SidebarNav({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = normalizeHref(usePathname() || "/");
  const navRef = useRef<HTMLElement>(null);

  useEffect(() => {
    // Run after collapsible groups have applied their stored open state. A
    // timeout, not an animation frame: frames never fire in a background tab.
    const timer = setTimeout(() => revealActiveItem(navRef.current), 0);
    return () => clearTimeout(timer);
  }, [pathname]);

  return (
    <nav className="sidebar-nav" aria-label="Documentation" ref={navRef}>
      <SectionVariants
        href={pathname}
        render={(id) =>
          getSection(id).groups.map((section) =>
            section.collapsible ? (
              <CollapsibleGroup key={section.label} section={section} pathname={pathname} onNavigate={onNavigate} />
            ) : (
              <PlainSection key={section.label} section={section} pathname={pathname} onNavigate={onNavigate} />
            ),
          )
        }
      />
    </nav>
  );
}

/** Centres the visible active item in its scroll container if it is not fully in view. */
function revealActiveItem(nav: HTMLElement | null) {
  const container = nav?.closest<HTMLElement>(".docs-sidebar-inner, .drawer-body");
  if (!nav || !container) return;
  // A hidden section variant (or the hidden desktop sidebar) has no offsetParent.
  const item = Array.from(nav.querySelectorAll<HTMLElement>('[aria-current="page"]')).find((el) => el.offsetParent !== null);
  if (!item) return;
  const box = container.getBoundingClientRect();
  const rect = item.getBoundingClientRect();
  if (rect.top >= box.top && rect.bottom <= box.bottom) return;
  container.scrollTop += rect.top - box.top - (box.height - rect.height) / 2;
}

function PlainSection({
  section,
  pathname,
  onNavigate,
}: {
  section: NavSection;
  pathname: string;
  onNavigate?: () => void;
}) {
  return (
    <div className="nav-section">
      {section.label ? <p className="nav-label">{section.label}</p> : null}
      <ul>
        {section.items.map((item) => (
          <NavItem key={item.href} href={item.href} title={item.title} pathname={pathname} onNavigate={onNavigate} />
        ))}
      </ul>
    </div>
  );
}

function CollapsibleGroup({
  section,
  pathname,
  onNavigate,
}: {
  section: NavSection;
  pathname: string;
  onNavigate?: () => void;
}) {
  const containsActive = section.items.some((it) => normalizeHref(it.href) === pathname);
  const [open, setOpen] = useState<boolean>(true);

  useEffect(() => {
    const stored = localStorage.getItem(`sidebar-group:${section.label}`);
    if (stored !== null) setOpen(stored === "1");
    else if (containsActive) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section.label]);

  // Always keep the group with the active page expanded.
  useEffect(() => {
    if (containsActive) setOpen(true);
  }, [containsActive]);

  function toggle() {
    setOpen((v) => {
      const next = !v;
      try {
        localStorage.setItem(`sidebar-group:${section.label}`, next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  }

  return (
    <div className="nav-section">
      <button type="button" className="nav-group-toggle" aria-expanded={open} onClick={toggle}>
        <span className="nav-label">{section.label}</span>
        <ChevronDown size={14} className={`nav-chevron ${open ? "is-open" : ""}`} aria-hidden />
      </button>
      {open ? (
        <ul>
          {section.items.map((item) => (
            <NavItem key={item.href} href={item.href} title={item.title} pathname={pathname} onNavigate={onNavigate} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function NavItem({
  href,
  title,
  pathname,
  onNavigate,
}: {
  href: string;
  title: string;
  pathname: string;
  onNavigate?: () => void;
}) {
  const active = normalizeHref(href) === pathname;
  return (
    <li>
      <Link
        href={href}
        className={`nav-item ${active ? "is-active" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={onNavigate}
      >
        {title}
      </Link>
    </li>
  );
}
