import assert from 'node:assert/strict';
import { test } from 'vitest';
import { assertCanonicalResponseRequest, createInvocationSecretRegistry, fidelityDecision, fidelityReport, providerEgressContext } from '@tokedex/core/ir';
import { publicOpenAiReasoningCarrier, publicThinkingSignature, publicThinkingState } from './thinking-origin.js';
import { compiledAnthropicRequestHeaders } from './native/request-state.js';
import { decodeCompiledAnthropicRequest } from './native/decode-request.js';
import { encodeCompiledAnthropicResponse } from './native/encode-response.js';
import { omitCompiledAnthropicReasoning } from './native/reasoning.js';
import { rehydrateCompiledAnthropicRequest } from './native/rehydrate-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { analyzeAnthropicRequest } from './provider/analyze-request.js';
import { decodeAnthropicResponse } from './provider/decode-response.js';
import { encodeAnthropicRequest } from './provider/encode-request.js';
import { decodeCanonicalResponsesRequest } from '../responses/public/decode-request.js';
import { encodeCanonicalResponsesResponse } from '../responses/public/encode-response.js';

const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' };
const wire = { midConversationSystem: 'accepted', thinkingBlock: 'accepted', adaptiveThinking: 'absent', outputEffort: 'absent', disabledThinking: 'accepted' } as const;
const signature = 'opaque-λ-"-\\-bytes';
const envelope = publicThinkingSignature({ type: 'minimax.thinking', signature });
const body = {
  model: 'fixture-origin-model', max_tokens: 100, fixture_extra: { retained: true },
  messages: [
    { role: 'user', content: 'visible question' },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'foreign text', signature: 'raw-anthropic' },
      { type: 'thinking', thinking: '', signature: envelope },
      { type: 'text', text: 'visible answer' },
      { type: 'tool_use', id: 'call_fixture', name: 'weather', input: { city: 'Oslo' } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_fixture', content: 'sunny' }] },
  ],
};

test('Messages thinking carrier is versioned, exact, and refuses malformed outer claims', () => {
  assert.equal(publicThinkingSignature({ type: 'anthropic.thinking', signature }), signature);
  assert.deepEqual(publicThinkingState(signature), { type: 'anthropic.thinking', signature });
  assert.deepEqual(publicThinkingState(envelope), { type: 'minimax.thinking', signature });
  assert.equal(publicThinkingState(''), undefined);
  for (const value of ['tokedex.minimax-thinking.v2:abc', 'tokedex.minimax-thinking.v1:', 'tokedex.minimax-thinking.v1:""', 'tokedex.minimax-thinking.v1:{}',
    'tokedex.anthropic-thinking.v2:abc', 'tokedex.anthropic-thinking.v1:', 'tokedex.anthropic-thinking.v1:""', 'tokedex.anthropic-thinking.v1:{}']) {
    assert.throws(() => publicThinkingState(value), /invalid .* origin envelope/u);
  }
});

test('Messages escapes reserved-looking native signature bytes without changing origin', () => {
  for (const origin of ['anthropic', 'minimax'] as const) for (const raw of [
    'tokedex.minimax-thinking.v1:"opaque-inner"',
    'tokedex.anthropic-thinking.v1:"opaque-inner"',
    'tokedex.minimax-thinking.v2:malformed-looking-native-bytes',
    'tokedex.anthropic-thinking.v1:{}',
    `${envelope}\u0000"\\λ`,
  ]) {
    const state = { type: origin === 'minimax' ? 'minimax.thinking' as const : 'anthropic.thinking' as const, signature: raw };
    const publicSignature = publicThinkingSignature(state);
    assert.deepEqual(publicThinkingState(publicSignature), state);
    assert.notEqual(publicThinkingSignature({ type: 'anthropic.thinking', signature: raw }), publicThinkingSignature({ type: 'minimax.thinking', signature: raw }));
    const response = decodeAnthropicResponse({ id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'thinking', thinking: 'native thought', signature: raw }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'resp_fixture' }, origin);
    const publicResponse = encodeCompiledAnthropicResponse(response, { id: 'msg_public', model: body.model });
    const request = decodeCompiledAnthropicRequest({ model: body.model, max_tokens: 100, messages: [{ role: 'assistant', content: publicResponse.content }] }, association);
    assertCanonicalResponseRequest(request);
    assert.ok(Array.isArray(request.input));
    assert.deepEqual(request.input[0]?.providerState, [state]);
    const native = rehydrateCompiledAnthropicRequest(request, association, body.model, undefined, wire, origin);
    assert.deepEqual(native.messages, [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'native thought', signature: raw }] }]);
  }
});

