/**
 * Page views: a reader picks a language and, on pages that list them in their
 * frontmatter, an API, a client, an interface or a platform, and the page
 * shows only that view. Writers mark what differs between views in the
 * Markdown source:
 *
 *   :::when lang=py api=chat,messages
 *
 *   Shown only when the language is Python AND the API is one of the two.
 *
 *   :::
 *
 *   Set [[maxSteps|max_steps]] to cap the model calls. Call [[client-name]].
 *   Read [[interface dashboard=the Budgets page | http=`GET /v1/budgets`]].
 *
 * An inline language variant lists the TypeScript, Python and Rust names in
 * that order; with two, the second serves Python and Rust. The other switches
 * share one table (`VIEW_SWITCHES`) and one set of forms: a `<key>=` condition,
 * `[[<key>-name]]` and `[[<key> id=… | id=…]]`, with ids from the page's list.
 *
 * Plain ESM (allowJs), so the render pipeline, the raw
 * Markdown emitter (`scripts/generate-raw-md.mjs`) and the link checker share
 * one parser and cannot disagree about what a page contains.
 */

/** Language ids in authoring order (the order of an inline variant's names). */
export const VIEW_LANGS = ["ts", "py", "rust"];

export const LANG_LABELS = { ts: "TypeScript", py: "Python", rust: "Rust" };

/**
 * @typedef {{
 *   key: string,
 *   list: string,
 *   bar: string,
 *   noun: string,
 *   ids: string[],
 *   labels: Record<string, string>,
 *   storageKey: string,
 *   rawName: string,
 * }} ViewSwitch
 * `key`: the condition and form name (`api=`, `[[api-name]]`); `list`: the
 * frontmatter list a page offers it with, first id the page's default; `bar`:
 * the label in the view bar; `noun`: what one id is, in messages;
 * `storageKey`: the localStorage key of the reader's choice; `rawName`: the
 * words `[[<key>-name]]` becomes in raw Markdown, which has no choice.
 */

/** @param {Omit<ViewSwitch, "ids" | "storageKey">} spec @returns {ViewSwitch} */
const viewSwitch = (spec) => ({ ...spec, ids: Object.keys(spec.labels), storageKey: `aa-${spec.key}-pref` });

/**
 * The per-page switches besides Language, in view-bar order. Each is offered
 * by a frontmatter list; the reader's choice is remembered across pages
 * (html[data-<key>] and localStorage), and a page that does not offer it shows
 * its first id.
 *
 * @type {ViewSwitch[]}
 */
export const VIEW_SWITCHES = [
  viewSwitch({
    key: "api",
    list: "apis",
    bar: "API",
    noun: "API",
    rawName: "your API",
    labels: {
      responses: "OpenAI Responses",
      chat: "OpenAI Chat Completions",
      messages: "Anthropic Messages",
      gemini: "Gemini GenerateContent",
    },
  }),
  viewSwitch({
    key: "client",
    list: "clients",
    bar: "Client",
    noun: "client",
    rawName: "your client",
    labels: { openai: "OpenAI SDK", anthropic: "Anthropic SDK", curl: "curl", tokedex: "Tokedex SDK" },
  }),
  viewSwitch({
    key: "interface",
    list: "interfaces",
    bar: "Using",
    noun: "interface",
    rawName: "your interface",
    labels: { dashboard: "Dashboard", http: "HTTP API" },
  }),
  viewSwitch({
    key: "platform",
    list: "platforms",
    bar: "Run with",
    noun: "platform",
    rawName: "your platform",
    labels: { docker: "Docker", npm: "npm", kubernetes: "Kubernetes" },
  }),
];

const SWITCH_KEYS = VIEW_SWITCHES.map((sw) => sw.key);

/** @param {string} key */
const switchOf = (key) => /** @type {ViewSwitch} */ (VIEW_SWITCHES.find((sw) => sw.key === key));

/**
 * A page's switch lists as its frontmatter names them (`apis`, `clients`, …);
 * a missing list is the same as an empty one.
 *
 * @typedef {{ apis?: string[], clients?: string[], interfaces?: string[], platforms?: string[] }} PageLists
 */

/** Every id of every switch, keyed like PageLists: for markup already validated against its page. */
export const ALL_SWITCH_IDS = /** @type {Required<PageLists>} */ (Object.fromEntries(VIEW_SWITCHES.map((sw) => [sw.list, sw.ids])));

/**
 * The page's ids per switch key.
 *
 * @param {PageLists & Record<string, unknown>} options
 * @returns {Record<string, string[]>}
 */
function pageIds(options) {
  return Object.fromEntries(VIEW_SWITCHES.map((sw) => [sw.key, /** @type {string[] | undefined} */ (options[sw.list]) ?? []]));
}

