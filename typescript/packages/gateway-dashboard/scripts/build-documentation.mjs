import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Marked } from 'marked';
import GithubSlugger from 'github-slugger';
import matter from 'gray-matter';
import { parseFragment } from 'parse5';
import { DOCUMENTATION_MANIFEST, PUBLIC_DOCUMENTATION_URL, docHref } from '../dist/documentation.js';
import {
  ALL_SWITCH_IDS,
  LANG_LABELS,
  VIEW_LANGS,
  VIEW_SWITCHES,
  lineAtoms,
  pageViews,
  parsePageSwitches,
  parseWhenOpener,
  prepareViewSource,
  splitInlineVariants,
  switchValueGroups,
  tokenizeSwitchForms,
  variantGroups,
} from '../../../../docs-website/src/lib/views.mjs';
import { expandExampleModels, readExampleModels } from '../../../../docs-website/src/lib/example-models.mjs';
import { isInvokedAsMain } from '../../../scripts/invoked-as-main.mjs';

const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PACKAGE_DIR, '../../..');
const DOCS_ORIGIN = new URL(PUBLIC_DOCUMENTATION_URL).origin;
const REPO_ORIGIN = 'https://github.com/ArtificialAnalysis/tokedex/blob/main/';
const UI_ROUTES = new Set(['/', '/account', '/api-keys', '/events', '/models', '/observability', '/playground', '/pricing', '/providers', '/usage', '/users', '/vkeys', '/workspaces']);
const ARTICLE_BY_SOURCE = new Map(DOCUMENTATION_MANIFEST.map((entry) => [entry.source, entry]));
const ARTICLE_BY_ROUTE = new Map(DOCUMENTATION_MANIFEST.flatMap((entry) => {
  const routes = [[`/docs/${entry.slug}`, entry]];
  if (entry.source.startsWith('docs-website/content/')) {
    routes.push([`/${entry.source.slice('docs-website/content/'.length).replace(/\.md$/, '').replace(/\/index$/, '')}`, entry]);
  }
  return routes;
}));

function escapeHtml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Preserve bundled article links offline and give other source links a real destination. */
export function rewriteDocumentationLink(href, source) {
  const value = href.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.startsWith('#')) return value;
  let destination = value;
  let docsSiteLink = false;
  if (/^https?:/i.test(destination)) {
    let url;
    try { url = new URL(destination); } catch { return null; }
    if (url.origin === DOCS_ORIGIN) {
      destination = `${url.pathname}${url.search}${url.hash}`;
      docsSiteLink = true;
    }
    else if (url.origin === 'https://github.com' && url.pathname.startsWith('/ArtificialAnalysis/tokedex/blob/main/')) {
      destination = `${url.pathname.slice('/ArtificialAnalysis/tokedex/blob/main/'.length)}${url.search}${url.hash}`;
      source = '';
    } else return url.href;
  } else if (/^mailto:/i.test(destination)) return destination;
  else if (destination.startsWith('//')) return `https:${destination}`;
  else if (/^[a-z][a-z\d+.-]*:/i.test(destination)) return null;

  const match = destination.match(/^([^?#]*)([?][^#]*)?(#.*)?$/);
  if (!match) return null;
  const [, targetPath, query = '', anchor = ''] = match;
  const suffix = `${query}${anchor}`;
  if (targetPath.startsWith('/')) {
    const route = targetPath.replace(/\/+$/, '') || '/';
    const embedded = ARTICLE_BY_ROUTE.get(route);
    if (embedded) return `${docHref(embedded.slug)}${suffix}`;
    if (route === '/docs') return `/docs/${suffix}`;
    if (!docsSiteLink && UI_ROUTES.has(route)) return `${route === '/' ? '/' : `${route}/`}${suffix}`;
    return `${DOCS_ORIGIN}${targetPath}${suffix}`;
  }

  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(source), targetPath));
  if (resolved === '..' || resolved.startsWith('../')) return null;
  const embedded = ARTICLE_BY_SOURCE.get(resolved);
  if (embedded) return `${docHref(embedded.slug)}${suffix}`;
  if (resolved.startsWith('docs-website/content/') && resolved.endsWith('.md')) {
    const route = resolved.slice('docs-website/content/'.length).replace(/\.md$/, '').replace(/\/index$/, '');
    return `${DOCS_ORIGIN}/${route === 'index' ? '' : route}${suffix}`;
  }
  return `${REPO_ORIGIN}${resolved}${suffix}`;
}

