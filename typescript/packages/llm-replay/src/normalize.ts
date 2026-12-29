import { createHash } from "node:crypto";

import { asArray, isRecord } from "./json.js";
import type { JsonRecord } from "./json.js";

/**
 * Generation-time normalization of volatile provider fields, so regenerating
 * fixtures from a fresh record run produces an empty diff when provider
 * behavior is unchanged. Everything replaced here is either recomputed at
 * serve time (ids, usage) or semantically inert in replay (timestamps,
 * encrypted reasoning blobs).
 */

const FIXED_CREATED_AT = 1_700_000_000;
const FIXED_COMPLETED_AT = 1_700_000_001;

interface FixtureCoordinates {
  provider: string;
  wire: string;
  key: string;
  model: string;
}

function fixtureSeed({ provider, wire, key, model }: FixtureCoordinates) {
  return createHash("sha256")
    .update([provider, wire, key, model].join("|"))
    .digest("hex")
    .slice(0, 16);
}

function zeroNumbers(details: JsonRecord): void {
  for (const name of Object.keys(details)) {
    if (typeof details[name] === "number") details[name] = 0;
  }
}

// An empty signature carries no replay state. A placeholder would make it signed.
function maskOpaque(record: JsonRecord, key: string, seed: string, index: number): void {
  const value = record[key];
  if (typeof value === "string" && value.length > 0) {
    record[key] = `MOCKENC:${seed}${index}`;
  }
}

const RESPONSES_ITEM_ID_PREFIXES: Record<string, string> = Object.freeze({
  custom_tool_call: "ctc",
  function_call: "fc",
  message: "msg",
  reasoning: "rs",
});

function normalizeResponsesBody(body: JsonRecord, seed: string): JsonRecord {
  if (typeof body.id === "string") body.id = `resp_mock_${seed}`;
  if (typeof body.created_at === "number") body.created_at = FIXED_CREATED_AT;
  if (typeof body.completed_at === "number") {
    body.completed_at = FIXED_COMPLETED_AT;
  }
  // The store field echoes the request: transcript replay sends false and
  // continuation true, yet both scenarios may share fixture keys, so the
  // echo is pinned to the stateless value.
  if (typeof body.store === "boolean") body.store = false;
  // The Responses API echoes the client's cache-routing hint; agent CLIs
  // mint one per session, so the echo is volatile across record runs and
  // key-shaped enough to trip secret scanners. Replay treats it as inert.
  if (typeof body.prompt_cache_key === "string") {
    body.prompt_cache_key = "mock-prompt-cache-key";
  }
  if (isRecord(body.usage)) {
    // Output-side counts are as volatile as input-side ones: the model's
    // reasoning length differs on every record run. Zero everything; the
    // replay server computes usage from the request and the served text.
    zeroNumbers(body.usage);
    if (isRecord(body.usage.input_tokens_details)) {
      zeroNumbers(body.usage.input_tokens_details);
    }
    if (isRecord(body.usage.output_tokens_details)) {
      zeroNumbers(body.usage.output_tokens_details);
    }
  }
  for (const [index, item] of asArray(body.output).entries()) {
    if (!isRecord(item)) continue;
    const prefix =
      (typeof item.type === "string"
        ? RESPONSES_ITEM_ID_PREFIXES[item.type]
        : undefined) ?? "item";
    if (typeof item.id === "string") {
      item.id = `${prefix}_mock_${seed}_${index}`;
    }
    if (typeof item.call_id === "string") {
      item.call_id = `call_mock_${seed}_${index}`;
    }
    // The placeholder is content-independent: providers re-encrypt on every
    // exchange, so hashing the blob itself would defeat regen stability.
    // Stateless replay clients require the field to stay present.
    maskOpaque(item, "encrypted_content", seed, index);
  }
  return body;
}

