import { syntheticCapabilityAuthority } from './testing/synthetic-fixture.js';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { contentDigest, type JsonValue } from '@tokedex/provider-configuration';
import { implementationClosureDigest } from './implementation-closure.js';
import { planScenarios as planScenariosWithAuthority } from './plan.js';
import {
  createScenarioContractDefinition,
  createScenarioContractRegistrySnapshot,
  parseScenarioContractRegistrySnapshot,
} from './scenario-contract-registry.js';
import { createScenarioManifest, parseScenarioManifest } from './scenario-manifest.js';
import {
  syntheticCompiledConfiguration,
  syntheticExecutionContract,
  syntheticScenarioCase,
  syntheticScenarioContractRegistry,
} from './testing/synthetic-fixture.js';
import type {
  ScenarioCase,
  ScenarioContractDefinition,
  ScenarioContractRegistrySnapshot,
  ScenarioManifestBody,
} from './types.js';

function manifestBody(
  registry: ScenarioContractRegistrySnapshot,
  cases: readonly ScenarioCase[],
): ScenarioManifestBody {
  const compiled = syntheticCompiledConfiguration();
  return {
    schemaVersion: 'live-conformance-scenario-manifest.v1',
    manifestId: 'synthetic-contract-registry-test',
    review: { decision: 'approved', reviewId: 'review.synthetic.contracts.1' },
    source: {
      reviewedSourceDigest: compiled.revisionInputs.reviewedSourceDigest,
      compiledConfigurationRevision: compiled.revision,
      compiledConfigurationDigest: compiled.contentDigest,
    },
    scenarioContractRegistry: registry,
    cases: [...cases],
  };
}

function registryBody(registry: ScenarioContractRegistrySnapshot) {
  const { contentDigest: _ignored, ...body } = registry;
  return body;
}

function scenarioBody(contract: ScenarioContractDefinition) {
  const { contentDigest: _ignored, ...body } = contract;
  return body;
}

test('implementation closure hashing is sorted, declarative, and rejects unsafe or duplicate paths', () => {
  const first = {
    repoRelativePath: 'framework/assertions.ts',
    contentDigest: contentDigest('synthetic.file.assertions', { version: 1 }),
  };
  const second = {
    repoRelativePath: 'framework/request.ts',
    contentDigest: contentDigest('synthetic.file.request', { version: 1 }),
  };
  assert.equal(
    implementationClosureDigest([first, second]),
    implementationClosureDigest([second, first]),
  );
  assert.notEqual(
    implementationClosureDigest([first, second]),
    implementationClosureDigest([first, {
      ...second,
      contentDigest: contentDigest('synthetic.file.request', { version: 2 }),
    }]),
  );
  assert.throws(() => implementationClosureDigest([first, first]), /Duplicate/u);
  assert.throws(() => implementationClosureDigest([{
    ...first,
    repoRelativePath: '../outside.ts',
  }]));
  assert.throws(() => implementationClosureDigest([{
    ...first,
    repoRelativePath: '/absolute.ts',
  }]));
  assert.throws(() => implementationClosureDigest([{
    ...first,
    repoRelativePath: 'C:drive-relative.ts',
  }]));
});

test('registry sealing rejects nested tampering even when registry and manifest are re-sealed', () => {
  const compiled = syntheticCompiledConfiguration();
  const scenario = syntheticScenarioCase(compiled, 0, 'alpha-bounded');
  const registry = syntheticScenarioContractRegistry(1);
  const changedScenarioContracts = registry.scenarioContracts.map((contract) =>
    contract.scenarioContractId === scenario.scenarioContractId
      ? { ...contract, scenarioRevision: contentDigest('forged.scenario.revision', { changed: true }) }
      : contract);
  const changedRegistryBody = { ...registryBody(registry), scenarioContracts: changedScenarioContracts };
  const changedRegistry = {
    ...changedRegistryBody,
    contentDigest: contentDigest(
      'live-conformance-scenario-contract-registry.v1',
      changedRegistryBody as unknown as JsonValue,
    ),
  };
  assert.throws(() => parseScenarioContractRegistrySnapshot(changedRegistry), /Scenario contract content digest/u);

  const manifest = createScenarioManifest(manifestBody(registry, [scenario]));
  const { contentDigest: _manifestDigest, ...originalManifestBody } = manifest;
  const changedManifestBody = { ...originalManifestBody, scenarioContractRegistry: changedRegistry };
  assert.throws(() => parseScenarioManifest({
    ...changedManifestBody,
    contentDigest: contentDigest(
      'live-conformance-scenario-manifest.v1',
      changedManifestBody as unknown as JsonValue,
    ),
  }), /Scenario contract content digest/u);
});

