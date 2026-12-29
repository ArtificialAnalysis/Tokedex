import assert from 'node:assert/strict';
import { test } from 'vitest';

import type { InputItem } from '@tokedex/core/ir';

import { chatReasoningReplay, PLAIN_REASONING_ENVELOPE, plainReasoningEnvelope, plainReasoningText } from './provider/reasoning-replay.js';

const TEXT = 'über thought';

function item(encryptedContent: string, itemId = 'rs_1', text?: string): InputItem {
  return {
    type: 'reasoning',
    id: 'rs_1',
    assistantMessageId: 'msg_1',
    content: text === undefined ? [] : [{ type: 'reasoning_text', text }],
    summary: [],
    encryptedContent,
    providerState: [{ type: 'openai.reasoning', itemId, encryptedContent }],
  };
}

test('the plain reasoning envelope reads back only its own canonical encoding', () => {
  const envelope = plainReasoningEnvelope(TEXT);
  assert.equal(plainReasoningText(envelope), TEXT);
  const payload = envelope.slice(PLAIN_REASONING_ENVELOPE.length);
  // 'YR==' decodes to 'a' like the canonical 'YQ==', with unused bits set.
  assert.equal(atob('YR=='), 'a');
  assert.equal(plainReasoningText(`${PLAIN_REASONING_ENVELOPE}YQ==`), 'a');
  assert.equal(plainReasoningText(`${PLAIN_REASONING_ENVELOPE}YR==`), undefined);
  assert.equal(plainReasoningText(`${PLAIN_REASONING_ENVELOPE}${btoa('\xff\xfe')}`), undefined, 'invalid UTF-8');
  assert.equal(plainReasoningText(`tokedex.plain-reasoning.v2:${payload}`), undefined, 'wrong prefix');
  assert.equal(plainReasoningText(`${PLAIN_REASONING_ENVELOPE}not base64!`), undefined);
});

test('a Chat target replays an envelope only from its own reasoning item', () => {
  const envelope = plainReasoningEnvelope(TEXT);
  assert.deepEqual(chatReasoningReplay(item(envelope), true), { text: TEXT });
  assert.deepEqual(chatReasoningReplay(item(envelope, 'rs_1', TEXT), true), { text: TEXT });
  assert.equal(chatReasoningReplay(item(envelope, 'rs_1', 'other'), true), 'mismatch');
  assert.equal(chatReasoningReplay(item(envelope, 'rs_other'), true), undefined);
  assert.equal(chatReasoningReplay(item(envelope), false), undefined);
});
