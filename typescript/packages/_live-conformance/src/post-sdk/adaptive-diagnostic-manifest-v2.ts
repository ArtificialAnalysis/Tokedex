import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";
import { EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2 } from "./external-gateway-contract-v2.js";
import { createPostSdkCurrentConfigManifestV2 } from "./manifest-v2.js";

export const POST_SDK_ADAPTIVE_DIAGNOSTIC_CASE_ID_V2 = "post-sdk.anthropic.adaptive-diagnostic.initial.v5";
export const POST_SDK_ADAPTIVE_DIAGNOSTIC_CONTRACT_V2 = Object.freeze({
  scenarioContractId: "scenario.post-sdk.adaptive-diagnostic.initial.v5",
  executorContractId: "executor.post-sdk.adaptive-diagnostic.initial.v5",
} as const);

/** Every local source file that can alter this diagnostic executor or receipt. */
export const POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2 = Object.freeze([
  // Common gateway composition plus the diagnostic-only authority path.
  ...EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2,
  "typescript/packages/_live-conformance/src/framework/authorization.ts",
  "typescript/packages/_live-conformance/src/framework/call-budget.ts",
  "typescript/packages/_live-conformance/src/framework/control-error.ts",
  "typescript/packages/_live-conformance/src/framework/deep-freeze.ts",
  "typescript/packages/_live-conformance/src/framework/implementation-closure.ts",
  "typescript/packages/_live-conformance/src/framework/plan.ts",
  "typescript/packages/_live-conformance/src/framework/scenario-contract-registry.ts",
  "typescript/packages/_live-conformance/src/framework/scenario-manifest.ts",
  "typescript/packages/_live-conformance/src/framework/types.ts",
] as const);

/** The exact original unforced adaptive-high initial selection, sealed apart from combined44. */
export function createPostSdkAdaptiveDiagnosticManifestV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly reviewId: string;
  readonly implementationClosureDigest: string;
}) {
  return createPostSdkCurrentConfigManifestV2({
    compiled: input.compiled,
    reviewId: input.reviewId,
    implementationClosureDigest: input.implementationClosureDigest,
    caseId: POST_SDK_ADAPTIVE_DIAGNOSTIC_CASE_ID_V2,
    groupId: "anthropic-claude-sonnet-5-messages",
    minCalls: 1,
    maxCalls: 1,
    behaviorContractIds: [
      "behavior.chat.history.v1",
      "behavior.anthropic.messages.function-roundtrip.v1",
      "behavior.anthropic.messages.adaptive-reasoning.v1",
      "behavior.anthropic.messages.adaptive-signed-reasoning-state.v1",
      "behavior.anthropic.messages.adaptive-signed-tool-continuation.v1",
    ],
    parameterValues: [
      { behaviorContractId: "behavior.anthropic.messages.adaptive-reasoning.v1", parameterId: "reasoning.mode", value: "adaptive" },
      { behaviorContractId: "behavior.anthropic.messages.adaptive-reasoning.v1", parameterId: "reasoning.effort", value: "high" },
      { behaviorContractId: "behavior.anthropic.messages.adaptive-signed-reasoning-state.v1", parameterId: "continuation.signed-state-kind", value: "thinking-signature" },
    ],
    diagnosticContract: POST_SDK_ADAPTIVE_DIAGNOSTIC_CONTRACT_V2,
  });
}
