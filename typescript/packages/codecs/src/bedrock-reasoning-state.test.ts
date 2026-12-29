import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  FidelityError,
  ProviderReplayStateSchema,
  createInvocationSecretRegistry,
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type IngressRequestContext,
  type CanonicalStreamEvent,
  type InputItem,
  type ModelInvocationResult,
  type OutputItem,
  type ProviderReplayState,
} from '@tokedex/core/ir';
import { publicRedactedThinkingData, publicRedactedThinkingState, publicThinkingSignature, publicThinkingState } from './anthropic/thinking-origin.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './anthropic/provider/profile.js';
import { encodeAnthropicRequest } from './anthropic/provider/encode-request.js';
import { decodeCompiledAnthropicRequest } from './anthropic/native/decode-request.js';
import { encodeCompiledAnthropicResponse } from './anthropic/native/encode-response.js';
import { rehydrateCompiledAnthropicRequest } from './anthropic/native/rehydrate-request.js';
import { createAnthropicPublicStreamProjector } from './anthropic/public-canonical.js';
import { chatReasoningCarrier, chatReasoningDetailItems } from './openai-chat/reasoning-details.js';
import { GEMINI_PROFILE } from './google/provider/profile.js';
import { encodeGeminiRequest } from './google/provider/encode-request.js';
import { OPENAI_RESPONSES_PROFILE } from './responses/provider/profile.js';
import { encodeResponsesRequest } from './responses/provider/encode-request.js';
import { decodeCanonicalResponsesRequest } from './responses/public/decode-request.js';
import { inputItemToWire } from './responses/public/input-items.js';
import { withReasoningOrigin } from './shared/reasoning-origin.js';

// Bedrock Converse reasoning replay state: its own provider-state members,
// carried by every public dialect in a named envelope, and never sent to
// another provider. Every value here is invented.

const SIGNED: ProviderReplayState = { type: 'bedrock.reasoning', signature: 'fixture-bedrock-signature' };
const REDACTED: ProviderReplayState = { type: 'bedrock.redacted_reasoning', data: 'Zml4dHVyZS1yZWRhY3RlZA==' };
const ORIGIN = { provider: 'fixture-bedrock', continuationDomain: 'bedrock.converse.conversation', model: 'fixture-model' };

function reasoning(state: ProviderReplayState, text = 'fixture thought'): Extract<InputItem, { type: 'reasoning' }> {
  return {
    type: 'reasoning', id: 'rs_fixture', assistantMessageId: 'am_fixture',
    content: state.type === 'bedrock.redacted_reasoning' ? [] : [{ type: 'reasoning_text', text }], summary: [],
    providerState: [state] as never,
  };
}

