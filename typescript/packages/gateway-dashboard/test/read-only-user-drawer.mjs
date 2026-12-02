import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

/** Retry only absent/loading content, never a loaded mismatch or a forbidden control. */
export async function assertReadOnlyUserDrawer(page, name, { timeout = 5_000, onSnapshot = () => {} } = {}) {
  const deadline = performance.now() + timeout;
  for (;;) {
    // Discover and collect synchronously: locator.evaluateAll selects in an earlier evaluation.
    const snapshot = await page.evaluate((name) => [...document.querySelectorAll('.drawer[role="dialog"]')].filter((element) => {
      // Drawer uses aria-labelledby. Referenced labels take precedence over aria-label.
      // Hidden ancestors exclude a dialog; inherited visibility may be overridden by a child.
      for (let ancestor = element; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor.hidden || ancestor.getAttribute('aria-hidden') === 'true' || getComputedStyle(ancestor).display === 'none') return false;
      }
      return element.checkVisibility({ visibilityProperty: true });
    }).map((element) => {
      const labels = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean);
      const identity = (labels.length ? labels.map((label) => label.textContent).join(' ') : element.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
      const tabs = [...element.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent.trim());
      const buttons = [...element.querySelectorAll('button, [role="button"]')].map((button) => (button.getAttribute('aria-label') ?? button.textContent).trim());
      return {
        named: identity === name,
        identity,
        loading: [...element.querySelectorAll('.notice')].some((notice) => notice.textContent.trim() === 'Loading…'),
        tabs,
        save: buttons.filter((label) => label === 'Save').length,
        danger: [...tabs, ...buttons].includes('Danger zone'),
      };
    }).filter((drawer) => drawer.identity === name || drawer.identity === 'User'), name);
    onSnapshot(snapshot);
    for (const drawer of snapshot) {
      assert.equal(drawer.save, 0, `forbidden Save: ${JSON.stringify(snapshot)}`);
      assert.equal(drawer.danger, false, `forbidden Danger zone: ${JSON.stringify(snapshot)}`);
    }
    const named = snapshot.filter((drawer) => drawer.named);
    assert.ok(named.length <= 1, 'only one drawer has the required accessible name');
    if (named.length === 1 && !named[0].loading) {
      // Budget is a tab for every reader of budgets; the person's budgets are written there only where the reader may.
      assert.deepEqual(named[0].tabs, ['Profile', 'Access', 'Budget', 'Sessions', 'Identities'], JSON.stringify(snapshot));
      return;
    }
    assert.ok(performance.now() < deadline, `Timed out waiting for loaded ${name}: ${JSON.stringify(snapshot)}`);
    await setTimeout(Math.min(25, Math.max(0, deadline - performance.now())));
  }
}
