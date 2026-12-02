import { validateFixtureCompiled as validateCompiledProviderConfiguration } from '../../../provider-configuration/src/compiled-validation.fixtures.js';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'vitest';

import {
  createProviderBaselineScenarioContractRegistry,
  providerBaselineImplementationClosureDigestFromReader,
  providerBaselineImplementationClosureDigestFromRecords,
  PROVIDER_BASELINE_IMPLEMENTATION_PATHS,
  PROVIDER_BASELINE_SCENARIO_SPECS,
} from './contracts.js';
import { implementationSourceRecords } from './test-fixture.test.js';

test('historical implementation closure retains exact source paths and mutation-sensitive identities', async () => {
  assert.deepEqual(PROVIDER_BASELINE_IMPLEMENTATION_PATHS, [
    'typescript/packages/_live-conformance/src/provider-baseline/execution-support.ts',
    'typescript/packages/_live-conformance/src/provider-baseline/executors.ts',
  ]);
  const records = implementationSourceRecords();
  const digest = providerBaselineImplementationClosureDigestFromRecords(records);
  assert.equal(
    await providerBaselineImplementationClosureDigestFromReader((path) =>
      records.find((record) => record.repoRelativePath === path)!.sourceText),
    digest,
  );
  assert.notEqual(providerBaselineImplementationClosureDigestFromRecords(implementationSourceRecords(2)), digest);
  for (const changedPath of PROVIDER_BASELINE_IMPLEMENTATION_PATHS) {
    const changed = records.map((record) => record.repoRelativePath === changedPath
      ? { ...record, sourceText: `${record.sourceText}// mutation\n` }
      : record);
    assert.notEqual(
      providerBaselineImplementationClosureDigestFromRecords(changed),
      digest,
      `${changedPath} mutation must change the closure digest`,
    );
  }
  assert.throws(
    () => providerBaselineImplementationClosureDigestFromRecords(records.slice(0, 1)),
    /exactly match/u,
  );
  assert.throws(
    () => providerBaselineImplementationClosureDigestFromRecords([
      ...records,
      { repoRelativePath: 'typescript/packages/providers/openai/src/client.ts', sourceText: '// excluded\n' },
    ]),
    /exactly match/u,
  );
  assert.ok(PROVIDER_BASELINE_IMPLEMENTATION_PATHS.every((path) => !path.endsWith('.test.ts')));
  assert.ok(PROVIDER_BASELINE_IMPLEMENTATION_PATHS.every((path) => !path.includes('/packages/providers/')));
});

test('historical production declarations have no dispatch or runtime admission path', () => {
  const production = readdirSync(new URL('.', import.meta.url))
    .filter((filename) => filename.endsWith('.ts') && !filename.endsWith('.test.ts'))
    .sort();
  assert.deepEqual(production, ['compiled-configuration.ts', 'contracts.ts', 'execution-support.ts', 'manifest.ts']);
  for (const filename of production) {
    const source = readFileSync(new URL(filename, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /@tokedex\/(?:openai|anthropic|google|core|sdk)|process\.env|globalThis\.fetch|validateCompiledProviderConfiguration|planScenarios/u, filename);
  }
});

test('registry is closed over the sealed execution contracts, fourteen scenarios, and every predicate', () => {
  const closureDigest = providerBaselineImplementationClosureDigestFromRecords(implementationSourceRecords());
  const registry = createProviderBaselineScenarioContractRegistry(closureDigest);
  assert.equal(registry.executionContracts.length, new Set(
    PROVIDER_BASELINE_SCENARIO_SPECS.map((scenario) => scenario.executorContractId),
  ).size);
  assert.equal(registry.scenarioContracts.length, 14);
  assert.deepEqual(
    registry.scenarioContracts.map((contract) => contract.scenarioContractId),
    PROVIDER_BASELINE_SCENARIO_SPECS.map((scenario) => scenario.scenarioContractId),
  );
  for (const execution of registry.executionContracts) {
    assert.equal(execution.implementationClosureDigest, closureDigest);
    const selected = new Set(registry.scenarioContracts
      .filter((scenario) => scenario.executorContractId === execution.executorContractId)
      .flatMap((scenario) => scenario.evidencePredicateIds));
    assert.deepEqual([...selected].sort(), [...execution.supportedEvidencePredicateIds].sort());
  }
});
