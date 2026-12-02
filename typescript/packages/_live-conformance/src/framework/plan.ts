import {
  assertSecretFreeArtifact,
  canonicalJson,
  contentDigest,
  validateCompiledProviderConfiguration,
  type CompiledProviderConfiguration,
  type JsonValue,
  type UpstreamCapabilityAuthority,
} from '@tokedex/provider-configuration';
import { parseScenarioManifest } from './scenario-manifest.js';
import { routeContractIdentity } from './route-identity.js';
import {
  parseScenarioContractRegistrySnapshot,
  resolveScenarioCaseAuthority,
  validateRegistryClosureForCases,
} from './scenario-contract-registry.js';
import { ControlRejection } from './control-error.js';
import { deepFreeze } from './deep-freeze.js';
import {
  ConformancePlanSchema,
  type ConformancePlan,
  type ScenarioCase,
  type ScenarioManifest,
} from './types.js';

declare const constructedPlanBrand: unique symbol;
export type ConstructedConformancePlan = ConformancePlan & { readonly [constructedPlanBrand]: true };

const constructedPlans = new WeakSet<object>();

function compareCanonical(left: unknown, right: unknown): boolean {
  return canonicalJson(left as JsonValue) === canonicalJson(right as JsonValue);
}

function domainContains(
  domain: CompiledProviderConfiguration['parameterDomainDefinitions'][number]['domain'],
  value: boolean | number | string,
): boolean {
  if (domain.kind === 'enum') return domain.values.some((candidate) => Object.is(candidate, value));
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= domain.minimum &&
    value <= domain.maximum &&
    (value - domain.minimum) % domain.step === 0
  );
}

function validateCase(
  scenario: ScenarioCase,
  compiled: CompiledProviderConfiguration,
): void {
  const deployment = compiled.deployments.find((candidate) => candidate.deploymentId === scenario.route.deploymentId);
  if (deployment === undefined) throw new Error(`Scenario ${scenario.caseId} selects an unknown deployment`);
  const operation = deployment.operations.find((candidate) => candidate.operationId === scenario.route.operationId);
  if (operation === undefined) throw new Error(`Scenario ${scenario.caseId} selects an unknown operation`);
  if (deployment.limits.maxNativeAttempts !== 1 || scenario.route.maxNativeAttempts !== 1) {
    throw new Error(`Scenario ${scenario.caseId} requires exactly one compiled native attempt`);
  }
  if (!compareCanonical(scenario.route, routeContractIdentity(deployment, operation))) {
    throw new Error(`Scenario ${scenario.caseId} route contract identity mismatch`);
  }

  const effectiveBindings = new Map(
    operation.effectiveBehaviorBindings.map((binding) => [binding.behaviorContractId, binding]),
  );
  const definitions = new Map(
    compiled.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition]),
  );
  const selectedIds = new Set(scenario.behaviorContractIds);
  for (const behaviorContractId of scenario.behaviorContractIds) {
    const binding = effectiveBindings.get(behaviorContractId);
    const definition = definitions.get(behaviorContractId);
    if (binding === undefined || definition === undefined) {
      throw new Error(`Scenario ${scenario.caseId} selects behavior outside the compiled effective route`);
    }
    for (const requiredId of definition.requiredBehaviorContractIds) {
      if (!selectedIds.has(requiredId)) {
        throw new Error(`Scenario ${scenario.caseId} omits required behavior ${requiredId}`);
      }
    }
    const supplied = new Map(
      scenario.parameterValues
        .filter((parameter) => parameter.behaviorContractId === behaviorContractId)
        .map((parameter) => [parameter.parameterId, parameter.value]),
    );
    const requirements = new Map(
      definition.parameterRequirements.map((requirement) => [requirement.parameterId, requirement]),
    );
    const domains = new Map(binding.parameterBindings.map((parameter) => [parameter.parameterId, parameter.parameterDomainId]));
    for (const requirement of definition.parameterRequirements) {
      if (requirement.required && !supplied.has(requirement.parameterId)) {
        throw new Error(`Scenario ${scenario.caseId} omits required parameter ${requirement.parameterId}`);
      }
    }
    for (const [parameterId, value] of supplied) {
      if (!requirements.has(parameterId)) {
        throw new Error(`Scenario ${scenario.caseId} supplies unknown parameter ${parameterId}`);
      }
      const domainId = domains.get(parameterId);
      const domain = compiled.parameterDomainDefinitions.find((candidate) => candidate.parameterDomainId === domainId);
      if (domain === undefined || !domainContains(domain.domain, value)) {
        throw new Error(`Scenario ${scenario.caseId} parameter ${parameterId} is outside its compiled effective domain`);
      }
    }
  }
  for (const parameter of scenario.parameterValues) {
    if (!selectedIds.has(parameter.behaviorContractId)) {
      throw new Error(`Scenario ${scenario.caseId} supplies a parameter for an unselected behavior`);
    }
  }
}

