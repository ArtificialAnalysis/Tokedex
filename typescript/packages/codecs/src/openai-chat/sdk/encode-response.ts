import {
  type CanonicalResponse,
  type Usage as CanonicalUsage,
  type FunctionCallItem,
  type ModelInvocationResult,
  FidelityError,
  refusalText,
  reasoningText,
  reasoningSummaryText,
  outputText,
  functionCalls,
  fidelityReport,
} from '@tokedex/core/ir';
import type { FinishReason, ChatResponse, ToolCall, AssistantReplayItem } from '@tokedex/core';
import { signatureFor, assistantReplay, reasoningConvenienceText, unambiguousReasoningSignature } from './assistant-replay.js';
import { chatProjectionIssues } from './projection-issues.js';
import { responseLogprobs } from './logprobs.js';
import { namedReason } from '../../shared/termination.js';

export function finishReason(response: CanonicalResponse, publicWire = false): FinishReason {
  switch (namedReason(response)) {
    case "length":
      return "length";
    case "tool_calls":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    case "error":
    case "cancelled":
      return "error";
    case "stop":
    case "pause":
    case "unknown":
    case undefined:
      return response.output.some((item) => item.type === "function_call" || (publicWire && item.type === "custom_tool_call"))
        ? "tool_calls"
        : "stop";
  }
}

export function legacyUsage(
  usage: CanonicalUsage | null | undefined,
): ChatResponse["usage"] {
  if (usage === undefined || usage === null)
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.outputTokensDetails?.reasoningTokens !== undefined
      ? { reasoningOutputTokens: usage.outputTokensDetails.reasoningTokens }
      : {}),
    ...(usage.inputTokensDetails?.cachedTokens !== undefined
      ? { cachedInputTokens: usage.inputTokensDetails.cachedTokens }
      : {}),
    ...(usage.inputTokensDetails?.cacheWriteTokens !== undefined
      ? { cacheCreationInputTokens: usage.inputTokensDetails.cacheWriteTokens }
      : {}),
  };
}

export function legacyToolCall(
  item: FunctionCallItem & { readonly id: string },
): ToolCall {
  let parsed: unknown = item.arguments;
  try {
    parsed = item.arguments === "" ? {} : JSON.parse(item.arguments);
  } catch {
    // Preserve malformed arguments as the model-emitted string.
  }
  const signature = signatureFor(item);
  return {
    id: item.callId,
    name: item.name,
    arguments: parsed,
    ...(signature !== undefined ? { signature } : {}),
  };
}

/** Canonical single response -> public SDK Chat response. */
export function encodeChatSdkResponse(
  result: ModelInvocationResult,
): ChatResponse {
  if (result.responses.length !== 1) {
    throw new FidelityError([
      {
        path: "$.responses",
        feature: "multiple candidates",
        fidelity: "unsupported",
        reason: "Chat SDK ChatResponse represents one candidate",
      },
    ]);
  }
  const response = result.responses[0];
  if (response === undefined)
    throw new FidelityError([
      {
        path: "$.responses",
        feature: "missing response",
        fidelity: "unsupported",
      },
    ]);
  const issues = chatProjectionIssues(response);
  if (issues.length > 0) throw new FidelityError(issues);
  return encodeProjectedChatResponse(response, true);
}

/**
 * The SDK can carry an ordered canonical replay turn beside the ordinary
 * Chat fields. Public Chat validates its own wire projection first and
 * uses only the shared fields, never the replay turn.
 */
export function encodeReplayableChatSdkResponse(
  result: ModelInvocationResult,
): ChatResponse {
  if (result.responses.length !== 1 || result.responses[0] === undefined) {
    throw new FidelityError([{ path: "$.responses", feature: "multiple or missing candidates", fidelity: "unsupported" }]);
  }
  const response = encodeProjectedChatResponse(result.responses[0], false);
  return result.fidelity === undefined ? response : { ...response, fidelity: result.fidelity };
}

export function encodeProjectedChatResponse(response: CanonicalResponse, strict: boolean): ChatResponse {
  if (strict) {
    const issues = chatProjectionIssues(response);
    if (issues.length > 0) throw new FidelityError(issues);
  }
  const refusal = refusalText(response);
  const replay = assistantReplay(response);
  const reasoning = replay === null
    ? reasoningText(response) || reasoningSummaryText(response)
    : reasoningConvenienceText(replay.items.filter((item): item is Extract<AssistantReplayItem, { type: "reasoning" }> => item.type === "reasoning"));
  const reasoningSignature = unambiguousReasoningSignature(response);
  const logprobs = responseLogprobs(response);
  const assistant = replay === null ? null : {
    role: "assistant" as const,
    content: outputText(response),
    ...(refusal !== "" ? { refusal } : {}),
    ...(reasoning !== "" ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
    toolCalls: functionCalls(response).map(legacyToolCall),
    replay,
  };
  return {
    id: response.providerResponseId ?? response.id,
    provider: response.provider,
    model: response.model,
    text: outputText(response),
    assistant,
    ...(refusal !== "" ? { refusal } : {}),
    ...(reasoning !== "" ? { reasoning } : {}),
    ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
    toolCalls: functionCalls(response).map(legacyToolCall),
    ...(logprobs !== undefined ? { logprobs } : {}),
    finishReason: finishReason(response),
    usage: legacyUsage(response.usage),
  };
}

export function analyzeChatSdkResponse(result: ModelInvocationResult) {
  if (result.responses.length !== 1 || result.responses[0] === undefined) {
    return fidelityReport([
      {
        path: "$.responses",
        feature: "multiple or missing candidates",
        fidelity: "unsupported",
      },
    ]);
  }
  return fidelityReport(chatProjectionIssues(result.responses[0]));
}
