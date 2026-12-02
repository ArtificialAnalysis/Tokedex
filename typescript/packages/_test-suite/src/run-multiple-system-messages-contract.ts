import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { MultipleSystemMessagesFixtures } from './fixtures.js';
import { isObject, makeCtx, makeRecordingFetch, serveRecorded, type ProviderFactory } from './internal/helpers.js';

/**
 * Multiple-system-messages contract — gated on `multipleSystemMessages`.
 *
 * Guards against a translator that silently drops or lossily merges a
 * second system message. The destination shape is provider-specific
 * (separate `system` messages vs. a collapsed `system` block array), so
 * the expected wire body is supplied per fixture and subset-matched per
 * top-level key — the same convention as `base.basicNativeRequest`.
 */
export function runMultipleSystemMessagesContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: MultipleSystemMessagesFixtures
): void {
  describe(`provider contract (multiple system messages): ${name}`, () => {
    test('2+ system messages survive translation to the wire', async () => {
      const { fetch: f, calls } = makeRecordingFetch(() =>
        serveRecorded({ status: 200, body: fixtures.multiSystemNativeResponse })
      );
      const provider = makeProvider(f);
      await provider.chat(fixtures.multiSystemRequest, makeCtx());

      const bodyText = calls[0]?.bodyText;
      assert.ok(bodyText, 'expected request to have a body');
      const sentBody: unknown = JSON.parse(bodyText);
      assert.ok(isObject(sentBody), 'request body should be a JSON object');
      const expectedNative = fixtures.multiSystemNativeRequest;
      assert.ok(isObject(expectedNative), 'multiSystemNativeRequest fixture should be an object');
      for (const key of Object.keys(expectedNative)) {
        assert.deepEqual(
          sentBody[key],
          expectedNative[key],
          `multi-system wire body field "${key}" diverged from fixture (a system message may have been dropped or merged)`
        );
      }
    });
  });
}
