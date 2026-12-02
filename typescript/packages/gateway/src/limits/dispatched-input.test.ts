// What an attempt without a usage report is charged as input: sized from the
// request it dispatched, whatever shape it was in, with what the provider
// reads beyond it bounded.

import { strict as assert } from 'node:assert';
import { describe, it } from 'vitest';
import { DEFAULT_UNREPORTED_CONTEXT_TOKENS, REFERENCED_IMAGE_INPUT_TOKENS, dispatchedInput } from './dispatched-input.js';

describe('the input an attempt dispatched', () => {
  it('estimates a token per UTF-8 byte, field names and replayed items included', () => {
    assert.equal(dispatchedInput({ input: 'qjxz'.repeat(1_000) }).tokens, 5 + 4_000);
    assert.equal(dispatchedInput([{ type: 'message', content: 'y'.repeat(400) }]).tokens, 'type'.length + 'message'.length + 'content'.length + 400);
    assert.equal(dispatchedInput({ '键': '你好🌍' }).tokens, 3 + 6 + 4);
    assert.equal(dispatchedInput(undefined).tokens, 0);
    // Raw bytes are sent as base64.
    assert.equal(dispatchedInput({ data: new Uint8Array(300) }).tokens, 'data'.length + 400);
  });

  it('bounds what the provider fetches by reference: an image as an image, a file, audio or video as a whole context', () => {
    const image = (source: Record<string, unknown>) => dispatchedInput({ input: [{ type: 'input_image', source }] }).tokens;
    assert.ok(image({ type: 'url', url: 'https://example.test/a.png' }) >= REFERENCED_IMAGE_INPUT_TOKENS);
    assert.ok(image({ type: 'file_id', fileId: 'file_1' }) >= REFERENCED_IMAGE_INPUT_TOKENS);
    assert.ok(image({ type: 'base64', mediaType: 'image/png', data: 'AAAA' }) < 100, 'inline data is counted as the characters it is');
    const chat = dispatchedInput({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } }] }] }).tokens;
    assert.ok(chat >= REFERENCED_IMAGE_INPUT_TOKENS, 'a Chat-shaped image part too');
    for (const type of ['input_file', 'file', 'input_audio', 'input_video']) {
      assert.equal(dispatchedInput({ input: [{ type, source: { type: 'url', url: 'https://example.test/big.pdf' } }] }).tokens, DEFAULT_UNREPORTED_CONTEXT_TOKENS, type);
    }
    // A provider-owned file reference, from a typed Chat part or a provider file URL, is still a reference.
    const owned = dispatchedInput({ messages: [{ role: 'user', content: [{ type: 'file', source: { type: 'file_id', fileId: 'file_1', provider: 'fixture-provider' } }] }] }).tokens;
    assert.equal(owned, DEFAULT_UNREPORTED_CONTEXT_TOKENS);
    assert.ok(image({ type: 'url', url: 'ms://uploaded-image' }) >= REFERENCED_IMAGE_INPUT_TOKENS);
  });

  it('bounds state only the provider holds as a whole context, and never counts past one', () => {
    for (const held of [{ previousResponseId: 'resp_1' }, { conversation: { id: 'conv_1' } }, { prompt: { id: 'pmpt_1' } }]) {
      assert.equal(dispatchedInput({ input: 'go on', ...held }).tokens, DEFAULT_UNREPORTED_CONTEXT_TOKENS, JSON.stringify(held));
    }
    assert.ok(dispatchedInput({ input: 'go on', previousResponseId: null, conversation: null }).tokens < 100);
    const many = Array.from({ length: 5 }, () => ({ type: 'input_file', source: { type: 'file_id', fileId: 'file_1' } }));
    assert.equal(dispatchedInput({ input: many }).tokens, DEFAULT_UNREPORTED_CONTEXT_TOKENS);
  });

  it('walks a request of any depth without exhausting the stack', () => {
    let deep: unknown = 'leaf';
    for (let level = 0; level < 100_000; level += 1) deep = [deep];
    assert.equal(dispatchedInput(deep).tokens, 4);
  });
});
