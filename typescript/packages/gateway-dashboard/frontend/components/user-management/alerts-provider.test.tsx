// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import type { TestContext } from 'vitest';
import { ALERT_POLL_INTERVAL_MS, alertsRequests } from '../../../src/user-management/alerts.js';
import { recheckReadKey } from '../../../src/user-management/shared.js';
import { watchAlertRechecks } from './alerts-provider.js';

function watched(t: TestContext) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  // node:test put its mock timers back after each case; so does this.
  t.onTestFinished(() => { vi.useRealTimers(); });
  const tab = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) };
  const seen = { checks: 0 };
  const stop = watchAlertRechecks(tab, () => {
    seen.checks += 1;
  });
  return { tab, seen, stop };
}

describe("the badge's own re-checks", () => {

  it('each read an open inbox page again, so it lists an alert the badge newly counts', (t) => {
    const { tab, seen, stop } = watched(t);
    const unread = alertsRequests.list({ filter: 'unread', limit: 50 }).url;
    const opened = recheckReadKey(unread, seen.checks);
    tab.window.dispatchEvent(new Event('focus'));
    const focused = recheckReadKey(unread, seen.checks);
    assert.notEqual(focused, opened, 'read again on focus');
    vi.advanceTimersByTime(ALERT_POLL_INTERVAL_MS);
    assert.notEqual(recheckReadKey(unread, seen.checks), focused, "and with the minute's poll");
    assert.notEqual(recheckReadKey(alertsRequests.list({ filter: 'all', limit: 50 }).url, seen.checks), recheckReadKey(unread, seen.checks), 'each page under its own key');
    stop();
  });
});
