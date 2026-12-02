// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { DisabledEntries } from './disabled-entries.js';

test('dashboard renders every disabled entry as text in its status banner', () => {
  const html = renderToStaticMarkup(
    <DisabledEntries problems={['ModelGroup "team" lost a member', 'address <team-chat> depends on that ModelGroup']} />,
  );
  assert.match(html, /role="status"/);
  assert.match(html, /Disabled entries need repair/);
  assert.match(html, /ModelGroup &quot;team&quot; lost a member/);
  assert.match(html, /address &lt;team-chat&gt; depends on that ModelGroup/);
  assert.doesNotMatch(html, /<team-chat>/);
  assert.equal(renderToStaticMarkup(<DisabledEntries problems={[]} />), '');
});
