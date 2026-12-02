import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatDelta } from '@tokedex/core';

import { collectText } from './collect-text.js';

async function* asyncIter(deltas: ReadonlyArray<ChatDelta>): AsyncIterable<ChatDelta> {
  for (const d of deltas) yield d;
}

describe('collectText()', () => {


  it('propagates an error thrown by the source stream (after partial text)', async () => {
    async function* throwingIter(): AsyncIterable<ChatDelta> {
      yield { text: 'partial' };
      throw new Error('source stream exploded');
    }
    await assert.rejects(collectText(throwingIter()), /source stream exploded/);
  });

  it('ignores non-text deltas (toolCallDelta, reasoning, finishReason, usage)', async () => {
    const text = await collectText(
      asyncIter([
        { reasoning: 'thinking…' },
        { text: 'a' },
        { toolCallDelta: { index: 0, id: 'call_x', name: 'noop', argumentsChunk: '{}' } },
        { text: 'b' },
        { finishReason: 'stop' },
        { usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      ])
    );
    assert.equal(text, 'ab');
  });
});
