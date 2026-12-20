// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseRelease } from '../../src/user-management/shared.js';
import { ReleaseLine } from './release-line.js';

const revision = `sha256:1a2b3c4d${'0'.repeat(56)}`;
const line = (reply: unknown) => renderToStaticMarkup(<ReleaseLine release={parseRelease(reply)} />);

it('Help names the release and the catalogue the gateway serves, and says when that catalogue is not the release’s', () => {
  const shipped = { object: 'release', version: '0.4.1', environment: 'local', commit: null, catalogue: { revision, releaseRevision: revision, isReleaseCatalogue: true } };
  assert.equal(line(shipped), `<p class="sb-release" title="${revision}">Tokedex 0.4.1 · catalogue 1a2b3c4d</p>`);
  assert.match(line({ ...shipped, catalogue: { ...shipped.catalogue, isReleaseCatalogue: false } }), />Tokedex 0\.4\.1 · catalogue 1a2b3c4d, not this release’s catalogue</);
  assert.match(line({ ...shipped, version: 'source', catalogue: null }), /^<p class="sb-release">Tokedex, built from source<\/p>$/);
});

it('Help says whether a newer release is out, and the page takes only Tokedex’s own release page as its link', () => {
  const shipped = { object: 'release', version: '0.4.1', environment: 'local', commit: null, catalogue: null };
  const url = 'https://github.com/ArtificialAnalysis/Tokedex/releases/tag/v0.5.0';
  const available = { state: 'available', latest: '0.5.0', url, checkedAt: 1, catalogue: 'known' };
  assert.equal(line({ ...shipped, update: available }), '<p class="sb-release">Tokedex 0.4.1 · 0.5.0 available</p>');
  assert.equal(line({ ...shipped, update: { ...available, state: 'current', checkedAt: Date.now() } }), '<p class="sb-release">Tokedex 0.4.1 · up to date</p>');
  for (const checkedAt of [undefined, 1, 'not a time', Number.MAX_SAFE_INTEGER]) {
    assert.doesNotMatch(line({ ...shipped, update: { ...available, state: 'current', checkedAt } }), /up to date/);
  }
  assert.equal(line({ ...shipped, update: { ...available, state: 'off' } }), '<p class="sb-release">Tokedex 0.4.1 · update check off</p>');
  assert.equal(parseRelease({ ...shipped, update: { ...available, url: 'https://example.test/v0.5.0' } }).update.state, 'unknown');
});
