import {
  ONE_SHOT_PROMPT,
  REPLAY_FIRST_PROMPT,
  REPLAY_QUESTION,
} from "../config/markers.ts";
import { MatrixError } from "../errors.ts";
import type { MatrixCell as MatrixCellType } from "../matrix/cells.ts";

// Reasoning models spend hidden tokens from the same output budget as the
// visible answer; 512 proved small enough for gpt-5-mini to exhaust before
// emitting the echo marker at all (status incomplete, reason
// max_output_tokens). 2048 matches the Stirrup driver budget for the same
// scenarios.
const NON_AGENT_OUTPUT_TOKENS = 2048;
export type MatrixCell = Pick<
  MatrixCellType,
  "protocol" | "slug" | "reasoningToolEffort"
>;
export type ResponsePayload = Record<string, unknown> | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function arrayField(payload: ResponsePayload, field: string): unknown[] {
  const value = payload?.[field];
  return Array.isArray(value) ? value : [];
}

function textBlock(value: unknown, expectedType: string) {
  if (!isRecord(value) || value.type !== expectedType) return undefined;
  return typeof value.text === "string" ? value.text : undefined;
}
function protocolPath(protocol: string) {
  if (protocol === "responses") return "/v1/responses";
  if (protocol === "chat-completions") return "/v1/chat/completions";
  if (protocol === "messages") return "/v1/messages";
  throw new MatrixError(`unknown protocol ${protocol}`);
}

function endpointUrl(baseUrl: string, protocol: string) {
  const parsed = new URL(baseUrl);
  const path = protocolPath(protocol);
  parsed.pathname = parsed.pathname.endsWith("/v1")
    ? `${parsed.pathname}${path.slice(3)}`
    : `${parsed.pathname.replace(/\/$/u, "")}${path}`;
  return parsed.toString();
}

function textFrom(protocol: string, payload: ResponsePayload) {
  if (protocol === "responses") {
    if (typeof payload?.output_text === "string") return payload.output_text;
    return arrayField(payload, "output")
      .flatMap((item) => (isRecord(item) ? arrayField(item, "content") : []))
      .map((item) => textBlock(item, "output_text"))
      .filter((text) => text !== undefined)
      .join("\n");
  }
  if (protocol === "chat-completions") {
    const choice = arrayField(payload, "choices")[0];
    const message =
      isRecord(choice) && isRecord(choice.message) ? choice.message : undefined;
    return typeof message?.content === "string" ? message.content : "";
  }
  return arrayField(payload, "content")
    .map((item) => textBlock(item, "text"))
    .filter((text) => text !== undefined)
    .join("\n");
}

function assistantMessage(
  protocol: "chat-completions" | "messages",
  payload: ResponsePayload,
) {
  if (protocol === "chat-completions") {
    const choice = arrayField(payload, "choices")[0];
    if (isRecord(choice) && isRecord(choice.message))
      return { ...choice.message, role: "assistant" };
    return { role: "assistant", content: "" };
  }
  return { role: "assistant", content: arrayField(payload, "content") };
}

function oneShotBody(cell: MatrixCell) {
  const prompt = ONE_SHOT_PROMPT;
  if (cell.protocol === "responses")
    return {
      model: cell.slug,
      input: prompt,
      max_output_tokens: NON_AGENT_OUTPUT_TOKENS,
      store: false,
    };
  if (cell.protocol === "chat-completions")
    return {
      model: cell.slug,
      messages: [{ role: "user", content: prompt }],
      max_completion_tokens: NON_AGENT_OUTPUT_TOKENS,
    };
  return {
    model: cell.slug,
    messages: [{ role: "user", content: prompt }],
    max_tokens: NON_AGENT_OUTPUT_TOKENS,
  };
}

function firstReplayBody(cell: MatrixCell) {
  const prompt = REPLAY_FIRST_PROMPT;
  if (cell.protocol === "responses")
    return {
      model: cell.slug,
      input: prompt,
      max_output_tokens: NON_AGENT_OUTPUT_TOKENS,
      store: false,
    };
  if (cell.protocol === "chat-completions")
    return {
      model: cell.slug,
      messages: [{ role: "user", content: prompt }],
      max_completion_tokens: NON_AGENT_OUTPUT_TOKENS,
    };
  return {
    model: cell.slug,
    messages: [{ role: "user", content: prompt }],
    max_tokens: NON_AGENT_OUTPUT_TOKENS,
  };
}

function secondReplayBody(cell: MatrixCell, firstPayload: ResponsePayload) {
  const question = REPLAY_QUESTION;
  if (cell.protocol === "responses") {
    return {
      model: cell.slug,
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: REPLAY_FIRST_PROMPT,
            },
          ],
        },
        ...arrayField(firstPayload, "output"),
        { role: "user", content: [{ type: "input_text", text: question }] },
      ],
      max_output_tokens: NON_AGENT_OUTPUT_TOKENS,
      store: false,
    };
  }
  const firstUser = {
    role: "user",
    content: REPLAY_FIRST_PROMPT,
  };
  const messages = [
    firstUser,
    assistantMessage(
      cell.protocol === "chat-completions" ? "chat-completions" : "messages",
      firstPayload,
    ),
    { role: "user", content: question },
  ];
  return cell.protocol === "chat-completions"
    ? {
        model: cell.slug,
        messages,
        max_completion_tokens: NON_AGENT_OUTPUT_TOKENS,
      }
    : { model: cell.slug, messages, max_tokens: NON_AGENT_OUTPUT_TOKENS };
}

function continuationBody(cell: MatrixCell) {
  return {
    model: cell.slug,
    input: REPLAY_FIRST_PROMPT,
    max_output_tokens: NON_AGENT_OUTPUT_TOKENS,
    store: true,
  };
}

function withReasoningEffort(
  cell: MatrixCell,
  body: Record<string, unknown>,
  reasoningEffort: string | undefined,
) {
  reasoningEffort = cell.reasoningToolEffort ?? reasoningEffort;
  if (!reasoningEffort) return body;
  if (reasoningEffort === "none") {
    if (cell.protocol === "messages") {
      return { ...body, thinking: { type: "disabled" } };
    }
    return cell.protocol === "chat-completions"
      ? { ...body, reasoning_effort: "none" }
      : { ...body, reasoning: { enabled: false } };
  }
  if (cell.protocol === "messages") {
    return {
      ...body,
      thinking: { type: "adaptive" },
      output_config: { effort: reasoningEffort },
    };
  }
  return cell.protocol === "chat-completions"
    ? { ...body, reasoning_effort: reasoningEffort }
    : { ...body, reasoning: { effort: reasoningEffort } };
}

export {
  NON_AGENT_OUTPUT_TOKENS,
  continuationBody,
  endpointUrl,
  firstReplayBody,
  oneShotBody,
  protocolPath,
  secondReplayBody,
  textFrom,
  withReasoningEffort,
};
