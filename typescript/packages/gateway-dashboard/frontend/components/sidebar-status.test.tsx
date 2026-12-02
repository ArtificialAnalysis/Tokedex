// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SidebarStatus } from './sidebar-status.js';

test('sidebar status describes authentication without claiming gateway health', () => {
  for (const [state, label, tone] of [
    ['signed-in', 'Signed in', 'ok'],
    ['signing-out', 'Signing out…', 'pending'],
    ['expired', 'Session expired', 'warn'],
    ['rejected', 'Key rejected', 'warn'],
  ] as const) {
    const html = renderToStaticMarkup(<SidebarStatus textId="account-status" state={state} />);
    assert.match(html, /role="status"/);
    assert.match(html, /<span id="account-status" class="sb-status-text">/, 'the account describes itself with the state text rather than the live region label');
    assert.match(html, /aria-label="Session status"/);
    assert.ok(html.includes(`title="${label}"`), `${state} has a tooltip for the compact sidebar`);
    assert.ok(html.includes(`class="sb-status-text">${label}</span>`), `${state} has a text equivalent for its dot`);
    assert.match(html, new RegExp(`<span(?=[^>]*class="sb-status-dot ${tone}")(?=[^>]*aria-hidden="true")[^>]*>`));
    assert.doesNotMatch(html, /running|healthy|online/i);
    assert.doesNotMatch(html, /<button|<a\b|tabindex=/, 'status is information, not an interactive control');
  }
});
