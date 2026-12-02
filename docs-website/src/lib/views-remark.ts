/**
 * remark transform for page views (syntax in `views.mjs`). Compilation is
 * markdown-mode, so containers are synthesized as mdast nodes carrying
 * `data.hName`/`data.hProperties`.
 *
 *   :::when lang=py api=chat   →  <div class="view-when" data-when-lang="py" data-when-api="chat">
 *   [[maxSteps|max_steps]]     →  <span class="view-var"><code data-var-lang="ts">maxSteps</code>
 *                                   <code data-var-lang="py rust">max_steps</code></span>
 *   [[api-name]]               →  <span class="view-api"><span data-var-api="responses">OpenAI Responses</span>…</span>
 *   [[api responses=`output` | chat=`choices`]]
 *                              →  <span class="view-api"><code data-var-api="responses">output</code>…</span>
 *   :::when client=curl        →  <div class="view-when" data-when-client="curl">
 *   [[client-name]], [[client openai=… | curl=…]]
 *                              →  <span class="view-client"><span data-var-client="openai">OpenAI SDK</span>…</span>
 *
 * Every switch in VIEW_SWITCHES renders the same way under its own key
 * (`view-<key>`, `data-when-<key>`, `data-var-<key>`). Visibility is CSS keyed
 * on html[data-lang] and html[data-<key>] (globals.css), so the first paint is
 * right. A heading holding a form gets an id from its default-view text
 * (TypeScript names, each switch's first id on the page), so its anchor is the
 * same in every view. The switch forms can hold code spans, so they are read
 * from runs of sibling text and inlineCode nodes, not single text nodes.
 *
 * Feed it source from `prepareViewSource`, which validates the markup and puts
 * each opener and closer in a paragraph of its own. Run it after
 * `remarkHeadingIds` (an explicit `{#id}` wins).
 */
import {
  ALL_SWITCH_IDS,
  VIEW_SWITCHES,
  parseWhenOpener,
  slugTextOfAtoms,
  slugify,
  splitInlineVariants,
  switchValueGroups,
  tokenizeSwitchForms,
  valueMarkupMessage,
  variantGroups,
  ViewSyntaxError,
  type PageLists,
} from "./views.mjs";

type MdNode = {
  type: string;
  value?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown>; [k: string]: unknown };
  [k: string]: unknown;
};

type Atom = { type: "text"; value: string } | { type: "code"; value: string; node?: MdNode };

function nodeText(node: MdNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(nodeText).join("");
}

function whenOf(node: MdNode) {
  if (node.type !== "paragraph") return null;
  // ids were checked against the page's own lists by prepareViewSource
  return parseWhenOpener(nodeText(node).trim(), ALL_SWITCH_IDS);
}

const isCloser = (node: MdNode) => node.type === "paragraph" && nodeText(node).trim() === ":::";

function viewBlock(when: Record<string, string[]>, children: MdNode[]): MdNode {
  const hProperties: Record<string, unknown> = { className: ["view-when"] };
  for (const key of ["lang", ...VIEW_SWITCHES.map((sw) => sw.key)]) {
    if (when[key].length) hProperties[`data-when-${key}`] = when[key].join(" ");
  }
  return { type: "viewBlock", data: { hName: "div", hProperties }, children };
}

function variantNode(variant: { ts: string; py: string; rust: string }): MdNode {
  const groups = variantGroups(variant);
  if (groups.length === 1) return { type: "inlineCode", value: groups[0].name };
  return {
    type: "viewVariant",
    data: { hName: "span", hProperties: { className: ["view-var"] } },
    children: groups.map((g) => ({
      type: "inlineCode",
      value: g.name,
      data: { hProperties: { "data-var-lang": g.langs.join(" ") } },
    })),
  };
}

/** `viewApi` for the key `api`: the mdast type of a switch's inline form. */
const formType = (key: string) => `view${key[0].toUpperCase()}${key.slice(1)}`;
const FORM_TYPES = new Set(VIEW_SWITCHES.map((sw) => formType(sw.key)));

/** One piece of inline text per id (or group of ids with the same words). */
function switchNode(key: string, groups: Array<{ ids: string[]; value: Atom }>): MdNode {
  const piece = (value: Atom, hProperties?: Record<string, unknown>): MdNode =>
    value.type === "code"
      ? { type: "inlineCode", value: value.value, ...(hProperties && { data: { hProperties } }) }
      : hProperties
        ? { type: `${formType(key)}Value`, data: { hName: "span", hProperties }, children: [{ type: "text", value: value.value }] }
        : { type: "text", value: value.value };
  if (groups.length === 1) return piece(groups[0].value);
  return {
    type: formType(key),
    data: { hName: "span", hProperties: { className: [`view-${key}`] } },
    children: groups.map((g) => piece(g.value, { [`data-var-${key}`]: g.ids.join(" ") })),
  };
}

function textNodes(text: string): MdNode[] {
  return splitInlineVariants(text).map((part) => (typeof part === "string" ? { type: "text", value: part } : variantNode(part)));
}

