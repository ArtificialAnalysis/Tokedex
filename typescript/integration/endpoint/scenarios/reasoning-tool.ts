import { isRecord } from "../clients/types.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { MatrixError } from "../errors.ts";
import { toolPrompt } from "./prompts.ts";
import type { MatrixCell } from "../matrix/cells.ts";

/** The matrix selects this expectation from every compiled member's observation. */
export function reasoningToolExpectation(
  cell: MatrixCell,
  reasoningEffort?: string,
) {
  return {
    autoChoice: cell.reasoningToolAutoChoice,
    allowAbsentReasoning:
      cell.reasoningToolAllowAbsentReasoning === true &&
      !(cell.reasoningToolEffort ?? reasoningEffort) &&
      cell.scenario === "agent-tool-turn" &&
      cell.client === "curl" &&
      cell.protocol === "chat-completions",
  };
}

/** Native Chat's two-turn tool exchange; no shell command is executed locally. */
export async function reasoningToolTurn(
  model: string,
  request: (body: Record<string, unknown>) => Promise<Record<string, unknown>>,
  expectation: { allowAbsentReasoning?: boolean; autoChoice?: boolean } = {},
) {
  const messages: Record<string, unknown>[] = [
    { role: "user", content: toolPrompt() },
  ];
  const tools = [
    {
      type: "function",
      function: {
        name: "bash",
        description: "Print the requested marker",
        parameters: {
          type: "object",
          properties: {
            command: { type: "string" },
            description: { type: "string" },
          },
          required: ["command"],
        },
      },
    },
  ];
  const body = { model, messages, tools, stream: false };
  const first = await request({
    ...body,
    tool_choice: expectation.autoChoice ? "auto" : "required",
  });
  const choices = first.choices;
  const choice = Array.isArray(choices) ? choices[0] : undefined;
  const assistant = isRecord(choice) ? choice.message : undefined;
  const reasoning = isRecord(assistant)
    ? assistant.reasoning_content
    : undefined;
  const hasReasoning = typeof reasoning === "string" && !!reasoning.trim();
  const allowedAbsence =
    expectation.allowAbsentReasoning === true &&
    (reasoning === null || reasoning === undefined);
  if (
    !isRecord(assistant) ||
    assistant.role !== "assistant" ||
    (!hasReasoning && !allowedAbsence) ||
    !Array.isArray(assistant.tool_calls) ||
    assistant.tool_calls.length === 0
  ) {
    throw new MatrixError(
      "tool turn requires assistant reasoning_content and at least one tool call",
    );
  }
  const ids = new Set<string>();
  const results: Record<string, unknown>[] = [];
  for (const call of assistant.tool_calls) {
    if (
      !isRecord(call) ||
      typeof call.id !== "string" ||
      !call.id.trim() ||
      ids.has(call.id) ||
      call.type !== "function" ||
      !isRecord(call.function) ||
      call.function.name !== "bash" ||
      typeof call.function.arguments !== "string"
    ) {
      throw new MatrixError(
        "tool turn returned an invalid or duplicate bash call",
      );
    }
    const args: unknown = JSON.parse(call.function.arguments);
    if (!isRecord(args) || args.command !== `printf ${TOOL_MARKER}`) {
      throw new MatrixError("tool turn did not request the marker command");
    }
    ids.add(call.id);
    results.push({ role: "tool", tool_call_id: call.id, content: TOOL_MARKER });
  }
  const second = await request({
    ...body,
    tool_choice: "none",
    messages: [...messages, assistant, ...results],
  });
  const secondChoice = Array.isArray(second.choices)
    ? second.choices[0]
    : undefined;
  const answer = isRecord(secondChoice) ? secondChoice.message : undefined;
  if (
    !isRecord(answer) ||
    typeof answer.content !== "string" ||
    !answer.content.includes(TOOL_MARKER)
  ) {
    throw new MatrixError("post-tool answer omitted the marker");
  }
  return {
    reasoning_replayed: hasReasoning,
    tool_result_replayed: true,
    turns: 2,
  };
}
