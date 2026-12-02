import type { AnchorHTMLAttributes, ImgHTMLAttributes, ReactNode, TableHTMLAttributes } from "react";
import Link from "next/link";
import { CodeFigure } from "./mdx/code-block";
import { Mermaid } from "./mdx/mermaid";
import { Blockquote, Callout } from "./mdx/callout";
import { CodeTabs, type CodeTab } from "./code-tabs";
import { JsonPillBlock } from "./mdx/json-pill";
import { LanguageSupportMatrix } from "./mdx/language-support-matrix";

/**
 * Adapter for the <code-tabs> hast element produced by rehypeCollapseTabWraps:
 * its `tabs` property arrives as a JSON string (MDX passes element properties
 * as props verbatim), which we parse into the CodeTabs component.
 */
function CodeTabsBlock({ tabs }: { tabs?: string }) {
  if (!tabs) return null;
  let parsed: CodeTab[];
  try {
    parsed = JSON.parse(tabs) as CodeTab[];
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  return <CodeTabs tabs={parsed} />;
}

function A({ href = "", children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement>) {
  const isExternal = /^https?:\/\//.test(href);
  if (isExternal) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" {...rest}>
        {children}
      </a>
    );
  }
  return (
    <Link href={href} {...rest}>
      {children}
    </Link>
  );
}

function Table({ children, ...rest }: TableHTMLAttributes<HTMLTableElement> & { children?: ReactNode }) {
  return (
    <div className="table-wrap">
      <table {...rest}>{children}</table>
    </div>
  );
}

/** A screenshot from `public/images/`: bordered, never wider than the text column, loaded lazily. */
function Screenshot({ alt = "", ...rest }: ImgHTMLAttributes<HTMLImageElement>) {
  // next/image needs a fixed size at build time; Markdown gives none.
  // eslint-disable-next-line @next/next/no-img-element
  return <img alt={alt} loading="lazy" decoding="async" className="doc-screenshot" {...rest} />;
}

export const mdxComponents = {
  a: A,
  img: Screenshot,
  table: Table,
  blockquote: Blockquote,
  figure: CodeFigure,
  mermaid: Mermaid,
  "code-tabs": CodeTabsBlock,
  // first-party component fences (extracted by rehypeExtractComponentBlocks)
  "json-pill": JsonPillBlock,
  "language-support-matrix": LanguageSupportMatrix,
  // available for explicit use if any page is converted to MDX later
  Callout,
} as const;
