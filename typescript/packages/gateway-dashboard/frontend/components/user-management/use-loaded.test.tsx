import assert from 'node:assert/strict';
import { createElement, useState } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'vitest';
import { usePages, type Pages } from './use-loaded.js';

interface Step {
  readonly filter: string;
  readonly click?: (pages: Pages) => void;
}

/** Every render, not only the last: each may send its request. */
function rendered(steps: readonly Step[]): readonly (readonly [string, string | null])[] {
  const seen: (readonly [string, string | null])[] = [];
  function List() {
    const [at, setAt] = useState(0);
    const { filter, click } = steps[at]!;
    const pages = usePages(filter);
    seen.push([filter, pages.cursor ?? null]);
    if (at + 1 < steps.length) {
      click?.(pages);
      setAt(at + 1);
    }
    return null;
  }
  renderToStaticMarkup(createElement(List));
  return seen;
}

const landed = (pages: Pages, next: string | null) => ({ value: { next }, valueKey: pages.key, error: '' });
const next = (cursor: string) => (pages: Pages) => pages.paging(landed(pages, cursor)).onNext();
const previous = (pages: Pages) => pages.paging(landed(pages, null)).onPrevious();

describe('the pages of a filtered list', () => {
  it('never renders new filters with the cursor of a page opened under the old ones', () => {
    const seen = rendered([{ filter: 'active', click: next('active-2') }, { filter: 'active', click: next('active-3') }, { filter: 'active' }, { filter: 'disabled' }]);
    assert.deepEqual(seen.filter(([filter]) => filter === 'active').map(([, cursor]) => cursor), [null, 'active-2', 'active-3']);
    const disabled = seen.filter(([filter]) => filter === 'disabled').map(([, cursor]) => cursor);
    assert.notEqual(disabled.length, 0);
    assert.ok(disabled.every((cursor) => cursor === null), JSON.stringify(disabled));
  });

  it('starts over when the first filters come back, rather than on the page they were left on', () => {
    const seen = rendered([{ filter: 'active', click: next('active-2') }, { filter: 'active' }, { filter: 'disabled' }, { filter: 'active' }]);
    assert.deepEqual(seen.at(-1), ['active', null]);
  });

  it('steps back a page at a time', () => {
    const seen = rendered([{ filter: 'active', click: next('active-2') }, { filter: 'active', click: next('active-3') }, { filter: 'active', click: previous }, { filter: 'active', click: previous }, { filter: 'active' }]);
    assert.deepEqual(seen.map(([, cursor]) => cursor), [null, 'active-2', 'active-3', 'active-2', null]);
  });

  it('shows no rows and no Next from other filters, while these are read or once that failed', () => {
    const shown: unknown[] = [];
    let active: ReturnType<typeof landed>;
    rendered([
      { filter: 'active', click: (pages) => { active = landed(pages, 'active-2'); shown.push([pages.listed(active), pages.paging(active).hasNext]); } },
      { filter: 'disabled', click: (pages) => { for (const error of ['', 'refused']) shown.push([pages.listed({ ...active, error }), pages.paging({ ...active, error }).hasNext]); } },
      { filter: 'disabled' },
    ]);
    assert.deepEqual(shown, [[{ next: 'active-2' }, true], [null, false], [null, false]]);
  });

  it('shows no rows read under filters whose text merely begins with these', () => {
    const shown: unknown[] = [];
    let longer: ReturnType<typeof landed>;
    rendered([{ filter: 'a\nb', click: (pages) => { longer = landed(pages, null); } }, { filter: 'a', click: (pages) => shown.push(pages.listed(longer)) }, { filter: 'a' }]);
    assert.deepEqual(shown, [null]);
  });

  it('keeps the page left on screen, and Next in its place but idle, until the page asked for lands', () => {
    const seen: unknown[] = [];
    let first: ReturnType<typeof landed>;
    const cursors = rendered([
      { filter: 'active', click: (pages) => { first = landed(pages, 'active-2'); pages.paging(first).onNext(); } },
      { filter: 'active', click: (pages) => { seen.push(pages.listed(first), pages.paging(first).hasNext, pages.paging({ ...first, error: 'refused' }).hasNext); pages.paging(first).onNext(); } },
      { filter: 'active' },
    ]);
    assert.deepEqual(seen, [{ next: 'active-2' }, true, false]);
    assert.deepEqual(cursors.map(([, cursor]) => cursor), [null, 'active-2', 'active-2']);
  });
});
