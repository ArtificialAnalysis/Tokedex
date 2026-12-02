import { syntheticCapabilityAuthority } from './synthetic-fixture.js';
import {
  createRunAuthorization,
  type RunAuthorization,
  type RunAuthorizationInput,
} from '../authorization.js';
import { createCallBudget, type CallBudget } from '../call-budget.js';
import {
  createScenarioExecutorRegistry,
  type ScenarioExecutor,
  type ScenarioExecutorRegistry,
} from '../executor-registry.js';
import { planScenarios as planScenariosWithAuthority, type ConstructedConformancePlan } from '../plan.js';
import { createScenarioManifest } from '../scenario-manifest.js';
import type { SourceRevision } from '../types.js';
import {
  syntheticCompiledConfiguration,
  syntheticScenarioCase,
  syntheticScenarioContractRegistry,
  syntheticSourceRevision,
} from './synthetic-fixture.js';

export function executorRegistryForPlan(
  plan: ConstructedConformancePlan,
  executor: ScenarioExecutor,
): ScenarioExecutorRegistry {
  return createScenarioExecutorRegistry(plan.scenarioContractRegistry.executionContracts.map(
    (executionContract) => ({ executionContract, executor }),
  ));
}

export function authorizationForPlan(
  plan: ConstructedConformancePlan,
  overrides: Partial<RunAuthorizationInput> = {},
): RunAuthorization {
  const providerOrder = [...new Set(
    plan.orderedCases.map((authority) => authority.scenario.route.providerId),
  )];
  const body: RunAuthorizationInput = {
    schemaVersion: 'live-conformance-run-authorization.v1',
    authorizationId: 'authorization.synthetic.1',
    planDigest: plan.planDigest,
    manifestDigest: plan.manifestDigest,
    scenarioContractRegistryDigest: plan.scenarioContractRegistryDigest,
    source: plan.source,
    sourceRevision: syntheticSourceRevision,
    orderedCases: plan.orderedCases,
    providerCaps: providerOrder.map((providerId) => ({
      providerId,
      callCap: plan.orderedCases
        .filter((authority) => authority.scenario.route.providerId === providerId)
        .reduce((sum, authority) => sum + authority.scenario.maxCalls, 0),
    })),
    globalCallCap: plan.orderedCases.reduce((sum, authority) => sum + authority.scenario.maxCalls, 0),
    runId: 'run.synthetic.1',
    evidenceId: 'evidence.synthetic.1',
    evidenceDestinationId: 'destination.synthetic.1',
    ...overrides,
  };
  return createRunAuthorization(body);
}

export function syntheticHarness(input: {
  readonly caseCount?: 1 | 2;
  readonly minCalls?: number;
  readonly maxCalls?: number;
  readonly callsByCase?: readonly [
    { readonly minCalls: number; readonly maxCalls: number },
    { readonly minCalls: number; readonly maxCalls: number },
  ];
  readonly providerCaps?: RunAuthorizationInput['providerCaps'];
  readonly globalCallCap?: number;
  readonly authorizationId?: string;
  readonly runId?: string;
  readonly evidenceId?: string;
  readonly evidenceDestinationId?: string;
  readonly budgetId?: string;
  readonly sourceRevision?: SourceRevision;
} = {}): {
  readonly plan: ConstructedConformancePlan;
  readonly authorization: RunAuthorization;
  readonly budget: CallBudget;
} {
  const compiled = syntheticCompiledConfiguration();
  const count = input.caseCount ?? 2;
  const alphaCalls = input.callsByCase?.[0] ?? { minCalls: input.minCalls ?? 1, maxCalls: input.maxCalls ?? 1 };
  const betaCalls = input.callsByCase?.[1] ?? { minCalls: input.minCalls ?? 1, maxCalls: input.maxCalls ?? 1 };
  const cases = [
    {
      ...syntheticScenarioCase(compiled, 0, 'alpha-bounded'),
      ...alphaCalls,
    },
    {
      ...syntheticScenarioCase(compiled, 1, 'beta-bounded', 5),
      ...betaCalls,
    },
  ].slice(0, count);
  const manifest = createScenarioManifest({
    schemaVersion: 'live-conformance-scenario-manifest.v1',
    manifestId: 'synthetic-reviewed-scenarios',
    review: { decision: 'approved', reviewId: 'review.synthetic.1' },
    source: {
      reviewedSourceDigest: compiled.revisionInputs.reviewedSourceDigest,
      compiledConfigurationRevision: compiled.revision,
      compiledConfigurationDigest: compiled.contentDigest,
    },
    scenarioContractRegistry: syntheticScenarioContractRegistry(count),
    cases,
  });
  const plan = planScenarios(manifest, compiled);
  const authorization = authorizationForPlan(plan, {
    authorizationId: input.authorizationId ?? 'authorization.synthetic.1',
    ...(input.providerCaps === undefined ? {} : { providerCaps: input.providerCaps }),
    globalCallCap: input.globalCallCap ?? cases.reduce((sum, scenario) => sum + scenario.maxCalls, 0),
    runId: input.runId ?? 'run.synthetic.1',
    evidenceId: input.evidenceId ?? 'evidence.synthetic.1',
    evidenceDestinationId: input.evidenceDestinationId ?? 'destination.synthetic.1',
    sourceRevision: input.sourceRevision ?? syntheticSourceRevision,
  });
  return {
    plan,
    authorization,
    budget: createCallBudget({
      budgetId: input.budgetId ?? 'budget.synthetic.1',
      authorization,
    }),
  };
}

function planScenarios(manifest: Parameters<typeof planScenariosWithAuthority>[0], compiled: Parameters<typeof planScenariosWithAuthority>[1]) { return planScenariosWithAuthority(manifest, compiled, syntheticCapabilityAuthority()); }
