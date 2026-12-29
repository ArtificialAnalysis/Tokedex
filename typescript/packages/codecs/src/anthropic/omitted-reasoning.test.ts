import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { fidelityDecision, providerEgressContext, type CanonicalResponseRequest } from '@tokedex/core/ir';

import { analyzeAnthropicRequest } from './provider/analyze-request.js';
import { ANTHROPIC_MESSAGES_PROFILE } from './provider/profile.js';
import { encodeAnthropicRequest } from './provider/encode-request.js';
import { decodeCompiledAnthropicRequest } from './native/decode-request.js';
import { rehydrateCompiledAnthropicRequest } from './native/rehydrate-request.js';
import type { AnthropicMessagesWire } from './messages-wire.js';
import { toNative } from './translator.js';

// A model that does not think unless asked: its reviewed record says what to
// send when the request names no thinking mode.
const QUIET: AnthropicMessagesWire = { midConversationSystem: 'absent', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'accepted' };
const DEFAULTED: AnthropicMessagesWire = { ...QUIET, omittedReasoning: 'adaptive' };
const MODEL = 'fixture-quiet-model';

function encode(request: Omit<CanonicalResponseRequest, 'model' | 'input'>, wire: AnthropicMessagesWire): Record<string, unknown> {
  const canonical: CanonicalResponseRequest = { model: MODEL, input: 'Add 2 and 3.', maxOutputTokens: 1024, ...request };
  const report = analyzeAnthropicRequest(canonical, ANTHROPIC_MESSAGES_PROFILE, 'strict', wire);
  const context = providerEgressContext(ANTHROPIC_MESSAGES_PROFILE, 'https://example.invalid', undefined, fidelityDecision(ANTHROPIC_MESSAGES_PROFILE, report), 64_000);
  return encodeAnthropicRequest(canonical, context, wire);
}

describe('omittedReasoning: adaptive', () => {

  it('turns thinking on for an effort-only request, beside the effort', () => {
    const body = encode({ reasoning: { effort: 'high' } }, DEFAULTED);
    assert.deepEqual(body['thinking'], { type: 'adaptive' });
    assert.deepEqual(body['output_config'], { effort: 'high' });
    assert.equal(encode({ reasoning: { effort: 'high' } }, QUIET)['thinking'], undefined);
  });



  it('applies on the legacy Chat translation when reasoning is absent', () => {
    const request = { model: MODEL, messages: [{ role: 'user' as const, content: 'Add 2 and 3.' }] };
    assert.deepEqual(toNative(request, DEFAULTED).thinking, { type: 'adaptive' });
    assert.equal(toNative(request, QUIET).thinking, undefined);
  });

  it('adds adaptive thinking to a preserved native body that has none, and keeps a stated one', () => {
    const association = { clientDialectId: 'anthropic.messages', requestContractId: 'anthropic.messages.request.v2' } as const;
    const plain = { model: MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'Add 2 and 3.' }] };
    const rehydrate = (body: Record<string, unknown>, wire: AnthropicMessagesWire) =>
      rehydrateCompiledAnthropicRequest(decodeCompiledAnthropicRequest(body, association), association, MODEL, undefined, wire);
    assert.deepEqual(rehydrate(plain, DEFAULTED)['thinking'], { type: 'adaptive' });
    assert.equal(rehydrate(plain, QUIET)['thinking'], undefined);
    const effortOnly = { ...plain, output_config: { effort: 'high' } };
    assert.deepEqual(rehydrate(effortOnly, DEFAULTED)['thinking'], { type: 'adaptive' });
    const disabled = { ...plain, thinking: { type: 'disabled' } };
    assert.deepEqual(rehydrate(disabled, DEFAULTED)['thinking'], { type: 'disabled' });
  });
});
