import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { chat, createRouter } from '@tokedex/core';
import { openAiCompatible } from './index.js';

// Tests for mechanism (A) at the provider boundary. The
// composition caller supplies the effective provider identity as
// `metadataNamespace`;
// the openai-compatible client hands it to the decoder, which populates
// `ChatResponse.providerMetadata[namespace]` from the VERBATIM upstream body.
// Capture is INDEPENDENT of `keepRaw` (its own toggle).

function recordingFetch(body: unknown): typeof fetch {
  const f: typeof fetch = async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  return f;
}

// Upstream Chat Completions body with provider response extras.
const UPSTREAM_RESPONSE_WITH_EXTRAS = {
  id: 'gen-abc123',
  provider: 'Anthropic',
  model: 'anthropic/claude-sonnet-4.5',
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'action items extracted' },
      finish_reason: 'stop',
      native_finish_reason: 'end_turn',
    },
  ],
  usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15, cost: 0.00021, is_byok: false },
};

function routerWith(opts: Parameters<typeof openAiCompatible>[0]) {
  return createRouter({ routes: [{ provider: openAiCompatible(opts), model: 'fixture/chat-model' }] });
}

describe('openAiCompatible: outbound metadata lane via metadataNamespace', () => {
  it('populates providerMetadata under the configured namespace from the verbatim body', async () => {
    const router = routerWith({
      baseUrl: 'https://provider.example/v1',
      name: 'synthetic',
      metadataNamespace: 'synthetic',
      fetch: recordingFetch(UPSTREAM_RESPONSE_WITH_EXTRAS),
    });
    const response = await chat(router, 'Hi');
    assert.deepEqual(response.providerMetadata?.['synthetic'], {
      provider: 'Anthropic',
      native_finish_reason: 'end_turn',
      cost: 0.00021,
      is_byok: false,
    });
  });

  it('is route-blind — keys under whatever namespace it is handed', async () => {
    const router = routerWith({
      baseUrl: 'https://provider.example/v1',
      metadataNamespace: 'zzz-custom',
      fetch: recordingFetch(UPSTREAM_RESPONSE_WITH_EXTRAS),
    });
    const response = await chat(router, 'Hi');
    assert.equal(Object.keys(response.providerMetadata ?? {})[0], 'zzz-custom');
    assert.equal(response.providerMetadata?.['zzz-custom']?.['provider'], 'Anthropic');
  });


});
