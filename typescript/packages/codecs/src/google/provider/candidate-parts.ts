import {
  type GoogleThoughtSignatureReplayState,
  type Termination,
  type JsonObject,
  type JsonValue,
  type OutputItem,
  createCanonicalIdGenerator,
} from '@tokedex/core/ir';
import { object, finite } from '../../shared/wire.js';
import { json } from './json-value.js';
import type { UnknownMembers } from '../../shared/unknown-members.js';
import { type GeminiServerToolPart, GEMINI_SERVER_TOOL_PARTS, serverToolMembers, serverToolPartKind, serverToolPartProblem } from '../built-in-tools.js';

export function signature(
  raw: Record<string, unknown>,
): readonly [GoogleThoughtSignatureReplayState] | undefined {
  return typeof raw["thoughtSignature"] === "string" &&
    raw["thoughtSignature"] !== ""
    ? [
        {
          type: "google.thought_signature",
          signature: raw["thoughtSignature"],
          encoding: "base64",
        },
      ]
    : undefined;
}

const GEMINI_FILTERED_FINISH_REASONS: ReadonlySet<string> = new Set([
  "SAFETY", "RECITATION", "LANGUAGE", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION",
]);

// Gemini ended the turn without a usable answer; none of these is a stop.
const GEMINI_FAILED_FINISH_REASONS: ReadonlySet<string> = new Set([
  "MALFORMED_FUNCTION_CALL", "FINISH_REASON_UNSPECIFIED", "OTHER", "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS", "MISSING_THOUGHT_SIGNATURE", "MALFORMED_RESPONSE", "ESCALATION",
  "NO_IMAGE", "IMAGE_OTHER",
]);

export function termination(native: unknown, hasCalls: boolean): Termination {
  const nativeReason = typeof native === "string" ? native : null;
  const reason =
    nativeReason === null
      ? "unknown"
      : nativeReason === "MAX_TOKENS"
        ? "length"
        : nativeReason === "STOP"
          ? hasCalls
            ? "tool_calls"
            : "stop"
          : GEMINI_FILTERED_FINISH_REASONS.has(nativeReason)
            ? "content_filter"
            : GEMINI_FAILED_FINISH_REASONS.has(nativeReason)
              ? "error"
              : "unknown";
  return { reason, ...(nativeReason !== null ? { nativeReason } : {}) };
}

export function modelStatus(raw: unknown, path: string): JsonObject | undefined {
  if (raw === undefined) return undefined;
  const status = object(raw, path);
  const read = Object.fromEntries(["modelStage", "message", "retirementTime"].flatMap((key) => (status[key] === undefined ? [] : [[key, status[key]]])));
  for (const [key, value] of Object.entries(read)) if (typeof value !== "string") throw new TypeError(`${path}.${key} must be a string`);
  return json(read, path) as JsonObject;
}

// Candidate fields are vendor response fidelity data, rather than canonical
// execution semantics. Keep the reviewed native fields in the codec-owned
// extension so a GenerateContent response can be replayed without inventing a
// broader cross-provider representation. No client is sent any other field.
const GEMINI_CANDIDATE_METADATA_FIELDS = [
  "safetyRatings", "citationMetadata", "finishMessage", "groundingMetadata", "urlContextMetadata",
  "avgLogprobs", "logprobsResult", "tokenCount",
] as const;

export function candidateMetadata(candidate: Record<string, unknown>, path: string): JsonObject {
  const metadata: Record<string, JsonValue> = {};
  for (const key of GEMINI_CANDIDATE_METADATA_FIELDS) {
    const value = candidate[key];
    if (value === undefined) continue;
    const field = `${path}.${key}`;
    if (value !== null) {
      if (key === "finishMessage") {
        if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
      } else if (key === "avgLogprobs" || key === "tokenCount") {
        if (finite(value) === undefined) throw new TypeError(`${field} must be a number`);
      } else if (key === "safetyRatings") {
        if (!Array.isArray(value)) throw new TypeError(`${field} must be an array`);
        value.forEach((rating, index) => object(rating, `${field}[${index}]`));
      } else {
        object(value, field);
      }
    }
    metadata[key] = json(value, field);
  }
  return metadata;
}

// An answer cut off at the output limit carries an opaque token that resumes
// it through a request field the gateway never sends, so no caller can use it:
// it is read and left out, not kept as candidate metadata.
export function assertContinuationToken(candidate: Record<string, unknown>): void {
  const token = candidate["continuationToken"];
  if (token !== undefined && token !== null && typeof token !== "string") throw new TypeError("Gemini candidate continuationToken must be a string");
}

export function candidateParts(candidate: Record<string, unknown>, path: string): unknown[] {
  const raw = candidate["content"];
  if (raw === undefined) return [];
  const parts = object(raw, `${path}.content`)["parts"];
  if (parts === undefined) return [];
  if (!Array.isArray(parts)) throw new TypeError(`${path}.content.parts: expected array`);
  return parts;
}

