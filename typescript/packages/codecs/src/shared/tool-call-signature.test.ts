import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatResponse, EncodeMeta } from '@tokedex/core';
import {
  toolCallSignatureExtra,
  toolCallSignatureField,
} from './tool-call-signature.js';
import { encodeResponse as encodeOpenAiChat } from '../openai-chat/encode.js';
import { decodeRequest as decodeOpenAiChat } from '../openai-chat/decode-request.js';
import { decodeOpenAiChatResponse } from '../openai-chat/provider/decode-response.js';
import { OPENAI_CHAT_PROFILE } from '../openai-chat/provider/profile.js';
import { encodeResponse as encodeResponses } from '../responses/encode.js';
import { decodeRequest as decodeResponses } from '../responses/decode-request.js';
import { encodeResponse as encodeAnthropic } from '../anthropic/encode.js';
import { decodeRequest as decodeAnthropic } from '../anthropic/decode-request.js';

// THE EMPTY-STRING RULE (cross-language pin). A tool-call signature exists iff
// it is a NON-EMPTY string: `undefined`, `null`, `''` and any non-string all
// mean ABSENT, at every read site and every emit site, in every dialect. The
// Python and Rust ports must reproduce exactly these answers.
//
// Why it matters: before consolidation the openai-chat response parse accepted
// `''` as a valid signature while the request decode dropped it — the same wire
// body produced two different IRs. One rule, one module.

const META: EncodeMeta = { id: 'x', model: 'gemini-3-pro', created: 1_700_000_000 };

const base: ChatResponse = {
  id: 'x',
  provider: 'google',
  model: 'gemini-3-pro',
  text: '',
  assistant: { role: 'assistant', content: '', toolCalls: [] },
  toolCalls: [],
  finishReason: 'tool_calls',
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

describe('shared/tool-call-signature: the presence rule', () => {


  it('toolCallSignatureField emits nothing for an absent OR empty signature', () => {
    assert.deepEqual(toolCallSignatureField('SIG=='), { extra_content: toolCallSignatureExtra('SIG==') });
    assert.deepEqual(toolCallSignatureField(''), {});
    assert.deepEqual(toolCallSignatureField(undefined), {});
  });
});

describe('openai-chat dialect: empty signature is absent', () => {
  it('egress omits extra_content for an empty signature', () => {
    const wire = encodeOpenAiChat({ ...base, toolCalls: [{ id: 'c0', name: 'f', arguments: {}, signature: '' }] }, META);
    const tc = wire.choices[0]?.message.tool_calls?.[0];
    assert.ok(tc !== undefined);
    assert.ok(!('extra_content' in tc));
  });

  it('request ingress drops an empty signature', () => {
    const decoded = decodeOpenAiChat({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'c0',
              type: 'function',
              function: { name: 'f', arguments: '{}' },
              extra_content: { google: { thought_signature: '' } },
            },
          ],
        },
      ],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, undefined);
  });

  it('response decode (upstream) drops an empty signature — same answer as ingress', () => {
    const decoded = decodeOpenAiChatResponse({
      id: 'chatcmpl-1',
      model: 'gemini-3-pro',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'c0',
                type: 'function',
                function: { name: 'f', arguments: '{}' },
                extra_content: { google: { thought_signature: '' } },
              },
            ],
          },
        },
      ],
    }, { profile: OPENAI_CHAT_PROFILE, requestModel: 'gemini-3-pro', publicResponseIdFor: () => 'resp_1' });
    const call = decoded.responses[0]?.output.find((item) => item.type === 'function_call');
    assert.ok(call);
    // The decoded tool call carries no blank signature forward.
    assert.equal(call.providerState, undefined);
  });
});

describe('responses dialect: empty signature is absent', () => {
  it('egress omits extra_content for an empty signature', () => {
    const wire = encodeResponses({ ...base, toolCalls: [{ id: 'c0', name: 'f', arguments: {}, signature: '' }] }, META);
    const item = wire.output.find((i) => i.type === 'function_call');
    assert.ok(item !== undefined);
    assert.ok(!('extra_content' in item));
  });

  it('ingress drops an empty signature', () => {
    const decoded = decodeResponses({
      model: 'm',
      input: [
        {
          type: 'function_call',
          call_id: 'c0',
          name: 'f',
          arguments: '{}',
          extra_content: { google: { thought_signature: '' } },
        },
      ],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, undefined);
  });
});

describe('anthropic dialect: empty signature is absent', () => {
  it('egress omits the tool_use signature key for an empty signature', () => {
    const wire = encodeAnthropic({ ...base, toolCalls: [{ id: 't0', name: 'f', arguments: {}, signature: '' }] }, META);
    const block = wire.content[0];
    assert.equal(block?.type, 'tool_use');
    assert.ok(!('signature' in (block ?? {})));
  });

  it('ingress drops an empty tool_use signature', () => {
    const decoded = decodeAnthropic({
      model: 'm',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 't0', name: 'f', input: {}, signature: '' }] },
      ],
    });
    const msg = decoded.request.messages[0];
    const tc = msg?.role === 'assistant' ? msg.toolCalls?.[0] : undefined;
    assert.equal(tc?.signature, undefined);
  });
});
