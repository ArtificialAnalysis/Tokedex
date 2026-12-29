import assert from 'node:assert/strict';
import { test } from 'vitest';
import { reviewedAnthropicMessagesWire, withThinkingBudgetField, type AnthropicMessagesWire } from './messages-wire.js';
import { reviewedMessagesWire } from './messages-wire.fixtures.js';

test('a reviewed id or its reviewed alias resolves to the reviewed record, an explicit record wins, and an unreviewed id has none', () => {
  const haiku = reviewedMessagesWire('claude-haiku-4-5-20251001');
  assert.deepEqual(reviewedAnthropicMessagesWire('claude-haiku-4-5-20251001'), haiku);
  assert.deepEqual(reviewedAnthropicMessagesWire('claude-haiku-4-5'), haiku);
  assert.deepEqual(reviewedAnthropicMessagesWire('claude-haiku-4-5', reviewedMessagesWire('claude-opus-5')), reviewedMessagesWire('claude-opus-5'));
  assert.equal(reviewedAnthropicMessagesWire('private-haiku-deployment'), undefined);
});

test('a test input naming a shipped record a refresh removed fails by that name', () => {
  assert.throws(
    () => reviewedMessagesWire('fixture-anthropic-removed-model'),
    { message: 'shipped Anthropic wire record fixture-anthropic-removed-model missing: a refresh removed it, or it was never a shipped id; see kind shipped-input in scripts/shipped-reads/allow.json' },
  );
});

const WIRE: AnthropicMessagesWire = { midConversationSystem: 'accepted', thinkingBlock: 'accepted', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' };
const READS_FIELD: AnthropicMessagesWire = { ...WIRE, thinkingBudgetField: 'extra_params.thinking_token_budget' };
const BUDGETED = { model: 'fixture', thinking: { type: 'enabled', budget_tokens: 1024 } };

test('a manual thinking budget is repeated in the field its host reads, beside what the caller put there', () => {
  assert.deepEqual(withThinkingBudgetField(BUDGETED, READS_FIELD), { ...BUDGETED, extra_params: { thinking_token_budget: 1024 } });
  assert.deepEqual(withThinkingBudgetField({ ...BUDGETED, extra_params: { top_k: 4 } }, READS_FIELD), { ...BUDGETED, extra_params: { thinking_token_budget: 1024, top_k: 4 } });
  const stated = { ...BUDGETED, extra_params: { thinking_token_budget: 2048 } };
  assert.deepEqual(withThinkingBudgetField(stated, READS_FIELD), stated, 'a value the caller set there stands');
});

test('a body without a manual budget, or for a host that reads budget_tokens itself, is sent as it is', () => {
  for (const thinking of [undefined, { type: 'adaptive' }, { type: 'disabled' }]) {
    const body = { model: 'fixture', ...(thinking === undefined ? {} : { thinking }) };
    assert.equal(withThinkingBudgetField(body, READS_FIELD), body);
  }
  for (const wire of [WIRE, undefined]) assert.equal(withThinkingBudgetField(BUDGETED, wire), BUDGETED);
});
