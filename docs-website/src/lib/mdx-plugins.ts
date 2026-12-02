/**
 * Small, dependency-light remark/rehype plugins tailored to the Tokedex
 * markdown drafts. Content is compiled in *markdown* mode (not MDX) so the
 * polyglot code samples (`Vec<Arc<dyn Hook>>`), bare braces, and explicit
 * `{#id}` heading anchors in the drafts are treated as literal text.
 */

type Node = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  data?: { hProperties?: Record<string, unknown>; [k: string]: unknown };
  children?: Node[];
  [k: string]: unknown;
};

function walk(node: Node, visit: (node: Node, parent: Node | null) => void, parent: Node | null = null) {
  visit(node, parent);
  if (node.children) {
    for (const child of node.children) walk(child, visit, node);
  }
}

/**
 * mdast: honor explicit `## Heading {#custom-id}` syntax used by the drafts
 * (e.g. the L4 architecture anchor). Strips the marker and sets the id.
 */
export function remarkHeadingIds() {
  return (tree: Node) => {
    walk(tree, (node) => {
      if (node.type !== "heading" || !node.children?.length) return;
      const last = node.children[node.children.length - 1];
      if (last.type !== "text" || typeof last.value !== "string") return;
      // dots are legal in ids/fragments and required so error anchors can equal
      // the dotted error ids from errors.json (e.g. {#Provider.RateLimit})
      const match = last.value.match(/\s*\{#([A-Za-z0-9._-]+)\}\s*$/);
      if (!match) return;
      last.value = last.value.replace(match[0], "");
      node.data = node.data || {};
      node.data.hProperties = { ...(node.data.hProperties || {}), id: match[1] };
    });
  };
}

/**
 * hast: pull ```mermaid fenced blocks out into a <mermaid chart="…"> element
 * BEFORE rehype-pretty-code runs, so Shiki never tries to highlight them. The
 * `mermaid` component in the MDX component map renders the diagram client-side.
 */
export function rehypeExtractMermaid() {
  return (tree: Node) => {
    walk(tree, (node) => {
      if (!node.children) return;
      node.children = node.children.map((child) => {
        if (child.type !== "element" || child.tagName !== "pre") return child;
        const code = child.children?.find((c) => c.type === "element" && c.tagName === "code");
        if (!code) return child;
        const className = (code.properties?.className as string[] | undefined) ?? [];
        if (!className.includes("language-mermaid")) return child;
        const chart = (code.children ?? [])
          .filter((c) => c.type === "text")
          .map((c) => c.value ?? "")
          .join("");
        return {
          type: "element",
          tagName: "mermaid",
          properties: { chart },
          children: [],
        } as Node;
      });
    });
  };
}

/**
 * hast: turn first-party component fences into custom elements BEFORE
 * rehype-pretty-code runs (same seam as rehypeExtractMermaid, so Shiki never
 * tries to highlight them). Content is markdown-mode, so we can't author JSX;
 * a writer drops a fenced block and it becomes a mapped component:
 *
 *   ```json-pill                    →  <json-pill href label>   (JsonPillBlock)
 *   { "href": "/catalog.json", "label": "catalog.json" }
 *   ```
 *
 *   ```support-matrix               →  <language-support-matrix> (LanguageSupportMatrix)
 *   (body is a human-readable fallback for the raw .md twin; ignored here)
 *   ```
 *
 * A malformed json-pill (no href / bad JSON) is left as-is so it degrades to a
 * visible code block rather than vanishing.
 */
export function rehypeExtractComponentBlocks() {
  const textOf = (code: Node): string =>
    (code.children ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.value ?? "")
      .join("");

  const langClass = (code: Node): string | null => {
    const className = (code.properties?.className as string[] | undefined) ?? [];
    return className.find((c) => c.startsWith("language-")) ?? null;
  };

  return (tree: Node) => {
    walk(tree, (node) => {
      if (!node.children) return;
      node.children = node.children.map((child) => {
        if (child.type !== "element" || child.tagName !== "pre") return child;
        const code = child.children?.find((c) => c.type === "element" && c.tagName === "code");
        if (!code) return child;
        const cls = langClass(code);

        if (cls === "language-json-pill") {
          try {
            const parsed = JSON.parse(textOf(code)) as { href?: string; label?: string };
            if (!parsed.href) return child; // malformed → leave as a code block
            return {
              type: "element",
              tagName: "json-pill",
              properties: { href: parsed.href, label: parsed.label ?? parsed.href },
              children: [],
            } as Node;
          } catch {
            return child;
          }
        }

        if (cls === "language-support-matrix") {
          return {
            type: "element",
            tagName: "language-support-matrix",
            properties: {},
            children: [],
          } as Node;
        }

        return child;
      });
    });
  };
}

/**
 * hast: append a hover-revealed "#" anchor link to every heading that has an id
 * (ids supplied by rehype-slug or the explicit {#id} plugin above).
 */
export function rehypeHeadingAnchors() {
  const HEADINGS = new Set(["h1", "h2", "h3", "h4"]);
  return (tree: Node) => {
    walk(tree, (node) => {
      if (node.type !== "element" || !node.tagName || !HEADINGS.has(node.tagName)) return;
      const id = node.properties?.id as string | undefined;
      if (!id) return;
      node.children = node.children || [];
      node.children.push({
        type: "element",
        tagName: "a",
        properties: {
          href: `#${id}`,
          className: ["heading-anchor"],
          "aria-label": "Link to this section",
        },
        children: [{ type: "text", value: "#" }],
      } as Node);
    });
  };
}
