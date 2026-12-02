import { evaluate } from "next-mdx-remote-client/rsc";
import type { MDXComponents } from "next-mdx-remote-client/rsc";
import remarkGfm from "remark-gfm";
import rehypeSlug from "rehype-slug";
import rehypePrettyCode, { type Options as PrettyCodeOptions } from "rehype-pretty-code";
import { mdxComponents } from "@/components/mdx-components";
import { aaRouterCodeTheme } from "./shiki-theme";
import {
  remarkHeadingIds,
  rehypeExtractMermaid,
  rehypeExtractComponentBlocks,
  rehypeHeadingAnchors,
} from "./mdx-plugins";
import { remarkTabMeta, rehypeWrapTabRuns, rehypeCollapseTabWraps } from "./code-tabs-md";
import { remarkViews } from "./views-remark";
import { prepareViewSource, type PageLists } from "./views.mjs";

const prettyCodeOptions: PrettyCodeOptions = {
  theme: aaRouterCodeTheme,
  keepBackground: true,
  defaultLang: { block: "plaintext", inline: "plaintext" },
  bypassInlineCode: true,
};

/**
 * Compile a markdown string to a React element using the Tokedex pipeline:
 * GFM tables, explicit {#id} anchors, mermaid extraction, Shiki highlighting
 * with the branded always-dark theme, and hover anchor links.
 *
 * Uses next-mdx-remote-client (maintained fork of archived next-mdx-remote).
 * Content is compiled as markdown (`format: "md"`), not MDX JSX.
 */
export async function renderMarkdown(markdown: string, lists: PageLists = {}) {
  // validate :::when blocks and the inline view forms (the build fails on bad
  // markup) and give each block marker a paragraph of its own for remarkViews
  const source = prepareViewSource(markdown, lists);
  const { content, error } = await evaluate({
    source,
    components: mdxComponents as unknown as MDXComponents,
    options: {
      parseFrontmatter: false,
      // Content is first-party markdown only; strip ESM constructs if any slip in.
      disableImports: true,
      disableExports: true,
      mdxOptions: {
        format: "md",
        remarkPlugins: [remarkGfm, remarkHeadingIds, [remarkViews, lists], remarkTabMeta],
        rehypePlugins: [
          rehypeExtractMermaid,
          // first-party component fences → mapped elements, BEFORE pretty-code
          rehypeExtractComponentBlocks,
          rehypeSlug,
          // group marked fences BEFORE pretty-code (the marker is stripped by the
          // Shiki pass), then collapse the highlighted runs into <code-tabs> AFTER.
          rehypeWrapTabRuns,
          [rehypePrettyCode, prettyCodeOptions],
          rehypeCollapseTabWraps,
          rehypeHeadingAnchors,
        ],
      },
    },
  });
  if (error) throw error;
  return content;
}
