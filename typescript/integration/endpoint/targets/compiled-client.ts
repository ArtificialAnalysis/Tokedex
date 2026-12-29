import { replayNow } from "./replay-clock.ts";
import { CompiledProviderConfigurationSchema } from "@tokedex/provider-configuration";
import assert from "node:assert/strict";
export type WireRecord = Record<string, unknown>;
export type NativeObservation = DriverObservation;
export type BoundRoute = ReturnType<typeof bindCompiledClientRoute>;
export type CompiledTargetOptions = {
  commitSha?: string;
  routeId?: string;
  client?: string;
  fixtureDiffPath?: string;
  fixtureDiffSha256?: string;
  fixtureImagePath?: string;
  port?: number;
};
export type HttpDelivery = {
  request: Request;
  deliver: (response: Response, signal: AbortSignal) => Promise<void>;
};
export type Control = {
  submit: (delivery: HttpDelivery) => Promise<unknown>;
  finishTurn: (turn: number, validate: () => unknown) => Promise<unknown>;
  stop: () => Promise<void>;
  completed?: boolean;
};
export type ControlContext = {
  signal: AbortSignal;
  route: BoundRoute;
  compiled: CompiledProviderConfiguration;
  createGatewayHandler: (
    fetchImpl: typeof fetch,
  ) => (request: Request) => Response | Promise<Response>;
  observeNativeRequest?: (request: Request) => Promise<void>;
  wrapNativeResponse?: (response: Response) => Response;
};
export type ControlledOptions = CompiledTargetOptions & {
  client: string;
  routeId: string;
  createControl: (context: ControlContext) => Control;
  validateClientTurn?: (facts: ClientTurn) => unknown;
  nativeObservations?: NativeObservation[];
  reviewProfile?: string;
  fixtureImage?: ImageFact;
};
function wireRecord(value: unknown): WireRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("compiled client fixture expected a wire object");
  }
  return value as WireRecord;
}

function wireRecords(value: unknown): WireRecord[] {
  if (!Array.isArray(value)) {
    throw new TypeError("compiled client fixture expected a wire object array");
  }
  return value.map(wireRecord);
}

// Observation helpers also inspect partial cache-only requests. Absence is
// permitted there, but a present malformed collection must remain visible.
function optionalWireRecords(value: unknown): WireRecord[] {
  return value === undefined ? [] : wireRecords(value);
}

// Native request content can be plain text or structured blocks. Plain text
// carries no structural tool witness; other non-array values are malformed.
function contentRecords(value: unknown): WireRecord[] {
  return typeof value === "string" ? [] : wireRecords(value);
}

import { computeMasterKeyVerifier, mintVirtualKey } from "@tokedex/gateway";
import { startCompiledNodeGateway } from "@tokedex/gateway/compiled/node";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gunzipSync, inflateSync, zstdDecompressSync } from "node:zlib";

import { bindCompiledClientRoute } from "./compiled-client-routes.ts";
import {
  createCompiledGatewayApp,
  createCompiledGatewayDepsFromStore,
  createInstalledCompiledGatewayAuthority,
} from "./compiled-gateway.ts";
import { createProjectedNativeReply } from "./compiled-client-native-replies.ts";
import {
  projectedNativeFacts,
  projectedReadHasResult,
  closedProjectedObservation,
} from "./compiled-client-native-observations.ts";
import { CLIENT_REVIEW_FAILURE_CODES } from "../clients/compiled-client-review-report.ts";
import {
  CODE_MODE_EXEC,
  CODE_MODE_NAMESPACE,
  codeModeExecCall,
  codeModeExecDeclared,
  codeModeExecInput,
} from "../clients/codex-code-mode.ts";
import { synthesizeStream } from "@tokedex/llm-replay";
import type {
  DriverObservation,
  ClientTurn,
} from "../clients/compiled-client-driver.ts";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";
import type { ImageFact } from "../clients/compiled-client-review-witness.ts";
import type { ReadableStream } from "node:stream/web";

const VERIFIER_ROOT_ENV = "TOKEDEX_VERIFIER_ROOT";
const SYNTHETIC_VERIFIER_ROOT =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const COMPILED_CLIENT_MODELS = Object.freeze([
  "anthropic/claude-sonnet-5",
  "openai/gpt-5.6-luna",
]);
const NATIVE_TARGETS: Record<string, string> = Object.freeze({
  "https://api.anthropic.com/v1/messages": "anthropic.messages",
  "https://api.openai.com/v1/responses": "openai.responses",
  "https://api.openai.com/v1/chat/completions": "openai.chat-completions",
});
const ANTHROPIC_DIFF_TOOL_ID = "toolu_compiled_fixture_diff";
const ANTHROPIC_TOOL_ID = "toolu_compiled_fixture_image";
const RESPONSES_EXEC_TOOL_ID = "call_fixture_exec";
const RESPONSES_EXEC_ITEM_ID = "ctc_fixture_exec";
const ANTHROPIC_INITIAL_USER_MARKER =
  "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files.";
const SYNTHETIC_TERMINAL_TEXT = Object.freeze([
  "Synthetic compiled review turn 1 complete.",
  "Synthetic compiled review turn 2 complete.",
  "Synthetic compiled review turn 3 complete.",
]);

function response(body: unknown) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status: 200,
  });
}

function sse(events: unknown[]) {
  return new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  );
}

