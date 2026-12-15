import { FINISH_TOOLS } from "../config/client-tools.ts";
import {
  COMPACTION_SEED_MARKER,
  COMPACTION_TOOL_SEED_MARKER,
  ONE_SHOT_MARKER,
  REPLAY_MARKER,
  REPLAY_QUESTION,
  TOOL_MARKER,
} from "../config/markers.ts";
import {
  CLAUDE_CONTINUATION_MARKER,
  CLAUDE_SUMMARIZER_MARKER,
  CODEX_SUMMARIZER_MARKER,
  CODEX_SUMMARY_MARKER,
  COPILOT_SUMMARIZER_MARKER,
  STIRRUP_BRIDGE_MARKER,
  STIRRUP_SUMMARIZER_MARKER,
} from "./client-markers.ts";
import {
  declaredResponsesTools,
  isResponsesToolOutput,
} from "../clients/codex-code-mode.ts";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type TextFilter = (text: string) => boolean;

const everyText: TextFilter = () => true;

function contentText(content: unknown, keep = everyText) {
  if (typeof content === "string") return keep(content) ? content : "";
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part) =>
        record(part) &&
        (part.type === "input_text" || part.type === "text") &&
        typeof part.text === "string" &&
        keep(part.text),
    )
    .map((part) => part.text)
    .join("\n");
}

/** Only the current Chat turn can identify a Copilot compaction attempt. */
function isCopilotChatSummary(body: unknown): boolean {
  if (!record(body) || !Array.isArray(body.messages)) return false;
  const last: unknown = body.messages.at(-1);
  return (
    record(last) &&
    last.role === "user" &&
    contentText(last.content).startsWith(COPILOT_SUMMARIZER_MARKER)
  );
}

function googlePartsText(parts: unknown, keep = everyText) {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter(
      (part) =>
        record(part) && typeof part.text === "string" && keep(part.text),
    )
    .map((part) => part.text)
    .join("\n");
}

/**
 * All user-authored text in a provider-facing request, per wire. Assistant,
 * reasoning, system, and tool items are deliberately ignored so a
 * fixture-served earlier turn cannot perturb classification of the next
 * request.
 */
function userText(wire: string, body: unknown, keep = everyText) {
  if (!record(body)) return "";
  if (wire === "responses") {
    if (typeof body.input === "string")
      return keep(body.input) ? body.input : "";
    if (!Array.isArray(body.input)) return "";
    return body.input
      .filter((item) => record(item) && item.role === "user")
      .map((item) => contentText(item.content, keep))
      .join("\n");
  }
  if (wire === "chat-completions" || wire === "messages") {
    if (!Array.isArray(body.messages)) return "";
    return body.messages
      .filter((message) => record(message) && message.role === "user")
      .map((message) => contentText(message.content, keep))
      .join("\n");
  }
  if (wire === "generate-content") {
    if (!Array.isArray(body.contents)) return "";
    return body.contents
      .filter((content) => record(content) && content.role === "user")
      .map((content) => googlePartsText(content.parts, keep))
      .join("\n");
  }
  throw new Error(`no request classifier for wire ${wire}`);
}

type Segment = { text: string } | { toolOutput: string };

const TOOL_OUTPUT_LINE = new RegExp(
  `^${TOOL_MARKER}(?: AA_CUSTODY_WITNESS_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?$`,
  "u",
);

function failedToolResult(value: unknown): boolean {
  return (
    record(value) &&
    (Object.hasOwn(value, "error") ||
      value.is_error === true ||
      value.success === false ||
      (Object.hasOwn(value, "exit_code") && value.exit_code !== 0) ||
      failedToolResult(value.metadata))
  );
}

/**
 * A list of per-command results, as Cline's run_commands answers: records
 * that carry no content-part `type`, each read as its own tool result.
 */
function resultList(value: unknown): value is Record<string, unknown>[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((entry) => record(entry) && !Object.hasOwn(entry, "type"))
  );
}