function normalizeChatBody(body: JsonRecord, seed: string): JsonRecord {
  if (typeof body.id === "string") body.id = `chatcmpl_mock_${seed}`;
  if (typeof body.created === "number") body.created = FIXED_CREATED_AT;
  // Some OpenAI-compatible hosts echo their own request id beside the
  // completion id. It is minted per call, so it churns on every record run,
  // and it is an upstream trace handle that the public fixtures should not
  // carry. Replay never reads it, so a seeded placeholder keeps the field
  // present without publishing the recorded value.
  if (typeof body.request_id === "string") {
    body.request_id = `req_mock_${seed}`;
  }
  if (typeof body.system_fingerprint === "string") {
    body.system_fingerprint = `fp_mock_${seed}`;
  }
  if (isRecord(body.usage)) {
    zeroNumbers(body.usage);
    for (const details of [
      body.usage.prompt_tokens_details,
      body.usage.completion_tokens_details,
    ]) {
      if (isRecord(details)) zeroNumbers(details);
    }
  }
  for (const [index, choice] of asArray(body.choices).entries()) {
    const message =
      isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
    for (const [position, detail] of asArray(message?.reasoning_details).entries()) {
      if (!isRecord(detail)) continue;
      maskOpaque(detail, "signature", seed, position);
      if (detail.type === "reasoning.encrypted") {
        maskOpaque(detail, "data", seed, position);
      }
    }
    const calls = message?.tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const [callIndex, call] of calls.entries()) {
      if (isRecord(call) && typeof call.id === "string") {
        call.id = `call_mock_${seed}_${index}_${callIndex}`;
      }
    }
  }
  return body;
}

function normalizeMessagesBody(body: JsonRecord, seed: string): JsonRecord {
  if (typeof body.id === "string") body.id = `msg_mock_${seed}`;
  if (isRecord(body.usage)) zeroNumbers(body.usage);
  for (const [index, block] of asArray(body.content).entries()) {
    if (!isRecord(block)) continue;
    maskOpaque(block, "signature", seed, index);
    if (block.type === "redacted_thinking") {
      maskOpaque(block, "data", seed, index);
    }
  }
  return body;
}

function zeroTokenCounts(details: unknown): void {
  if (!Array.isArray(details)) return;
  for (const entry of details) {
    if (isRecord(entry) && typeof entry.tokenCount === "number") {
      entry.tokenCount = 0;
    }
  }
}

function normalizeGenerateContentBody(
  body: JsonRecord,
  seed: string,
): JsonRecord {
  if (typeof body.responseId === "string") {
    body.responseId = `resp_mock_${seed}`;
  }
  if (typeof body.createTime === "string") {
    body.createTime = "1970-01-01T00:00:00Z";
  }
  if (isRecord(body.usageMetadata)) {
    zeroNumbers(body.usageMetadata);
    zeroTokenCounts(body.usageMetadata.promptTokensDetails);
    zeroTokenCounts(body.usageMetadata.candidatesTokensDetails);
  }
  for (const [index, candidate] of asArray(body.candidates).entries()) {
    const content =
      isRecord(candidate) && isRecord(candidate.content)
        ? candidate.content
        : undefined;
    for (const part of asArray(content?.parts)) {
      if (isRecord(part)) maskOpaque(part, "thoughtSignature", seed, index);
    }
  }
  return body;
}

/**
 * Normalize one recorded response body for the fixture at
 * (provider, wire, key, model). Fails closed on wires without a normalizer:
 * an unnormalized fixture would churn on every regeneration.
 */
function normalizeFixtureBody({
  provider,
  wire,
  key,
  model,
  body,
}: FixtureCoordinates & { body: unknown }): JsonRecord {
  const cloned = structuredClone(body);
  if (!isRecord(cloned)) {
    throw new Error(`fixture body for wire ${wire} is not a JSON object`);
  }
  const seed = fixtureSeed({ key, model, provider, wire });
  switch (wire) {
    case "responses":
      return normalizeResponsesBody(cloned, seed);
    case "chat-completions":
      return normalizeChatBody(cloned, seed);
    case "messages":
      return normalizeMessagesBody(cloned, seed);
    case "generate-content":
      return normalizeGenerateContentBody(cloned, seed);
    default:
      throw new Error(`no fixture normalizer for wire ${wire}`);
  }
}

export { normalizeFixtureBody };
