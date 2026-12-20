import Head from 'next/head';
import Link from 'next/link';
import { useRouter } from 'next/router';
import { Fragment, createElement, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import {
  DOCUMENTATION_MANIFEST,
  PUBLIC_DOCUMENTATION_URL,
  docHref,
  searchDocumentation,
  type DocumentationArticle,
  type DocumentationHeading,
  type DocumentationNode,
  type DocumentationSearchEntry,
  type DocumentationSection,
  type DocumentationViewConditions,
  type DocumentationViewSwitch,
} from '../../src/documentation.js';
import { ThemeControl, useThemePreference } from './frame.js';
import { HighlightedCode } from './highlighted-code.js';
import { copyText } from './user-management/copy-button.js';

const SECTIONS = [...new Set(DOCUMENTATION_MANIFEST.map((entry) => entry.section))];
const SECTION_DESCRIPTIONS: Record<DocumentationSection, string> = {
  'Get started with the gateway': 'Start the gateway and send your first request.',
  'Call the gateway': 'Send your application\'s and coding agents\' requests through the gateway.',
  'Access and spend': 'Decide who can call which models and how much they can spend.',
  'Models and providers': 'Connect providers, create routers, serve your own models, and set prices.',
  'Observe': 'Find a request, choose what the gateway records, and export traces.',
  'Deploy and operate': 'Deploy, secure, back up, upgrade, and recover the gateway.',
};

const PATHS: Record<string, string> = {
  search: 'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  arrow: 'M5 12h14 M13 6l6 6-6 6',
  back: 'M19 12H5 M11 6l-6 6 6 6',
  book: 'M12 5c-3-2-6-2-10-1v15c4-1 7-1 10 1 3-2 6-2 10-1V4c-4-1-7-1-10 1z M12 5v15',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  close: 'M6 6l12 12 M6 18L18 6',
  chevron: 'M9 5l7 7-7 7',
  external: 'M14 3h7v7 M21 3l-10 10 M10 3H3v18h18v-7',
};

function DocsIcon({ name }: { name: string }) {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={PATHS[name]} /></svg>;
}

export function Documentation({ article }: {
  article?: DocumentationArticle;
}) {
  const theme = useThemePreference();
  const [searchOpen, setSearchOpen] = useState(false);
  const [navigationOpen, setNavigationOpen] = useState(false);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const router = useRouter();
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && navigationOpen) { setNavigationOpen(false); menuTrigger.current?.focus(); }
      const target = event.target;
      const typing = target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
      if (((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') || (!typing && event.key === '/')) {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [navigationOpen]);
  useEffect(() => { setNavigationOpen(false); setSearchOpen(false); }, [router.asPath]);
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 801px)');
    const close = () => { if (wide.matches) setNavigationOpen(false); };
    wide.addEventListener('change', close);
    return () => wide.removeEventListener('change', close);
  }, []);

  return (
    <div className={`docs-shell theme-${theme.theme}`}>
      <Head>
        <title>{`${article?.title ?? 'Documentation'} · Tokedex | Artificial Analysis`}</title>
        <meta name="description" content={article?.description ?? 'Set up the gateway, connect clients, and manage access, routing, and operations.'} />
      </Head>
      <a className="docs-skip" href="#docs-main">Skip to content</a>
      <header className="docs-header">
        <Link prefetch={false} href="/docs/" className="docs-brand" aria-label="Tokedex documentation home">
          <svg className="docs-brand-mark" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M14 16h2v-4h-4v4z M8 0L4 4H0v4h6l4-4h2V0z M8 8l-4 4H0v4h6l4-4h2V8z M16 8V4h-4v4z" /></svg>
          <span>Tokedex</span><span className="docs-brand-divider">/</span><span className="docs-brand-label">Docs</span>
        </Link>
        <div className="docs-header-actions">
          <button type="button" className="docs-search-trigger" onClick={() => setSearchOpen(true)} aria-label="Search documentation"><DocsIcon name="search" /><span>Search documentation</span><kbd>/</kbd></button>
          <a className="docs-back" href="/"><DocsIcon name="back" /><span>Back to gateway</span></a>
          <ThemeControl theme={theme} buttonClassName="docs-icon-button" />
          <button ref={menuTrigger} type="button" className="docs-icon-button docs-menu-button" aria-label="Browse documentation" aria-controls="docs-navigation" aria-expanded={navigationOpen} onClick={() => setNavigationOpen(!navigationOpen)}><DocsIcon name={navigationOpen ? 'close' : 'menu'} /></button>
        </div>
      </header>
      <div className="docs-layout">
        <aside className={`docs-sidebar ${navigationOpen ? 'is-open' : ''}`} id="docs-navigation">
          <nav aria-label="Documentation">
            <Link prefetch={false} href="/docs/" className={`docs-overview ${article ? '' : 'is-active'}`} aria-current={article ? undefined : 'page'}><DocsIcon name="book" />Documentation home</Link>
            {SECTIONS.map((section, index) => <NavigationCategory key={section} section={section} article={article} initiallyOpen={index === 0 && article === undefined} />)}
          </nav>
          <div className="docs-sidebar-resources">
            <a className="docs-public-link" href={PUBLIC_DOCUMENTATION_URL} target="_blank" rel="noopener noreferrer" title="Public documentation (opens in a new tab)">Public documentation<DocsIcon name="external" /></a>
            <a className="docs-mobile-back" href="/"><DocsIcon name="back" />Back to gateway</a>
            <div className="docs-sidebar-note"><p>Self-hosted TypeScript gateway</p></div>
          </div>
        </aside>
        <main id="docs-main" className={`docs-main ${article ? 'docs-main-article' : ''}`} tabIndex={-1} inert={navigationOpen}>
          {article ? <Article key={article.slug} article={article} /> : <DocumentationHome />}
          <footer className="docs-footer"><span>Tokedex documentation</span><a href="/">Return to your gateway <span aria-hidden="true">↗</span></a></footer>
        </main>
      </div>
      <DocumentationSearch open={searchOpen} onClose={() => setSearchOpen(false)} />
    </div>
  );
}

