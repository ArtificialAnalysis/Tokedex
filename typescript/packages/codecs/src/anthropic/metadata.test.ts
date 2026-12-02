import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { extractProviderMetadata } from './metadata.js';

// Tests for the CLIENT-direction metadata capture of the
// `@tokedex/codecs/anthropic` module — the Anthropic mirror of
// `openai-chat/metadata.ts`.
//
// `narrowAnthropicResponse` (parse.ts) NEVER reads
// `stop_sequence`, so it is GONE after the narrow even with `keepRaw`. The
// verbatim body is the only place a real `stop_sequence` (and the raw
// `stop_reason`) survives — so the capture must read off the verbatim `raw`,
// into a bag keyed under the HANDED namespace (route-blind; no `'anthropic'`
// baked in).

// Verbatim Anthropic Messages body where a stop SEQUENCE actually triggered:
// `stop_reason: 'stop_sequence'` with the matched `stop_sequence` string.

// The common case: a natural end-of-turn. `stop_reason` is present, but
// `stop_sequence` is null (no sequence triggered).
const END_TURN_RAW = {
  id: 'msg_def456',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-4-5',
  content: [{ type: 'text', text: 'full answer' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 9, output_tokens: 5 },
};

describe('anthropic extractProviderMetadata: captures stop_reason + stop_sequence off the verbatim body', () => {




  it('ignores a non-string stop_reason and a non-string stop_sequence', () => {
    const weird = { ...END_TURN_RAW, stop_reason: 42, stop_sequence: 7 };
    assert.equal(extractProviderMetadata(weird, 'anthropic'), undefined);
  });

  it('returns undefined for a non-object body', () => {
    assert.equal(extractProviderMetadata(null, 'anthropic'), undefined);
    assert.equal(extractProviderMetadata('nope', 'anthropic'), undefined);
  });
});
