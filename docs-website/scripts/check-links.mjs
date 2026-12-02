// Checks the site's own links before it is built: every internal link and
// anchor in content/ resolves to a published page and a heading on it, every
// published page is in the navigation, every navigation label matches its
// page's title, and every error's `docsPath` leads to a page. The site has no
// redirects, so a stale link is a 404.
//
// Usage: node scripts/check-links.mjs

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import matter from "gray-matter";
import { NAV } from "../src/lib/nav-data.mjs";
import { isPublishedMarkdown } from "../src/lib/publication.mjs";
import { headingAnchors, proseLines } from "../src/lib/headings.mjs";
import { parsePageSwitches, scanViews, slugify } from "../src/lib/views.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Files the build writes into public/, which a page may link to. */
export const GENERATED_ASSETS = new Set([
  "/llms.txt",
  "/llms-full.txt",
  "/errors.json",
  "/catalog.json",
  "/language-support.json",
]);

export { slugify };

/**
 * Every anchor a page offers: one per heading, explicit `{#id}` or slugged.
 * `lists`: the page's switch lists (`apis`, `clients`, …), which id a heading
 * holding a switch form.
 */
export function headingIds(body, lists = {}) {
  return new Set(headingAnchors(body, lists).map((anchor) => anchor.id));
}

/** Every inline Markdown link target outside code, with its line number. */
export function linkTargets(body) {
  const targets = [];
  for (const { text, line } of proseLines(body)) {
    const prose = text.replace(/`[^`]*`/g, "");
    for (const match of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) targets.push({ target: match[1], line });
  }
  return targets;
}

function contentFiles(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith("_")) return [];
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return contentFiles(path.join(directory, entry.name), relative);
    return entry.name.endsWith(".md") ? [relative] : [];
  });
}

const hrefOf = (file) => {
  const slug = file.replace(/\.md$/, "").replace(/(^|\/)index$/, "");
  return `/${slug}`;
};

/**
 * The problems in a site. `pages` maps a content-relative file to its source,
 * `nav` is the navigation tree, `assetExists` says whether public/ holds a
 * path and `errorFixes` is the hand-written error catalogue, keyed by error id.
 */
export function checkSite({ pages, nav, assetExists = () => false, errorFixes = {} }) {
  const problems = [];
  const site = new Map();
  for (const [file, source] of pages) {
    const { data, content } = matter(source);
    const offset = source.split("\n").length - content.split("\n").length;
    let lists = {};
    try {
      lists = parsePageSwitches(data);
      scanViews(content, { ...lists, lineOffset: offset });
    } catch (error) {
      problems.push(`${file}: ${error.message}`);
    }
    const href = hrefOf(file);
    if (site.has(href)) problems.push(`${file}: ${site.get(href).file} also serves ${href}; remove one of them`);
    site.set(href, { file, title: data.title, body: content, offset, ids: headingIds(content, lists) });
  }

  const listed = new Set();
  for (const item of nav.flatMap((section) => section.items)) {
    if (listed.has(item.href)) problems.push(`navigation: ${item.href} is listed more than once`);
    listed.add(item.href);
    const page = site.get(item.href);
    if (!page) problems.push(`navigation: "${item.title}" points at ${item.href}, which has no page`);
    else if (item.href !== "/" && page.title !== item.title) problems.push(`navigation: label "${item.title}" differs from the title "${page.title}" of ${page.file}`);
  }
  for (const [href, page] of site) if (!listed.has(href)) problems.push(`${page.file}: not in the navigation (src/lib/nav-data.mjs)`);

  /** Checks one site path, written on the page at `from` (or on no page). */
  const checkTarget = (target, where, from = null) => {
    const [rawPath, anchor] = target.split("#");
    let targetHref = rawPath === "" ? from : rawPath.replace(/\/+$/, "") || "/";
    if (targetHref !== from && !site.has(targetHref)) {
      const twin = targetHref.endsWith(".md") ? targetHref.replace(/\.md$/, "").replace(/\/index$/, "") || "/" : null;
      if (twin !== null && site.has(twin)) targetHref = twin;
      else if (GENERATED_ASSETS.has(targetHref) || assetExists(targetHref)) return;
      else {
        problems.push(`${where}: ${target} has no page`);
        return;
      }
    }
    if (anchor && !site.get(targetHref).ids.has(decodeURIComponent(anchor))) problems.push(`${where}: ${target} has no heading "#${anchor}" on ${site.get(targetHref).file}`);
  };

  for (const [href, page] of site) {
    for (const { target, line } of linkTargets(page.body)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) continue;
      const where = `${page.file}:${line + page.offset}`;
      if (target.startsWith("/") || target.startsWith("#")) checkTarget(target, where, href);
      else problems.push(`${where}: "${target}" is a relative link; write a site path that starts with /`);
    }
  }
  for (const [id, fix] of Object.entries(errorFixes)) {
    if (typeof fix?.docsPath === "string") checkTarget(fix.docsPath, `_data/error-fixes.json: ${id}.docsPath`);
  }
  return problems;
}

function main() {
  const contentDirectory = path.join(ROOT, "content");
  const pages = new Map(
    contentFiles(contentDirectory)
      .filter(isPublishedMarkdown)
      .map((file) => [file, readFileSync(path.join(contentDirectory, file), "utf8")]),
  );
  const errorFixes = JSON.parse(readFileSync(path.join(contentDirectory, "_data/error-fixes.json"), "utf8"));
  const problems = checkSite({ pages, nav: NAV, assetExists: (href) => existsSync(path.join(ROOT, "public", href)), errorFixes });
  if (problems.length > 0) {
    console.error(`[check-links] ${problems.length} problem(s):\n${problems.map((problem) => `  ${problem}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`[check-links] OK: ${pages.size} pages; every internal link, anchor, navigation entry and error docsPath resolves`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