function toolResultObject(
  text: string,
): Record<string, unknown> | Record<string, unknown>[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    // Grok serializes its shell result as a JSON string containing the exit status and stdout.
    if (typeof parsed === "string") {
      const command = /^exit: (-?\d+)\r?\n([\s\S]*)$/u.exec(parsed);
      if (command) return { exit_code: Number(command[1]), stdout: command[2] };
    }
    return record(parsed) || resultList(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function toolResultText(value: unknown, envelope?: unknown): string {
  if (failedToolResult(envelope) || failedToolResult(value)) return "";
  if (typeof value === "string") {
    const parsed = toolResultObject(value);
    if (parsed !== undefined) return toolResultText(parsed);
    // Code-mode results can put a prose header before a JSON output line.
    // A failed result invalidates the whole output, including plain markers.
    const lines = value
      .split(/\r?\n/u)
      .map((line) => toolResultObject(line) ?? line);
    if (lines.some(failedToolResult)) return "";
    return lines
      .map((line) => (typeof line === "string" ? line : toolResultText(line)))
      .join("\n");
  }
  if (record(value))
    return toolResultText(value.output ?? value.stdout ?? value.result);
  if (resultList(value))
    return value.some(failedToolResult)
      ? ""
      : value.map((entry) => toolResultText(entry)).join("\n");
  return Array.isArray(value) ? toolResultText(contentText(value)) : "";
}

/**
 * A request's user-authored text and tool results in the order its
 * conversation carries them, per wire.
 */
function conversationSegments(wire: string, body: unknown): Segment[] {
  if (!record(body)) return [];
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  if (wire === "responses") {
    if (typeof body.input === "string") return [{ text: body.input }];
    return list(body.input).flatMap((item): Segment[] => {
      if (!record(item)) return [];
      if (isResponsesToolOutput(item))
        return [{ toolOutput: toolResultText(item.output, item) }];
      return item.role === "user" ? [{ text: contentText(item.content) }] : [];
    });
  }
  if (wire === "chat-completions") {
    return list(body.messages).flatMap((message): Segment[] => {
      if (!record(message)) return [];
      if (message.role === "tool")
        return [{ toolOutput: toolResultText(message.content, message) }];
      return message.role === "user"
        ? [{ text: contentText(message.content) }]
        : [];
    });
  }
  if (wire === "messages") {
    return list(body.messages).flatMap((message): Segment[] => {
      if (!record(message)) return [];
      if (!Array.isArray(message.content)) {
        return message.role === "user"
          ? [{ text: contentText(message.content) }]
          : [];
      }
      return message.content.flatMap((block): Segment[] => {
        if (!record(block)) return [];
        if (block.type === "tool_result")
          return [
            {
              toolOutput: toolResultText(block.content, block),
            },
          ];
        return message.role === "user" &&
          block.type === "text" &&
          typeof block.text === "string"
          ? [{ text: block.text }]
          : [];
      });
    });
  }
  if (wire === "generate-content") {
    return list(body.contents).flatMap((content): Segment[] => {
      if (!record(content)) return [];
      return list(content.parts).flatMap((part): Segment[] => {
        if (!record(part)) return [];
        if (record(part.functionResponse))
          return [
            {
              toolOutput: toolResultText(part.functionResponse.response),
            },
          ];
        return content.role === "user" && typeof part.text === "string"
          ? [{ text: part.text }]
          : [];
      });
    });
  }
  throw new Error(`no request classifier for wire ${wire}`);
}

/** Tool output following the latest prompt, excluding earlier turns. */
function toolOutputAfter(wire: string, body: unknown, marker: string) {
  return segmentsAfter(wire, body, marker).flatMap((segment) =>
    "toolOutput" in segment ? [segment.toolOutput] : [],
  );
}

/** What follows the latest user text carrying `marker`. */
function segmentsAfter(
  wire: string,
  body: unknown,
  marker: string,
  { notIn }: { notIn?: string } = {},
) {
  const segments = conversationSegments(wire, body);
  const opened = segments.findLastIndex(
    (segment) =>
      "text" in segment &&
      segment.text.includes(marker) &&
      (notIn === undefined || !segment.text.includes(notIn)),
  );
  return opened < 0 ? [] : segments.slice(opened + 1);
}

/**
 * Names of the tools a request advertises, per wire. A Responses request may
 * also declare tools in `additional_tools`, and a namespace's members are
 * named `namespace.name`, as a call names them.
 */
function advertisedToolNames(wire: string, body: unknown) {
  if (!record(body)) return [];
  if (wire === "responses") return declaredResponsesTools(body);
  if (wire === "generate-content") {
    return (Array.isArray(body.tools) ? body.tools : [])
      .flatMap((tool) =>
        record(tool) && Array.isArray(tool.functionDeclarations)
          ? tool.functionDeclarations
          : [],
      )
      .map((declaration) =>
        record(declaration) && typeof declaration.name === "string"
          ? declaration.name
          : undefined,
      )
      .filter((name) => name !== undefined);
  }
  return (Array.isArray(body.tools) ? body.tools : [])
    .map((tool) => {
      if (!record(tool)) return undefined;
      if (wire === "chat-completions") {
        return record(tool.function) && typeof tool.function.name === "string"
          ? tool.function.name
          : undefined;
      }
      return typeof tool.name === "string" ? tool.name : undefined;
    })
    .filter((name) => name !== undefined);
}

/** Whether a request forbids tool calls, per wire. */
function toolCallsForbidden(wire: string, body: unknown) {
  if (!record(body)) return false;
  if (wire === "messages") {
    return record(body.tool_choice) && body.tool_choice.type === "none";
  }
  if (wire === "generate-content") {
    return (
      record(body.toolConfig) &&
      record(body.toolConfig.functionCallingConfig) &&
      body.toolConfig.functionCallingConfig.mode === "NONE"
    );
  }
  return body.tool_choice === "none";
}

/** Keys whose recordings answer with a tool call. */
const TOOL_CALL_KEYS = new Set(["agent-tool", "agent-seed-tool"]);

/**
 * Structural exchange classification for a provider-facing request. A
 * request that forbids tool calls never takes a key whose recordings answer
 * with one; it stays unclassified, so the double refuses it loudly rather
 * than replaying an answer the live model could not give. Matching
 * on the embedded scenario markers, not on request bytes, keeps replay
 * immune to nondeterministic deployment selection and to the fixture's own
 * earlier-turn output being spliced into the next request. Continuation
 * needs no key of its own: the gateway materializes prior history itself, so
 * its provider-facing turns are shaped exactly like transcript replay. Agent
 * loops split on structure: the same tool-marker prompt is the initial turn
 * until the request carries the tool's output, and the wrap-up turn splits
 * again on the client's protocol - a client that advertises a finish tool
 * (Stirrup's finish, Cline's submit_and_exit) expects a finish call, every
 * other client a text answer.
 */
function classifyExchange(wire: string, body: unknown) {
  const key = exchangeKey(wire, body);
  return key !== undefined &&
    TOOL_CALL_KEYS.has(key) &&
    toolCallsForbidden(wire, body)
    ? undefined
    : key;
}

function exchangeKey(wire: string, body: unknown) {
  const text = userText(wire, body);
  if (text.includes(ONE_SHOT_MARKER)) return "one-shot";
  // A summarization request replays the whole history, so its marker must
  // outrank the tool marker that history carries. A client that compacts
  // itself keeps its tools advertised on that turn, and Codex compacts in the
  // middle of a tool turn with the tool's output in history, so only the
  // literal separates it from the tool turns. Claude Code carries a summary
  // into the continued session under its continuation literal, and a summary
  // may quote the summarize request it answered: a literal there is the
  // summary's, not a new request.
  const requestText = userText(
    wire,
    body,
    (part) => !part.includes(CLAUDE_CONTINUATION_MARKER),
  );
  if (
    requestText.includes(STIRRUP_SUMMARIZER_MARKER) ||
    requestText.includes(CLAUDE_SUMMARIZER_MARKER) ||
    requestText.includes(CODEX_SUMMARIZER_MARKER) ||
    requestText.includes(COPILOT_SUMMARIZER_MARKER)
  ) {
    // Codex's seed-turn compaction summarizes padding no other client sends;
    // its recordings stay apart from the summaries other clients replay.
    return text.includes(COMPACTION_TOOL_SEED_MARKER) &&
      !text.includes(TOOL_MARKER)
      ? "agent-seed-summarize"
      : "agent-summarize";
  }
  // After compaction a finish-protocol client rebuilds history as prose: the
  // bridge message plus the summary, with the tool evidence in text rather
  // than structure. The live model answers that turn by finishing.
  if (
    text.includes(STIRRUP_BRIDGE_MARKER) &&
    advertisedToolNames(wire, body).includes("finish")
  ) {
    return "agent-finish";
  }
  // A resumed Copilot session embeds its summary as user text. Its quoted
  // tool prompt must not turn a subsequent, explicit padding turn into a tool call.
  if (
    text.lastIndexOf(COMPACTION_SEED_MARKER) > text.lastIndexOf(TOOL_MARKER)
  ) {
    return "agent-seed";
  }
  if (text.includes(TOOL_MARKER)) {
    const outputs = toolOutputAfter(wire, body, TOOL_MARKER);
    if (outputs.length === 0) return "agent-tool";
    if (
      !outputs.every((output) =>
        output
          .split(/\r?\n/u)
          .some((line) => TOOL_OUTPUT_LINE.test(line.trim())),
      )
    )
      return undefined;
    return advertisedToolNames(wire, body).some((name) =>
      FINISH_TOOLS.has(name),
    )
      ? "agent-finish"
      : "agent-post-tool";
  }
  // Codex's seed turn reads its padding with a tool, then answers READY.
  // The padding takes Codex over its compaction limit, so it may compact
  // before asking for that answer: the summary then stands where the
  // padding's output was. A summary may quote the padding file's name, so
  // only the seed prompt, never the summary, opens the turn.
  if (text.includes(COMPACTION_TOOL_SEED_MARKER)) {
    const answered = segmentsAfter(wire, body, COMPACTION_TOOL_SEED_MARKER, {
      notIn: CODEX_SUMMARY_MARKER,
    }).some(
      (segment) =>
        "toolOutput" in segment || segment.text.includes(CODEX_SUMMARY_MARKER),
    );
    return answered ? "agent-seed-post-tool" : "agent-seed-tool";
  }
  if (text.includes(COMPACTION_SEED_MARKER)) return "agent-seed";
  if (text.includes(REPLAY_MARKER)) {
    // Turn 2 re-embeds the turn-1 prompt, so the question decides the turn.
    return text.includes(REPLAY_QUESTION)
      ? "transcript-replay-turn2"
      : "transcript-replay-turn1";
  }
  // A native Responses continuation names turn 1 by previous_response_id
  // and sends only the question.
  if (
    wire === "responses" &&
    record(body) &&
    typeof body.previous_response_id === "string" &&
    text.includes(REPLAY_QUESTION)
  ) {
    return "transcript-replay-turn2";
  }
  return undefined;
}

const NON_AGENT_KEYS = Object.freeze([
  "one-shot",
  "transcript-replay-turn1",
  "transcript-replay-turn2",
]);

const AGENT_TOOL_KEYS = Object.freeze([
  "agent-tool",
  "agent-post-tool",
  "agent-finish",
]);

const TOOL_ROUNDTRIP_KEYS = Object.freeze([
  ...AGENT_TOOL_KEYS,
  "agent-seed-tool",
  "agent-seed-post-tool",
]);

function requiresToolRoundtrip(key: string): boolean {
  return TOOL_ROUNDTRIP_KEYS.includes(key);
}

const COMPACTION_KEYS = Object.freeze([
  ...AGENT_TOOL_KEYS,
  "agent-seed",
  "agent-seed-tool",
  "agent-seed-post-tool",
  "agent-seed-summarize",
  "agent-summarize",
]);

export {
  AGENT_TOOL_KEYS,
  COMPACTION_KEYS,
  NON_AGENT_KEYS,
  TOOL_ROUNDTRIP_KEYS,
  advertisedToolNames,
  classifyExchange,
  isCopilotChatSummary,
  requiresToolRoundtrip,
  toolOutputAfter,
  userText,
};
