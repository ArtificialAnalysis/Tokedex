// The browser checks on their own: the public URL, the Host allow-list
// (host-allowlist), the exact-Origin rule that refuses a sibling port
// (cross-port-csrf) and the headers the dashboard is served with.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { Hono } from 'hono';
import { GatewayError } from '@tokedex/engine';
import { DASHBOARD_CSP, MISDIRECTED_PAGE, createHttpGuards, parsePublicUrl, type HttpGuards } from './http-guards.js';

function guards(env: Record<string, string>, bindHost = '127.0.0.1'): { readonly guards: HttpGuards; readonly warnings: readonly string[] } {
  const warnings: string[] = [];
  return { guards: createHttpGuards({ env, bindHost, warn: (message) => warnings.push(message) }), warnings };
}

/** What the guards say about a request carrying these headers. */
async function crossSite(target: HttpGuards, url: string, headers: Record<string, string>): Promise<string | undefined> {
  const app = new Hono();
  let reason: string | undefined = 'unset';
  app.post('*', (c) => {
    reason = target.crossSite(c);
    return c.body(null, 204);
  });
  await app.request(url, { method: 'POST', headers });
  return reason;
}

describe('http guards: the public URL', () => {
  it('parses an origin and refuses anything that is not one', () => {
    assert.deepEqual(parsePublicUrl('https://Gateway.Example.com'), { origin: 'https://gateway.example.com', host: 'gateway.example.com', https: true, loopback: false });
    assert.deepEqual(parsePublicUrl('http://127.0.0.1:4101/'), { origin: 'http://127.0.0.1:4101', host: '127.0.0.1:4101', https: false, loopback: true });
    assert.equal(parsePublicUrl(undefined), undefined);
    assert.equal(parsePublicUrl('  '), undefined);
    for (const bad of ['gateway.example.com', 'ftp://gateway.example.com', 'https://user:pw@gateway.example.com', 'https://gateway.example.com/dashboard', 'https://gateway.example.com/?x=1', 'https://gateway.example.com/#x']) {
      assert.throws(() => parsePublicUrl(bad), (error: unknown) => error instanceof GatewayError && /TOKEDEX_PUBLIC_URL/.test(error.message), bad);
    }
  });

});

describe('http guards: host-allowlist', () => {
  it('answers only loopback hosts while the public URL is unset', () => {
    const { guards: unset } = guards({}, '0.0.0.0');
    for (const allowed of ['http://127.0.0.1:4000/', 'http://localhost:4000/', 'http://[::1]:4000/', 'http://LOCALHOST/']) assert.equal(unset.hostAllowed(new URL(allowed)), true, allowed);
    for (const refused of ['http://gateway.example.com/', 'http://10.0.0.5:4000/', 'http://127.0.0.2:4000/', 'http://attacker.test:4000/']) assert.equal(unset.hostAllowed(new URL(refused)), false, refused);
  });

  it('answers the public URL, and loopback names only while this machine is where it is served', () => {
    const { guards: exposed } = guards({ TOKEDEX_PUBLIC_URL: 'https://gateway.example.com' }, '0.0.0.0');
    assert.equal(exposed.hostAllowed(new URL('http://gateway.example.com/')), true, 'a proxy may hand the gateway http');
    assert.equal(exposed.hostAllowed(new URL('https://gateway.example.com:8443/')), false, 'another port is another origin');
    assert.equal(exposed.hostAllowed(new URL('http://127.0.0.1:4000/')), false);
    const { guards: local } = guards({ TOKEDEX_PUBLIC_URL: 'https://gateway.example.com' }, '127.0.0.1');
    assert.equal(local.hostAllowed(new URL('http://127.0.0.1:4000/')), true);
  });

  it('marks cookies Secure for an https public URL or request', () => {
    assert.equal(guards({ TOKEDEX_PUBLIC_URL: 'https://gateway.example.com' }).guards.secure(new URL('http://gateway.example.com/')), true);
    assert.equal(guards({}).guards.secure(new URL('http://127.0.0.1:4000/')), false);
    assert.equal(guards({}).guards.secure(new URL('https://127.0.0.1:4000/')), true);
  });
});

describe('http guards: cross-port-csrf', () => {
  const { guards: local } = guards({});

  it('accepts only the exact origin of this gateway, never a sibling port', async () => {
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'http://127.0.0.1:4101' }), undefined);
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'http://127.0.0.1:4101', 'sec-fetch-site': 'same-origin' }), undefined);
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'http://127.0.0.1:4103' }), 'origin_mismatch');
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'http://localhost:4101' }), 'origin_mismatch');
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'https://127.0.0.1:4101' }), 'origin_mismatch');
  });

  it('refuses same-site, cross-site and a missing or opaque Origin', async () => {
    // Sec-Fetch-Site says same-site for another port on the same host: the
    // one value a same-site check would let through, so it is never enough.
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'http://127.0.0.1:4101', 'sec-fetch-site': 'same-site' }), 'fetch_site');
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'http://127.0.0.1:4101', 'sec-fetch-site': 'cross-site' }), 'fetch_site');
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', {}), 'origin_missing');
    assert.equal(await crossSite(local, 'http://127.0.0.1:4101/x', { origin: 'null' }), 'origin_missing');
  });

});

describe('http guards: the dashboard policy and the 421 page', () => {
  it('allows no inline script or style, no framing and no plugins', () => {
    const directives = new Map(DASHBOARD_CSP.split('; ').map((directive) => [directive.split(' ')[0], directive.split(' ').slice(1).join(' ')]));
    assert.equal(directives.get('script-src'), "'self'");
    assert.equal(directives.get('style-src'), "'self'");
    assert.equal(directives.get('frame-ancestors'), "'none'");
    assert.equal(directives.get('object-src'), "'none'");
    assert.equal(directives.get('base-uri'), "'none'");
    assert.doesNotMatch(DASHBOARD_CSP, /unsafe-inline|unsafe-eval/);
  });

  it('names the variable to set and carries nothing a strict CSP refuses', () => {
    assert.match(MISDIRECTED_PAGE, /TOKEDEX_PUBLIC_URL/);
    assert.doesNotMatch(MISDIRECTED_PAGE, /style|<script/i);
  });
});
