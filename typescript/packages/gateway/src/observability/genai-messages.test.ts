// The shapes the end-to-end test in `otel-genai-messages.test.ts` does not
// reach through a text-only upstream: media, reasoning, hosted tool items,
// several candidates, instructions given as items, and the chat-lifecycle form.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { genAiInput, genAiOutput } from './genai-messages.js';

const text = (content: string) => ({ type: 'text', content });

describe('GenAI message content of a canonical request', () => {
  it('keeps where binary content comes from, and its bytes only when they are inline', () => {
    const messages = genAiInput({
      input: [{
        type: 'message', role: 'user',
        content: [
          { type: 'input_text', text: 'compare these' },
          { type: 'input_image', source: { type: 'url', url: 'https://images.invalid/a.png' } },
          { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: 'aW1hZ2U=' } },
          { type: 'input_file', source: { type: 'file_id', fileId: 'file_1', mediaType: 'application/pdf' }, filename: 'a.pdf' },
          { type: 'input_audio', source: { type: 'base64', mediaType: 'audio/wav', data: 'YXVkaW8=' }, format: 'wav' },
          { type: 'input_video', source: { type: 'url', url: 'https://videos.invalid/a.mp4', mediaType: 'video/mp4' } },
        ],
      }],
    });
    assert.deepEqual(messages, [{
      role: 'user',
      parts: [
        text('compare these'),
        { type: 'uri', modality: 'image', uri: 'https://images.invalid/a.png' },
        { type: 'blob', modality: 'image', mime_type: 'image/png', content: 'aW1hZ2U=' },
        { type: 'file', modality: 'document', mime_type: 'application/pdf', file_id: 'file_1' },
        { type: 'blob', modality: 'audio', mime_type: 'audio/wav', content: 'YXVkaW8=' },
        { type: 'uri', modality: 'video', mime_type: 'video/mp4', uri: 'https://videos.invalid/a.mp4' },
      ],
    }]);
  });



  it('leads with instructions given outside the input, as text or as items, before each text prompt of a batch', () => {
    const input = { type: 'prompt_batch', prompts: ['first', { type: 'token_ids', tokenIds: [1, 2] }, 'second'] };
    const prompts = [{ role: 'user', parts: [text('first')] }, { role: 'user', parts: [text('second')] }];
    assert.deepEqual(genAiInput({ instructions: 'one', input }), [{ role: 'system', parts: [text('one')] }, ...prompts]);
    assert.deepEqual(
      genAiInput({ input, instructions: [{ type: 'message', role: 'system', content: [{ type: 'input_text', text: 'one' }] }, { type: 'message', role: 'developer', content: 'two' }] }),
      [{ role: 'system', parts: [text('one')] }, { role: 'developer', parts: [text('two')] }, ...prompts],
    );
  });

  it('has nothing to export for a request that carries no text', () => {
    assert.equal(genAiInput({ input: '', instructions: null }), undefined);
    assert.equal(genAiInput({ input: { type: 'token_ids', tokenIds: [1] } }), undefined);
    assert.equal(genAiInput(undefined), undefined);
  });
});

describe('GenAI message content of a canonical result', () => {

  it('has nothing to export for a result without responses or a summary without text', () => {
    assert.equal(genAiOutput({ result: { responses: [], coordinates: [] } }), undefined);
    assert.equal(genAiOutput({ usage: { inputTokens: 1 }, toolCallCount: 0 }), undefined);
    assert.equal(genAiOutput(undefined), undefined);
  });
});

describe('GenAI message content of a chat-lifecycle call', () => {
  it('gives chat messages and a chat response the same shape', () => {
    const call = { id: 'call_1', name: 'lookup', arguments: { order: '17' } };
    const input = genAiInput({
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'bytes', mediaType: 'image/png', data: new Uint8Array([105, 109, 97, 103, 101]) } }] },
        { role: 'assistant', content: '', reasoning: 'look it up', toolCalls: [call] },
        { role: 'tool', toolCallId: 'call_1', content: 'shipped' },
      ],
    });
    assert.deepEqual(input, [
      { role: 'system', parts: [text('be brief')] },
      { role: 'user', parts: [text('look'), { type: 'blob', modality: 'image', mime_type: 'image/png', content: 'aW1hZ2U=' }] },
      { role: 'assistant', parts: [{ type: 'reasoning', content: 'look it up' }, { type: 'tool_call', ...call }] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'call_1', response: 'shipped' }] },
    ]);
    assert.deepEqual(genAiOutput({ response: { text: 'done', refusal: 'no more', toolCalls: [call], finishReason: 'tool_calls' } }), [
      { role: 'assistant', parts: [text('done'), text('no more'), { type: 'tool_call', ...call }], finish_reason: 'tool_call' },
    ]);
  });
});
