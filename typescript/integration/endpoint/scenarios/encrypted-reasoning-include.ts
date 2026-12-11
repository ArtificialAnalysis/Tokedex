import assert from "node:assert/strict";
import type { MockProxyOptions } from "@tokedex/llm-replay";
import type { ProbeResponse } from "../run/types.ts";

export const ENCRYPTED_REASONING_INCLUDE_SCENARIO =
  "non-agent-encrypted-reasoning-include";
// OpenAI's own Responses Groups now run over its Responses API, so an
// OpenAI-compatible host's Chat-served Responses route carries the contract.
export const ENCRYPTED_REASONING_INCLUDE_MODEL = "mistralai/mistral-large-4-0";
const ENCRYPTED_REASONING_INCLUDE_PROVIDER = "mistral";
const MARKER = "SYNTHETIC_ENCRYPTED_INCLUDE_TRANSPORT";

/** Codex-shaped stateless Responses input; this is not a real Codex execution. */
export function encryptedReasoningIncludeBody(model: string) {
  return {
    model,
    instructions: "You are a coding assistant.",
    input: [{ role: "user", content: [{ type: "input_text", text: MARKER }] }],
    tools: [
      {
        type: "function",
        name: "read_file",
        description: "Read a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
        strict: true,
      },
    ],
    tool_choice: "auto",
    parallel_tool_calls: true,
    store: false,
    stream: false,
    include: ["reasoning.encrypted_content"],
  };
}

/** Scripted fetch only, never a recording or evidence of provider qualification. */
export const encryptedReasoningIncludeReply: NonNullable<
  MockProxyOptions["intercept"]
> = (request) => {
  if (!JSON.stringify(request.body).includes(MARKER)) return undefined;
  assert.equal(request.provider, ENCRYPTED_REASONING_INCLUDE_PROVIDER);
  assert.equal(request.wire, "chat-completions");
  assert.equal(request.stream, false);
  assert.equal("include" in request.body, false);
  assert.ok(Array.isArray(request.body.messages));
  assert.ok(Array.isArray(request.body.tools));
  return {
    kind: "status",
    status: 200,
    body: {
      id: "chatcmpl-synthetic-encrypted-include",
      object: "chat.completion",
      created: 1,
      model: request.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: MARKER },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    },
  };
};

export function assertEncryptedReasoningInclude(response: ProbeResponse) {
  assert.equal(response.status, 200, response.responseText);
  const report = JSON.parse(
    response.headers["x-tokedex-fidelity-v1"] ?? "null",
  );
  assert.equal(report?.fidelity, "native");
  assert.deepEqual(report?.degradations, []);
  assert.deepEqual(
    report?.issues?.map(
      (issue: { code: string; path: string; fidelity: string }) => [
        issue.code,
        issue.path,
        issue.fidelity,
      ],
    ),
    [
      [
        "provider.openai_compatible.reasoning_not_encrypted",
        "$.include",
        "native",
      ],
    ],
  );
  assert.equal(response.payload?.status, "completed");
  assert.ok(JSON.stringify(response.payload?.output).includes(MARKER));
  assert.ok(
    !JSON.stringify(response.payload?.output).includes("encrypted_content"),
  );
  return {
    native_disclosure: true,
    no_encrypted_output: true,
    mock_transport_only: true,
    provider_qualification: false,
    real_codex_execution: false,
    turns: 1,
  };
}
