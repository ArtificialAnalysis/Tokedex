import { describe, it } from 'vitest';
import assert from 'node:assert/strict';

import { createRouter, type ChatDelta, type ProviderClient } from '@tokedex/core';
import type { ProviderCapability } from '@tokedex/core/provider-utils';

import { streamText } from './stream-text.js';

const STREAM_CAP: ReadonlySet<ProviderCapability> = new Set<ProviderCapability>(['streaming']);

function streamingProvider(deltas: ReadonlyArray<ChatDelta>): ProviderClient {
  return {
    name: 'fake',
    capabilities: STREAM_CAP,
    chat: async () => {
      throw new Error('chat not used in stream tests');
    },
    stream: async function* () {
      for (const d of deltas) yield d;
    },
  };
}

// Provider whose stream yields one text delta then throws — exercises the
// mid-stream error path (no failover once a delta has been surfaced).
function throwingProvider(): ProviderClient {
  return {
    name: 'fake',
    capabilities: STREAM_CAP,
    chat: async () => {
      throw new Error('chat not used in stream tests');
    },
    stream: async function* () {
      yield { text: 'partial' };
      throw new Error('source stream exploded');
    },
  };
}

describe('streamText()', () => {
  it('yields only text fragments in order, dropping non-text deltas', async () => {
    const provider = streamingProvider([
      { text: 'Hello' },
      { reasoning: 'thinking…' },
      { text: ', ' },
      { toolCallDelta: { index: 0, id: 'call_x', name: 'noop', argumentsChunk: '{}' } },
      { text: 'world!' },
      { finishReason: 'stop' },
      { usage: { inputTokens: 1, outputTokens: 3, totalTokens: 4 } },
    ]);
    const router = createRouter({ routes: [{ provider, model: 'm1' }] });
    const chunks: string[] = [];
    for await (const chunk of streamText(router, 'go')) chunks.push(chunk);
    assert.deepEqual(chunks, ['Hello', ', ', 'world!']);
  });

  it('propagates an error thrown by the source stream mid-iteration', async () => {
    const router = createRouter({ routes: [{ provider: throwingProvider(), model: 'm1' }] });
    const chunks: string[] = [];
    await assert.rejects(async () => {
      for await (const chunk of streamText(router, 'go')) chunks.push(chunk);
    }, /source stream exploded/);
    // The pre-throw text must have surfaced before the error propagated.
    assert.deepEqual(chunks, ['partial']);
  });

});