function anthropicSse(text: string | undefined) {
  return new Response(
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_synthetic_compiled_client","type":"message","role":"assistant","model":"claude-sonnet-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`,
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(""),
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  );
}

function imageFromBase64(mime: unknown, data: unknown) {
  if (
    (mime !== "image/png" && mime !== "image/jpeg") ||
    typeof data !== "string" ||
    !/^[A-Za-z0-9+/=]+$/u.test(data)
  ) {
    return undefined;
  }
  const bytes = Buffer.from(data, "base64");
  return Object.freeze({
    bytes: bytes.byteLength,
    mime,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
}

function cacheDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function closedAnthropicCache(body: WireRecord) {
  const entries: string[] = [];
  const collect = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => collect(entry, `${path}[${index}]`));
      return;
    }
    if (value === null || typeof value !== "object") return;
    const record = wireRecord(value);
    if (record.cache_control !== undefined) {
      const cache = wireRecord(record.cache_control);
      entries.push(
        `${path}:${cache?.type ?? "invalid"}:${cache?.ttl ?? "default"}`,
      );
    }
    for (const [key, nested] of Object.entries(value)) {
      if (key !== "cache_control") collect(nested, `${path}.${key}`);
    }
  };
  collect(body.system, "system");
  collect(body.tools, "tools");
  collect(body.messages, "messages");
  return entries.length === 0 ? undefined : Object.freeze(entries);
}

function closedAnthropicObservation(
  body: WireRecord,
  fixtureImagePath?: string,
) {
  const toolCallIds = [];
  const toolResultIds = [];
  let image;
  let imageFromLinkedToolResult = false;
  let matchingToolArguments = false;
  let matchingToolResult = false;
  let priorUserMarker = false;
  for (const message of optionalWireRecords(body.messages)) {
    if (message?.role === "user") {
      const content = Array.isArray(message.content)
        ? wireRecords(message.content)
        : [{ text: message.content, type: "text" }];
      priorUserMarker ||= content.some(
        (part) =>
          part?.type === "text" &&
          typeof part.text === "string" &&
          part.text.includes(ANTHROPIC_INITIAL_USER_MARKER),
      );
    }
    if (typeof message.content === "string") continue;
    for (const part of wireRecords(message.content)) {
      const resultContent =
        part.type === "tool_result" && part.content !== undefined
          ? contentRecords(part.content)
          : undefined;
      if (part?.type === "tool_use" && typeof part.id === "string") {
        const toolInput = wireRecord(part.input);
        toolCallIds.push(part.id);
        if (
          part.id === ANTHROPIC_TOOL_ID &&
          part.name === "Read" &&
          Object.keys(toolInput).length === 1 &&
          toolInput.file_path === fixtureImagePath
        )
          matchingToolArguments = true;
      }
      if (
        part?.type === "image" &&
        wireRecord(part.source).type === "base64" &&
        image === undefined
      ) {
        image = imageFromBase64(
          wireRecord(part.source).media_type,
          wireRecord(part.source).data,
        );
      }
      if (
        part?.type === "tool_result" &&
        typeof part.tool_use_id === "string"
      ) {
        toolResultIds.push(part.tool_use_id);
        if (
          part.tool_use_id === ANTHROPIC_TOOL_ID &&
          resultContent !== undefined &&
          resultContent.some(
            (content) =>
              content?.type === "text" &&
              typeof content.text === "string" &&
              content.text.length > 0,
          )
        )
          matchingToolResult = true;
      }
      if (part?.type !== "tool_result") continue;
      const nestedImage =
        resultContent !== undefined
          ? resultContent
              .filter(
                (content) =>
                  content?.type === "image" &&
                  wireRecord(content.source).type === "base64",
              )
              .map((content) =>
                imageFromBase64(
                  wireRecord(content.source).media_type,
                  wireRecord(content.source).data,
                ),
              )
              .find((candidate) => candidate !== undefined)
          : undefined;
      if (part.tool_use_id === ANTHROPIC_TOOL_ID && nestedImage !== undefined) {
        matchingToolResult = true;
        image = nestedImage;
        imageFromLinkedToolResult = true;
      }
    }
  }
  return {
    cache: closedAnthropicCache(body),
    continuation:
      toolCallIds.includes(ANTHROPIC_TOOL_ID) &&
      toolResultIds.includes(ANTHROPIC_TOOL_ID) &&
      matchingToolArguments &&
      matchingToolResult &&
      priorUserMarker,
    image,
    imageFromLinkedToolResult,
    toolCallIds,
    toolResultIds,
  };
}

function closedResponsesObservation(
  body: WireRecord,
  expectedPreviousResponseId?: string,
) {
  const toolCallIds = [];
  const toolResultIds = [];
  let image;
  const input = body.input === undefined ? [] : contentRecords(body.input);
  for (const item of input) {
    if (
      (item?.type === "function_call" || item?.type === "custom_tool_call") &&
      typeof item.call_id === "string"
    ) {
      toolCallIds.push(item.call_id);
    }
    if (
      (item?.type === "function_call_output" ||
        item?.type === "custom_tool_call_output") &&
      typeof item.call_id === "string"
    ) {
      toolResultIds.push(item.call_id);
    }
    const content =
      item.content === undefined ? [item] : contentRecords(item.content);
    for (const part of content) {
      if (part?.type !== "input_image" || image !== undefined) continue;
      const dataUrl =
        /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/u.exec(
          String(part.image_url),
        );
      if (dataUrl !== null) image = imageFromBase64(dataUrl[1], dataUrl[2]);
    }
  }
  return {
    cache:
      typeof body.prompt_cache_key === "string" ||
      body.prompt_cache_retention !== undefined
        ? Object.freeze({
            ...(typeof body.prompt_cache_key === "string"
              ? { keySha256: cacheDigest(body.prompt_cache_key) }
              : {}),
            retention:
              body.prompt_cache_retention === undefined
                ? undefined
                : cacheDigest(body.prompt_cache_retention),
          })
        : undefined,
    continuation:
      expectedPreviousResponseId !== undefined &&
      body.previous_response_id === expectedPreviousResponseId,
    image,
    toolCallIds,
    toolResultIds,
  };
}

function closedNativeObservation(
  body: WireRecord,
  method: string,
  targetId: string,
  turn: number,
  issuedToolCallIds: string[] = [],
  fixtureImagePath: string | undefined = undefined,
  expectedPreviousResponseId: string | undefined = undefined,
  issuedResponseId: string | undefined = undefined,
  projected:
    | {
        cache?: NativeObservation["cache"];
        continuation: boolean;
        image?: NativeObservation["image"];
        imageFromLinkedToolResult?: boolean;
        toolCallIds: readonly string[];
        toolResultIds: readonly string[];
      }
    | undefined = undefined,
) {
  const observation: NonNullable<
    Parameters<typeof closedNativeObservation>[8]
  > =
    projected !== undefined
      ? projected
      : targetId === "anthropic.messages"
        ? closedAnthropicObservation(body, fixtureImagePath)
        : closedResponsesObservation(body, expectedPreviousResponseId);
  const {
    cache,
    continuation,
    image,
    imageFromLinkedToolResult,
    toolCallIds,
    toolResultIds,
  } = observation;
  return Object.freeze({
    continuation,
    ...(cache === undefined ? {} : { cache }),
    ...(issuedResponseId === undefined ? {} : { issuedResponseId }),
    ...(image === undefined ? {} : { image }),
    ...(imageFromLinkedToolResult === true
      ? { imageFromLinkedToolResult: true }
      : {}),
    method,
    model: typeof body.model === "string" ? body.model : undefined,
    stream: body.stream === true,
    targetId,
    toolCallIds: Object.freeze([...toolCallIds, ...issuedToolCallIds]),
    toolResultIds: Object.freeze(toolResultIds),
    turn,
  });
}

function anthropicToolResponse(
  path: string | undefined,
  stream: boolean,
  toolId: string | undefined,
) {
  const tool = {
    id: toolId,
    input: { file_path: path },
    name: "Read",
    type: "tool_use",
  };
  if (!stream) {
    return response({
      content: [tool],
      id: "msg_synthetic_compiled_client",
      model: "claude-sonnet-5",
      role: "assistant",
      stop_reason: "tool_use",
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }
  return new Response(
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_synthetic_compiled_client","type":"message","role":"assistant","model":"claude-sonnet-5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { id: toolId, input: {}, name: "Read", type: "tool_use" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ file_path: path }) } })}\n\n`,
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(""),
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  );
}