/** "a" or "an" before a list name in a message. */
const article = (word) => (/^[aeiou]/.test(word) ? "an" : "a");

const FENCE_RE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const WHEN_RE = /^:::when(?=\s|$)(.*)$/;
/** Any other container opener, such as `:::note`: the site renders none. */
const OTHER_OPEN_RE = /^:::(\S+)/;
const CLOSE_RE = /^:::\s*$/;
/** `[[a|b]]` / `[[a|b|c]]`: no brackets or newlines inside, at least one pipe. */
const VARIANT_RE = /\[\[([^[\]\n]*\|[^[\]\n]*)\]\]/g;

/** A syntax error in a page's view markup. The message says what to fix. */
export class ViewSyntaxError extends Error {
  constructor(message) {
    super(`[views] ${message}`);
    this.name = "ViewSyntaxError";
  }
}

function fenceOpens(line) {
  const m = line.match(FENCE_RE);
  return m ? { char: m[2][0], len: m[2].length } : null;
}

function fenceCloses(line, fence) {
  const m = line.match(FENCE_RE);
  return !!m && m[2][0] === fence.char && m[2].length >= fence.len && m[3].trim() === "";
}

/** Calls `visit(line, index)` for each line outside code fences. Returns the lines. */
function eachProseLine(markdown, visit) {
  const lines = markdown.split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
      continue;
    }
    const opens = fenceOpens(line);
    if (opens) {
      fence = opens;
      continue;
    }
    visit(line, i);
  }
  return lines;
}

/**
 * Validate one switch's frontmatter list and return it as a list of ids
 * (empty when the page has none).
 *
 * @param {ViewSwitch} sw
 * @param {unknown} value
 * @returns {string[]}
 */
function parseSwitchList(sw, value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length === 0) {
    throw new ViewSyntaxError(
      `frontmatter "${sw.list}" must be a non-empty list such as [${sw.ids.slice(0, 2).join(", ")}]; got ${JSON.stringify(value)}`,
    );
  }
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== "string" || !sw.ids.includes(id)) {
      throw new ViewSyntaxError(`frontmatter "${sw.list}" lists unknown ${sw.noun} ${JSON.stringify(id)}; known ids: ${sw.ids.join(", ")}`);
    }
    if (seen.has(id)) throw new ViewSyntaxError(`frontmatter "${sw.list}" lists "${id}" twice`);
    seen.add(id);
  }
  return [...value];
}

/**
 * Validate a page's switch lists (`apis`, `clients`, `interfaces`,
 * `platforms`) from its frontmatter. Every list is present in the result,
 * empty when the page has none.
 *
 * @param {Record<string, unknown>} frontmatter
 * @returns {Required<PageLists>}
 */
export function parsePageSwitches(frontmatter) {
  return /** @type {Required<PageLists>} */ (
    Object.fromEntries(VIEW_SWITCHES.map((sw) => [sw.list, parseSwitchList(sw, frontmatter?.[sw.list])]))
  );
}

const CONDITION_RE = new RegExp(`^(lang|${SWITCH_KEYS.join("|")})=([a-z]+(?:,[a-z]+)*)$`);

/**
 * Parse a `:::when` opener. Returns null when the line is not one. Every
 * condition key is present in the result, empty when the opener does not use it.
 *
 * @param {string} line
 * @param {PageLists & { where?: string }} [options] the page's lists; `where`
 *   prefixes errors
 * @returns {{ lang: string[], api: string[], client: string[], interface: string[], platform: string[] } | null}
 */
export function parseWhenOpener(line, options = {}) {
  const m = line.match(WHEN_RE);
  if (!m) return null;
  const at = options.where ? `${options.where}: ` : "";
  const ids = pageIds(options);
  const tokens = m[1].trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new ViewSyntaxError(`${at}"${line}" has no condition; write ":::when lang=py" or ":::when api=chat"`);
  }
  const conditions = /** @type {{ lang: string[], api: string[], client: string[], interface: string[], platform: string[] }} */ (
    Object.fromEntries(["lang", ...SWITCH_KEYS].map((key) => [key, []]))
  );
  const seenKeys = new Set();
  for (const token of tokens) {
    const t = token.match(CONDITION_RE);
    if (!t) {
      throw new ViewSyntaxError(
        `${at}"${line}": "${token}" is not a condition; write <key>=<ids> with a key from lang, ${SWITCH_KEYS.join(", ")}, ` +
          `ids comma-separated with no spaces`,
      );
    }
    const [, key, list] = t;
    if (seenKeys.has(key)) throw new ViewSyntaxError(`${at}"${line}" gives ${key}= twice; list every id in one ${key}=a,b`);
    seenKeys.add(key);
    const listed = list.split(",");
    const sw = key === "lang" ? null : switchOf(key);
    const known = sw ? sw.ids : VIEW_LANGS;
    for (const id of listed) {
      if (!known.includes(id)) {
        throw new ViewSyntaxError(`${at}"${line}": unknown ${key} "${id}"; known ids: ${known.join(", ")}`);
      }
      if (sw && !ids[key].includes(id)) {
        throw new ViewSyntaxError(
          ids[key].length === 0
            ? `${at}"${line}" uses ${key}= but the page has no "${sw.list}" list in its frontmatter`
            : `${at}"${line}": ${key} "${id}" is not in the page's ${sw.list} list (${ids[key].join(", ")})`,
        );
      }
    }
    conditions[/** @type {keyof typeof conditions} */ (key)] = [...new Set(listed)];
  }
  return conditions;
}

