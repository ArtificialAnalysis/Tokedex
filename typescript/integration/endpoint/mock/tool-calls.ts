import { asArray, isRecord } from "@tokedex/llm-replay";

import { responsesCallName } from "../clients/codex-code-mode.ts";

/**
 * Each tool call a response makes, per wire: its name and arguments. A
 * Responses call may be a function call or a custom tool call (Codex's
 * code-mode `exec`, whose arguments are code); a namespaced call is named
 * `namespace.name`.
 */
function toolCalls(wire: string, body: unknown) {
  const calls: { name: unknown; args: unknown }[] = [];
  if (!isRecord(body)) return calls;
  if (wire === "responses") {
    for (const item of asArray(body.output)) {
      const name = responsesCallName(item);
      if (name === undefined || !isRecord(item)) continue;
      calls.push({
        name,
        args: item.type === "custom_tool_call" ? item.input : item.arguments,
      });
    }
  } else if (wire === "chat-completions") {
    for (const choice of asArray(body.choices)) {
      const message = isRecord(choice) ? choice.message : undefined;
      for (const call of asArray(isRecord(message) ? message.tool_calls : [])) {
        if (isRecord(call) && isRecord(call.function)) {
          calls.push({
            name: call.function.name,
            args: call.function.arguments,
          });
        }
      }
    }
  } else if (wire === "messages") {
    for (const block of asArray(body.content)) {
      if (isRecord(block) && block.type === "tool_use") {
        calls.push({ name: block.name, args: block.input });
      }
    }
  } else if (wire === "generate-content") {
    for (const candidate of asArray(body.candidates)) {
      const content = isRecord(candidate) ? candidate.content : undefined;
      for (const part of asArray(isRecord(content) ? content.parts : [])) {
        if (isRecord(part) && isRecord(part.functionCall)) {
          calls.push({
            name: part.functionCall.name,
            args: part.functionCall.args,
          });
        }
      }
    }
  } else {
    throw new Error(`no tool-call reader for wire ${wire}`);
  }
  return calls;
}

export { toolCalls };
