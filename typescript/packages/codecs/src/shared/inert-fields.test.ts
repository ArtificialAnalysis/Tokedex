import assert from 'node:assert/strict';
import { describe, test } from 'vitest';
import { createInvocationSecretRegistry } from '@tokedex/core/ir';
import { canonicalizeCompiledAnthropicRequest } from '../anthropic/native/cross-dialect.js';
import { decodeCompiledAnthropicRequest } from '../anthropic/native/decode-request.js';
import { decodeRequest } from '../openai-chat/decode-request.js';
import { decodeCanonicalResponsesRequest } from '../responses/public/decode-request.js';

const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
const messages = [{ role: 'user', content: 'Hi' }];

/** Each client API: a request, what other providers are asked for, and fields that ask for nothing or for something. */
const APIS: Readonly<Record<string, { readonly base: object; readonly read: (body: object) => unknown; readonly inert: readonly object[]; readonly asks: readonly object[] }>> = {
  'openai.chat-completions': {
    base: { model: 'm', messages },
    read: (body) => { const { request, providerParams } = decodeRequest(body); return { request, providerParams }; },
    inert: [{ n: 1 }, { n: null }, { stop: null }, { frequency_penalty: 0 }, { presence_penalty: null }, { logit_bias: {} }, { user: null }, { store: false }, { metadata: {} },
      { service_tier: 'auto' }, { modalities: ['text'] }, { audio: null }, { verbosity: null }],
    asks: [{ n: 2 }, { frequency_penalty: 0.5 }, { logit_bias: { 50256: -100 } }, { store: true }, { service_tier: 'flex' }, { modalities: ['text', 'audio'] }],
  },
  'openai.responses': {
    base: { model: 'm', input: 'Hi' },
    read: (body) => decodeCanonicalResponsesRequest(body, { request: { dialect: 'openai.responses', clientProfile: 'generic', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict' }, sensitiveValues: createInvocationSecretRegistry(() => 'inert-fields-test') }).value.request,
    inert: [{ background: false }, { context_management: [] }, { include: [] }, { include: null }, { metadata: {} }, { modalities: ['text'] }, { moderation: null }, { prompt_cache_key: null },
      { prompt_cache_retention: null }, { safety_identifier: null }, { service_tier: 'auto' }, { reasoning: {} }, { reasoning: { effort: null, summary: null } }],
    asks: [{ background: true }, { store: false }, { metadata: { tag: 'a' } }, { service_tier: 'flex' }, { reasoning: { effort: 'low' } }, { prompt_cache_key: 'stable' }],
  },
  'anthropic.messages': {
    base: { model: 'm', max_tokens: 64, messages },
    read: (body) => canonicalizeCompiledAnthropicRequest(decodeCompiledAnthropicRequest(body, association)).request,
    inert: [{ cache_control: null }, { container: null }, { context_management: { edits: [] } }, { fallback_credit_token: null }, { fallbacks: [] }, { fallbacks: null }, { mcp_servers: [] },
      { metadata: {} }, { metadata: null }, { service_tier: 'auto' }, { speed: 'standard' }, { top_k: null }],
    asks: [{ container: 'c' }, { fallbacks: 'default' }, { service_tier: 'standard_only' }, { speed: 'fast' }, { top_k: 5 }],
  },
};

describe.each(Object.entries(APIS))('%s', (_api, { base, read, inert, asks }) => {
  test('reads a field that asks for nothing as it reads the request without it', () => {
    for (const fields of inert) assert.deepEqual(read({ ...base, ...fields }), read(base), JSON.stringify(fields));
  });

  test('keeps or refuses a field that asks for something', () => {
    const without = JSON.stringify(read(base));
    for (const fields of asks) {
      let asked: string | undefined;
      try { asked = JSON.stringify(read({ ...base, ...fields })); } catch { continue; }
      assert.notEqual(asked, without, JSON.stringify(fields));
    }
  });
});

test('a null cache marker on a Messages block or tool asks for no cache', () => {
  const { read, base } = APIS['anthropic.messages']!;
  const body = (marker: object) => ({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi', ...marker }] }], tools: [{ name: 'lookup', input_schema: { type: 'object' }, ...marker }] });
  assert.deepEqual(read(body({ cache_control: null })), read(body({})));
});