/**
 * Split text into plain strings and inline variants. A variant's names are
 * keyed by language; with two names, the second serves Python and Rust.
 *
 * @param {string} text
 * @returns {Array<string | { ts: string, py: string, rust: string, source: string }>}
 */
export function splitInlineVariants(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(VARIANT_RE)) {
    const parts = m[1].split(/\\?\|/).map((p) => p.trim());
    if (parts.length > 3) {
      throw new ViewSyntaxError(`"${m[0]}" has ${parts.length} names; give TypeScript|Python|Rust, or TypeScript|Python-and-Rust`);
    }
    if (parts.some((p) => p === "")) throw new ViewSyntaxError(`"${m[0]}" has an empty name`);
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push({ ts: parts[0], py: parts[1], rust: parts[2] ?? parts[1], source: m[0] });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/**
 * Group a variant's names: one entry per distinct name, with the languages it
 * serves, TypeScript's first.
 *
 * @param {{ ts: string, py: string, rust: string }} variant
 * @returns {Array<{ name: string, langs: string[] }>}
 */
export function variantGroups(variant) {
  const groups = [];
  for (const lang of VIEW_LANGS) {
    const name = variant[lang];
    const group = groups.find((g) => g.name === name);
    if (group) group.langs.push(lang);
    else groups.push({ name, langs: [lang] });
  }
  return groups;
}

/**
 * Split a prose line into code spans and the text between them, so variants
 * inside inline code stay literal. Odd segments are code spans.
 */
function splitCodeSpans(line) {
  const segments = [];
  let text = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      text += line[i++];
      continue;
    }
    let n = 0;
    while (line[i + n] === "`") n++;
    const ticks = "`".repeat(n);
    let close = -1;
    for (let j = i + n; j < line.length; ) {
      if (line[j] !== "`") {
        j++;
        continue;
      }
      let k = 0;
      while (line[j + k] === "`") k++;
      if (k === n) {
        close = j;
        break;
      }
      j += k;
    }
    if (close === -1) {
      text += ticks;
      i += n;
      continue;
    }
    segments.push(text, line.slice(i, close + n));
    text = "";
    i = close + n;
  }
  segments.push(text);
  return segments;
}

/** A code span's content: the backticks off, and one space each side when both are there. */
function codeValue(raw) {
  const ticks = raw.match(/^`+/)[0].length;
  const inner = raw.slice(ticks, raw.length - ticks);
  return /^ .* $/s.test(inner) && inner.trim() !== "" ? inner.slice(1, -1) : inner;
}

/**
 * A prose line as inline atoms: text, and code spans with their source (`raw`)
 * and content (`value`). The remark pass builds the same atoms from sibling
 * text and inlineCode nodes, so both read the inline forms the same way.
 *
 * @param {string} line
 * @returns {Atom[]}
 * @typedef {{ type: "text", value: string } | { type: "code", value: string, raw?: string, node?: unknown }} Atom
 */
export function lineAtoms(line) {
  return splitCodeSpans(line)
    .map((segment, i) => (i % 2 === 1 ? { type: "code", value: codeValue(segment), raw: segment } : { type: "text", value: segment }))
    .filter((atom) => atom.type === "code" || atom.value !== "");
}

const atomSource = (atom) => (atom.type === "code" ? (atom.raw ?? `\`${atom.value}\``) : atom.value);

/**
 * Inline Markdown that the renderer parses into something other than text
 * (emphasis, strikethrough, links, autolinks, HTML), as [what it is, pattern].
 * Such markup splits the text a switch form is read from, so a value may not
 * hold it. Close to CommonMark/GFM: `max_tokens` or `5 * 3` stay text.
 */
