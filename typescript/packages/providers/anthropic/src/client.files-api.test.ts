import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { issueNativeRequestPreservationPermit, revokeNativeRequestPreservationPermit } from '@tokedex/core/internal/native-request-preservation';
import { ANTHROPIC_FILES_API_BETA, decodeCompiledAnthropicRequest, type AnthropicMessagesWire } from '@tokedex/codecs/anthropic';
import { anthropic } from './client.js';

// A Files API reference needs the Files API beta on every Messages path, joined
// to whatever betas the client and the caller already send.

const MODEL = 'fixture-files-model';
const WIRE: AnthropicMessagesWire = { midConversationSystem: 'absent', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'absent', disabledThinking: 'absent' };
const ASSOCIATION = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
const MESSAGE = { id: 'msg_files', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };

function client(anthropicBeta?: readonly string[]) {
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const provider = anthropic({
    apiKey: 'k', messagesWire: WIRE, maxOutputTokens: 1024, inputModalities: ['image', 'file'],
    ...(anthropicBeta === undefined ? {} : { anthropicBeta }),
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return url.endsWith('/count_tokens') ? Response.json({ input_tokens: 3 }) : Response.json(MESSAGE);
    },
  });
  const context = (permit?: object) => ({
    signal: new AbortController().signal,
    fidelity: { policy: 'strict' as const, providerProfileId: provider.profile?.id ?? '', fidelity: 'native' as const, degradations: [] },
    ...(permit === undefined ? {} : { nativeRequestPreservationPermit: permit }),
  });
  return { provider, calls, context };
}

const withFile = (betas?: readonly string[]): CanonicalResponseRequest => ({
  model: MODEL, maxOutputTokens: 16,
  input: [{ type: 'message', role: 'user', content: [
    { type: 'input_file', source: { type: 'file_id', fileId: 'file_doc', provider: 'anthropic', mediaType: 'application/pdf' } },
    { type: 'input_text', text: 'Summarize it.' },
  ] }],
  ...(betas === undefined ? {} : { providerOptions: { anthropic: { betas } } }),
});

describe('Anthropic Files API beta', () => {
  it('joins the client and caller betas on a canonical request and its count, beside the file source', async () => {
    const { provider, calls, context } = client(['client-beta']);
    await provider.invoke!(withFile(['caller-beta']), context());
    await provider.countInputTokens!(withFile(['caller-beta']), context());
    assert.deepEqual(calls.map((call) => call.headers.get('anthropic-beta')), [
      `client-beta,caller-beta,${ANTHROPIC_FILES_API_BETA}`,
      `client-beta,caller-beta,${ANTHROPIC_FILES_API_BETA}`,
    ]);
    for (const call of calls) {
      assert.deepEqual((call.body['messages'] as { content: unknown[] }[])[0]!.content[0], { type: 'document', source: { type: 'file', file_id: 'file_doc' } });
    }
  });


  it('adds it to a native same-dialect request and its count, forwarding the caller\'s body unchanged', async () => {
    const body = { model: MODEL, max_tokens: 16, messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'file', file_id: 'file_image' } },
      { type: 'text', text: 'Describe it.' },
    ] }] };
    const request = decodeCompiledAnthropicRequest(body, ASSOCIATION, new Headers({ 'anthropic-beta': 'caller-beta' }));
    const permit = issueNativeRequestPreservationPermit(request, ASSOCIATION);
    try {
      const { provider, calls, context } = client();
      await provider.invoke!(request, context(permit));
      await provider.countInputTokens!(request, context(permit));
      assert.deepEqual(calls.map((call) => call.headers.get('anthropic-beta')), [`caller-beta,${ANTHROPIC_FILES_API_BETA}`, `caller-beta,${ANTHROPIC_FILES_API_BETA}`]);
      assert.deepEqual(calls[0]!.body['messages'], body.messages);
      assert.deepEqual(calls[1]!.body['messages'], body.messages);
    } finally {
      revokeNativeRequestPreservationPermit(permit);
    }
  });
});
