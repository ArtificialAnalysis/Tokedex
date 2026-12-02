import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatResponse, EncodeMeta } from '@tokedex/core';
import { encodeResponse } from './encode.js';
import { decodeRequest } from './decode-request.js';

// Tool-call signature interop through the Anthropic dialect (parity with the
// OpenAI-flavored dialects). Egress puts the opaque `ToolCall.signature` on the
// tool_use block as `signature` — the dialect's own thinking.signature
// precedent — so clients that echo content blocks verbatim round-trip it back;
// ingress reads it back off that field onto `ToolCall.signature`. See
// `shared/tool-call-signature.ts` for the cross-dialect note.

const META: EncodeMeta = { id: 'msg_x', model: 'gemini-3-pro', created: 1_700_000_000 };

const base: ChatResponse = {
  id: 'msg_x',
  provider: 'google',
  model: 'gemini-3-pro',
  text: '',
  assistant: { role: 'assistant', content: '', toolCalls: [] },
  toolCalls: [],
  finishReason: 'tool_calls',
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

describe('anthropic encodeResponse: tool-call signature egress', () => {
  it('emits signature on a signed tool_use block', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'toolu_0', name: 'record_result', arguments: { v: 1 }, signature: 'SIG==' }] },
      META
    );
    const block = wire.content[0];
    assert.equal(block?.type, 'tool_use');
    assert.equal(block?.type === 'tool_use' ? block.signature : undefined, 'SIG==');
  });

  it('omits signature entirely for an unsigned tool_use block', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'toolu_0', name: 'record_result', arguments: { v: 1 } }] },
      META
    );
    const block = wire.content[0];
    assert.equal(block?.type, 'tool_use');
    assert.ok(!('signature' in (block ?? {})));
  });
});

describe('anthropic usage egress', () => {
  it('subtracts cache detail buckets from canonical inclusive input tokens', () => {
    const wire = encodeResponse({
      ...base,
      finishReason: 'stop',
      usage: {
        inputTokens: 260,
        outputTokens: 2,
        totalTokens: 262,
        cachedInputTokens: 200,
        cacheCreationInputTokens: 50,
      },
    }, META);
    assert.deepEqual(wire.usage, {
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 200,
      cache_creation_input_tokens: 50,
    });
  });

  it('rejects cache details larger than canonical inclusive input', () => {
    assert.throws(() => encodeResponse({
      ...base,
      usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1, cachedInputTokens: 2 },
    }, META), /cache details exceed/);
  });
});

describe('anthropic decodeRequest: tool-call signature ingress', () => {
  it('reads tool_use.signature back onto ToolCall.signature', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_0', name: 'record_result', input: { v: 1 }, signature: 'SIG==' },
          ],
        },
      ],
    });
    const msg = decoded.request.messages[0];
    assert.equal(msg?.role, 'assistant');
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, 'SIG==');
  });

  it('tool_use without signature decodes with no signature field', () => {
    const decoded = decodeRequest({
      model: 'm',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_0', name: 'f', input: {} }] },
      ],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, undefined);
  });

  it('full round-trip: egress signature → client echo → ingress signature (verbatim)', () => {
    const wire = encodeResponse(
      { ...base, toolCalls: [{ id: 'toolu_0', name: 'record_result', arguments: { v: 1 }, signature: 'ROUNDTRIP==' }] },
      META
    );
    // A verbatim-echoing client replays the assistant content blocks as-is.
    const decoded = decodeRequest({
      model: 'm',
      messages: [{ role: 'assistant', content: wire.content }],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, 'ROUNDTRIP==');
  });
});