const VALUE_MARKUP = [
  ["bold or italic (*)", /(?<!\\)\*+(?=[^\s*])(?:[^*]*?[^\s\\*])?\*/],
  ["bold or italic (_)", /(?<![\p{L}\p{N}\\])_+(?=[^\s_])(?:[^_]*?[^\s\\_])?_(?![\p{L}\p{N}])/u],
  ["strikethrough (~)", /(?<!\\)~+(?=[^\s~])(?:[^~]*?[^\s\\~])?~/],
  ["a link", /(?<!\\)\[[^\]]*\]\s*[([]/],
  ["a link or HTML (<…>)", /(?<!\\)<[A-Za-z!/?]/],
  ["a bare URL or email address", /\b(?:https?:\/\/|www\.)\S|[\w.+-]+@[\w-]+\.[\w.-]*\w/i],
];

/** What inline Markdown a value's source holds, or null when it is plain. Code spans don't count. */
function valueMarkup(atoms) {
  const text = atoms.map((a) => (a.type === "code" ? "x" : a.value)).join("");
  return VALUE_MARKUP.find(([, re]) => re.test(text))?.[0] ?? null;
}

/**
 * The error for a switch value that holds inline Markdown. The checker
 * (`scanViews`) and the renderer (`views-remark.ts`) both give it.
 *
 * @param {string} source the form as written (or as far as the renderer read it)
 * @param {string} id the value's id
 * @param {string} markup what the value holds ("bold or italic (*)", …)
 */
export function valueMarkupMessage(source, id, markup) {
  return (
    `"${source}": ${id}='s value holds ${markup}; a value is plain text or one code span. ` +
    `Write the words without the markup, or as \`code\`, or put text that needs formatting in a ":::when" block`
  );
}

const NAME_RE = new RegExp(`\\[\\[(${SWITCH_KEYS.join("|")})-name\\]\\]`);
const OPEN_RE = new RegExp(`\\[\\[(${SWITCH_KEYS.join("|")})(?=\\s)`);

/**
 * Parse the body of `[[<key> a=… | b=…]]`: one value per id in the page's
 * list, each plain text or one code span.
 */
function parseSwitchValues(body, { sw, ids, table, source }) {
  const { key, list, noun } = sw;
  if (ids.length === 0) throw new ViewSyntaxError(`"${source}" needs ${article(list)} "${list}" list in the page's frontmatter`);
  // split on the bars between values; a bar inside a code span is part of it
  const parts = [[]];
  for (const atom of body) {
    if (atom.type === "code") {
      parts[parts.length - 1].push(atom);
      continue;
    }
    const pieces = atom.value.split(/(\\?\|)/);
    pieces.forEach((piece, k) => {
      if (k % 2 === 1) {
        if (table && piece === "|") {
          throw new ViewSyntaxError(`in a table, write the separators of "${source}" as "\\|"`);
        }
        parts.push([]);
      } else if (piece !== "") parts[parts.length - 1].push({ type: "text", value: piece });
    });
  }
  const values = [];
  for (const part of parts) {
    const atoms = part.filter((a) => a.type === "code" || a.value.trim() !== "");
    const head = atoms[0]?.type === "text" ? atoms[0].value.trimStart().match(/^([a-z]+)=/) : null;
    if (!head) {
      const text = part.map(atomSource).join("").trim();
      throw new ViewSyntaxError(`"${source}": "${text}" is not a value; write <${key}>=<text> or <${key}>=\`code\`, separated by "|"`);
    }
    const id = head[1];
    if (!sw.ids.includes(id)) throw new ViewSyntaxError(`"${source}": unknown ${key} "${id}"; known ids: ${sw.ids.join(", ")}`);
    if (!ids.includes(id)) throw new ViewSyntaxError(`"${source}": ${key} "${id}" is not in the page's ${list} list (${ids.join(", ")})`);
    if (values.some((v) => v.id === id)) throw new ViewSyntaxError(`"${source}" gives ${id}= twice`);
    const rest = atoms[0].value.trimStart().slice(head[0].length);
    const valueAtoms = [...(rest.trim() ? [{ type: "text", value: rest }] : []), ...atoms.slice(1)];
    const markup = valueMarkup(valueAtoms);
    if (markup) throw new ViewSyntaxError(valueMarkupMessage(source, id, markup));
    let value;
    if (valueAtoms.length === 1 && valueAtoms[0].type === "code") value = valueAtoms[0];
    else if (valueAtoms.length > 0 && valueAtoms.every((a) => a.type === "text")) {
      value = { type: "text", value: valueAtoms.map((a) => a.value).join("").trim() };
    } else if (valueAtoms.length === 0) throw new ViewSyntaxError(`"${source}": ${id}= has no value`);
    else throw new ViewSyntaxError(`"${source}": write ${id}='s value as plain text or as one code span, not both`);
    values.push({ id, value });
  }
  const missing = ids.filter((id) => !values.some((v) => v.id === id));
  if (missing.length) {
    throw new ViewSyntaxError(
      `"${source}" has no value for ${missing.join(", ")}; give one for every ${noun} in the page's ${list} (${ids.join(", ")})`,
    );
  }
  return ids.map((id) => /** @type {{ id: string, value: Atom }} */ (values.find((v) => v.id === id)));
}

/**
 * Find the switch forms in a run of atoms: `[[<key>-name]]` and
 * `[[<key> a=… | b=…]]` (which may hold code spans, so it can span atoms).
 * Text between them is returned as text segments, for the language variants.
 *
 * @param {Atom[]} atoms
 * @param {PageLists & { table?: boolean }} [options] the page's lists; `table`:
 *   the atoms are a GFM table row's source, where a value separator must be
 *   written `\|`
 * @returns {Array<{ type: "text", value: string } | { type: "code", atom: Atom } | { type: "switchName", key: string }
 *   | { type: "switchVariant", key: string, source: string, values: Array<{ id: string, value: Atom }> }>}
 */
export function tokenizeSwitchForms(atoms, options = {}) {
  const ids = pageIds(options);
  const table = options.table ?? false;
  /** @type {ReturnType<typeof tokenizeSwitchForms>} */
  const out = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ type: "text", value: text });
    text = "";
  };
  let ai = 0;
  let s = null; // the rest of the current text atom
  while (ai < atoms.length || s !== null) {
    if (s === null) {
      const atom = atoms[ai++];
      if (atom.type === "code") {
        flush();
        out.push({ type: "code", atom });
        continue;
      }
      s = atom.value;
    }
    const name = s.match(NAME_RE);
    const open = s.match(OPEN_RE);
    const first = !name ? open : !open ? name : /** @type {number} */ (open.index) < /** @type {number} */ (name.index) ? open : name;
    if (!first) {
      text += s;
      s = null;
      continue;
    }
    const at = /** @type {number} */ (first.index);
    const sw = switchOf(first[1]);
    text += s.slice(0, at);
    flush();
    if (first === name) {
      if (ids[sw.key].length === 0) throw new ViewSyntaxError(`"${first[0]}" needs ${article(sw.list)} "${sw.list}" list in the page's frontmatter`);
      out.push({ type: "switchName", key: sw.key });
      s = s.slice(at + first[0].length);
      continue;
    }
    // [[<key> …]]: collect atoms up to the "]]" that closes it (brackets inside balance)
    const body = [];
    let piece = s.slice(at + first[0].length);
    let depth = 0;
    let closed = false;
    for (;;) {
      let k = 0;
      for (; k < piece.length; k++) {
        if (piece[k] === "[") depth++;
        else if (piece[k] === "]") {
          if (depth === 0 && piece[k + 1] === "]") break;
          if (depth > 0) depth--;
        }
      }
      if (k < piece.length) {
        if (k > 0) body.push({ type: "text", value: piece.slice(0, k) });
        s = piece.slice(k + 2);
        closed = true;
        break;
      }
      if (piece) body.push({ type: "text", value: piece });
      while (ai < atoms.length && atoms[ai].type === "code") body.push(atoms[ai++]);
      if (ai >= atoms.length) break;
      piece = atoms[ai++].value;
    }
    const source = `${first[0]}${body.map(atomSource).join("")}${closed ? "]]" : ""}`;
    if (!closed) throw new ViewSyntaxError(`"${source}" is never closed; end it with "]]"`);
    out.push({ type: "switchVariant", key: sw.key, source, values: parseSwitchValues(body, { sw, ids: ids[sw.key], table, source }) });
    if (s === "") s = null;
  }
  flush();
  return out;
}