const PART_MEMBERS: ReadonlySet<string> = new Set([
  "text", "inlineData", "fileData", "functionCall", "functionResponse", ...GEMINI_SERVER_TOOL_PARTS,
  "thought", "thoughtSignature", "videoMetadata", "mediaResolution",
]);
const PAYLOAD_MEMBERS: Readonly<Record<string, ReadonlySet<string>>> = {
  // The last two say that a call's arguments have not all arrived.
  functionCall: new Set(["id", "name", "args", "partialArgs", "willContinue"]),
  inlineData: new Set(["mimeType", "data"]),
  fileData: new Set(["mimeType", "fileUri"]),
  ...Object.fromEntries(GEMINI_SERVER_TOOL_PARTS.map((kind) => [kind, new Set(serverToolMembers(kind))])),
};

/** The Part without what Gemini does not document, which `unknown` notes. A Part that held nothing else is refused as empty. */
export function documentedPart(raw: unknown, path: string, unknown: UnknownMembers): Record<string, unknown> {
  const at = "$.candidates[*].content.parts[*]";
  const part = unknown.leaveOut(object(raw, path), PART_MEMBERS, at);
  return Object.fromEntries(Object.entries(part).map(([key, value]) => {
    const known = PAYLOAD_MEMBERS[key];
    return [key, known === undefined || typeof value !== "object" || value === null || Array.isArray(value) ? value : unknown.leaveOut(value as Record<string, unknown>, known, `${at}.${key}`)];
  }));
}

export function classifyGeminiPart(part: Record<string, unknown>, path: string): "text" | "functionCall" | "inlineData" | "fileData" | GeminiServerToolPart {
  const payloads = ["text", "functionCall", "inlineData", "fileData", "functionResponse", "executableCode", "codeExecutionResult", "toolCall", "toolResponse"]
    .filter((key) => part[key] !== undefined);
  if (payloads.length !== 1 || !["text", "functionCall", "inlineData", "fileData", ...GEMINI_SERVER_TOOL_PARTS].includes(payloads[0]!)) throw new TypeError(`${path} has an unsupported or mixed Gemini payload`);
  const kind = serverToolPartKind(part);
  if (kind !== undefined) {
    const problem = serverToolPartProblem(kind, part);
    if (problem !== undefined) throw new TypeError(`${path}${problem.at}: ${problem.reason}`);
    return kind;
  }
  const payload = payloads[0]! as "text" | "functionCall" | "inlineData" | "fileData";
  const allowed = payload === "text" ? ["text", "thought", "thoughtSignature"] : payload === "functionCall" ? ["functionCall", "thoughtSignature"] : [payload];
  const sidecar = Object.keys(part).find((key) => part[key] !== undefined && !allowed.includes(key));
  if (sidecar !== undefined) throw new TypeError(`${path}.${sidecar} is not supported with ${payload}`);
  if (payload === "text" && typeof part.text !== "string") throw new TypeError(`${path}.text must be a string`);
  if (part.thought !== undefined && typeof part.thought !== "boolean") throw new TypeError(`${path}.thought must be a boolean`);
  // A signature the decoder cannot replay must not be dropped silently.
  if (part.thoughtSignature !== undefined && (typeof part.thoughtSignature !== "string" || part.thoughtSignature === ""))
    throw new TypeError(`${path}.thoughtSignature must be a non-empty string`);
  if (payload === "functionCall") assertGeminiFunctionCall(part.functionCall, `${path}.functionCall`);
  return payload;
}

export function isServerToolPart(payload: string): payload is GeminiServerToolPart {
  return (GEMINI_SERVER_TOOL_PARTS as readonly string[]).includes(payload);
}

// A built-in tool's Part has no canonical form. It is kept whole, signature
// included, as an opaque item of the assistant turn it came in, which the
// public Gemini dialect returns as it came and this encoder replays.
export function serverToolItem(
  part: Record<string, unknown>,
  nativeType: GeminiServerToolPart,
  assistantMessageId: string,
): OutputItem {
  return {
    type: "opaque",
    id: createCanonicalIdGenerator().next("item"),
    idSource: "router",
    dialect: "google.gemini",
    nativeType,
    data: json(part, `$.${nativeType}`) as JsonObject,
    assistantMessageId,
  };
}

function assertGeminiFunctionCall(raw: unknown, path: string): void {
  const call = object(raw, path);
  const unknown = Object.keys(call).find((key) => call[key] !== undefined && key !== "name" && key !== "args" && key !== "id");
  if (unknown !== undefined) throw new TypeError(`${path}.${unknown} is not supported`);
  if (typeof call["name"] !== "string" || call["name"] === "") throw new TypeError(`${path}.name must be a non-empty string`);
  if (call["id"] !== undefined && (typeof call["id"] !== "string" || call["id"] === "")) throw new TypeError(`${path}.id must be a non-empty string`);
  const args = call["args"];
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) throw new TypeError(`${path}.args must be an object`);
}

// Results answer calls by id, so one id must name one call in a turn.
export function claimCallId(callIds: Set<string>, providerId: string | undefined): void {
  if (providerId === undefined) return;
  if (callIds.has(providerId)) throw new TypeError("Gemini turn repeats a function call id");
  callIds.add(providerId);
}
