import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { ProviderError } from '@tokedex/core';
import { FOLLOW_UP_RETRY_CASES, FOLLOW_UP_TURN_CASES } from './follow-up-retry.fixtures.js';
import { followUpRetryDecision, followUpRetryFailure, isFollowUpTurn } from './follow-up-retry.js';
import { MAX_NATIVE_CALLS_PER_REQUEST } from '../contracts/attempt-budget.js';
import {
  anthropicMessagesDialectBinding,
  googleGenerateContentDialectBinding,
  openAiChatDialectBinding,
  openAiResponsesDialectBinding,
} from '../serving/standard-bindings.js';
import type { DialectBinding } from '../serving/dialect-bindings.js';

const BINDINGS: Readonly<Record<string, DialectBinding>> = {
  'openai.chat-completions': openAiChatDialectBinding(),
  'openai.responses': openAiResponsesDialectBinding(),
  'anthropic.messages': anthropicMessagesDialectBinding(),
  'google.generate-content': googleGenerateContentDialectBinding(),
};

describe('follow-up turns', () => {
  for (const entry of FOLLOW_UP_TURN_CASES.canonical) {
    it(`a request is a follow-up turn when expected: ${entry.name}`, () => {
      assert.equal(isFollowUpTurn(entry.request as CanonicalResponseRequest, entry.continuation === true), entry.expected);
    });
  }

  for (const { clientDialectId, cases } of FOLLOW_UP_TURN_CASES.dialects) {
    for (const entry of cases) {
      it(`a ${clientDialectId} request is a follow-up turn when expected: ${entry.name}`, () => {
        const ingress = { publicModelId: entry.model, stream: false, semanticOperationId: 'chat.completions', nativeOperationId: 'fixture.create', requestContractId: 'google.generate-content.request.v1' };
        const request = BINDINGS[clientDialectId]!.codec.decode(entry.body, ingress);
        assert.equal(isFollowUpTurn(request), entry.expected);
      });
    }
  }
});

describe('the follow-up retry wait', () => {
  for (const entry of FOLLOW_UP_RETRY_CASES) {
    it(`decides the shared case: ${entry.name}`, () => {
      assert.deepEqual(followUpRetryDecision(entry), entry.expected);
    });
  }

  it('caps a request at sixteen native calls', () => {
    assert.equal(MAX_NATIVE_CALLS_PER_REQUEST, 16);
  });

  it('reads a provider failure as the decision does: its class, status, marks and Retry-After', () => {
    const data = new ProviderError({
      kind: 'Provider', subkind: 'RateLimit', provider: 'fixture', model: 'fixture-model', statusCode: 429, message: 'slow down',
      credentialFault: true, retryAfterMs: 250,
    }).data;
    assert.deepEqual(followUpRetryFailure(data, 'rate-limited'), {
      class: 'rate-limited', statusCode: 429, subkind: 'RateLimit', credentialFault: true, retryAfterMs: 250,
    });
    // A class the decision does not retry reads as none.
    assert.equal(followUpRetryFailure(data, undefined).class, null);
    assert.deepEqual(followUpRetryFailure({ kind: 'Network', subkind: 'Timeout', provider: 'fixture', model: 'fixture-model', message: 'slow' }, 'timeout'), { class: 'timeout' });
  });
});