describe('Bedrock reasoning replay state', () => {
  it('is a closed member pair: a signature is non-empty and redacted data is base64', () => {
    for (const state of [SIGNED, REDACTED]) assert.ok(ProviderReplayStateSchema.safeParse(state).success, state.type);
    for (const state of [
      { type: 'bedrock.reasoning', signature: '' },
      { type: 'bedrock.redacted_reasoning', data: '' },
      { type: 'bedrock.redacted_reasoning', data: 'not base64!' },
      { type: 'bedrock.reasoning', signature: 'x', extra: true },
    ]) assert.equal(ProviderReplayStateSchema.safeParse(state).success, false, JSON.stringify(state));
  });

  it('rides public Messages in its own envelopes, and a native signature in that namespace stays Anthropic', () => {
    const signature = publicThinkingSignature(SIGNED);
    assert.ok(signature.startsWith('tokedex.bedrock-reasoning.v1:'));
    assert.deepEqual(publicThinkingState(signature), SIGNED);
    // Opaque Anthropic bytes that look like the Bedrock carrier are escaped, so they come back as Anthropic's.
    const lookalike = { type: 'anthropic.thinking' as const, signature: 'tokedex.bedrock-reasoning.v1:"forged"' };
    assert.deepEqual(publicThinkingState(publicThinkingSignature(lookalike)), lookalike);
    assert.throws(() => publicThinkingState('tokedex.bedrock-reasoning.v1:not-json'));
    const data = publicRedactedThinkingData(REDACTED);
    assert.ok(data.startsWith('tokedex.bedrock-redacted-reasoning.v1:'));
    assert.deepEqual(publicRedactedThinkingState(data), REDACTED);
    assert.deepEqual(publicRedactedThinkingState('opaque-anthropic'), { type: 'anthropic.redacted_thinking', data: 'opaque-anthropic' });
    assert.throws(() => publicRedactedThinkingState('tokedex.bedrock-redacted-reasoning.v1:'));
  });

  it('rides public Chat reasoning_details in the bedrock-converse-v1 format and comes back unchanged', () => {
    for (const state of [SIGNED, REDACTED]) {
      const item = withReasoningOrigin({ ...reasoning(state), status: 'completed' } as never, ORIGIN);
      const { details } = chatReasoningCarrier(item, 0);
      assert.equal(details.length, 1, state.type);
      assert.equal(details[0]?.format, 'bedrock-converse-v1');
      const [back] = chatReasoningDetailItems(JSON.parse(JSON.stringify(details)), '$.reasoning_details', 'am_fixture') ?? [];
      assert.deepEqual(back?.providerState, [state]);
    }
  });


  it('is never sent to another provider: Anthropic, Gemini and OpenAI Responses refuse it at both fidelities', () => {
    for (const state of [SIGNED, REDACTED]) for (const policy of ['strict', 'best_effort'] as const) {
      const request: CanonicalResponseRequest = {
        model: 'fixture-target', maxOutputTokens: 64,
        input: [{ type: 'message', role: 'user', content: 'question' }, reasoning(state), { type: 'message', role: 'user', content: 'continue' }],
      };
      for (const [name, encode] of [
        ['anthropic', () => encodeAnthropicRequest(request, providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://example.invalid', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, fidelityReport(), policy)))],
        ['gemini', () => encodeGeminiRequest(request, providerEgressContext(GEMINI_PROFILE, 'https://example.invalid', undefined, fidelityDecision(GEMINI_PROFILE, fidelityReport(), policy)))],
        ['responses', () => encodeResponsesRequest(request, providerEgressContext(OPENAI_RESPONSES_PROFILE, 'https://example.invalid', undefined, fidelityDecision(OPENAI_RESPONSES_PROFILE, fidelityReport(), policy)))],
      ] as const) {
        assert.throws(encode, (error: unknown) => error instanceof FidelityError, `${name} ${state.type} ${policy}`);
      }
    }
  });

  it('keeps native Anthropic redacted bytes that look like the Bedrock carrier Anthropic, through public Messages and back to native', () => {
    for (const data of ['tokedex.bedrock-redacted-reasoning.v1:cmVkYWN0ZWQ=', 'tokedex.anthropic-redacted-thinking.v1:"inner"']) {
      const output: OutputItem[] = [
        { type: 'reasoning', id: 'rs_native', assistantMessageId: 'am_native', status: 'completed', content: [], summary: [], providerState: [{ type: 'anthropic.redacted_thinking', data }] },
        { type: 'message', id: 'msg_native', role: 'assistant', assistantMessageId: 'am_native', status: 'completed', content: [{ type: 'output_text', text: 'answer', annotations: [] }] },
      ];
      const result: ModelInvocationResult = {
        responses: [{ id: 'resp_native', object: 'response', provider: 'anthropic', model: 'fixture-model', createdAt: 0, status: 'completed', output, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, termination: { reason: 'stop' } }],
        coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }],
      };
      const wire = encodeCompiledAnthropicResponse(result, { id: 'msg_public', model: 'fixture-public' }) as { content: readonly Record<string, unknown>[] };
      const block = wire.content[0]!;
      assert.equal(block['type'], 'redacted_thinking');
      assert.ok(typeof block['data'] === 'string' && block['data'].startsWith('tokedex.anthropic-redacted-thinking.v1:'), JSON.stringify(block));
      const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
      const body = { model: 'fixture-public', max_tokens: 64, messages: [{ role: 'user', content: 'question' }, { role: 'assistant', content: wire.content }, { role: 'user', content: 'continue' }] };
      const decoded = decodeCompiledAnthropicRequest(body, association);
      assert.ok(Array.isArray(decoded.input));
      assert.deepEqual(decoded.input.find((item) => item.type === 'reasoning')?.providerState, [{ type: 'anthropic.redacted_thinking', data }]);
      const native = rehydrateCompiledAnthropicRequest({ ...decoded, model: 'fixture-upstream' }, association, 'fixture-upstream') as { messages: readonly { content: unknown }[] };
      assert.deepEqual((native.messages[1]!.content as readonly Record<string, unknown>[])[0], { type: 'redacted_thinking', data });
    }
  });

  it('refuses a Bedrock redacted envelope on the Anthropic preservation lane, and Bedrock data the shared schema refuses at every public decoder', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const body = (data: string) => ({ model: 'fixture-public', max_tokens: 64, messages: [{ role: 'user', content: 'question' }, { role: 'assistant', content: [{ type: 'redacted_thinking', data }] }, { role: 'user', content: 'continue' }] });
    const decoded = decodeCompiledAnthropicRequest(body('tokedex.bedrock-redacted-reasoning.v1:cmVkYWN0ZWQ='), association);
    assert.throws(() => rehydrateCompiledAnthropicRequest({ ...decoded, model: 'fixture-upstream' }, association, 'fixture-upstream'), FidelityError);
    for (const data of ['tokedex.bedrock-redacted-reasoning.v1:not base64!', 'tokedex.anthropic-redacted-thinking.v1:not-json', 'tokedex.anthropic-redacted-thinking.v2:x']) {
      assert.throws(() => decodeCompiledAnthropicRequest(body(data), association), /invalid Messages redacted thinking envelope|invalid Bedrock redacted reasoning envelope/, data);
    }
    assert.throws(() => chatReasoningDetailItems([{ tokedex: { provider: 'fixture-bedrock', continuation_domain: 'bedrock.converse.conversation', model: 'fixture-model' }, type: 'reasoning.encrypted', format: 'bedrock-converse-v1', data: 'not base64!' }], '$.reasoning_details', 'am_fixture'), /invalid Bedrock redacted reasoning data/);
    // The Anthropic arm stays opaque.
    assert.deepEqual(chatReasoningDetailItems([{ tokedex: { provider: 'fixture-bedrock', continuation_domain: 'bedrock.converse.conversation', model: 'fixture-model' }, type: 'reasoning.encrypted', format: 'anthropic-claude-v1', data: 'not base64!' }], '$.reasoning_details', 'am_fixture')?.[0]?.providerState, [{ type: 'anthropic.redacted_thinking', data: 'not base64!' }]);
  });

  it('keeps OpenAI encrypted content that looks like a router envelope OpenAI through public Responses', () => {
    const ingress: IngressRequestContext = { dialect: 'openai.responses', clientProfile: 'openai-sdk', endpoint: '/v1/responses', transport: 'json', fidelityPolicy: 'strict', apiVersion: '2026-08-01' };
    for (const encryptedContent of ['tokedex.bedrock-reasoning.v1:abc', 'tokedex.anthropic-thinking.v1:abc', 'tokedex.opaque-encrypted-content.v1:"abc"']) {
      const item = {
        type: 'reasoning', id: 'rs_openai', assistantMessageId: 'am_openai', status: 'completed', content: [], summary: [], encryptedContent,
        providerState: [{ type: 'openai.reasoning', itemId: 'rs_openai', encryptedContent }],
      } as InputItem;
      const wire = inputItemToWire(item, '$.input[0]') as Record<string, unknown>;
      assert.ok(typeof wire['encrypted_content'] === 'string' && wire['encrypted_content'].startsWith('tokedex.opaque-encrypted-content.v1:'), JSON.stringify(wire));
      const sensitiveValues = createInvocationSecretRegistry(() => 'bedrock-reasoning-state-test');
      try {
        const { value } = decodeCanonicalResponsesRequest({ model: 'fixture', input: [{ role: 'user', content: 'hi' }, wire] }, { request: ingress, sensitiveValues });
        assert.ok(Array.isArray(value.request.input));
        const back = value.request.input.find((entry) => entry.type === 'reasoning');
        assert.equal(back?.type === 'reasoning' ? back.encryptedContent : undefined, encryptedContent);
        assert.deepEqual(back?.providerState, [{ type: 'openai.reasoning', itemId: 'rs_openai', encryptedContent }]);
      } finally {
        sensitiveValues.dispose();
      }
    }
    // Ordinary OpenAI ciphertext is not wrapped.
    assert.equal((inputItemToWire({ type: 'reasoning', id: 'rs_openai', assistantMessageId: 'am', content: [], summary: [], encryptedContent: 'gAAAA' }, '$') as Record<string, unknown>)['encrypted_content'], 'gAAAA');
  });

  describe('streams redacted reasoning that arrives after its item opens as one complete public Messages block', () => {
    const base = { id: 'resp_stream', object: 'response', provider: 'fixture', model: 'fixture-model', createdAt: 1, status: 'in_progress', output: [] } as const;
    const empty = { type: 'reasoning', id: 'rs_late', assistantMessageId: 'am_late', status: 'in_progress', content: [], summary: [] } as const;
    const run = (events: readonly CanonicalStreamEvent[]) => {
      const projector = createAnthropicPublicStreamProjector();
      return events.flatMap((event) => projector.project({ responseIndex: 0, inputIndex: 0, candidateIndex: 0, event }))
        .map((frame) => JSON.parse(/^event: [^\n]+\ndata: (.+)\n\n$/s.exec(frame)![1]!) as Record<string, unknown>);
    };
    const created: CanonicalStreamEvent = { type: 'response.created', sequenceNumber: 0, responseId: 'resp_stream', response: base };
    const added: CanonicalStreamEvent = { type: 'response.output_item.added', sequenceNumber: 1, responseId: 'resp_stream', outputIndex: 0, item: empty as never };
    const done = (state?: ProviderReplayState): CanonicalStreamEvent => ({ type: 'response.output_item.done', sequenceNumber: 3, responseId: 'resp_stream', outputIndex: 0, item: { ...empty, status: 'completed', ...(state === undefined ? {} : { providerState: [state] }) } as never });
    const late = (state: ProviderReplayState): CanonicalStreamEvent => ({ type: 'response.provider_replay_state.added', sequenceNumber: 2, responseId: 'resp_stream', itemId: 'rs_late', outputIndex: 0, state });
    const expected = (data: string) => [
      { type: 'message_start' },
      { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data } },
      { type: 'content_block_stop', index: 0 },
    ];
    const shape = (frames: readonly Record<string, unknown>[]) => frames.map((frame) => frame['type'] === 'message_start' ? { type: 'message_start' } : frame);
    for (const state of [REDACTED, { type: 'anthropic.redacted_thinking', data: 'opaque-anthropic' } as const]) {
      const data = publicRedactedThinkingData(state);
      const text: CanonicalStreamEvent = { type: 'response.reasoning_text.delta', sequenceNumber: 2, responseId: 'resp_stream', itemId: 'rs_late', outputIndex: 0, contentIndex: 0, delta: 'thought' } as never;
      const signature = late({ type: 'anthropic.thinking', signature: 'fixture-signature' });
      it(`${state.type} only on the done item after reasoning text or a signature is refused`, () => {
        assert.throws(() => run([created, added, text, done(state)]), FidelityError);
        assert.throws(() => run([created, added, signature, done(state)]), FidelityError);
      });
      it(`${state.type} opened with the item closes on a done item with the same data, and a different one is refused`, () => {
        const withState: CanonicalStreamEvent = { ...added, item: { ...empty, providerState: [state] } } as never;
        assert.deepEqual(shape(run([created, withState, done(state)])), expected(data));
        assert.deepEqual(shape(run([created, added, late(state), done(state)])), expected(data));
        const other = state.type === 'bedrock.redacted_reasoning' ? { ...state, data: 'b3RoZXI=' } : { ...state, data: 'other-opaque' };
        assert.throws(() => run([created, withState, done(other)]), FidelityError);
      });
    }
  });
});
