import {
  CanonicalStreamAccumulator,
  type Termination,
  type JsonObject,
  type ModelStreamEvent,
  type Usage,
  type CanonicalStreamEvent,
  createCanonicalIdGenerator,
  type OutputItem,
  type OutputContentPart,
  type JsonValue,
} from '@tokedex/core/ir';
import { GeminiSearchCalls } from '../translated-search.js';
import { type GeminiIngressContext, decodeCandidate } from './decode-response.js';
import { object, finite } from '../../shared/wire.js';
import { json } from './json-value.js';
import {
  modelStatus,
  assertContinuationToken,
  candidateMetadata,
  candidateParts,
  classifyGeminiPart,
  documentedPart,
  isServerToolPart,
  serverToolItem,
  claimCallId,
  termination,
} from './candidate-parts.js';
import { usage } from './usage.js';
import { customToolInput, isToolCall } from './tools.js';
import { responseStatus } from '../../shared/termination.js';
import { GEMINI_PLACES, UnknownMembers } from '../../shared/unknown-members.js';

interface CandidateState {
  readonly responseIndex: number;
  readonly candidateIndex: number;
  readonly responseId: string;
  providerResponseId?: string;
  readonly accumulator: CanonicalStreamAccumulator;
  readonly assistantMessageId: string;
  readonly callIds: Set<string>;
  readonly searches?: GeminiSearchCalls;
  sequence: number;
  nextOutputIndex: number;
  active?: { type: "text" | "reasoning"; outputIndex: number; itemId: string };
  model: string;
  termination?: Termination;
  metadata?: JsonObject;
}

export interface GeminiStreamDecoder {
  decode(raw: unknown): readonly ModelStreamEvent[];
  finish(): readonly ModelStreamEvent[];
}

