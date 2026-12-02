// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CSRF_HEADER } from '../../../src/client.js';
import { createSessionGuard } from '../../../src/session-guard.js';
import { endSession } from './auth-fetch.js';
import { createSignOut, type SignOutView } from './sign-out.js';
import { SignOutFailedBanner } from './sign-out-failed.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answers the logout with `reply`, and records what the page sent. */
function gateway(reply: () => Response): { readonly sent: { url: string; init: RequestInit }[] } {
  const sent: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    return reply();
  }) as typeof fetch;
  return { sent };
}

const envelope = (status: number, code: string, message: string) => new Response(JSON.stringify({ error: { code, message } }), { status, headers: { 'content-type': 'application/json' } });

describe('signing out', () => {
  it('asks the gateway to end the session, with its CSRF token, and is done when it has', async () => {
    const { sent } = gateway(() => new Response(null, { status: 204 }));
    assert.equal(await endSession('csrf-1'), null);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.url, '/auth/v1/logout');
    assert.equal(sent[0]?.init.method, 'POST');
    assert.equal(sent[0]?.init.credentials, 'same-origin');
    assert.equal((sent[0]?.init.headers as Record<string, string>)[CSRF_HEADER], 'csrf-1');
  });


  it('keeps the person signed in, and says so, when the gateway refuses or cannot end the session', async () => {
    gateway(() => envelope(503, 'access_store_unavailable', 'the access store is unavailable'));
    assert.equal(await endSession('csrf-1'), 'The gateway did not sign you out (503: the access store is unavailable), so you are still signed in.');
    gateway(() => envelope(403, 'csrf_failed', "this request needs the session's X-TOKEDEX-CSRF header"));
    assert.match((await endSession('stale')) ?? '', /^The gateway did not sign you out \(403: .*\), so you are still signed in\.$/);
    // A proxy's error page is not an envelope; the status still says what happened.
    gateway(() => new Response('<html>Bad gateway</html>', { status: 502 }));
    assert.match((await endSession('csrf-1')) ?? '', /\(502: request failed\), so you are still signed in/);
  });

  it('keeps the person signed in when the logout never reaches the gateway', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    assert.equal(await endSession('csrf-1'), 'Sign-out did not reach the gateway, so you are still signed in. Check that it is running.');
  });

  it('shows a failed sign-out as an alert with a way to try again', () => {
    const html = renderToStaticMarkup(<SignOutFailedBanner message="Sign-out did not reach the gateway, so you are still signed in." onRetry={() => undefined} />);
    assert.match(html, /role="alert"/);
    assert.match(html, /so you are still signed in\./);
    assert.match(html, /<button type="button" class="link-button">Try again<\/button>/);
  });
});

describe('the shell signing out', () => {
  /** A signed-in shell: its live session, and what it showed of each sign-out, in order. */
  function shell() {
    const guard = createSessionGuard();
    guard.adopt('cookie');
    const shown: string[] = [];
    const view: SignOutView = {
      pending: (on) => shown.push(on ? 'signing out' : 'settled'),
      failed: (message) => shown.push(message === null ? 'no failure' : `still signed in: ${message}`),
      signedOut: () => shown.push('signed out'),
    };
    return { guard, shown, view };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((next) => {
      resolve = next;
    });
    return { promise, resolve };
  }


  it('keeps the person signed in, and says why, when the gateway did not sign them out', async () => {
    const { guard, shown, view } = shell();
    gateway(() => envelope(503, 'access_store_unavailable', 'the access store is unavailable'));
    const signOut = createSignOut(guard, () => endSession('csrf-1'), view);
    await signOut();
    assert.deepEqual(shown, ['signing out', 'no failure', 'settled', 'still signed in: The gateway did not sign you out (503: the access store is unavailable), so you are still signed in.']);
    // Trying again clears the banner first, and can then succeed.
    shown.length = 0;
    gateway(() => new Response(null, { status: 204 }));
    await signOut();
    assert.deepEqual(shown, ['signing out', 'no failure', 'settled', 'signed out']);
  });


  it('drops the answer when the page has signed in again meanwhile, which is a new session', async () => {
    for (const failure of [null, 'Sign-out did not reach the gateway, so you are still signed in. Check that it is running.']) {
      const { guard, shown, view } = shell();
      const answer = deferred<string | null>();
      const signOut = createSignOut(guard, () => answer.promise, view);
      const pending = signOut();
      // The re-entry dialog signs in while the sign-out is on its way.
      guard.adopt('cookie');
      answer.resolve(failure);
      await pending;
      assert.deepEqual(shown, ['signing out', 'no failure', 'settled'], `neither signed out nor told it failed (${String(failure)})`);
    }
  });
});
