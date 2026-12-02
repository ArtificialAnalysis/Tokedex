// A page's headings and the anchor each one gets, read from its Markdown.
// The link checker (scripts/check-links.mjs) and the search index
// (search-index.mjs) both use this, so a search result's anchor is one the
// link checker accepts.

import { headingTextForSlug, slugify } from "./views.mjs";

/**
 * The body's lines that sit outside code fences, with their line numbers.
 * `:::when` view blocks are part of the page: their headings and links count
 * in every view, so their marker lines are just more prose here.
 *
 * @param {string} body
 * @returns {Array<{ text: string, line: number }>}
 */
export function proseLines(body) {
  const lines = [];
  let fence = null;
  body.split("\n").forEach((line, index) => {
    const open = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null;
      return;
    }
    if (open) {
      fence = open[1];
      return;
    }
    lines.push({ text: line, line: index + 1 });
  });
  return lines;
}

/**
 * A heading's visible text: inline code, emphasis and link syntax removed, and
 * an inline variant `[[a|b]]` read as its TypeScript name, as the site ids it.
 *
 * @param {string} raw the heading line after its `#` marks
 * @param {object} [lists] the page's switch lists (`apis`, `clients`, …)
 */
export function headingText(raw, lists = {}) {
  return headingTextForSlug(raw, lists)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`/g, "")
    .replace(/\*+/g, "")
    .trim();
}

/**
 * Every heading on a page, in order, with the anchor the site gives it: an
 * explicit `{#id}`, or its slugged text with `-1`, `-2` … on repeats.
 *
 * @param {string} body page body, frontmatter removed
 * @param {object} [lists] the page's switch lists, which id a heading holding a switch form
 * @returns {Array<{ line: number, depth: number, text: string, id: string }>}
 */
export function headingAnchors(body, lists = {}) {
  const anchors = [];
  const seen = new Map();
  for (const { text, line } of proseLines(body)) {
    const heading = text.match(/^(#{1,6})\s+(.*?)\s*$/);
    if (!heading) continue;
    const depth = heading[1].length;
    const explicit = heading[2].match(/\s*\{#([A-Za-z0-9._-]+)\}\s*$/);
    if (explicit) {
      const raw = heading[2].slice(0, explicit.index);
      anchors.push({ line, depth, text: headingText(raw, lists), id: explicit[1] });
      continue;
    }
    const shown = headingText(heading[2], lists);
    const base = slugify(shown);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.push({ line, depth, text: shown, id: count === 0 ? base : `${base}-${count}` });
  }
  return anchors;
}
