import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { describe, it } from 'vitest';

import { ProviderError, type CanonicalRequestContext, type ProviderClient } from '@tokedex/core';
import { createCompiledOpenAiCompatibleClient, openAiCompatible } from './index.js';
import { staticRequestAuthorizer } from '@tokedex/core/provider-utils';

// A redirect from an OpenAI-compatible host is an error at the transport
// boundary; the credential is never sent to the redirect target.

function context(provider: ProviderClient): CanonicalRequestContext {
  return {
    signal: new AbortController().signal,
    fidelity: { policy: 'strict', providerProfileId: provider.profile?.id ?? '', fidelity: 'native', degradations: [] },
  };
}

describe('OpenAI-compatible redirects', () => {
  it('asks fetch not to follow redirects', async () => {
    let redirect: RequestRedirect | undefined;
    const provider = openAiCompatible({
      baseUrl: 'https://host.test',
      fetch: async (_input, init) => {
        redirect = init?.redirect;
        return new Response('', { status: 302, headers: { location: 'https://elsewhere.test/v1/chat/completions' } });
      },
    });
    await assert.rejects(provider.invoke!({ model: 'm', input: 'Hi' }, context(provider)), ProviderError);
    assert.equal(redirect, 'manual');
  });

  it('never follows a real redirect, on the legacy and the compiled client, buffered and streamed', async () => {
    let redirectedHits = 0;
    const server = createServer((request, response) => {
      if (request.url?.startsWith('/credential-target') === true) {
        redirectedHits += 1;
        response.end('unexpected redirect follow');
        return;
      }
      response.writeHead(307, { location: '/credential-target' });
      response.end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const credential = 'redirect-test-credential';
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const clients: ProviderClient[] = [
      openAiCompatible({ baseUrl, apiKey: credential }),
      createCompiledOpenAiCompatibleClient({ requestGuard: () => {}, providerId: 'xai', operation: { operationId: 'chat.completions', effectiveBehaviorBindings: [] }, baseUrl, authorize: staticRequestAuthorizer({ type: 'bearer', header: 'Authorization' }, () => credential) }),
    ];
    try {
      for (const provider of clients) {
        await assert.rejects(
          provider.invoke!({ model: 'm', input: 'Hi' }, context(provider)),
          (error: unknown) => error instanceof ProviderError && !error.message.includes(credential),
        );
        await assert.rejects(async () => {
          for await (const _event of provider.streamEvents!({ model: 'm', input: 'Hi', stream: true }, context(provider))) void _event;
        }, ProviderError);
      }
      assert.equal(redirectedHits, 0);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    }
  });
});
