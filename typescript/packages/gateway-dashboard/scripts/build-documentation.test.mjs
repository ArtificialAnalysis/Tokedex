import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'vitest';
import matter from 'gray-matter';
import { DOCUMENTATION_MANIFEST } from '../dist/documentation.js';
import { NAV } from '../../../../docs-website/src/lib/nav-data.mjs';
import { isPublishedMarkdown } from '../../../../docs-website/src/lib/publication.mjs';
import { buildDocumentation, documentationContent, renderDocumentationArticle, rewriteDocumentationLink, validateDocumentationLinks } from './build-documentation.mjs';

const entry = {
  slug: 'quickstart',
  title: 'Gateway quickstart',
  description: 'Start the gateway and make a request.',
  section: 'Get started with the gateway',
  source: 'docs-website/content/gateway/quickstart.md',
};

test('embedded manual links and repository references resolve from their original source', () => {
  assert.equal(rewriteDocumentationLink('/gateway/provider-credentials#save-a-key', entry.source), '/docs/provider-credentials/#save-a-key');
  assert.equal(rewriteDocumentationLink('/gateway/budget-alerts', entry.source), '/docs/budget-alerts/');
  assert.equal(rewriteDocumentationLink('./provider-credentials.md#save-a-key', entry.source), '/docs/provider-credentials/#save-a-key');
  assert.equal(rewriteDocumentationLink('https://github.com/ArtificialAnalysis/tokedex/blob/main/docs-website/content/gateway/deploy.md#redis-requirements', entry.source), '/docs/deploy/#redis-requirements');
  assert.equal(rewriteDocumentationLink('../../docs-website/content/gateway/api-keys.md#give-a-script-an-admin-key', 'docs/user-management/README.md'), '/docs/api-keys/#give-a-script-an-admin-key');
  assert.equal(rewriteDocumentationLink('./api-keys.md#create-a-key', entry.source), '/docs/api-keys/#create-a-key');
  assert.equal(rewriteDocumentationLink('/workspaces/', entry.source), '/workspaces/');
  assert.equal(rewriteDocumentationLink('#local-heading', entry.source), '#local-heading');
});

test('unbundled documents link to their external documentation or repository destination', () => {
  assert.equal(rewriteDocumentationLink('/gateway#start-here', entry.source), 'https://tokedex.artificialanalysis.ai/gateway#start-here');
  assert.equal(rewriteDocumentationLink('../../../docs/user-management/README.md#5-single-sign-on', entry.source), 'https://github.com/ArtificialAnalysis/tokedex/blob/main/docs/user-management/README.md#5-single-sign-on');
  assert.equal(rewriteDocumentationLink('../README.md', 'docs/self-host.md'), 'https://github.com/ArtificialAnalysis/tokedex/blob/main/README.md');
  assert.equal(rewriteDocumentationLink('https://tokedex.artificialanalysis.ai/gateway/models', entry.source), '/docs/models/');
  assert.equal(rewriteDocumentationLink('/sdk/quickstart', entry.source), 'https://tokedex.artificialanalysis.ai/sdk/quickstart');
  assert.equal(rewriteDocumentationLink('https://tokedex.artificialanalysis.ai/providers', entry.source), 'https://tokedex.artificialanalysis.ai/providers');
});

test('article rendering preserves prose, tables, code, unique heading anchors and search text', () => {
  const article = renderDocumentationArticle(entry, `---\ntitle: Gateway setup\ndescription: The setup guide.\n---\n# Start here\n\n## Save the \`provider\` key\n\nKeep the password pepper.\n\n| Setting | Value |\n| --- | --- |\n| Port | 4000 |\n\n\`\`\`bash\ncurl '<gateway>/v1/models'\n\`\`\`\n\n## Again\n\n## Again\n\n## Named anchor {#exact-anchor}\n\n### Rate limit {#Provider.RateLimit}\n`);
  assert.equal(article.title, entry.title);
  assert.doesNotMatch(article.text, /Gateway setup|Start here/);
  assert.equal(article.description, 'The setup guide.');
  assert.deepEqual(article.headings.map(({ id }) => id), ['save-the-provider-key', 'again', 'again-1', 'exact-anchor', 'Provider.RateLimit']);
  assert.doesNotMatch(article.html, /<h1/);
  assert.match(article.html, /id="start-here"/);
  assert.match(article.html, /<table>/);
  assert.match(article.html, /class="docs-code-block"/);
  assert.match(article.html, /data-docs-copy/);
  assert.match(article.html, /data-language="bash"/);
  assert.match(article.html, /&lt;gateway&gt;/);
  assert.match(article.text, /password pepper/);
  assert.match(article.text, /Setting.*Value.*Port.*4000/);
  assert.match(article.text, /curl '<gateway>\/v1\/models'/);
  assert.doesNotMatch(article.text, /bashCopy/);
  assert.ok(article.content.some((node) => node.tag === 'table'));
});