/**
 * Group a switch variant's values: one entry per distinct value, with the ids
 * it serves, the page's first id's value first.
 *
 * @param {Array<{ id: string, value: Atom }>} values
 * @returns {Array<{ value: Atom, ids: string[] }>}
 */
export function switchValueGroups(values) {
  /** @type {Array<{ value: Atom, ids: string[] }>} */
  const groups = [];
  for (const { id, value } of values) {
    const group = groups.find((g) => g.value.type === value.type && g.value.value === value.value);
    if (group) group.ids.push(id);
    else groups.push({ value, ids: [id] });
  }
  return groups;
}

/** The text a heading is ided by: the TypeScript names and each switch's first id. */
function slugTextOf(segments, ids) {
  return segments
    .map((seg) => {
      if (seg.type === "code") return seg.atom.value;
      if (seg.type === "switchName") return switchOf(seg.key).labels[ids[seg.key][0]];
      if (seg.type === "switchVariant") return seg.values[0].value.value;
      return splitInlineVariants(seg.value)
        .map((part) => (typeof part === "string" ? part : part.ts))
        .join("");
    })
    .join("");
}

/**
 * The text a run of inline atoms is ided by, when it holds a view form
 * (null when it holds none, so the site's own slug stands).
 *
 * @param {Atom[]} atoms
 * @param {PageLists} [lists]
 */
