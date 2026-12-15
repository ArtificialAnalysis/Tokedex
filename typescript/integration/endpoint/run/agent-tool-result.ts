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

/** Only the tool result sent back to the provider counts, never its call ID,
 * the command, a user prompt or an assistant's own answer. */
export function toolResultUuids(
  api: string,
  body: Record<string, unknown>,
): string[] {
  if (api === "responses")
    return records(body.input).flatMap((item) =>
      isResponsesToolOutput(item) &&
      (item.status === undefined || item.status === "completed")
        ? outputUuids(item.output)
        : [],
    );
  if (api === "chat")
    return records(body.messages).flatMap((message) =>
      message.role === "tool" ? chatOutputUuids(message.content) : [],
    );
  if (api !== "messages") return [];
  return records(body.messages)
    .filter((message) => message.role === "user")
    .flatMap((message) => records(message.content))
    .flatMap((block) =>
      block.type === "tool_result" && block.is_error !== true
        ? outputUuids(block.content)
        : [],
    );
}
