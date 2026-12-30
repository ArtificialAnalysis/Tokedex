import { cohereStream, converseStream } from "./provider-streams.js";
import { asArray, isRecord } from "./json.js";
import type { JsonRecord } from "./json.js";

/**
 * Replay-side SSE synthesis: one valid provider event stream per wire, built
 * from a fixture's terminal JSON body. The only consumers are a gateway's
 * own provider parsers, whose accepted grammars these functions mirror; the
 * consuming test suite feeds synthesized streams through the real parsers to
 * pin the contract.
 */

function dataFrames(events: readonly unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

/**
 * OpenAI Responses: data-only frames, response.created through per-item
 * groups to the terminal event the body's status names (completed,
 * incomplete or failed), then the mandatory [DONE].
 */
function responsesStream(body: JsonRecord): string {
  const events: JsonRecord[] = [];
  const responseId = body.id;
  events.push({
    response: {
      ...body,
      completed_at: undefined,
      output: [],
      status: "in_progress",
      usage: null,
    },
    type: "response.created",
  });
  for (const [outputIndex, item] of asArray(body.output).entries()) {
    if (!isRecord(item)) continue;
    const common = { output_index: outputIndex, response_id: responseId };
    if (item.type === "function_call") {
      events.push(
        {
          ...common,
          item: { ...item, arguments: "", status: "in_progress" },
          type: "response.output_item.added",
        },
        {
          ...common,
          delta: item.arguments,
          item_id: item.id,
          type: "response.function_call_arguments.delta",
        },
        {
          ...common,
          arguments: item.arguments,
          item_id: item.id,
          name: item.name,
          type: "response.function_call_arguments.done",
        },
        { ...common, item, type: "response.output_item.done" },
      );
      continue;
    }
    if (item.type === "custom_tool_call") {
      events.push(
        {
          ...common,
          item: { ...item, input: "", status: "in_progress" },
          type: "response.output_item.added",
        },
        {
          ...common,
          call_id: item.call_id,
          delta: item.input,
          item_id: item.id,
          type: "response.custom_tool_call_input.delta",
        },
        {
          ...common,
          call_id: item.call_id,
          input: item.input,
          item_id: item.id,
          type: "response.custom_tool_call_input.done",
        },
        { ...common, item, type: "response.output_item.done" },
      );
      continue;
    }
    if (item.type === "message" && Array.isArray(item.content)) {
      events.push({
        ...common,
        item: { ...item, content: [], status: "in_progress" },
        type: "response.output_item.added",
      });
      for (const [contentIndex, part] of item.content.entries()) {
        if (!isRecord(part) || part.type !== "output_text") continue;
        const partCommon = {
          ...common,
          content_index: contentIndex,
          item_id: item.id,
        };
        events.push(
          {
            ...partCommon,
            part: { ...part, text: "" },
            type: "response.content_part.added",
          },
          {
            ...partCommon,
            delta: part.text ?? "",
            logprobs: [],
            type: "response.output_text.delta",
          },
          {
            ...partCommon,
            logprobs: [],
            text: part.text ?? "",
            type: "response.output_text.done",
          },
          { ...partCommon, part, type: "response.content_part.done" },
        );
      }
      events.push({ ...common, item, type: "response.output_item.done" });
      continue;
    }
    // Reasoning and anything else: added/done with the full item, no deltas.
    events.push(
      {
        ...common,
        item: { ...item, status: "in_progress" },
        type: "response.output_item.added",
      },
      { ...common, item, type: "response.output_item.done" },
    );
  }
  events.push({
    response: body,
    type:
      body.status === "incomplete"
        ? "response.incomplete"
        : body.status === "failed"
          ? "response.failed"
          : "response.completed",
  });
  return `${dataFrames(events.map((event, sequence_number) => ({ ...event, sequence_number })))}data: [DONE]\n\n`;
}

/** Anthropic Messages: event:-framed blocks ending in message_stop. */
function messagesStream(body: JsonRecord): string {
  const frames: string[] = [];
  const push = (event: JsonRecord): void => {
    frames.push(
      `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`,
    );
  };
  const usage = isRecord(body.usage) ? body.usage : undefined;
  push({
    message: {
      ...body,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: usage?.input_tokens ?? 0, output_tokens: 0 },
    },
    type: "message_start",
  });
  for (const [index, block] of asArray(body.content).entries()) {
    if (!isRecord(block)) continue;
    if (block.type === "text") {
      push({
        content_block: { text: "", type: "text" },
        index,
        type: "content_block_start",
      });
      push({
        delta: { text: block.text ?? "", type: "text_delta" },
        index,
        type: "content_block_delta",
      });
      for (const citation of asArray(block.citations)) {
        push({
          delta: { citation, type: "citations_delta" },
          index,
          type: "content_block_delta",
        });
      }
    } else if (block.type === "thinking") {
      push({
        content_block: {
          ...(typeof block.signature === "string" ? { signature: "" } : {}),
          thinking: "",
          type: "thinking",
        },
        index,
        type: "content_block_start",
      });
      if (block.thinking) {
        push({
          delta: { thinking: block.thinking, type: "thinking_delta" },
          index,
          type: "content_block_delta",
        });
      }
      if (block.signature) {
        push({
          delta: { signature: block.signature, type: "signature_delta" },
          index,
          type: "content_block_delta",
        });
      }
    } else if (isRecord(block.input)) {
      // A client's tool, or one Claude runs itself: either streams its input.
      push({
        content_block: { ...block, input: {} },
        index,
        type: "content_block_start",
      });
      push({
        delta: {
          partial_json: JSON.stringify(block.input),
          type: "input_json_delta",
        },
        index,
        type: "content_block_delta",
      });
    } else {
      push({ content_block: block, index, type: "content_block_start" });
    }
    push({ index, type: "content_block_stop" });
  }
  push({
    delta: {
      stop_reason: body.stop_reason ?? "end_turn",
      stop_sequence: body.stop_sequence ?? null,
    },
    type: "message_delta",
    usage: { output_tokens: usage?.output_tokens ?? 0 },
  });
  push({ type: "message_stop" });
  return frames.join("");
}