export function slugTextOfAtoms(atoms, lists = {}) {
  const segments = tokenizeSwitchForms(atoms, lists);
  const hasForm = segments.some(
    (seg) =>
      seg.type === "switchName" ||
      seg.type === "switchVariant" ||
      (seg.type === "text" && splitInlineVariants(seg.value).some((p) => typeof p !== "string")),
  );
  return hasForm ? slugTextOf(segments, pageIds(lists)) : null;
}

/**
 * A summary of a page's view markup: `blocks`, `langBlocks` and language
 * `variants`, then per switch key `<key>Blocks`, `<key>Names` and
 * `<key>Variants` (`apiBlocks`, `clientNames`, …).
 *
 * @typedef {{ blocks: number, langBlocks: number, variants: number } & Record<string, number>} ViewSummary
 */

/**
 * Validate a page's view markup: well-formed `:::when` openers with known ids,
 * every block closed, none nested, no stray `:::` closer or other container,
 * and well-formed inline forms (language and switch). Returns what the page
 * uses.
 *
 * @param {string} markdown page body, frontmatter removed
 * @param {PageLists & { lineOffset?: number }} [options] the page's lists;
 *   `lineOffset`: lines before the body in its file (the frontmatter), so
 *   errors give file lines
 * @returns {ViewSummary}
 */
export function scanViews(markdown, options = {}) {
  const lineOffset = options.lineOffset ?? 0;
  /** @type {ViewSummary} */
  const summary = { blocks: 0, langBlocks: 0, variants: 0 };
  for (const key of SWITCH_KEYS) Object.assign(summary, { [`${key}Blocks`]: 0, [`${key}Names`]: 0, [`${key}Variants`]: 0 });
  let open = null; // the open :::when block: { line }
  eachProseLine(markdown, (line, i) => {
    const where = `line ${i + 1 + lineOffset}`;
    if (!WHEN_RE.test(line) && /:::when(?=\s|$)/.test(splitCodeSpans(line).filter((_, k) => k % 2 === 0).join(""))) {
      throw new ViewSyntaxError(
        `${where}: ":::when" must start a line of its own, outside lists and quotes, with a blank line before and after: ${line.trim()}`,
      );
    }
    const when = parseWhenOpener(line, { ...options, where });
    if (when) {
      if (open) {
        throw new ViewSyntaxError(
          `${where}: ":::when" opened inside the ":::when" block from line ${open.line}; blocks do not nest. ` +
            `Close that block first, or combine the conditions on one opener (":::when lang=py api=chat").`,
        );
      }
      open = { line: i + 1 + lineOffset };
      summary.blocks++;
      if (when.lang.length) summary.langBlocks++;
      for (const key of SWITCH_KEYS) if (when[/** @type {keyof typeof when} */ (key)].length) summary[`${key}Blocks`]++;
      return;
    }
    const other = line.match(OTHER_OPEN_RE);
    if (other) {
      throw new ViewSyntaxError(
        `${where}: ":::${other[1]}" is not a block the site renders; use ":::when" with a condition, or plain Markdown`,
      );
    }
    if (CLOSE_RE.test(line)) {
      if (!open) {
        throw new ViewSyntaxError(`${where}: a ":::" closer with no open block; an earlier opener is probably malformed`);
      }
      open = null;
      return;
    }
    if (line.includes("[[")) {
      // a table row: an unescaped pipe would split the variant across cells
      const table = /^\s*\|/.test(line);
      let segments;
      try {
        segments = tokenizeSwitchForms(lineAtoms(line), { ...options, table });
      } catch (error) {
        throw new ViewSyntaxError(`${where}: ${error.message.replace(/^\[views\] /, "")}`);
      }
      for (const seg of segments) {
        if (seg.type === "switchName") summary[`${seg.key}Names`]++;
        if (seg.type === "switchVariant") summary[`${seg.key}Variants`]++;
        if (seg.type !== "text") continue;
        if (table && /\[\[[^[\]\n]*(?<!\\)\|[^[\]\n]*\]\]/.test(seg.value)) {
          throw new ViewSyntaxError(`${where}: in a table, write the variant's separators as "\\|": ${line.trim()}`);
        }
        summary.variants += splitInlineVariants(seg.value).filter((part) => typeof part !== "string").length;
      }
    }
  });
  if (open) {
    throw new ViewSyntaxError(`the ":::when" block opened at line ${open.line} is never closed; end it with a ":::" line`);
  }
  return summary;
}

