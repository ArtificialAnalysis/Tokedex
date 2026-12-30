import {
  type CanonicalResponse,
  FidelityError,
  type ModelStreamEvent,
  type OutputItem,
  type ProviderReplayState,
  unsupported,
  type TokenLogprob,
  isCandidateModelStreamEvent,
} from '@tokedex/core/ir';
import type { ChatDelta, Usage, ResponseLogprobs } from '@tokedex/core';
import { leaveOutEvent } from '../../shared/unknown-event.js';
import { isObject } from '../../shared/wire.js';
import { chatProjectionIssues, itemProjectionIssues, contentPartProjectionIssues, hasExtensions } from './projection-issues.js';
import { encodeProjectedChatResponse, finishReason, legacyUsage } from './encode-response.js';
import { chatLogprobsFromTokens, chatLogprobs } from './logprobs.js';
import { sameReplayState, signatureFor } from './assistant-replay.js';

function completeArgumentObject(text: string): boolean {
  try {
    return isObject(JSON.parse(text));
  } catch {
    return false;
  }
}

function terminalDelta(response: CanonicalResponse, strict = true): ChatDelta {
  const issues = chatProjectionIssues(response);
  if (strict && issues.length > 0) throw new FidelityError(issues);
  const assistant = strict ? null : encodeProjectedChatResponse(response, false).assistant;
  return {
    finishReason: finishReason(response),
    usage: legacyUsage(response.usage),
    ...(assistant === null ? {} : { assistant }),
  };
}

/** Isolated state for projecting one canonical invocation into Chat deltas. */
export interface ChatSdkStreamProjector {
  /** Project exactly one canonical event; an empty result is not public output. */
  project(event: ModelStreamEvent): ReadonlyArray<ChatDelta>;
}

/** Codec-local public lane; the SDK's ChatDelta remains function-only. */
export type ChatPublicDelta = ChatDelta & {
  readonly customToolCallDelta?: {
    readonly index: number;
    readonly id?: string;
    readonly name?: string;
    readonly input?: string;
  };
};

export function createChatPublicDeltaProjector(): { project(event: ModelStreamEvent): readonly ChatPublicDelta[] } {
  return createChatStreamProjector(false, true);
}

/**
 * Create one request-scoped Chat projection session. The session is also used
 * by the SDK gateway seam to align provider failover commitment with the first
 * Chat delta rather than with canonical framing events that Chat suppresses.
 */
export function createChatSdkStreamProjector(replayable = false): ChatSdkStreamProjector {
  return createChatStreamProjector(replayable, false);
}