export function createGeminiStreamDecoder(
  context: GeminiIngressContext,
): GeminiStreamDecoder {
  const states = new Map<number, CandidateState>();
  let latestUsage: Usage | undefined;
  let latestNativeUsage: JsonObject | undefined;
  let stableNativeId: string | undefined;
  let promptFeedback: JsonObject | undefined;
  let latestModelStatus: JsonObject | undefined;
  let invocationModel: string | undefined;
  const unknown = new UnknownMembers();
  const emit = (
    state: CandidateState,
    event: CanonicalStreamEvent,
  ): ModelStreamEvent => {
    state.accumulator.apply(event);
    return {
      responseIndex: state.responseIndex,
      inputIndex: 0,
      candidateIndex: state.candidateIndex,
      event,
    };
  };
  const common = (state: CandidateState) => ({
    sequenceNumber: state.sequence++,
    responseId: state.responseId,
  });
  // A stream that never reports modelVersion still answers for the requested
  // model, as a buffered response does; `state.model` keeps only what Gemini
  // reported, so a changed modelVersion is still caught.
  const responseModel = (state: CandidateState): string =>
    state.model !== "" ? state.model : (context.requestModel ?? "");
  const ensure = (
    candidateIndex: number,
    wire: Record<string, unknown>,
    out: ModelStreamEvent[],
  ): CandidateState => {
    const existing = states.get(candidateIndex);
    if (existing !== undefined) return existing;
    const nativeId =
      typeof wire["responseId"] === "string" ? wire["responseId"] : undefined;
    if (
      stableNativeId !== undefined &&
      nativeId !== undefined &&
      stableNativeId !== nativeId
    )
      throw new TypeError("Gemini stream responseId changed");
    stableNativeId ??= nativeId;
    const state: CandidateState = {
      responseIndex: states.size,
      candidateIndex,
      responseId: context.publicResponseIdFor(
        { inputIndex: 0, candidateIndex },
        nativeId,
      ),
      ...(nativeId !== undefined ? { providerResponseId: nativeId } : {}),
      accumulator: new CanonicalStreamAccumulator(),
      assistantMessageId: createCanonicalIdGenerator().next("message"),
      callIds: new Set(),
      ...(context.translateWebSearch === true ? { searches: new GeminiSearchCalls() } : {}),
      sequence: 0,
      nextOutputIndex: 0,
      model:
        typeof wire["modelVersion"] === "string" ? wire["modelVersion"] : "",
    };
    states.set(candidateIndex, state);
    out.push(
      emit(state, {
        type: "response.created",
        ...common(state),
        response: {
          id: state.responseId,
          ...(nativeId !== undefined ? { providerResponseId: nativeId } : {}),
          object: "response",
          provider: context.profile.provider,
          model: responseModel(state),
          createdAt: Math.floor(Date.now() / 1000),
          status: "in_progress",
          output: [],
        },
      }),
    );
    return state;
  };
  const completePart = (state: CandidateState, outputIndex: number, out: ModelStreamEvent[]): void => {
    let item = state.accumulator.current()?.output[outputIndex];
    if (item === undefined)
      throw new TypeError("Gemini accumulator lost active part");
    if (state.searches && item.type === "message" && item.role === "assistant" && typeof item.content !== "string") {
      const current = item.content[0];
      if (current?.type === "output_text") {
        const annotations = state.searches.closeText(outputIndex, state.metadata?.["groundingMetadata"], current.text);
        for (const [annotationIndex, annotation] of annotations.entries()) {
          out.push(emit(state, {
            type: "response.output_text.annotation.added", ...common(state),
            itemId: item.id, outputIndex, contentIndex: 0, annotationIndex, annotation,
          }));
        }
        if (annotations.length) item = { ...item, content: [{ ...current, annotations }] };
      }
    }
    const part =
      item.type === "reasoning"
        ? item.content[0]
        : item.type === "message" &&
            item.role === "assistant" &&
            Array.isArray(item.content)
          ? item.content[0]
          : undefined;
    if (part !== undefined) {
      if (part.type === "output_text")
        out.push(
          emit(state, {
            type: "response.output_text.done",
            ...common(state),
            itemId: item.id,
            outputIndex,
            contentIndex: 0,
            text: part.text,
          }),
        );
      else if (part.type === "reasoning_text")
        out.push(
          emit(state, {
            type: "response.reasoning_text.done",
            ...common(state),
            itemId: item.id,
            outputIndex,
            contentIndex: 0,
            text: part.text,
          }),
        );
      out.push(
        emit(state, {
          type: "response.content_part.done",
          ...common(state),
          itemId: item.id,
          outputIndex,
          contentIndex: 0,
          part,
        }),
      );
    }
    out.push(
      emit(state, {
        type: "response.output_item.done",
        ...common(state),
        outputIndex,
        item: { ...item, status: "completed" } as OutputItem,
      }),
    );
  };
  const close = (state: CandidateState, out: ModelStreamEvent[]): void => {
    if (state.active === undefined) return;
    const { type, outputIndex } = state.active;
    delete state.active;
    if (type === "text" && state.searches?.deferText(outputIndex)) return;
    completePart(state, outputIndex, out);
  };
  const text = (
    state: CandidateState,
    kind: "text" | "reasoning",
    delta: string,
    signed: string | undefined,
    firstInFrame: boolean,
    out: ModelStreamEvent[],
  ): void => {
    const continues = signed === undefined && state.active?.type === kind;
    if (!continues) {
      close(state, out);
      const outputIndex = state.nextOutputIndex++;
      const itemId = createCanonicalIdGenerator().next(
        kind === "reasoning" ? "reasoning" : "message",
      );
      const part: OutputContentPart =
        kind === "reasoning"
          ? { type: "reasoning_text", text: "" }
          : { type: "output_text", text: "", annotations: [] };
      const item: OutputItem =
        kind === "reasoning"
          ? {
              type: "reasoning",
              id: itemId,
              idSource: "router",
              assistantMessageId: state.assistantMessageId,
              status: "in_progress",
              content: [
                part as Extract<OutputContentPart, { type: "reasoning_text" }>,
              ],
              summary: [],
            }
          : {
              type: "message",
              id: itemId,
              idSource: "router",
              assistantMessageId: state.assistantMessageId,
              status: "in_progress",
              role: "assistant",
              content: [part],
            };
      state.active = { type: kind, outputIndex, itemId };
      out.push(
        emit(state, {
          type: "response.output_item.added",
          ...common(state),
          outputIndex,
          item,
        }),
      );
      out.push(
        emit(state, {
          type: "response.content_part.added",
          ...common(state),
          itemId,
          outputIndex,
          contentIndex: 0,
          part,
        }),
      );
    }
    state.searches?.streamPart(continues && firstInFrame, kind === "text" ? delta : undefined);
    const active = state.active;
    if (active === undefined) return;
    if (signed !== undefined)
      out.push(
        emit(state, {
          type: "response.provider_replay_state.added",
          ...common(state),
          itemId: active.itemId,
          outputIndex: active.outputIndex,
          contentIndex: 0,
          state: {
            type: "google.thought_signature",
            signature: signed,
            encoding: "base64",
          },
        }),
      );
    out.push(
      emit(state, {
        type:
          kind === "reasoning"
            ? "response.reasoning_text.delta"
            : "response.output_text.delta",
        ...common(state),
        itemId: active.itemId,
        outputIndex: active.outputIndex,
        contentIndex: 0,
        delta,
      }),
    );
  };
  return {
    decode(raw) {
      const wire = object(raw, "$");
      const out: ModelStreamEvent[] = [];
      const frameNativeId = typeof wire["responseId"] === "string" ? wire["responseId"] : undefined;
      if (stableNativeId !== undefined && frameNativeId !== undefined && stableNativeId !== frameNativeId) {
        throw new TypeError("Gemini stream responseId changed");
      }
      stableNativeId ??= frameNativeId;
      if (frameNativeId !== undefined) for (const state of states.values()) state.providerResponseId ??= frameNativeId;
      if (typeof wire["modelVersion"] === "string") {
        if (invocationModel !== undefined && invocationModel !== wire["modelVersion"]) throw new TypeError("Gemini stream modelVersion changed");
        invocationModel = wire["modelVersion"];
        for (const state of states.values()) {
          if (state.model !== "" && state.model !== invocationModel) throw new TypeError("Gemini stream modelVersion changed");
          state.model = invocationModel;
        }
      }
      if (wire["promptFeedback"] !== undefined) {
        const feedback = json(wire["promptFeedback"], "$.promptFeedback");
        if (typeof feedback !== "object" || feedback === null || Array.isArray(feedback)) throw new TypeError("Gemini stream promptFeedback must be an object");
        if (promptFeedback !== undefined) throw new TypeError("Gemini stream repeated promptFeedback");
        promptFeedback = feedback as JsonObject;
      }
      if (wire["modelStatus"] !== undefined) {
        const status = modelStatus(wire["modelStatus"], "$.modelStatus");
        if (latestModelStatus !== undefined && JSON.stringify(latestModelStatus) !== JSON.stringify(status)) throw new TypeError("Gemini stream modelStatus changed");
        latestModelStatus = status;
      }
      const decodedUsage = usage(wire["usageMetadata"], context.profile);
      if (decodedUsage !== undefined) {
        const merged = { ...(latestNativeUsage ?? {}), ...decodedUsage.native } as JsonObject;
        const contributors = ["promptTokenCount", "toolUsePromptTokenCount", "candidatesTokenCount", "thoughtsTokenCount"];
        const changedContributor = contributors.some((key) => {
          const next = decodedUsage.native[key];
          return next !== undefined && (latestNativeUsage?.[key] ?? 0) !== next;
        });
        // A frame's total covers only the counts it reports: the frame that
        // carries a code execution result reports the prompt alone, so its
        // total cannot stand beside the output counts an earlier frame gave.
        const omittedContributor = contributors.some((key) => decodedUsage.native[key] === undefined && latestNativeUsage?.[key] !== undefined);
        if ((decodedUsage.native["totalTokenCount"] === undefined && changedContributor)
          || (decodedUsage.native["totalTokenCount"] !== undefined && omittedContributor))
          delete (merged as Record<string, JsonValue>)["totalTokenCount"];
        const effectiveUsage = usage(merged, context.profile);
        if (effectiveUsage === undefined) throw new TypeError("Gemini stream usageMetadata must be an object");
        latestNativeUsage = effectiveUsage.native;
        latestUsage = effectiveUsage.canonical;
      }
      const candidates = wire["candidates"];
      if (candidates === undefined) return out;
      if (!Array.isArray(candidates)) throw new TypeError("Gemini stream candidates must be an array when present");
      unknown.note(wire, GEMINI_PLACES);
      for (const [fallbackIndex, rawCandidate] of candidates.entries()) {
        const candidate = object(rawCandidate, "$.candidates[]");
        assertContinuationToken(candidate);
        const candidateIndex = finite(candidate["index"]) ?? fallbackIndex;
        const state = ensure(candidateIndex, wire, out);
        if (
          typeof wire["modelVersion"] === "string" &&
          state.model !== "" &&
          wire["modelVersion"] !== state.model
        )
          throw new TypeError("Gemini stream modelVersion changed");
        if (typeof wire["modelVersion"] === "string")
          state.model = wire["modelVersion"];
        state.metadata = {
          ...state.metadata,
          ...candidateMetadata(candidate, "$.candidates[]"),
        };
        const parts = candidateParts(candidate, "$.candidates[]");
        for (const [frameIndex, rawPart] of parts.entries()) {
          const part = documentedPart(rawPart, "$.parts[]", unknown);
          const payload = classifyGeminiPart(part, "$.parts[]");
          const carrier = part["text"] === "" && part["thought"] !== true;
          if (!carrier && state.termination !== undefined)
            throw new TypeError("Gemini stream candidate continued after its finish reason");
          const signed =
            typeof part["thoughtSignature"] === "string"
              ? part["thoughtSignature"]
              : undefined;
          if (typeof part["text"] === "string" && !carrier) {
            text(
              state,
              part["thought"] === true ? "reasoning" : "text",
              part["text"],
              signed,
              frameIndex === 0,
              out,
            );
            continue;
          }
          state.searches?.streamPart();
          if (carrier) continue;
          close(state, out);
          if (isServerToolPart(payload)) {
            // Gemini sends each server-side tool Part whole, in one frame.
            const item = state.searches === undefined
              ? serverToolItem(part, payload, state.assistantMessageId)
              : state.searches.accept(part, payload, state.assistantMessageId, state.nextOutputIndex);
            if (item === undefined) continue;
            const outputIndex = state.nextOutputIndex++;
            out.push(emit(state, { type: "response.output_item.added", ...common(state), outputIndex, item }));
            if (state.searches === undefined)
              out.push(emit(state, { type: "response.output_item.done", ...common(state), outputIndex, item }));
            continue;
          }
          if (
            typeof part["functionCall"] === "object" &&
            part["functionCall"] !== null
          ) {
            const call = part["functionCall"] as Record<string, unknown>;
            const outputIndex = state.nextOutputIndex++;
            const providerId =
              typeof call["id"] === "string" ? call["id"] : undefined;
            claimCallId(state.callIds, providerId);
            const callName = call["name"] as string;
            if (context.customToolNames?.has(callName) === true) {
              const custom: Extract<OutputItem, { type: "custom_tool_call" }> =
                {
                  type: "custom_tool_call",
                  id: createCanonicalIdGenerator().next("call"),
                  idSource: "router",
                  assistantMessageId: state.assistantMessageId,
                  status: "in_progress",
                  callId:
                    providerId ?? createCanonicalIdGenerator().next("call"),
                  callIdSource:
                    providerId !== undefined ? "provider" : "router",
                  name: callName,
                  input: customToolInput(call["args"], callName),
                };
              out.push(
                emit(state, {
                  type: "response.output_item.added",
                  ...common(state),
                  outputIndex,
                  // The following delta owns the input bytes exactly once.
                  item: { ...custom, input: "" },
                }),
              );
              if (custom.input !== "")
                out.push(
                  emit(state, {
                    type: "response.custom_tool_call_input.delta",
                    ...common(state),
                    itemId: custom.id,
                    outputIndex,
                    delta: custom.input,
                  }),
                );
              out.push(
                emit(state, {
                  type: "response.custom_tool_call_input.done",
                  ...common(state),
                  itemId: custom.id,
                  outputIndex,
                  value: custom.input,
                }),
              );
              out.push(
                emit(state, {
                  type: "response.output_item.done",
                  ...common(state),
                  outputIndex,
                  item: { ...custom, status: "completed" },
                }),
              );
              continue;
            }
            const item: Extract<OutputItem, { type: "function_call" }> = {
              type: "function_call",
              id: createCanonicalIdGenerator().next("call"),
              idSource: "router",
              assistantMessageId: state.assistantMessageId,
              status: "in_progress",
              callId: providerId ?? createCanonicalIdGenerator().next("call"),
              callIdSource: providerId !== undefined ? "provider" : "router",
              name: callName,
              arguments: JSON.stringify(json(call["args"] ?? {}, "$.args")),
              ...(signed !== undefined
                ? {
                    providerState: [
                      {
                        type: "google.thought_signature",
                        signature: signed,
                        encoding: "base64",
                      },
                    ],
                  }
                : {}),
            };
            out.push(
              emit(state, {
                type: "response.output_item.added",
                ...common(state),
                outputIndex,
                // The following delta owns the argument bytes exactly once.
                item: { ...item, arguments: "" },
              }),
            );
            out.push(
              emit(state, {
                type: "response.function_call_arguments.delta",
                ...common(state),
                itemId: item.id,
                outputIndex,
                delta: item.arguments,
              }),
            );
            out.push(
              emit(state, {
                type: "response.function_call_arguments.done",
                ...common(state),
                itemId: item.id,
                outputIndex,
                name: item.name,
                value: item.arguments,
              }),
            );
            out.push(
              emit(state, {
                type: "response.output_item.done",
                ...common(state),
                outputIndex,
                item: { ...item, status: "completed" },
              }),
            );
            continue;
          }
          const decoded = decodeCandidate(
            { index: candidateIndex, content: { parts: [part] } },
            wire,
            context,
            0,
            state.assistantMessageId,
          ).response.output[0];
          if (decoded === undefined)
            throw new TypeError("Gemini media part did not decode");
          const outputIndex = state.nextOutputIndex++;
          out.push(
            emit(state, {
              type: "response.output_item.added",
              ...common(state),
              outputIndex,
              item: { ...decoded, status: "in_progress" } as OutputItem,
            }),
          );
          const media =
            decoded.type === "message" &&
            decoded.role === "assistant" &&
            Array.isArray(decoded.content)
              ? decoded.content[0]
              : undefined;
          if (media !== undefined) {
            out.push(
              emit(state, {
                type: "response.content_part.added",
                ...common(state),
                itemId: decoded.id,
                outputIndex,
                contentIndex: 0,
                part: media,
              }),
            );
            out.push(
              emit(state, {
                type: "response.content_part.done",
                ...common(state),
                itemId: decoded.id,
                outputIndex,
                contentIndex: 0,
                part: media,
              }),
            );
          }
          out.push(
            emit(state, {
              type: "response.output_item.done",
              ...common(state),
              outputIndex,
              item: decoded,
            }),
          );
        }
        // A null finish reason says the candidate goes on, so it never ends one.
        if (candidate["finishReason"] != null)
          state.termination = termination(
            candidate["finishReason"],
            state.accumulator
              .current()
              ?.output.some(isToolCall) ?? false,
          );
      }
      return out;
    },
    finish() {
      const out: ModelStreamEvent[] = [];
      const orderedStates = [...states.values()].sort(
        (a, b) => a.responseIndex - b.responseIndex,
      );
      if (orderedStates.length === 0) {
        if (promptFeedback === undefined) throw new TypeError("Gemini stream ended without any candidates");
        if (typeof promptFeedback.blockReason !== 'string' || promptFeedback.blockReason === '') throw new TypeError("Gemini stream promptFeedback requires blockReason without candidates");
        return [{
          event: {
            type: "invocation.completed", sequenceNumber: 0,
            result: {
              invocation: {
                id: context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }),
                ...(stableNativeId === undefined ? {} : { providerInvocationId: stableNativeId }),
                ...(invocationModel === undefined ? {} : { model: invocationModel }),
                ...(latestUsage === undefined ? {} : { usage: latestUsage }),
              },
              responses: [], coordinates: [], extensions: { "google.gemini": { promptFeedback, ...(latestNativeUsage === undefined ? {} : { usageMetadata: latestNativeUsage }), ...(latestModelStatus === undefined ? {} : { modelStatus: latestModelStatus }) } },
            },
          },
        }];
      }
      if (orderedStates.some((state) => state.termination === undefined))
        throw new TypeError(
          "Gemini stream ended before every candidate had a finish reason",
        );
      for (const state of orderedStates) {
        close(state, out);
        for (const outputIndex of state.searches?.pendingText ?? [])
          completePart(state, outputIndex, out);
        for (const { outputIndex, item } of state.searches?.finish(state.metadata?.["groundingMetadata"]) ?? [])
          out.push(emit(state, { type: "response.output_item.done", ...common(state), outputIndex, item }));
        const output = state.accumulator.current()?.output ?? [];
        const term =
          state.termination ??
          termination(
            undefined,
            output.some(isToolCall),
          );
        const response = unknown.on({
          id: state.responseId,
          ...(state.providerResponseId !== undefined || stableNativeId !== undefined
            ? { providerResponseId: state.providerResponseId ?? stableNativeId! }
            : {}),
          object: "response",
          provider: context.profile.provider,
          model: responseModel(state),
          createdAt:
            state.accumulator.current()?.createdAt ??
            Math.floor(Date.now() / 1000),
          completedAt: Math.floor(Date.now() / 1000),
          status: responseStatus(term),
          output,
          ...(latestUsage !== undefined && orderedStates.length === 1
            ? { usage: latestUsage }
            : {}),
          termination: term,
          extensions: {
            "google.gemini": {
              ...(state.model !== "" ? { modelVersion: state.model } : {}),
              ...(latestNativeUsage === undefined ? {} : { usageMetadata: latestNativeUsage }),
              ...(latestModelStatus === undefined ? {} : { modelStatus: latestModelStatus }),
              ...state.metadata,
              ...(promptFeedback === undefined || state !== orderedStates[0] ? {} : { promptFeedback }),
            },
          },
        });
        const wrapped = emit(state, {
          type:
            response.status === "completed"
              ? "response.completed"
              : response.status === "failed"
                ? "response.failed"
                : "response.incomplete",
          ...common(state),
          response,
        });
        out.push(
          state.responseIndex === 0 && orderedStates.length > 1
            ? {
                ...wrapped,
                invocation: {
                  id: orderedStates[0]!.responseId,
                  ...(stableNativeId !== undefined
                    ? { providerInvocationId: stableNativeId }
                    : {}),
                  ...(state.model !== "" ? { model: state.model } : {}),
                  ...(latestUsage !== undefined ? { usage: latestUsage } : {}),
                },
              }
            : wrapped,
        );
      }
      return out;
    },
  };
}
