import assert from 'node:assert/strict';
import { test } from 'vitest';

import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';

import { getModelMetadataSnapshot, createTrustedModelMetadata } from './model-metadata.js';
const MODEL_METADATA_SNAPSHOT = getModelMetadataSnapshot();

test('the shipped model metadata is the pinned reviewed artifact from the composed capture', () => {
  const trusted = createTrustedModelMetadata(MODEL_METADATA_SNAPSHOT);
  assert.equal(trusted.modelMetadataContentDigest, MODEL_METADATA_SNAPSHOT.contentDigest);
  assert.notEqual(MODEL_METADATA_SNAPSHOT.revisionInputs.metadataSnapshotDigest, null);
  assert.ok(MODEL_METADATA_SNAPSHOT.endpoints.length > 0, 'a captured artifact prices at least one Endpoint');
  for (const { endpointId, prices } of MODEL_METADATA_SNAPSHOT.endpoints) assert.deepEqual(trusted.price(endpointId), prices, endpointId);
  assert.equal(trusted.price('fixture-unpriced-endpoint'), undefined);
  assert.ok(Object.isFrozen(MODEL_METADATA_SNAPSHOT));
});

test('trusted model metadata refuses tampered and resealed artifacts', () => {
  assert.throws(() => createTrustedModelMetadata({ ...MODEL_METADATA_SNAPSHOT, priceUnit: 'usd-per-token' }), /priceUnit/u);
  assert.throws(() => createTrustedModelMetadata({ ...MODEL_METADATA_SNAPSHOT, contentDigest: `sha256:${'0'.repeat(64)}` }), /content digest/u);
  const { revision: _revision, contentDigest: _contentDigest, ...body } = structuredClone(MODEL_METADATA_SNAPSHOT);
  const card = {
    prices: { input: '0', output: '0', cachedInput: null, cacheWrite: null, cacheWriteLong: null, tiers: [], toolCalls: {} },
    sources: { rates: { kind: 'capture', capturedAt: '2026-10-16' } },
  };
  const resealed = sealArtifact('model-metadata.v3', {
    ...body,
    revisionInputs: { ...body.revisionInputs, metadataSnapshotDigest: `sha256:${'e'.repeat(64)}` },
    rankingAsOf: '2026-10-16T23:59:59.999Z',
    endpoints: [{ endpointId: body.endpoints[0]!.endpointId, ...card, schedule: [{ start: { kind: 'unknown' }, ...card }] }],
  });
  assert.throws(() => createTrustedModelMetadata(resealed), /not the reviewed model metadata/u);
});