function NavigationCategory({ section, article, initiallyOpen }: {
  section: DocumentationSection;
  article?: DocumentationArticle;
  initiallyOpen: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen || article?.section === section);
  useEffect(() => { if (article?.section === section) setOpen(true); }, [article?.slug, article?.section, section]);
  return <details className="docs-nav-group" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary><span>{section}</span><DocsIcon name="chevron" /></summary>
    {DOCUMENTATION_MANIFEST.filter((entry) => entry.section === section).map((entry) => <Link prefetch={false} key={entry.slug} href={docHref(entry.slug)} className={`docs-nav-link ${article?.slug === entry.slug ? 'is-active' : ''}`} aria-current={article?.slug === entry.slug ? 'page' : undefined}>{entry.title}</Link>)}
  </details>;
}

function DocumentationHome() {
  return <div className="docs-home">
    <section className="docs-hero">
      <h1>Gateway documentation</h1>
      <p>Set up the gateway, connect clients, and manage access, routing, and operations.</p>
      <div className="docs-home-actions"><Link prefetch={false} className="docs-primary-link" href={docHref('quickstart')}>Make your first request<DocsIcon name="arrow" /></Link><a href="#docs-directory">Browse documentation</a></div>
    </section>
    <section className="docs-directory" id="docs-directory" aria-labelledby="docs-directory-title" tabIndex={-1}>
      <h2 id="docs-directory-title">Browse documentation</h2>
      <div className="docs-directory-grid">{SECTIONS.map((section) => <section className="docs-category" key={section}>
        <h3>{section}</h3>
        <p>{SECTION_DESCRIPTIONS[section]}</p>
        <ul>{DOCUMENTATION_MANIFEST.filter((entry) => entry.section === section).map((entry) => <li key={entry.slug}><Link prefetch={false} href={docHref(entry.slug)}>{entry.title}<DocsIcon name="arrow" /></Link></li>)}</ul>
      </section>)}</div>
    </section>
    <aside className="docs-help-strip"><div><h2>Troubleshooting</h2><p>Check sign-in, credentials, model access, and failed requests.</p></div><Link prefetch={false} href={docHref('troubleshooting')}>Troubleshooting<DocsIcon name="arrow" /></Link></aside>
  </div>;
}

