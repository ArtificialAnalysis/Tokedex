import assert from 'node:assert/strict';
import { it } from 'vitest';
import { providerAllowed, snapshotProviderConfinement } from './provider-confinement.js';

it('intersects layers, distinguishing absent authority from an empty allowlist', () => {
  assert.equal(providerAllowed(undefined, 'alpha'), true);
  assert.equal(providerAllowed([], 'alpha'), true);
  assert.equal(providerAllowed([{ source: 'key', providers: [] }], 'alpha'), false);
  const layers = [{ source: 'workspace', providers: ['alpha', 'beta'] }, { source: 'key', providers: ['beta', 'gamma'] }];
  assert.equal(providerAllowed(layers, 'alpha'), false);
  assert.equal(providerAllowed(layers, 'beta'), true);
  assert.equal(providerAllowed(layers, 'gamma'), false);
});

it('validates, copies and freezes each authority layer and provider list', () => {
  const layers = [{ source: 'key', providers: ['alpha'] }];
  const copy = snapshotProviderConfinement(layers)!;
  layers[0]!.providers.push('beta');
  layers[0]!.source = 'changed';
  layers.length = 0;
  assert.deepEqual(copy, [{ source: 'key', providers: ['alpha'] }]);
  assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy[0]) && Object.isFrozen(copy[0]!.providers));
  for (const value of [null, {}, [null], [{ source: '', providers: [] }], [{ source: 'key', providers: [1] }], [{ source: 'key', providers: Array(1) }]]) {
    assert.throws(() => snapshotProviderConfinement(value), TypeError);
  }
});
