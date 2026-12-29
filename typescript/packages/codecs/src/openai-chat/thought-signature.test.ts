import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatResponse, EncodeMeta } from '@tokedex/core';
import { canonicalizeCompiledOpenAiChatRequest } from './sdk/reasoning-echo.js';
import { decodeChatSdkRequest } from './sdk/decode-request.js';
import { encodeChatSdkResponse } from './sdk/encode-response.js';
import { encodeResponse } from './encode.js';
import { decodeRequest } from './decode-request.js';

// Google thought-signature interop through the OpenAI-Chat dialect. Egress puts
// the opaque `ToolCall.signature` on the wire at the SAME path Gemini's own
// OpenAI-compatibility layer uses — `tool_call.extra_content.google
// .thought_signature` — so clients that echo tool_calls verbatim round-trip it
// back; ingress reads it back off that path onto `ToolCall.signature`.

const META: EncodeMeta = { id: 'chatcmpl-x', model: 'gemini-3-pro', created: 1_700_000_000 };

const base: ChatResponse = {
  id: 'chatcmpl-x',
  provider: 'google',
  model: 'gemini-3-pro',
  text: '',
  assistant: { role: 'assistant', content: '', toolCalls: [] },
  toolCalls: [],
  finishReason: 'tool_calls',
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

describe('openai-chat encodeResponse: thought-signature egress', () => {
  it('emits extra_content.google.thought_signature on a signed tool call', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'call_0', name: 'record_result', arguments: { v: 1 }, signature: 'SIG==' }] },
      META
    );
    const tc = wire.choices[0]?.message.tool_calls?.[0];
    assert.deepEqual(tc?.extra_content, { google: { thought_signature: 'SIG==' } });
  });

  it('omits extra_content entirely for an unsigned tool call', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'call_0', name: 'record_result', arguments: { v: 1 } }] },
      META
    );
    const tc = wire.choices[0]?.message.tool_calls?.[0];
    assert.equal(tc?.extra_content, undefined);
    assert.ok(!('extra_content' in (tc ?? {})));
  });
});

describe('openai-chat decodeRequest: thought-signature ingress', () => {
  it('reads extra_content.google.thought_signature back onto ToolCall.signature', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_0',
              type: 'function',
              function: { name: 'record_result', arguments: '{"v":1}' },
              extra_content: { google: { thought_signature: 'SIG==' } },
            },
          ],
        },
      ],
    });
    const msg = decoded.request.messages[0];
    assert.equal(msg?.role, 'assistant');
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, 'SIG==');
  });

  it('tool call without extra_content decodes with no signature field', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'f', arguments: '{}' } }],
        },
      ],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, undefined);
  });

  it('full round-trip: egress signature → client echo → ingress signature (verbatim)', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'call_0', name: 'record_result', arguments: { v: 1 }, signature: 'ROUNDTRIP==' }] },
      META
    );
    // A verbatim-echoing client replays the assistant message as-is.
    const decoded = decodeRequest({
      model: 'm',
      messages: [{ role: 'assistant', content: null, tool_calls: wire.choices[0]?.message.tool_calls }],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, 'ROUNDTRIP==');
  });

  it('admits the returned opaque Google signature through compiled Chat canonicalization only as function-call state', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'call_0', type: 'function', function: { name: 'record_result', arguments: '{"v":1}' }, extra_content: { google: { thought_signature: 'ROUNDTRIP==' } } }] }],
    });
    const canonical = canonicalizeCompiledOpenAiChatRequest(decodeChatSdkRequest(decoded.request));
    const call = Array.isArray(canonical.input) ? canonical.input[0] : undefined;
    assert.equal(call?.type, 'function_call');
    assert.deepEqual(call?.type === 'function_call' ? call.providerState : undefined, [{ type: 'google.thought_signature', signature: 'ROUNDTRIP==', encoding: 'base64' }]);
  });



  // CANON: `extra_content` is the ONE ingress carrier. The same nested object
  // under a tool call's `provider_specific_fields` is NOT a second accept lane —
  // a signature there is invisible, exactly like any other unknown key. The ports
  // must not widen this: an accept-superset in one language means the same request
  // body produces a DIFFERENT provider egress depending on which runtime serves it.
  it('ignores a signature under provider_specific_fields (extra_content is the only carrier)', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_0',
              type: 'function',
              function: { name: 'f', arguments: '{}' },
              provider_specific_fields: { google: { thought_signature: 'PSF==' } },
            },
          ],
        },
      ],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, undefined);
  });
});
describe('openai-chat public response projection: signed text parts', () => {
  const result = (content: readonly Record<string, unknown>[]) => ({
    responses: [{
      id: 'response_text', object: 'response' as const, provider: 'google', model: 'gemini-3-pro', createdAt: 0,
      status: 'completed' as const,
      output: [{ type: 'message', id: 'message_0', assistantMessageId: 'assistant_0', status: 'completed', role: 'assistant', content }],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop' as const },
    }],
    coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
  }) as never;

  it('omits a Gemini text-part thought signature rather than failing the projection', () => {
    const signed = [{ type: 'output_text', text: 'Rome.', annotations: [], providerState: [{ type: 'google.thought_signature', signature: 'text-state', encoding: 'base64' }] }];
    const encoded = encodeChatSdkResponse(result(signed));
    assert.equal(encoded.text, 'Rome.');
    // The signature survives only on the in-process canonical replay view; the
    // public Chat wire carries the text alone.
    assert.deepEqual((encoded.assistant?.replay?.items[0] as { readonly content?: unknown })?.content, signed);
    const wire = encodeResponse(encoded, META);
    assert.equal(wire.choices[0]?.message.content, 'Rome.');
    assert.doesNotMatch(JSON.stringify(wire), /text-state/);
  });

});