export function planScenarios(
  manifestInput: ScenarioManifest,
  compiledInput: CompiledProviderConfiguration,
  authority: UpstreamCapabilityAuthority,
): ConstructedConformancePlan {
  const manifest = parseScenarioManifest(manifestInput);
  const compiled = validateCompiledProviderConfiguration(compiledInput, authority);
  if (
    manifest.source.reviewedSourceDigest !== compiled.revisionInputs.reviewedSourceDigest ||
    manifest.source.compiledConfigurationRevision !== compiled.revision ||
    manifest.source.compiledConfigurationDigest !== compiled.contentDigest
  ) {
    throw new Error('Scenario manifest source identity does not match compiled configuration');
  }
  for (const scenario of manifest.cases) validateCase(scenario, compiled);
  const scenarioContractRegistry = validateRegistryClosureForCases(
    manifest.scenarioContractRegistry,
    manifest.cases,
  );
  const body = {
    schemaVersion: 'live-conformance-plan.v1' as const,
    manifestId: manifest.manifestId,
    manifestDigest: manifest.contentDigest,
    scenarioContractRegistryDigest: scenarioContractRegistry.contentDigest,
    source: manifest.source,
    scenarioContractRegistry,
    orderedCases: manifest.cases.map((scenario) => resolveScenarioCaseAuthority(
      scenarioContractRegistry,
      scenario,
    )),
  };
  const plan = deepFreeze(ConformancePlanSchema.parse({
    ...body,
    planDigest: contentDigest('live-conformance-plan.v1', body as unknown as JsonValue),
  })) as ConstructedConformancePlan;
  assertSecretFreeArtifact(plan as unknown as JsonValue);
  constructedPlans.add(plan);
  return plan;
}

export function validateConstructedConformancePlan(input: unknown): ConstructedConformancePlan {
  if (input === null || typeof input !== 'object' || !constructedPlans.has(input)) {
    throw new ControlRejection('plan-required');
  }
  const plan = ConformancePlanSchema.parse(input);
  const { planDigest, ...body } = plan;
  const expected = contentDigest('live-conformance-plan.v1', body as unknown as JsonValue);
  if (planDigest !== expected) throw new Error('Conformance plan digest mismatch');
  const registry = parseScenarioContractRegistrySnapshot(plan.scenarioContractRegistry);
  if (plan.scenarioContractRegistryDigest !== registry.contentDigest) {
    throw new ControlRejection('scenario-contract-registry-mismatch');
  }
  validateRegistryClosureForCases(registry, plan.orderedCases.map((authority) => authority.scenario));
  for (const authority of plan.orderedCases) {
    if (!compareCanonical(authority, resolveScenarioCaseAuthority(registry, authority.scenario))) {
      throw new ControlRejection('scenario-contract-authority-mismatch');
    }
  }
  assertSecretFreeArtifact(plan as unknown as JsonValue);
  if (canonicalJson(plan as unknown as JsonValue) !== canonicalJson(input as JsonValue)) {
    throw new ControlRejection('plan-identity-mismatch');
  }
  return input as ConstructedConformancePlan;
}
