import { isRecord } from "../clients/types.ts";
import { messageBlocks, searchStream } from "./search-stream.ts";

type Frame = Record<string, unknown>;
const rows = (value: unknown): Frame[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];
const field = (value: unknown, name: string) =>
  isRecord(value) ? value[name] : undefined;

// Count the provider's units before translation. A grouped tool call can
// represent several queries. Repeated IDs or grounding entries count once.
function googleUnits(frames: Frame[]) {
  const queries = new Set<string>();
  let finished = false;
  const collect = (values: unknown) => {
    if (Array.isArray(values))
      for (const q of values)
        if (typeof q === "string" && q.trim()) queries.add(q);
  };
  for (const frame of frames) {
    for (const candidate of rows(frame.candidates)) {
      if (candidate.finishReason === "STOP") finished = true;
      for (const { toolCall } of rows(field(candidate.content, "parts"))) {
        if (!isRecord(toolCall)) continue;
        if (toolCall.toolType === "GOOGLE_MAPS") return;
        if (toolCall.toolType === "GOOGLE_SEARCH_WEB") {
          const list = field(toolCall.args, "queries");
          if (
            !Array.isArray(list) ||
            !list.length ||
            list.some((q) => typeof q !== "string" || !q.trim())
          )
            return;
          collect(list);
        }
      }
      if (
        rows(field(candidate.groundingMetadata, "groundingChunks")).some(
          (chunk) => chunk.maps,
        )
      )
        return;
      collect(field(candidate.groundingMetadata, "webSearchQueries"));
    }
  }
  return finished && queries.size ? queries.size : undefined;
}

function messagesUnits(content: Frame[] | undefined, usage: unknown) {
  if (!content) return;
  const pending = new Set<string>();
  const seen = new Set<string>();
  let successes = 0;
  for (const block of content) {
    if (block.type === "server_tool_use" && block.name === "web_search") {
      if (typeof block.id !== "string" || !block.id || seen.has(block.id))
        return;
      seen.add(block.id);
      pending.add(block.id);
    }
    if (block.type !== "web_search_tool_result") continue;
    if (
      typeof block.tool_use_id !== "string" ||
      !pending.delete(block.tool_use_id)
    )
      return;
    if (Array.isArray(block.content)) successes++;
    else if (field(block.content, "type") !== "web_search_tool_result_error")
      return;
  }
  // A provider can report all attempts against its limit. Failed attempts
  // consume quota but are not chargeable.
  const requests = field(
    field(usage, "server_tool_use"),
    "web_search_requests",
  );
  if (
    requests !== undefined &&
    requests !== successes &&
    requests !== seen.size
  )
    return;
  return pending.size === 0 ? successes : undefined;
}

function reported(count: unknown, calls: number) {
  if (count === undefined) return calls || undefined;
  return typeof count === "number" &&
    Number.isSafeInteger(count) &&
    count >= calls
    ? count
    : undefined;
}

function responsesUnits(body: Frame, frames: Frame[] = []) {
  if (body.status !== "completed") return;
  const calls = new Set<string>();
  const output = rows(body.output);
  for (const event of frames) {
    if (event.type === "response.output_item.done" && isRecord(event.item))
      output.push(event.item);
    if (event.type === "response.web_search_call.completed") {
      if (typeof event.item_id !== "string" || !event.item_id) return;
      calls.add(event.item_id);
    }
  }
  for (const item of output) {
    if (item.type !== "web_search_call" || item.status !== "completed")
      continue;
    if (typeof item.id !== "string" || !item.id) return;
    calls.add(item.id);
  }
  // Some providers bundle requests, or include other hosted tools in usage.
  const count =
    field(field(body.tool_usage, "web_search"), "num_requests") ??
    field(
      field(body.usage, "server_side_tool_usage_details"),
      "web_search_calls",
    );
  return reported(count, calls.size);
}

