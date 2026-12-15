import { TOOL_MARKER } from "../config/markers.ts";
import {
  answersToolPrompt,
  claudeAgentEvidence,
  codexAgentEvidence,
  containsResult,
  copilotAgentEvidence,
  type EvidenceReading,
  finalClientAnswer,
  renderedText,
  tookToolTurn,
  visibleToolAnswer,
  jsonEvents,
  type JsonValue,
} from "../scenarios/agent-events.ts";
import { clineCommandResults } from "./cline-command-results.ts";
import { isRecord } from "./types.ts";

/** What a headless agent's output shows it did, in order. */
export type AgentStep =
  | { kind: "tool"; ok: boolean; output: string }
  | { kind: "answer"; text: string };

const tool = (ok: boolean, output: unknown): AgentStep => ({
  kind: "tool",
  ok,
  output: renderedText(output),
});
const answer = (value: unknown): AgentStep[] => {
  const words = renderedText(value);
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
      const chunk = renderedText([update.content]);
      const last = steps.at(-1);
      if (last?.kind === "answer") last.text += chunk;
      else steps.push(...answer(chunk));
    }
  }
  return steps;
}

/**
 * Cline's scripted checks can read a text turn before submit_and_exit.
 * For ordinary checks only the completed run_result is authoritative.
 */
function clineSteps(output: string): AgentStep[] {
  const lines = records(output);
  const steps = lines.flatMap((line) => {
    const event = isRecord(line.event) ? line.event : {};
    if (event.type !== "content_end") return [];
    if (event.contentType === "text") return answer(event.text);
    if (event.contentType !== "tool") return [];
    if (event.toolName === "submit_and_exit") return answer(event.output);
    const results = clineCommandResults(event.output);
    return [tool(!event.error && results.length > 0, results.join("\n"))];
  });
  // A missing or empty result must never leave a progress message or
  // submission attempt in the final answer slot.
  const last = lines.at(-1);
  const text =
    last?.type === "run_result" &&
    lines.find((line) => line.type === "run_result") === last &&
    last.finishReason === "completed" &&
    !last.error &&
    typeof last.text === "string"
      ? last.text
      : "";
  return [...steps, { kind: "answer", text }];
}

const stepReaders = new Map<string, (output: string) => AgentStep[]>([
  ["cline", clineSteps],
  ["deepseek-harness", deepseekSteps],
  ["grok-build", grokSteps],
  ["kimi-code", kimiSteps],
  ["mirror", mirrorSteps],
  ["mistral-vibe", vibeSteps],
  ["opencode", opencodeSteps],
  ["pi", piSteps],
]);

/** Mirror exec prints only its answer. A structured ACP transcript never
 * falls back to raw text, even if no answer was recorded. */
function terminalAnswer(agent: string, stdout: string): string | undefined {
  if (agent === "mirror" && !jsonEvents(stdout).some(isRecord)) {
    return visibleToolAnswer(stdout) || undefined;
  }
  const read = stepReaders.get(agent);
  if (!read) return finalClientAnswer(agent, jsonEvents(stdout)) || undefined;
  const step = read(stdout).at(-1);
  if (step?.kind !== "answer") return undefined;
  const value = visibleToolAnswer(step.text);
  return (
    (agent === "cline"
      ? value.replace(/^Submission recorded(?: \((?:un)?verified\))?:\s*/u, "")
      : value) || undefined
  );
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
  // Cline's scripted finish can carry just the marker. Live submissions
  // must answer the same prompt as every other agent.
  const answers = (text: string) =>
    reading === "scripted" && accepts
      ? accepts(text, receipt)
      : answersToolPrompt(text, reading, receipt);
  const tools = steps.flatMap((step, index) =>
    step.kind === "tool" ? [{ ...step, index }] : [],
  );
  const marked = tools.filter(
    (step) =>
      step.ok &&
      (receipt === undefined
        ? step.output.includes(TOOL_MARKER)
        : containsResult(step.output, receipt)),
  );
  const toolIndex = marked.at(-1)?.index ?? -1;
  const last = steps.at(-1);
  return {
    toolObserved: tookToolTurn(
      marked.length,
      tools.length - marked.length,
      reading,
    ),
    finalAnswerObserved:
      toolIndex >= 0 &&
      (reading === "scripted"
        ? steps
            .slice(toolIndex + 1)
            .some((step) => step.kind === "answer" && answers(step.text))
        : last?.kind === "answer" && answers(last.text)),
  };
}

/** Read only completed client events. The witness for a strict run must
 * independently bind the UUID to the program the agent wrote and ran. */
function ordinaryToolEvidence(
  agent: string,
  stdout: string,
  receipt: string,
  reading: "live" | "uuid" = "live",
) {
  const read = stepReaders.get(agent);
  if (read)
    return headlessAgentEvidence(read(stdout), undefined, reading, receipt);
  const events = jsonEvents(stdout);
  if (agent === "claude-code")
    return claudeAgentEvidence(events, reading, receipt);
  if (agent === "codex") return codexAgentEvidence(events, reading, receipt);
  if (agent === "copilot")
    return copilotAgentEvidence(events, reading, receipt);
  throw new Error("Unknown coding agent: " + agent);
}

function ordinaryToolResult(agent: string, stdout: string, value: string) {
  const evidence = ordinaryToolEvidence(agent, stdout, value, "uuid");
  return evidence.toolObserved && evidence.finalAnswerObserved;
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
  ordinaryToolEvidence,
  ordinaryToolResult,
  terminalAnswer,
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
