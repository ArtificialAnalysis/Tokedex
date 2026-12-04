import { isRecord, reassembleStream } from "@tokedex/llm-replay";

import { COPILOT_SHELL_TOOL } from "../config/client-tools.ts";

export const CHAT_SUMMARY_TOOL_CHOICE_LIMITATION = Object.freeze({
  provider: "minimax",
  wire: "chat-completions",
  key: "agent-summarize",
  model: "MiniMax-M4",
  cellId:
    "agent-native-compaction::copilot-cli::chat-completions::minimax/minimax-m4::strict",
});

export function requestsNoToolForSummary(request: unknown) {
  if (
    !isRecord(request) ||
    request.tool_choice !== "none" ||
    !Array.isArray(request.tools) ||
    request.tools.length !== 1
  )
    return false;
  const [tool] = request.tools as unknown[];
  return (
    isRecord(tool) &&
    tool.type === "function" &&
    isRecord(tool.function) &&
    tool.function.name === COPILOT_SHELL_TOOL
  );
}

// This is the reviewed negative answer, separate from a usable summary.
export function returnsProhibitedSummaryTool(status: number, body: unknown) {
  if (
    status !== 200 ||
    !isRecord(body) ||
    !Array.isArray(body.choices) ||
    body.choices.length !== 1
  )
    return false;
  const [choice] = body.choices as unknown[];
  if (
    !isRecord(choice) ||
    choice.finish_reason !== "tool_calls" ||
    !isRecord(choice.message)
  )
    return false;
  const { content, refusal, tool_calls: calls } = choice.message;
  if (
    (refusal !== undefined && refusal !== null && refusal !== "") ||
    (content !== undefined &&
      content !== null &&
      content !== "" &&
      (!Array.isArray(content) ||
        content.some(
          (part: unknown) =>
            !isRecord(part) || part.type !== "text" || part.text !== "",
        ))) ||
    !Array.isArray(calls) ||
    calls.length !== 1
  )
    return false;
  const [call] = calls as unknown[];
  return (
    isRecord(call) &&
    call.type === "function" &&
    isRecord(call.function) &&
    call.function.name === COPILOT_SHELL_TOOL
  );
}

export function matchesProhibitedSummaryReply(status: number, text: string) {
  try {
    const body: unknown = /^(?:event|data):/mu.test(text)
      ? reassembleStream("chat-completions", text)
      : JSON.parse(text);
    return returnsProhibitedSummaryTool(status, body);
  } catch {
    return false;
  }
}
