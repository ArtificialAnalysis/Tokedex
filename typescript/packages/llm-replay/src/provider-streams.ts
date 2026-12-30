import { asArray, isRecord, type JsonRecord } from "./json.js";

// These folds cover the provider's ordinary text and function turns.
// Unknown blocks must not turn into a partial successful reply.
function object(value: unknown): JsonRecord {
  if (!isRecord(value)) throw new Error("expected provider event object");
  return value;
}
function record(type: string, payload: JsonRecord): string {
  return "event: " + type + "\ndata: " + JSON.stringify(payload) + "\n\n";
}

export function cohereStream(body: JsonRecord): string {
  const message = object(body.message);
  let stream = "";
  const send = (type: string, value: JsonRecord) => {
    stream += record(type, { type, ...value });
  };
  send("message-start", { id: body.id, delta: { message: { role: message.role } } });
  if (message.citations || message.tool_results)
    throw new Error("unsupported Cohere citations or results");
  for (const [index, part] of asArray(message.content).entries()) {
    const item = object(part);
    if (item.type !== "text" && item.type !== "thinking")
      throw new Error("unrecorded Cohere content type");
    send("content-start", {
      index,
      delta: { message: { content: { type: item.type, [item.type]: "" } } },
    });
    send("content-delta", {
      index,
      delta: { message: { content: { [item.type]: item[item.type] } } },
    });
    send("content-end", { index });
  }
  if (message.tool_plan)
    send("tool-plan-delta", { delta: { message: { tool_plan: message.tool_plan } } });
  for (const [index, item] of asArray(message.tool_calls).entries()) {
    const { id, type, function: fn } = object(item);
    const { name, arguments: args } = object(fn);
    send("tool-call-start", {
      index,
      delta: { message: { tool_calls: { id, type, function: { name, arguments: "" } } } },
    });
    send("tool-call-delta", {
      index,
      delta: { message: { tool_calls: { function: { arguments: args } } } },
    });
    send("tool-call-end", { index });
  }
  send("message-end", { delta: { finish_reason: body.finish_reason, usage: body.usage } });
  return stream;
}

export function cohereBody(events: readonly unknown[]): JsonRecord {
  const parts: JsonRecord[] = [],
    calls: JsonRecord[] = [];
  const message: JsonRecord = {};
  const content = new Set<number>(),
    tools = new Set<number>();
  let id: unknown;
  let end: JsonRecord | undefined;
  for (const item of events) {
    const event = object(item);
    if (end) throw new Error("Cohere data after message-end");
    const delta = event.delta === undefined ? {} : object(event.delta);
    const m = isRecord(delta.message) ? delta.message : {};
    const i = Number(event.index);
    if (!id && event.type !== "message-start")
      throw new Error("missing Cohere message-start");
    switch (event.type) {
      case "message-start":
        if (id || m.role !== "assistant") throw new Error("invalid Cohere message-start");
        id = event.id;
        message.role = m.role;
        break;
      case "content-start":
        if (i !== parts.length) throw new Error("invalid Cohere content index");
        content.add(i);
        parts[i] = object(m.content);
        break;
      case "content-delta": {
        if (!content.has(i)) throw new Error("unexpected Cohere content delta");
        const part = object(parts[i]),
          field = part.type === "thinking" ? "thinking" : "text";
        part[field] = String(part[field] ?? "") + String(object(m.content)[field] ?? "");
        break;
      }
      case "tool-plan-delta":
        message.tool_plan = String(message.tool_plan ?? "") + String(m.tool_plan);
        break;
      case "tool-call-start":
        if (i !== calls.length) throw new Error("invalid Cohere call index");
        tools.add(i);
        calls[i] = object(m.tool_calls);
        break;
      case "tool-call-delta": {
        if (!tools.has(i)) throw new Error("unexpected Cohere tool delta");
        const fn = object(object(calls[i]).function);
        fn.arguments =
          String(fn.arguments ?? "") +
          String(object(object(m.tool_calls).function).arguments ?? "");
        break;
      }
      case "tool-call-end":
        if (!tools.delete(i)) throw new Error("unexpected Cohere tool end");
        break;
      case "content-end":
        if (!content.delete(i)) throw new Error("unexpected Cohere content end");
        break;
      case "message-end":
        if (tools.size || content.size) throw new Error("unfinished Cohere block");
        end = delta;
        break;
      default:
        throw new Error("unsupported Cohere tool or content event");
    }
  }
  if (typeof id !== "string" || !end?.finish_reason || end.error)
    throw new Error("missing or failed Cohere message-end");
  if (parts.length) message.content = parts;
  if (calls.length) message.tool_calls = calls;
  return { id, message, finish_reason: end.finish_reason, usage: end.usage };
}

