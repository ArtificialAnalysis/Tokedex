import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { SITE_VERSION, normalizeHref } from "./nav";
import { isPublishedMarkdown } from "./publication.mjs";
import { expandExampleModels, readExampleModels } from "./example-models.mjs";

export const CONTENT_DIR = path.join(process.cwd(), "content");
const EXAMPLE_MODELS = readExampleModels(process.cwd());

/** Only an exported tree has a release manifest and a published version pin. */
export function docsVersion(docsDir = process.cwd()): string {
  return existsSync(path.join(docsDir, "..", "release.json")) ? SITE_VERSION : "dev";
}

/** A page's Markdown with its `{{models.<key>}}` values filled in. */
export async function readContent(file: string): Promise<string> {
  return expandExampleModels(await fs.readFile(file, "utf8"), EXAMPLE_MODELS, path.relative(CONTENT_DIR, file));
}

export type DocFrontmatter = {
  title?: string;
  description?: string;
  /** The ids each view switch offers, first = default (VIEW_SWITCHES in views.mjs). */
  apis?: string[];
  clients?: string[];
  interfaces?: string[];
  platforms?: string[];
};

export type Doc = {
  frontmatter: DocFrontmatter;
  body: string;
};

/** Resolve a route href to its markdown source path, or null if none exists. */
async function resolveFile(href: string): Promise<string | null> {
  const h = normalizeHref(href);
  const rel = h === "/" ? "index" : h.replace(/^\//, "");
  const candidates = [path.join(CONTENT_DIR, `${rel}.md`), path.join(CONTENT_DIR, rel, "index.md")];
  for (const file of candidates) {
    if (!isPublishedMarkdown(path.relative(CONTENT_DIR, file))) continue;
    try {
      await fs.access(file);
      return file;
    } catch {
      /* try next */
    }
  }
  return null;
}

export async function getDoc(href: string): Promise<Doc | null> {
  const file = await resolveFile(href);
  if (!file) return null;
  const raw = await readContent(file);
  const { data, content } = matter(raw);
  return { frontmatter: data as DocFrontmatter, body: content };
}

async function listMarkdown(dir: string, base = ""): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out: string[] = [];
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

/** Slug arrays for the catch-all route — every page except the home page. */
export async function getStaticSlugs(): Promise<string[][]> {
  const files = await listMarkdown(CONTENT_DIR);
  return files
    .filter((f) => f !== "index.md")
    .map((f) => f.replace(/\.md$/, "").replace(/\/index$/, ""))
    .map((p) => p.split("/"));
}

export type DocMeta = {
  href: string;
  title: string;
  description: string;
};

/** All page metadata (for the command-palette search index). */
export async function getAllDocMeta(): Promise<DocMeta[]> {
  const files = await listMarkdown(CONTENT_DIR);
  const metas = await Promise.all(
    files.map(async (f) => {
      const raw = await readContent(path.join(CONTENT_DIR, f));
      const { data } = matter(raw);
      const slug = f.replace(/\.md$/, "").replace(/\/index$/, "");
      const href = slug === "index" ? "/" : `/${slug}`;
      return {
        href,
        title: (data as DocFrontmatter).title ?? slug,
        description: (data as DocFrontmatter).description ?? "",
      };
    }),
  );
  return metas;
}
