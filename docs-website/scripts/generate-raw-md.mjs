/**
 * Emits the LLM-addressable artifacts for the docs site into public/:
 *
 *   - /<path>.md            raw Markdown twin of every page (frontmatter and
 *                           tab= markers stripped, language/API views
 *                           labelled), matching getDoc()/the
 *                           "Copy page" button. Section-index pages emit at
 *                           `<dir>.md` (e.g. /gateway.md) so the twin URL equals
 *                           the page route + ".md" — no /gateway.md 404.
 *   - /llms.txt             llmstxt.org index: H1, summary blockquote, one H2 per
 *                           nav section, absolute links to each page's .md twin.
 *   - /llms-full.txt        every page's stripped Markdown concatenated in nav
 *                           reading order, with per-page source separators.
 *   - /search-index.json    every page's sections as plain text, nav order, for
 *                           the search box (src/lib/search-index.mjs).
 *   - /errors.json          copy of src/data/errors.json (if present)
 *   - /sdk-errors.json      copy of src/data/sdk-errors.json (if present)
 *   - /catalog.json         copy of src/data/model-catalog.json (if present)
 *
 * Runs as the first step of `pnpm dev` / `pnpm build` (see package.json). Nav
 * order/labels + the canonical URL come from src/lib/nav-data.mjs (shared with
 * the app, so this can never drift from the sidebar).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { stripTabMeta } from "../src/lib/strip-tab-meta.mjs";
import { isPublishedMarkdown } from "../src/lib/publication.mjs";
import { parsePageSwitches, scanViews, viewsToRawMarkdown } from "../src/lib/views.mjs";
import { buildSearchIndex } from "../src/lib/search-index.mjs";
import { expandExampleModels, readExampleModels } from "../src/lib/example-models.mjs";
import { NAV, CANONICAL_URL, SITE_NAME, SITE_DESCRIPTION } from "../src/lib/nav-data.mjs";

const ROOT = process.cwd();
const CONTENT_DIR = path.join(ROOT, "content");
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "src", "data");

/** Route href for a content-relative file ("gateway/index.md" → "/gateway"). */
function routeFor(rel) {
  const slug = rel.replace(/\.md$/, "").replace(/\/index$/, "");
  return slug === "index" ? "/" : `/${slug}`;
}

/** public/ output path for a content file ("gateway/index.md" → "gateway.md"). */
function outRelFor(rel) {
  return rel === "index.md" ? "index.md" : rel.replace(/\/index\.md$/, ".md");
}

/** URL path of a page's .md twin ("/" → "/index.md", "/gateway" → "/gateway.md"). */
function mdUrlPath(href) {
  return href === "/" ? "/index.md" : `${href}.md`;
}

/**
 * Delete previously-emitted *.md under public/ so a renamed/removed page (or a
 * now-differently-named index twin) can't leave an orphan. Page twins are the
 * only .md this script emits.
 */
async function cleanStale(dir) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return; // public/ doesn't exist yet
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await cleanStale(full);
    else if (entry.name.endsWith(".md")) await fs.rm(full);
  }
}

async function listMarkdown(dir, base = "") {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listMarkdown(path.join(dir, entry.name), rel)));
    } else if (entry.name.endsWith(".md") && isPublishedMarkdown(rel)) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Strip a raw page to its served body: frontmatter and tab= markers; every
 * language and switch view kept and labelled (views.mjs).
 */
function readPage(raw, rel) {
  const { content, data } = matter(raw); // frontmatter-stripped body — matches getDoc()
  let lists;
  try {
    // fail on malformed view markup, with the file's line numbers
    lists = parsePageSwitches(data);
    scanViews(content, { ...lists, lineOffset: raw.split("\n").length - content.split("\n").length });
  } catch (error) {
    throw new Error(`content/${rel}: ${error.message}`, { cause: error });
  }
  const labelled = viewsToRawMarkdown(content, lists); // views kept, labelled
  return {
    lists,
    source: content,
    body: stripTabMeta(labelled).replace(/\s+$/, "") + "\n", // drop internal tab= markers
  };
}

async function copyDataFile(srcName, destName) {
  const src = path.join(DATA_DIR, srcName);
  try {
    const buf = await fs.readFile(src);
    await fs.writeFile(path.join(PUBLIC_DIR, destName), buf);
    console.log(`[generate-raw-md] copied ${srcName} → public/${destName}`);
  } catch {
    console.log(`[generate-raw-md] ${srcName} not present yet — skipping public/${destName}`);
  }
}

