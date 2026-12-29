import {
  type ProviderIngressContext,
  createCanonicalIdGenerator,
  type CanonicalResponse,
  type OutputItem,
  type ModelInvocationResult,
  type JsonObject,
} from '@tokedex/core/ir';
import { object, finite } from '../../shared/wire.js';
import {
  assertContinuationToken,
  candidateParts,
  classifyGeminiPart,
  documentedPart,
  isServerToolPart,
  serverToolItem,
  signature,
  claimCallId,
  termination,
  candidateMetadata,
  modelStatus,
} from './candidate-parts.js';
import { GeminiSearchCalls } from '../translated-search.js';
import { customToolInput, isToolCall } from './tools.js';
import { json } from './json-value.js';
import { modality, usage } from './usage.js';
import { responseStatus } from '../../shared/termination.js';
import { GEMINI_PLACES, UnknownMembers } from '../../shared/unknown-members.js';

export interface GeminiIngressContext extends ProviderIngressContext {
  /** Translate Google Search pairs only for canonical search requests. */
  readonly translateWebSearch?: boolean;
}

export function decodeCandidate(
  raw: unknown,
  rawResponse: Record<string, unknown>,
  context: GeminiIngressContext,
  responseIndex: number,
  assistantMessageId = createCanonicalIdGenerator().next("message"),
): { response: CanonicalResponse; candidateIndex: number } {
  const candidate = object(raw, `$.candidates[${responseIndex}]`);
  assertContinuationToken(candidate);
  const candidateIndex = finite(candidate["index"]) ?? responseIndex;
  if (!Number.isInteger(candidateIndex) || candidateIndex < 0)
    throw new TypeError("invalid Gemini candidate index");
  const parts = candidateParts(candidate, `$.candidates[${responseIndex}]`);
  const output: OutputItem[] = [];
  const unknown = new UnknownMembers();
  unknown.note({ candidates: [candidate] }, GEMINI_PLACES);
  const searches = context.translateWebSearch === true ? new GeminiSearchCalls() : undefined;
  const callIds = new Set<string>();
  let openText: Extract<OutputItem, { type: "message" }> | undefined;
  const closeText = (): void => {
    openText = undefined;
  };
  parts.forEach((rawPart, partIndex) => {
    const part = documentedPart(
      rawPart,
      `$.candidates[${responseIndex}].content.parts[${partIndex}]`,
      unknown,
    );
    const payload = classifyGeminiPart(part, `$.candidates[${responseIndex}].content.parts[${partIndex}]`);
    if (isServerToolPart(payload)) {
      closeText();
      const item = searches === undefined
        ? serverToolItem(part, payload, assistantMessageId)
        : searches.accept(part, payload, assistantMessageId, output.length);
      if (item !== undefined) output.push(item);
      return;
    }
    const state = signature(part);
    if (typeof part["text"] === "string") {
      // Gemini closes a step with a content-free text part that only carries a
      // thought signature.  Google requires that signature back on the step's
      // functionCall part, which carries its own, so the part is not content:
      // opening a canonical text part for it would publish an empty text block.
      if (part["text"] === "" && part["thought"] !== true) return;
      if (part["thought"] === true) {
        closeText();
        output.push({
          type: "reasoning",
          id: createCanonicalIdGenerator().next("reasoning"),
          idSource: "router",
          assistantMessageId,
          status: "completed",
          content: [
            {
              type: "reasoning_text",
              text: part["text"],
              ...(state !== undefined ? { providerState: state } : {}),
            },
          ],
          summary: [],
        });
      } else if (
        state === undefined &&
        openText !== undefined &&
        Array.isArray(openText.content)
      ) {
        const prior = openText.content[0];
        if (prior?.type === "output_text") {
          const updated: typeof openText = {
            ...openText,
            content: [{
              ...prior, text: prior.text + part["text"],
              annotations: [...prior.annotations, ...(searches?.annotations(
                candidate["groundingMetadata"], part["text"], partIndex, prior.text.length,
              ) ?? [])],
            }],
          };
          output[output.length - 1] = updated;
          openText = updated;
        }
      } else {
        const item: Extract<OutputItem, { type: "message" }> = {
          type: "message",
          id: createCanonicalIdGenerator().next("message"),
        idSource: "router",
          assistantMessageId,
          status: "completed",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: part["text"],
              annotations: searches?.annotations(candidate["groundingMetadata"], part["text"], partIndex) ?? [],
              ...(state !== undefined ? { providerState: state } : {}),
            },
          ],
        };
        output.push(item);
        openText = state === undefined ? item : undefined;
      }
      return;
    }
    closeText();
    if (
      typeof part["functionCall"] === "object" &&
      part["functionCall"] !== null
    ) {
      const call = part["functionCall"] as Record<string, unknown>;
      const providerId = typeof call["id"] === "string" ? call["id"] : undefined;
      claimCallId(callIds, providerId);
      const name = call["name"] as string;
      if (context.customToolNames?.has(name) === true) {
        output.push({
          type: "custom_tool_call",
          id: createCanonicalIdGenerator().next("call"),
          idSource: "router",
          assistantMessageId,
          status: "completed",
          callId: providerId ?? createCanonicalIdGenerator().next("call"),
          callIdSource: providerId !== undefined ? "provider" : "router",
          name,
          input: customToolInput(call["args"], name),
        });
        return;
      }
      output.push({
        type: "function_call",
        id: createCanonicalIdGenerator().next("call"),
        idSource: "router",
        assistantMessageId,
        status: "completed",
        callId: providerId ?? createCanonicalIdGenerator().next("call"),
        callIdSource: providerId !== undefined ? "provider" : "router",
        name,
        arguments: JSON.stringify(
          json(call["args"] ?? {}, "$.functionCall.args"),
        ),
        ...(state !== undefined ? { providerState: state } : {}),
      });
      return;
    }
    if (typeof part["inlineData"] === "object" && part["inlineData"] !== null) {
      if (state !== undefined)
        throw new TypeError("Gemini thoughtSignature cannot target inlineData");
      const data = part["inlineData"] as Record<string, unknown>;
      const mimeType =
        typeof data["mimeType"] === "string"
          ? data["mimeType"]
          : "application/octet-stream";
      output.push({
        type: "message",
        id: createCanonicalIdGenerator().next("message"),
        idSource: "router",
        assistantMessageId,
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_media",
            modality: modality(mimeType),
            source: {
              type: "base64",
              mediaType: mimeType,
              data: typeof data["data"] === "string" ? data["data"] : "",
            },
          },
        ],
      });
      return;
    }
    if (typeof part["fileData"] === "object" && part["fileData"] !== null) {
      if (state !== undefined)
        throw new TypeError("Gemini thoughtSignature cannot target fileData");
      const data = part["fileData"] as Record<string, unknown>;
      const mimeType =
        typeof data["mimeType"] === "string"
          ? data["mimeType"]
          : "application/octet-stream";
      output.push({
        type: "message",
        id: createCanonicalIdGenerator().next("message"),
        idSource: "router",
        assistantMessageId,
        status: "completed",
        role: "assistant",
        content: [
          {
            type: "output_media",
            modality: modality(mimeType),
            source: {
              type: "url",
              url: typeof data["fileUri"] === "string" ? data["fileUri"] : "",
              mediaType: mimeType,
            },
          },
        ],
      });
      return;
    }
    throw new TypeError(
      `unsupported populated Gemini part at index ${partIndex}`,
    );
  });
  for (const { outputIndex, item } of searches?.finish(candidate["groundingMetadata"]) ?? [])
    output[outputIndex] = item;
  const nativeId =
    typeof rawResponse["responseId"] === "string"
      ? rawResponse["responseId"]
      : undefined;
  const id = context.publicResponseIdFor(
    { inputIndex: 0, candidateIndex },
    nativeId,
  );
  const decodedUsage = usage(rawResponse["usageMetadata"], context.profile);
  const term = termination(
    candidate["finishReason"],
    output.some(isToolCall),
  );
  // A candidate legitimately decodes to no output at all: a stop sequence that
  // matched the first tokens leaves `content: {}` behind, and a content-free
  // text carrier is skipped above. The streamed decoder completes the same
  // candidate as an empty turn, so neither path rejects one.
  return {
    response: unknown.on({
      id,
      ...(nativeId !== undefined ? { providerResponseId: nativeId } : {}),
      object: "response",
      provider: context.profile.provider,
      model:
        typeof rawResponse["modelVersion"] === "string" && rawResponse["modelVersion"] !== ""
          ? rawResponse["modelVersion"]
          : (context.requestModel ?? ""),
      createdAt: Math.floor(Date.now() / 1000),
      completedAt: Math.floor(Date.now() / 1000),
      status: responseStatus(term),
      output,
      ...(decodedUsage?.canonical === undefined ? {} : { usage: decodedUsage.canonical }),
      termination: term,
    extensions: {
      "google.gemini": {
          ...candidateMetadata(candidate, `$.candidates[${responseIndex}]`),
          ...(decodedUsage === undefined ? {} : { usageMetadata: decodedUsage.native }),
          ...(modelStatus(rawResponse["modelStatus"], "$.modelStatus") === undefined ? {} : { modelStatus: modelStatus(rawResponse["modelStatus"], "$.modelStatus")! }),
          ...(typeof rawResponse["modelVersion"] === "string"
            ? { modelVersion: rawResponse["modelVersion"] }
            : {}),
        },
      },
    }),
    candidateIndex,
  };
}

