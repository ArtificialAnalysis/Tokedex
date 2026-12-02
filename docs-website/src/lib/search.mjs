// Queries the full-text search index (search-index.mjs builds it). Every word
// of the query must appear in a section, in its heading, its page's title, its
// text or its code. A match in a heading or title outranks one in the text,
// a match at the start of a word outranks one inside a word, and a page shows
// at most three sections so one long page does not fill the list.

/**
 * @typedef {{ href: string, title: string }} SearchPage
 * @typedef {{ page: number, heading: string | null, id: string | null, text: string, code: string }} SearchSection
 * @typedef {{ version: number, pages: SearchPage[], sections: SearchSection[] }} SearchIndex
 * @typedef {{ text: string, hit: boolean }} Segment
 * @typedef {{ key: string, href: string, pageHref: string, title: string, heading: string | null, snippet: Segment[], score: number }} SearchResult
 */

/** The index format; a fetched index of another version is not used. */
export const SEARCH_INDEX_VERSION = 1;

const PER_PAGE = 3;
const SNIPPET_LENGTH = 160;
const SNIPPET_LEAD = 50;

/** @type {WeakMap<SearchIndex, Array<{ heading: string, title: string, text: string, code: string }>>} */
const lowered = new WeakMap();

function lowerFields(index) {
  let rows = lowered.get(index);
  if (!rows) {
    rows = index.sections.map((section) => ({
      heading: (section.heading ?? "").toLowerCase(),
      title: index.pages[section.page].title.toLowerCase(),
      text: section.text.toLowerCase(),
      code: section.code,
    }));
    lowered.set(index, rows);
  }
  return rows;
}

/** The query's distinct lower-case words, surrounding quotes and punctuation removed. */
export function queryTerms(query) {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.replace(/^["'`(]+|["'`),;?!]+$/g, ""))
    .filter(Boolean);
  return [...new Set(terms)];
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** 2 for a match at the start of a word, 1 inside a word, 0 for none. */
function matchStrength(haystack, term) {
  let at = haystack.indexOf(term);
  if (at < 0) return 0;
  while (at >= 0) {
    if (at === 0 || !WORD_CHAR.test(haystack[at - 1])) return 2;
    at = haystack.indexOf(term, at + 1);
  }
  return 1;
}

/** A word's uninflected form, or null: "streaming" → "stream", "budgets" → "budget". */
export function stemOf(term) {
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (term.length - suffix.length >= 4 && term.endsWith(suffix)) return term.slice(0, -suffix.length);
  }
  return null;
}

function termScore(row, heading, isOpening, term) {
  const inHeading = matchStrength(heading, term);
  const inTitle = isOpening ? 0 : matchStrength(row.title, term);
  const inText = matchStrength(row.text, term);
  const inCode = matchStrength(row.code, term);
  // A page's title outranks a heading on it, so the page leads its own sections.
  return inHeading * (isOpening ? 6 : 5) + inTitle + inText * 1.5 + inCode;
}

function scoreSection(row, isOpening, terms, phrase) {
  // A page's opening has no heading: its page title stands in for one.
  const heading = isOpening ? row.title : row.heading;
  let score = 0;
  for (const term of terms) {
    let found = termScore(row, heading, isOpening, term);
    // An inflected word also finds its stem, for less: "streaming" finds "Stream a reply".
    const stem = found ? null : stemOf(term);
    if (stem) found = termScore(row, heading, isOpening, stem) * 0.6;
    if (!found) return 0;
    score += found;
  }
  if (heading === phrase) score += isOpening ? 25 : 20;
  else if (terms.length > 1 && heading.includes(phrase)) score += 12;
  if (terms.length > 1 && row.text.includes(phrase)) score += 6;
  return score;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `text` cut into segments, the query's words marked as hits. */
export function highlight(text, terms) {
  if (!terms.length) return [{ text, hit: false }];
  const pattern = new RegExp(`(${[...terms].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})`, "gi");
  return text
    .split(pattern)
    .filter(Boolean)
    .map((part) => ({ text: part, hit: terms.includes(part.toLowerCase()) }));
}

/**
 * About 160 characters of a section's text around its first match of the
 * query's longest word, or its opening when only the heading or code matched.
 */
export function snippet(text, terms) {
  const lower = text.toLowerCase();
  const longest = [...terms].sort((a, b) => b.length - a.length).find((term) => lower.includes(term));
  let start = 0;
  if (longest) {
    const at = lower.indexOf(longest);
    if (at > SNIPPET_LEAD) {
      start = at - SNIPPET_LEAD;
      const space = text.indexOf(" ", start);
      if (space >= 0 && space < at) start = space + 1;
    }
  }
  let end = Math.min(text.length, start + SNIPPET_LENGTH);
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end);
    if (space > start) end = space;
  }
  const cut = `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
  return highlight(cut, terms);
}

/**
 * The sections that match `query`, best first.
 *
 * @param {SearchIndex} index
 * @param {string} query
 * @param {{ limit?: number }} [options]
 * @returns {SearchResult[]}
 */
export function searchDocs(index, query, { limit = 20 } = {}) {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const phrase = terms.join(" ");
  const marked = [...terms, ...terms.map(stemOf).filter((stem) => stem !== null)];
  const rows = lowerFields(index);
  const scored = [];
  index.sections.forEach((section, i) => {
    const score = scoreSection(rows[i], section.heading === null, terms, phrase);
    if (score > 0) scored.push({ section, score, order: i });
  });
  scored.sort((a, b) => b.score - a.score || a.order - b.order);

  const perPage = new Map();
  const results = [];
  for (const { section, score } of scored) {
    const shown = perPage.get(section.page) ?? 0;
    if (shown >= PER_PAGE) continue;
    perPage.set(section.page, shown + 1);
    const page = index.pages[section.page];
    const href = section.id ? `${page.href}#${section.id}` : page.href;
    results.push({
      key: `${section.page}:${section.id ?? section.heading ?? ""}:${results.length}`,
      href,
      pageHref: page.href,
      title: page.title,
      heading: section.heading,
      snippet: snippet(section.text, marked),
      score,
    });
    if (results.length >= limit) break;
  }
  return results;
}
