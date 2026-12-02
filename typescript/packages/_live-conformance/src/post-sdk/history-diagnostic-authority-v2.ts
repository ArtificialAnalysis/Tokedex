import { createRunAuthorization, type RunAuthorization } from "../framework/authorization.js";
import { validateConstructedConformancePlan, type ConstructedConformancePlan } from "../framework/plan.js";
import type { SourceRevision } from "../framework/types.js";
import { POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2 } from "./history-diagnostic-v2.js";

export interface PostSdkAnthropicHistoryDiagnosticAuthorityV2 {
  readonly authorizationId: string; readonly runId: string; readonly evidenceId: string; readonly evidenceDestinationId: string;
  readonly sourceRevision: SourceRevision; readonly reviewedSourceDigest: string; readonly compiledConfigurationRevision: string;
  readonly compiledConfigurationDigest: string; readonly manifestDigest: string; readonly scenarioContractRegistryDigest: string; readonly planDigest: string;
}

export function authorizePostSdkAnthropicHistoryDiagnosticPlanV2(input: ConstructedConformancePlan, authority: PostSdkAnthropicHistoryDiagnosticAuthorityV2): RunAuthorization {
  const plan = validateConstructedConformancePlan(input); const [only] = plan.orderedCases; const d = POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2;
  if (only === undefined || plan.orderedCases.length !== 1 || only.scenario.caseId !== d.caseId || only.scenario.scenarioContractId !== d.scenarioContractId || only.executorContractId !== d.executorContractId || only.scenario.minCalls !== 1 || only.scenario.maxCalls !== 1 || only.scenario.route.providerId !== "anthropic") throw new Error("history diagnostic authority requires its exact one-call case");
  for (const [actual, expected] of [[plan.source.reviewedSourceDigest, authority.reviewedSourceDigest], [plan.source.compiledConfigurationRevision, authority.compiledConfigurationRevision], [plan.source.compiledConfigurationDigest, authority.compiledConfigurationDigest], [plan.manifestDigest, authority.manifestDigest], [plan.scenarioContractRegistryDigest, authority.scenarioContractRegistryDigest], [plan.planDigest, authority.planDigest]] as const) if (actual !== expected) throw new Error("history diagnostic authority does not match plan");
  return createRunAuthorization({ schemaVersion: "live-conformance-run-authorization.v1", authorizationId: authority.authorizationId, planDigest: plan.planDigest, manifestDigest: plan.manifestDigest, scenarioContractRegistryDigest: plan.scenarioContractRegistryDigest, source: plan.source, sourceRevision: authority.sourceRevision, orderedCases: plan.orderedCases, providerCaps: [{ providerId: "anthropic", callCap: 1 }], globalCallCap: 1, runId: authority.runId, evidenceId: authority.evidenceId, evidenceDestinationId: authority.evidenceDestinationId });
}
