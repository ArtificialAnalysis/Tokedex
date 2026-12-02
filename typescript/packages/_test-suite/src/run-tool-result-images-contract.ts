import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { ToolResultImagesFixtures } from './fixtures.js';
import { assertJsonSubset, makeCtx, makeRecordingFetch, serveRecorded, type ProviderFactory } from './internal/helpers.js';

/**
 * Tool-result images contract suite. Drives a request carrying an array-form
 * `tool` message (text + image parts) through the provider's `chat()` and pins
 * the native wire body its encoder must produce:
 *
 *   • Anthropic emits the image inline in the `tool_result` blocks; Google
 *     sends it as parts after the `functionResponse`;
 *   • the OpenAI-wire family keeps the tool message's text with a note saying
 *     where the rest went, and relocates every call's images, each under a
 *     label naming the call, into one user message after the tool run, joined
 *     with any user message that follows it.
 *
 * `nativeRequestSubset` is subset-matched (recurse objects key-by-key, arrays
 * element-wise, primitives by equality).
 */
export function runToolResultImagesContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: ToolResultImagesFixtures
): void {
  describe(`provider contract (tool-result images): ${name}`, () => {
    for (const vector of fixtures.cases) {
      test(vector.name, async () => {
        const { fetch: f, calls } = makeRecordingFetch(() =>
          serveRecorded({ status: 200, body: fixtures.nativeResponse })
        );
        const provider = makeProvider(f);
        await provider.chat(vector.request, makeCtx());
        const bodyText = calls[0]?.bodyText;
        assert.ok(bodyText, 'expected request to have a body');
        const sentBody: unknown = JSON.parse(bodyText);
        assertJsonSubset(sentBody, vector.nativeRequestSubset, '$');

        // Native providers (Anthropic / Google) supply a marker proving the
        // image bytes were base64-encoded on the wire (never a raw `{}` from a
        // JSON.stringify(Uint8Array)). The OpenAI-wire family pins the encoded
        // data: URL directly in `nativeRequestSubset`, so it supplies no marker.
        if (fixtures.base64WireMarker !== undefined) {
          assert.ok(!bodyText.includes('"data":{}'), 'wire body contains an empty {} where image bytes should have been');
          assert.ok(
            fixtures.base64WireMarker.test(bodyText),
            `wire body should contain a base64 marker matching ${String(fixtures.base64WireMarker)}`
          );
        }
      });
    }
  });
}