// Converse uses named AWS events with JSON payloads. These records are
// intermediate only. The transport frames them before sending any bytes.
export function converseStream(body: JsonRecord): string {
  const message = object(object(body.output).message);
  let stream = record("messageStart", { role: message.role });
  for (const [contentBlockIndex, raw] of asArray(message.content).entries()) {
    const block = object(raw);
    const delta = (value: JsonRecord) =>
      record("contentBlockDelta", { contentBlockIndex, delta: value });
    if (isRecord(block.toolUse)) {
      const { input, ...toolUse } = block.toolUse;
      stream += record("contentBlockStart", { contentBlockIndex, start: { toolUse } });
      stream += delta({ toolUse: { input: JSON.stringify(input) } });
    } else if (typeof block.text === "string") {
      stream += delta({ text: block.text });
    } else if (isRecord(block.reasoningContent)) {
      const reasoning = block.reasoningContent;
      // The text and its signature arrive one after the other.
      for (const [name, value] of Object.entries(
        isRecord(reasoning.reasoningText) ? reasoning.reasoningText : reasoning,
      ))
        stream += delta({ reasoningContent: { [name]: value } });
    } else throw new Error("unsupported Converse content block");
    stream += record("contentBlockStop", { contentBlockIndex });
  }
  return (
    stream +
    record("messageStop", { stopReason: body.stopReason }) +
    record("metadata", { usage: body.usage, metrics: body.metrics })
  );
}

export function converseBody(stream: string): JsonRecord {
  const content: JsonRecord[] = [];
  let role: unknown, stopReason: unknown, metadata: JsonRecord | undefined;
  const open = new Set<number>();
  for (const [type, event] of converseEvents(stream)) {
    const i = Number(event.contentBlockIndex);
    if (metadata) throw new Error("Converse event after metadata");
    if (!role && type !== "messageStart") throw new Error("missing Converse messageStart");
    if (stopReason && type !== "metadata")
      throw new Error("Converse event after messageStop");
    if (
      type.startsWith("contentBlock") &&
      (!Number.isSafeInteger(i) || i < 0 || (!open.has(i) && i !== content.length))
    )
      throw new Error("invalid Converse block index");
    switch (type) {
      case "messageStart":
        if (role) throw new Error("duplicate Converse messageStart");
        if (event.role !== "assistant") throw new Error("invalid Converse message role");
        role = event.role;
        break;
      case "contentBlockStart": {
        if (open.has(i)) throw new Error("duplicate Converse block start");
        open.add(i);
        content[i] = { toolUse: { ...object(object(event.start).toolUse), input: "" } };
        break;
      }
      case "contentBlockDelta": {
        open.add(i);
        const part = (content[i] ??= {}),
          d = object(event.delta);
        if (isRecord(d.toolUse)) {
          const use = object(part.toolUse);
          use.input = String(use.input) + String(d.toolUse.input);
        } else if (typeof d.text === "string") part.text = String(part.text ?? "") + d.text;
        else if (isRecord(d.reasoningContent)) {
          const reasoning = object((part.reasoningContent ??= {}));
          for (const [key, value] of Object.entries(d.reasoningContent)) {
            const target =
              key === "redactedContent"
                ? reasoning
                : object((reasoning.reasoningText ??= {}));
            target[key] = String(target[key] ?? "") + String(value);
          }
        } else throw new Error("invalid Converse content delta");
        break;
      }
      case "contentBlockStop": {
        if (!open.delete(i)) throw new Error("missing Converse content block");
        const use = content[i]?.toolUse;
        if (isRecord(use)) use.input = JSON.parse(String(use.input));
        break;
      }
      case "messageStop":
        stopReason = event.stopReason;
        break;
      case "metadata":
        if (!stopReason) throw new Error("missing Converse messageStop");
        metadata = event;
        break;
      default:
        throw new Error("unexpected Converse event");
    }
  }
  if (!role || open.size || !stopReason || !metadata?.usage)
    throw new Error("incomplete Converse stream or missing metadata");
  return { output: { message: { role, content } }, stopReason, ...metadata };
}

export function* converseEvents(stream: string): Generator<[string, JsonRecord]> {
  for (const block of stream.split(/\r?\n\r?\n/u).filter(Boolean)) {
    const name = /^event: (\w+)$/mu.exec(block)?.[1];
    const data = /^data: (.*)$/mu.exec(block)?.[1];
    if (!name || !data) throw new Error("invalid Converse event");
    yield [name, object(JSON.parse(data))];
  }
}
