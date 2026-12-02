/**
 * Markdown-native multi-language code tabs.
 *
 * Content is compiled in *markdown* mode (not MDX), so we cannot author
 * `<CodeTabs>` JSX. Instead, adjacent fenced blocks that share a `tab=<group>`
 * fence-meta marker are merged into a single tabbed block:
 *
 *   ```ts tab=chat
 *   …
 *   ```
 *   ```rust tab=chat
 *   …
 *   ```
 *
 * A `data-*` marker set in remark does NOT survive
 * rehype-pretty-code — it rebuilds the figure/pre/code from scratch and drops
 * custom attributes. So grouping is a THREE-stage pass:
 *
 *   A. remarkTabMeta        (remark, before remark-rehype)
 *      parse `tab=<group>` out of node.meta (so pretty-code never sees it) and
 *      stash it on the <code> via hProperties → survives mdast→hast.
 *   B. rehypeWrapTabRuns    (rehype, BEFORE rehype-pretty-code)
 *      while the marker is still on the raw <pre><code>, wrap each maximal run
 *      of adjacent marked siblings in <div data-tab-wrap="group">. pretty-code
 *      only transforms pre/code, so the wrapper + marker survive and the inner
 *      blocks get highlighted normally.
 *   C. rehypeCollapseTabWraps (rehype, AFTER rehype-pretty-code)
 *      collapse each wrapper (now holding highlighted figures) into a
 *      <code-tabs tabs="[json]"> element. mdx-components maps it to <CodeTabs>.
 */

import { toHtml } from "hast-util-to-html";
import { SYNCABLE_LANGS } from "./lang-constants";

type Node = {
  type: string;
  tagName?: string;
  value?: string;
  meta?: string | null;
  lang?: string | null;
  properties?: Record<string, unknown>;
  data?: { hProperties?: Record<string, unknown>; meta?: string; [k: string]: unknown };
  children?: Node[];
  [k: string]: unknown;
};

export type SerializedTab = {
  label: string;
  lang: string; // normalized id used by data-lang ("ts" | "rust" | "py" | "curl" | …)
  syncable: boolean; // ts/rust/py participate in the site-wide preference
  html: string; // build-time Shiki <pre> HTML
  raw: string; // source text for the per-tab copy button
};

const TAB_WRAP_ATTR = "data-tab-wrap";
const TAB_GROUP_ATTR = "data-tab-group";

/** Matches lang-store / lang-constants SYNCABLE_LANGS (ts | rust | py). */
const SYNCABLE = new Set<string>(SYNCABLE_LANGS);
const LABELS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TSX",
  rust: "Rust",
  curl: "cURL",
  bash: "Shell",
  sh: "Shell",
  shell: "Shell",
  console: "Shell",
  json: "JSON",
  jsonc: "JSON",
  py: "Python",
  python: "Python",
  go: "Go",
  yaml: "YAML",
  yml: "YAML",
  toml: "TOML",
  http: "HTTP",
  js: "JavaScript",
  javascript: "JavaScript",
};

/** Normalize a fence language to its tab identity (ts/rust/py are the syncable set). */
function normalizeLang(raw: string | undefined | null): string {
  const l = (raw ?? "").toLowerCase();
  if (l === "typescript") return "ts";
  if (l === "rs") return "rust";
  if (l === "python") return "py";
  if (l === "yml") return "yaml";
  if (l === "sh" || l === "shell" || l === "console") return "bash";
  return l || "text";
}

function labelForLang(lang: string): string {
  return LABELS[lang] ?? lang.toUpperCase();
}

function walk(node: Node, visit: (node: Node) => void) {
  visit(node);
  if (node.children) for (const child of node.children) walk(child, visit);
}

function prop(el: Node, key: string): unknown {
  const p = el.properties;
  if (!p) return undefined;
  if (key in p) return p[key];
  const camel = key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  return p[camel];
}

const isWhitespace = (n: Node) => n.type === "text" && /^\s*$/.test(n.value ?? "");

/* ---- Stage A: remark, before remark-rehype ------------------------------- */
/**
 * Parse the `tab=<group>` token out of a fenced block's meta, strip it so
 * rehype-pretty-code never chokes on it, and stash the group on the emitted
 * <code> via hProperties.
 */
export function remarkTabMeta() {
  return (tree: Node) => {
    walk(tree, (node) => {
      if (node.type !== "code" || !node.meta) return;
      // `check=` is used by upstream sample tests.
      node.meta = node.meta.replace(/(?:^|\s)check=[\w.-]+/, "").trim() || null;
      if (!node.meta) return;
      const match = node.meta.match(/(?:^|\s)tab=([\w.-]+)/);
      if (!match) return;
      const stripped = node.meta.replace(match[0], " ").replace(/\s+/g, " ").trim();
      node.meta = stripped.length ? stripped : null;
      node.data = node.data || {};
      node.data.hProperties = { ...(node.data.hProperties || {}), [TAB_GROUP_ATTR]: match[1] };
    });
  };
}

