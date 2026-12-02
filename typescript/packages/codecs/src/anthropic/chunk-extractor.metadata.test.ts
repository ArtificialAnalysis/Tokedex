import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import { anthropicChunkExtractor, type AnthropicRawEvent } from './chunk-extractor.js';

// Tests for the STREAM-path mirror of
// the non-stream metadata lane. The non-stream codec reads the raw `stop_reason`
// + real `stop_sequence` off the verbatim body into `providerMetadata[ns]`
// (metadata.ts / metadata.test.ts). On the STREAM path those same two fields
// arrive on the Anthropic `message_delta` event — `handleMessageDelta` already
// reads `delta.stop_reason` for `finishReason` (chunk-extractor.ts:181) but
// THROWS THE RAW VALUE AWAY and never reads `stop_sequence`. This pins the codec
// also surfacing the raw `{ stop_reason, stop_sequence }` into the lane as a
// `ChatDelta.providerMetadata` emit (ZERO @tokedex/core change — the field
// already exists and the stream accumulator already merges it).
//
// SEMANTICS mirror the non-stream client.metadata.test.ts EXACTLY:
//   • raw `stop_reason` ALWAYS carried (the value the FinishReason collapse loses);
//   • `stop_sequence` ONLY when a non-null string (null is the common-path default).
//
// NAMESPACE: the `ChunkExtractor`
// interface takes no namespace, so the codec emits under its OWN provider-native
// `'anthropic'` key here (the codec may name its own dialect — exactly as it
// hardcodes the `stop_reason`/`stop_sequence` FIELD names). Keeping the lane
// CONSISTENT with the non-stream CONFIGURED namespace (for example,
// `metadataNamespace: 'synthetic'`) requires a re-key in the provider CLIENT. These
// extractor-level tests assert the provider-native key only.

function collect(events: ReadonlyArray<AnthropicRawEvent>) {
  const state = anthropicChunkExtractor.newState();
  const deltas = [];
  for (const e of events) {
    for (const d of anthropicChunkExtractor.extract(e, state)) deltas.push(d);
  }
  for (const d of anthropicChunkExtractor.finalize(state)) deltas.push(d);
  return deltas;
}

const messageStart: AnthropicRawEvent = {
  event: 'message_start',
  data: { type: 'message_start', message: { usage: { input_tokens: 8 } } },
};

describe('anthropic chunk extractor: stream metadata lane', () => {
  test('a stop SEQUENCE message_delta emits providerMetadata with the raw stop_reason + real stop_sequence', () => {
    const deltas = collect([
      messageStart,
      {
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: 'stop_sequence', stop_sequence: 'END' },
          usage: { output_tokens: 2 },
        },
      },
    ]);

    // The lane carries the verbatim fidelity the FinishReason collapse drops.
    const laneDelta = deltas.find((d) => d.providerMetadata !== undefined);
    assert.ok(laneDelta, 'message_delta emits a providerMetadata delta');
    assert.deepEqual(laneDelta?.providerMetadata, {
      anthropic: { stop_reason: 'stop_sequence', stop_sequence: 'END' },
    });

    // Strictly ADDITIVE: the canonical finishReason + usage still flow.
    assert.equal(
      deltas.find((d) => d.finishReason !== undefined)?.finishReason,
      'stop',
      'stop_sequence still collapses to the canonical finishReason'
    );
    assert.ok(deltas.find((d) => d.usage !== undefined)?.usage, 'final usage still flows');
  });

  test('common end_turn message_delta: lane carries the raw stop_reason; null stop_sequence is omitted', () => {
    const deltas = collect([
      messageStart,
      {
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 3 },
        },
      },
    ]);

    const laneDelta = deltas.find((d) => d.providerMetadata !== undefined);
    assert.ok(laneDelta, 'message_delta emits a providerMetadata delta on the common path too');
    assert.deepEqual(laneDelta?.providerMetadata, { anthropic: { stop_reason: 'end_turn' } });
  });
});
