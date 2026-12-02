import { describe, test } from 'vitest';
import assert from 'node:assert/strict';

import type { CacheControlFixtures } from './fixtures.js';
import {
  deepFreezeRequest,
  makeCtx,
  makeRecordingFetch,
  serveRecorded,
  type ProviderFactory,
} from './internal/helpers.js';

/**
 * Cache-control-hints contract — gated on `cacheControlHints`
 * (method-bearing: `applyCacheBreakpoints`).
 *
 * Proves the prompt-cache breakpoint path end to end: the method is a
 * pure transform (input unmutated, a new request returned), and the hints
 * it adds actually reach the wire. The wire markers are provider-supplied
 * (e.g. Anthropic's `cache_control` / `ephemeral`) and must be absent from
 * the un-hinted request — so the test proves `applyCacheBreakpoints` is
 * what put them there, not the baseline translation.
 */
export function runCacheControlContract(
  name: string,
  makeProvider: ProviderFactory,
  fixtures: CacheControlFixtures
): void {
  describe(`provider contract (cache-control hints): ${name}`, () => {
    test('applyCacheBreakpoints is pure and returns a hinted request', () => {
      const provider = makeProvider(globalThis.fetch);
      const apply = provider.applyCacheBreakpoints;
      assert.equal(
        typeof apply,
        'function',
        'provider declaring cacheControlHints must expose applyCacheBreakpoints()'
      );
      if (typeof apply !== 'function') return;

      // Freezing catches in-place mutation: a translator that pushed into
      // messages/system would throw here instead of returning cleanly.
      const frozen = deepFreezeRequest(fixtures.cacheableRequest);
      const out = apply(frozen);
      assert.notEqual(out, frozen, 'applyCacheBreakpoints should return a NEW request carrying the hints');
    });

    test('cache hints reach the wire (present after applyCacheBreakpoints, absent before)', async () => {
      // Baseline: the raw request must NOT already carry the markers.
      const baseline = makeRecordingFetch(() => serveRecorded({ status: 200, body: fixtures.cacheableNativeResponse }));
      const p1 = makeProvider(baseline.fetch);
      await p1.chat(fixtures.cacheableRequest, makeCtx());
      const before = baseline.calls[0]?.bodyText ?? '';
      for (const marker of fixtures.expectedWireMarkers) {
        assert.ok(!before.includes(marker), `wire marker "${marker}" should be ABSENT without applyCacheBreakpoints`);
      }

      // After applying hints, the markers must appear on the wire.
      const hinted = makeRecordingFetch(() => serveRecorded({ status: 200, body: fixtures.cacheableNativeResponse }));
      const p2 = makeProvider(hinted.fetch);
      const apply = p2.applyCacheBreakpoints;
      assert.equal(typeof apply, 'function');
      if (typeof apply !== 'function') return;
      await p2.chat(apply(fixtures.cacheableRequest), makeCtx());
      const after = hinted.calls[0]?.bodyText ?? '';
      for (const marker of fixtures.expectedWireMarkers) {
        assert.ok(after.includes(marker), `wire marker "${marker}" should be PRESENT after applyCacheBreakpoints`);
      }
    });
  });
}