test('native Messages omission verifies integrity and never reinjects retained foreign bytes', () => {
  const request = decodeCompiledAnthropicRequest(body, association);
  assertCanonicalResponseRequest(request);
  assert.ok(Array.isArray(request.input));
  const input = request.input.filter((item) => item.type !== 'reasoning' || item.providerState?.[0]?.type !== 'anthropic.thinking');
  const omitted = omitCompiledAnthropicReasoning(request, input);
  const native = rehydrateCompiledAnthropicRequest(omitted, association, body.model, undefined, wire, 'minimax');
  assert.deepEqual(native, { ...body, messages: [body.messages[0], { role: 'assistant', content: [
    { type: 'thinking', thinking: '', signature }, ...body.messages[1]!.content.slice(2),
  ] }, body.messages[2]] });
  assert.ok(!JSON.stringify(native).includes('foreign text'));
  assert.ok(!JSON.stringify(native).includes('raw-anthropic'));
  assert.throws(() => rehydrateCompiledAnthropicRequest(omitted, association, body.model, undefined, wire, 'anthropic'), /foreign signed reasoning/u);
  assert.throws(() => omitCompiledAnthropicReasoning({ ...request, maxOutputTokens: 101 }, input), /integrity/u);
  assert.throws(() => omitCompiledAnthropicReasoning(request, [...input].reverse()), /integrity/u);
  assert.throws(() => rehydrateCompiledAnthropicRequest({ ...omitted, maxOutputTokens: 101 }, association, body.model, undefined, wire, 'minimax'), /integrity/u);
  assert.throws(() => rehydrateCompiledAnthropicRequest({ ...request, input }, association, body.model, undefined, wire, 'minimax'), /integrity/u);
});

test('native Messages history omission retains the admitted thinking updates beta', () => {
  const beta = 'thinking-display-updates-2026-08-18';
  const thinking = { type: 'adaptive', display: 'updates' };
  const request = decodeCompiledAnthropicRequest({ ...body, thinking }, association, new Headers({ 'anthropic-beta': beta }));
  assert.ok(Array.isArray(request.input));
  const omitted = omitCompiledAnthropicReasoning(request, request.input.filter((item) => item.type !== 'reasoning'));
  const native = rehydrateCompiledAnthropicRequest(omitted, association, body.model, undefined, { ...wire, adaptiveThinking: 'accepted' });
  assert.deepEqual(native.thinking, thinking);
  assert.deepEqual(compiledAnthropicRequestHeaders(omitted)?.betas, [beta]);
});

test('empty public signatures mint no state and unsigned thinking is not foreign', () => {
  const request = decodeCompiledAnthropicRequest({ model: body.model, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: '' }] }] }, association);
  assert.ok(Array.isArray(request.input));
  assert.equal(request.input[0]?.providerState, undefined);
});

test('Responses existing opaque carrier retains MiniMax origin and exact text for native replay', () => {
  const context = { profile: ANTHROPIC_MESSAGES_PROFILE, publicResponseIdFor: () => 'resp_fixture' };
  const decoded = decodeAnthropicResponse({ id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model,
    content: [{ type: 'thinking', thinking: 'native thought', signature }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }, context, 'minimax');
  const ingress = { dialect: 'openai.responses', clientProfile: 'test', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: 'test' } as const;
  const publicResponse = encodeCanonicalResponsesResponse(decoded, ingress);
  const secrets = createInvocationSecretRegistry();
  try {
    const request = decodeCanonicalResponsesRequest({ model: body.model, max_output_tokens: 100, input: publicResponse.output }, { request: ingress, sensitiveValues: secrets }).value.request;
    assertCanonicalResponseRequest(request);
    assert.ok(Array.isArray(request.input));
    assert.deepEqual(request.input[0]?.providerState, [{ type: 'minimax.thinking', signature }]);
    const egress = providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://fixture.invalid/messages', secrets, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, fidelityReport()));
    const native = encodeAnthropicRequest(request, egress, wire, 'minimax');
    assert.deepEqual(native.messages, [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'native thought', signature }] }]);
    assert.equal(analyzeAnthropicRequest(request, ANTHROPIC_MESSAGES_PROFILE, 'strict', wire, 'anthropic').fidelity, 'unsupported');
  } finally { secrets.dispose(); }
});


test('a native signature that looks like the Responses envelope is escaped and stays native', () => {
  const lookalike = 'tokedex.openai-reasoning.v1:{"model":"looks-routed"}';
  const escaped = publicThinkingSignature({ type: 'anthropic.thinking', signature: lookalike });
  assert.notEqual(escaped, lookalike);
  assert.deepEqual(publicThinkingState(escaped), { type: 'anthropic.thinking', signature: lookalike });
  assert.equal(publicOpenAiReasoningCarrier(escaped), undefined);
});