export function decodeGeminiResponse(
  raw: unknown,
  context: GeminiIngressContext,
): ModelInvocationResult {
  const value = object(raw, "$");
  const candidates = value["candidates"];
  if (candidates !== undefined && !Array.isArray(candidates)) throw new TypeError("Gemini response candidates must be an array");
  // Gemini may successfully return a prompt-level safety block with no
  // candidates. Preserve that native terminal shape at invocation level; a
  // fabricated assistant candidate would be semantically false. Empty or
  // candidate-less ordinary successes remain invalid provider responses.
  if (candidates === undefined || candidates.length === 0) {
    if (value["promptFeedback"] === undefined) throw new TypeError("Gemini response has no candidates");
    const promptFeedback = json(value["promptFeedback"], "$.promptFeedback");
    if (typeof promptFeedback !== "object" || promptFeedback === null || Array.isArray(promptFeedback)) {
      throw new TypeError("Gemini promptFeedback must be an object");
    }
    const feedback = promptFeedback as JsonObject;
    if (typeof feedback["blockReason"] !== "string" || feedback["blockReason"] === "") {
      throw new TypeError("Gemini candidate-less response requires promptFeedback.blockReason");
    }
    const aggregateUsage = usage(value["usageMetadata"], context.profile);
    const status = modelStatus(value["modelStatus"], "$.modelStatus");
    return {
      invocation: { id: context.publicResponseIdFor({ inputIndex: 0, candidateIndex: 0 }), ...(typeof value["responseId"] === "string" ? { providerInvocationId: value["responseId"] } : {}), ...(typeof value["modelVersion"] === "string" ? { model: value["modelVersion"] } : {}), ...(aggregateUsage?.canonical === undefined ? {} : { usage: aggregateUsage.canonical }) },
      responses: [], coordinates: [],
      extensions: { "google.gemini": { promptFeedback, ...(aggregateUsage === undefined ? {} : { usageMetadata: aggregateUsage.native }), ...(status === undefined ? {} : { modelStatus: status }) } },
    };
  }
  const decoded = candidates.map((candidate, index) =>
    decodeCandidate(candidate, value, context, index),
  );
  const seen = new Set<number>();
  decoded.forEach((entry) => {
    if (seen.has(entry.candidateIndex))
      throw new TypeError("duplicate Gemini candidate index");
    seen.add(entry.candidateIndex);
  });
  const responses = decoded.map((entry) => entry.response);
  const coordinates = decoded.map((entry, responseIndex) => ({
    responseIndex,
    inputIndex: 0,
    candidateIndex: entry.candidateIndex,
  }));
  if (responses.length > 1) {
    const aggregateUsage = usage(value["usageMetadata"], context.profile);
    const status = modelStatus(value["modelStatus"], "$.modelStatus");
    return {
      invocation: {
        id: responses[0]!.id,
        ...(typeof value["responseId"] === "string"
          ? { providerInvocationId: value["responseId"] }
          : {}),
        ...(typeof value["modelVersion"] === "string"
          ? { model: value["modelVersion"] }
          : {}),
        ...(aggregateUsage?.canonical === undefined ? {} : { usage: aggregateUsage.canonical }),
      },
      responses: responses.map(({ usage: _usage, ...candidate }) => candidate),
      coordinates,
      extensions: { "google.gemini": { ...(value["promptFeedback"] === undefined ? {} : { promptFeedback: json(value["promptFeedback"], "$.promptFeedback") }), ...(aggregateUsage === undefined ? {} : { usageMetadata: aggregateUsage.native }), ...(status === undefined ? {} : { modelStatus: status }) } },
    };
  }
  return {
    responses, coordinates,
    extensions: { "google.gemini": { ...(value["promptFeedback"] === undefined ? {} : { promptFeedback: json(value["promptFeedback"], "$.promptFeedback") }), ...(modelStatus(value["modelStatus"], "$.modelStatus") === undefined ? {} : { modelStatus: modelStatus(value["modelStatus"], "$.modelStatus")! }) } },
  };
}