function chatUnits(frames: Frame[]) {
  const calls = new Set<string>();
  let count: unknown;
  for (const frame of frames) {
    count =
      field(field(frame.usage, "web_search_usage"), "tool_usage") ?? count;
    for (const choice of rows(frame.choices)) {
      const message = choice.message ?? choice.delta;
      if (!isRecord(message)) continue;
      for (const step of rows(message.server_tool_calls)) {
        for (const call of rows(step.calls)) {
          if (
            call.type === "deepseek_web_search" &&
            call.status === "completed" &&
            field(call.action, "type") === "search"
          ) {
            if (typeof call.id !== "string" || !call.id) return;
            calls.add(call.id);
          }
        }
      }
      for (const annotation of rows(message.annotations)) {
        const call = annotation.tool_use;
        if (
          annotation.type === "tool_use" &&
          isRecord(call) &&
          (call.name === "web_search" || call.name === "web_fetch") &&
          call.status === "completed"
        ) {
          if (typeof call.call_id !== "string" || !call.call_id) return;
          calls.add(call.call_id);
        }
      }
    }
  }
  return reported(count, calls.size);
}

// A native Chat stream can close normally after the last choice stops.
// Usage-only chunks can follow. A server tool round can also resume, so
// neither an earlier stop nor a tool_calls finish proves the final answer.
function chatStopped(frames: Frame[]) {
  const stopped = new Map<number, boolean>();
  for (const frame of frames) {
    for (const [position, choice] of rows(frame.choices).entries()) {
      const index = choice.index ?? position;
      if (
        typeof index !== "number" ||
        !Number.isSafeInteger(index) ||
        index < 0
      )
        return false;
      stopped.set(index, choice.finish_reason === "stop");
    }
  }
  return stopped.has(0) && [...stopped.values()].every(Boolean);
}

function providerStream(text: string, eof: boolean) {
  if (eof || /\r?\n\r?\n$/u.test(text)) return searchStream(text);
  // A Responses client can leave after response.completed while the
  // optional sentinel is still arriving. Never discard arbitrary bytes.
  const tail = text.split(/\r?\n\r?\n/u).at(-1)!;
  const markers = [
    "data: [DONE]\n\n",
    "data: [DONE]\r\n\r\n",
    "data:[DONE]\n\n",
    "data:[DONE]\r\n\r\n",
  ];
  if (!markers.some((marker) => marker.startsWith(tail))) return;
  const stream = searchStream(text.slice(0, -tail.length));
  if (
    stream &&
    !stream.done &&
    stream.frames.at(-1)?.type === "response.completed"
  )
    return stream;
  return undefined;
}

function countUnits(text: string, eof: boolean) {
  const streamed = /^data:/mu.test(text);
  if (!streamed && !eof) return;
  const stream = streamed ? providerStream(text, eof) : undefined;
  const frames = streamed ? stream?.frames : rows([JSON.parse(text)]);
  const last = frames?.at(-1);
  if (!frames || !last || last.error) return;
  if (frames.some((frame) => Array.isArray(frame.candidates)))
    return googleUnits(frames);
  if (streamed && last.type === "message_stop")
    return messagesUnits(
      messageBlocks(frames),
      frames.findLast((f) => f.type === "message_delta")?.usage,
    );
  if (!streamed && last.type === "message")
    return messagesUnits(rows(last.content), last.usage);
  if (streamed && last.type === "response.completed" && isRecord(last.response))
    return responsesUnits(last.response, frames);
  if (!streamed && Array.isArray(last.output)) return responsesUnits(last);
  return !streamed || stream?.done || (eof && chatStopped(frames))
    ? chatUnits(frames)
    : undefined;
}

// Only search checks tap the provider body. Read at the gateway's pace.
// Never tee a response or wait for a second reader before shutting down.
export type SearchObservation = {
  units?: number;
  finish?: () => void;
};
export function observeProviderSearch(
  response: Response,
  observation: SearchObservation,
) {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  const limit = 16 * 1024 * 1024;

  // A client can leave as soon as it gets the success terminal. Its proof
  // may arrive before EOF or a transport abort. Only a complete success
  // event can establish the provider count in that case.
  function finish(eof = false) {
    if (!observation.finish) return;
    delete observation.finish;
    if (!chunks.length) return;
    try {
      const text = Buffer.concat(chunks).toString("utf8");
      const count = countUnits(text, eof);
      if (count !== undefined) observation.units = count;
    } catch {
      // Unparseable replies cannot verify billing. Never log the provider body.
    } finally {
      chunks.length = 0;
    }
  }
  observation.finish = finish;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { value, done } = await reader.read().catch((error: unknown) => {
          finish();
          throw error;
        });
        if (done) {
          finish(true);
          controller.close();
          return;
        }
        bytes += value.byteLength;
        if (observation.finish && bytes <= limit) chunks.push(value);
        else chunks.length = 0;
        controller.enqueue(value);
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, response);
}