test('registry rejects dead execution, scenario, and predicate definitions', () => {
  const compiled = syntheticCompiledConfiguration();
  const scenario = syntheticScenarioCase(compiled, 0, 'alpha-bounded');
  const registry = syntheticScenarioContractRegistry(1);
  const execution = syntheticExecutionContract();
  const extraExecution = {
    ...execution,
    executorContractId: 'executor.unreferenced.v1',
    executorContractRevision: contentDigest('executor.unreferenced.revision', { version: 1 }),
    implementationClosureDigest: contentDigest('executor.unreferenced.closure', { version: 1 }),
    supportedEvidencePredicateIds: ['predicate.unreferenced.v1'],
    evidencePredicateDefinitions: [{
      evidencePredicateId: 'predicate.unreferenced.v1',
      requiredEvidencePredicateIds: [],
    }],
  };
  assert.throws(() => createScenarioContractRegistrySnapshot({
    ...registryBody(registry),
    executionContracts: [...registry.executionContracts, extraExecution],
  }), /unreferenced execution contract/u);

  const extraScenario = createScenarioContractDefinition({
    scenarioContractId: 'scenario.unreferenced.v1',
    scenarioRevision: contentDigest('scenario.unreferenced.revision', { version: 1 }),
    executorContractId: execution.executorContractId,
    executorContractRevision: execution.executorContractRevision,
    evidencePredicateIds: ['predicate.capture.v1'],
  });
  const extraScenarioRegistry = createScenarioContractRegistrySnapshot({
    ...registryBody(registry),
    scenarioContracts: [...registry.scenarioContracts, extraScenario],
  });
  assert.throws(
    () => createScenarioManifest(manifestBody(extraScenarioRegistry, [scenario])),
    /unreferenced scenario contract/u,
  );

  assert.throws(() => createScenarioContractRegistrySnapshot({
    ...registryBody(registry),
    executionContracts: [{
      ...execution,
      supportedEvidencePredicateIds: [
        ...execution.supportedEvidencePredicateIds,
        'predicate.dead.v1',
      ],
      evidencePredicateDefinitions: [
        ...execution.evidencePredicateDefinitions,
        { evidencePredicateId: 'predicate.dead.v1', requiredEvidencePredicateIds: [] },
      ],
    }],
  }), /unselected evidence predicate/u);
});

test('registry rejects unknown, cyclic, unsupported, missing, duplicate, and misordered dependencies', () => {
  const registry = syntheticScenarioContractRegistry(1);
  const foundation = registry.scenarioContracts[0]!;
  const alpha = registry.scenarioContracts[1]!;
  const cases: Array<readonly [string, () => unknown]> = [
    ['unknown scenario dependency', () => createScenarioContractRegistrySnapshot({
      ...registryBody(registry),
      scenarioContracts: [foundation, createScenarioContractDefinition({
        ...scenarioBody(alpha),
        requiredScenarioContractIds: ['scenario.unknown.v1'],
      })],
    })],
    ['cyclic scenario dependency', () => createScenarioContractRegistrySnapshot({
      ...registryBody(registry),
      scenarioContracts: [
        createScenarioContractDefinition({
          ...scenarioBody(foundation),
          requiredScenarioContractIds: [alpha.scenarioContractId],
        }),
        alpha,
      ],
    })],
    ['unsupported predicate', () => createScenarioContractRegistrySnapshot({
      ...registryBody(registry),
      scenarioContracts: [foundation, createScenarioContractDefinition({
        ...scenarioBody(alpha),
        evidencePredicateIds: ['predicate.unknown.v1'],
      })],
    })],
    ['missing predicate dependency', () => createScenarioContractRegistrySnapshot({
      ...registryBody(registry),
      scenarioContracts: [foundation, createScenarioContractDefinition({
        ...scenarioBody(alpha),
        evidencePredicateIds: ['predicate.terminal.v1', 'predicate.usage.v1'],
      })],
    })],
    ['misordered predicate dependency', () => createScenarioContractRegistrySnapshot({
      ...registryBody(registry),
      scenarioContracts: [foundation, createScenarioContractDefinition({
        ...scenarioBody(alpha),
        evidencePredicateIds: [
          'predicate.terminal.v1',
          'predicate.capture.v1',
          'predicate.call-id.v1',
          'predicate.usage.v1',
        ],
      })],
    })],
    ['duplicate predicate selection', () => createScenarioContractRegistrySnapshot({
      ...registryBody(registry),
      scenarioContracts: [foundation, createScenarioContractDefinition({
        ...scenarioBody(alpha),
        evidencePredicateIds: [
          ...alpha.evidencePredicateIds,
          alpha.evidencePredicateIds[0]!,
        ],
      })],
    })],
  ];
  for (const [label, action] of cases) assert.throws(action, label);
  assert.throws(() => createScenarioContractRegistrySnapshot({
    ...registryBody(registry),
    scenarioContracts: [foundation, alpha, alpha],
  }), /Duplicate scenario contract ID/u);
});