const ALLOWED_TAGS = new Set(['a', 'blockquote', 'br', 'button', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'img', 'input', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']);
const VIEW_KEYS = ['lang', ...VIEW_SWITCHES.map((sw) => sw.key)];
const ALLOWED_ATTRIBUTES = new Set(['align', 'alt', 'aria-label', 'checked', 'class', 'data-docs-copy', 'data-language', 'data-tab-label', 'data-tab-lang', 'data-view', 'data-view-ids', 'disabled', 'href', 'id', 'rel', 'src', 'start', 'title', 'type',
  ...VIEW_KEYS.map((key) => `data-when-${key}`)]);

/** A finite element tree lets React render the manual without an HTML injection API. */
export function documentationContent(html) {
  function convert(node) {
    if (node.nodeName === '#text') return { text: node.value };
    if (node.nodeName === '#comment') return null;
    if (!ALLOWED_TAGS.has(node.tagName)) throw new Error(`Unsupported documentation element: ${node.tagName}`);
    const attributes = {};
    for (const attribute of node.attrs ?? []) {
      if (!ALLOWED_ATTRIBUTES.has(attribute.name)) throw new Error(`Unsupported documentation attribute: ${attribute.name}`);
      if ((attribute.name === 'href' || attribute.name === 'src') && !/^(?:#|\/(?!\/)|https?:\/\/|mailto:)/i.test(attribute.value)) {
        throw new Error(`Unsupported documentation URL: ${attribute.value}`);
      }
      attributes[attribute.name] = attribute.value;
    }
    return { tag: node.tagName, attributes, children: (node.childNodes ?? []).map(convert).filter(Boolean) };
  }
  return parseFragment(html).childNodes.map(convert).filter(Boolean);
}

/**
 * The text of an element tree. Every view's text by default, so search finds a
 * page by words that only one view shows; with `defaultView`, only the words
 * of the page's default view (each inline form's first piece), which is the
 * text a heading is ided by and listed under, as on the site.
 */
function contentText(nodes, { defaultView = false } = {}) {
  return nodes.map((node) => {
    if ('text' in node) return node.text;
    if (node.tag === 'button' || node.attributes.class === 'docs-code-header') return '';
    if (node.attributes.class === 'docs-view-var') {
      return defaultView ? contentText(node.children.slice(0, 1), { defaultView }) : node.children.map((child) => contentText([child])).join(' ');
    }
    const text = contentText(node.children, { defaultView });
    return /^(p|li|div|pre|td|th|h[1-6])$/.test(node.tag) ? `${text} ` : text;
  }).join('');
}

const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const TAB_LABELS = { ts: 'TypeScript', tsx: 'TSX', py: 'Python', rust: 'Rust', bash: 'Shell', curl: 'cURL', json: 'JSON', yaml: 'YAML', toml: 'TOML', http: 'HTTP', js: 'JavaScript', go: 'Go' };
const TAB_ALIASES = { typescript: 'ts', python: 'py', rs: 'rust', yml: 'yaml', sh: 'bash', shell: 'bash', console: 'bash', jsonc: 'json', javascript: 'js' };

/** A fence's language as a code tab knows it: ts, py and rust follow the Language switch. */
function tabLanguage(language) {
  const lower = language.toLowerCase();
  return TAB_ALIASES[lower] ?? (lower || 'text');
}

const tabGroupOf = (token) => (token.type === 'code' ? (token.lang ?? '').match(/(?:^|\s)tab=([\w.-]+)/)?.[1] ?? null : null);

/**
 * Adjacent fences that share `tab=<group>`, with only blank lines between,
 * become one tabbed block, as on the site; a lone `tab=` fence stays a plain
 * block. Applies inside view blocks too.
 */
function groupCodeTabs(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'viewWhen') token.tokens = groupCodeTabs(token.tokens);
    const group = tabGroupOf(token);
    if (group === null) { out.push(token); continue; }
    const run = [token];
    let j = i + 1;
    let end = i;
    while (j < tokens.length) {
      if (tokens[j].type === 'space') { j++; continue; }
      if (tabGroupOf(tokens[j]) !== group) break;
      run.push(tokens[j]);
      end = j;
      j++;
    }
    if (run.length < 2) { out.push(token); continue; }
    out.push({ type: 'codeTabs', raw: tokens.slice(i, end + 1).map((t) => t.raw).join(''), tabs: run });
    i = end;
  }
  return out;
}

/** A Markdown backslash escape's character, for switch values read from source. */
const unescapeMarkdown = (text) => text.replace(/\\([!-/:-@[-`{-~])/g, '$1');

/**
 * One inline piece per view: plain when every view reads the same, otherwise a
 * `docs-view-var` span whose children each carry the ids (`data-view-ids`) they
 * serve, the default view's first. The frontend renders only the chosen child.
 */
function viewPieces(key, groups) {
  const piece = ({ ids, value }, tagged) => {
    const attributes = tagged ? ` data-view-ids="${escapeHtml(ids.join(' '))}"` : '';
    return value.type === 'code'
      ? `<code${attributes}>${escapeHtml(value.value)}</code>`
      : tagged ? `<span${attributes}>${escapeHtml(value.value)}</span>` : escapeHtml(value.value);
  };
  if (groups.length === 1) return piece(groups[0], false);
  return `<span class="docs-view-var" data-view="${escapeHtml(key)}">${groups.map((group) => piece(group, true)).join('')}</span>`;
}

const SWITCH_NAME_RE = new RegExp(`^\\[\\[(${VIEW_SWITCHES.map((sw) => sw.key).join('|')})-name\\]\\]`);
const LANGUAGE_VARIANT_RE = /^\[\[[^[\]\n]*\|[^[\]\n]*\]\]/;

/**
 * The page-view syntax of `docs-website/src/lib/views.mjs` as Marked
 * extensions, parsed and validated by that module so the site and the manual
 * read a page the same way: `:::when` blocks become `docs-view-when` divs that
 * carry their conditions, and the inline forms become `docs-view-var` spans.
 */
function viewExtensions(lists, state) {
  return [
    {
      name: 'viewWhen',
      level: 'block',
      start(src) {
        const match = src.match(/(?:^|\n):::when(?=\s|$)/);
        return match ? match.index + (match[0].startsWith('\n') ? 1 : 0) : undefined;
      },
      tokenizer(src) {
        const opener = src.match(/^:::when(?=[ \t\n]|$)[^\n]*/);
        if (!opener) return undefined;
        const lines = src.split('\n');
        let fence = null;
        let close = -1;
        for (let i = 1; i < lines.length; i++) {
          const fenceMatch = lines[i].match(FENCE_RE);
          if (fence) {
            if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && fenceMatch[2].trim() === '') fence = null;
            continue;
          }
          if (fenceMatch) { fence = fenceMatch[1]; continue; }
          if (/^:::\s*$/.test(lines[i])) { close = i; break; }
        }
        // prepareViewSource has already refused a block that is never closed
        if (close < 0) return undefined;
        const token = {
          type: 'viewWhen',
          raw: lines.slice(0, close + 1).join('\n') + (close + 1 < lines.length ? '\n' : ''),
          // ids were checked against the page's own lists by prepareViewSource
          when: parseWhenOpener(opener[0].trim(), ALL_SWITCH_IDS),
          tokens: [],
        };
        this.lexer.blockTokens(lines.slice(1, close).join('\n'), token.tokens);
        return token;
      },
      renderer(token) {
        const conditions = Object.fromEntries(VIEW_KEYS.filter((key) => token.when[key].length).map((key) => [key, token.when[key]]));
        const attributes = Object.entries(conditions).map(([key, ids]) => ` data-when-${key}="${escapeHtml(ids.join(' '))}"`).join('');
        state.when = conditions;
        try {
          return `<div class="docs-view-when"${attributes}>\n${this.parser.parse(token.tokens)}</div>\n`;
        } finally {
          state.when = null;
        }
      },
    },
    {
      name: 'viewForm',
      level: 'inline',
      start(src) {
        const index = src.indexOf('[[');
        return index < 0 ? undefined : index;
      },
      tokenizer(src) {
        if (!src.startsWith('[[')) return undefined;
        const name = src.match(SWITCH_NAME_RE);
        if (name) {
          const sw = VIEW_SWITCHES.find(({ key }) => key === name[1]);
          const groups = lists[sw.list].map((id) => ({ ids: [id], value: { type: 'text', value: sw.labels[id] } }));
          return { type: 'viewForm', raw: name[0], key: sw.key, groups };
        }
        // Forms do not span lines; in a table cell Marked has already turned `\|` into `|`.
        const [segment] = tokenizeSwitchForms(lineAtoms(src.split('\n')[0]), lists);
        if (segment?.type === 'switchVariant') {
          const groups = switchValueGroups(segment.values).map(({ ids, value }) => ({
            ids,
            value: value.type === 'code' ? value : { type: 'text', value: unescapeMarkdown(value.value) },
          }));
          return { type: 'viewForm', raw: segment.source, key: segment.key, groups };
        }
        const variant = src.match(LANGUAGE_VARIANT_RE);
        if (variant) {
          const [parsed] = splitInlineVariants(variant[0]);
          const groups = variantGroups(parsed).map(({ name: value, langs }) => ({ ids: langs, value: { type: 'code', value } }));
          return { type: 'viewForm', raw: variant[0], key: 'lang', groups };
        }
        return undefined;
      },
      renderer(token) {
        return viewPieces(token.key, token.groups);
      },
    },
    {
      name: 'codeTabs',
      level: 'block',
      renderer(token) {
        const blocks = token.tabs.map((tab) => {
          const language = (tab.lang ?? '').trim().split(/\s+/)[0] || 'text';
          const id = tabLanguage(language);
          return this.parser.parse([tab]).replace('<div class="docs-code-block">', `<div class="docs-code-block" data-tab-lang="${escapeHtml(id)}" data-tab-label="${escapeHtml(TAB_LABELS[id] ?? id.toUpperCase())}">`);
        });
        return `<div class="docs-code-tabs">${blocks.join('')}</div>\n`;
      },
    },
  ];
}

/**
 * The switches a page's view bar shows, with the contract's labels: Language
 * when the page has language-dependent content, then each list the page
 * declares in its frontmatter, in the site's order. The first option is the
 * page's default.
 */
function pageSwitches(markdown, lists) {
  const shown = pageViews(markdown, lists);
  return [
    ...(shown.lang ? [{ key: 'lang', label: 'Language', options: VIEW_LANGS.map((id) => ({ id, label: LANG_LABELS[id] })) }] : []),
    ...VIEW_SWITCHES.filter((sw) => shown[sw.key]).map((sw) => ({ key: sw.key, label: sw.bar, options: lists[sw.list].map((id) => ({ id, label: sw.labels[id] })) })),
  ];
}

export function renderDocumentationArticle(entry, raw) {
  const { content, data } = matter(raw);
  let lists;
  let markdown;
  let views;
  try {
    lists = parsePageSwitches(data);
    markdown = prepareViewSource(content, lists);
    views = pageSwitches(markdown, lists);
  } catch (error) {
    throw new Error(`${entry.source}: ${error.message}`, { cause: error });
  }
  const state = { when: null };
  const headings = [];
  const slugger = new GithubSlugger();
  const usedIds = new Set();
  let sourceTitle = '';
  const parser = new Marked({
    gfm: true,
    extensions: viewExtensions(lists, state),
    hooks: { processAllTokens: groupCodeTabs },
    renderer: {
      heading({ text, tokens, depth }) {
        const explicit = text.match(/\s+\{#([\p{L}\p{N}._-]+)\}\s*$/u)?.[1];
        const body = this.parser.parseInline(tokens).replace(/\s*\{#[\p{L}\p{N}._-]+\}\s*$/u, '');
        const bodyNodes = documentationContent(body);
        const visibleText = contentText(bodyNodes, { defaultView: true }).trim();
        let id = explicit ?? slugger.slug(visibleText);
        if (explicit && usedIds.has(id)) throw new Error(`Duplicate documentation heading: ${id}`);
        while (usedIds.has(id)) id = slugger.slug(visibleText);
        usedIds.add(id);
        if (depth === 1 && sourceTitle === '') {
          sourceTitle = visibleText;
          // The article shell supplies its H1; preserve incoming source-title anchors.
          return `<span id="${escapeHtml(id)}"></span>\n`;
        }
        // A heading inside a view block is listed only in that view; one that
        // holds an inline form keeps its nodes, so the contents follow the view.
        headings.push({
          id, text: visibleText, level: depth,
          ...(state.when && { when: state.when }),
          ...(body.includes('docs-view-var') && { content: bodyNodes }),
        });
        return `<h${depth} id="${escapeHtml(id)}">${body}</h${depth}>\n`;
      },
      html({ text }) {
        // Authored HTML and MDX remain visible text; neither can run in the dashboard.
        return escapeHtml(text);
      },
      link({ href, title, tokens }) {
        const label = this.parser.parseInline(tokens);
        const target = rewriteDocumentationLink(href, entry.source);
        if (target === null) return label;
        return `<a href="${escapeHtml(target)}"${title ? ` title="${escapeHtml(title)}"` : ''}${/^https?:/i.test(target) ? ' rel="noreferrer"' : ''}>${label}</a>`;
      },
      image({ href, title, text }) {
        // A site-path image is an asset of the public site, such as a dashboard
        // screenshot. The embedded manual leaves it out: its reader is already in
        // the dashboard, and a self-hosted gateway fetches nothing from that site.
        if (href.trim().startsWith('/')) return '';
        const target = rewriteDocumentationLink(href, entry.source);
        if (target === null) return escapeHtml(text);
        return `<img src="${escapeHtml(target)}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ''}>`;
      },
      code({ text, lang }) {
        const language = (lang ?? '').trim().split(/\s+/)[0] || 'text';
        return `<div class="docs-code-block"><div class="docs-code-header"><span>${escapeHtml(language)}</span><button type="button" data-docs-copy aria-label="Copy code">Copy</button></div><pre data-language="${escapeHtml(language)}"><code>${escapeHtml(text)}</code></pre></div>\n`;
      },
    },
  });
  // A paragraph that held only an omitted image is dropped with it.
  const html = parser.parse(markdown).replace(/<p><\/p>\n?/g, '');
  const nodes = documentationContent(html);
  return {
    slug: entry.slug,
    title: entry.title,
    description: typeof data.description === 'string' ? data.description : entry.description,
    section: entry.section,
    views,
    html,
    content: nodes,
    headings,
    text: contentText(nodes).replace(/\s+/g, ' ').trim(),
  };
}

