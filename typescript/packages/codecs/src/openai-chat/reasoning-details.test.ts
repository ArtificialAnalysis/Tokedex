import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { OutputItem } from '@tokedex/core/ir';
import { reasoningOrigin, withReasoningOrigin } from '../shared/reasoning-origin.js';
import { chatReasoningCarrier, chatReasoningDetailItems } from './reasoning-details.js';
import { canonicalizeCompiledOpenAiChatRequest } from './sdk/reasoning-echo.js';

const origin = { provider: 'invented-provider', continuationDomain: 'invented.conversation', model: 'invented-model' };
const tokedex = { provider: origin.provider, continuation_domain: origin.continuationDomain, model: origin.model };
const ciphertext = 'opaque-λ-"-\\-bytes';

test('encrypted Responses reasoning round-trips through reasoning_details with its origin', () => {
  const item: OutputItem = withReasoningOrigin({
    type: 'reasoning', id: 'rs_invented', assistantMessageId: 'msg_invented',
    content: [], summary: [{ type: 'summary_text', text: 'Plan.' }], encryptedContent: ciphertext,
  }, origin);
  const { item: visible, details } = chatReasoningCarrier(item, 3);
  assert.deepEqual(visible, { type: 'reasoning', id: 'rs_invented', assistantMessageId: 'msg_invented', content: [], summary: [{ type: 'summary_text', text: 'Plan.' }] });
  assert.deepEqual(details, [
    { type: 'reasoning.summary', id: 'rs_invented', format: 'openai-responses-v1', summary: 'Plan.', index: 3, tokedex },
    { type: 'reasoning.encrypted', id: 'rs_invented', format: 'openai-responses-v1', data: ciphertext, index: 4, tokedex },
  ]);
  const [decoded, ...rest] = chatReasoningDetailItems(structuredClone(details), '$.messages[1].reasoning_details', 'msg_echo')!;
  assert.equal(rest.length, 0);
  assert.deepEqual(reasoningOrigin(decoded!), origin);
  assert.equal(decoded!.encryptedContent, ciphertext);
  assert.deepEqual(decoded!.providerState, [{ type: 'openai.reasoning', itemId: 'rs_invented', encryptedContent: ciphertext }]);
  assert.deepEqual(decoded!.summary, [{ type: 'summary_text', text: 'Plan.' }]);
});

test('Anthropic signed and redacted thinking round-trip through reasoning_details', () => {
  const signed: OutputItem = withReasoningOrigin({ type: 'reasoning', id: 'rs_a', assistantMessageId: 'm', content: [{ type: 'reasoning_text', text: 'Thought.' }], summary: [],
    providerState: [{ type: 'anthropic.thinking', signature: ciphertext }] }, origin);
  const redacted: OutputItem = withReasoningOrigin({ type: 'reasoning', id: 'rs_b', assistantMessageId: 'm', content: [], summary: [],
    providerState: [{ type: 'anthropic.redacted_thinking', data: 'redacted-opaque' }] }, origin);
  const details = [chatReasoningCarrier(signed, 0), chatReasoningCarrier(redacted, 1)].flatMap((view) => view.details);
  assert.deepEqual(details, [
    { type: 'reasoning.text', format: 'anthropic-claude-v1', text: 'Thought.', signature: ciphertext, index: 0, tokedex },
    { type: 'reasoning.encrypted', format: 'anthropic-claude-v1', data: 'redacted-opaque', index: 1, tokedex },
  ]);
  const decoded = chatReasoningDetailItems(details, '$', 'm')!;
  assert.deepEqual(decoded.map((item) => item.providerState), [
    [{ type: 'anthropic.thinking', signature: ciphertext }],
    [{ type: 'anthropic.redacted_thinking', data: 'redacted-opaque' }],
  ]);
});




test('the Chat cross-dialect projection admits only the exact state a carrier decodes to', () => {
  const carried = withReasoningOrigin({ type: 'reasoning' as const, id: 'rs_invented', assistantMessageId: 'msg_invented', content: [], summary: [],
    encryptedContent: ciphertext, providerState: [{ type: 'openai.reasoning' as const, itemId: 'rs_invented', encryptedContent: ciphertext }] }, origin);
  const admitted = canonicalizeCompiledOpenAiChatRequest({ model: 'invented-public', input: [carried] });
  assert.deepEqual(admitted.input, [{ type: 'reasoning', id: 'rs_invented', assistantMessageId: 'msg_invented', content: [], summary: [],
    encryptedContent: ciphertext, providerState: [{ type: 'openai.reasoning', itemId: 'rs_invented', encryptedContent: ciphertext }] }]);
  for (const item of [
    { ...carried, providerState: [{ type: 'openai.reasoning' as const, itemId: 'rs_other', encryptedContent: ciphertext }] },
    { ...carried, providerState: [{ type: 'xai.reasoning' as const, encryptedContent: ciphertext }] },
    { ...carried, encryptedContent: undefined, providerState: [{ type: 'minimax.thinking' as const, signature: 'x' }] },
  ]) assert.throws(() => canonicalizeCompiledOpenAiChatRequest({ model: 'invented-public', input: [item] as never }), /typed reasoning or tool replay state/u);
});
