import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatRequest } from '@tokedex/core';

import { anthropic } from './client.js';

// Tests for the outbound metadata-lane POPULATE in the anthropic
// provider's `chat()` — the Anthropic generalization of the openai-compatible
// precedent. When the caller configures `metadataNamespace` (mechanism A),
// the decoder must read the raw
// `stop_reason` + the real `stop_sequence` off the VERBATIM upstream body and
// populate `providerMetadata[namespace]`.
//
// `narrowAnthropicResponse` drops `stop_sequence`, so the
// capture MUST happen off the verbatim `raw`, not the narrowed `native`.

function recordingFetch(handler: () => Response): { fetch: typeof fetch } {
  const f: typeof fetch = async () => handler();
  return { fetch: f };
}
function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const REQUEST: ChatRequest = {
  model: 'claude-haiku-4-5',
  messages: [{ role: 'user', content: 'hi' }],
};

// Verbatim Anthropic body where a stop sequence triggered. `stop_sequence` is a
// real string here — the value the narrow throws away.
const STOP_SEQUENCE_BODY = {
  id: 'msg_seq',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-4-5',
  content: [{ type: 'text', text: 'partial' }],
  stop_reason: 'stop_sequence',
  stop_sequence: 'END',
  usage: { input_tokens: 8, output_tokens: 2 },
};


describe('anthropic client: outbound metadata-lane populate', () => {
  test('populates providerMetadata[ns] with the raw stop_reason + real stop_sequence when ns is configured', async () => {
    const { fetch } = recordingFetch(() => jsonResponse(STOP_SEQUENCE_BODY));
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: 'sk-ant-test', fetch, metadataNamespace: 'anthropic' });
    const ctx = { signal: new AbortController().signal };

    const res = await provider.chat(REQUEST, ctx);

    // Canonical fields preserved (the lane is strictly additive).
    assert.equal(res.text, 'partial');
    assert.equal(res.finishReason, 'stop');
    // The lane carries the verbatim fidelity the narrow dropped.
    assert.deepEqual(res.providerMetadata?.['anthropic'], { stop_reason: 'stop_sequence', stop_sequence: 'END' });
  });


  test('keys the bag under whatever namespace it is handed (route-blind plumbing)', async () => {
    const { fetch } = recordingFetch(() => jsonResponse(STOP_SEQUENCE_BODY));
    const provider = anthropic({ maxOutputTokens: 4096, apiKey: 'sk-ant-test', fetch, metadataNamespace: 'synthetic' });
    const ctx = { signal: new AbortController().signal };

    const res = await provider.chat(REQUEST, ctx);
    assert.deepEqual(Object.keys(res.providerMetadata ?? {}), ['synthetic']);
    assert.equal(res.providerMetadata?.['synthetic']?.['stop_sequence'], 'END');
  });

});
