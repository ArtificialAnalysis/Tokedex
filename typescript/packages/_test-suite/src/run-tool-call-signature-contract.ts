import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ToolCallSignatureFixtures } from './fixtures.js';
import { assertJsonSubset, makeCtx, makeRecordingFetch, serveRecorded, type ProviderFactory } from './internal/helpers.js';

/**
 * Tool-call thought-signature contract (Gemini). Proves the per-call
 * `thoughtSignature` round-trip is a fixed point:
 *
 *   • READ (wire → IR): a `functionCall` part with a sibling `thoughtSignature`
 *     decodes to `ToolCall.signature`.
 *   • WRITE (IR → wire): an assistant turn carrying `ToolCall.signature`
 *     re-emits the sibling `thoughtSignature` on the matching `functionCall`.
 *
 * The signature is stored/emitted verbatim (base64, no decode).
 */
export function runToolCallSignatureContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: ToolCallSignatureFixtures
): void {
  describe(`provider contract (tool-call signature): ${name}`, () => {
    test('reads a functionCall sibling thoughtSignature into ToolCall.signature', async () => {
      const { fetch: f } = makeRecordingFetch(() => serveRecorded({ status: 200, body: fixtures.nativeResponse }));
      const provider = makeProvider(f);
      const response = await provider.chat(fixtures.request, makeCtx());
      const got = response.toolCalls.map((c) => ({
        id: c.id,
        name: c.name,
        arguments: c.arguments,
        ...(c.signature !== undefined ? { signature: c.signature } : {}),
      }));
      const want = fixtures.expectedToolCalls.map((c) => ({
        id: c.id,
        name: c.name,
        arguments: c.arguments,
        ...(c.signature !== undefined ? { signature: c.signature } : {}),
      }));
      assert.deepEqual(got, want, 'decoded tool calls (incl. signature) diverged from fixture');
    });

    test('re-emits ToolCall.signature as a functionCall sibling thoughtSignature (round-trip)', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.nativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(fixtures.request, makeCtx());
      const bodyText = calls[0]?.bodyText;
      assert.ok(bodyText, 'expected request to have a body');
      const sentBody: unknown = JSON.parse(bodyText);
      assertJsonSubset(sentBody, fixtures.nativeRequestSubset, '$');
    });
  });
}

