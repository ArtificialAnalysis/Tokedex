import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';

import { sealArtifact } from '@tokedex/provider-configuration/artifact-digests';

import {
  PROVIDER_BASELINE_COMPILED_IDENTITY,
  PROVIDER_BASELINE_ROUTE_SELECTORS,
} from './compiled-configuration.js';
import { inspectArchivedCompiledBytes, reviewedCompiledFixture } from './test-fixture.test.js';
import { testArtifact } from '../../../provider-configuration/src/catalogue-file.fixtures.js';

test('archive preserves exact reviewed bytes, identity and four historical routes', () => {
  const compiled = reviewedCompiledFixture();
  assert.equal(compiled.revisionInputs.reviewedSourceDigest, PROVIDER_BASELINE_COMPILED_IDENTITY.reviewedSourceDigest);
  assert.equal(compiled.revision, PROVIDER_BASELINE_COMPILED_IDENTITY.revision);
  assert.equal(compiled.contentDigest, PROVIDER_BASELINE_COMPILED_IDENTITY.contentDigest);
  assert.equal(compiled.tenantId, 'provider-baseline-openai-anthropic-google-fixture');
  assert.deepEqual(
    compiled.deployments.map((deployment) => deployment.deploymentId).sort(),
    PROVIDER_BASELINE_ROUTE_SELECTORS.map((selector) => selector.deploymentId).sort(),
  );
  for (const selector of PROVIDER_BASELINE_ROUTE_SELECTORS) {
    const deployment = compiled.deployments.find((entry) => entry.deploymentId === selector.deploymentId)!;
    assert.equal(deployment.providerId, selector.providerId);
    assert.equal(deployment.providerApiId, selector.providerApiId);
    assert.equal(deployment.modelId, selector.modelId);
    assert.deepEqual(deployment.operations.map((operation) => operation.operationId), [selector.operationId]);
  }
  assert.ok(compiled.deployments.every((deployment) => deployment.limits.maxNativeAttempts === 1));
});

test('archive rejects altered identities and malformed bytes without creating runtime authority', () => {
  const fixture = reviewedCompiledFixture();
  for (const changed of [
    { ...fixture, revision: `sha256:${'0'.repeat(64)}` },
    { ...fixture, tenantId: 'unreviewed-fixture' },
    {},
  ]) {
    assert.throws(() => inspectArchivedCompiledBytes(JSON.stringify(changed)), /historical compiled artifact bytes changed/u);
  }
});

test('current runtime admission rejects the historical Google retention omission under current authority', () => {
  const archived = reviewedCompiledFixture();
  const historical = archived.deployments.find((entry) => entry.providerApiId === 'google-generate-content')!.operations[0]!;
  assert.equal(Object.hasOwn(historical, 'replayRetentionMs'), false);
  // Carry only the archive's missing retention into otherwise valid current authority.
  const current = validateCompiledProviderConfiguration(testArtifact('compiled.v1.json'));
  const google = current.deployments.find((entry) => entry.providerApiId === 'google-generate-content')!;
  delete google.operations[0]!.replayRetentionMs;
  for (const group of current.deploymentGroups) if (group.deploymentIds.includes(google.deploymentId)) delete singleWireOperation(group).replayRetentionMs;
  const { revision: _revision, contentDigest: _contentDigest, ...body } = current;
  assert.throws(() => validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', body)),
    /must retain google\.generate-content\.replay\.v1 for 86400000ms/u);
});
