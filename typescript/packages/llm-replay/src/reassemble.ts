import { cohereBody, converseBody } from "./provider-streams.js";
import { asArray, isRecord } from "./json.js";
import type { JsonRecord } from "./json.js";

/**
 * Record-mode stream reassembly: while the recorder pipes a provider's SSE
 * bytes through untouched, these folds rebuild the terminal JSON response
 * the same exchange would have produced non-streaming, so streamed and
 * unstreamed exchanges share one fixture shape. A fold failure never
 * disturbs the live pass-through; the recorder stores the error instead of a
 * body and the fixture generator skips the row.
 */

/** data:-line payloads of an SSE transcript, JSON-parsed, [DONE] excluded. */
function dataPayloads(sseText: string): unknown[] {
  const payloads: unknown[] = [];
  for (const line of sseText.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "" || data === "[DONE]") continue;
    payloads.push(JSON.parse(data));
  }
  return payloads;
}

function reassembleResponsesStream(sseText: string): JsonRecord {
  for (const payload of dataPayloads(sseText)) {
    if (
      isRecord(payload) &&
      payload.type === "response.completed" &&
      isRecord(payload.response)
    ) {
      return payload.response;
    }
  }
  throw new Error("stream ended without a response.completed event");
}

function reassembleMessagesStream(sseText: string): JsonRecord {
  let message: JsonRecord | undefined;
  const blocks: (JsonRecord | undefined)[] = [];
  for (const payload of dataPayloads(sseText)) {
    if (!isRecord(payload)) continue;
    const index = typeof payload.index === "number" ? payload.index : -1;
    if (payload.type === "message_start" && isRecord(payload.message)) {
      message = structuredClone(payload.message);
    }
    if (
      payload.type === "content_block_start" &&
      isRecord(payload.content_block)
    ) {
      blocks[index] = structuredClone(payload.content_block);
    }
    if (payload.type === "content_block_delta" && isRecord(payload.delta)) {
      const block = blocks[index];
      if (!isRecord(block)) continue;
      const delta = payload.delta;
      if (delta.type === "text_delta") {
        block.text = `${String(block.text ?? "")}${String(delta.text)}`;
      }
      if (delta.type === "thinking_delta") {
        block.thinking = `${String(block.thinking ?? "")}${String(delta.thinking)}`;
      }
      if (delta.type === "signature_delta" && typeof delta.signature === "string") {
        block.signature = `${String(block.signature ?? "")}${delta.signature}`;
      }
      if (delta.type === "input_json_delta") {
        block.__partial_json = `${String(block.__partial_json ?? "")}${String(delta.partial_json)}`;
      }
    }
    if (payload.type === "message_delta") {
      if (isRecord(payload.delta) && message !== undefined) {
        Object.assign(message, payload.delta);
      }
      if (isRecord(payload.usage) && message !== undefined) {
        message.usage = {
          ...(isRecord(message.usage) ? message.usage : {}),
          ...payload.usage,
        };
      }
    }
  }
  if (message === undefined) {
    throw new Error("stream ended without a message_start event");
  }
  message.content = blocks.filter(isRecord).map((block) => {
    if (typeof block.__partial_json === "string") {
      const { __partial_json, ...toolUse } = block;
      return { ...toolUse, input: JSON.parse(__partial_json) };
    }
    return block;
  });
  return message;
}

interface FoldedCandidate extends JsonRecord {
  content: { parts: JsonRecord[]; role: string };
}

function reassembleGenerateContentStream(sseText: string): JsonRecord {
  const candidates: FoldedCandidate[] = [];
  const folded: JsonRecord = { candidates };
  for (const payload of dataPayloads(sseText)) {
    if (!isRecord(payload)) continue;
    for (const [index, candidate] of asArray(payload.candidates).entries()) {
      if (!isRecord(candidate)) continue;
      const existing = (candidates[index] ??= {
        content: { parts: [], role: "model" },
      });
      const content = isRecord(candidate.content) ? candidate.content : {};
      for (const part of asArray(content.parts)) {
        if (!isRecord(part)) continue;
        const parts = existing.content.parts;
        const last = parts.at(-1);
        // Consecutive plain-text parts stream as increments; anything
        // carrying more than text starts a new part.
        if (
          typeof part.text === "string" &&
          Object.keys(part).length === 1 &&
          isRecord(last) &&
          typeof last.text === "string" &&
          Object.keys(last).length === 1
        ) {
          last.text += part.text;
        } else {
          parts.push(structuredClone(part));
        }
      }
      if (candidate.finishReason !== undefined) {
        existing.finishReason = candidate.finishReason;
      }
    }
    if (isRecord(payload.usageMetadata)) {
      folded.usageMetadata = payload.usageMetadata;
    }
    if (typeof payload.modelVersion === "string") {
      folded.modelVersion = payload.modelVersion;
    }
    if (typeof payload.responseId === "string") {
      folded.responseId = payload.responseId;
    }
  }
  if (candidates.length === 0) {
    throw new Error("stream ended without any candidates");
  }
  return folded;
}

interface FoldedChoice extends JsonRecord {
  index: number;
  message: JsonRecord;
  finish_reason: unknown;
  logprobs: JsonRecord | null;
}