function responsesCustomToolResponse(
  path: string | undefined,
  stream: boolean,
  responseId: string | undefined,
) {
  const call = codeModeExecCall({
    callId: RESPONSES_EXEC_TOOL_ID,
    id: RESPONSES_EXEC_ITEM_ID,
    command: `cat ${String(path)}`,
  });
  const body = {
    created_at: 1,
    id: responseId,
    model: "gpt-5.6-luna",
    object: "response",
    output: [call],
    parallel_tool_calls: true,
    status: "completed",
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  if (!stream) return response(body);
  return new Response(synthesizeStream("responses", body), {
    headers: { "content-type": "text/event-stream" },
    status: 200,
  });
}

function normalizedReadDigest(value: unknown) {
  if (typeof value !== "string") return undefined;
  const numbered = value.split("\n");
  const reconstructed = numbered.every((line, index) =>
    line.startsWith(`${String(index + 1)}\t`),
  )
    ? numbered.map((line) => line.slice(line.indexOf("\t") + 1)).join("\n")
    : value;
  const start = reconstructed.indexOf("--- a/boundary-check.ts");
  if (start < 0) return undefined;
  return createHash("sha256")
    .update(reconstructed.slice(start).replace(/\r/g, ""))
    .digest("hex");
}

function toolResultDigest(content: unknown) {
  if (typeof content === "string") return normalizedReadDigest(content);
  if (!Array.isArray(content)) return undefined;
  return normalizedReadDigest(
    content
      .filter(
        (item) =>
          (item?.type === "text" || item?.type === "input_text") &&
          typeof item.text === "string",
      )
      .map((item) => item.text)
      .join("\n"),
  );
}

function responsesToolIsDeclared(body: WireRecord, toolName: string) {
  return optionalWireRecords(body.tools).some(
    (tool) => tool?.type === "function" && tool.name === toolName,
  );
}

function responsesExecHasResult(
  body: WireRecord,
  path: string,
  expectedDigest: string | undefined = undefined,
) {
  if (!codeModeExecDeclared(body) || !Array.isArray(body.input)) return false;
  const calls = wireRecords(body.input).filter(
    (item) =>
      item?.type === "custom_tool_call" &&
      item.id === RESPONSES_EXEC_ITEM_ID &&
      item.call_id === RESPONSES_EXEC_TOOL_ID &&
      item.namespace === CODE_MODE_NAMESPACE &&
      item.name === CODE_MODE_EXEC &&
      item.status === "completed" &&
      item.input === codeModeExecInput(`cat ${path}`),
  );
  const results = wireRecords(body.input).filter(
    (item) =>
      item?.type === "custom_tool_call_output" &&
      item.call_id === RESPONSES_EXEC_TOOL_ID &&
      Array.isArray(item.output) &&
      item.output.length === 3 &&
      wireRecords(item.output).every(
        (part) => part?.type === "input_text" && typeof part.text === "string",
      ),
  );
  const [call] = calls;
  const [result] = results;
  return (
    calls.length === 1 &&
    results.length === 1 &&
    call !== undefined &&
    result !== undefined &&
    wireRecords(body.input).indexOf(call) <
      wireRecords(body.input).indexOf(result) &&
    (expectedDigest === undefined ||
      toolResultDigest(result.output) === expectedDigest)
  );
}

function hasToolResult(
  body: WireRecord,
  targetId: string,
  path: string,
  toolId: string,
  toolName: string,
  expectedDigest: string | undefined = undefined,
) {
  return targetId === "anthropic.messages"
    ? wireRecords(body.messages).some((message) =>
        contentRecords(message.content).some(
          (part) => part?.type === "tool_result" && part.tool_use_id === toolId,
        ),
      ) &&
        wireRecords(body.messages).some((message) =>
          contentRecords(message.content).some(
            (part) =>
              part?.type === "tool_use" &&
              part.id === toolId &&
              part.name === "Read" &&
              wireRecord(part.input).file_path === path,
          ),
        ) &&
        (expectedDigest === undefined ||
          wireRecords(body.messages).some((message) =>
            contentRecords(message.content).some(
              (part) =>
                part?.type === "tool_result" &&
                part.tool_use_id === toolId &&
                toolResultDigest(part.content) === expectedDigest,
            ),
          ))
    : toolName === CODE_MODE_EXEC
      ? responsesExecHasResult(body, path, expectedDigest)
      : responsesToolIsDeclared(body, toolName) &&
        Array.isArray(body.input) &&
        wireRecords(body.input).some(
          (item) =>
            item?.type === "function_call_output" && item.call_id === toolId,
        ) &&
        body.input?.some((item) => {
          if (
            item?.type !== "function_call" ||
            item.call_id !== toolId ||
            item.name !== toolName
          )
            return false;
          try {
            const arguments_ = JSON.parse(item.arguments);
            return toolName === "shell"
              ? arguments_.command === `cat ${path}`
              : arguments_.path === path;
          } catch {
            return false;
          }
        }) &&
        (expectedDigest === undefined ||
          body.input?.some(
            (item) =>
              item?.type === "function_call_output" &&
              item.call_id === toolId &&
              toolResultDigest(item.output) === expectedDigest,
          ));
}

function syntheticNativeResponse(
  url: string,
  body: WireRecord,
  issueTool: boolean | undefined,
  toolPath: string | undefined,
  toolId: string | undefined,
  responseId: string | undefined,
  terminalText: string | undefined,
) {
  if (url === "https://api.anthropic.com/v1/messages") {
    if (issueTool)
      return anthropicToolResponse(toolPath, body.stream === true, toolId);
    if (body.stream === true) return anthropicSse(terminalText);
    return response({
      content: [{ text: terminalText ?? "", type: "text" }],
      id: "msg_synthetic_compiled_client",
      model: "claude-sonnet-5",
      role: "assistant",
      stop_reason: "end_turn",
      stop_sequence: null,
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  }
  if (url === "https://api.openai.com/v1/responses") {
    if (issueTool) {
      throw new Error(
        "compiled client fixture rejected an unreviewed Responses tool",
      );
    }
    if (body.stream === true) {
      const message = {
        content: [
          {
            annotations: [],
            text: terminalText ?? "",
            type: "output_text",
          },
        ],
        id: "msg_synthetic_compiled_client",
        role: "assistant",
        status: "completed",
        type: "message",
      };
      const completed = {
        created_at: 1,
        id: responseId,
        model: "gpt-5.6-luna",
        object: "response",
        output: [message],
        parallel_tool_calls: true,
        status: "completed",
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      };
      return sse([
        {
          response: {
            created_at: 1,
            id: responseId,
            model: "gpt-5.6-luna",
            object: "response",
            output: [],
            status: "in_progress",
          },
          sequence_number: 0,
          type: "response.created",
        },
        {
          item: { ...message, content: [], status: "in_progress" },
          output_index: 0,
          sequence_number: 1,
          type: "response.output_item.added",
        },
        {
          content_index: 0,
          item_id: message.id,
          output_index: 0,
          part: { annotations: [], text: "", type: "output_text" },
          sequence_number: 2,
          type: "response.content_part.added",
        },
        {
          content_index: 0,
          delta: terminalText,
          item_id: message.id,
          logprobs: [],
          output_index: 0,
          sequence_number: 3,
          type: "response.output_text.delta",
        },
        {
          content_index: 0,
          item_id: message.id,
          logprobs: [],
          output_index: 0,
          sequence_number: 4,
          text: terminalText ?? "",
          type: "response.output_text.done",
        },
        {
          content_index: 0,
          item_id: message.id,
          output_index: 0,
          part: message.content[0],
          sequence_number: 5,
          type: "response.content_part.done",
        },
        {
          item: message,
          output_index: 0,
          sequence_number: 6,
          type: "response.output_item.done",
        },
        {
          response: completed,
          sequence_number: 7,
          type: "response.completed",
        },
      ]);
    }
    return response({
      created_at: 1,
      id: responseId,
      model: "gpt-5.6-luna",
      object: "response",
      output: [
        {
          content: [
            {
              annotations: [],
              text: terminalText ?? "",
              type: "output_text",
            },
          ],
          id: "msg_synthetic_compiled_client",
          role: "assistant",
          status: "completed",
          type: "message",
        },
      ],
      parallel_tool_calls: true,
      status: "completed",
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    });
  }
  throw new Error(
    "compiled client fixture rejected an unreviewed native target",
  );
}

const PROXY_MAX_BODY_BYTES = 2_000_000;

function decodeProxyRequest(bytes: Buffer, encoding: string | undefined) {
  if (encoding === undefined || encoding === "identity") return bytes;
  if (encoding === "gzip")
    return gunzipSync(bytes, { maxOutputLength: PROXY_MAX_BODY_BYTES });
  if (encoding === "deflate")
    return inflateSync(bytes, { maxOutputLength: PROXY_MAX_BODY_BYTES });
  if (encoding === "zstd")
    return zstdDecompressSync(bytes, { maxOutputLength: PROXY_MAX_BODY_BYTES });
  throw new Error("compiled client fixture rejected content encoding");
}

/** Harness-only observer proxy. It decodes only to validate ingress, then
 * forwards the original body and content encoding to the injected gateway. */
async function startCompiledClientObserverProxy({
  fetchImpl = fetch,
  gatewayUrl,
  observations,
  route,
  dispatchRequest,
  stopDispatch,
  port = 0,
}: {
  fetchImpl?: typeof fetch;
  gatewayUrl?: string;
  observations?: NativeObservation[];
  route?: BoundRoute | undefined;
  dispatchRequest?: (delivery: HttpDelivery) => Promise<unknown>;
  stopDispatch?: () => unknown;
  port?: number;
} = {}) {
  if (typeof gatewayUrl !== "string" || !gatewayUrl.startsWith("http"))
    throw new Error("compiled client fixture proxy requires a gateway URL");
  if (!Array.isArray(observations))
    throw new Error("compiled client fixture proxy requires observations");
  if (
    (dispatchRequest !== undefined || stopDispatch !== undefined) &&
    (typeof dispatchRequest !== "function" ||
      typeof stopDispatch !== "function")
  )
    throw new Error(
      "controlled client HTTP requires dispatch and stop together",
    );
  let activeInference: object | undefined;
  const controllers = new Set<AbortController>();
  const proxy = createServer(
    (request, response_) =>
      void (async () => {
        // Claude probes this exact non-inference endpoint before its first request.
        // Mirror the compiled gateway's bodyless 200 without allocating controller
        // state, reading a body, or touching credentials.
        if (request.method === "HEAD" && request.url === "/api/hello") {
          response_.writeHead(200);
          response_.end();
          return;
        }
        if (activeInference !== undefined) {
          stopDispatch?.();
          response_.writeHead(429, { "content-type": "application/json" });
          response_.end(
            '{"error":{"message":"synthetic fixture rejects concurrent inference"}}',
          );
          return;
        }
        const inference = Object.freeze({});
        activeInference = inference;
        const releaseInference = () => {
          if (activeInference === inference) activeInference = undefined;
        };
        const controller = new AbortController();
        controllers.add(controller);
        request.once("aborted", () => controller.abort());
        response_.once("close", () => {
          if (!response_.writableFinished) controller.abort();
        });
        try {
          const chunks = [];
          let size = 0;
          for await (const chunk of request) {
            size += chunk.byteLength;
            if (size > PROXY_MAX_BODY_BYTES)
              throw new Error("compiled client fixture request exceeds bound");
            chunks.push(chunk);
          }
          const bytes = Buffer.concat(chunks);
          const encoding = request.headers["content-encoding"];
          if (typeof encoding !== "undefined" && typeof encoding !== "string")
            throw new Error(
              "compiled client fixture rejected content encoding",
            );
          const body = wireRecord(
            JSON.parse(decodeProxyRequest(bytes, encoding).toString("utf8")),
          );
          const pathname = new URL(request.url ?? "/", "http://fixture.invalid")
            .pathname;
          if (
            route !== undefined &&
            (request.method !== "POST" ||
              pathname !== route.path ||
              body.model !== route.publicModelId)
          ) {
            throw new Error("compiled client ingress differs from bound route");
          }
          const ingressCache =
            pathname === "/v1/messages"
              ? closedAnthropicCache(body)
              : closedResponsesObservation(body).cache;
          const before = observations.length;
          const assertSuccessfulObservation = () => {
            if (
              observations.length !== before + 1 ||
              (route !== undefined &&
                observations.at(-1)?.targetId !== route.providerDialectId) ||
              ((route === undefined ||
                route.clientDialectId === route.providerDialectId) &&
                JSON.stringify(observations.at(-1)?.cache) !==
                  JSON.stringify(ingressCache)) ||
              (route !== undefined &&
                route.clientDialectId !== route.providerDialectId &&
                (ingressCache !== undefined ||
                  observations.at(-1)?.cache !== undefined))
            ) {
              throw new Error(
                "compiled client fixture cache carrier changed before native transport",
              );
            }
          };
          const headers = Object.fromEntries(
            Object.entries(request.headers).flatMap(([name, value]) =>
              typeof value === "string" ? [[name, value]] : [],
            ),
          );
          if (typeof request.method !== "string")
            throw new Error(
              "compiled client fixture request lacks HTTP method",
            );
          if (dispatchRequest !== undefined) {
            let delivered = false;
            await dispatchRequest({
              request: new Request(`${gatewayUrl}${request.url}`, {
                body: bytes,
                headers,
                method: request.method,
                signal: controller.signal,
              }),
              deliver: async (upstream, signal) => {
                if (delivered || controller.signal.aborted || signal.aborted)
                  throw new Error("controlled client delivery is not active");
                if (upstream.ok) assertSuccessfulObservation();
                delivered = true;
                response_.writeHead(
                  upstream.status,
                  Object.fromEntries(upstream.headers),
                );
                await pipeline(
                  upstream.body === null
                    ? Readable.from([])
                    : Readable.fromWeb(
                        upstream.body as ReadableStream<Uint8Array>,
                      ),
                  response_,
                  { signal: AbortSignal.any([signal, controller.signal]) },
                );
                releaseInference();
              },
            });
            if (!delivered)
              throw new Error(
                "controlled client request omitted HTTP delivery",
              );
            return;
          }
          const upstream = await fetchImpl(`${gatewayUrl}${request.url}`, {
            body: bytes,
            headers,
            method: request.method,
            redirect: "error",
            signal: AbortSignal.any([
              controller.signal,
              AbortSignal.timeout(120_000),
            ]),
          });
          if (upstream.status < 400) assertSuccessfulObservation();
          else if (observations.length !== before)
            throw new Error(
              "synthetic rejection unexpectedly reached native transport",
            );
          response_.writeHead(
            upstream.status,
            Object.fromEntries(upstream.headers),
          );
          if (upstream.body === null) response_.end();
          else
            await pipeline(
              Readable.fromWeb(upstream.body as ReadableStream<Uint8Array>),
              response_,
            );
        } catch {
          stopDispatch?.();
          if (!response_.headersSent && !response_.destroyed) {
            response_.writeHead(502, { "content-type": "application/json" });
            response_.end(
              '{"error":{"message":"synthetic fixture rejected request"}}',
            );
          }
        } finally {
          controllers.delete(controller);
          releaseInference();
        }
      })(),
  );
  await new Promise((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(port, "127.0.0.1", () => {
      proxy.off("error", reject);
      resolve(undefined);
    });
  });
  const address = proxy.address();
  assert.ok(address && typeof address !== "string");
  const proxyPort = address.port;
  return Object.freeze({
    baseUrl: `http://127.0.0.1:${proxyPort}`,
    stop: async () => {
      controllers.forEach((controller) => controller.abort());
      proxy.closeAllConnections();
      await new Promise((resolve, reject) =>
        proxy.close((error) =>
          error == null ? resolve(undefined) : reject(error),
        ),
      );
    },
  });
}

/**
 * Start the sealed compiled Node gateway used by the bounded coding-client
 * fixture.  Its injected transport is the only provider egress capability;
 * it records a closed, payload-free native observation and fails closed for
 * every other URL.
 */
async function startCompiledClientTarget({
  commitSha,
  routeId,
  client,
  fixtureDiffPath = undefined,
  fixtureDiffSha256 = undefined,
  fixtureImagePath = undefined,
  port = 0,
}: CompiledTargetOptions = {}) {
  if (commitSha !== undefined && !/^[0-9a-f]{40}$/u.test(commitSha)) {
    throw new Error(
      "compiled client fixture requires a full source commit SHA",
    );
  }
  const baseEnv = Object.freeze({
    [VERIFIER_ROOT_ENV]: SYNTHETIC_VERIFIER_ROOT,
    ANTHROPIC_API_KEY: "synthetic-anthropic-key",
    OPENAI_API_KEY: "synthetic-openai-key",
    GEMINI_API_KEY: "synthetic-google-key",
  });
  const authority = createInstalledCompiledGatewayAuthority();
  const compiled = CompiledProviderConfigurationSchema.parse(
    authority.authority.input,
  );
  if (
    routeId !== undefined &&
    (client === undefined || commitSha === undefined)
  )
    throw new Error("compiled route requires client and source commit");
  const route =
    routeId === undefined
      ? undefined
      : bindCompiledClientRoute({
          id: routeId,
          client: client ?? "",
          compiled,
          sourceCommit: commitSha ?? "",
        });
  const virtual = mintVirtualKey(0, baseEnv);
  const { contentDigest, revision } = compiled;
  if (
    typeof contentDigest !== "string" ||
    typeof revision !== "string" ||
    !contentDigest.startsWith("sha256:") ||
    !revision.startsWith("sha256:")
  ) {
    throw new Error("compiled client fixture authority lacks sealed identity");
  }
  const observations: NativeObservation[] = [];
  const script: {
    lastResponsesId: string | undefined;
    responsesSequence: number;
    toolIssued: number;
    terminalTurn: number;
  } = {
    lastResponsesId: undefined,
    responsesSequence: 0,
    toolIssued: 0,
    terminalTurn: 0,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const googleBase =
      route?.providerDialectId === "google.generate-content"
        ? `https://generativelanguage.googleapis.com/v1beta/models/${route.upstreamModelId}:`
        : undefined;
    const googleStream =
      googleBase !== undefined &&
      url === `${googleBase}streamGenerateContent?alt=sse`;
    const targetId =
      NATIVE_TARGETS[url] ??
      (googleBase !== undefined &&
      (googleStream || url === `${googleBase}generateContent`)
        ? "google.generate-content"
        : undefined);
    const body = wireRecord(JSON.parse(String(init?.body)));
    if (
      route !== undefined &&
      (targetId !== route.providerDialectId ||
        (targetId !== "google.generate-content" &&
          body.model !== route.upstreamModelId))
    ) {
      throw new Error(
        "compiled client fixture dispatch differs from bound route",
      );
    }
    if (targetId === undefined) {
      throw new Error(
        "compiled client fixture rejected an unreviewed native target",
      );
    }
    const projected =
      targetId === "google.generate-content" ||
      targetId === "openai.chat-completions";
    if (projected && route === undefined)
      throw new Error("projected native transport requires bound route");
    const facts =
      projected && route !== undefined
        ? projectedNativeFacts(body, {
            providerDialectId: targetId,
            model: route.upstreamModelId,
            stream: googleStream || body.stream === true,
          })
        : undefined;
    const usesRead = targetId !== "openai.responses";
    const fixtureTools = usesRead
      ? [
          fixtureDiffPath === undefined
            ? undefined
            : {
                anthropicId: ANTHROPIC_DIFF_TOOL_ID,
                path: fixtureDiffPath,
                responsesId: undefined,
                responsesName: undefined,
              },
          fixtureImagePath === undefined
            ? undefined
            : {
                anthropicId: ANTHROPIC_TOOL_ID,
                path: fixtureImagePath,
                responsesId: undefined,
                responsesName: undefined,
              },
        ].filter((tool) => tool !== undefined)
      : fixtureDiffPath === undefined
        ? []
        : [
            {
              anthropicId: undefined,
              path: fixtureDiffPath,
              responsesId: RESPONSES_EXEC_TOOL_ID,
              responsesName: CODE_MODE_EXEC,
            },
          ];
    let tool = fixtureTools[script.toolIssued];
    let toolPath = tool?.path;
    let toolId = usesRead ? tool?.anthropicId : tool?.responsesId;
    let toolName = usesRead ? "Read" : tool?.responsesName;
    const expectedDigest =
      script.toolIssued === 0 ? fixtureDiffSha256 : undefined;
    if (
      toolPath !== undefined &&
      toolId !== undefined &&
      toolName !== undefined &&
      (facts !== undefined
        ? projectedReadHasResult(
            facts,
            toolPath,
            toolId,
            expectedDigest,
            toolResultDigest,
          )
        : hasToolResult(
            body,
            targetId,
            toolPath,
            toolId,
            toolName,
            expectedDigest,
          ))
    ) {
      script.toolIssued += 1;
      tool = fixtureTools[script.toolIssued];
      toolPath = tool?.path;
      toolId = usesRead ? tool?.anthropicId : tool?.responsesId;
      toolName = usesRead ? "Read" : tool?.responsesName;
    }
    const issueTool =
      toolPath !== undefined &&
      toolId !== undefined &&
      toolName !== undefined &&
      (facts !== undefined
        ? facts.tools.some(
            (tool) =>
              wireRecord(tool).type === "function" &&
              wireRecord(tool).name === "Read",
          )
        : targetId === "anthropic.messages" ||
          (toolName === CODE_MODE_EXEC
            ? codeModeExecDeclared(body)
            : responsesToolIsDeclared(body, toolName)));
    const terminalText = issueTool
      ? undefined
      : (SYNTHETIC_TERMINAL_TEXT[script.terminalTurn++] ??
        "Synthetic compiled review overflow.");
    const responseId =
      targetId === "openai.responses"
        ? `resp_synthetic_compiled_client_${String(++script.responsesSequence)}`
        : undefined;
    observations.push(
      closedNativeObservation(
        targetId === "google.generate-content"
          ? { ...body, model: route?.upstreamModelId, stream: googleStream }
          : body,
        init?.method ?? "GET",
        targetId,
        observations.length + 1,
        issueTool && toolId !== undefined ? [toolId] : [],
        fixtureImagePath,
        script.lastResponsesId,
        responseId,
        facts !== undefined
          ? closedProjectedObservation(facts, {
              imagePath: fixtureImagePath,
              imageToolId: ANTHROPIC_TOOL_ID,
              initialUserMarker: ANTHROPIC_INITIAL_USER_MARKER,
            })
          : undefined,
      ),
    );
    const reply =
      facts !== undefined && route !== undefined
        ? createProjectedNativeReply({
            providerDialectId: targetId,
            model: route.upstreamModelId,
            stream: googleStream || body.stream === true,
            text: terminalText ?? "",
            ...(issueTool && toolId !== undefined && toolName !== undefined
              ? {
                  tool: {
                    id: toolId,
                    name: toolName,
                    arguments: { file_path: toolPath },
                  },
                }
              : {}),
          })
        : targetId === "openai.responses" &&
            issueTool &&
            toolName === CODE_MODE_EXEC
          ? responsesCustomToolResponse(
              toolPath,
              body.stream === true,
              responseId,
            )
          : syntheticNativeResponse(
              url,
              body,
              issueTool,
              toolPath,
              toolId,
              responseId,
              terminalText,
            );
    if (responseId !== undefined) script.lastResponsesId = responseId;
    return reply;
  };
  const state = {
    config: {
      // Deliberately non-routable legacy data: compiled admission must source
      // models solely from the installed sealed authority.
      model_list: [],
      server: {
        masterKeyVerifier: computeMasterKeyVerifier("unused-master", baseEnv),
        port,
      },
      virtualKeys: [
        {
          ...virtual.entry,
          allowedModels:
            route === undefined
              ? COMPILED_CLIENT_MODELS
              : [route.publicModelId],
        },
      ],
    },
  };
  const started = await startCompiledNodeGateway(
    createCompiledGatewayDepsFromStore({
      now: replayNow,
      authority: authority.authority,
      installed: authority.authority,
      baseEnv,
      fetchImpl,
      logger: () => undefined,
      state,
    }),
    { hostname: "127.0.0.1", port },
  );
  const proxy = await startCompiledClientObserverProxy({
    fetchImpl: fetch,
    gatewayUrl: `http://127.0.0.1:${started.port}`,
    observations,
    route,
  });
  return Object.freeze({
    baseUrl: proxy.baseUrl,
    ...(route === undefined ? {} : { route }),
    bearer: virtual.token,
    compiledAuthority: Object.freeze({ contentDigest, revision }),
    expectedReleaseEnvironment: "local",
    kind: "compiled-client",
    nativeObservations: observations,
    providerMode: "synthetic-native-transport",
    sourceCommit: commitSha,
    stop: async () => {
      try {
        await proxy.stop();
      } finally {
        await started.close();
      }
    },
  });
}

/** Existing gateway/observer composition for controller-owned client requests.
 * Real provider credentials belong exclusively to the controller's rawFetch;
 * this gateway receives synthetic placeholders while constructing native wire.
 */
async function startControlledCompiledClientTarget({
  commitSha,
  routeId,
  client,
  createControl,
  validateClientTurn,
  nativeObservations,
}: ControlledOptions) {
  if (
    typeof createControl !== "function" ||
    typeof validateClientTurn !== "function" ||
    !Array.isArray(nativeObservations)
  )
    throw new Error(
      "controlled client target requires reviewed control and oracle composition",
    );
  const authority = createInstalledCompiledGatewayAuthority();
  const compiled = CompiledProviderConfigurationSchema.parse(
    authority.authority.input,
  );
  const route = bindCompiledClientRoute({
    id: routeId,
    client,
    compiled,
    sourceCommit: commitSha ?? "",
  });
  const baseEnv = Object.freeze({
    [VERIFIER_ROOT_ENV]: SYNTHETIC_VERIFIER_ROOT,
    OPENAI_API_KEY: "synthetic-openai-key",
    ANTHROPIC_API_KEY: "synthetic-anthropic-key",
    GEMINI_API_KEY: "synthetic-google-key",
  });
  const virtual = mintVirtualKey(0, baseEnv);
  const abort = new AbortController();
  let control: Control | undefined;
  let proxy:
    Awaited<ReturnType<typeof startCompiledClientObserverProxy>> | undefined;
  let clientFailureCode: string | undefined;
  try {
    control = createControl({
      signal: abort.signal,
      route,
      compiled,
      createGatewayHandler: (fetchImpl) => {
        const gateway = createCompiledGatewayApp(
          createCompiledGatewayDepsFromStore({
            now: replayNow,
            authority: authority.authority,
            installed: authority.authority,
            baseEnv,
            fetchImpl,
            logger: () => undefined,
            state: {
              config: {
                server: {
                  port: 0,
                  masterKeyVerifier: computeMasterKeyVerifier(
                    "unused-master",
                    baseEnv,
                  ),
                },
                virtualKeys: [
                  { ...virtual.entry, allowedModels: [route.publicModelId] },
                ],
              },
            },
          }),
        );
        return (request) => gateway.app.fetch(request);
      },
    });
    if (
      typeof control?.submit !== "function" ||
      typeof control?.finishTurn !== "function" ||
      typeof control?.stop !== "function"
    )
      throw new Error(
        "controlled client target lacks an attached request controller",
      );
    proxy = await startCompiledClientObserverProxy({
      gatewayUrl: "http://127.0.0.1:9",
      observations: nativeObservations,
      route,
      dispatchRequest: control.submit,
      stopDispatch: control.stop,
    });
    const activeControl = control;
    const activeProxy = proxy;
    let stopping: Promise<void> | undefined;
    return Object.freeze({
      baseUrl: proxy.baseUrl,
      bearer: virtual.token,
      route,
      compiledAuthority: Object.freeze({
        contentDigest: compiled.contentDigest,
        revision: compiled.revision,
      }),
      nativeObservations,
      sourceCommit: commitSha,
      providerMode: "controller-owned-provider-transport",
      finishClientTurn: control.finishTurn,
      validateClientTurn: (facts: ClientTurn) => {
        try {
          return validateClientTurn(facts);
        } catch (error) {
          if (
            error instanceof Error &&
            "code" in error &&
            typeof error.code === "string" &&
            CLIENT_REVIEW_FAILURE_CODES.includes(error.code)
          )
            clientFailureCode = error.code;
          throw error;
        }
      },
      get clientFailureCode() {
        return clientFailureCode;
      },
      get completed() {
        return activeControl.completed;
      },
      stop: () =>
        (stopping ??= (async () => {
          abort.abort();
          try {
            await activeControl.stop();
          } finally {
            await activeProxy.stop();
          }
        })()),
    });
  } catch (error) {
    abort.abort();
    await control?.stop?.();
    await proxy?.stop();
    throw error;
  }
}

export {
  COMPILED_CLIENT_MODELS,
  closedAnthropicObservation,
  closedAnthropicCache,
  closedResponsesObservation,
  toolResultDigest,
  startCompiledClientObserverProxy,
  startCompiledClientTarget,
  startControlledCompiledClientTarget,
};
