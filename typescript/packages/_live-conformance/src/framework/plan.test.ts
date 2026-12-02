import { syntheticCapabilityAuthority } from './testing/synthetic-fixture.js';
import { validateFixtureCompiled as validateFixtureWithAuthority } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  contentDigest,
  sealArtifact,
} from '@tokedex/provider-configuration';
import { planScenarios as planScenariosWithAuthority } from './plan.js';
import { createScenarioManifest, parseScenarioManifest } from './scenario-manifest.js';
import {
  syntheticCompiledConfiguration,
  syntheticScenarioCase,
  syntheticScenarioContractRegistry,
} from './testing/synthetic-fixture.js';
import type { RouteContractIdentity, ScenarioCase, ScenarioManifestBody } from './types.js';

function manifestBody(cases?: readonly ScenarioCase[]): ScenarioManifestBody {
  const compiled = syntheticCompiledConfiguration();
  const selectedCases = [...(cases ?? [
    syntheticScenarioCase(compiled, 0, 'alpha-bounded'),
    syntheticScenarioCase(compiled, 1, 'beta-bounded', 5),
  ])];
  return {
    schemaVersion: 'live-conformance-scenario-manifest.v1',
    manifestId: 'synthetic-reviewed-scenarios',
    review: { decision: 'approved', reviewId: 'review.synthetic.1' },
    source: {
      reviewedSourceDigest: compiled.revisionInputs.reviewedSourceDigest,
      compiledConfigurationRevision: compiled.revision,
      compiledConfigurationDigest: compiled.contentDigest,
    },
    scenarioContractRegistry: syntheticScenarioContractRegistry(
      selectedCases.some((scenario) => scenario.scenarioContractId === 'scenario.beta.v1') ? 2 : 1,
    ),
    cases: selectedCases,
  };
}

test('reviewed manifest and planner preserve explicit order across unrelated synthetic providers', () => {
  const compiled = syntheticCompiledConfiguration();
  const manifest = createScenarioManifest(manifestBody());
  const plan = planScenarios(manifest, compiled);
  assert.deepEqual(
    plan.orderedCases.map((entry) => entry.scenario.caseId),
    ['alpha-bounded', 'beta-bounded'],
  );
  assert.deepEqual(
    plan.orderedCases.map((entry) => entry.scenario.route.providerId),
    ['provider-alpha', 'provider-beta'],
  );
  assert.equal(plan.source.compiledConfigurationDigest, compiled.contentDigest);
});

test('manifest parser rejects unknown fields, duplicates, and digest tampering', () => {
  const manifest = createScenarioManifest(manifestBody());
  assert.throws(() => parseScenarioManifest({ ...manifest, extra: true }));
  assert.throws(() => createScenarioManifest({ ...manifestBody(), cases: [manifest.cases[0]!, manifest.cases[0]!] }));
  assert.throws(() => parseScenarioManifest({ ...manifest, manifestId: 'changed' }), /digest mismatch/u);
  assert.throws(() => createScenarioManifest(manifestBody([
    { ...manifest.cases[0]!, minCalls: 2, maxCalls: 1 },
  ])), /minimum calls exceed maximum/u);
});

test('manifest creation rejects secret-like reviewed authority before planning', () => {
  const secretId = 'sk-proj-abcdefghijklmnop';
  assert.throws(() => createScenarioManifest({ ...manifestBody(), manifestId: secretId }), /Secret-like value/u);
  const body = manifestBody();
  assert.throws(() => createScenarioManifest({
    ...body,
    cases: [{ ...body.cases[0]!, caseId: secretId }, ...body.cases.slice(1)],
  }), /Secret-like value/u);
});

