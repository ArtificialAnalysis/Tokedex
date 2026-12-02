import { createRunAuthorization, type RunAuthorization } from "../framework/authorization.js";
import { validateConstructedConformancePlan, type ConstructedConformancePlan } from "../framework/plan.js";
import type { SourceRevision } from "../framework/types.js";

export interface PostSdkAdaptiveDiagnosticAuthorityV2 {
  readonly authorizationId: string;
  readonly runId: string;
  readonly evidenceId: string;
  readonly evidenceDestinationId: string;
  readonly sourceRevision: SourceRevision;
  readonly reviewedSourceDigest: string;
  readonly compiledConfigurationRevision: string;
  readonly compiledConfigurationDigest: string;
  readonly manifestDigest: string;
  readonly scenarioContractRegistryDigest: string;
  readonly planDigest: string;
}

/** Pure authority for the distinct, one-call Anthropic adaptive diagnostic. */
export function authorizePostSdkAdaptiveDiagnosticPlanV2(input: ConstructedConformancePlan, authority: PostSdkAdaptiveDiagnosticAuthorityV2): RunAuthorization {
  const plan = validateConstructedConformancePlan(input);
  const [only] = plan.orderedCases;
  if (only === undefined || plan.orderedCases.length !== 1 || only.scenario.caseId !== "post-sdk.anthropic.adaptive-diagnostic.initial.v5" || only.scenario.scenarioContractId !== "scenario.post-sdk.adaptive-diagnostic.initial.v5" || only.executorContractId !== "executor.post-sdk.adaptive-diagnostic.initial.v5" || only.scenario.minCalls !== 1 || only.scenario.maxCalls !== 1 || only.scenario.route.providerId !== "anthropic") throw new Error("adaptive diagnostic authority requires its exact one-call case");
  for (const [actual, expected] of [[plan.source.reviewedSourceDigest, authority.reviewedSourceDigest], [plan.source.compiledConfigurationRevision, authority.compiledConfigurationRevision], [plan.source.compiledConfigurationDigest, authority.compiledConfigurationDigest], [plan.manifestDigest, authority.manifestDigest], [plan.scenarioContractRegistryDigest, authority.scenarioContractRegistryDigest], [plan.planDigest, authority.planDigest]] as const) if (actual !== expected) throw new Error("adaptive diagnostic authority does not match plan");
  return createRunAuthorization({ schemaVersion: "live-conformance-run-authorization.v1", authorizationId: authority.authorizationId, planDigest: plan.planDigest, manifestDigest: plan.manifestDigest, scenarioContractRegistryDigest: plan.scenarioContractRegistryDigest, source: plan.source, sourceRevision: authority.sourceRevision, orderedCases: plan.orderedCases, providerCaps: [{ providerId: "anthropic", callCap: 1 }], globalCallCap: 1, runId: authority.runId, evidenceId: authority.evidenceId, evidenceDestinationId: authority.evidenceDestinationId });
}
