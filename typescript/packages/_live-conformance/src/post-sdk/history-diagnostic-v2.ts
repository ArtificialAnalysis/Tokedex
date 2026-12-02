import type { ScenarioCaseAuthority } from "../framework/types.js";
import { POST_SDK_COMBINED_CALL_CAPS_V2 } from "./combined-authority-v2.js";
import {
  POST_SDK_GATEWAY_CELLS_V2,
  POST_SDK_RICH_SCENARIOS_V2,
} from "./cohort-v2.js";

/** Fixed authority for the exact one-call Anthropic buffered-history diagnostic. */
export const POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2 = Object.freeze({
  caseId: "post-sdk.anthropic.history-diagnostic.buffered.v2",
  scenarioContractId:
    "scenario.post-sdk.anthropic.history-diagnostic.buffered.v2",
  executorContractId:
    "executor.post-sdk.anthropic.history-diagnostic.buffered.v2",
  groupId: "anthropic-claude-sonnet-5-messages",
  minCalls: 1,
  maxCalls: 1,
  behaviorContractIds: ["behavior.chat.history.v1"],
} as const);

/** Only the complete sealed cohort may retain these classifications outside the diagnostic. */
export function isCombinedAnthropicHistoryFailureAuthorityV2(input: {
  readonly orderedCases: readonly ScenarioCaseAuthority[];
  readonly providerCaps: readonly {
    readonly providerId: string;
    readonly callCap: number;
  }[];
  readonly globalCallCap: number;
  readonly caseId: string;
  readonly groupId: string;
}): boolean {
  const publicShape =
    input.globalCallCap === POST_SDK_COMBINED_CALL_CAPS_V2.global;
  const expectedIds: readonly string[] = [
    ...POST_SDK_RICH_SCENARIOS_V2.map((scenario) => scenario.id),
    ...(publicShape
      ? ["node", "docker"]
      : ["node", "docker", "worker"]
    ).flatMap((runtime) =>
      POST_SDK_GATEWAY_CELLS_V2.map(
        (cell) => `post-sdk.${runtime}.${cell.id}.v5`,
      ),
    ),
  ];
  const caps = publicShape
    ? POST_SDK_COMBINED_CALL_CAPS_V2
    : { global: 44, openai: 21, anthropic: 12, google: 11 };
  if (
    input.globalCallCap !== caps.global ||
    input.providerCaps.length !== 3 ||
    !(["openai", "anthropic", "google"] as const).every(
      (providerId) =>
        input.providerCaps.filter(
          (cap) =>
            cap.providerId === providerId && cap.callCap === caps[providerId],
        ).length === 1,
    ) ||
    input.orderedCases.length !== expectedIds.length ||
    input.orderedCases.some(
      (item, index) => item.scenario.caseId !== expectedIds[index],
    )
  )
    return false;
  const only = input.orderedCases.find(
    (item) => item.scenario.caseId === input.caseId,
  );
  return (
    input.caseId === "anthropic-buffered-history" &&
    input.groupId === POST_SDK_ANTHROPIC_HISTORY_DIAGNOSTIC_V2.groupId &&
    only?.scenario.scenarioContractId ===
      "scenario.post-sdk.current-config.anthropic-buffered-history.v2" &&
    only.executorContractId ===
      "executor.post-sdk.current-config.in-artifact-sdk.anthropic-claude-sonnet-5-messages.v2" &&
    only.scenario.route.providerId === "anthropic" &&
    only.scenario.route.trustedImplementationId === "anthropic.direct" &&
    only.scenario.route.deploymentId ===
      "anthropic-messages--claude-sonnet-5--default" &&
    only.scenario.route.providerDialectId === "anthropic.messages" &&
    only.scenario.route.nativeOperationId === "anthropic.messages.create" &&
    only.scenario.minCalls === 1 &&
    only.scenario.maxCalls === 1 &&
    only.scenario.behaviorContractIds.length === 1 &&
    only.scenario.behaviorContractIds[0] === "behavior.chat.history.v1" &&
    only.scenario.parameterValues.length === 0
  );
}

export const HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2 = Object.freeze([
  "provider-return-failed",
  "history-text-mismatch",
  "history-text-mismatch-length",
  "history-text-mismatch-empty",
  "history-text-mismatch-formatting",
] as const);
export type HistoryDiagnosticFailureKindV2 =
  (typeof HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2)[number];

export function isHistoryDiagnosticFailureKindV2(
  value: unknown,
): value is HistoryDiagnosticFailureKindV2 {
  return HISTORY_DIAGNOSTIC_FAILURE_KINDS_V2.some((kind) => kind === value);
}

/** Classifies a failed exact assertion without retaining text or changing acceptance. */
export function historyTextMismatchKindV2(
  text: string,
  finishReason: string,
): HistoryDiagnosticFailureKindV2 | undefined {
  const trimmed = text.trim();
  if (trimmed === "alpha") return undefined;
  // This is the normalized SDK reason, not a claim about the provider's raw stop reason.
  if (finishReason === "length") return "history-text-mismatch-length";
  if (trimmed.length === 0) return "history-text-mismatch-empty";
  // Strip only boundary ASCII quotes, backticks, asterisks, underscores, and tildes.
  // Interior punctuation, prose, whitespace, and any other characters remain mismatches.
  if (trimmed.toLowerCase().replace(/^["'`*_~]+|["'`*_~]+$/gu, "") === "alpha")
    return "history-text-mismatch-formatting";
  return "history-text-mismatch";
}

/** Carries a closed history classification only; provider details never escape. */
export class HistoryDiagnosticErrorV2 extends Error {
  readonly kind: HistoryDiagnosticFailureKindV2;

  constructor(kind: HistoryDiagnosticFailureKindV2) {
    super(kind);
    this.name = "HistoryDiagnosticErrorV2";
    this.kind = kind;
  }
}
