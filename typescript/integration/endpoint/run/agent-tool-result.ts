import { createHash } from "node:crypto";
import { clineCommandResults } from "../clients/cline-command-results.ts";
import { isResponsesToolOutput } from "../clients/codex-code-mode.ts";
import { isRecord } from "../clients/types.ts";

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

function uuids(text: string): string[] {
  return (
    text.match(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/giu,
    ) ?? []
  );
}

// Match decoded text. In serialized JSON the escaped newline between Kimi's
// timing header and stdout puts a literal "n" against the first UUID digit.
function outputUuids(content: unknown): string[] {
  if (typeof content === "string") return uuids(content);
  return records(content).flatMap((part) =>
    (part.type === "text" || part.type === "input_text") &&
    typeof part.text === "string"
      ? uuids(part.text)
      : [],
  );
}

// Grok Build sends a JSON-encoded Shell result inside Chat's content string.
// Decode the successful envelope once so the escaped newline before stdout
// becomes a real UUID boundary. Responses already carries the decoded text.
function chatOutputUuids(content: unknown): string[] {
  if (typeof content !== "string" || !content.startsWith('"exit: '))
    return outputUuids(content);
  try {
    const output: unknown = JSON.parse(content);
    return typeof output === "string" && /^exit: 0\r?\n/u.test(output)
      ? uuids(output)
      : [];
  } catch {
    return [];
  }
}

// Cline sends the whole run_commands batch as one JSON string on both
// APIs. Scanning that string misses UUIDs after escaped newlines and
// incorrectly treats the echoed commands as output. Match the client's
// successful-batch rule before looking at any result.
function clineOutputUuids(output: unknown): string[] {
  if (typeof output !== "string") return [];
  let batch: unknown;
  try {
    batch = JSON.parse(output);
  } catch {
    return [];
  }
  return clineCommandResults(batch).flatMap(uuids);
}

// Call identifiers can contain arbitrary text. Retain only typed digests in
// memory, never raw commands or provider IDs in the report.
type Kind = "chat" | "messages" | "function" | "custom";
function key(kind: Kind, id: unknown) {
  return typeof id === "string" && id.trim()
    ? createHash("sha256")
        .update(kind + ":" + id)
        .digest("hex")
    : undefined;
}

export type ToolResult = { key?: string; uuids: string[] };

export function toolResults(
  api: string,
  body: Record<string, unknown>,
  agent?: string,
): ToolResult[] {
  const extract =
    agent === "cline"
      ? clineOutputUuids
      : api === "chat"
        ? chatOutputUuids
        : outputUuids;
  if (api === "responses")
    return records(body.input)
      .filter(isResponsesToolOutput)
      .map((item) => ({
        key: key(
          item.type === "custom_tool_call_output" ? "custom" : "function",
          item.call_id,
        ),
        uuids:
          item.status === undefined || item.status === "completed"
            ? extract(item.output)
            : [],
      }));
  if (api === "chat")
    return records(body.messages)
      .filter((m) => m.role === "tool")
      .map((m) => ({
        key: key("chat", m.tool_call_id),
        uuids: extract(m.content),
      }));
  if (api !== "messages") return [];
  return records(body.messages)
    .filter((m) => m.role === "user")
    .flatMap((m) => records(m.content))
    .filter((b) => b.type === "tool_result")
    .map((b) => ({
      key: key("messages", b.tool_use_id),
      uuids: b.is_error === true ? [] : outputUuids(b.content),
    }));
}

type Frame = Record<string, unknown>;

function objectInput(input: unknown) {
  try {
    const parsed: unknown =
      typeof input === "string" ? JSON.parse(input) : input;
    return isRecord(parsed) && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

type ChatCall = {
  id: string;
  name: string;
  type: "function" | "custom";
  input?: string;
  invalid?: boolean;
};

// Chat deltas carry the type on the first fragment. Custom input is
// free-form text (including ""), while function arguments must decode to
// an object. Never splice the two families together at the same index.
function appendChatCall(item: ChatCall, call: Frame) {
  const custom = item.type === "custom";
  const payload = call[item.type];
  if (
    (call.type !== undefined && call.type !== item.type) ||
    (custom ? call.function : call.custom) !== undefined ||
    (call.id !== undefined && typeof call.id !== "string") ||
    (payload !== undefined && !isRecord(payload))
  ) {
    item.invalid = true;
    return;
  }
  if (typeof call.id === "string") item.id += call.id;
  if (!payload) return;
  if (typeof payload.name === "string") item.name += payload.name;
  else if (payload.name !== undefined) item.invalid = true;
  const input = custom ? payload.input : payload.arguments;
  if (typeof input === "string") item.input = (item.input ?? "") + input;
  else if (input !== undefined) item.invalid = true;
}

// Read the client-facing response. Responses and Messages supply complete items.
export function toolCalls(api: string, parts: Frame[]) {
  const keys: string[] = [];
  let malformed = 0;
  function add(kind: Kind, id: unknown, name: unknown, valid: boolean) {
    const digest = key(kind, id);
    if (!digest || typeof name !== "string" || !name.trim() || !valid)
      malformed++;
    else keys.push(digest);
  }
  if (api === "chat") {
    const calls = new Map<number, ChatCall>();
    for (const part of parts) {
      for (const [i, call] of records(part.tool_calls).entries()) {
        const index = typeof call.index === "number" ? call.index : i;
        const item: ChatCall = calls.get(index) ?? {
          id: "",
          name: "",
          type: call.type === "custom" ? "custom" : "function",
        };
        appendChatCall(item, call);
        calls.set(index, item);
      }
    }
    for (const call of calls.values())
      add(
        "chat",
        call.id,
        call.name,
        !call.invalid &&
          (call.type === "custom"
            ? call.input !== undefined
            : objectInput(call.input)),
      );
  } else
    for (const part of parts) {
      if (api === "messages" && part.type === "tool_use")
        add("messages", part.id, part.name, objectInput(part.input));
      if (
        api === "responses" &&
        (part.type === "function_call" || part.type === "custom_tool_call")
      ) {
        const custom = part.type === "custom_tool_call";
        add(
          custom ? "custom" : "function",
          part.call_id,
          part.name,
          (part.status === undefined || part.status === "completed") &&
            (custom
              ? typeof part.input === "string"
              : objectInput(part.arguments)),
        );
      }
    }
  return { keys, malformed };
}