/**
 * OpenAI Chat Completions: data-only chunks per choice - a role opener, any
 * reasoning in one delta under the name it was recorded with, the content in
 * one delta, each tool call as a header chunk plus an arguments
 * chunk, the finish chunk, an optional trailing usage-only chunk, then the
 * mandatory [DONE].
 */
function chatStream(body: JsonRecord): string {
  const base: JsonRecord = {
    id: body.id,
    object: "chat.completion.chunk",
    created: body.created,
    model: body.model,
    ...(body.system_fingerprint !== undefined
      ? { system_fingerprint: body.system_fingerprint }
      : {}),
    ...(body.service_tier !== undefined
      ? { service_tier: body.service_tier }
      : {}),
  };
  const chunks: JsonRecord[] = [];
  const chunk = (index: number, delta: JsonRecord, finish: unknown = null) =>
    chunks.push({
      ...base,
      choices: [{ index, delta, finish_reason: finish, logprobs: null }],
      usage: null,
    });
  for (const [position, choice] of asArray(body.choices).entries()) {
    if (!isRecord(choice)) continue;
    const index = typeof choice.index === "number" ? choice.index : position;
    const message = isRecord(choice.message) ? choice.message : {};
    const calls = asArray(message.tool_calls).filter(isRecord);
    chunk(index, {
      role: typeof message.role === "string" ? message.role : "assistant",
      content: calls.length > 0 && message.content === null ? null : "",
      refusal: null,
    });
    for (const carrier of ["reasoning", "reasoning_content"] as const) {
      const reasoning = message[carrier];
      if (typeof reasoning === "string" && reasoning.length > 0)
        chunk(index, { [carrier]: reasoning });
    }
    if (
      (typeof message.content === "string" || Array.isArray(message.content)) &&
      message.content.length > 0
    ) {
      chunk(index, { content: message.content });
    }
    if (typeof message.refusal === "string" && message.refusal.length > 0) {
      chunk(index, { refusal: message.refusal });
    }
    if (Array.isArray(message.annotations) && message.annotations.length > 0) {
      chunk(index, { annotations: message.annotations });
    }
    for (const [callIndex, call] of calls.entries()) {
      const custom = isRecord(call.custom) ? call.custom : undefined;
      const fn = isRecord(call.function) ? call.function : {};
      chunk(index, {
        tool_calls: [
          {
            index: callIndex,
            id: call.id,
            type: call.type ?? "function",
            ...(custom
              ? { custom: { name: custom.name ?? "", input: "" } }
              : { function: { name: fn.name ?? "", arguments: "" } }),
          },
        ],
      });
      chunk(index, {
        tool_calls: [
          {
            index: callIndex,
            ...(custom
              ? { custom: { input: String(custom.input ?? "") } }
              : { function: { arguments: String(fn.arguments ?? "") } }),
          },
        ],
      });
    }
    chunk(
      index,
      {},
      choice.finish_reason ?? (calls.length > 0 ? "tool_calls" : "stop"),
    );
  }
  if (isRecord(body.usage)) {
    chunks.push({ ...base, choices: [], usage: body.usage });
  }
  return `${dataFrames(chunks)}data: [DONE]\n\n`;
}

/**
 * Google generateContent: data-only frames with no terminator; one frame
 * carrying the whole folded response is a valid stream.
 */
function generateContentStream(body: JsonRecord): string {
  return dataFrames([body]);
}

/** Synthesize a full SSE transcript for a served fixture body. */
function synthesizeStream(wire: string, body: JsonRecord): string {
  switch (wire) {
    case "chat":
      return cohereStream(body);
    case "converse":
      return converseStream(body);
    case "responses":
      return responsesStream(body);
    case "chat-completions":
      return chatStream(body);
    case "messages":
      return messagesStream(body);
    case "generate-content":
      return generateContentStream(body);
    default:
      throw new Error(`no stream synthesizer for wire ${wire}`);
  }
}

export { synthesizeStream };
