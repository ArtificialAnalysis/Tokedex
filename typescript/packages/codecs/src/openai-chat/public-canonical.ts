import { reportsSchemaFailure } from '../anthropic/schema-failure.js';
import { publicStreamRecord, publicStreamDone, encodePublicStreamRecord, type PublicStreamRecord } from '../shared/public-wire.js';
import type { EncodeMeta, Usage } from "@tokedex/core";
import {
  FidelityError,
  assertModelStreamEvent,
  isCandidateModelStreamEvent,
  type CanonicalResponse,
  type FidelityDecision,
  type ModelStreamEvent,
  type ModelInvocationResult,
} from "@tokedex/core/ir";

import { endedUnexplained } from '../shared/termination.js';
import { toolCallSignatureField } from "../shared/tool-call-signature.js";
import { chatProjectionIssues } from './sdk/projection-issues.js';
import { createChatPublicDeltaProjector } from './sdk/stream-projector.js';
import { encodeReplayableChatSdkResponse } from './sdk/encode-response.js';
import { encodeResponse, serializeUsage, type ChatCompletionWire, type WireToolCall } from "./encode.js";
import { chatReasoningCarrier, type ChatReasoningDetail } from "./reasoning-details.js";
import { chatSearchOutput, type ChatUrlCitation } from "./web-search.js";

export type PublicWireToolCall = WireToolCall | {
  readonly id: string;
  readonly type: "custom";
  readonly custom: { readonly name: string; readonly input: string };
};
export type PublicChatCompletionWire = Omit<ChatCompletionWire, "choices" | "usage"> & {
  /** Absent when the provider reported none. */
  readonly usage?: ChatCompletionWire["usage"];
  readonly 'x-tokedex-fidelity-v1'?: FidelityDecision;
  readonly choices: readonly (Omit<ChatCompletionWire["choices"][number], "message"> & {
    readonly message: Omit<ChatCompletionWire["choices"][number]["message"], "tool_calls"> & {
      readonly tool_calls?: readonly PublicWireToolCall[];
      readonly reasoning_details?: readonly ChatReasoningDetail[];
      readonly annotations?: readonly ChatUrlCitation[];
    };
  })[];
};

/**
 * The stop reason exactly as a Chat provider sent it, when nobody has named it.
 * A native reason is still here only when the client uses the provider's API.
 */
function unnamedReason(response: CanonicalResponse): string | undefined {
  return response.termination?.reason === "unknown" ? response.termination.nativeReason ?? undefined : undefined;
}

/** Public wire projection is not an admission or provider-authority gate. */
export function encodeOpenAiChatPublicResponse(result: ModelInvocationResult, meta: EncodeMeta): PublicChatCompletionWire {
  if (result.responses.length !== 1 || result.responses[0] === undefined)
    throw streamError("multiple or missing candidates");
  const details: ChatReasoningDetail[] = [];
  const response = { ...result.responses[0], output: result.responses[0].output.map((item) => {
    const carried = chatReasoningCarrier(item, details.length);
    details.push(...carried.details);
    return carried.item;
  }) };
  const issues = chatProjectionIssues(response, true);
  if (issues.length > 0) throw new FidelityError(issues);
  // The public wire checks above admit fields outside the flat SDK view.
  // Use the view for shared fields, then add the public carriers below.
  const { annotations, appendix } = chatSearchOutput(response);
  const shared = encodeReplayableChatSdkResponse({ ...result, responses: [response] });
  const { usage, ...ordinary } = encodeResponse({ ...shared, text: shared.text + appendix }, meta);
  const functions = ordinary.choices[0]?.message.tool_calls ?? [];
  let functionIndex = 0;
  const calls: PublicWireToolCall[] = [];
  for (const item of response.output) {
    if (item.type === "function_call") calls.push(functions[functionIndex++]!);
    if (item.type === "custom_tool_call") calls.push({ id: item.callId, type: "custom", custom: { name: item.name, input: item.input } });
  }
  return { ...ordinary, ...(response.usage == null ? {} : { usage }), ...(reportsSchemaFailure(result.fidelity) ? { 'x-tokedex-fidelity-v1': result.fidelity } : {}), choices: ordinary.choices.map((choice) => ({
    ...choice,
    finish_reason: unnamedReason(response) ?? (choice.finish_reason === "stop" && calls.length > 0 && response.termination?.reason !== "error" && response.termination?.reason !== "cancelled" ? "tool_calls" : choice.finish_reason),
    message: {
      ...choice.message,
      content: choice.message.content === "" && calls.length > 0 ? null : choice.message.content,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
      ...(details.length > 0 ? { reasoning_details: details } : {}),
      ...(annotations.length > 0 ? { annotations } : {}),
    },
  })) };
}

