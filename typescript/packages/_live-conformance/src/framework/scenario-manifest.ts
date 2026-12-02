import {
  assertSecretFreeArtifact,
  canonicalJson,
  contentDigest,
  type JsonValue,
} from '@tokedex/provider-configuration';
import {
  ScenarioManifestBodySchema,
  ScenarioManifestSchema,
  type ScenarioManifest,
  type ScenarioManifestBody,
} from './types.js';
import {
  parseScenarioContractRegistrySnapshot,
  validateRegistryClosureForCases,
} from './scenario-contract-registry.js';
import { deepFreeze } from './deep-freeze.js';

function assertUnique(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label}`);
}

function validateManifestShape(manifest: ScenarioManifest): void {
  assertUnique(manifest.cases.map((scenario) => scenario.caseId), 'scenario case ID');
  validateRegistryClosureForCases(manifest.scenarioContractRegistry, manifest.cases);
  for (const scenario of manifest.cases) {
    if (scenario.minCalls > scenario.maxCalls) {
      throw new Error(`Scenario ${scenario.caseId} minimum calls exceed maximum calls`);
    }
    assertUnique(scenario.behaviorContractIds, `behavior contract in ${scenario.caseId}`);
    assertUnique(
      scenario.parameterValues.map((parameter) => `${parameter.behaviorContractId}\0${parameter.parameterId}`),
      `parameter value in ${scenario.caseId}`,
    );
  }
}

export function createScenarioManifest(input: ScenarioManifestBody): ScenarioManifest {
  const parsedBody = ScenarioManifestBodySchema.parse(input);
  const body = {
    ...parsedBody,
    scenarioContractRegistry: parseScenarioContractRegistrySnapshot(parsedBody.scenarioContractRegistry),
  };
  assertSecretFreeArtifact(body as unknown as JsonValue);
  const manifest = ScenarioManifestSchema.parse({
    ...body,
    contentDigest: contentDigest('live-conformance-scenario-manifest.v1', body as unknown as JsonValue),
  });
  validateManifestShape(manifest);
  assertSecretFreeArtifact(manifest as unknown as JsonValue);
  return deepFreeze(manifest);
}

export function parseScenarioManifest(input: unknown): ScenarioManifest {
  const manifest = ScenarioManifestSchema.parse(input);
  const { contentDigest: declaredDigest, ...body } = manifest;
  const expectedDigest = contentDigest('live-conformance-scenario-manifest.v1', body as unknown as JsonValue);
  if (declaredDigest !== expectedDigest) throw new Error('Scenario manifest content digest mismatch');
  validateManifestShape(manifest);
  canonicalJson(manifest as unknown as JsonValue);
  assertSecretFreeArtifact(manifest as unknown as JsonValue);
  parseScenarioContractRegistrySnapshot(manifest.scenarioContractRegistry);
  return deepFreeze(manifest);
}
