/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PageHead, Tabs } from './common.js';

test('shared tabs keep optional panel relationships and a single keyboard entry point', () => {
  for (const id of [undefined, 'response-views']) {
    const html = renderToStaticMarkup(<Tabs {...(id ? { id } : {})} values={['One', 'Two', 'Three']} active="Two" onChange={() => {}} />);
    assert.equal((html.match(/tabindex="0"/g) ?? []).length, 1);
    assert.equal((html.match(/tabindex="-1"/g) ?? []).length, 2);
    assert.equal((html.match(/aria-selected="true"/g) ?? []).length, 1);
    if (id) assert.match(html, /id="response-views-1-tab" aria-controls="response-views-1-panel"/);
    else assert.doesNotMatch(html, /aria-controls/);
  }
});

test('a page head has no workspace chip on a gateway without workspaces', () => {
  const plain = renderToStaticMarkup(<PageHead title="Fixture page" workspaceContext="shared">Fixture intro.</PageHead>);
  assert.match(plain, /<div><h2>Fixture page<\/h2><p /);
  assert.doesNotMatch(plain, /chip/);
});