/**
 * The gateway-minted identity for one public Chat Completions stream.
 *
 * This intentionally uses the same shape as the established Chat encoder's
 * metadata, but is named here so callers do not mistake this session for the
 * buffered `encodeStream()` generator (which emits its role and DONE frames
 * eagerly).
 */
export type OpenAiChatPublicStreamMeta = EncodeMeta & {
  /** Full served decision after actual response-only loss; absent when no such loss was observed. */
  readonly responseProjectionReport?: () => FidelityDecision | undefined;
};

/** One request-scoped canonical-to-native Chat Completions SSE session. */
export interface OpenAiChatPublicStreamProjector {
  /**
   * Project one canonical event into complete SSE frames, in order. Empty
   * output means the native Chat protocol has no lossless carrier for that
   * lifecycle event, not that the event was skipped without validation.
   */
  project(event: ModelStreamEvent): readonly string[];
}

function frame(payload: unknown): PublicStreamRecord {
  return publicStreamRecord(payload);
}

function chunk(
  meta: OpenAiChatPublicStreamMeta,
  delta: Readonly<Record<string, unknown>>,
  finishReason: string | null,
  logprobs?: unknown,
): PublicStreamRecord {
  const choice =
    logprobs === undefined
      ? { index: 0, delta, finish_reason: finishReason }
      : { index: 0, delta, logprobs, finish_reason: finishReason };
  return frame({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [choice],
  });
}

function usageFrame(meta: OpenAiChatPublicStreamMeta, usage: Usage | undefined, report?: FidelityDecision): PublicStreamRecord {
  return frame({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [],
    ...(usage === undefined ? {} : { usage: serializeUsage(usage) }),
    ...(report === undefined ? {} : { 'x-tokedex-fidelity-v1': report }),
  });
}

function streamError(feature: string): FidelityError {
  return new FidelityError([
    { path: "$.stream", feature, fidelity: "unsupported" },
  ]);
}

/**
 * Create a native OpenAI Chat Completions stream projection session.
 *
 * This is deliberately not a generic public-stream layer: its state and wire
 * frames are specific to Chat's single-choice delta protocol. The canonical
 * event is validated before any frame is constructed, and semantic events
 * that Chat cannot express are rejected by `createChatPublicDeltaProjector`.
 */
