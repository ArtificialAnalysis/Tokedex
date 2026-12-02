import assert from 'node:assert/strict';
import { test } from 'vitest';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';
import { catalogueSaveProbe } from './catalogue-save.fixtures.js';

for (const kind of ['sources', 'addresses'] as const) {
  test(`consecutive HTTP ${kind} intent saves compile and admit exactly once each through split persistence`, async () => {
    const measurements = await catalogueSaveProbe(defaultTestAuthority(), 3, kind);
    assert.deepEqual(measurements.map(({ compiles, admissions }) => ({ compiles, admissions })),
      Array.from({ length: 3 }, () => ({ compiles: 1, admissions: 1 })));
  });
}
