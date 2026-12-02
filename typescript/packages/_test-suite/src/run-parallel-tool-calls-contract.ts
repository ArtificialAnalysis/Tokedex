import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ParallelToolCallsFixtures } from './fixtures.js';
import { makeCtx, makeRecordingFetch, serveRecorded, type ProviderFactory } from './internal/helpers.js';

/**
 * Parallel-tool-calls contract — gated on `parallelToolCalls`.
 *
 * A model can emit several tool calls in one assistant turn (OpenAI: an
 * array of `tool_calls`; Anthropic: multiple `tool_use` content blocks).
 * The provider must surface ALL of them — a translator that returns only
 * the first call is a silent correctness bug for any caller running a
 * tool loop. Asserts the full, order-preserving set, with `arguments`
 * compared after the provider's native parsing.
 */
export function runParallelToolCallsContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: ParallelToolCallsFixtures
): void {
  describe(`provider contract (parallel tool calls): ${name}`, () => {
    test('all tool calls from a single assistant turn are surfaced', async () => {
      const { fetch: f } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.parallelToolCallsNativeResponse })
      );
      const provider = makeProvider(f);
      const response = await provider.chat(fixtures.toolCallRequest, makeCtx());

      const got = response.toolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }));
      const expected = fixtures.expectedToolCalls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments }));
      assert.equal(
        got.length,
        expected.length,
        `expected ${expected.length} tool calls, got ${got.length} (provider may be returning only the first)`
      );
      assert.deepEqual(got, expected, 'parsed tool calls diverged from fixture');
    });
  });
}
