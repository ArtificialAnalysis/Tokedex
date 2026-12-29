import type { BinarySource as LegacyBinarySource, ContentPart as LegacyContentPart, AssistantMessage, AssistantReplayItem, Message } from '@tokedex/core';
import {
  type BinarySource,
  type PromptCacheBreakpoint,
  type InputContentPart,
  type InputItem,
  createCanonicalIdGenerator,
  type OutputContentPart,
  FidelityError,
  type FunctionCallItem,
  sameToolArguments,
} from '@tokedex/core/ir';
import { parseBase64DataUrl } from '../../shared/data-url.js';
import { jsonObject } from './provider-options.js';
import { legacyToolCall } from './encode-response.js';
import { reasoningConvenienceText } from './assistant-replay.js';

function toCanonicalSource(source: LegacyBinarySource): BinarySource {
  switch (source.type) {
    case "url": {
      // A data URL is inline bytes, as the Chat wire decoder reads one; sent
      // on as a URL, a provider would take it for a remote reference.
      const inline = parseBase64DataUrl(source.url);
      if (inline !== undefined) return { type: "base64", ...inline };
      return {
        type: "url",
        url: source.url,
        ...(source.mediaType !== undefined ? { mediaType: source.mediaType } : {}),
      };
    }
    case "base64":
      return { type: "base64", mediaType: source.mediaType, data: source.data };
    case "bytes":
      return {
        type: "base64",
        mediaType: source.mediaType,
        data: Buffer.from(source.data).toString("base64"),
      };
    case "file_id":
      return {
        type: "file_id",
        fileId: source.fileId,
        ...(source.mediaType !== undefined ? { mediaType: source.mediaType } : {}),
        ...(source.provider !== undefined ? { provider: source.provider } : {}),
      };
  }
}

export function breakpoint(carrier: {
  readonly promptCacheBreakpoint?: PromptCacheBreakpoint;
}): { readonly promptCacheBreakpoint?: PromptCacheBreakpoint } {
  return carrier.promptCacheBreakpoint !== undefined
    ? { promptCacheBreakpoint: carrier.promptCacheBreakpoint }
    : {};
}

function toCanonicalPart(part: LegacyContentPart): InputContentPart {
  switch (part.type) {
    case "text":
      return { type: "input_text", text: part.text, ...breakpoint(part) };
    case "image":
      return {
        type: "input_image",
        source: toCanonicalSource(part.source),
        ...(part.detail !== undefined ? { detail: part.detail } : {}),
        ...breakpoint(part),
      };
    case "audio":
      return { type: "input_audio", source: toCanonicalSource(part.source) };
    case "file":
      return {
        type: "input_file",
        source: toCanonicalSource(part.source),
        ...(part.filename !== undefined ? { filename: part.filename } : {}),
        ...breakpoint(part),
      };
    case "video":
      // Gemini's per-clip controls ride the part's Gemini extension, which
      // only the Gemini encoder reads; every other target refuses a video part.
      return {
        type: "input_video",
        source: toCanonicalSource(part.source),
        ...(part.videoMetadata !== undefined
          ? {
              extensions: {
                "google.gemini": {
                  videoMetadata: jsonObject(
                    part.videoMetadata,
                    "$.messages[].content[].videoMetadata",
                  ),
                },
              },
            }
          : {}),
      };
  }
}

function assistantItems(message: AssistantMessage): InputItem[] {
  if (message.replay !== undefined) return replayAssistantItems(message);
  const items: InputItem[] = [];
  const assistantMessageId = createCanonicalIdGenerator().next("message");
  if (
    message.reasoning !== undefined ||
    message.reasoningSignature !== undefined
  ) {
    items.push({
      type: "reasoning",
      assistantMessageId,
      content:
        message.reasoning !== undefined
          ? [{ type: "reasoning_text", text: message.reasoning }]
          : [],
      summary: [],
      ...(message.reasoningSignature !== undefined
        ? {
            providerState: [
              {
                type: "anthropic.thinking",
                signature: message.reasoningSignature,
              },
            ],
          }
        : {}),
    });
  }
  const content: OutputContentPart[] = [];
  if (typeof message.content === "string") {
    if (message.content !== "")
      content.push({
        type: "output_text",
        text: message.content,
        annotations: [],
      });
  } else {
    for (const part of message.content) {
      if (part.type !== "text") {
        throw new FidelityError([
          {
            path: "$.messages[].content",
            feature: `assistant ${part.type} history`,
            fidelity: "unsupported",
            reason:
              "the Chat SDK assistant model has no lossless output-content representation",
          },
        ]);
      }
      content.push({ type: "output_text", text: part.text, annotations: [] });
    }
  }
  if (message.refusal !== undefined)
    content.push({ type: "refusal", refusal: message.refusal });
  if (content.length > 0)
    items.push({
      type: "message",
      role: "assistant",
      assistantMessageId,
      content,
    });
  for (const call of message.toolCalls ?? []) {
    const argumentsText =
      typeof call.arguments === "string"
        ? call.arguments
        : JSON.stringify(call.arguments);
    let malformed = false;
    try {
      JSON.parse(argumentsText);
    } catch {
      malformed = true;
    }
    items.push({
      type: "function_call",
      assistantMessageId,
      callId: call.id,
      callIdSource: "provider",
      name: call.name,
      arguments: argumentsText,
      ...(malformed ? { argumentsMalformed: true } : {}),
      ...(call.signature !== undefined
        ? {
            providerState: [
              {
                type: "google.thought_signature",
                signature: call.signature,
                encoding: "base64",
              },
            ],
          }
        : {}),
    });
  }
  return items;
}