/**
 * OpenAI Chat Completions: chunks carry per-choice deltas (role, content,
 * refusal, tool_calls by index with arguments streamed in pieces) and the
 * terminal finish_reason; a trailing usage-only chunk arrives when the
 * request asked for it. Folded back into the non-streaming completion shape.
 */
function reassembleChatStream(sseText: string): JsonRecord {
  let base: JsonRecord | undefined;
  const choices: FoldedChoice[] = [];
  let usage: JsonRecord | undefined;
  for (const payload of dataPayloads(sseText)) {
    if (!isRecord(payload)) continue;
    base ??= {
      id: payload.id,
      object: "chat.completion",
      created: payload.created,
      model: payload.model,
      ...(payload.system_fingerprint !== undefined
        ? { system_fingerprint: payload.system_fingerprint }
        : {}),
      ...(payload.service_tier !== undefined
        ? { service_tier: payload.service_tier }
        : {}),
    };
    if (isRecord(payload.usage)) usage = payload.usage;
    for (const [position, choice] of asArray(payload.choices).entries()) {
      if (!isRecord(choice)) continue;
      const index = typeof choice.index === "number" ? choice.index : position;
      const folded = (choices[index] ??= {
        index,
        message: { role: "assistant", content: null, refusal: null },
        finish_reason: null,
        logprobs: null,
      });
      const delta = isRecord(choice.delta) ? choice.delta : {};
      if (typeof delta.role === "string") folded.message.role = delta.role;
      const content = folded.message.content;
      if (Array.isArray(delta.content)) {
        // Mistral streams ordered thinking and text parts after an empty role delta.
        folded.message.content = [
          ...(Array.isArray(content)
            ? content
            : typeof content === "string" && content
              ? [{ type: "text", text: content }]
              : []),
          ...delta.content,
        ];
      } else if (typeof delta.content === "string") {
        if (Array.isArray(content)) {
          if (delta.content)
            content.push({ type: "text", text: delta.content });
        } else folded.message.content = String(content ?? "") + delta.content;
      }
      if (typeof delta.refusal === "string") {
        folded.message.refusal = `${String(folded.message.refusal ?? "")}${delta.refusal}`;
      }
      // OpenAI-compatible hosts stream reasoning under either name; each is
      // folded under the name it arrived with.
      for (const carrier of ["reasoning", "reasoning_content"] as const) {
        if (typeof delta[carrier] === "string") {
          folded.message[carrier] =
            `${String(folded.message[carrier] ?? "")}${delta[carrier]}`;
        }
      }
      for (const [callPosition, call] of asArray(delta.tool_calls).entries()) {
        if (!isRecord(call)) continue;
        const calls = (folded.message.tool_calls ??= []) as JsonRecord[];
        const callIndex =
          typeof call.index === "number" ? call.index : callPosition;
        const existing = (calls[callIndex] ??= { type: "function" });
        if (typeof call.id === "string") existing.id = call.id;
        if (typeof call.type === "string") existing.type = call.type;
        if (isRecord(call.custom) || existing.type === "custom") {
          const custom = (existing.custom ??= { name: "", input: "" }) as JsonRecord;
          const delta = isRecord(call.custom) ? call.custom : {};
          if (typeof delta.name === "string") custom.name = String(custom.name) + delta.name;
          if (typeof delta.input === "string") custom.input = String(custom.input) + delta.input;
          continue;
        }
        const fn = (existing.function ??= { name: "", arguments: "" }) as JsonRecord;
        const deltaFn = isRecord(call.function) ? call.function : {};
        if (typeof deltaFn.name === "string") {
          fn.name = `${String(fn.name ?? "")}${deltaFn.name}`;
        }
        if (typeof deltaFn.arguments === "string") {
          fn.arguments = `${String(fn.arguments ?? "")}${deltaFn.arguments}`;
        }
      }
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        folded.finish_reason = choice.finish_reason;
      }
      if (isRecord(choice.logprobs)) {
        const merged = (folded.logprobs ??= { content: [], refusal: null });
        merged.content = [
          ...asArray(merged.content),
          ...asArray(choice.logprobs.content),
        ];
        if (Array.isArray(choice.logprobs.refusal)) {
          merged.refusal = [
            ...asArray(merged.refusal),
            ...choice.logprobs.refusal,
          ];
        }
      }
    }
  }
  if (base === undefined) {
    throw new Error("stream ended without any chat completion chunk");
  }
  for (const choice of choices) {
    if (!isRecord(choice)) continue;
    const calls = choice.message.tool_calls;
    if (Array.isArray(calls)) {
      choice.message.tool_calls = calls.filter(isRecord);
    }
  }
  return {
    ...base,
    choices: choices.filter(isRecord),
    ...(usage === undefined ? {} : { usage }),
  };
}

/** Rebuild the terminal JSON for one provider wire's SSE transcript. */
function reassembleStream(wire: string, sseText: string): JsonRecord {
  switch (wire) {
    case "chat":
      return cohereBody(dataPayloads(sseText));
    case "converse":
      return converseBody(sseText);
    case "responses":
      return reassembleResponsesStream(sseText);
    case "chat-completions":
      return reassembleChatStream(sseText);
    case "messages":
      return reassembleMessagesStream(sseText);
    case "generate-content":
      return reassembleGenerateContentStream(sseText);
    default:
      throw new Error(`no stream reassembler for wire ${wire}`);
  }
}

export { reassembleStream };