const viewPage = [
  '---',
  'title: Views',
  'description: A page in views.',
  'clients: [curl, openai]',
  'interfaces: [dashboard, http]',
  '---',
  '# Views',
  '',
  'Call it with [[client-name]] through the [[interface dashboard=Budgets page | http=`PUT /control/v1/policy`]].',
  '',
  'Set [[maxSteps|max_steps]] once.',
  '',
  '## Send a request',
  '',
  ':::when client=curl',
  '',
  'Only curl readers see this paragraph.',
  '',
  '```bash',
  'curl "$TOKEDEX_URL/v1/models"',
  '```',
  '',
  ':::',
  '',
  ':::when client=openai lang=py,rust',
  '',
  '### Python and Rust only',
  '',
  'Bring the SDK.',
  '',
  ':::',
  '',
  '```ts tab=sdk',
  "const value = 'typescript';",
  '```',
  '',
  '```python tab=sdk',
  'value = "python"',
  '```',
  '',
  '```bash tab=alone',
  'echo lone',
  '```',
  '',
  '| Setting | Value |',
  '| --- | --- |',
  '| Base URL | [[client curl=followed by \\| openai=`without`]] `/v1` |',
  '',
  '## Use [[client-name]] here',
  '',
].join('\n');

test('a page in views carries its switches, every view and its code tabs as a finite element tree', () => {
  const article = renderDocumentationArticle(entry, viewPage);
  assert.deepEqual(article.views, [
    { key: 'lang', label: 'Language', options: [{ id: 'ts', label: 'TypeScript' }, { id: 'py', label: 'Python' }, { id: 'rust', label: 'Rust' }] },
    { key: 'client', label: 'Client', options: [{ id: 'curl', label: 'curl' }, { id: 'openai', label: 'OpenAI SDK' }] },
    { key: 'interface', label: 'Using', options: [{ id: 'dashboard', label: 'Dashboard' }, { id: 'http', label: 'HTTP API' }] },
  ]);
  assert.match(article.html, /<span class="docs-view-var" data-view="client"><span data-view-ids="curl">curl<\/span><span data-view-ids="openai">OpenAI SDK<\/span><\/span>/);
  assert.match(article.html, /<span data-view-ids="dashboard">Budgets page<\/span><code data-view-ids="http">PUT \/control\/v1\/policy<\/code>/);
  assert.match(article.html, /<span class="docs-view-var" data-view="lang"><code data-view-ids="ts">maxSteps<\/code><code data-view-ids="py rust">max_steps<\/code><\/span>/);
  assert.match(article.html, /<div class="docs-view-when" data-when-client="curl">\n<p>Only curl readers/);
  assert.match(article.html, /<div class="docs-view-when" data-when-lang="py rust" data-when-client="openai">/);
  assert.match(article.html, /<td>The gateway's address|<td>Base URL<\/td>\n<td><span class="docs-view-var" data-view="client"><span data-view-ids="curl">followed by<\/span><code data-view-ids="openai">without<\/code><\/span> <code>\/v1<\/code><\/td>/);
  const tabs = article.content.find((node) => node.attributes?.class === 'docs-code-tabs');
  assert.deepEqual(tabs.children.filter((node) => node.tag).map((node) => [node.attributes['data-tab-lang'], node.attributes['data-tab-label']]), [['ts', 'TypeScript'], ['py', 'Python']]);
  assert.equal(article.content.filter((node) => node.attributes?.class === 'docs-code-tabs').length, 1, 'a lone tab fence stays a plain block');
  assert.doesNotMatch(article.html, /:::when|\[\[|tab=/);
  // Search covers every view's words; headings are ided and listed by the default view.
  for (const words of ['Only curl readers', 'Bring the SDK', 'curl OpenAI SDK', 'Budgets page PUT /control/v1/policy', 'maxSteps max_steps', "const value = 'typescript'", 'value = "python"']) {
    assert.ok(article.text.includes(words), words);
  }
  assert.deepEqual(article.headings.map(({ id, text, level, when }) => ({ id, text, level, when })), [
    { id: 'send-a-request', text: 'Send a request', level: 2, when: undefined },
    { id: 'python-and-rust-only', text: 'Python and Rust only', level: 3, when: { lang: ['py', 'rust'], client: ['openai'] } },
    { id: 'use-curl-here', text: 'Use curl here', level: 2, when: undefined },
  ]);
  assert.ok(article.headings[2].content.some((node) => node.attributes?.class === 'docs-view-var'), 'a heading with a form keeps its views for the contents');
  assert.equal(article.headings[0].content, undefined);
});

test('a page without view markup has no switches and renders as before', () => {
  const article = renderDocumentationArticle(entry, '# Plain\n\n```ts tab=only\nconst a = 1;\n```\n\nText with [brackets] and [[not a form]].\n');
  assert.deepEqual(article.views, []);
  assert.doesNotMatch(article.html, /docs-view|docs-code-tabs/);
  assert.match(article.text, /\[\[not a form\]\]/);
});

test('view markup the shared parser refuses fails the build with the page that holds it', () => {
  assert.throws(() => renderDocumentationArticle(entry, '# Bad\n\n:::when client=curl\n\nText.\n\n:::\n'), /docs-website\/content\/gateway\/quickstart\.md: \[views\] .*no "clients" list/);
  assert.throws(() => renderDocumentationArticle(entry, '---\nclients: [curl]\n---\n# Bad\n\n:::when client=curl\n\nNever closed.\n'), /never closed/);
  assert.throws(() => renderDocumentationArticle(entry, '---\nclients: [curl, openai]\n---\n# Bad\n\nUse [[client curl=a]].\n'), /no value for openai/);
  assert.throws(() => renderDocumentationArticle(entry, '---\nplatforms: [docker, cloud]\n---\n# Bad\n'), /unknown platform "cloud"/);
});

test('every bundled article in views shows the switches its frontmatter lists and leaves no view markup unread', async () => {
  const articles = await buildDocumentation();
  const withViews = [];
  for (const article of articles) {
    const manifest = DOCUMENTATION_MANIFEST.find(({ slug }) => slug === article.slug);
    const { data } = matter(await readFile(new URL(`../../../../${manifest.source}`, import.meta.url), 'utf8'));
    const declared = Object.entries({ apis: 'api', clients: 'client', interfaces: 'interface', platforms: 'platform' }).filter(([list]) => data[list]);
    for (const [list, key] of declared) {
      assert.deepEqual(article.views.find((view) => view.key === key)?.options.map(({ id }) => id), data[list], `${article.slug} ${list}`);
    }
    if (article.views.length) withViews.push(article.slug);
    const prose = article.html.replace(/<pre[^>]*>[\s\S]*?<\/pre>/g, '').replace(/<code[^>]*>[\s\S]*?<\/code>/g, '');
    assert.doesNotMatch(prose, /:::when|\[\[[^\]]*\]\]/, `${article.slug} has no unread view markup`);
  }
  for (const slug of ['quickstart', 'connect-your-app', 'budgets']) assert.ok(withViews.includes(slug), slug);
});

test('shared website articles use the same titles in navigation and the embedded manual', async () => {
  const publicPages = new Map(NAV.flatMap((section) => section.items).map((item) => [item.href, item.title]));
  for (const article of DOCUMENTATION_MANIFEST.filter(({ source }) => source.startsWith('docs-website/content/'))) {
    const raw = await readFile(new URL(`../../../../${article.source}`, import.meta.url), 'utf8');
    const { data } = matter(raw);
    const route = `/${article.source.slice('docs-website/content/'.length).replace(/\.md$/, '')}`;
    assert.equal(data.title, article.title, `frontmatter for ${article.slug}`);
    assert.equal(publicPages.get(route), article.title, `public navigation for ${article.slug}`);
  }
});

test('authored HTML and MDX stay visible as text', () => {
  const article = renderDocumentationArticle(entry, '# Safety\n\n<script>alert(1)</script>\n\n<Callout>Keep this visible</Callout>\n\n[Unsafe](javascript:alert%281%29)\n');
  assert.doesNotMatch(article.html, /<script|<Callout|href="javascript:/);
  assert.match(article.text, /<Callout>Keep this visible<\/Callout>/);
  assert.equal(rewriteDocumentationLink('data:text/html,hello', entry.source), null);
  assert.equal(rewriteDocumentationLink('javascript:alert(1)', entry.source), null);
});

test('website screenshots are left out of the embedded manual', () => {
  const article = renderDocumentationArticle(entry, '# Keys\n\nOpen **API keys**.\n\n![The API keys page](/images/dashboard/api-keys.png)\n\nThen create one.\n\n![Diagram](https://example.com/diagram.png)');
  assert.doesNotMatch(article.html, /api-keys\.png|<p><\/p>/);
  assert.doesNotMatch(article.text, /The API keys page/);
  assert.match(article.html, /<img src="https:\/\/example\.com\/diagram\.png" alt="Diagram">/);
  assert.match(article.text, /Open API keys\. Then create one\./);
});

test('element conversion rejects elements and attributes outside the finite rendering contract', () => {
  assert.throws(() => documentationContent('<script>alert(1)</script>'), /Unsupported documentation element/);
  assert.throws(() => documentationContent('<p onclick="alert(1)">Hello</p>'), /Unsupported documentation attribute/);
  assert.throws(() => documentationContent('<p style="color:red">Hello</p>'), /Unsupported documentation attribute/);
  assert.throws(() => documentationContent('<a href="javascript:alert(1)">Hello</a>'), /Unsupported documentation URL/);
});

test('offline link validation checks article destinations and heading anchors', () => {
  const first = renderDocumentationArticle(entry, '# Gateway quickstart\n\n[Credentials](/gateway/provider-credentials#save-it)\n\n[Top](#gateway-quickstart)');
  const credentials = renderDocumentationArticle({ ...entry, slug: 'provider-credentials' }, '# Provider credentials\n\n## Save it');
  assert.doesNotThrow(() => validateDocumentationLinks([first, credentials]));
  assert.throws(() => validateDocumentationLinks([first]), /Broken documentation link/);
  const missingAnchor = renderDocumentationArticle(entry, '# Gateway quickstart\n\n[Credentials](/gateway/provider-credentials#missing)');
  assert.throws(() => validateDocumentationLinks([missingAnchor, credentials]), /Broken documentation anchor/);
});

test('the generated lazy search index contains full text without article rendering data', async () => {
  const articles = await buildDocumentation();
  const searchEntries = JSON.parse(await readFile(new URL('../frontend/public/docs-search.json', import.meta.url), 'utf8'));
  assert.equal(searchEntries.length, articles.length);
  for (const [index, searchEntry] of searchEntries.entries()) {
    assert.deepEqual(Object.keys(searchEntry).sort(), ['description', 'section', 'slug', 'text', 'title']);
    assert.equal(searchEntry.text, articles[index].text);
    assert.equal(searchEntry.slug, articles[index].slug);
  }
  const apiKeys = searchEntries.find(({ slug }) => slug === 'api-keys');
  assert.equal(apiKeys?.section, 'Access and spend');
  assert.match(apiKeys.text, /\$TOKEDEX_URL\/control\/v1\/inference-keys/);
});

test('every dashboard link into the manual names a bundled article and an existing heading', async () => {
  const roots = ['../frontend/components/', '../frontend/pages/', '../src/'].map((root) => new URL(root, import.meta.url));
  const articles = await buildDocumentation();
  const targets = new Set();
  const add = (slug, anchor) => targets.add(`/docs/${slug}/${anchor ? `#${anchor}` : ''}`);
  for (const root of roots) {
    for (const file of (await readdir(root, { recursive: true })).filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))) {
      const source = await readFile(new URL(file, root), 'utf8');
      for (const match of source.matchAll(/<DocumentationLink\s+slug=(?:"([^"]+)"|\{([^}]+)\})(?:\s+anchor="([^"]+)")?/g)) {
        // A slug chosen by an expression: every quoted alternative after ? or :.
        const slugs = match[1] ? [match[1]] : [...match[2].matchAll(/[?:]\s*\(?'([a-z-]+)'/g)].map((alternative) => alternative[1]);
        for (const slug of slugs) add(slug, match[3]);
      }
      for (const match of source.matchAll(/docs: \{ slug: '([^']+)'(?:, anchor: '([^']+)')? \}/g)) add(match[1], match[2]);
    }
  }
  for (const target of ['/docs/model-access-and-limits/', '/docs/models/', '/docs/recover-access/#the-master-key-is-lost-or-mismatched', '/docs/router/#built-in-routers']) {
    assert.ok(targets.has(target), `found ${target}`);
  }
  // Checked as the links of an extra article, so no bundled article is set aside.
  const links = renderDocumentationArticle({ ...entry, slug: 'contextual-help' }, [...targets].map((target) => `[Help](${target})`).join('\n\n'));
  assert.doesNotThrow(() => validateDocumentationLinks([...articles, links]));
});

test('no bundled article links to a docs-site page the site does not publish', async () => {
  const content = new URL('../../../../docs-website/content/', import.meta.url);
  const pages = new Set((await readdir(content, { recursive: true })).filter((name) => name.endsWith('.md')).map((name) => name.replaceAll('\\', '/')));
  const broken = [];
  const visit = (slug, nodes) => {
    for (const node of nodes) {
      if ('text' in node) continue;
      const href = node.attributes.href;
      if (href?.startsWith('https://tokedex.artificialanalysis.ai/')) {
        const route = new URL(href).pathname.replace(/^\/|\/$/g, '');
        const page = [`${route}.md`, `${route}/index.md`].find((candidate) => pages.has(candidate));
        if (page && !isPublishedMarkdown(page)) broken.push(`${slug}: ${href}`);
      }
      visit(slug, node.children);
    }
  };
  for (const article of await buildDocumentation()) visit(article.slug, article.content);
  assert.deepEqual(broken, []);
});
