import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getDoc, getStaticSlugs } from "@/lib/content";
import { renderMarkdown } from "@/lib/mdx";
import { Breadcrumb } from "@/components/breadcrumb";
import { Pager } from "@/components/pager";
import { CopyMarkdownButton } from "@/components/copy-markdown-button";
import { stripTabMeta } from "@/lib/strip-tab-meta.mjs";
import { VIEW_SWITCHES, pageViews, parsePageSwitches, viewsToRawMarkdown, type PageLists } from "@/lib/views.mjs";
import { ViewBar } from "@/components/view-bar";

export const dynamicParams = false;

export async function generateStaticParams() {
  const slugs = await getStaticSlugs();
  return slugs.map((slug) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string[] }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const href = "/" + slug.join("/");
  const doc = await getDoc(href);
  if (!doc) return {};
  return {
    title: doc.frontmatter.title,
    description: doc.frontmatter.description,
    alternates: {
      canonical: href,
      // machine-readable Markdown twin (served by generate-raw-md.mjs at /<path>.md)
      types: { "text/markdown": `${href}.md` },
    },
  };
}

/** `data-apis="chat messages" data-api-first="chat"` and the same for each switch the page lists. */
function switchAttributes(lists: Required<PageLists>): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const sw of VIEW_SWITCHES) {
    const ids = lists[sw.list as keyof PageLists];
    if (ids.length === 0) continue;
    attributes[`data-${sw.list}`] = ids.join(" ");
    attributes[`data-${sw.key}-first`] = ids[0];
  }
  return attributes;
}

export default async function DocPage({ params }: { params: Promise<{ slug: string[] }> }) {
  const { slug } = await params;
  const href = "/" + slug.join("/");
  const doc = await getDoc(href);
  if (!doc) notFound();
  let lists: Required<PageLists>;
  let views: ReturnType<typeof pageViews>;
  try {
    lists = parsePageSwitches(doc.frontmatter);
    views = pageViews(doc.body, lists);
  } catch (error) {
    throw new Error(`${href}: ${(error as Error).message}`, { cause: error });
  }
  const content = await renderMarkdown(doc.body, lists);
  const article = <article className="prose">{content}</article>;
  return (
    <>
      <Breadcrumb href={href} />
      <div className="page-tools">
        {/* the copy payload is the served Markdown: tab=<group> markers stripped
            and view blocks labelled, as in the raw .md twin */}
        <CopyMarkdownButton
          markdown={viewsToRawMarkdown(stripTabMeta(doc.body), lists)}
          path={href}
          title={doc.frontmatter.title ?? href}
        />
      </div>
      {Object.values(views).some(Boolean) ? (
        // the switches and the CSS that applies them: data-<list> / data-<key>-first
        // (data-apis, data-api-first, …) let a page fall back to its first id
        // when the reader's choice is not offered
        <div className="doc-view" {...switchAttributes(lists)}>
          <ViewBar lang={views.lang} lists={lists} />
          {article}
        </div>
      ) : (
        article
      )}
      <Pager href={href} />
    </>
  );
}
