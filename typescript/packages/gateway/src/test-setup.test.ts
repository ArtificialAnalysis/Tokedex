// Tests for the hermeticity guards themselves.
//
// A trap that never fires proves nothing — if the preload silently stopped
// being loaded (a package script edited, a glob changed), every suite would keep
// passing while the protection was gone. These cases fail loudly in that case,
// and they double as the regression test for the escape that prompted the guard:
// a provider constructed WITHOUT an injected fetch reaching the real API.

import { afterAll, beforeAll, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';

import type { RequestContext } from '@tokedex/core';
import { openai } from '@tokedex/openai';

import { verifierRoot } from './auth/verifier-root.js';
import {
  POISON_VERIFIER_ROOT_DIR,
  TEST_VERIFIER_ROOT,
  VERIFIER_ROOT_DIR_ENV,
  VERIFIER_ROOT_ENV,
} from './test-env.fixtures.js';

describe('test hermeticity: verifier root', () => {
  it('pins the suite root AND poisons the fallback directory', () => {
    // Both halves of guard 2. If either is missing the preload changed, and the
    // case below would stop proving anything.
    assert.equal(process.env[VERIFIER_ROOT_ENV], TEST_VERIFIER_ROOT);
    assert.equal(process.env[VERIFIER_ROOT_DIR_ENV], POISON_VERIFIER_ROOT_DIR);
  });

  it('refuses rather than touching $HOME when no root is configured', () => {
    // The trap, fired. Without the DIR pin this resolution is a load-or-CREATE
    // against `~/.tokedex/auth/verifier-root.key` — the operator's real key
    // file, or a new one written into their home directory on a clean machine.
    const { [VERIFIER_ROOT_ENV]: _root, ...rest } = process.env;
    assert.throws(
      () => verifierRoot(rest),
      (error: unknown) => {
        assert.equal((error as Error).name, 'VerifierRootUnavailableError');
        assert.match((error as Error).message, /tokedex-tests-must-inject-a-verifier-root/);
        return true;
      }
    );
  });
});

describe('test hermeticity: network egress trap', () => {
  it('is actually installed (the preload ran)', () => {
    // If this fails, the `--import ./src/test-setup.fixtures.ts` preload is
    // missing from whichever script invoked the suite — and every other
    // assertion in this file would pass vacuously without it.
    assert.equal(process.env.TOKEDEX_FINGERPRINT_KEY, 'tokedex-suite-fingerprint-key');
  });

  it('blocks a fetch to a real provider host', async () => {
    await assert.rejects(
      async () => fetch('https://api.openai.com/v1/chat/completions', { method: 'POST' }),
      (error: unknown) => {
        assert.equal((error as Error).name, 'TestNetworkEgressError');
        assert.match((error as Error).message, /api\.openai\.com/);
        return true;
      }
    );
  });

  it('blocks a Request object and a URL object too, not just strings', async () => {
    await assert.rejects(async () => fetch(new URL('https://api.anthropic.com/v1/messages')), /TestNetworkEgress|Blocked live network/);
    await assert.rejects(async () => fetch(new Request('https://generativelanguage.googleapis.com/v1beta/models')), /Blocked live network/);
  });

  it('catches the real escape shape: a provider with no injected fetch', async () => {
    // This is what happened once — the option was misspelled, the
    // optional property was silently ignored, and the provider fell through to
    // global fetch and called OpenAI for real. It was confusing rather than
    // obvious because OpenAI masks keys in its own 401 prose, so the escape
    // surfaced as a puzzling assertion mismatch. Now it names itself.
    const provider = openai({ apiKey: 'sk-not-a-real-key' });
    await assert.rejects(
      async () =>
        provider.chat(
          { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] },
          { signal: AbortSignal.timeout(5_000) }
        ),
      (error: unknown) => {
        const message = `${(error as Error).message} ${String((error as { cause?: unknown }).cause ?? '')}`;
        assert.match(message, /Blocked live network egress|TestNetworkEgressError/);
        return true;
      }
    );
  });

  it('offers no per-request fetch injection point at all', async () => {
    // RequestContext must not declare `fetch`. No provider reads one there, so
    // callers would believe injecting it works while the request went to the real
    // provider instead.
    //
    // The assertion is static, which is the only place it can be enforced: if
    // someone re-adds `fetch` to RequestContext, this @ts-expect-error becomes
    // unused and `tsc -p tsconfig.tests.json` fails. That turns a silent
    // regression into a build break. (Runtime cannot see the difference — an
    // ignored property and an impossible one behave identically.) That check
    // reaches only this fresh annotated literal; the lint rule covers the named
    // shapes, and is disabled below because the fixture must carry the property.
    const contextWithFetch: RequestContext = {
      signal: AbortSignal.timeout(5_000),
      // @ts-expect-error RequestContext has no `fetch`; inject at the factory instead.
      fetch: globalThis.fetch, // eslint-disable-line tokedex/no-request-context-fetch
    };

    // And the behaviour that makes it moot: with no factory injection, the call
    // reaches the egress trap rather than the internet, whatever the caller puts
    // in the context.
    await assert.rejects(
      async () =>
        openai({ apiKey: 'sk-not-a-real-key' }).chat(
          { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] },
          contextWithFetch
        ),
      /Blocked live network egress/
    );
  });

  it('still allows a loopback server, so local-server tests keep working', async () => {
    const response = await fetch(`${local.url}/ping`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'pong');
  });

  it('blocks a redirect that leaves this machine', async () => {
    for (const path of ['/leave', '/leave-disguised']) {
      await assert.rejects(fetch(`${local.url}${path}`), (error: unknown) => {
        const { cause } = error as { cause?: Error };
        assert.equal(cause?.name, 'TestNetworkEgressError', `${path}: ${String(cause)}`);
        assert.ok(cause.message.includes(`${redirects[path]} `), cause.message);
        return true;
      });
    }
  });

  it('follows a redirect that stays on this machine, and hands a manual one back', async () => {
    assert.equal(await (await fetch(`${local.url}/stay`)).text(), 'pong');
    const manual = await fetch(`${local.url}/leave`, { redirect: 'manual' });
    assert.equal(manual.status, 302);
    assert.equal(manual.headers.get('location'), 'http://provider.invalid/v1');
  });

  const redirects: Record<string, string> = {
    '/leave': 'http://provider.invalid/v1',
    // Resolved as a URL of its own, this path names the host `localhost`.
    '/leave-disguised': 'http://provider.invalid//localhost/v1',
    '/stay': '/ping',
  };
  let local: { url: string; close: () => Promise<void> };

  beforeAll(async () => {
    const server: Server = createServer((request, res) => {
      const location = redirects[request.url ?? ''];
      if (location !== undefined) {
        res.writeHead(302, { location }).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('pong');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    local = { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  });

  afterAll(async () => {
    await local.close();
  });
});
