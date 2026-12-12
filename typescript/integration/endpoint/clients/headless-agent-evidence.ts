import { TOOL_MARKER } from "../config/markers.ts";
import {
  answersToolPrompt,
  type EvidenceReading,
  tookToolTurn,
  jsonEvents,
  type JsonValue,
} from "../scenarios/agent-events.ts";
import { isRecord } from "./types.ts";

/** What a headless agent's output shows it did, in order. */
export type AgentStep =
  | { kind: "tool"; ok: boolean; output: string }
  | { kind: "answer"; text: string };

/** A string, or the text parts of a content array, joined. */
function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) =>
      typeof part === "string"
        ? part
        : isRecord(part) && typeof part.text === "string"
          ? part.text
          : "",
    )
    .join("");
}

const tool = (ok: boolean, output: unknown): AgentStep => ({
  kind: "tool",
  ok,
  output: text(output) || (output === undefined ? "" : JSON.stringify(output)),
});
const answer = (value: unknown): AgentStep[] => {
  const words = text(value);
  return words === "" ? [] : [{ kind: "answer", text: words }];
};
const records = (output: string) =>
  jsonEvents(output).filter((event) => isRecord(event));

/** OpenCode's `run --format json` events. */
function opencodeSteps(output: string): AgentStep[] {
  return records(output).flatMap((event) => {
    const part = isRecord(event.part) ? event.part : {};
    const state = isRecord(part.state) ? part.state : {};
    if (event.type === "tool_use") {
      if (state.status !== "completed" && state.status !== "error") return [];
      return [tool(state.status === "completed", state.output)];
    }
    return event.type === "text" ? answer(part.text) : [];
  });
}

/** Pi's `--mode json` events. */
function piSteps(output: string): AgentStep[] {
  return records(output).flatMap((event) => {
    if (event.type === "tool_execution_end") {
      const result = isRecord(event.result) ? event.result : {};
      return [tool(event.isError !== true, result.content)];
    }
    const message = isRecord(event.message) ? event.message : {};
    return event.type === "message_end" && message.role === "assistant"
      ? answer(message.content)
      : [];
  });
}

/** Grok Build's `--output-format stream-json` events. */
function grokSteps(output: string): AgentStep[] {
  return records(output).flatMap((event) => {
    if (event.type === "tool_call" && event.subtype === "completed") {
      // Grok can answer a request to cat the file with its Read tool.
      // Only the returned text can prove the receipt, never a path or argument.
      const calls = isRecord(event.tool_call) ? event.tool_call : {};
      const read = isRecord(calls.readToolCall)
        ? calls.readToolCall
        : undefined;
      const call = read ?? calls.shellToolCall;
      const result = isRecord(call) && isRecord(call.result) ? call.result : {};
      const success = isRecord(result.success) ? result.success : undefined;
      const value = read === undefined ? success?.stdout : success?.content;
      return [tool(typeof value === "string", value)];
    }
    if (event.type === "assistant")
      return answer(isRecord(event.message) ? event.message.content : "");
    return event.type === "result" ? answer(event.result) : [];
  });
}

/** Kimi Code's `--output-format stream-json` messages. */
function kimiSteps(output: string): AgentStep[] {
  return records(output).flatMap((event) => {
    if (event.role === "tool") return [tool(true, event.content)];
    return event.role === "assistant" ? answer(event.content) : [];
  });
}

/** Mistral Vibe's `--output json` entries: one JSON array. */
function vibeSteps(output: string): AgentStep[] {
  let entries: unknown;
  try {
    entries = JSON.parse(output.slice(output.indexOf("[")));
  } catch {
    return [];
  }
  return (Array.isArray(entries) ? entries : [])
    .filter(isRecord)
    .flatMap((entry) => {
      if (entry.type === "effect") {
        const state = isRecord(entry.state) ? entry.state : {};
        const stdout = isRecord(state.output) ? state.output.stdout : undefined;
        if (state.status !== "completed" && state.status !== "failed")
          return [];
        return [tool(state.status === "completed", state.outputText ?? stdout)];
      }
      return entry.type === "message" && entry.role === "assistant"
        ? answer(entry.content)
        : [];
    });
}