/** Fence languages that follow the Language switch, by their site id. */
const SYNCED_FENCE_LANGS = { ts: "ts", typescript: "ts", py: "py", python: "py", rust: "rust", rs: "rust" };

/**
 * Whether the page has a code tab group (adjacent fences sharing `tab=<group>`,
 * with nothing but blank lines between them) that holds more than one of the
 * switch's languages.
 *
 * @param {string} markdown
 */
export function hasMultiLanguageTabGroup(markdown) {
  let fence = null;
  let run = null; // { group, langs } of the tab group the last fence belongs to
  for (const line of markdown.split("\n")) {
    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
      continue;
    }
    const opens = fenceOpens(line);
    if (!opens) {
      if (line.trim() !== "") run = null;
      continue;
    }
    fence = opens;
    const info = /** @type {RegExpMatchArray} */ (line.match(FENCE_RE))[3].trim();
    const group = info.match(/(?:^|\s)tab=([\w.-]+)/)?.[1];
    if (!group) {
      run = null;
      continue;
    }
    if (run?.group !== group) run = { group, langs: new Set() };
    const lang = SYNCED_FENCE_LANGS[/** @type {keyof typeof SYNCED_FENCE_LANGS} */ (info.split(/\s+/)[0].toLowerCase())];
    if (lang) run.langs.add(lang);
    if (run.langs.size > 1) return true;
  }
  return false;
}

/**
 * Which switches a page shows. Each switch shows when the page has its list.
 * The language switch shows when the page has language-dependent content: a
 * language block, an inline language variant, or, on a page that has a view
 * bar for another switch, a code tab group in more than one language. An
 * `apis` list alone does not count: the gateway's API reference switches API
 * and has no code per language. (A page with tab groups and no view markup
 * keeps its tabs and has no bar.)
 *
 * @param {string} markdown
 * @param {PageLists} [lists]
 * @returns {{ lang: boolean, api: boolean, client: boolean, interface: boolean, platform: boolean }}
 */
export function pageViews(markdown, lists = {}) {
  const summary = scanViews(markdown, lists);
  const ids = pageIds(lists);
  const shown = /** @type {{ api: boolean, client: boolean, interface: boolean, platform: boolean }} */ (
    Object.fromEntries(SWITCH_KEYS.map((key) => [key, ids[key].length > 0]))
  );
  const lang =
    summary.langBlocks > 0 || summary.variants > 0 || (Object.values(shown).some(Boolean) && hasMultiLanguageTabGroup(markdown));
  return { lang, ...shown };
}

/**
 * Validate the view markup and put every `:::when` opener and closer in a
 * paragraph of its own, for the remark pass (`views-remark.ts`).
 *
 * @param {string} markdown
 * @param {PageLists} [lists]
 */
