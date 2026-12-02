import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  DOCUMENTATION_MANIFEST,
  docHref,
  searchDocumentation,
  type DocumentationArticle,
} from './documentation.js';

function article(slug: 'quickstart' | 'provider-credentials', title: string, text: string): DocumentationArticle {
  return { slug, title, description: '', section: 'Get started with the gateway', views: [], html: '', content: [], headings: [], text };
}

test('documentation navigation uses stable local routes and encoded heading anchors', () => {
  assert.equal(docHref('quickstart'), '/docs/quickstart/');
  assert.equal(docHref('recover-access', '#a-password-pepper-is-missing-or-wrong'), '/docs/recover-access/#a-password-pepper-is-missing-or-wrong');
  assert.equal(docHref('provider-credentials', 'key custody'), '/docs/provider-credentials/#key%20custody');
  assert.equal(new Set(DOCUMENTATION_MANIFEST.map(({ slug }) => slug)).size, DOCUMENTATION_MANIFEST.length);
});

test('the pages written in views are bundled under the gateway sections', () => {
  const sections = Object.fromEntries(DOCUMENTATION_MANIFEST.map(({ slug, section }) => [slug, section]));
  assert.equal(sections['quickstart'], 'Get started with the gateway');
  assert.equal(sections['connect-your-app'], 'Call the gateway');
  assert.equal(sections['budgets'], 'Access and spend');
  assert.deepEqual([...new Set(Object.values(sections))], [
    'Get started with the gateway', 'Call the gateway', 'Access and spend', 'Models and providers', 'Observe', 'Deploy and operate',
  ], 'the manual has no reference section');
});


test('search ranks titles above body matches and preserves navigation order for ties', () => {
  const bodyMatch = article('quickstart', 'Gateway quickstart', 'How to add provider credentials.');
  const titleMatch = article('provider-credentials', 'Provider credentials', 'Connect a provider.');
  assert.deepEqual(searchDocumentation([bodyMatch, titleMatch], 'credentials'), [titleMatch, bodyMatch]);
  assert.deepEqual(searchDocumentation([bodyMatch, titleMatch], 'provider'), [titleMatch, bodyMatch]);
  const equalMatch = { ...titleMatch, text: 'How to seal a key.' };
  assert.deepEqual(searchDocumentation([bodyMatch, equalMatch], 'how'), [bodyMatch, equalMatch]);
  assert.deepEqual(searchDocumentation([bodyMatch, titleMatch], '   '), [bodyMatch, titleMatch]);
});
