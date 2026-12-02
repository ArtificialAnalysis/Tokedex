"use client";

import { Command } from "cmdk";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ArrowRight, FileText, Hash } from "lucide-react";
import type { DocMeta } from "@/lib/content";
import { NAV, getSection, normalizeHref, sectionsOf } from "@/lib/nav";
import { SEARCH_INDEX_VERSION, searchDocs, type SearchIndex, type Segment } from "@/lib/search.mjs";

/** "Gateway", "SDK", "CLI", or "Gateway · SDK · CLI" for a page in several sidebars. */
function sectionLabelOf(href: string) {
  return sectionsOf(href)
    .map((id) => getSection(id).title)
    .join(" · ");
}

function Snippet({ segments }: { segments: Segment[] }) {
  return (
    <span className="cmd-snippet">
      {segments.map((segment, i) => (segment.hit ? <mark key={i}>{segment.text}</mark> : <span key={i}>{segment.text}</span>))}
    </span>
  );
}

export function CommandPalette({
  open,
  onOpenChange,
  index,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  index: DocMeta[];
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  // The full-text index (public/search-index.json), fetched the first time the
  // box opens. Until it arrives, or if it cannot be read, titles and
  // descriptions are searched instead.
  const [fullText, setFullText] = useState<SearchIndex | null>(null);
  const [loadState, setLoadState] = useState<"idle" | "loading" | "done">("idle");
  const byHref = useMemo(() => new Map(index.map((d) => [normalizeHref(d.href), d])), [index]);
  const titlesOnly = useMemo<SearchIndex>(
    () => ({
      version: SEARCH_INDEX_VERSION,
      pages: index.map((d) => ({ href: d.href, title: d.title })),
      sections: index.map((d, page) => ({ page, heading: null, id: null, text: d.description, code: "" })),
    }),
    [index],
  );

  useEffect(() => {
    if (!open || loadState !== "idle") return;
    setLoadState("loading");
    fetch("/search-index.json")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: SearchIndex | null) => {
        if (data?.version === SEARCH_INDEX_VERSION) setFullText(data);
      })
      .catch(() => {})
      .finally(() => setLoadState("done"));
  }, [open, loadState]);

  const results = useMemo(() => (query.trim() ? searchDocs(fullText ?? titlesOnly, query) : []), [query, fullText, titlesOnly]);

  function changeOpen(next: boolean) {
    if (!next) setQuery("");
    onOpenChange(next);
  }

  function go(href: string) {
    changeOpen(false);
    router.push(href);
  }

  return (
    <Command.Dialog
      open={open}
      onOpenChange={changeOpen}
      label="Search documentation"
      className="cmd"
      shouldFilter={false}
    >
      <div className="cmd-input-row">
        <Command.Input value={query} onValueChange={setQuery} placeholder="Search the docs…" />
        <kbd className="kbd">Esc</kbd>
      </div>
      <Command.List>
        <Command.Empty>No results found.</Command.Empty>
        {query.trim()
          ? results.map((result) => (
              <Command.Item key={result.key} value={result.key} onSelect={() => go(result.href)}>
                {result.heading ? (
                  <Hash size={15} className="cmd-item-icon" aria-hidden />
                ) : (
                  <FileText size={15} className="cmd-item-icon" aria-hidden />
                )}
                <span className="cmd-text">
                  <span className="cmd-title">
                    {result.heading ?? result.title}
                    <span className="cmd-section">{result.heading ? result.title : sectionLabelOf(result.pageHref)}</span>
                  </span>
                  {result.snippet.length ? <Snippet segments={result.snippet} /> : null}
                </span>
                <ArrowRight size={14} className="cmd-go" aria-hidden />
              </Command.Item>
            ))
          : NAV.map((section, si) => (
              <Command.Group key={section.label ?? `section-${si}`} heading={section.label ?? "Documentation"}>
                {section.items.map((item) => {
                  const meta = byHref.get(normalizeHref(item.href));
                  const sectionLabel = sectionLabelOf(item.href);
                  return (
                    <Command.Item key={item.href} value={item.href} onSelect={() => go(item.href)}>
                      <FileText size={15} className="cmd-item-icon" aria-hidden />
                      <span className="cmd-text">
                        <span className="cmd-title">
                          {item.title}
                          {sectionLabel ? <span className="cmd-section">{sectionLabel}</span> : null}
                        </span>
                        {meta?.description ? <span className="cmd-desc">{meta.description}</span> : null}
                      </span>
                      <ArrowRight size={14} className="cmd-go" aria-hidden />
                    </Command.Item>
                  );
                })}
              </Command.Group>
            ))}
      </Command.List>
    </Command.Dialog>
  );
}