export function prepareViewSource(markdown, lists = {}) {
  scanViews(markdown, lists);
  const out = [];
  const lines = markdown.split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
      out.push(line);
      continue;
    }
    const opens = fenceOpens(line);
    if (opens) fence = opens;
    if (!opens && (WHEN_RE.test(line) || CLOSE_RE.test(line))) {
      if (out.length && out[out.length - 1].trim() !== "") out.push("");
      out.push(line.trim());
      if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

/** "TypeScript, Python · OpenAI Chat Completions" for a block's conditions. */
export function whenLabel(conditions) {
  const parts = [];
  if (conditions.lang.length) parts.push(conditions.lang.map((id) => LANG_LABELS[id]).join(", "));
  for (const sw of VIEW_SWITCHES) {
    const listed = conditions[sw.key] ?? [];
    if (listed.length) parts.push(listed.map((id) => sw.labels[id]).join(", "));
  }
  return parts.join(" · ");
}

/** "`maxSteps` (Python, Rust: `max_steps`)" for an inline variant. */
export function variantToMarkdown(variant) {
  const code = (name) => {
    const n = Math.max(0, ...[...name.matchAll(/`+/g)].map((m) => m[0].length)) + 1;
    const ticks = "`".repeat(n);
    return n > 1 ? `${ticks} ${name} ${ticks}` : `${ticks}${name}${ticks}`;
  };
  const [first, ...others] = variantGroups(variant);
  if (others.length === 0) return code(first.name);
  const rest = others.map((g) => `${g.langs.map((id) => LANG_LABELS[id]).join(", ")}: ${code(g.name)}`);
  return `${code(first.name)} (${rest.join("; ")})`;
}

/**
 * "`output` (OpenAI Chat Completions: `choices[0].message.content`; …)" for a
 * switch variant: the page's first id's value, then the others, labelled.
 *
 * @param {string} key
 * @param {Array<{ id: string, value: Atom }>} values
 */
export function switchVariantToMarkdown(key, values) {
  const { labels } = switchOf(key);
  const show = (value) => (value.type === "code" ? atomSource(value) : value.value);
  const [first, ...others] = switchValueGroups(values);
  if (others.length === 0) return show(first.value);
  const rest = others.map((g) => `${g.ids.map((id) => labels[id]).join(", ")}: ${show(g.value)}`);
  return `${show(first.value)} (${rest.join("; ")})`;
}

/**
 * The Markdown a reader or an agent gets without switches: every view kept,
 * labelled. A `:::when` opener becomes a bold label line and its closer goes;
 * a language variant becomes its TypeScript name with the others in
 * parentheses, a switch variant its page's first id's value with the others in
 * parentheses, and `[[<key>-name]]` the switch's `rawName` ("your API").
 *
 * @param {string} markdown page body (any other preprocessing already applied)
 * @param {PageLists} [lists] the page's lists
 */
export function viewsToRawMarkdown(markdown, lists = {}) {
  const out = [];
  const lines = markdown.split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
      out.push(line);
      continue;
    }
    const opens = fenceOpens(line);
    if (opens) {
      fence = opens;
      out.push(line);
      continue;
    }
    const when = line.match(WHEN_RE) ? parseWhenOpener(line, ALL_SWITCH_IDS) : null;
    const nextBlank = i + 1 >= lines.length || lines[i + 1].trim() === "";
    if (when) {
      out.push(`**${whenLabel(when)}**`);
      if (!nextBlank) out.push("");
      continue;
    }
    if (CLOSE_RE.test(line)) {
      // the closer goes; keep paragraphs apart without doubling blank lines
      const prevBlank = out.length === 0 || out[out.length - 1].trim() === "";
      if (prevBlank && nextBlank && out.length) out.pop();
      else if (!prevBlank && !nextBlank) out.push("");
      continue;
    }
    if (!line.includes("[[")) {
      out.push(line);
      continue;
    }
    const segments = tokenizeSwitchForms(lineAtoms(line), { ...lists, table: /^\s*\|/.test(line) });
    out.push(
      segments
        .map((seg) => {
          if (seg.type === "code") return atomSource(seg.atom);
          if (seg.type === "switchName") return switchOf(seg.key).rawName;
          if (seg.type === "switchVariant") return switchVariantToMarkdown(seg.key, seg.values);
          return splitInlineVariants(seg.value)
            .map((part) => (typeof part === "string" ? part : variantToMarkdown(part)))
            .join("");
        })
        .join(""),
    );
  }
  return out.join("\n");
}

/** The id rehype-slug (github-slugger) gives a heading's text. */
export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
    .replace(/ /g, "-");
}

/**
 * A heading's text as the default view reads it: each language variant its
 * TypeScript name, each switch form its page's first id's words. Markup the
 * page cannot parse is left as written (the checks report it elsewhere).
 *
 * @param {string} text
 * @param {PageLists} [lists]
 */
export function headingTextForSlug(text, lists = {}) {
  if (!text.includes("[[")) return text;
  try {
    return slugTextOfAtoms(lineAtoms(text), lists) ?? text;
  } catch {
    return text;
  }
}

/**
 * The CSS that shows each switch's chosen view: for every switch and id, the
 * contexts in which a page shows that id (the reader chose it and the page
 * lists it; no choice and it is the page's first; a choice the page does not
 * list and it is the page's first), and in each, the blocks, inline pieces
 * and bar options of the other ids hidden or the option checked. A page's
 * `.doc-view` carries `data-<list>` and `data-<key>-first`. Written into
 * `src/app/globals.css` by `scripts/generate-view-css.mjs`; a test fails when
 * the file drifts from this.
 */
export function viewSwitchCss() {
  const hidden = [];
  const checked = [];
  for (const { key, list, ids } of VIEW_SWITCHES) {
    for (const id of ids) {
      const contexts = [
        `html[data-${key}="${id}"] [data-${list}~="${id}"]`,
        `html:not([data-${key}]) [data-${key}-first="${id}"]`,
        ...ids.filter((other) => other !== id).map((other) => `html[data-${key}="${other}"] [data-${key}-first="${id}"]:not([data-${list}~="${other}"])`),
      ];
      for (const context of contexts) {
        hidden.push(`${context} .view-when[data-when-${key}]:not([data-when-${key}~="${id}"])`);
        hidden.push(`${context} .view-${key} > [data-var-${key}]:not([data-var-${key}~="${id}"])`);
        checked.push(`${context} .view-option[data-view-${key}="${id}"]`);
      }
    }
  }
  return (
    `${hidden.join(",\n")} { display: none; }\n` +
    `${checked.join(",\n")} {\n  position: relative;\n  color: var(--primary-fg);\n  background: var(--primary);\n  border-color: var(--primary);\n}\n`
  );
}
