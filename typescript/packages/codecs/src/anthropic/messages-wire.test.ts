import assert from 'node:assert/strict';
import { test } from 'vitest';
import { reviewedAnthropicMessagesWire } from './messages-wire.js';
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
