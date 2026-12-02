import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { readAnthropicFallbackMessageObservation, readAnthropicFallbackStreamObservation } from './fallback-observation.js';

function message() {
  return { id: 'message', type: 'message', role: 'assistant', model: 'primary', content: [{ type: 'text', text: 'output excluded from evidence' }], stop_reason: 'refusal', stop_sequence: null, stop_details: { type: 'refusal', fallback_credit_token: 'opaque-token-excluded-from-evidence', fallback_has_prefill_claim: false }, usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: null, iterations: null, fallback_credit: null } };
}
describe('selected native fallback observations', () => {
  it('captures only typed boundaries and ignores ordinary content and pings', () => {
    const block = { type: 'fallback', from: { model: 'primary' }, to: { model: 'target' }, trigger: { type: 'refusal', category: 'general_harms' } };
    const observed = readAnthropicFallbackStreamObservation({ type: 'content_block_start', index: 2, content_block: block });
    assert.deepEqual(structuredClone(observed), { kind: 'boundary', index: 2, block });
    block.to.model = 'mutated';
    assert.equal(observed?.kind === 'boundary' && (observed.block.to as Record<string, unknown>).model, 'target');
    assert.equal(readAnthropicFallbackStreamObservation({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }), undefined);
    assert.equal(readAnthropicFallbackStreamObservation({ type: 'ping' }), undefined);
  });
  it('rejects malformed native shapes with fixed diagnostics', () => {
    const raw = message();
    (raw.usage as Record<string, unknown>)['iterations'] = [{ type: 'fallback_message', model: 'opaque-secret-like-provider-model', input_tokens: 0, output_tokens: 'bad' }];
    assert.throws(() => readAnthropicFallbackMessageObservation(raw), (error: unknown) => error instanceof TypeError && !error.message.includes('opaque-secret-like-provider-model'));
    assert.throws(() => readAnthropicFallbackStreamObservation({ type: 'content_block_start', index: 0, content_block: { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } } }), /trigger/);
  });
});