function replayAssistantItems(message: AssistantMessage): InputItem[] {
  const replay = message.replay;
  if (replay === undefined || replay.schemaVersion !== 1 || replay.items.length === 0) {
    throw new FidelityError([{ path: "$.messages[].replay", feature: "assistant replay", fidelity: "unsupported", reason: "invalid replay envelope" }], "request");
  }
  const ids = new Set<string>();
  for (const item of replay.items) {
    if (item.assistantMessageId !== replay.assistantMessageId) {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "assistant replay grouping", fidelity: "unsupported" }], "request");
    }
    if (item.type === "message" && item.role !== "assistant") {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "non-assistant replay message", fidelity: "unsupported" }], "request");
    }
    if (item.type !== "message" && item.type !== "reasoning" && item.type !== "function_call") {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "unsupported replay item", fidelity: "unsupported" }], "request");
    }
    if (item.status !== undefined && item.status !== "completed") {
      throw new FidelityError([{ path: "$.messages[].replay.items", feature: "incomplete assistant replay", fidelity: "unsupported" }], "request");
    }
    if (item.id !== undefined) {
      if (ids.has(item.id)) throw new FidelityError([{ path: "$.messages[].replay.items", feature: "duplicate replay identity", fidelity: "unsupported" }], "request");
      ids.add(item.id);
    }
  }
  // The legacy fields are views of replay, so any the caller supplied must
  // agree with it.
  const replayText = replay.items.flatMap((item) => item.type === "message" && Array.isArray(item.content)
    ? item.content.filter((part) => part.type === "output_text").map((part) => part.text)
    : []).join("");
  const content = typeof message.content === "string" ? message.content
    : Array.isArray(message.content) && message.content.every((part: LegacyContentPart) => part.type === "text")
      ? message.content.map((part: LegacyContentPart) => part.type === "text" ? part.text : "").join("")
      : undefined;
  if (content !== replayText) {
    throw new FidelityError([{ path: "$.messages[].content", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "content contradicts replay" }], "request");
  }
  const calls = replay.items.filter((item): item is FunctionCallItem & { readonly id: string } => item.type === "function_call" && item.id !== undefined).map(legacyToolCall);
  if (message.toolCalls !== undefined && !sameToolArguments(JSON.stringify(message.toolCalls), JSON.stringify(calls))) {
    throw new FidelityError([{ path: "$.messages[].toolCalls", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "toolCalls contradict replay" }], "request");
  }
  const reasoningItems = replay.items.filter((item): item is Extract<AssistantReplayItem, { type: "reasoning" }> => item.type === "reasoning");
  const replayReasoning = reasoningConvenienceText(reasoningItems);
  if (message.reasoning !== undefined && message.reasoning !== replayReasoning) {
    throw new FidelityError([{ path: "$.messages[].reasoning", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "reasoning contradicts replay" }], "request");
  }
  const signatures = reasoningItems.flatMap((item) => item.providerState?.[0]?.type === "anthropic.thinking" || item.providerState?.[0]?.type === "minimax.thinking" ? [item.providerState[0].signature] : []);
  const replaySignature = signatures.length === 1 ? signatures[0] : undefined;
  // History stored from the legacy Gemini lane carries its thought signature
  // here too; the replay keeps the same signature on the reasoning part.
  const geminiSignatures = reasoningItems.flatMap((item) => item.content.flatMap((part) =>
    (part.providerState ?? []).flatMap((state) => state.type === "google.thought_signature" ? [state.signature] : [])));
  if (message.reasoningSignature !== undefined && message.reasoningSignature !== replaySignature && !geminiSignatures.includes(message.reasoningSignature)) {
    throw new FidelityError([{ path: "$.messages[].reasoningSignature", feature: "assistant replay convenience view", fidelity: "unsupported", reason: "reasoningSignature contradicts replay" }], "request");
  }
  return replay.items as InputItem[];
}

/** The canonical items one decoded Chat message becomes. */
export function chatMessageItems(message: Message): InputItem[] {
  switch (message.role) {
    case "system":
      // A breakpoint needs a part to ride, so a marked instruction becomes a
      // one-part message; an unmarked one keeps its string form.
      return [
        {
          type: "message",
          role: "system",
          content:
            message.promptCacheBreakpoint !== undefined
              ? [{ type: "input_text", text: message.content, ...breakpoint(message) }]
              : message.content,
        },
      ];
    case "user":
      return [
        {
          type: "message",
          role: "user",
          content:
            typeof message.content === "string"
              ? message.content
              : message.content.map(toCanonicalPart),
        },
      ];
    case "assistant":
      return assistantItems(message);
    case "tool":
      return [
        {
          type: "function_call_output",
          callId: message.toolCallId,
          output:
            typeof message.content === "string"
              ? message.content
              : message.content.map(toCanonicalPart),
          ...breakpoint(message),
        },
      ];
  }
}
