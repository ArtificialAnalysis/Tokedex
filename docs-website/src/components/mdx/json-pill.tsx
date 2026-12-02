import Link from "next/link";

/**
 * "Get as JSON" ghost pill — mono, `{ }` glyph, a quiet link to a machine-readable
 * twin of the section (DESIGN phase-2 §2f: offer the JSON without cluttering the
 * tables). Reusable: rendered directly in TSX (e.g. the language-support matrix
 * legend) and via the markdown `json-pill` block wrapper below.
 */
export function JsonPill({ href, label }: { href: string; label?: string }) {
  const isStatic = href.endsWith(".json") || href.endsWith(".txt");
  const content = (
    <>
      <span className="json-pill-glyph" aria-hidden>
        {"{ }"}
      </span>
      <span className="json-pill-label">{label ?? href}</span>
    </>
  );
  // Static public files (/catalog.json …) are not app routes — plain <a> so the
  // router never client-navigates to a 404.
  return isStatic ? (
    <a href={href} className="json-pill">
      {content}
    </a>
  ) : (
    <Link href={href} className="json-pill">
      {content}
    </Link>
  );
}

/**
 * Markdown adapter for the `json-pill` hast element (a ```json-pill fenced block
 * carrying `{ "href", "label" }`, extracted by rehypeExtractComponentBlocks).
 * Wraps the pill in a right-aligned row so it sits as a quiet toolbar under a
 * section heading, above the table.
 */
export function JsonPillBlock({ href, label }: { href?: string; label?: string }) {
  if (!href) return null;
  return (
    <div className="json-pill-row">
      <JsonPill href={href} label={label} />
    </div>
  );
}
