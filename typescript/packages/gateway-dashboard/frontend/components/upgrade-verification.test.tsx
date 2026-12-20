import assert from 'node:assert/strict';
import { test } from 'vitest';
import { verifyGateway } from './upgrade-verification.js';

const revision = `sha256:${'c'.repeat(64)}`;
const catalogue = { revision, releaseRevision: revision, isReleaseCatalogue: true };
const release = { object: 'release', version: '0.5.0', readiness: 'ready', catalogue };

test('verification needs a ready gateway serving the selected release and its catalogue', () => {
  assert.equal(verifyGateway(release, '0.5.0'), 'ready');
  assert.equal(verifyGateway(release, '0.5.1'), 'version');
  assert.equal(verifyGateway({ ...release, readiness: 'degraded' }, '0.5.0'), 'degraded');
  for (const readiness of [undefined, null, true, 'unavailable', { ok: true, service: 'tokedex' }]) {
    assert.equal(verifyGateway({ ...release, readiness }, '0.5.0'), 'unavailable');
  }
  for (const actual of [null, {}, { revision, releaseRevision: revision }, { ...catalogue, isReleaseCatalogue: false },
    { ...catalogue, releaseRevision: `sha256:${'d'.repeat(64)}` }, { ...catalogue, revision: '???', releaseRevision: '???' }]) {
    assert.equal(verifyGateway({ ...release, catalogue: actual }, '0.5.0'), 'catalogue');
  }
  assert.throws(() => verifyGateway({ ...release, object: 'unexpected' }, '0.5.0'));
});

test('managed reconnect requires the original launcher, upgraded target and installed release catalogue even with reduced service', () => {
  const launcher = { cliVersion: '0.4.0' };
  for (const readiness of ['ready', 'degraded'] as const) {
    const reply = { ...release, readiness, launcher: { ...launcher, previous: 'upgraded' } };
    assert.equal(verifyGateway(reply, release.version, launcher), readiness);
    for (const identity of [undefined, null, {}, launcher, { ...launcher, previous: 'cancelled' },
      { cliVersion: 'latest', previous: 'upgraded' }, { cliVersion: '0.4.1', previous: 'upgraded' }]) {
      assert.equal(verifyGateway({ ...reply, launcher: identity }, release.version, launcher), 'unavailable');
    }
    assert.equal(verifyGateway(reply, '0.5.1', launcher), 'version');
    for (const actual of [null, {}, { ...catalogue, isReleaseCatalogue: false }, { ...catalogue, revision: '???', releaseRevision: '???' },
      { ...catalogue, releaseRevision: `sha256:${'d'.repeat(64)}` }]) {
      assert.equal(verifyGateway({ ...reply, catalogue: actual }, release.version, launcher), 'catalogue');
    }
  }
});