test('predicate order and implementation closure drift change registry, manifest, plan, and case authority', () => {
  const compiled = syntheticCompiledConfiguration();
  const originalCase = syntheticScenarioCase(compiled, 0, 'alpha-bounded');
  const originalRegistry = syntheticScenarioContractRegistry(1);
  const originalManifest = createScenarioManifest(manifestBody(originalRegistry, [originalCase]));
  const originalPlan = planScenarios(originalManifest, compiled);
  const foundation = originalRegistry.scenarioContracts[0]!;
  const alpha = originalRegistry.scenarioContracts[1]!;

  const reorderedRevision = contentDigest('scenario.alpha.reordered.revision', { version: 1 });
  const reorderedAlpha = createScenarioContractDefinition({
    ...scenarioBody(alpha),
    scenarioRevision: reorderedRevision,
    evidencePredicateIds: [
      'predicate.call-id.v1',
      'predicate.capture.v1',
      'predicate.terminal.v1',
      'predicate.usage.v1',
    ],
  });
  const reorderedRegistry = createScenarioContractRegistrySnapshot({
    ...registryBody(originalRegistry),
    registryRevision: contentDigest('registry.reordered.revision', { version: 1 }),
    scenarioContracts: [foundation, reorderedAlpha],
  });
  const reorderedCase = { ...originalCase, scenarioRevision: reorderedRevision };
  const reorderedManifest = createScenarioManifest(manifestBody(reorderedRegistry, [reorderedCase]));
  const reorderedPlan = planScenarios(reorderedManifest, compiled);
  assert.notEqual(reorderedAlpha.contentDigest, alpha.contentDigest);
  assert.notEqual(reorderedRegistry.contentDigest, originalRegistry.contentDigest);
  assert.notEqual(reorderedManifest.contentDigest, originalManifest.contentDigest);
  assert.notEqual(reorderedPlan.planDigest, originalPlan.planDigest);
  assert.deepEqual(reorderedPlan.orderedCases[0]!.evidencePredicateIds, reorderedAlpha.evidencePredicateIds);

  const driftedExecution = {
    ...originalRegistry.executionContracts[0]!,
    implementationClosureDigest: implementationClosureDigest([
      {
        repoRelativePath: 'synthetic/assertions.ts',
        contentDigest: contentDigest('synthetic.file.assertions.v1', { version: 2 }),
      },
    ]),
  };
  const driftedRegistry = createScenarioContractRegistrySnapshot({
    ...registryBody(originalRegistry),
    registryRevision: contentDigest('registry.closure-drift.revision', { version: 1 }),
    executionContracts: [driftedExecution],
  });
  const driftedManifest = createScenarioManifest(manifestBody(driftedRegistry, [originalCase]));
  const driftedPlan = planScenarios(driftedManifest, compiled);
  assert.notEqual(driftedRegistry.contentDigest, originalRegistry.contentDigest);
  assert.notEqual(driftedManifest.contentDigest, originalManifest.contentDigest);
  assert.notEqual(driftedPlan.planDigest, originalPlan.planDigest);
  assert.equal(
    driftedPlan.orderedCases[0]!.implementationClosureDigest,
    driftedExecution.implementationClosureDigest,
  );
});

function planScenarios(manifest: Parameters<typeof planScenariosWithAuthority>[0], compiled: Parameters<typeof planScenariosWithAuthority>[1]) { return planScenariosWithAuthority(manifest, compiled, syntheticCapabilityAuthority()); }