/** Catch broken offline navigation while building, rather than after packaging. */
export function validateDocumentationLinks(articles) {
  const bySlug = new Map(articles.map((article) => [article.slug, article]));
  const ids = new Map();
  function visit(nodes, callback) {
    for (const node of nodes) {
      if ('text' in node) continue;
      callback(node);
      visit(node.children, callback);
    }
  }
  for (const article of articles) {
    const articleIds = new Set();
    visit(article.content, (node) => { if (node.attributes.id) articleIds.add(node.attributes.id); });
    ids.set(article.slug, articleIds);
  }
  for (const article of articles) {
    visit(article.content, (node) => {
      const href = node.attributes.href;
      if (!href || (!href.startsWith('/docs/') && !href.startsWith('#'))) return;
      const target = new URL(href, `https://embedded.invalid${docHref(article.slug)}`);
      if (target.pathname === '/docs/' && !target.hash) return;
      const slug = target.pathname.match(/^\/docs\/([^/]+)\/$/)?.[1];
      if (!slug || !bySlug.has(slug)) throw new Error(`Broken documentation link in ${article.slug}: ${href}`);
      let anchor;
      try { anchor = decodeURIComponent(target.hash.slice(1)); } catch { throw new Error(`Malformed documentation anchor in ${article.slug}: ${href}`); }
      if (anchor && !ids.get(slug).has(anchor)) throw new Error(`Broken documentation anchor in ${article.slug}: ${href}`);
    });
  }
}

export async function buildDocumentation() {
  const exampleModels = readExampleModels(path.join(REPO_ROOT, 'docs-website'));
  const articles = await Promise.all(DOCUMENTATION_MANIFEST.map(async (entry) => {
    const raw = expandExampleModels(await readFile(path.join(REPO_ROOT, entry.source), 'utf8'), exampleModels, entry.source);
    return renderDocumentationArticle(entry, raw);
  }));
  validateDocumentationLinks(articles);
  const directory = path.join(PACKAGE_DIR, 'frontend/generated');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'documentation.json'), `${JSON.stringify(articles)}\n`);
  const publicDirectory = path.join(PACKAGE_DIR, 'frontend/public');
  await mkdir(publicDirectory, { recursive: true });
  const searchEntries = articles.map(({ slug, title, description, section, text }) => ({ slug, title, description, section, text }));
  await writeFile(path.join(publicDirectory, 'docs-search.json'), `${JSON.stringify(searchEntries)}\n`);
  console.log(`Built ${articles.length} embedded documentation articles.`);
  return articles;
}

if (isInvokedAsMain(import.meta.url)) {
  await buildDocumentation();
}
