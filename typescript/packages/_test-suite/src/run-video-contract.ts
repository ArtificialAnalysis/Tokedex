import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { VideoFixtures } from './fixtures.js';
import { assertJsonSubset, makeCtx, makeRecordingFetch, serveRecorded, type ProviderFactory } from './internal/helpers.js';

/**
 * Video contract suite. Drives each exported video case through the PUBLIC
 * `provider.chat()` serialization path — not the translator directly — and pins
 * the native wire body it must produce (`inlineData` for bytes, `fileData` for a
 * URL source).
 *
 * Runs opt-in whenever `fixtures.video` is supplied. Fixture presence selects
 * this Google wire suite; model/route modality admission and reviewed host
 * carriers are covered separately.
 *
 * The happy-path response is borrowed from `base.basicNativeResponse` so
 * `chat()` resolves — `VideoFixtures` deliberately carries no `nativeResponse`
 * of its own, keeping the exported fixture shape identical to the one the
 * Python and Rust ports mirror.
 */
export function runVideoContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: VideoFixtures,
  basicNativeResponse: unknown
): void {
  describe(`provider contract (video): ${name}`, () => {
    for (const vector of fixtures.cases) {
      test(vector.name, async () => {
        const { fetch: f, calls } = makeRecordingFetch(() =>
          serveRecorded({ status: 200, body: basicNativeResponse })
        );
        const provider = makeProvider(f);
        await provider.chat(vector.request, makeCtx());
        const bodyText = calls[0]?.bodyText;
        assert.ok(bodyText, 'expected request to have a body');
        const sentBody: unknown = JSON.parse(bodyText);
        assertJsonSubset(sentBody, vector.nativeRequestSubset, '$');

        // Prove inline video bytes were base64-encoded on the wire rather than
        // serialized as a raw `{}` from JSON.stringify(Uint8Array). URL-source
        // cases carry no inline bytes, so the marker is checked only when the
        // fixture supplies one and the body actually inlines data.
        if (fixtures.base64WireMarker !== undefined && bodyText.includes('inlineData')) {
          assert.ok(!bodyText.includes('"data":{}'), 'wire body contains an empty {} where video bytes should have been');
          assert.ok(
            fixtures.base64WireMarker.test(bodyText),
            `wire body should contain a base64 marker matching ${String(fixtures.base64WireMarker)}`
          );
        }
      });
    }
  });
}
