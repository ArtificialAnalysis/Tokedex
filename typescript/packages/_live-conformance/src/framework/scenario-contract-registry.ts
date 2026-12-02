import {
  assertSecretFreeArtifact,
  canonicalJson,
  contentDigest,
  type JsonValue,
} from '@tokedex/provider-configuration';
import {
  ExecutionContractDefinitionSchema,
  ScenarioCaseAuthoritySchema,
  ScenarioContractDefinitionBodySchema,
  ScenarioContractDefinitionSchema,
  ScenarioContractRegistryBodySchema,
  ScenarioContractRegistrySnapshotSchema,
  type ExecutionContractDefinition,
  type ScenarioCase,
  type ScenarioCaseAuthority,
  type ScenarioContractDefinition,
  type ScenarioContractDefinitionBody,
  type ScenarioContractRegistryBody,
  type ScenarioContractRegistrySnapshot,
} from './types.js';
import { deepFreeze } from './deep-freeze.js';

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`);
}

export function validateExecutionContractDefinition(input: unknown): ExecutionContractDefinition {
  const definition = ExecutionContractDefinitionSchema.parse(input);
  assertUnique(definition.supportedEvidencePredicateIds, 'supported evidence predicate ID');
  const predicateIds = definition.evidencePredicateDefinitions.map((predicate) => predicate.evidencePredicateId);
  assertUnique(predicateIds, 'evidence predicate definition ID');
  if (canonicalJson(predicateIds) !== canonicalJson(definition.supportedEvidencePredicateIds)) {
    throw new Error('Supported evidence predicate IDs do not exactly match their definitions');
  }
  const positions = new Map(predicateIds.map((predicateId, index) => [predicateId, index]));
  for (const [index, predicate] of definition.evidencePredicateDefinitions.entries()) {
    assertUnique(predicate.requiredEvidencePredicateIds, `required predicate in ${predicate.evidencePredicateId}`);
    for (const requiredId of predicate.requiredEvidencePredicateIds) {
      const requiredPosition = positions.get(requiredId);
      if (requiredPosition === undefined) throw new Error('Evidence predicate dependency is missing');
      if (requiredPosition >= index) throw new Error('Evidence predicate dependencies must precede dependents');
    }
  }
  assertSecretFreeArtifact(definition as unknown as JsonValue);
  return deepFreeze(definition);
}

export function createScenarioContractDefinition(
  input: ScenarioContractDefinitionBody,
): ScenarioContractDefinition {
  const body = ScenarioContractDefinitionBodySchema.parse(input);
  const definition = ScenarioContractDefinitionSchema.parse({
    ...body,
    contentDigest: contentDigest('live-conformance-scenario-contract.v1', body as unknown as JsonValue),
  });
  assertSecretFreeArtifact(definition as unknown as JsonValue);
  return deepFreeze(definition);
}

export function parseScenarioContractDefinition(input: unknown): ScenarioContractDefinition {
  const definition = ScenarioContractDefinitionSchema.parse(input);
  const { contentDigest: declaredDigest, ...body } = definition;
  const expectedDigest = contentDigest('live-conformance-scenario-contract.v1', body as unknown as JsonValue);
  if (declaredDigest !== expectedDigest) throw new Error('Scenario contract content digest mismatch');
  assertSecretFreeArtifact(definition as unknown as JsonValue);
  return deepFreeze(definition);
}

function validateRegistry(snapshot: ScenarioContractRegistrySnapshot): void {
  assertUnique(snapshot.executionContracts.map((contract) => contract.executorContractId), 'executor contract ID');
  const executionContracts = new Map(snapshot.executionContracts.map((contract) => {
    const validated = validateExecutionContractDefinition(contract);
    return [validated.executorContractId, validated] as const;
  }));
  assertUnique(snapshot.scenarioContracts.map((contract) => contract.scenarioContractId), 'scenario contract ID');
  const scenarioContracts = new Map(snapshot.scenarioContracts.map((contract) => {
    const validated = parseScenarioContractDefinition(contract);
    return [validated.scenarioContractId, validated] as const;
  }));

  const referencedExecutionContracts = new Set<string>();
  const selectedPredicates = new Map<string, Set<string>>();
  for (const scenario of scenarioContracts.values()) {
    const execution = executionContracts.get(scenario.executorContractId);
    if (
      execution === undefined ||
      execution.executorContractRevision !== scenario.executorContractRevision
    ) {
      throw new Error('Scenario contract selects an unknown executor contract identity');
    }
    referencedExecutionContracts.add(execution.executorContractId);
    assertUnique(scenario.evidencePredicateIds, `scenario predicate in ${scenario.scenarioContractId}`);
    const predicates = new Map(
      execution.evidencePredicateDefinitions.map((predicate) => [predicate.evidencePredicateId, predicate]),
    );
    for (const [index, predicateId] of scenario.evidencePredicateIds.entries()) {
      const predicate = predicates.get(predicateId);
      if (predicate === undefined) throw new Error('Scenario contract selects an unsupported evidence predicate');
      for (const requiredId of predicate.requiredEvidencePredicateIds) {
        const requiredPosition = scenario.evidencePredicateIds.indexOf(requiredId);
        if (requiredPosition < 0) throw new Error('Scenario contract omits a required evidence predicate');
        if (requiredPosition >= index) {
          throw new Error('Scenario evidence predicate dependencies must precede dependents');
        }
      }
      const selected = selectedPredicates.get(execution.executorContractId) ?? new Set<string>();
      selected.add(predicateId);
      selectedPredicates.set(execution.executorContractId, selected);
    }
    const requiredScenarios = scenario.requiredScenarioContractIds ?? [];
    assertUnique(requiredScenarios, `required scenario contract in ${scenario.scenarioContractId}`);
    if (requiredScenarios.includes(scenario.scenarioContractId)) {
      throw new Error('Scenario contract cannot require itself');
    }
    for (const requiredId of requiredScenarios) {
      if (!scenarioContracts.has(requiredId)) throw new Error('Scenario contract dependency is missing');
    }
  }

  if (referencedExecutionContracts.size !== executionContracts.size) {
    throw new Error('Scenario contract registry contains an unreferenced execution contract');
  }
  for (const execution of executionContracts.values()) {
    const selected = selectedPredicates.get(execution.executorContractId) ?? new Set<string>();
    if (
      selected.size !== execution.supportedEvidencePredicateIds.length ||
      execution.supportedEvidencePredicateIds.some((predicateId) => !selected.has(predicateId))
    ) {
      throw new Error('Execution contract contains an unselected evidence predicate');
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (scenarioContractId: string): void => {
    if (visiting.has(scenarioContractId)) throw new Error('Scenario contract dependency cycle');
    if (visited.has(scenarioContractId)) return;
    visiting.add(scenarioContractId);
    const scenario = scenarioContracts.get(scenarioContractId)!;
    for (const requiredId of scenario.requiredScenarioContractIds ?? []) visit(requiredId);
    visiting.delete(scenarioContractId);
    visited.add(scenarioContractId);
  };
  for (const scenarioContractId of scenarioContracts.keys()) visit(scenarioContractId);
  canonicalJson(snapshot as unknown as JsonValue);
  assertSecretFreeArtifact(snapshot as unknown as JsonValue);
}

export function createScenarioContractRegistrySnapshot(
  input: ScenarioContractRegistryBody,
): ScenarioContractRegistrySnapshot {
  const body = ScenarioContractRegistryBodySchema.parse(input);
  const snapshot = ScenarioContractRegistrySnapshotSchema.parse({
    ...body,
    contentDigest: contentDigest('live-conformance-scenario-contract-registry.v1', body as unknown as JsonValue),
  });
  validateRegistry(snapshot);
  return deepFreeze(snapshot);
}

export function parseScenarioContractRegistrySnapshot(input: unknown): ScenarioContractRegistrySnapshot {
  const snapshot = ScenarioContractRegistrySnapshotSchema.parse(input);
  const { contentDigest: declaredDigest, ...body } = snapshot;
  const expectedDigest = contentDigest(
    'live-conformance-scenario-contract-registry.v1',
    body as unknown as JsonValue,
  );
  if (declaredDigest !== expectedDigest) throw new Error('Scenario contract registry content digest mismatch');
  validateRegistry(snapshot);
  return deepFreeze(snapshot);
}

export function validateRegistryClosureForCases(
  registryInput: ScenarioContractRegistrySnapshot,
  cases: readonly ScenarioCase[],
): ScenarioContractRegistrySnapshot {
  const registry = parseScenarioContractRegistrySnapshot(registryInput);
  const scenarioContracts = new Map(
    registry.scenarioContracts.map((contract) => [contract.scenarioContractId, contract]),
  );
  const closure = new Set<string>();
  const include = (scenarioContractId: string): void => {
    if (closure.has(scenarioContractId)) return;
    const contract = scenarioContracts.get(scenarioContractId);
    if (contract === undefined) throw new Error('Scenario case selects an unknown scenario contract');
    closure.add(scenarioContractId);
    for (const requiredId of contract.requiredScenarioContractIds ?? []) include(requiredId);
  };
  for (const scenario of cases) {
    const contract = scenarioContracts.get(scenario.scenarioContractId);
    if (contract === undefined || contract.scenarioRevision !== scenario.scenarioRevision) {
      throw new Error(`Scenario ${scenario.caseId} contract identity mismatch`);
    }
    include(scenario.scenarioContractId);
  }
  if (
    closure.size !== registry.scenarioContracts.length ||
    registry.scenarioContracts.some((contract) => !closure.has(contract.scenarioContractId))
  ) {
    throw new Error('Scenario contract registry contains an unreferenced scenario contract');
  }
  return registry;
}

export function resolveScenarioCaseAuthority(
  registryInput: ScenarioContractRegistrySnapshot,
  scenario: ScenarioCase,
): ScenarioCaseAuthority {
  const registry = parseScenarioContractRegistrySnapshot(registryInput);
  const contract = registry.scenarioContracts.find(
    (candidate) => candidate.scenarioContractId === scenario.scenarioContractId,
  );
  if (contract === undefined || contract.scenarioRevision !== scenario.scenarioRevision) {
    throw new Error(`Scenario ${scenario.caseId} contract identity mismatch`);
  }
  const execution = registry.executionContracts.find(
    (candidate) => candidate.executorContractId === contract.executorContractId &&
      candidate.executorContractRevision === contract.executorContractRevision,
  );
  if (execution === undefined) throw new Error(`Scenario ${scenario.caseId} executor contract is missing`);
  return deepFreeze(ScenarioCaseAuthoritySchema.parse({
    scenario,
    scenarioContractDigest: contract.contentDigest,
    executorContractId: execution.executorContractId,
    executorContractRevision: execution.executorContractRevision,
    implementationClosureDigest: execution.implementationClosureDigest,
    evidencePredicateIds: contract.evidencePredicateIds,
  }));
}