function createChatStreamProjector(replayable: boolean, publicWire: boolean) {
  type ChatProjectionState = {
    readonly item: OutputItem;
    readonly outputIndex: number;
    readonly text: Set<number>;
    readonly reasoning: Set<number>;
    readonly reasoningSummary: Set<number>;
    readonly refusal: Set<number>;
    /** Text parts whose token logprobs have been sent. */
    readonly logprobs: Set<number>;
    toolArguments: boolean;
    /** The part of the opening arguments a provider may still repeat in deltas. */
    itemArgumentsReplayPending?: string;
    replayState?: ProviderReplayState;
    replayEvent: boolean;
  };
  const toolIndices = new Map<string, number>();
  const items = new Map<string, ChatProjectionState>();
  const outputItems = new Map<number, string>();
  let nextToolIndex = 0;
  let publicOutputSeen = false;
  let openingUsage: Usage | undefined;
  const resetAttempt = (): void => {
    items.clear();
    outputItems.clear();
    toolIndices.clear();
    nextToolIndex = 0;
  };
  const projectionError = (
    path: string,
    feature: string,
    reason?: string,
  ): never => {
    throw new FidelityError([unsupported(path, feature, reason)]);
  };
  // A text part's token logprobs as Chat's, verbatim when they came from
  // Chat; tokens from another API are mapped entry by entry.
  const partLogprobs = (
    state: ChatProjectionState,
    contentIndex: number,
    tokens: readonly TokenLogprob[] | undefined,
    verbatim: ResponseLogprobs | undefined,
    strict = true,
  ): ResponseLogprobs | undefined => {
    const logprobs = verbatim ?? (tokens !== undefined && tokens.length > 0 ? chatLogprobsFromTokens(tokens) : undefined);
    // An item snapshot's issues are judged with the item.
    if (strict && logprobs === undefined && tokens !== undefined && tokens.length > 0)
      return projectionError("$.stream.logprobs", "logprobs", "These logprobs have no exact Chat carrier");
    if (logprobs !== undefined) state.logprobs.add(contentIndex);
    return logprobs;
  };
  const stateFor = (itemId: string, outputIndex: number, path: string) => {
    const state = items.get(itemId);
    if (state === undefined || state.outputIndex !== outputIndex) {
      return projectionError(
        path,
        "unknown or mismatched item identity",
        "Chat projection cannot correlate this event to an output item",
      );
    }
    return state;
  };
  const itemDeltas = (
    state: ChatProjectionState,
    item: OutputItem,
    path: string,
  ): ChatPublicDelta[] => {
    const issues = itemProjectionIssues(item, path, publicWire);
    if (!replayable && issues.length > 0) throw new FidelityError(issues);
    if (state.item.type !== item.type || state.item.id !== item.id)
      projectionError(path, "output item identity changed");
    if (state.item.type === "custom_tool_call" && item.type === "custom_tool_call") {
      if (state.item.callId !== item.callId || state.item.name !== item.name)
        projectionError(path, "custom call identity changed");
      const index = toolIndices.get(item.id);
      if (index !== undefined && !state.toolArguments) {
        state.toolArguments = true;
        return [{ customToolCallDelta: { index, input: item.input } }];
      }
      return [];
    }
    if (
      state.item.type === "function_call" &&
      item.type === "function_call" &&
      (state.item.callId !== item.callId || state.item.name !== item.name)
    ) {
      projectionError(path, "function call identity changed");
    }
    const priorReplay = state.replayState;
    const nextReplay =
      item.type === "reasoning" || item.type === "function_call"
        ? item.providerState?.[0]
        : undefined;
    if (
      priorReplay !== undefined &&
      nextReplay !== undefined &&
      !sameReplayState(priorReplay, nextReplay)
    ) {
      projectionError(
        `${path}.providerState`,
        "replay state changed for output item",
      );
    }
    if (item.type === "message" && item.role === "assistant") {
      if (typeof item.content === "string") {
        if (item.content !== "" && !state.text.has(0)) {
          state.text.add(0);
          return [{ text: item.content }];
        }
        return [];
      }
      const deltas: ChatDelta[] = [];
      for (const [index, part] of item.content.entries()) {
        if (
          part.type === "output_text" &&
          part.text !== "" &&
          !state.text.has(index)
        ) {
          state.text.add(index);
          const logprobs = partLogprobs(state, index, part.logprobs, chatLogprobs(part), false);
          deltas.push({ text: part.text, ...(logprobs !== undefined ? { logprobs } : {}) });
        } else if (
          part.type === "refusal" &&
          part.refusal !== "" &&
          !state.refusal.has(index)
        ) {
          state.refusal.add(index);
          deltas.push({ refusal: part.refusal });
        }
      }
      return deltas;
    }
    if (item.type === "reasoning") {
      const hasContent = item.content.some((part) => part.text !== "");
      const hasSummary = item.summary.some((part) => part.text !== "");
      if (
        !replayable && ((hasContent && state.reasoningSummary.size > 0) ||
        (hasSummary && state.reasoning.size > 0))
      ) {
        projectionError(
          `${path}.summary`,
          "simultaneous reasoning content and summary",
          "Chat has one reasoning-content lane and cannot preserve two distinct reasoning representations",
        );
      }
      const deltas: ChatDelta[] = [];
      for (const [index, part] of item.content.entries()) {
        if (part.text !== "" && !state.reasoning.has(index)) {
          state.reasoning.add(index);
          deltas.push({ reasoning: part.text });
        }
      }
      for (const [index, part] of item.summary.entries()) {
        // The one Chat reasoning lane prefers content. In replayable streams a
        // summary may arrive before content, so retain it in canonical replay
        // but delay public publication until the completed item proves that no
        // content lane superseded it.
        if (replayable && (hasContent || item.status !== "completed")) continue;
        if (part.text !== "" && !state.reasoningSummary.has(index)) {
          state.reasoningSummary.add(index);
          deltas.push({ reasoning: part.text });
        }
      }
      const replay = item.providerState?.[0];
      if ((replay?.type === "anthropic.thinking" || replay?.type === "minimax.thinking") && !state.replayEvent) {
        state.replayState = replay;
        state.replayEvent = true;
        deltas.push({ reasoningSignature: replay.signature });
      }
      return deltas;
    }
    if (item.type === "function_call") {
      const index = toolIndices.get(item.id);
      if (index === undefined) return [];
      if (item.arguments !== "" && !state.toolArguments) {
        state.toolArguments = true;
        return [{ toolCallDelta: { index, argumentsChunk: item.arguments } }];
      }
    }
    return [];
  };
  return {
    project(wrapped: ModelStreamEvent): readonly ChatPublicDelta[] {
      if (!isCandidateModelStreamEvent(wrapped)) throw new FidelityError([{ path: '$.stream', feature: 'invocation-level terminal', fidelity: 'unsupported' }]);
      if (
        wrapped.responseIndex !== 0 ||
        wrapped.inputIndex !== 0 ||
        wrapped.candidateIndex !== 0
      ) {
        throw new FidelityError([
          {
            path: "$.stream",
            feature: "multiple candidates",
            fidelity: "unsupported",
          },
        ]);
      }
      const event = wrapped.event;
      if (
        event.type === "response.created" &&
        !publicOutputSeen &&
        items.size > 0
      )
        resetAttempt();
      let deltas: ChatPublicDelta[];
      switch (event.type) {
        case "response.created": {
          // Held, never emitted here: a delta on framing alone would commit the route
          // and forfeit pre-output failover. It rides the first public delta instead.
          const opening = legacyUsage(event.response.usage);
          if (opening !== undefined && opening.inputTokens > 0) openingUsage = opening;
          deltas = [];
          break;
        }
        case "response.queued":
        case "response.in_progress":
          deltas = [];
          break;
        case "response.output_item.added": {
          const path = `$.stream.output[${event.outputIndex}]`;
          if (items.has(event.item.id) || outputItems.has(event.outputIndex))
            projectionError(path, "duplicate output item identity");
          const itemIssues = itemProjectionIssues(event.item, path, publicWire);
          if (!replayable && itemIssues.length > 0) throw new FidelityError(itemIssues);
          const state: ChatProjectionState = {
            item: event.item,
            outputIndex: event.outputIndex,
            text: new Set<number>(),
            reasoning: new Set<number>(),
            reasoningSummary: new Set<number>(),
            refusal: new Set<number>(),
            logprobs: new Set<number>(),
            toolArguments: false,
            replayEvent: false,
          };
          items.set(event.item.id, state);
          outputItems.set(event.outputIndex, event.item.id);
          if (publicWire && event.item.type === "custom_tool_call") {
            const index = nextToolIndex++;
            toolIndices.set(event.item.id, index);
            deltas = [{ customToolCallDelta: { index, id: event.item.callId, name: event.item.name, input: event.item.input } }];
            if (event.item.input !== "") {
              state.toolArguments = true;
              state.itemArgumentsReplayPending = event.item.input;
            }
          } else if (event.item.type === "function_call") {
            const index = nextToolIndex++;
            toolIndices.set(event.item.id, index);
            const signature = signatureFor(event.item);
            const replayState = event.item.providerState?.[0];
            if (replayState !== undefined) state.replayState = replayState;
            deltas = [
              {
                toolCallDelta: {
                  index,
                  id: event.item.callId,
                  name: event.item.name,
                  argumentsChunk: event.item.arguments,
                  ...(signature !== undefined ? { signature } : {}),
                },
              },
            ];
            if (event.item.arguments !== "") {
              state.toolArguments = true;
              state.itemArgumentsReplayPending = event.item.arguments;
            }
          } else {
            deltas = itemDeltas(state, event.item, path);
          }
          break;
        }
        case "response.output_item.done": {
          const state = stateFor(
            event.item.id,
            event.outputIndex,
            `$.stream.output[${event.outputIndex}]`,
          );
          deltas = itemDeltas(
            state,
            event.item,
            `$.stream.output[${event.outputIndex}]`,
          );
          delete state.itemArgumentsReplayPending;
          break;
        }
        case "response.content_part.added":
        case "response.content_part.done": {
          const state = stateFor(
            event.itemId,
            event.outputIndex,
            `$.stream.output[${event.outputIndex}].content[${event.contentIndex}]`,
          );
          const path = `$.stream.output[${event.outputIndex}].content[${event.contentIndex}]`;
          const issues = contentPartProjectionIssues(event.part, path, publicWire);
          if (issues.length > 0) throw new FidelityError(issues);
          if (event.part.type === "output_text") {
            if (
              state.item.type !== "message" ||
              state.item.role !== "assistant"
            )
              return projectionError(path, "output text for non-message item");
            const logprobs = event.part.text !== "" && !state.text.has(event.contentIndex)
              ? partLogprobs(state, event.contentIndex, event.part.logprobs, chatLogprobs(event.part))
              : undefined;
            deltas =
              event.part.text !== "" && !state.text.has(event.contentIndex)
                ? (state.text.add(event.contentIndex),
                  [{ text: event.part.text, ...(logprobs !== undefined ? { logprobs } : {}) }])
                : [];
          } else if (event.part.type === "refusal") {
            if (
              state.item.type !== "message" ||
              state.item.role !== "assistant"
            )
              return projectionError(path, "refusal for non-message item");
            deltas =
              event.part.refusal !== "" &&
              !state.refusal.has(event.contentIndex)
                ? (state.refusal.add(event.contentIndex),
                  [{ refusal: event.part.refusal }])
                : [];
          } else if (event.part.type === "reasoning_text") {
            if (state.item.type !== "reasoning")
              return projectionError(
                path,
                "reasoning text for non-reasoning item",
              );
            if (!replayable && event.part.text !== "" && state.reasoningSummary.size > 0)
              return projectionError(
                path,
                "simultaneous reasoning content and summary",
              );
            deltas =
              event.part.text !== "" && !state.reasoning.has(event.contentIndex)
                ? (state.reasoning.add(event.contentIndex),
                  [{ reasoning: event.part.text }])
                : [];
          } else {
            return projectionError(
              path,
              event.part.type,
              "Chat has no corresponding content-part field",
            );
          }
          break;
        }
        case "response.output_text.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError(
              "$.stream",
              "output text for non-message item",
            );
          const delta = event.delta;
          if (delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing output text delta",
            );
          const streamedLogprobs = partLogprobs(state, event.contentIndex, event.logprobs, chatLogprobs(event));
          state.text.add(event.contentIndex);
          deltas = [{ text: delta, ...(streamedLogprobs !== undefined ? { logprobs: streamedLogprobs } : {}) }];
          break;
        }
        case "response.output_text.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError(
              "$.stream",
              "output text for non-message item",
            );
          const text = event.text;
          if (text === undefined)
            return projectionError("$.stream.text", "missing output text");
          deltas = [];
          // The finished text repeats the tokens its deltas carried; they are
          // sent here only when no delta sent them.
          const doneLogprobs = state.logprobs.has(event.contentIndex) ? undefined : partLogprobs(state, event.contentIndex, event.logprobs, undefined);
          if (!state.text.has(event.contentIndex) && text !== "") {
            state.text.add(event.contentIndex);
            deltas.push({ text, ...(doneLogprobs !== undefined ? { logprobs: doneLogprobs } : {}) });
          } else if (doneLogprobs !== undefined) {
            deltas.push({ logprobs: doneLogprobs });
          }
          break;
        }
        case "response.refusal.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError("$.stream", "refusal for non-message item");
          const delta = event.delta;
          if (delta === undefined)
            return projectionError("$.stream.delta", "missing refusal delta");
          state.refusal.add(event.contentIndex);
          deltas = [{ refusal: delta }];
          break;
        }
        case "response.refusal.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "message" || state.item.role !== "assistant")
            return projectionError("$.stream", "refusal for non-message item");
          const refusal = event.refusal;
          if (refusal === undefined)
            return projectionError("$.stream.refusal", "missing refusal");
          deltas =
            !state.refusal.has(event.contentIndex) && refusal !== ""
              ? (state.refusal.add(event.contentIndex), [{ refusal }])
              : [];
          break;
        }
        case "response.reasoning_text.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning text for non-reasoning item",
            );
          const delta = event.delta;
          if (delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing reasoning text delta",
            );
          if (!replayable && delta !== "" && state.reasoningSummary.size > 0)
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          state.reasoning.add(event.contentIndex);
          deltas = [{ reasoning: delta }];
          break;
        }
        case "response.reasoning_text.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning text for non-reasoning item",
            );
          const text = event.text;
          if (text === undefined)
            return projectionError("$.stream.text", "missing reasoning text");
          if (
            text !== "" &&
            !state.reasoning.has(event.contentIndex) &&
            !replayable && state.reasoningSummary.size > 0
          )
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          deltas =
            !state.reasoning.has(event.contentIndex) && text !== ""
              ? (state.reasoning.add(event.contentIndex), [{ reasoning: text }])
              : [];
          break;
        }
        case "response.reasoning_summary_part.added":
        case "response.reasoning_summary_part.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning summary for non-reasoning item",
            );
          const text = event.part.text;
          if (replayable) {
            // Do not mark this as emitted: summary-only items publish their
            // convenience text from output_item.done, after we know content
            // did not arrive later for the same item.
            deltas = [];
            break;
          }
          if (!replayable && text !== "" && state.reasoning.size > 0)
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          deltas =
            text !== "" && !state.reasoningSummary.has(event.summaryIndex)
              ? (state.reasoningSummary.add(event.summaryIndex),
                [{ reasoning: text }])
              : [];
          break;
        }
        case "response.reasoning_summary_text.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning summary for non-reasoning item",
            );
          if (event.summaryIndex === undefined)
            return projectionError(
              "$.stream.summaryIndex",
              "missing reasoning summary index",
            );
          if (event.delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing reasoning summary delta",
            );
          if (replayable) {
            deltas = [];
            break;
          }
          if (!replayable && event.delta !== "" && state.reasoning.size > 0)
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          state.reasoningSummary.add(event.summaryIndex);
          deltas = [{ reasoning: event.delta }];
          break;
        }
        case "response.reasoning_summary_text.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type !== "reasoning")
            return projectionError(
              "$.stream",
              "reasoning summary for non-reasoning item",
            );
          if (event.summaryIndex === undefined)
            return projectionError(
              "$.stream.summaryIndex",
              "missing reasoning summary index",
            );
          if (event.text === undefined)
            return projectionError(
              "$.stream.text",
              "missing reasoning summary text",
            );
          if (replayable) {
            deltas = [];
            break;
          }
          if (
            event.text !== "" &&
            !state.reasoningSummary.has(event.summaryIndex) &&
            !replayable && state.reasoning.size > 0
          )
            return projectionError(
              "$.stream",
              "simultaneous reasoning content and summary",
            );
          deltas =
            !state.reasoningSummary.has(event.summaryIndex) && event.text !== ""
              ? (state.reasoningSummary.add(event.summaryIndex),
                [{ reasoning: event.text }])
              : [];
          break;
        }
        case "response.provider_replay_state.added": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          if (state.item.type === "custom_tool_call")
            return projectionError("$.stream", "custom replay state has no Chat carrier");
          if (event.state.type === "google.thought_signature") {
            // A content-part signature is optional replay state Google never
            // asks back, and it does not occupy the item's one carrier slot,
            // so it is dropped without disturbing tool-call signature state.
            if (event.contentIndex !== undefined) {
              deltas = [];
              break;
            }
            if (
              state.replayState !== undefined &&
              !sameReplayState(state.replayState, event.state)
            ) {
              return projectionError(
                "$.stream",
                "multiple or ambiguous replay states",
              );
            }
            state.replayEvent = true;
            state.replayState = event.state;
            if (state.item.type === "function_call") {
              const index = toolIndices.get(event.itemId);
              deltas =
                index === undefined
                  ? []
                  : [
                      {
                        toolCallDelta: {
                          index,
                          signature: event.state.signature,
                        },
                      },
                    ];
            } else
              return projectionError(
                "$.stream",
                "Google thought signature on non-tool output",
                "Chat has no lossless carrier for this replay state",
              );
            break;
          }
          if (
            (event.state.type !== "anthropic.thinking" && event.state.type !== "minimax.thinking") ||
            state.item.type !== "reasoning"
          )
            return projectionError(
              "$.stream",
              "provider replay state",
              "Chat only carries Messages thinking signatures on reasoningSignature",
            );
          if (state.replayEvent || state.replayState !== undefined)
            return projectionError(
              "$.stream",
              "multiple or ambiguous replay states",
            );
          state.replayEvent = true;
          state.replayState = event.state;
          deltas = [{ reasoningSignature: event.state.signature }];
          break;
        }
        case "response.function_call_arguments.delta": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          const index = toolIndices.get(event.itemId);
          if (index === undefined)
            return projectionError(
              "$.stream",
              "function arguments for unknown item",
            );
          if (state.item.type !== "function_call")
            return projectionError(
              "$.stream",
              "function arguments for non-function item",
            );
          const delta = event.delta;
          if (delta === undefined)
            return projectionError(
              "$.stream.delta",
              "missing function arguments delta",
            );
          if (delta !== "") {
            const replay = state.itemArgumentsReplayPending;
            delete state.itemArgumentsReplayPending;
            // A complete object may be replayed over several deltas. After a
            // partial opening, a common prefix like "{" can start a nested object.
            if (replay !== undefined && replay.startsWith(delta) &&
              (delta === replay || replay !== state.item.arguments || completeArgumentObject(replay))) {
              if (delta.length < replay.length)
                state.itemArgumentsReplayPending = replay.slice(delta.length);
              deltas = [];
              break;
            }
            state.toolArguments = true;
          }
          deltas = [{ toolCallDelta: { index, argumentsChunk: delta } }];
          break;
        }
        case "response.function_call_arguments.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          const index = toolIndices.get(event.itemId);
          if (index === undefined)
            return projectionError(
              "$.stream",
              "function arguments for unknown item",
            );
          if (state.item.type !== "function_call")
            return projectionError(
              "$.stream",
              "function arguments for non-function item",
            );
          const functionItem = state.item;
          const name = event.name;
          if (name === undefined)
            return projectionError("$.stream.name", "missing function name");
          if (name !== functionItem.name)
            return projectionError("$.stream.name", "function name changed");
          const value = event.value;
          if (value === undefined)
            return projectionError(
              "$.stream.value",
              "missing function arguments",
            );
          delete state.itemArgumentsReplayPending;
          deltas = state.toolArguments
            ? []
            : ((state.toolArguments = true),
              [{ toolCallDelta: { index, argumentsChunk: value } }]);
          break;
        }
        case "response.custom_tool_call_input.delta":
        case "response.custom_tool_call_input.done": {
          const state = stateFor(event.itemId, event.outputIndex, "$.stream");
          const index = toolIndices.get(event.itemId);
          if (hasExtensions(event)) return projectionError("$.stream.extensions", "custom input extensions");
          if (!publicWire || state.item.type !== "custom_tool_call" || index === undefined)
            return projectionError("$.stream", "custom input for unsupported item");
          const value = event.type === "response.custom_tool_call_input.delta" ? event.delta : event.value;
          if (value === undefined) return projectionError("$.stream", "missing custom input");
          const replay = state.itemArgumentsReplayPending;
          delete state.itemArgumentsReplayPending;
          if (event.type === "response.custom_tool_call_input.delta") {
            deltas = replay !== undefined && replay === value ? [] : [{ customToolCallDelta: { index, input: value } }];
          } else {
            deltas = state.toolArguments ? [] : [{ customToolCallDelta: { index, input: value } }];
          }
          if (value !== "" || event.type === "response.custom_tool_call_input.done")
            state.toolArguments = true;
          break;
        }
        // Chat returns citations with the answer, once every text part and
        // source has arrived. Progress never becomes a client tool request.
        case "response.output_text.annotation.added":
          if (!publicWire || event.annotation.type !== "url_citation"
            || stateFor(event.itemId, event.outputIndex, "$.stream").item.type !== "message")
            return projectionError("$.stream", event.type, "Chat has no lossless carrier for this annotation");
          deltas = [];
          break;
        case "response.hosted_tool.progress":
          if (!publicWire || event.family !== "web_search_call"
            || stateFor(event.itemId, event.outputIndex, "$.stream").item.type !== "web_search_call")
            return projectionError("$.stream", event.type, "Chat has no lossless carrier for this hosted tool");
          deltas = [];
          break;
        case "opaque":
          deltas = leaveOutEvent(event);
          break;
        case "response.mcp_call_arguments.delta":
        case "response.mcp_call_arguments.done":
        case "response.code_interpreter_call_code.delta":
        case "response.code_interpreter_call_code.done":
        case "response.audio.delta":
        case "response.audio.done":
        case "response.audio.transcript.delta":
        case "response.audio.transcript.done":
        case "error":
          return projectionError(
            "$.stream",
            event.type,
            "Chat has no lossless carrier for this semantic event",
          );
        case "response.completed":
        case "response.incomplete":
        case "response.failed":
          if (publicWire) {
            const issues = chatProjectionIssues(event.response, true, true);
            if (issues.length > 0) throw new FidelityError(issues);
            deltas = [];
            for (const state of items.values()) {
              const item = event.response.output[state.outputIndex];
              if (state.item.type === "web_search_call" && (item?.type !== "web_search_call" || item.id !== state.item.id))
                projectionError("$.stream.response.output", "search identity changed");
              if (state.item.type !== "custom_tool_call") continue;
              if (item === undefined || item.type !== "custom_tool_call" ||
                  item.id !== state.item.id || item.callId !== state.item.callId ||
                  item.name !== state.item.name)
                projectionError("$.stream.response.output", "custom call identity changed");
            }
            for (const [outputIndex, item] of event.response.output.entries()) {
              if (item.type !== "custom_tool_call") continue;
              if (items.has(item.id) || outputItems.has(outputIndex)) {
                const state = stateFor(item.id, outputIndex, "$.stream.response.output");
                deltas.push(...itemDeltas(state, item, "$.stream.response.output"));
              } else {
                const index = nextToolIndex++;
                toolIndices.set(item.id, index);
                deltas.push({ customToolCallDelta: { index, id: item.callId, name: item.name, input: item.input } });
              }
            }
            deltas.push({ finishReason: finishReason(event.response, true), ...(event.response.usage == null ? {} : { usage: legacyUsage(event.response.usage) }) });
          } else deltas = [terminalDelta(event.response, !replayable)];
          break;
        default:
          return projectionError(
            "$.stream",
            "unhandled canonical event",
            "unhandled canonical event cannot be dropped",
          );
      }
      // Chat DTOs intentionally remain wire-shaped and have no fidelity field.
      // The canonical observer/result carries that metadata; commitment is
      // based only on actual public Chat deltas.
      const projected = deltas;
      // The held opening usage rides out with the first public delta that has none
      // of its own, so a dialect stating it up front can read it from that delta.
      if (openingUsage !== undefined && projected.length > 0) {
        const head = projected[0];
        if (head !== undefined && head.usage === undefined) projected[0] = { ...head, usage: openingUsage };
        openingUsage = undefined;
      }
      if (projected.length > 0) publicOutputSeen = true;
      return projected;
    },
  };
}
