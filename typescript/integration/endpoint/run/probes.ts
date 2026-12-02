import assert from "node:assert/strict";

import { PROTOCOLS } from "../matrix/dimensions.ts";
import type {
  ProbeTarget,
  ProbeResponse,
  JsonRecord,
  PreflightCheck,
} from "./types.ts";

const PUBLIC_PROTOCOLS = PROTOCOLS;

const CAPTURED_HEADER_PROFILES = Object.freeze({
  "chat-completions": Object.freeze({ "user-agent": "OpenAI/JS 5.20.1" }),
  messages: Object.freeze({
    "anthropic-version": "2023-06-01",
    "user-agent": "Anthropic/JS endpoint-integration",
  }),
  responses: Object.freeze({ "user-agent": "OpenAI/JS 5.20.1" }),
});

const RESPONSE_HEADER_NAMES = Object.freeze([
  "cf-ray",
  "content-type",
  "retry-after",
  "www-authenticate",
  "x-tokedex-auth-cache",
  "x-tokedex-catalogue-version",
  "x-tokedex-deployment",
  "x-tokedex-fidelity-policy",
  "x-tokedex-fidelity-v1",
  "x-tokedex-model",
  "x-tokedex-provider",
  "x-tokedex-strategy",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function endpointRequestHeaders(
  target: Pick<ProbeTarget, "protocol">,
  apiKey: string,
): Record<string, string> {
  return target.protocol === "messages"
    ? {
        "anthropic-version": "2023-06-01",
        "x-api-key": apiKey,
      }
    : { authorization: `Bearer ${apiKey}` };
}

function selectedHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries(
    RESPONSE_HEADER_NAMES.flatMap((name) => {
      const value = headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
}

/** How much of a probe's body the run's artifacts keep. */
const STORED_BODY_CHARACTERS = 32_000;

/** A probe's answer, its payload parsed from the whole body. */
async function captureRequest(
  url: string | URL,
  init: RequestInit = {},
): Promise<ProbeResponse> {
  const response = await fetch(url, init);
  const body = await response.text();
  let payload: JsonRecord | undefined;
  try {
    const parsed = JSON.parse(body);
    payload =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? parsed
        : undefined;
  } catch {
    payload = undefined;
  }
  return {
    headers: selectedHeaders(response.headers),
    payload,
    responseText: body.slice(0, STORED_BODY_CHARACTERS),
    status: response.status,
  };
}

function assertJsonContent(response: ProbeResponse, label: string) {
  assert.match(
    response.headers["content-type"] ?? "",
    /^application\/json\b/iu,
    `${label} did not return JSON`,
  );
  assert.ok(
    response.payload !== undefined,
    `${label} returned a non-JSON response: ${response.responseText.slice(0, 500)}`,
  );
}

function recordCheck(
  checks: PreflightCheck[],
  errors: string[],
  name: string,
  assertion: () => void,
) {
  try {
    assertion();
    checks.push({ name, ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    checks.push({ name, ok: false, error: message });
    errors.push(`${name}: ${message}`);
  }
}

function invalidBody(protocol: string, model: string) {
  if (protocol === "responses") return { input: 42, model };
  if (protocol === "chat-completions") {
    return { max_completion_tokens: 1, messages: "invalid", model };
  }
  return { max_tokens: 1, messages: "invalid", model };
}

function errorCode(response: ProbeResponse) {
  const error = response.payload?.error;
  return isRecord(error) ? error.code : undefined;
}

export {
  CAPTURED_HEADER_PROFILES,
  PUBLIC_PROTOCOLS,
  RESPONSE_HEADER_NAMES,
  STORED_BODY_CHARACTERS,
  assertJsonContent,
  captureRequest,
  endpointRequestHeaders,
  errorCode,
  invalidBody,
  recordCheck,
  selectedHeaders,
};