/**
 * The reader's view choices (Language, API, Client, Using, Run with), one
 * localStorage entry per switch so a choice carries across pages and reloads.
 * The static export renders each page's default view; the stored choice
 * applies once the page is running, like the theme.
 */
const VIEW_STORAGE_PREFIX = 'tokedex-docs-view-';
const NO_STORED_VIEWS: Readonly<Record<string, string>> = Object.freeze({});
const viewListeners = new Set<() => void>();
let storedViewCache: Record<string, string> | undefined;

function storedViews(): Record<string, string> {
  if (storedViewCache) return storedViewCache;
  const views: Record<string, string> = {};
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const name = localStorage.key(index);
      const value = name?.startsWith(VIEW_STORAGE_PREFIX) ? localStorage.getItem(name) : null;
      if (name && value) views[name.slice(VIEW_STORAGE_PREFIX.length)] = value;
    }
  } catch {
    /* Private browsing: choices last until the page closes. */
  }
  storedViewCache = views;
  return views;
}

function chooseView(key: string, id: string) {
  storedViewCache = { ...storedViews(), [key]: id };
  try {
    localStorage.setItem(`${VIEW_STORAGE_PREFIX}${key}`, id);
  } catch {
    /* Private browsing. */
  }
  for (const listener of viewListeners) listener();
}

function subscribeViews(listener: () => void) {
  viewListeners.add(listener);
  const storage = (event: StorageEvent) => {
    if (event.key !== null && !event.key.startsWith(VIEW_STORAGE_PREFIX)) return;
    storedViewCache = undefined;
    listener();
  };
  window.addEventListener('storage', storage);
  return () => {
    viewListeners.delete(listener);
    window.removeEventListener('storage', storage);
  };
}

function useStoredViews(): Record<string, string> {
  return useSyncExternalStore(subscribeViews, storedViews, () => NO_STORED_VIEWS);
}

interface ViewState {
  /** The id each of the page's switches shows: the stored choice when the page offers it, otherwise its first. */
  chosen: Record<string, string>;
  /** The stored choices, for code tabs on a page whose bar has no Language switch. */
  stored: Record<string, string>;
}

function viewState(views: DocumentationViewSwitch[], stored: Record<string, string>): ViewState {
  const chosen: Record<string, string> = {};
  for (const view of views) {
    const choice = stored[view.key];
    chosen[view.key] = view.options.some((option) => option.id === choice) ? choice! : view.options[0]!.id;
  }
  return { chosen, stored };
}

function matchesView(conditions: DocumentationViewConditions | undefined, view: ViewState): boolean {
  return Object.entries(conditions ?? {}).every(([key, ids]) => ids.includes(view.chosen[key] ?? ''));
}

function whenConditions(attributes: Record<string, string>): DocumentationViewConditions {
  return Object.fromEntries(Object.entries(attributes).filter(([name]) => name.startsWith('data-when-')).map(([name, value]) => [name.slice('data-when-'.length), value.split(' ')]));
}

function ViewBar({ views, view, onChoose }: { views: DocumentationViewSwitch[]; view: ViewState; onChoose: typeof chooseView }) {
  return <div className="docs-view-bar" role="group" aria-label="Page view">{views.map((sw) => <ViewSwitch key={sw.key} view={sw} chosen={view.chosen[sw.key]!} onChoose={onChoose} />)}</div>;
}

