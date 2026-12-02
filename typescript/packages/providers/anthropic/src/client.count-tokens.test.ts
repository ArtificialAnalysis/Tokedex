import { test } from 'vitest';
import assert from 'node:assert/strict';

import { RouterError } from '@tokedex/core';
import { anthropic } from './client.js';

const fidelity = (provider: ReturnType<typeof anthropic>) => ({
  policy: 'strict' as const,
  providerProfileId: provider.profile?.id ?? '',
  fidelity: 'native' as const,
  degradations: [],
});

function recording(respond: () => Response) {
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return respond();
  };
  return { fetch, calls };
}

test('countInputTokens posts the encoded Messages body, minus generation controls, to count_tokens', async () => {
  const { fetch, calls } = recording(() => Response.json({ input_tokens: 57 }));
  const provider = anthropic({ apiKey: 'k', fetch, anthropicBeta: ['token-counting-2024-11-01'] });
  const count = await provider.countInputTokens!(
    {
      model: 'claude-sonnet-5',
      instructions: 'You are terse.',
      input: 'Hi',
      maxOutputTokens: 64,
      temperature: 0.2,
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
    },
    { signal: new AbortController().signal, fidelity: fidelity(provider) },
  );
  assert.equal(count, 57);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.anthropic.com/v1/messages/count_tokens');
  assert.equal(calls[0]!.headers.get('x-api-key'), 'k');
  assert.equal(calls[0]!.headers.get('anthropic-beta'), 'token-counting-2024-11-01');
  assert.deepEqual(Object.keys(calls[0]!.body).sort(), ['messages', 'model', 'system', 'tools']);
  assert.equal(calls[0]!.body.model, 'claude-sonnet-5');
});

test('countInputTokens classifies an upstream rejection and a count-less body', async () => {
  const rejected = anthropic({
    apiKey: 'k',
    fetch: async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }), { status: 400 }),
  });
  await assert.rejects(
    rejected.countInputTokens!({ model: 'claude-sonnet-5', input: 'Hi' }, { signal: new AbortController().signal, fidelity: fidelity(rejected) }),
    (error: unknown) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.subkind === 'BadRequest',
  );
  const empty = anthropic({ apiKey: 'k', fetch: async () => Response.json({}) });
  await assert.rejects(
    empty.countInputTokens!({ model: 'claude-sonnet-5', input: 'Hi' }, { signal: new AbortController().signal, fidelity: fidelity(empty) }),
    (error: unknown) => error instanceof RouterError && error.data.kind === 'Provider' && error.data.invalidResponse === true,
  );
});