async function main() {
  let files;
  try {
    files = await listMarkdown(CONTENT_DIR);
  } catch {
    console.warn("[generate-raw-md] no content/ directory — skipping");
    return;
  }
  await cleanStale(PUBLIC_DIR); // remove orphaned outputs from removed/renamed pages
  const exampleModels = readExampleModels(ROOT);

  // Read + clean every page once; index by route for the nav-ordered artifacts.
  const byRoute = new Map();
  for (const rel of files) {
    const raw = expandExampleModels(await fs.readFile(path.join(CONTENT_DIR, rel), "utf8"), exampleModels, `content/${rel}`);
    const { data } = matter(raw);
    const href = routeFor(rel);
    const { lists, source, body } = readPage(raw, rel);
    byRoute.set(href, {
      href,
      outRel: outRelFor(rel),
      title: data.title ?? href,
      description: data.description ?? "",
      body,
      lists,
      source,
    });
  }

  // Pages in navigation reading order, then any page the navigation omits.
  const ordered = [...new Set([...NAV.flatMap((section) => section.items.map((item) => item.href)), ...byRoute.keys()])]
    .map((href) => byRoute.get(href))
    .filter(Boolean);

  // 1. Raw Markdown twins, one per page, at the route-based path.
  let count = 0;
  for (const page of byRoute.values()) {
    const dest = path.join(PUBLIC_DIR, page.outRel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, page.body, "utf8");
    count++;
  }

  // 2. llms.txt — llmstxt.org index in nav order (skip nav entries with no page yet).
  const llms = [`# ${SITE_NAME}`, "", `> ${SITE_DESCRIPTION}`, ""];
  for (const section of NAV) {
    const heading = section.label ?? "Docs";
    const rows = [];
    for (const item of section.items) {
      const page = byRoute.get(item.href);
      if (!page) continue; // content not authored yet — omit from the machine index
      const url = `${CANONICAL_URL}${mdUrlPath(item.href)}`;
      rows.push(`- [${item.title}](${url})${page.description ? `: ${page.description}` : ""}`);
    }
    if (rows.length) llms.push(`## ${heading}`, "", ...rows, "");
  }
  await fs.writeFile(path.join(PUBLIC_DIR, "llms.txt"), llms.join("\n").replace(/\n+$/, "\n"), "utf8");

  // 3. llms-full.txt — every page's stripped Markdown, nav reading order, separated.
  const seen = new Set();
  const full = [
    `# ${SITE_NAME} — full documentation`,
    "",
    `> ${SITE_DESCRIPTION}`,
    `> Concatenated Markdown of every page, in reading order, from ${CANONICAL_URL}.`,
    "",
  ];
  for (const section of NAV) {
    for (const item of section.items) {
      const page = byRoute.get(item.href);
      if (!page || seen.has(item.href)) continue;
      seen.add(item.href);
      full.push("---", "", `<!-- ${CANONICAL_URL}${mdUrlPath(item.href)} -->`, "", page.body.trimEnd(), "");
    }
  }
  await fs.writeFile(path.join(PUBLIC_DIR, "llms-full.txt"), full.join("\n").replace(/\n+$/, "\n"), "utf8");

  // 4. search-index.json — every page's sections as plain text, for the search box.
  const searchIndex = buildSearchIndex(
    ordered.map((page) => ({ href: page.href, title: page.title, description: page.description, body: page.source, lists: page.lists })),
  );
  await fs.writeFile(path.join(PUBLIC_DIR, "search-index.json"), JSON.stringify(searchIndex), "utf8");

  // 5. Generated data files owned by sdk-dev (src/data) — copy through if present.
  await copyDataFile("errors.json", "errors.json");
  await copyDataFile("sdk-errors.json", "sdk-errors.json");
  await copyDataFile("model-catalog.json", "catalog.json");
  await copyDataFile("language-support.json", "language-support.json");

  console.log(
    `[generate-raw-md] wrote ${count} page twin(s), llms.txt, llms-full.txt, search-index.json (${searchIndex.sections.length} sections) to public/`,
  );
}

main().catch((err) => {
  console.error("[generate-raw-md] failed:", err);
  process.exit(1);
});
