import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { VisionFixtures } from './fixtures.js';
import { makeCtx, makeRecordingFetch, serveRecorded, type ProviderFactory } from './internal/helpers.js';

/**
 * Vision contract suite — gated on `vision` capability. Asserts image
 * bytes are converted to base64 (provider-specific shape; some emit
 * `data:` URLs, others emit `{ source: { type: "base64", data } }`)
 * before the wire serialization, so `JSON.stringify(Uint8Array)` doesn't
 * silently emit `{}`.
 */
export function runVisionContract(name: string, makeProvider: ProviderFactory, fixtures: VisionFixtures): void {
  describe(`provider contract (vision): ${name}`, () => {
    test('multimodal: image bytes are converted to base64 on the wire', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.imageBytesNativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(fixtures.imageBytesRequest, makeCtx());
      const bodyText = calls[0]?.bodyText;
      assert.ok(bodyText, 'expected request to have a body');
      assert.ok(
        !bodyText.includes('"data":{}'),
        'wire body contains an empty {} where bytes should have been — translator failed to base64-encode'
      );
      // Default marker covers OpenAI data: URLs and Anthropic `type:'base64'`
      // envelopes; providers with a different base64 carrier (e.g. Google's
      // `inlineData.data`) supply their own.
      const marker = fixtures.base64WireMarker ?? /base64|data:[^"]+;base64,/;
      assert.ok(
        marker.test(bodyText),
        `wire body should contain a base64 marker matching ${String(marker)}`
      );
    });
  });
}
