import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatDelta } from '../types.js';
import { newStreamAccumulator, snapshotToChatResponse } from './stream-accumulator.js';

// Tests for the outbound provider-metadata lane on the CORE
// stream-accumulator. The lane rides `ChatDelta.providerMetadata`;
// the accumulator merges it shallow per-namespace, last-write-wins per key
// (the exact pattern used for `usage`); `snapshotToChatResponse` spreads it onto
// the synthesized response — which carries NO `.raw` (stream-raw deferral).

const META = { id: 'gen-1', provider: 'openai-compatible', model: 'or-auto' } as const;

describe('stream-accumulator: providerMetadata merge', () => {


  it('leaves providerMetadata undefined when no delta carries it', () => {
    const acc = newStreamAccumulator();
    acc.accumulate({ text: 'hi' });
    assert.equal(acc.snapshot().providerMetadata, undefined);
  });

  it('replaces inner array/object values whole (complete values, not deep patch)', () => {
    const acc = newStreamAccumulator();
    acc.accumulate({ providerMetadata: { google: { safetyRatings: [{ category: 'A', probability: 'LOW' }] } } });
    acc.accumulate({ providerMetadata: { google: { safetyRatings: [{ category: 'B', probability: 'HIGH' }] } } });
    assert.deepEqual(acc.snapshot().providerMetadata, {
      google: { safetyRatings: [{ category: 'B', probability: 'HIGH' }] },
    });
  });
});

describe('snapshotToChatResponse: spreads providerMetadata, no .raw', () => {
  it('preserves an empty reasoning part when it carries replay state', () => {
    const acc = newStreamAccumulator();
    acc.accumulate({ reasoningSignature: 'opaque-signature' });
    const response = snapshotToChatResponse(acc.snapshot(), META);
    assert.equal(response.reasoning, '');
    assert.equal(response.reasoningSignature, 'opaque-signature');
  });

  it('preserves streamed refusal text as a distinct response semantic', () => {
    const acc = newStreamAccumulator();
    acc.accumulate({ refusal: 'I cannot' });
    acc.accumulate({ refusal: ' help.' });
    const response = snapshotToChatResponse(acc.snapshot(), META);
    assert.equal(response.text, '');
    assert.equal(response.refusal, 'I cannot help.');
  });

  it('spreads accumulated providerMetadata onto the synthesized response', () => {
    const acc = newStreamAccumulator();
    const deltas: ReadonlyArray<ChatDelta> = [
      { text: 'action items' },
      { finishReason: 'stop', usage: { inputTokens: 11, outputTokens: 4, totalTokens: 15 } },
      { providerMetadata: { synthetic: { provider: 'Anthropic', native_finish_reason: 'end_turn', cost: 0.00021 } } },
    ];
    for (const d of deltas) acc.accumulate(d);

    const response = snapshotToChatResponse(acc.snapshot(), META);
    assert.deepEqual(response.providerMetadata, {
      synthetic: { provider: 'Anthropic', native_finish_reason: 'end_turn', cost: 0.00021 },
    });
    assert.equal(response.raw, undefined);
  });


});