/** A single-choice switch: a radio group with a roving tab stop; arrow keys, Home and End move and select. */
function ViewSwitch({ view, chosen, onChoose }: { view: DocumentationViewSwitch; chosen: string; onChoose: typeof chooseView }) {
  const labelId = useId();
  const group = useRef<HTMLDivElement>(null);
  function keydown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const index = view.options.findIndex((option) => option.id === chosen);
    const last = view.options.length - 1;
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (index >= last ? 0 : index + 1)
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (index <= 0 ? last : index - 1)
        : event.key === 'Home' ? 0 : event.key === 'End' ? last : null;
    if (next === null) return;
    event.preventDefault();
    onChoose(view.key, view.options[next]!.id);
    group.current?.querySelectorAll<HTMLButtonElement>('[role=radio]')[next]?.focus();
  }
  return <div className="docs-view-switch">
    <span className="docs-view-switch-label" id={labelId}>{view.label}</span>
    <div className="docs-view-options" role="radiogroup" aria-labelledby={labelId} ref={group} onKeyDown={keydown}>
      {view.options.map((option) => <button key={option.id} type="button" role="radio" aria-checked={option.id === chosen} tabIndex={option.id === chosen ? 0 : -1} className="docs-view-option" data-view-option={option.id} onClick={() => onChoose(view.key, option.id)}>{option.label}</button>)}
    </div>
  </div>;
}

/** Only the chosen view of a block or an inline form is rendered; the build gives every view as a finite element tree. */
function renderNode(node: DocumentationNode, index: number, view: ViewState): ReactNode {
  if ('text' in node) return node.text;
  const className = node.attributes.class;
  if (node.tag === 'div' && className === 'docs-view-when') {
    return matchesView(whenConditions(node.attributes), view) ? <Fragment key={index}>{node.children.map((child, childIndex) => renderNode(child, childIndex, view))}</Fragment> : null;
  }
  if (node.tag === 'span' && className === 'docs-view-var') {
    const chosen = view.chosen[node.attributes['data-view'] ?? ''] ?? '';
    const piece = node.children.find((child) => !('text' in child) && (child.attributes['data-view-ids'] ?? '').split(' ').includes(chosen)) ?? node.children[0];
    if (!piece || 'text' in piece) return piece ? piece.text : null;
    return piece.tag === 'code' ? <code key={index}>{nodeText(piece)}</code> : <Fragment key={index}>{nodeText(piece)}</Fragment>;
  }
  if (node.tag === 'div' && className === 'docs-code-tabs') return <CodeTabs key={index} node={node} view={view} />;
  if (node.tag === 'div' && className === 'docs-code-block') return <CodeBlock key={index} node={node} />;
  const attributes: Record<string, string | number | boolean> = { key: index };
  for (const [name, value] of Object.entries(node.attributes)) attributes[name === 'class' ? 'className' : name] = ['checked', 'disabled'].includes(name) ? true : value;
  if (/^h[2-6]$/.test(node.tag)) attributes.tabIndex = -1;
  const element = createElement(node.tag, attributes, ...node.children.map((child, childIndex) => renderNode(child, childIndex, view)));
  return node.tag === 'table' ? <div key={index} className="docs-table-wrap" role="region" aria-label="Reference table" tabIndex={0}>{element}</div> : element;
}

type DocumentationElement = Exclude<DocumentationNode, { text: string }>;
const SYNCED_TAB_LANGUAGES = new Set(['ts', 'py', 'rust']);

/**
 * Fences that share a tab group, one tab per language. A TypeScript, Python or
 * Rust tab follows the Language choice and sets it for every page; any other
 * tab switches only this block, as on the public site.
 */
