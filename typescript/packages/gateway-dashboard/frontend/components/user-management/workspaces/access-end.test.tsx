// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AccessEndsChoice } from '../../../../src/user-management/workspaces.js';
import { AccessEndsFieldset } from './access-end.js';

describe('when their access ends', () => {
  const fieldset = (ends: AccessEndsChoice) => renderToStaticMarkup(<AccessEndsFieldset ends={ends} onEnds={() => undefined} date="2026-11-01" onDate={() => undefined} />);

  it('offers never, a window or a day, and asks for the day only when that is the choice', () => {
    assert.deepEqual([...fieldset('never').matchAll(/<label class="choice">.*?\/>([^<]+)<\/label>/g)].map((match) => match[1]), ['Never', 'In 7 days', 'In 30 days', 'On a date']);
    assert.match(fieldset('date'), /type="date" aria-label="Access ends on" value="2026-11-01"/);
    for (const ends of ['never', '7d', '30d'] as const) assert.equal(fieldset(ends).includes('type="date"'), false, ends);
  });

  it('says keys cannot outlive an end, and nothing of the kind when there is none', () => {
    const hint = "Their keys here can&#x27;t outlive it";
    for (const ends of ['7d', '30d', 'date'] as const) assert.ok(fieldset(ends).includes(hint), ends);
    assert.equal(fieldset('never').includes(hint), false);
  });

});
