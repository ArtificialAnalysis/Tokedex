import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { defaultTestAuthority } from '../../compiled/installed-authority.fixtures.js';
import { limitsModel } from '../../limits/limits.fixtures.js';
import { MASTER_AUTH, accessHarness } from '../control-plane.fixtures.js';
import { priceEveryCall } from './workspaces.fixtures.js';

describe('workspaces fixtures', () => {
  it('priceEveryCall prices the model its harness serves, not the default authority\'s', async () => {
    const installed = defaultTestAuthority();
    const harness = await accessHarness({ installed });
    try {
      await priceEveryCall(harness);
      const listed = await harness.request('/control/v1/pricing', { headers: MASTER_AUTH });
      assert.equal(listed.status, 200);
      const { provider, upstream } = limitsModel(installed);
      const overridden = ((await listed.json()) as { data: { provider: string; model: string; source: string }[] }).data
        .filter((row) => row.source === 'override').map((row) => `${row.provider}/${row.model}`);
      assert.deepEqual([...new Set(overridden)], [`${provider}/${upstream}`]);
    } finally {
      await harness.close();
    }
  });
});