function CodeTabs({ node, view }: { node: DocumentationElement; view: ViewState }) {
  const blocks = node.children.filter((child): child is DocumentationElement => !('text' in child) && child.attributes.class === 'docs-code-block');
  const [local, setLocal] = useState<string | null>(null);
  const tabList = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const language = view.chosen.lang ?? view.stored.lang;
  const languageOf = (block: DocumentationElement) => block.attributes['data-tab-lang'] ?? 'text';
  const active = blocks.find((block) => local !== null && languageOf(block) === local)
    ?? blocks.find((block) => languageOf(block) === language)
    ?? blocks[0];
  if (!active) return null;
  function choose(block: DocumentationElement) {
    const id = languageOf(block);
    if (SYNCED_TAB_LANGUAGES.has(id)) { setLocal(null); chooseView('lang', id); } else setLocal(id);
  }
  function keydown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const index = blocks.indexOf(active!);
    const next = event.key === 'ArrowRight' ? (index + 1) % blocks.length : (index - 1 + blocks.length) % blocks.length;
    choose(blocks[next]!);
    tabList.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
  }
  const tabs = <div className="docs-code-tab-list" role="tablist" aria-label="Code language" ref={tabList} onKeyDown={keydown}>
    {blocks.map((block, index) => {
      const selected = block === active;
      return <button key={`${languageOf(block)}-${index}`} type="button" role="tab" aria-selected={selected} aria-controls={panelId} tabIndex={selected ? 0 : -1} className="docs-code-tab" data-tab-lang={languageOf(block)} onClick={() => choose(block)}>{block.attributes['data-tab-label'] ?? languageOf(block)}</button>;
    })}
  </div>;
  return <CodeBlock key={languageOf(active)} node={active} tabs={tabs} panelId={panelId} />;
}

function nodeText(node: DocumentationNode): string {
  return 'text' in node ? node.text : node.children.map(nodeText).join('');
}

