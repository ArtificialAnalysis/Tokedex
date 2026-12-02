// Builds the site's full-text search index: every published page cut into
// sections at its `##` and `###` headings, each section's prose as plain text
// and its code as a set of searchable words. scripts/generate-raw-md.mjs
// writes it to public/search-index.json; the search box (command-palette.tsx)
// fetches it the first time it opens and queries it with search.mjs.

import { headingAnchors, proseLines } from "./headings.mjs";
import { SEARCH_INDEX_VERSION } from "./search.mjs";
import { viewsToRawMarkdown } from "./views.mjs";

/** Headings at these depths start a section; deeper ones stay in its text. */
const SECTION_DEPTHS = new Set([2, 3]);

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const WHEN_OPEN_RE = /^:::when(?=\s|$)/;
const CLOSE_RE = /^:::\s*$/;

/** Words too common in code samples to help a search. */
const CODE_STOPWORDS = new Set(
  "and are as async await break case catch class const def else export false fn for from function if impl import in let match mut new none not null or pub return self the this true try use var with".split(
    " ",
  ),
);

/** Remove emphasis, link, image and HTML markup from prose outside code spans. */
function stripInlineMarkup(text) {
  return text
    .replace(/<!--.*?-->/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[A-Za-z][^>]*>/g, " ")
    .replace(/\*\*|__/g, "")
    .replace(/(^|[\s(])[*_](\S(?:[^*_]*\S)?)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1");
}

/**
 * One line of Markdown prose as plain text: block markers (lists, quotes,
 * table pipes) dropped, inline code kept as its text, other markup removed.
 */
export function proseLineToText(line) {
  if (/^[\s|:-]+$/.test(line)) return ""; // a table's rule row, or a horizontal rule
  const isRow = /^\s*\|/.test(line);
  const body = line
    .replace(/^\s{0,3}(?:>\s?)+/, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/^#{1,6}\s+/, "");
  const parts = [];
  let last = 0;
  for (const span of body.matchAll(/(`+)(.+?)\1/g)) {
    parts.push(stripInlineMarkup(body.slice(last, span.index)));
    parts.push(span[2].trim());
    last = span.index + span[0].length;
  }
  parts.push(stripInlineMarkup(body.slice(last)));
  let text = parts.join("");
  if (isRow) text = text.replace(/(?<!\\)\|/g, " ").replace(/\\\|/g, "|");
  return text.replace(/\s+/g, " ").trim();
}

/** The searchable words in a line of code: identifiers, flags, paths, and their parts. */
export function codeWords(line) {
  const words = new Set();
  for (const match of line.matchAll(/[A-Za-z0-9_$@-][A-Za-z0-9_$@.:/=-]*/g)) {
    const token = match[0].replace(/[.:/=-]+$/, "");
    for (const word of [token, ...token.split(/[.:/=]+/)]) {
      const lower = word.toLowerCase();
      if (lower.length < 3 || /^[\d.:/=-]+$/.test(lower) || CODE_STOPWORDS.has(lower)) continue;
      words.add(lower);
    }
  }
  return words;
}

/**
 * A section's Markdown as `{ text, code }`: its prose as one line of plain
 * text, and the distinct words of its code blocks, space-separated.
 *
 * @param {string} markdown
 */
export function markdownToSearchText(markdown) {
  const text = [];
  const code = new Set();
  let fence = null;
  for (const line of markdown.split("\n")) {
    const open = line.match(FENCE_RE);
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null;
      else for (const word of codeWords(line)) code.add(word);
      continue;
    }
    if (open) {
      fence = open[1];
      continue;
    }
    if (/^#\s/.test(line)) continue; // the page title, which the index holds already
    const plain = proseLineToText(line);
    if (plain) text.push(plain);
  }
  return { text: text.join(" "), code: [...code].join(" ") };
}

/**
 * The lines (1-based) that sit inside a `:::when` view block, so a section
 * whose heading only shows in one view links to the page, not the anchor.
 *
 * @param {string} body
 */
function linesInViewBlocks(body) {
  const inside = new Set();
  let depth = 0;
  for (const { text, line } of proseLines(body)) {
    if (WHEN_OPEN_RE.test(text)) depth++;
    else if (CLOSE_RE.test(text)) depth = Math.max(0, depth - 1);
    else if (depth > 0) inside.add(line);
  }
  return inside;
}

/**
 * One page's search sections. `body` is the page body (frontmatter removed),
 * `lists` its switch lists.
 * The first section is the page's opening, with no heading; it carries the
 * page's description too. A section's `id` is its heading's anchor, or null
 * when the heading shows only in some views.
 *
 * @param {{ description?: string, body: string, lists?: object }} page
 * @returns {Array<{ heading: string | null, id: string | null, text: string, code: string }>}
 */
export function pageSections({ description = "", body, lists = {} }) {
  const lines = body.split("\n");
  const inViewBlock = linesInViewBlocks(body);
  const starts = headingAnchors(body, lists).filter((anchor) => SECTION_DEPTHS.has(anchor.depth));
  const sections = [];
  const pushSection = (heading, id, from, to) => {
    const markdown = viewsToRawMarkdown(lines.slice(from, to).join("\n"), lists);
    const { text, code } = markdownToSearchText(markdown);
    sections.push({ heading, id, text, code });
  };
  pushSection(null, null, 0, starts.length ? starts[0].line - 1 : lines.length);
  if (description) sections[0].text = `${description} ${sections[0].text}`.trim();
  starts.forEach((anchor, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].line - 1 : lines.length;
    pushSection(anchor.text, inViewBlock.has(anchor.line) ? null : anchor.id, anchor.line, end);
  });
  return sections.filter((section, i) => i === 0 || section.heading || section.text || section.code);
}

/**
 * The whole index, pages in the order given (navigation order).
 *
 * @param {Array<{ href: string, title: string, description?: string, body: string, lists?: object }>} pages
 */
export function buildSearchIndex(pages) {
  return {
    version: SEARCH_INDEX_VERSION,
    pages: pages.map((page) => ({ href: page.href, title: page.title })),
    sections: pages.flatMap((page, index) => pageSections(page).map((section) => ({ page: index, ...section }))),
  };
}