export function createOpenAiChatPublicEventProjector(
  meta: OpenAiChatPublicStreamMeta,
): { project(event: ModelStreamEvent): readonly PublicStreamRecord[] } {
  const deltaProjector = createChatPublicDeltaProjector();
  let responseId: string | undefined;
  let terminal = false;
  let detailIndex = 0;

  return Object.freeze({
    project(wrapped: ModelStreamEvent): readonly PublicStreamRecord[] {
      assertModelStreamEvent(wrapped);
      if (!isCandidateModelStreamEvent(wrapped)) throw streamError('invocation-level terminal');
      const event = wrapped.event;

      if (terminal) throw streamError("event after terminal lifecycle");
      if (responseId !== undefined && event.responseId !== responseId) {
        throw streamError("multiple response identities in one Chat stream");
      }

      if (event.type === "response.created") {
        if (responseId !== undefined) {
          throw streamError("multiple response.created lifecycle events");
        }
        if (event.response.id !== event.responseId) {
          throw streamError("response.created response ID mismatch");
        }
        responseId = event.responseId;
        // Chat's role chunk is a public start marker. It is emitted only after
        // the corresponding canonical lifecycle event has been accepted.
        deltaProjector.project(wrapped);
        return Object.freeze([chunk(meta, { role: "assistant" }, null)]);
      }

      if (responseId === undefined) {
        throw streamError("event before response.created lifecycle");
      }

      // A Chat `finish_reason`/`[DONE]` pair is a successful native terminal
      // sequence. Never relabel a canonical failure as `stop`: after a public
      // frame has been committed, the gateway owns the protocol-specific safe
      // error terminal; before commitment this remains fail-closed.
      // A reason nobody has named is no failure: the answer ends as it does
      // when it isn't streamed.
      const terminalReason =
        event.type === "response.completed" ||
        event.type === "response.incomplete" ||
        event.type === "response.failed"
          ? event.response.termination?.reason
          : undefined;
      const unsuccessfulTerminal =
        event.type === "response.failed" ||
        terminalReason === "error" ||
        terminalReason === "cancelled" ||
        terminalReason === "pause" ||
        (event.type === "response.incomplete" && endedUnexplained(event.response));
      if (unsuccessfulTerminal) {
        terminal = true;
        throw streamError(`unsuccessful terminal lifecycle: ${event.type}`);
      }

      // A tagged reasoning item's state leaves as `reasoning_details` once the
      // item is complete; the delta projector sees only its visible view.
      let details: readonly ChatReasoningDetail[] = [];
      let visible: ModelStreamEvent = wrapped;
      if ((event.type === "response.output_item.added" || event.type === "response.output_item.done") && event.item.type === "reasoning") {
        const carried = chatReasoningCarrier(event.item, detailIndex);
        if (event.type === "response.output_item.done") details = carried.details;
        visible = { ...wrapped, event: { ...event, item: carried.item } };
      } else if (event.type === "response.output_item.added" && event.item.type === "opaque"
        && event.item.dialect === "openai.responses" && event.item.nativeType === "web_search_call"
        && event.item.assistantMessageId !== undefined) {
        // Responses can announce the id before it knows the action. Track
        // only the identity until the provider returns the actual result.
        const item = {
          type: "web_search_call", id: event.item.id, assistantMessageId: event.item.assistantMessageId,
          status: "in_progress", action: {},
        } as const;
        visible = { ...wrapped, event: { ...event, item } };
      } else if ("response" in event) {
        // State a later turn must return in place cannot follow visible output.
        const held = event.response.output.findIndex((item, index, output) =>
          chatReasoningCarrier(item, 0).details.length > 0 && output.slice(0, index).some((earlier) => earlier.type !== "reasoning" && earlier.type !== "web_search_call"));
        if (held >= 0)
          throw new FidelityError([{ path: `$.responses[0].output[${held}]`, feature: "interleaved reasoning", fidelity: "unsupported" }]);
        visible = { ...wrapped, event: { ...event, response: { ...event.response, output: event.response.output.map((item) => chatReasoningCarrier(item, 0).item) } } };
      }
      detailIndex += details.length;
      const deltas = deltaProjector.project(visible);
      const frames: PublicStreamRecord[] = [];
      for (const delta of deltas) {
        const content = {
          ...(delta.customToolCallDelta !== undefined ? { tool_calls: [{
            index: delta.customToolCallDelta.index,
            ...(delta.customToolCallDelta.id !== undefined ? { id: delta.customToolCallDelta.id, type: "custom" } : {}),
            custom: {
              ...(delta.customToolCallDelta.name !== undefined ? { name: delta.customToolCallDelta.name } : {}),
              ...(delta.customToolCallDelta.input !== undefined ? { input: delta.customToolCallDelta.input } : {}),
            },
          }] } : {}),
          ...(delta.text !== undefined ? { content: delta.text } : {}),
          ...(delta.refusal !== undefined ? { refusal: delta.refusal } : {}),
          ...(delta.reasoning !== undefined
            ? { reasoning_content: delta.reasoning }
            : {}),
          ...(delta.toolCallDelta !== undefined
            ? {
                tool_calls: [
                  {
                    index: delta.toolCallDelta.index,
                    ...(delta.toolCallDelta.id !== undefined
                      ? { id: delta.toolCallDelta.id, type: "function" }
                      : {}),
                    function: {
                      ...(delta.toolCallDelta.name !== undefined
                        ? { name: delta.toolCallDelta.name }
                        : {}),
                      ...(delta.toolCallDelta.argumentsChunk !== undefined
                        ? { arguments: delta.toolCallDelta.argumentsChunk }
                        : {}),
                    },
                    ...toolCallSignatureField(delta.toolCallDelta.signature),
                  },
                ],
              }
            : {}),
        };
        const hasContent = Object.keys(content).length > 0;
        if (hasContent) frames.push(chunk(meta, content, null));
        if (delta.logprobs !== undefined) {
          frames.push(chunk(meta, {}, null, delta.logprobs));
        }
        if (delta.finishReason !== undefined) {
          if (delta.finishReason === "error") {
            terminal = true;
            throw streamError("error finish reason has no successful Chat terminal carrier");
          }
          if (event.type === "response.completed" || event.type === "response.incomplete") {
            const { annotations, appendix } = chatSearchOutput(event.response);
            if (appendix) frames.push(chunk(meta, { content: appendix }, null));
            if (annotations.length > 0) frames.push(chunk(meta, { annotations }, null));
          }
          frames.push(chunk(meta, {}, ("response" in event ? unnamedReason(event.response) : undefined) ?? delta.finishReason));
        }
        if (delta.usage !== undefined) frames.push(usageFrame(meta, delta.usage));
      }
      if (details.length > 0) frames.push(chunk(meta, { reasoning_details: details }, null));

      if (
        event.type === "response.completed" ||
        event.type === "response.incomplete"
      ) {
        terminal = true;
        const report = meta.responseProjectionReport?.();
        if (report !== undefined) frames.push(usageFrame(meta, undefined, report));
        frames.push(publicStreamDone);
      }
      return Object.freeze(frames);
    },
  });
}

/** HTTP convenience framing over the shared structured event projection. */
export function createOpenAiChatPublicStreamProjector(meta: OpenAiChatPublicStreamMeta): OpenAiChatPublicStreamProjector {
  const projector = createOpenAiChatPublicEventProjector(meta);
  return Object.freeze({ project: (event: ModelStreamEvent) => projector.project(event).map(encodePublicStreamRecord) });
}