function CodeBlock({ node, tabs, panelId }: { node: DocumentationElement; tabs?: ReactNode; panelId?: string }) {
  const pre = node.children.find((child) => !('text' in child) && child.tag === 'pre');
  const text = pre ? nodeText(pre) : '';
  const language = pre && !('text' in pre) ? pre.attributes['data-language'] ?? 'text' : 'text';
  const [status, setStatus] = useState<'' | 'copied' | 'failed'>('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const code = useRef<HTMLElement>(null);
  const region = useRef<HTMLPreElement>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  async function copy() {
    const copied = await copyText(text);
    setStatus(copied ? 'copied' : 'failed');
    if (timer.current) clearTimeout(timer.current);
    timer.current = copied ? setTimeout(() => setStatus(''), 2500) : null;
  }
  function selectCode() {
    if (!code.current) return;
    region.current?.focus({ preventScroll: true });
    const range = document.createRange();
    range.selectNodeContents(code.current);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return <div className={`docs-code-block ${tabs ? 'is-tabbed' : ''}`}>
    <div className="docs-code-header">{tabs ?? <span>{language}</span>}<button type="button" aria-label="Copy code" onClick={() => void copy()}>{status === 'copied' ? 'Copied' : 'Copy'}</button></div>
    {status && <div className={`docs-copy-feedback ${status === 'failed' ? 'is-error' : ''}`} role="status" aria-live="polite">{status === 'copied' ? 'Code copied to clipboard.' : <><span>Could not copy. Select the code and copy it manually.</span><button type="button" onClick={selectCode}>Select code</button></>}</div>}
    <pre ref={region} id={panelId} role={tabs ? 'tabpanel' : 'region'} aria-label={`${language} code example`} tabIndex={0}><HighlightedCode ref={code} text={text} language={language} /></pre>
  </div>;
}

function ContentsLinks({ headings, activeHeading, onSelect, view }: {
  headings: DocumentationHeading[];
  activeHeading: string;
  onSelect: (id: string) => void;
  view: ViewState;
}) {
  return <nav aria-label="On this page">{headings.filter((heading) => heading.level <= 3 && matchesView(heading.when, view)).map((heading) => <a key={heading.id} href={`#${heading.id}`} className={`${heading.level === 3 ? 'docs-toc-nested' : ''} ${activeHeading === heading.id ? 'is-active' : ''}`} aria-current={activeHeading === heading.id ? 'location' : undefined} onClick={() => onSelect(heading.id)}>{heading.content ? heading.content.map((child, index) => renderNode(child, index, view)) : heading.text}</a>)}</nav>;
}

function Article({ article }: { article: DocumentationArticle }) {
  const index = DOCUMENTATION_MANIFEST.findIndex((entry) => entry.slug === article.slug);
  const previous = DOCUMENTATION_MANIFEST[index - 1];
  const next = DOCUMENTATION_MANIFEST[index + 1];
  const [activeHeading, setActiveHeading] = useState('');
  const stored = useStoredViews();
  const router = useRouter();
  const { platform, ...query } = router.query;
  const linked = typeof platform === 'string' &&
    article.views.some((sw) => sw.key === 'platform' && sw.options.some((option) => option.id === platform));
  const view = viewState(article.views, linked ? { ...stored, platform } : stored);
  useEffect(() => {
    if (linked) document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [linked]);
  function selectView(key: string, id: string) {
    chooseView(key, id);
    if (key === 'platform' && linked) {
      void router.replace({ pathname: router.pathname, query, hash: window.location.hash }, undefined, { shallow: true, scroll: false });
    }
  }
  const viewKey = JSON.stringify(view.chosen);
  const body = useRef<HTMLDivElement>(null);
  const contents = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    setActiveHeading('');
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.filter((entry) => entry.isIntersecting);
      if (visible[0]) setActiveHeading(visible[0].target.id);
    }, { rootMargin: '-90px 0px -65% 0px' });
    body.current?.querySelectorAll('h2, h3').forEach((heading) => observer.observe(heading));
    return () => observer.disconnect();
  }, [article.slug, viewKey]);
  function selectHeading(id: string) {
    if (contents.current) contents.current.open = false;
    document.getElementById(id)?.focus({ preventScroll: true });
  }
  return <>
    <div className="docs-breadcrumb"><Link prefetch={false} href="/docs/">Documentation</Link><span aria-hidden="true">/</span><span>{article.section}</span></div>
    <div className="docs-reading-layout">
      <div className="docs-reading-column">
        <header className="docs-article-header"><span className="docs-eyebrow">{article.section}</span><h1>{article.title}</h1><p>{article.description}</p><div className="docs-article-meta"><DocsIcon name="book" /><span>{Math.max(1, Math.ceil(article.text.split(/\s+/).length / 220))} min read</span><span aria-hidden="true">·</span><span>TypeScript gateway</span></div></header>
        {article.views.length > 0 && <ViewBar views={article.views} view={view} onChoose={selectView} />}
        {article.headings.length > 0 && <details className="docs-mobile-toc" ref={contents}><summary>On this page<DocsIcon name="chevron" /></summary><ContentsLinks headings={article.headings} activeHeading={activeHeading} onSelect={selectHeading} view={view} /></details>}
        <div className="docs-prose" ref={body}>{article.content.map((node, index) => renderNode(node, index, view))}</div>
        <nav className="docs-article-pagination" aria-label="More guides">
          {previous ? <Link prefetch={false} href={docHref(previous.slug)}><span><DocsIcon name="back" />Previous guide</span><strong>{previous.title}</strong></Link> : <span />}
          {next && <Link prefetch={false} href={docHref(next.slug)}><span>Next guide<DocsIcon name="arrow" /></span><strong>{next.title}</strong></Link>}
        </nav>
      </div>
      {article.headings.length > 0 && <aside className="docs-toc"><p>On this page</p><ContentsLinks headings={article.headings} activeHeading={activeHeading} onSelect={selectHeading} view={view} /><Link prefetch={false} className="docs-toc-help" href={docHref('troubleshooting')}>Troubleshooting</Link></aside>}
    </div>
  </>;
}

function searchExcerpt(entry: DocumentationSearchEntry, query: string): string {
  const text = entry.text.replace(/\s+/g, ' ').trim();
  const term = query.trim().toLowerCase().split(/\s+/).find((word) => text.toLowerCase().includes(word));
  if (!term) return entry.description;
  const match = text.toLowerCase().indexOf(term);
  let start = Math.max(0, match - 45);
  if (start > 0) {
    const boundary = text.indexOf(' ', start);
    if (boundary < match) start = boundary + 1;
  }
  let end = Math.min(text.length, start + 160);
  if (end < text.length) {
    const boundary = text.lastIndexOf(' ', end);
    if (boundary >= match + term.length) end = boundary;
  }
  return `${start ? '…' : ''}${text.slice(start, end).trim()}${end < text.length ? '…' : ''}`;
}