/** DeepSeek Harness's `headless --json` events. */
function deepseekSteps(output: string): AgentStep[] {
  return records(output).flatMap((event) => {
    if (event.type === "tool_result")
      return [tool(event.status === "completed", event.result)];
    return event.type === "text" || event.type === "final"
      ? answer(event.text)
      : [];
  });
}

/**
 * Mirror's ACP session updates. A shell call opens with a tool_call that
 * carries its input and ends with a tool_call_update; Mirror's own task
 * entries carry no input. The answer streams in chunks.
 */
function mirrorSteps(output: string): AgentStep[] {
  const calls = new Set<string>();
  const steps: AgentStep[] = [];
  for (const message of records(output)) {
    const params = isRecord(message.params) ? message.params : {};
    const update = isRecord(params.update) ? params.update : {};
    const id = String(update.toolCallId);
    if (update.sessionUpdate === "tool_call" && update.rawInput !== undefined)
      calls.add(id);
    if (
      update.sessionUpdate === "tool_call_update" &&
      calls.has(id) &&
      (update.status === "completed" || update.status === "failed")
    ) {
      const content = Array.isArray(update.content) ? update.content : [];
      steps.push(
        tool(
          update.status === "completed",
          content.map((entry) => (isRecord(entry) ? entry.content : entry)),
        ),
      );
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      const chunk = text([update.content]);
      const last = steps.at(-1);
      if (last?.kind === "answer") last.text += chunk;
      else steps.push(...answer(chunk));
    }
  }
  return steps;
}

/**
 * Cline's `--json` events. Cline ends its run with its finish tool,
 * submit_and_exit. A model may answer in that tool's submission or in a text
 * turn before it.
 */
function clineSteps(output: string): AgentStep[] {
  return records(output).flatMap((line) => {
    if (line.type === "run_result") return answer(line.text);
    const event = isRecord(line.event) ? line.event : {};
    if (event.type !== "content_end") return [];
    if (event.contentType === "text") return answer(event.text);
    if (event.contentType !== "tool") return [];
    if (event.toolName === "submit_and_exit") return answer(event.output);
    const results = (Array.isArray(event.output) ? event.output : []).filter(
      isRecord,
    );
    return [
      tool(
        results.length > 0 && results.every((result) => result.success),
        results.map((result) => text(result.result)).join("\n"),
      ),
    ];
  });
}

/**
 * Whether the steps hold the tool turn, one successful run printing the tool
 * marker as `reading` takes it, and after it an answer the cell accepts.
 */
function headlessAgentEvidence(
  steps: readonly AgentStep[],
  accepts?: (answer: string, receipt?: string) => boolean,
  reading: EvidenceReading = "scripted",
  receipt?: string,
) {
  const answers = (text: string) =>
    accepts?.(text, receipt) ?? answersToolPrompt(text, reading, receipt);
  const tools = steps.flatMap((step, index) =>
    step.kind === "tool" ? [{ ...step, index }] : [],
  );
  const marked = tools.filter(
    (step) =>
      step.ok &&
      (receipt === undefined
        ? step.output.includes(TOOL_MARKER)
        : step.output.split(/\s+/u).includes(receipt)),
  );
  const toolIndex = marked.at(-1)?.index ?? -1;
  return {
    toolObserved: tookToolTurn(
      marked.length,
      tools.length - marked.length,
      reading,
    ),
    finalAnswerObserved:
      toolIndex >= 0 &&
      steps
        .slice(toolIndex + 1)
        .some((step) => step.kind === "answer" && answers(step.text)),
  };
}

/** The steps as client events for the bounded failure evidence. */
function stepEvents(steps: readonly AgentStep[]): JsonValue[] {
  return steps.map((step) =>
    step.kind === "tool"
      ? { type: "tool", subtype: step.ok ? "ok" : "failed", text: step.output }
      : { type: "agent_message", text: step.text },
  );
}

export {
  clineSteps,
  deepseekSteps,
  grokSteps,
  headlessAgentEvidence,
  kimiSteps,
  mirrorSteps,
  opencodeSteps,
  piSteps,
  stepEvents,
  vibeSteps,
};
