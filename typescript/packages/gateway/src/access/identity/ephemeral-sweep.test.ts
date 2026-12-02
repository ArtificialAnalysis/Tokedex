// Strangers write ephemeral records: every failed sign-in counts into two
// throttle counters, whatever address and email it names. The sweep that
// deletes them once they expire must keep up with any rate a stranger can
// write at, so one sweep deletes everything that has expired since the last,
// not a fixed batch per interval; and a failure writes a fixed number of
// records, so what is left between sweeps is bounded by the rate times the
// longest expiry.

import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createInMemoryAccessStore } from '@tokedex/ports';
import { EPHEMERAL_PRUNE_BATCH, sweepExpiredEphemeral } from '../runtime.js';
import { ORIGIN, T0, accessHarness } from '../control-plane.fixtures.js';
import { THROTTLE_KIND } from './throttle.js';

const LATER = new Date(T0 + 2 * 3_600_000).toISOString();

describe('expired ephemeral records: one sweep keeps up', () => {
  it('deletes every expired record in one sweep, however many batches that takes, and keeps live ones', async () => {
    const store = createInMemoryAccessStore();
    const expired = Math.floor(EPHEMERAL_PRUNE_BATCH * 2.5);
    for (let index = 0; index < expired; index += 1) {
      await store.ephemeral.put({ namespace: 'identity', kind: THROTTLE_KIND, id: `expired-${index}`, parentId: null, body: {}, expiresAt: new Date(T0 - 1_000).toISOString() });
    }
    await store.ephemeral.put({ namespace: 'identity', kind: THROTTLE_KIND, id: 'live', parentId: null, body: {}, expiresAt: new Date(T0 + 60_000).toISOString() });
    const at = new Date(T0).toISOString();
    assert.equal(await sweepExpiredEphemeral(store, at), expired);
    assert.equal(await store.ephemeral.pruneExpired(at, Number.MAX_SAFE_INTEGER), 0, 'nothing expired is left for the next sweep');
    assert.notEqual(await store.ephemeral.get('identity', THROTTLE_KIND, 'live', at), undefined);
  });

  it('failed sign-ins naming fresh emails leave two counters each, and one sweep after they expire deletes them all', async () => {
    const harness = await accessHarness();
    try {
      // Behind docker-proxy with no trusted proxy, the per-address tier is off.
      harness.peer = '172.17.0.1';
      const failures = 600;
      for (let index = 0; index < failures; index += 1) {
        const response = await harness.request('/auth/v1/password/login', {
          method: 'POST',
          headers: { origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ email: `nobody${index}@example.com`, password: 'wrong-password-123' }),
        });
        assert.equal(response.status, 401);
      }
      const swept = await sweepExpiredEphemeral(harness.store, LATER);
      assert.ok(swept > EPHEMERAL_PRUNE_BATCH, `${swept} records outgrow one batch`);
      assert.ok(swept <= 2 * failures, `${swept} records for ${failures} failures`);
      assert.equal(await harness.store.ephemeral.pruneExpired(LATER, Number.MAX_SAFE_INTEGER), 0);
    } finally {
      await harness.close();
    }
  });
});