let searchIndex: Promise<DocumentationSearchEntry[]> | undefined;
function loadSearchIndex(): Promise<DocumentationSearchEntry[]> {
  searchIndex ??= fetch('/docs-search.json').then(async (response) => {
    if (!response.ok) throw new Error('Search index unavailable');
    return await response.json() as DocumentationSearchEntry[];
  }).catch((error: unknown) => { searchIndex = undefined; throw error; });
  return searchIndex;
}

function DocumentationSearch({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<DocumentationSearchEntry[]>([]);
  const [searchState, setSearchState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);
  const router = useRouter();
  useEffect(() => {
    if (open) { setQuery(''); dialog.current?.showModal(); input.current?.focus(); }
    else dialog.current?.close();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSearchState('loading');
    void loadSearchIndex().then((index) => { if (!cancelled) { setEntries(index); setSearchState('ready'); input.current?.focus(); } }, () => { if (!cancelled) setSearchState('error'); });
    return () => { cancelled = true; };
  }, [open, attempt]);
  const matches = query.trim() ? searchDocumentation(entries, query) : entries.filter((entry) => ['quickstart', 'connect-your-app', 'api-keys', 'troubleshooting'].includes(entry.slug));
  return <dialog className="docs-search-dialog" ref={dialog} onCancel={(event) => { event.preventDefault(); onClose(); }} onClose={(event) => { if (!event.currentTarget.open) onClose(); }} aria-labelledby="docs-search-title" onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="docs-search-panel">
      <form role="search" onSubmit={(event) => { event.preventDefault(); if (matches[0]) { void router.push(docHref(matches[0].slug)); onClose(); } }}>
        <DocsIcon name="search" /><label className="docs-sr-only" htmlFor="docs-search-input" id="docs-search-title">Search documentation</label><input ref={input} id="docs-search-input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search guides, concepts, and commands…" autoComplete="off" /><button type="button" className="docs-icon-button" onClick={onClose} aria-label="Close search"><DocsIcon name="close" /></button>
      </form>
      <div className="docs-search-results"><p className="docs-search-caption" role="status">{searchState === 'loading' ? 'Loading guides…' : searchState === 'error' ? 'Search is unavailable.' : query.trim() ? `${matches.length} ${matches.length === 1 ? 'guide' : 'guides'} found` : 'Suggested articles'}</p>
        {searchState === 'error' && <div className="docs-search-error" role="alert"><p>The search index could not be loaded. Retry or browse the documentation categories.</p><button type="button" onClick={() => setAttempt((value) => value + 1)}>Retry search</button></div>}
        {searchState === 'ready' && matches.map((entry) => <Link prefetch={false} key={entry.slug} href={docHref(entry.slug)} className="docs-search-result" onClick={onClose}><span className="docs-search-result-icon"><DocsIcon name="book" /></span><span><small>{entry.section}</small><strong>{entry.title}</strong><span>{query.trim() ? searchExcerpt(entry, query) : entry.description}</span></span><DocsIcon name="arrow" /></Link>)}
        {searchState === 'ready' && matches.length === 0 && <div className="docs-search-empty"><DocsIcon name="search" /><h2>No guides found</h2><p>Try a broader term, like “keys”, “Docker”, or “budgets”.</p><button type="button" onClick={() => { setQuery(''); input.current?.focus(); }}>Clear search</button></div>}
      </div>
      <div className="docs-search-footer"><span><kbd>tab</kbd> to explore <kbd>enter</kbd> to open</span><span><kbd>esc</kbd> to close</span></div>
    </div>
  </dialog>;
}