test('planner rejects every route contract identity mismatch', () => {
  const compiled = syntheticCompiledConfiguration();
  const original = syntheticScenarioCase(compiled, 0, 'route-contract');
  const replacements: ReadonlyArray<[keyof RouteContractIdentity, unknown]> = [
    ['providerId', 'provider-other'],
    ['providerApiId', 'api-other'],
    ['trustedImplementationId', 'implementation-other'],
    ['modelId', 'model-other'],
    ['endpointId', 'endpoint-other'],
    ['upstreamModelId', 'upstream-other'],
    ['providerTenantId', 'tenant-other'],
    ['operationId', 'operation.other'],
    ['providerDialectId', 'protocol.other'],
    ['nativeOperationId', 'native.other'],
    ['authProfileId', 'auth.other'],
    ['requestContractId', 'request.other'],
    ['responseContractId', 'response.other'],
    ['streamContractId', 'stream.other'],
    ['replayContractId', 'replay.other'],
    ['errorContractId', 'failure.other'],
    ['continuationDomainId', 'continuation.other'],
    ['continuationPolicyId', 'policy.other'],
    ['maxNativeAttempts', 2],
    ['effectiveBehaviorBindingsDigest', contentDigest('other-behaviors', { changed: true })],
    ['fidelityAdmissionDigest', contentDigest('other-fidelity', { changed: true })],
  ];
  for (const [key, value] of replacements) {
    const scenario = { ...original, route: { ...original.route, [key]: value } } as ScenarioCase;
    const manifest = createScenarioManifest(manifestBody([scenario]));
    assert.throws(
      () => planScenarios(manifest, compiled),
      /route contract identity mismatch|unknown operation|exactly one compiled native attempt/u,
      key,
    );
  }
  const adapterMismatch = {
    ...original,
    route: { ...original.route, adapterManifestRef: { ...original.route.adapterManifestRef, adapterId: 'adapter-other' } },
  };
  assert.throws(
    () => planScenarios(createScenarioManifest(manifestBody([adapterMismatch])), compiled),
    /route contract identity mismatch/u,
  );
});

test('planner rejects resealed compiled and manifest native-attempt authority above one', () => {
  const compiled = syntheticCompiledConfiguration();
  const { revision: _revision, contentDigest: _contentDigest, ...compiledBody } = compiled;
  const resealed = validateCompiledProviderConfiguration(sealArtifact('compiled-provider-configuration.v1', {
    ...compiledBody,
    deployments: compiled.deployments.map((deployment, index) => index === 0
      ? { ...deployment, limits: { maxNativeAttempts: 2 } }
      : deployment),
  }));
  const scenario = syntheticScenarioCase(resealed, 0, 'native-attempt-rejected');
  const manifest = createScenarioManifest({
    ...manifestBody([scenario]),
    source: {
      reviewedSourceDigest: resealed.revisionInputs.reviewedSourceDigest,
      compiledConfigurationRevision: resealed.revision,
      compiledConfigurationDigest: resealed.contentDigest,
    },
  });
  assert.throws(() => planScenarios(manifest, resealed), /exactly one compiled native attempt/u);
});

test('planner rejects missing, extra, unselected, dependency-incomplete, and out-of-domain requirements', () => {
  const compiled = syntheticCompiledConfiguration();
  const base = syntheticScenarioCase(compiled, 0, 'requirements');
  const cases: ReadonlyArray<ScenarioCase> = [
    { ...base, parameterValues: [] },
    {
      ...base,
      parameterValues: [...base.parameterValues, {
        behaviorContractId: 'behavior.output.bounded.v1',
        parameterId: 'unexpected-parameter',
        value: 1,
      }],
    },
    {
      ...base,
      behaviorContractIds: ['behavior.conversation.history.v1'],
      parameterValues: base.parameterValues,
    },
    {
      ...base,
      behaviorContractIds: ['behavior.output.bounded.v1'],
    },
    syntheticScenarioCase(compiled, 0, 'requirements', 4),
    {
      ...base,
      behaviorContractIds: [...base.behaviorContractIds, 'behavior.uncompiled.v1'],
    },
  ];
  for (const scenario of cases) {
    assert.throws(() => planScenarios(createScenarioManifest(manifestBody([scenario])), compiled));
  }
});

function planScenarios(manifest: Parameters<typeof planScenariosWithAuthority>[0], compiled: Parameters<typeof planScenariosWithAuthority>[1]) { return planScenariosWithAuthority(manifest, compiled, syntheticCapabilityAuthority()); }

function validateCompiledProviderConfiguration(input: unknown) { return validateFixtureWithAuthority(input, syntheticCapabilityAuthority()); }
