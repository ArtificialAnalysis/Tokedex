"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { useLanguage } from "@/lib/lang-store";
import { useChoicesKey } from "@/lib/view-store";
import { VIEW_SWITCHES } from "@/lib/views.mjs";

type TocItem = { id: string; text: string; level: number };

/** The inline forms whose pieces only one view shows. */
const INLINE_FORMS = [".view-var", ...VIEW_SWITCHES.map((sw) => `.view-${sw.key}`)].join(", ");

/** A heading's text without the hidden words of its inline variants. */
function visibleText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (node instanceof HTMLElement && node.closest(INLINE_FORMS) && node.getClientRects().length === 0) return "";
  return Array.from(node.childNodes).map(visibleText).join("");
}

export function TableOfContents() {
  const pathname = usePathname();
  // a page with view blocks shows different headings per language and switch choice
  const lang = useLanguage();
  const choices = useChoicesKey();
  const [items, setItems] = useState<TocItem[]>([]);
  const [active, setActive] = useState<string>("");

  useEffect(() => {
    const headings = Array.from(
      document.querySelectorAll<HTMLElement>("article.prose h2, article.prose h3"),
    ).filter((h) => h.id && (!h.closest(".view-when") || h.getClientRects().length > 0)); // skip hidden views

    setItems(
      headings.map((h) => ({
        id: h.id,
        text: visibleText(h).replace(/#\s*$/, "").trim(),
        level: h.tagName === "H3" ? 3 : 2,
      })),
    );

    if (headings.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActive((visible[0].target as HTMLElement).id);
      },
      { rootMargin: "-80px 0px -70% 0px", threshold: [0, 1] },
    );

    headings.forEach((h) => observer.observe(h));
    return () => observer.disconnect();
  }, [pathname, lang, choices]);

  if (items.length === 0) {
    return <div className="toc" aria-hidden />;
  }

  return (
    <nav className="toc" aria-label="On this page">
      <p className="toc-heading">On this page</p>
      <ul>
        {items.map((it, i) => (
          <li key={`${it.id}-${i}`} className={`toc-item toc-l${it.level} ${active === it.id ? "is-active" : ""}`}>
            <a href={`#${it.id}`} onClick={() => setActive(it.id)}>
              {it.text}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
