import { randomUUID } from "node:crypto";

import { asArray, isRecord } from "./json.js";
import type { JsonRecord } from "./json.js";
import { recordedModels, thinkingVariantKey } from "./fixtures.js";
import type { Fixture, ServedResponse } from "./fixtures.js";

/**
 * Serve-time templating: everything a replayed response must recompute per
 * request rather than replay from the fixture. Three fields are dynamic:
 *
 * - model: echoed from the request, so nondeterministic deployment selection
 *   never causes a mismatch;
 * - response id: unique per served response, because a gateway's
 *   continuation store may key persisted history by provider response id and
 *   two concurrent cells replaying the same fixture id would collide;
 * - usage: input tokens computed from the request size and output tokens
 *   from the served text (roughly one token per four characters), so
 *   usage-driven client behavior such as compaction thresholds sees the same
 *   growth it would against a live provider. Recorded counts cannot be
 *   replayed: the model's reasoning length differs on every record run.
 */

let servedResponses = 0;

function uniqueSuffix(): string {
  servedResponses += 1;
  return `${servedResponses.toString(36)}${randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

function computedTokens(chars: number): number {
  return Math.max(1, Math.ceil(chars / 4));
}

/** Character count of the visible output text a Responses body carries. */
function responsesOutputChars(body: JsonRecord): number {
  let chars = 0;
  for (const item of asArray(body.output)) {
    if (!isRecord(item) || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isRecord(part) && typeof part.text === "string") {
        chars += part.text.length;
      }
    }
  }
  return chars;
}

/**
 * OpenAI returns a reasoning item's `encrypted_content` whatever the
 * request's `include` and `store` say. On 2026-09-26 three live
 * `gpt-5-mini-2025-08-07` Responses calls with no `include` (`store: false`
 * twice, `store: true` once) each returned it on their one reasoning item,
 * although OpenAI documents it as returned only when `include` names
 * `reasoning.encrypted_content`; every recorded gpt-5-mini reasoning item
 * carries it too. So a recording is served as recorded, and one whose
 * reasoning lacks the field is a mismatch: the provider would have sent it.
 */
function encryptedReasoningMismatch(body: JsonRecord): string | undefined {
  const reasoning = asArray(body.output).filter(
    (item): item is JsonRecord => isRecord(item) && item.type === "reasoning",
  );
  return reasoning.some(
    (item) =>
      typeof item.encrypted_content !== "string" ||
      item.encrypted_content === "",
  )
    ? "the recording's reasoning carries no encrypted_content, which the provider returns with every reasoning item"
    : undefined;
}

function templateResponsesBody(
  body: JsonRecord,
  requestedModel: string,
  requestChars: number,
): JsonRecord {
  if (typeof body.model === "string") body.model = requestedModel;
  if (typeof body.id === "string") body.id = `resp_mock_${uniqueSuffix()}`;
  if (isRecord(body.usage)) {
    const input = computedTokens(requestChars);
    const output = computedTokens(responsesOutputChars(body));
    body.usage.input_tokens = input;
    body.usage.output_tokens = output;
    body.usage.total_tokens = input + output;
  }
  return body;
}

function chatOutputChars(body: JsonRecord): number {
  let chars = 0;
  for (const choice of asArray(body.choices)) {
    const message =
      isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
    if (typeof message?.content === "string") chars += message.content.length;
  }
  return chars;
}

function templateChatBody(
  body: JsonRecord,
  requestedModel: string,
  requestChars: number,
): JsonRecord {
  if (typeof body.model === "string") body.model = requestedModel;
  if (typeof body.id === "string") body.id = `chatcmpl_mock_${uniqueSuffix()}`;
  if (isRecord(body.usage)) {
    const input = computedTokens(requestChars);
    const output = computedTokens(chatOutputChars(body));
    body.usage.prompt_tokens = input;
    body.usage.completion_tokens = output;
    body.usage.total_tokens = input + output;
  }
  return body;
}

function messagesOutputChars(body: JsonRecord): number {
  let chars = 0;
  for (const block of asArray(body.content)) {
    if (isRecord(block) && typeof block.text === "string") {
      chars += block.text.length;
    }
  }
  return chars;
}

/**
 * Anthropic bills reasoning tokens as part of the inclusive output total.
 * Replay may recompute visible text usage, but it must not materialize a
 * response where the retained reasoning detail exceeds that total.
 */
function messagesThinkingTokens(body: JsonRecord): number {
  const usage = isRecord(body.usage) ? body.usage : undefined;
  const details = usage && isRecord(usage.output_tokens_details)
    ? usage.output_tokens_details
    : undefined;
  const thinking = details?.thinking_tokens;
  return typeof thinking === "number" && Number.isSafeInteger(thinking) && thinking >= 0
    ? thinking
    : 0;
}

function templateMessagesBody(
  body: JsonRecord,
  requestedModel: string,
  requestChars: number,
): JsonRecord {
  if (typeof body.model === "string") body.model = requestedModel;
  if (typeof body.id === "string") body.id = `msg_mock_${uniqueSuffix()}`;
  if (isRecord(body.usage)) {
    body.usage.input_tokens = computedTokens(requestChars);
    body.usage.output_tokens = Math.max(
      computedTokens(messagesOutputChars(body)),
      messagesThinkingTokens(body),
    );
  }
  return body;
}

function generateContentOutputChars(body: JsonRecord): number {
  let chars = 0;
  for (const candidate of asArray(body.candidates)) {
    const content =
      isRecord(candidate) && isRecord(candidate.content)
        ? candidate.content
        : undefined;
    for (const part of asArray(content?.parts)) {
      if (isRecord(part) && typeof part.text === "string") {
        chars += part.text.length;
      }
    }
  }
  return chars;
}

function templateGenerateContentBody(
  body: JsonRecord,
  requestedModel: string,
  requestChars: number,
): JsonRecord {
  // Google's model rides in the URL; the body echoes only a modelVersion.
  if (typeof body.modelVersion === "string") body.modelVersion = requestedModel;
  if (typeof body.responseId === "string") {
    body.responseId = `resp_mock_${uniqueSuffix()}`;
  }
  if (isRecord(body.usageMetadata)) {
    const input = computedTokens(requestChars);
    const output = computedTokens(generateContentOutputChars(body));
    const usage = body.usageMetadata;
    // Gemini's total also covers the thought and tool-use prompt counts the
    // recording reported; they are kept, so the total must still add up.
    const kept = (key: string): number =>
      typeof usage[key] === "number" ? usage[key] : 0;
    usage.promptTokenCount = input;
    usage.candidatesTokenCount = output;
    usage.totalTokenCount =
      input + output + kept("thoughtsTokenCount") + kept("toolUsePromptTokenCount");
  }
  return body;
}

/**
 * Rewrite every tool call a served body carries to the given tool name and
 * arguments. A fixture's recorded call names the recording client's tool,
 * but any client's request can replay the fixture; callers pick the target
 * tool from the request's advertised tools and use this to retarget the
 * call per wire.
 */
function rewriteToolCall(
  wire: string,
  body: JsonRecord,
  name: string,
  argumentsValue: JsonRecord,
): void {
  if (wire === "responses") {
    for (const item of asArray(body.output)) {
      if (isRecord(item) && item.type === "function_call") {
        item.name = name;
        item.arguments = JSON.stringify(argumentsValue);
      }
    }
  }
  if (wire === "chat-completions") {
    for (const choice of asArray(body.choices)) {
      const message =
        isRecord(choice) && isRecord(choice.message)
          ? choice.message
          : undefined;
      for (const call of asArray(message?.tool_calls)) {
        if (isRecord(call) && isRecord(call.function)) {
          call.function.name = name;
          call.function.arguments = JSON.stringify(argumentsValue);
        }
      }
    }
  }
  if (wire === "messages") {
    for (const block of asArray(body.content)) {
      if (isRecord(block) && block.type === "tool_use") {
        block.name = name;
        block.input = argumentsValue;
      }
    }
  }
  if (wire === "generate-content") {
    for (const candidate of asArray(body.candidates)) {
      const content =
        isRecord(candidate) && isRecord(candidate.content)
          ? candidate.content
          : undefined;
      for (const part of asArray(content?.parts)) {
        if (isRecord(part) && isRecord(part.functionCall)) {
          part.functionCall = { args: argumentsValue, name };
        }
      }
    }
  }
}

interface ServeFixtureOptions {
  fixture: Fixture;
  requestedModel: string;
  requestChars: number;
  requestBody?: JsonRecord | undefined;
  /**
   * Called after templating with the fixture and the mutable served body,
   * only when a request body is available; the consumer decides (typically
   * by fixture key) whether to retarget tool calls via rewriteToolCall.
   */
  retarget?:
    | ((fixture: Fixture, body: JsonRecord, requestBody: JsonRecord) => void)
    | undefined;
}

/** Whether the request turns Anthropic thinking on. */
function requestsThinking(wire: string, requestBody: JsonRecord): boolean {
  if (wire !== "messages" || !isRecord(requestBody.thinking)) return false;
  return (
    requestBody.thinking.type === "enabled" ||
    requestBody.thinking.type === "adaptive"
  );
}

/**
 * Serve a fixture response for the requested model. An exact recorded-model
 * match is preferred; otherwise the lexicographically first recording stands
 * in. A request that turns thinking on is served that model's thinking
 * recording when there is one. Returns undefined when the fixture holds no
 * recordings.
 */
function serveFixture({
  fixture,
  requestedModel,
  requestChars,
  requestBody,
  retarget,
}: ServeFixtureOptions): ServedResponse | undefined {
  const models = recordedModels(fixture);
  const thinking =
    requestBody !== undefined && requestsThinking(fixture.wire, requestBody);
  const key =
    models.includes(requestedModel) ||
    (thinking && fixture.responses[thinkingVariantKey(requestedModel)] !== undefined)
      ? requestedModel
      : models[0];
  if (key === undefined) return undefined;
  const recorded =
    (thinking
      ? fixture.responses[thinkingVariantKey(key)]
      : undefined) ?? fixture.responses[key];
  if (recorded === undefined) return undefined;
  const cloned = structuredClone(recorded.body);
  if (!isRecord(cloned)) {
    throw new Error(`fixture ${fixture.key} carries a non-object body`);
  }
  const body = cloned;
  let mismatch: string | undefined;
  switch (fixture.wire) {
    case "chat": {
      const tokens = {
        input_tokens: computedTokens(requestChars),
        output_tokens: computedTokens(JSON.stringify(body.message).length),
      };
      body.id = `chat_mock_${uniqueSuffix()}`;
      body.usage = { tokens, billed_units: { ...tokens } };
      break;
    }
    case "converse": {
      const inputTokens = computedTokens(requestChars);
      const outputTokens = computedTokens(JSON.stringify(body.output).length);
      body.usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
      // The terminal stream metadata always carries a duration, even
      // when the original buffered response did not retain its timing.
      body.metrics ??= { latencyMs: 0 };
      break;
    }
    case "responses":
      templateResponsesBody(body, requestedModel, requestChars);
      if (fixture.provider === "openai") {
        mismatch = encryptedReasoningMismatch(body);
      }
      break;
    case "chat-completions":
      templateChatBody(body, requestedModel, requestChars);
      break;
    case "messages":
      templateMessagesBody(body, requestedModel, requestChars);
      break;
    case "generate-content":
      templateGenerateContentBody(body, requestedModel, requestChars);
      break;
    default:
      throw new Error(`no serve templating for wire ${fixture.wire}`);
  }
  if (requestBody !== undefined) {
    retarget?.(fixture, body, requestBody);
  }
  return {
    body,
    status: recorded.status,
    ...(key === requestedModel ? {} : { fallbackFrom: key }),
    ...(mismatch === undefined ? {} : { mismatch }),
  };
}

export { computedTokens, requestsThinking, rewriteToolCall, serveFixture };
export type { ServeFixtureOptions };
