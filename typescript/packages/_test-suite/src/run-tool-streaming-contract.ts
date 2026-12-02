import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ChatDelta } from '@tokedex/core';
import { newStreamAccumulator } from '@tokedex/core/provider-utils';

import type { StreamFraming, ToolStreamingFixtures } from './fixtures.js';
import { makeRecordingFetch, streamResponse, type ProviderFactory } from './internal/helpers.js';

/**
 * Tool streaming contract suite — gated on `toolCalling` + `streaming`.
 * Asserts tool_call deltas accumulate by call id (first fragment carries
 * id + name; later fragments contribute argumentsChunk fragments that
 * concatenate into a parseable JSON object).
 */
export function runToolStreamingContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: ToolStreamingFixtures,
  framing?: StreamFraming
): void {
  describe(`provider contract (tool streaming): ${name}`, () => {
    test('stream() emits tool_call deltas that accumulate by call id', async () => {
      const { fetch: f } = makeRecordingFetch(() => streamResponse(fixtures.toolCallStreamingSseBody, framing));
      const provider = makeProvider(f);
      assert.ok(
        provider.stream !== undefined,
        `provider "${provider.name}" does not implement stream() — tool-streaming invariants cannot run`
      );
      const ctx = { signal: new AbortController().signal };
      const toolCallDeltas: NonNullable<ChatDelta['toolCallDelta']>[] = [];
      for await (const d of provider.stream(fixtures.basicRequest, ctx)) {
        if (d.toolCallDelta !== undefined) toolCallDeltas.push(d.toolCallDelta);
      }
      assert.ok(toolCallDeltas.length >= 2, 'expected ≥2 tool-call delta fragments');
      // First fragment should announce identity (id+name); later fragments
      // should contribute argumentsChunk only.
      const first = toolCallDeltas[0];
      assert.ok(first?.id !== undefined, 'first fragment must carry the call id');
      assert.ok(first?.name !== undefined, 'first fragment must carry the function name');
      const laterFragments = toolCallDeltas.slice(1);
      assert.ok(
        laterFragments.some((frag) => typeof frag.argumentsChunk === 'string'),
        'later fragments should contribute argumentsChunk content'
      );
      // Re-assembly: concatenated argument fragments should be parseable
      // JSON (the protocol contract for tool arguments).
      const assembledArgs = toolCallDeltas.map((frag) => frag.argumentsChunk ?? '').join('');
      assert.doesNotThrow(
        () => JSON.parse(assembledArgs),
        `reassembled arguments must be valid JSON; got ${assembledArgs}`
      );
    });

    // When the fixture pins expectedToolCalls, drive the FULL delta stream
    // through the shared `newStreamAccumulator` and assert the materialized
    // tool calls — this is the cross-language pin for the streaming
    // signatureChunk → signatureBuffer → ToolCall.signature path (Google).
    if (fixtures.expectedToolCalls !== undefined) {
      const expected = fixtures.expectedToolCalls;
      test('stream() deltas accumulate into tool calls (incl. signature)', async () => {
        const { fetch: f } = makeRecordingFetch(() => streamResponse(fixtures.toolCallStreamingSseBody, framing));
        const provider = makeProvider(f);
        assert.ok(provider.stream !== undefined, `provider "${provider.name}" does not implement stream()`);
        const ctx = { signal: new AbortController().signal };
        const acc = newStreamAccumulator();
        for await (const d of provider.stream(fixtures.basicRequest, ctx)) acc.accumulate(d);
        const got = acc.snapshot().toolCalls.map((c) => ({
          id: c.id,
          name: c.name,
          arguments: c.arguments,
          ...(c.signature !== undefined ? { signature: c.signature } : {}),
        }));
        const want = expected.map((c) => ({
          id: c.id,
          name: c.name,
          arguments: c.arguments,
          ...(c.signature !== undefined ? { signature: c.signature } : {}),
        }));
        assert.deepEqual(got, want, 'accumulated tool calls diverged from fixture');
      });
    }
  });
}
