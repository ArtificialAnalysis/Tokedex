import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";
import { createPostSdkCurrentConfigManifestV2 } from "./manifest-v2.js";
import { POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2 } from "./history-diagnostic-v2.js";
import { POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2 } from "./adaptive-diagnostic-manifest-v2.js";

export const POST_SDK_HISTORY_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2 = Object.freeze([
  ...POST_SDK_ADAPTIVE_DIAGNOSTIC_IMPLEMENTATION_PATHS_V2,
] as const);

export function createPostSdkAnthropicHistoryDiagnosticManifestV2(input: {
  readonly compiled: CompiledProviderConfiguration;
  readonly reviewId: string;
  readonly implementationClosureDigest: string;
}) {
  const descriptor = POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2;
  return createPostSdkCurrentConfigManifestV2({
    compiled: input.compiled, reviewId: input.reviewId,
    implementationClosureDigest: input.implementationClosureDigest,
    caseId: descriptor.caseId, groupId: descriptor.groupId,
    minCalls: descriptor.minCalls, maxCalls: descriptor.maxCalls,
    behaviorContractIds: descriptor.behaviorContractIds,
    diagnosticContract: {
      scenarioContractId: descriptor.scenarioContractId,
      executorContractId: descriptor.executorContractId,
    },
  });
}
