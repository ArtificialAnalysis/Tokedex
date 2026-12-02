// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { badgeLabel, badgeText } from '../../src/user-management/alerts.js';
import { NavLinkIcon, navLinkTitle, type NavBadge } from './nav-icon.js';

function badgeFor(count: number, capped = false): NavBadge | undefined {
  const text = badgeText({ count, capped });
  return text === null ? undefined : { text, label: badgeLabel({ count, capped }) };
}

describe('a count on a nav entry', () => {
  const html = renderToStaticMarkup(<NavLinkIcon name="alerts" badge={badgeFor(3)} />);


  it("is in the link's name and tooltip, which is all a screen reader or a collapsed sidebar has of it", () => {
    assert.equal(navLinkTitle('Alerts', badgeFor(3)), 'Alerts: 3 unread alerts');
    assert.equal(navLinkTitle('Alerts', badgeFor(120, true)), 'Alerts: More than 99 unread alerts');
    assert.match(renderToStaticMarkup(<NavLinkIcon name="alerts" badge={badgeFor(120, true)} />), /<span class="sb-badge" aria-hidden="true">99\+<\/span>/);
  });

  it('shows nothing at zero, and an icon without a count is the icon it was', () => {
    assert.equal(badgeFor(0), undefined);
    const plain = renderToStaticMarkup(<NavLinkIcon name="alerts" badge={badgeFor(0)} />);
    assert.doesNotMatch(plain, /sb-badge/);
    assert.equal(plain, renderToStaticMarkup(<NavLinkIcon name="alerts" />));
    assert.equal(navLinkTitle('Alerts', undefined), 'Alerts');
  });

  it("carries no inline style, which the dashboard's CSP refuses", () => {
    assert.doesNotMatch(html, /\sstyle=/);
  });
});