/** Rebuild a run of sibling text / inlineCode nodes that holds a view form. */
function transformRun(run: MdNode[], lists: PageLists): MdNode[] {
  const atoms: Atom[] = run.map((n) => (n.type === "text" ? { type: "text", value: n.value ?? "" } : { type: "code", value: n.value ?? "", node: n }));
  return tokenizeSwitchForms(atoms, lists).flatMap((seg): MdNode[] => {
    if (seg.type === "code") return [(seg.atom as Atom & { node: MdNode }).node];
    if (seg.type === "switchName") {
      const sw = VIEW_SWITCHES.find((s) => s.key === seg.key)!;
      const ids = (lists[sw.list as keyof PageLists] ?? []) as string[];
      return [switchNode(seg.key, ids.map((id) => ({ ids: [id], value: { type: "text", value: sw.labels[id] } })))];
    }
    if (seg.type === "switchVariant") return [switchNode(seg.key, switchValueGroups(seg.values) as Array<{ ids: string[]; value: Atom }>)];
    return textNodes(seg.value);
  });
}

const isInline = (n: MdNode) => n.type === "text" || n.type === "inlineCode";

/** Maximal runs of adjacent text / inlineCode children, with the other children between. */
function runsOf(children: MdNode[]): Array<MdNode | MdNode[]> {
  const out: Array<MdNode | MdNode[]> = [];
  for (const child of children) {
    const last = out[out.length - 1];
    if (isInline(child) && Array.isArray(last)) last.push(child);
    else out.push(isInline(child) ? [child] : child);
  }
  return out;
}

const hasForm = (run: MdNode[]) => run.some((n) => n.type === "text" && n.value?.includes("[["));

/** What a node that splits a text run is, in the words of the checker's message. */
const MARKUP_NODES: Record<string, string> = {
  strong: "bold or italic",
  emphasis: "bold or italic",
  delete: "strikethrough (~)",
  link: "a link",
  linkReference: "a link",
  image: "an image",
  imageReference: "an image",
  html: "a link or HTML (<…>)",
  break: "a line break",
};

/**
 * Rebuild a run, or explain why it cannot be read: a form left open where
 * other markup (bold, a link, …) splits the run means a value holds that
 * markup. `scanViews` reports this first; this covers markup it misses.
 */
function transformRunBefore(run: MdNode[], next: MdNode | undefined, lists: PageLists): MdNode[] {
  try {
    return transformRun(run, lists);
  } catch (error) {
    const open = error instanceof ViewSyntaxError ? error.message.match(/"(\[\[[^\n]*?)" is never closed/) : null;
    if (!open || !next) throw error;
    const id = [...open[1].matchAll(/([a-z]+)=/g)].pop()?.[1] ?? "the";
    throw new ViewSyntaxError(valueMarkupMessage(`${open[1]}…`, id, MARKUP_NODES[next.type] ?? `Markdown (${next.type})`));
  }
}

function replaceForms(node: MdNode, lists: PageLists) {
  if (!node.children || node.type === "viewVariant" || FORM_TYPES.has(node.type)) return;
  const items = runsOf(node.children);
  node.children = items.flatMap((item, i) => {
    if (!Array.isArray(item)) {
      replaceForms(item, lists);
      return [item];
    }
    return hasForm(item) ? transformRunBefore(item, items[i + 1] as MdNode | undefined, lists) : item;
  });
}

/** The text a heading is ided by, or null when it holds no view form. */
function headingSlugText(node: MdNode, lists: PageLists): string | null {
  let found = false;
  const textOf = (n: MdNode): string =>
    runsOf(n.children ?? [])
      .map((item) => {
        if (!Array.isArray(item)) return textOf(item);
        const atoms: Atom[] = item.map((c) => ({ type: c.type === "text" ? "text" : "code", value: c.value ?? "" }) as Atom);
        let slugText: string | null = null;
        try {
          slugText = hasForm(item) ? slugTextOfAtoms(atoms, lists) : null;
        } catch {
          // unreadable markup: replaceForms reports it, with the reason
        }
        if (slugText !== null) found = true;
        return slugText ?? atoms.map((a) => a.value).join("");
      })
      .join("");
  const text = textOf(node);
  return found ? text : null;
}

/** `lists`: the page's switch lists (`apis`, `clients`, `interfaces`, `platforms`). */
export function remarkViews(lists: PageLists = {}) {
  return (tree: MdNode) => {
    const kids = tree.children ?? [];
    const out: MdNode[] = [];
    for (let i = 0; i < kids.length; i++) {
      const when = whenOf(kids[i]);
      if (!when) {
        out.push(kids[i]);
        continue;
      }
      const inner: MdNode[] = [];
      let j = i + 1;
      while (j < kids.length && !isCloser(kids[j])) inner.push(kids[j++]);
      out.push(viewBlock(when, inner));
      i = j; // skip the closer
    }
    tree.children = out;

    const seen = new Map<string, number>();
    const visit = (node: MdNode) => {
      if (node.type === "heading" && !node.data?.hProperties?.id) {
        const text = headingSlugText(node, lists);
        if (text !== null) {
          const base = slugify(text);
          const count = seen.get(base) ?? 0;
          seen.set(base, count + 1);
          node.data = { ...node.data, hProperties: { ...node.data?.hProperties, id: count ? `${base}-${count}` : base } };
        }
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
    replaceForms(tree, lists);
  };
}
