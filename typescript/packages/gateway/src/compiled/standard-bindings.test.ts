import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ModelInvocationResult, OutputItem } from '@tokedex/core/ir';
import { compiledAnthropicMessagesBinding, compiledOpenAiChatBinding, dialectErrorEncodings, type GatewayDialectBinding } from './standard-bindings.js';
import type { CompiledPublicError } from './errors.js';

test('compiled Anthropic binding uses the native ordered codec, not the legacy Chat bridge', () => {
  const binding = compiledAnthropicMessagesBinding();
  const decoded = binding.codec.decode({
    model: 'claude-public', max_tokens: 128,
    messages: [
      { role: 'user', content: 'Weather?' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'Lookup.', signature: 'signed' },
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'tool_use', id: 'weather_1', name: 'weather', input: { city: 'Tokyo' } },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'weather_1', content: '22C' }] },
    ],
  });
  if (!Array.isArray(decoded.input)) throw new Error('expected canonical history items');
  const [, signed, redacted, call, output] = decoded.input;
  if (signed?.type !== 'reasoning' || redacted?.type !== 'reasoning' || call?.type !== 'function_call' || output?.type !== 'function_call_output') throw new Error('expected native ordered history');
  assert.equal(signed.assistantMessageId, redacted.assistantMessageId);
  assert.equal(redacted.assistantMessageId, call.assistantMessageId);
  assert.deepEqual(redacted.providerState, [{ type: 'anthropic.redacted_thinking', data: 'opaque' }]);
  assert.equal(output.callId, call.callId);

  const responseOutput = decoded.input.filter((item): item is Extract<OutputItem, { assistantMessageId: string }> =>
    item.type === 'reasoning' || item.type === 'function_call' || (item.type === 'message' && item.role === 'assistant'),
  );
  const result: ModelInvocationResult = {
    responses: [{
      id: 'r', object: 'response', provider: 'anthropic', model: 'private', createdAt: 0, status: 'completed',
      output: responseOutput, usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, termination: { reason: 'tool_calls' },
    }],
    coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
  };
  const wire = binding.codec.encode(result, 'claude-public') as { readonly content: readonly unknown[]; readonly model: string };
  assert.equal(wire.model, 'claude-public');
  assert.deepEqual(wire.content, [
    { type: 'thinking', thinking: 'Lookup.', signature: 'signed' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'tool_use', id: 'weather_1', name: 'weather', input: { city: 'Tokyo' } },
  ]);
});


const SAFE_ERROR: CompiledPublicError = { status: 400, code: 'invalid_request', message: 'invalid request' };

test('the gateway captures each dialect\'s error encoding once, so a caller\'s later replacement changes nothing', () => {
  const errors = {
    suffix: 'initial',
    encode() { return { suffix: this.suffix }; },
    stream() { return [`error:${this.suffix}`]; },
  };
  const captured = dialectErrorEncodings([{ ...compiledOpenAiChatBinding(), errors }]).get('openai.chat-completions');
  assert.ok(captured);
  errors.suffix = 'rotated';
  errors.encode = () => { throw new Error('caller-controlled error encoder'); };
  errors.stream = () => { throw new Error('caller-controlled stream error encoder'); };
  assert.deepEqual(captured.encode?.(SAFE_ERROR), { suffix: 'rotated' });
  assert.deepEqual(captured.stream?.(SAFE_ERROR), ['error:rotated']);
});

test('a streaming binding without a stream error encoder is refused', () => {
  const { errors: _errors, ...bare } = compiledOpenAiChatBinding();
  assert.throws(() => dialectErrorEncodings([bare as GatewayDialectBinding]), /streaming binding a stream encoder/u);
});

test('two bindings for one dialect must share one error encoding', () => {
  const chat = compiledOpenAiChatBinding();
  assert.equal(dialectErrorEncodings([chat, compiledOpenAiChatBinding()]).size, 1);
  assert.throws(
    () => dialectErrorEncodings([chat, { ...chat, errors: { stream: () => [] } }]),
    /share one error encoding/u,
  );
});