/* ---- Stage B: rehype, BEFORE rehype-pretty-code -------------------------- */
/**
 * Wrap each maximal run of adjacent marked code blocks (`<pre><code
 * data-tab-group=…>`) in `<div data-tab-wrap="group">`. rehype-pretty-code
 * leaves the wrapper alone and highlights the inner blocks in place.
 */
export function rehypeWrapTabRuns() {
  const groupOf = (el: Node): string | null => {
    if (el.type !== "element" || el.tagName !== "pre") return null;
    const code = (el.children ?? []).find((c) => c.type === "element" && c.tagName === "code");
    if (!code) return null;
    const g = prop(code, TAB_GROUP_ATTR);
    return g == null ? null : String(g);
  };

  return (tree: Node) => {
    walk(tree, (node) => {
      if (!node.children) return;
      // don't re-enter a wrapper we just created (avoids infinite re-wrap)
      if (node.type === "element" && node.tagName === "div" && prop(node, TAB_WRAP_ATTR) != null) return;

      const kids = node.children;
      const out: Node[] = [];
      let i = 0;
      while (i < kids.length) {
        const group = groupOf(kids[i]);
        if (group == null) {
          out.push(kids[i]);
          i++;
          continue;
        }
        const run: Node[] = [kids[i]];
        let j = i + 1;
        while (j < kids.length) {
          if (isWhitespace(kids[j])) {
            j++;
            continue;
          }
          if (groupOf(kids[j]) !== group) break;
          run.push(kids[j]);
          j++;
        }
        if (run.length < 2) {
          // a lone tab= fence is not a tab group — leave it as a normal block
          out.push(kids[i]);
          i++;
          continue;
        }
        out.push({
          type: "element",
          tagName: "div",
          properties: { [TAB_WRAP_ATTR]: group },
          children: run,
        });
        i = j;
      }
      node.children = out;
    });
  };
}

/* ---- Stage C: rehype, AFTER rehype-pretty-code --------------------------- */
function findPre(figure: Node): Node | null {
  let pre: Node | null = null;
  walk(figure, (el) => {
    if (!pre && el.type === "element" && el.tagName === "pre") pre = el;
  });
  return pre;
}

function langOfFigure(figure: Node): string {
  const pre = findPre(figure);
  const dl = pre ? prop(pre, "data-language") : undefined;
  if (dl) return normalizeLang(String(dl));
  // fall back to the language-* class on the <code>
  let found: string | null = null;
  walk(figure, (el) => {
    if (found) return;
    const cls = el.properties?.className;
    const arr = Array.isArray(cls) ? cls : cls ? [cls] : [];
    const hit = arr.find((c) => typeof c === "string" && c.startsWith("language-")) as string | undefined;
    if (hit) found = hit.slice("language-".length);
  });
  return normalizeLang(found);
}

function rawOfFigure(figure: Node): string {
  const target = findPre(figure) ?? figure;
  let out = "";
  walk(target, (el) => {
    if (el.type === "text") out += el.value ?? "";
  });
  return out.replace(/\n$/, "");
}

/**
 * Collapse each `<div data-tab-wrap>` (now containing highlighted figures) into
 * a single `<code-tabs tabs="[json]">` element. The JSON is an array of
 * {label, lang, syncable, html, raw}; `html` is the inner <pre> only (CodeTabs
 * supplies its own chrome/bar).
 */
export function rehypeCollapseTabWraps() {
  return (tree: Node) => {
    walk(tree, (node) => {
      if (node.type !== "element" || node.tagName !== "div" || prop(node, TAB_WRAP_ATTR) == null) return;
      // rehype-pretty-code normally wraps each block in <figure>; fall back to
      // any element child that contains a <pre> if that wrapper is ever absent.
      const children = (node.children ?? []).filter((c) => c.type === "element");
      let units = children.filter((c) => c.tagName === "figure");
      if (units.length === 0) units = children.filter((c) => findPre(c) != null);
      const tabs: SerializedTab[] = units.map((unit) => {
        const lang = langOfFigure(unit);
        const pre = findPre(unit);
        return {
          label: labelForLang(lang),
          lang,
          syncable: SYNCABLE.has(lang),
          html: pre ? toHtml(pre as Parameters<typeof toHtml>[0]) : toHtml(unit as Parameters<typeof toHtml>[0]),
          raw: rawOfFigure(unit),
        };
      });
      node.tagName = "code-tabs";
      node.properties = { tabs: JSON.stringify(tabs) };
      node.children = [];
    });
  };
}
