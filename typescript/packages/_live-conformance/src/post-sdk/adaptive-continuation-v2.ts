import { createRunAuthorization, type RunAuthorization } from '../framework/authorization.js';
import { validateConstructedConformancePlan, type ConstructedConformancePlan } from '../framework/plan.js';
import type { PostSdkAdaptiveDiagnosticAuthorityV2 } from './adaptive-diagnostic-authority-v2.js';
import { POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2 } from './adaptive-diagnostic-manifest-v2.js';
import { POST_SDK_RICH_SCENARIOS_V2 } from './cohort-v2.js';
import { createPostSdkRichScenarioManifestsV2 } from './rich-scenarios-v2.js';

export const POST_SDK_ADAPTIVE_CONTINUATION_OPT_IN_V2 = 'post-sdk.anthropic.adaptive-continuation.v4';
export const POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2 = 'anthropic-adaptive-reasoning-signed-tool-continuation';
export const POST_SDK_ADAPTIVE_CONTINUATION_IMPLEMENTATION_PATHS_V2 = Object.freeze([
  ...POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2,
] as const);

/** The existing rich scenario, with its full assertions and bounded continuation. */
export function createPostSdkAdaptiveContinuationManifestV2(input: Parameters<typeof createPostSdkRichScenarioManifestsV2>[0]) {
  const manifest = createPostSdkRichScenarioManifestsV2(input).find(item => item.cases.length === 1 && item.cases[0]?.caseId === POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2);
  if (manifest === undefined) throw new Error('adaptive continuation scenario is unavailable');
  return manifest;
}

/** Fixed cap-three authority; this qualifier cannot authorize the combined cohort or diagnostics. */
export function authorizePostSdkAdaptiveContinuationPlanV2(input: ConstructedConformancePlan, authority: PostSdkAdaptiveDiagnosticAuthorityV2): RunAuthorization {
  const plan = validateConstructedConformancePlan(input);
  const [only] = plan.orderedCases;
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find(item => item.id === POST_SDK_ADAPTIVE_CONTINUATION_CASE_ID_V2)!;
  if (only === undefined || plan.orderedCases.length !== 1 || only.scenario.caseId !== scenario.id || only.scenario.scenarioContractId !== `scenario.post-sdk.current-config.${scenario.id}.v3` || only.executorContractId !== 'executor.post-sdk.current-config.in-artifact-sdk.anthropic-claude-sonnet-5-messages.v3' || only.scenario.minCalls !== 2 || only.scenario.maxCalls !== 3 || only.scenario.route.providerId !== 'anthropic' || only.scenario.route.trustedImplementationId !== 'anthropic.direct' || only.scenario.route.deploymentId !== 'anthropic-messages--claude-sonnet-5--default' || only.scenario.route.providerDialectId !== 'anthropic.messages' || only.scenario.route.nativeOperationId !== 'anthropic.messages.create' || JSON.stringify(only.scenario.behaviorContractIds) !== JSON.stringify(scenario.behaviorContractIds) || JSON.stringify(only.scenario.parameterValues) !== JSON.stringify(scenario.parameterValues)) throw new Error('adaptive continuation authority requires its exact bounded rich scenario');
  for (const [actual, expected] of [[plan.source.reviewedSourceDigest, authority.reviewedSourceDigest], [plan.source.compiledConfigurationRevision, authority.compiledConfigurationRevision], [plan.source.compiledConfigurationDigest, authority.compiledConfigurationDigest], [plan.manifestDigest, authority.manifestDigest], [plan.scenarioContractRegistryDigest, authority.scenarioContractRegistryDigest], [plan.planDigest, authority.planDigest]] as const) if (actual !== expected) throw new Error('adaptive continuation authority does not match plan');
  return createRunAuthorization({ schemaVersion: 'live-conformance-run-authorization.v1', authorizationId: authority.authorizationId, planDigest: plan.planDigest, manifestDigest: plan.manifestDigest, scenarioContractRegistryDigest: plan.scenarioContractRegistryDigest, source: plan.source, sourceRevision: authority.sourceRevision, orderedCases: plan.orderedCases, providerCaps: [{ providerId: 'anthropic', callCap: 3 }], globalCallCap: 3, runId: authority.runId, evidenceId: authority.evidenceId, evidenceDestinationId: authority.evidenceDestinationId });
}
