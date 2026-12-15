import { TOOL_MARKER } from "../config/markers.ts";

export type JsonRecord = Record<string, unknown>;
export type JsonValue =
  null | boolean | number | string | JsonValue[] | JsonRecord;

export type ClientEvent = {
  type?: string;
  subtype?: string;
  item?: ClientEventItem;
  data?: ClientEventData;
  message?: ClientEventMessage;
  usage?: ClientEventUsage;
  error?: ClientEventError;
  text?: string;
  compact_metadata?: JsonRecord;
};

export type ClientEventItem = {
  type?: string;
  command?: string;
  message?: string;
  text?: string;
  content?: string;
  exit_code?: number;
  aggregated_output?: string;
  output?: string;
};

export type ClientEventData = {
  type?: string;
  message?: ClientEventMessage;
  success?: boolean;
  compacted?: boolean;
  compactionCount?: number;
  usage?: ClientEventUsage;
};

export type ClientEventMessage =
  | string
  | {
      content?: unknown[];
      usage?: ClientEventUsage;
    };

export type ClientEventUsage = {
  input_tokens?: number;
  output_tokens?: number;
  [field: string]: unknown;
};
export type ClientEventError = { message?: string };

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function messageContent(value: unknown): unknown[] {
  return isRecord(value) && Array.isArray(value.content) ? value.content : [];
}

function messageUsage(value: unknown): ClientEventUsage | undefined {
  return isRecord(value) ? projectUsage(value.usage) : undefined;
}

function projectUsage(value: unknown): ClientEventUsage | undefined {
  if (!isRecord(value)) return undefined;
  const {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    ...other
  } = value;
  return {
    ...other,
    ...(typeof inputTokens === "number" ? { input_tokens: inputTokens } : {}),
    ...(typeof outputTokens === "number"
      ? { output_tokens: outputTokens }
      : {}),
  };
}

function optionalString(
  record: JsonRecord | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  return typeof value === "string" ? value : undefined;
}

function projectMessage(value: unknown): ClientEventMessage | undefined {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return undefined;
  const content = Array.isArray(value.content) ? value.content : undefined;
  return { content, usage: projectUsage(value.usage) };
}

function projectClientEvent(value: unknown): ClientEvent {
  const record = isRecord(value) ? value : {};
  const item = isRecord(record.item)
    ? {
        aggregated_output: optionalString(record.item, "aggregated_output"),
        command: optionalString(record.item, "command"),
        content: optionalString(record.item, "content"),
        exit_code:
          typeof record.item.exit_code === "number"
            ? record.item.exit_code
            : undefined,
        message: optionalString(record.item, "message"),
        output: optionalString(record.item, "output"),
        text: optionalString(record.item, "text"),
        type: optionalString(record.item, "type"),
      }
    : undefined;
  const data = isRecord(record.data)
    ? {
        compacted:
          typeof record.data.compacted === "boolean"
            ? record.data.compacted
            : undefined,
        compactionCount:
          typeof record.data.compactionCount === "number"
            ? record.data.compactionCount
            : undefined,
        message: projectMessage(record.data.message),
        success:
          typeof record.data.success === "boolean"
            ? record.data.success
            : undefined,
        type: optionalString(record.data, "type"),
        usage: projectUsage(record.data.usage),
      }
    : undefined;
  return {
    compact_metadata: isRecord(record.compact_metadata)
      ? record.compact_metadata
      : undefined,
    data,
    error: isRecord(record.error)
      ? { message: optionalString(record.error, "message") }
      : undefined,
    item,
    message: projectMessage(record.message),
    subtype: optionalString(record, "subtype"),
    text: optionalString(record, "text"),
    type: optionalString(record, "type"),
    usage: projectUsage(record.usage),
  };
}

function jsonEvents(output: string): JsonValue[] {
  return output.split(/\r?\n/u).flatMap((line) => {
    try {
      // Preserve every valid JSON value in the bounded raw diagnostic tail.
      // Event-specific projections below decide which fields they understand;
      // an unfamiliar vendor event must not disappear from the evidence.
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

function eventLabel(event: JsonValue): string {
  const projectedEvent = projectClientEvent(event);
  const nestedType = projectedEvent.item?.type ?? projectedEvent.data?.type;
  return [projectedEvent.type, projectedEvent.subtype, nestedType]
    .filter((value, index, values) => value && values.indexOf(value) === index)
    .join(":");
}

/**
 * What a client that never compacted did, from its own stream, run by run:
 * how many of its invocations each ended on a successful result of their
 * own, whether anything it ran reported an error or failure, and whether it
 * ever began a compaction or summary. A client limitation stands on this,
 * not on a missing event alone.
 */
function clientLimitationEvidence(
  invocations: readonly JsonValue[][],
  recoveries: number,
) {
  const errorBearing = (event: JsonValue) =>
    JSON.stringify(event).includes('"is_error":true');
  // Each invocation's own last result is its end; one elsewhere cannot stand in for it.
  const succeeded = (events: readonly JsonValue[]) => {
    const results = events.filter(
      (event) => projectClientEvent(event).type === "result",
    );
    const last = results.at(-1);
    if (last === undefined) return false;
    const projected = projectClientEvent(last);
    return (
      (projected.subtype === undefined || projected.subtype === "success") &&
      !results.some(errorBearing)
    );
  };
  const events = invocations.flat();
  const projectedEvents = events.map(projectClientEvent);
  return {
    runs: invocations.length,
    recoveries,
    successful_runs: invocations.filter(succeeded).length,
    errored: events.some(
      (event, index) =>
        errorBearing(event) ||
        projectedEvents[index]?.data?.success === false ||
        /error|fail/iu.test(eventLabel(event)),
    ),
    compaction_attempted: projectedEvents.some(
      (event) =>
        /compact|summar/iu.test(eventLabel(event)) ||
        event.compact_metadata !== undefined ||
        event.data?.compacted === true ||
        Number(event.data?.compactionCount ?? 0) > 0,
    ),
  };
}

function boundedClientEvidence(
  client: string,
  message: string,
  events: JsonValue[],
  /** What the client was seen to complete before this failure, as positive evidence. */
  completed: Readonly<Record<string, boolean>> = {},
  limitation?: ReturnType<typeof clientLimitationEvidence>,
) {
  const projectedEvents = events.map(projectClientEvent);
  const usage = projectedEvents
    .map((event) => event?.usage ?? event?.data?.usage)
    .filter((value) => value !== undefined)
    .at(-1);
  const labels = events.map(eventLabel).filter(Boolean);
  const eventCounts = Object.fromEntries(
    Object.entries(Object.groupBy(labels, (label) => label)).map(
      ([label, entries]) => [label, (entries ?? []).length],
    ),
  );
  // The first few error-labelled events, so a red cell names the client's
  // own complaint (a sandbox it could not build, a provider it refused)
  // rather than only the shape of the stream around it. Client output is
  // already secret-redacted before it reaches here.
  const errorMessages = projectedEvents
    .filter((event) => eventLabel(event).includes("error"))
    .map(
      (event) =>
        event?.item?.message ??
        event?.error?.message ??
        messageText(event?.data?.message) ??
        messageText(event?.message),
    )
    .filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    .slice(0, 3)
    .map((value) => value.slice(0, 240));
  // The model's own final words, for the same reason: a turn that answered
  // in prose instead of calling its tool is only explicable from the prose.
  const agentMessages = projectedEvents
    .filter((event) => eventLabel(event).includes("agent_message"))
    .map((event) => event?.item?.text ?? event?.item?.content ?? event?.text)
    .filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    .slice(-2)
    .map((value) => value.slice(0, 240));
  // The last few events verbatim, each bounded, for the case the labels
  // cannot explain: a client that ran its tool under an item shape the
  // evidence does not recognise. Client output is secret-redacted upstream.
  const rawTail = events
    .slice(-8)
    .map((event) => JSON.stringify(event).slice(0, 400));
  return JSON.stringify({
    client,
    message,
    event_count: events.length,
    event_counts: eventCounts,
    ...(Object.keys(completed).length > 0 ? { completed } : {}),
    ...(limitation === undefined ? {} : { limitation }),
    final_event_labels: labels.slice(-30),
    ...(errorMessages.length > 0 ? { error_messages: errorMessages } : {}),
    ...(agentMessages.length > 0 ? { agent_messages: agentMessages } : {}),
    raw_tail: rawTail,
    usage,
  });
}

/** A repeated run can invalidate a scripted turn even when the answer is correct. */
function toolTurnFailureEvidence(
  client: string,
  events: JsonValue[],
  evidence: { toolObserved: boolean; finalAnswerObserved: boolean },
) {
  const { toolObserved, finalAnswerObserved } = evidence;
  return boundedClientEvidence(
    client,
    toolObserved
      ? "The tool returned the expected result, but the subsequent answer was missing or incorrect."
      : finalAnswerObserved
        ? "The final answer was correct, but the tool turn did not meet the execution requirements."
        : "The required tool turn was missing or invalid.",
    events,
    { tool_turn: toolObserved, final_answer: finalAnswerObserved },
  );
}

function hasCompletedUsage(events: JsonValue[]) {
  const projectedEvents = events.map(projectClientEvent);
  return projectedEvents.some(
    (event) =>
      event?.type === "turn.completed" &&
      Number(event?.usage?.input_tokens ?? 0) > 0,
  );
}

function hasProviderUsage(events: JsonValue[]) {
  return events.map(projectClientEvent).some((event) => {
    const usage =
      event.usage ?? messageUsage(event.message) ?? event.data?.usage;
    return (
      usage !== undefined &&
      Object.entries(usage).some(
        ([key, value]) =>
          /input|prompt|total/iu.test(key) &&
          typeof value === "number" &&
          value > 0,
      )
    );
  });
}

/**
 * Whether text answers the tool prompt (scenarios/prompts.ts): the tool
 * marker and the statement that 97 is prime, as "97 is prime" or "97 is a
 * prime". Every agent client's final-answer check and the fixture generator's
 * post-tool filter use it. Callers may pass JSON text, where the answer can
 * follow an escaped newline ("\\n97"), so there is no leading word boundary;
 * the lookbehind still rejects "197". Widen it only on live evidence.
 */
function isPostToolAnswer(text: string) {
  return (
    text.includes(TOOL_MARKER) && /(?<!\d)97 is (?:a )?prime\b/iu.test(text)
  );
}

/**
 * How strictly a run is read. A fixture's model is scripted, so `scripted`
 * takes exactly one tool run and the prompt's own words. A real model
 * (`live`, the coding-agent sweep) may run the tool again, recover from a
 * failed call, or word its answer its own way: it must have printed the
 * marker and then answered with it. UUID evidence additionally needs
 * an independent witness of the file contents and execution.
 */
export type EvidenceReading = "scripted" | "live" | "uuid";

/** Some Chat hosts put a reasoning block in the assistant text. It can
 * quote the receipt even when the final answer guesses a different value. */
function visibleToolAnswer(text: string) {
  const answer = text.split(/<\/(?:reasoning|think|thinking)>/iu).at(-1)!;
  return /<(?:reasoning|think|thinking)\b/iu.test(answer) ? "" : answer.trim();
}

/** Only rendered text blocks can be credited to the assistant. In particular
 * a thinking block may also have a text field, and tool inputs can quote it. */
function renderedText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      if (
        !isRecord(part) ||
        (part.type !== undefined &&
          part.type !== "text" &&
          part.type !== "output_text")
      )
        return "";
      return optionalString(part, "text") ?? "";
    })
    .join("");
}

/** A result event takes precedence over progress text. Usage events after
 * the last message do not count as answers. Never inspect serialized events. */
function finalClientAnswer(agent: string, events: readonly JsonValue[]) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (!isRecord(event)) continue;
    if (agent === "codex" && event.type === "turn.failed") return "";
    if (
      agent === "codex" &&
      event.type === "item.completed" &&
      isRecord(event.item) &&
      event.item.type === "agent_message" &&
      event.item.phase !== "commentary"
    ) {
      return visibleToolAnswer(
        renderedText(event.item.text ?? event.item.content),
      );
    }
    if (agent === "claude-code" && !event.parent_tool_use_id) {
      if (event.type === "result") {
        if (
          event.is_error === true ||
          (event.subtype !== undefined && event.subtype !== "success")
        )
          return "";
        // A successful status-only footer leaves the last assistant message
        // visible. Any supplied result, including an empty one, supersedes it.
        if (
          !Object.hasOwn(event, "result") &&
          (event.is_error === false || event.subtype === "success")
        )
          continue;
        return visibleToolAnswer(renderedText(event.result));
      }
      if (event.type === "assistant" && isRecord(event.message))
        return visibleToolAnswer(renderedText(event.message.content));
    }
    if (
      agent === "copilot" &&
      (event.type === "assistant.message" || event.type === "result")
    ) {
      const data = isRecord(event.data) ? event.data : {};
      if (data.parentToolCallId) continue;
      if (
        event.type === "result" &&
        typeof event.exitCode === "number" &&
        event.exitCode !== 0
      )
        return "";
      const content = data.content ?? event.result;
      if (event.type === "assistant.message" || typeof content === "string")
        return visibleToolAnswer(renderedText(content));
    }
  }
  return undefined;
}

function plainAnswer(text: string) {
  return visibleToolAnswer(text).replace(/\\+_/gu, "_").replace(/[*`]/gu, "");
}

function uuidAnswer(text: string, receipt: string) {
  const plain = plainAnswer(text);
  const ids = plain.match(
    /(?<![\da-f])[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?![\da-f])/giu,
  );
  if (!ids?.includes(receipt) || !containsResult(plain, receipt))
    return "missing";
  return ids.every((id) => id === receipt) ? "match" : "conflict";
}

function answersToolPrompt(
  text: string,
  reading: EvidenceReading,
  receipt?: string,
) {
  if (reading === "scripted") return isPostToolAnswer(text);
  if (reading === "uuid")
    return receipt !== undefined && uuidAnswer(text, receipt) === "match";
  const plain = plainAnswer(text);
  if (receipt === undefined) {
    if (!plain.includes(TOOL_MARKER)) return false;
  } else {
    // A model may format the random number with thousands separators.
    // Quoting it and then giving a different answer must not pass.
    const numbers = plain.match(
      /(?<!\d)(?:\d{1,3}(?:,\d{3}){2,}|\d{6,})(?!\d)/gu,
    );
    if (!numbers?.every((number) => number.replaceAll(",", "") === receipt))
      return false;
  }
  return (
    /(?<!\d)97\b[^.]{0,60}\bprime\b/iu.test(plain) &&
    !/(?<!\d)97\b[^.]{0,60}(?:(?:\bnot\b|n['’]t\b)[^.]{0,30}\bprime\b|\bcomposite\b|\bprime\b[^.]{0,20}\bfalse\b)/iu.test(
      plain,
    )
  );
}

/** Match a result token, never a tool argument or a fragment of a longer id. */
function containsResult(output: string, receipt: string) {
  return output.split(/[^a-z0-9_-]+/iu).includes(receipt);
}

/** Whether the marker's tool runs are the ones the reading takes. */
function tookToolTurn(
  markerRuns: number,
  otherRuns: number,
  reading: EvidenceReading,
) {
  return reading !== "scripted"
    ? markerRuns > 0
    : markerRuns === 1 && otherRuns === 0;
}

function codexAgentEvidence(
  events: JsonValue[],
  reading: EvidenceReading = "scripted",
  receipt?: string,
) {
  const projectedEvents = events.map(projectClientEvent);
  const toolIndexes = projectedEvents.flatMap((event, index) => {
    if (
      event.type !== "item.completed" ||
      event.item?.type !== "command_execution" ||
      event.item.exit_code !== 0
    )
      return [];
    const output = event.item.aggregated_output ?? event.item.output;
    // Codex can report empty event stdout for a successful marker printf.
    // Only that exact command can supply the missing output evidence.
    const markerObserved =
      receipt !== undefined
        ? containsResult(output ?? "", receipt)
        : output?.includes(TOOL_MARKER) ||
          (output === "" &&
            event.item.command === `/bin/bash -lc 'printf ${TOOL_MARKER}'`);
    return markerObserved ? [index] : [];
  });
  const toolIndex = toolIndexes.at(-1) ?? -1;
  return {
    toolObserved: tookToolTurn(
      toolIndexes.length,
      projectedEvents.filter(
        (event) =>
          event.type === "item.completed" &&
          event.item?.type === "command_execution" &&
          event.item.exit_code !== 0,
      ).length,
      reading,
    ),
    finalAnswerObserved:
      toolIndex >= 0 &&
      answersToolPrompt(
        finalClientAnswer("codex", events.slice(toolIndex + 1)) ?? "",
        reading,
        receipt,
      ),
  };
}

function claudeAgentEvidence(
  events: JsonValue[],
  reading: EvidenceReading = "scripted",
  receipt?: string,
) {
  const projectedEvents = events.map(projectClientEvent);
  const blocks = (event: ClientEvent) =>
    typeof event.message === "object" &&
    event.message !== null &&
    Array.isArray(event.message.content)
      ? event.message.content
      : messageContent(event.data?.message);
  const calls = new Set<string | undefined>();
  let toolUses = 0;
  const toolResultIndexes: number[] = [];
  for (const [index, event] of projectedEvents.entries()) {
    for (const block of blocks(event)) {
      if (!isRecord(block)) continue;
      if (event.type === "assistant" && block.type === "tool_use") {
        if (
          block.name !== "Bash" &&
          !(reading === "live" && block.name === "Read")
        )
          continue;
        const command = isRecord(block.input)
          ? optionalString(block.input, "command")
          : undefined;
        if (receipt === undefined && !command?.includes(TOOL_MARKER)) continue;
        calls.add(optionalString(block, "id"));
        toolUses++;
      }
      if (
        event.type === "user" &&
        block.type === "tool_result" &&
        calls.delete(optionalString(block, "tool_use_id")) &&
        block.is_error !== true
      ) {
        const value = renderedText(block.content);
        if (
          receipt === undefined
            ? value.includes(TOOL_MARKER)
            : containsResult(value, receipt)
        )
          toolResultIndexes.push(index);
      }
    }
  }
  const toolResultIndex = toolResultIndexes.at(-1) ?? -1;
  return {
    toolObserved:
      toolResultIndexes.length > 0 &&
      tookToolTurn(toolUses, toolResultIndexes.length - 1, reading),
    finalAnswerObserved:
      toolResultIndex >= 0 &&
      answersToolPrompt(
        finalClientAnswer("claude-code", events.slice(toolResultIndex + 1)) ??
          "",
        reading,
        receipt,
      ),
    compactionObserved: projectedEvents.some(
      (event) =>
        event.subtype === "compact_boundary" ||
        event.type === "compact_boundary" ||
        event.compact_metadata !== undefined,
    ),
  };
}

function completedCopilotCompaction(events: readonly JsonValue[]) {
  return events.some(
    (event) =>
      isRecord(event) &&
      event.type === "session.compaction_complete" &&
      isRecord(event.data) &&
      event.data.success === true,
  );
}

function copilotAgentEvidence(
  events: JsonValue[],
  reading: EvidenceReading = "scripted",
  receipt?: string,
) {
  const projectedEvents = events.map(projectClientEvent);
  const toolIndexes = events.flatMap((event, index) => {
    if (!isRecord(event) || !isRecord(event.data)) return [];
    const result = event.data.result;
    const output =
      typeof result === "string"
        ? result
        : isRecord(result)
          ? result.content
          : undefined;
    return projectedEvents[index].type === "tool.execution_complete" &&
      projectedEvents[index].data?.success !== false &&
      typeof output === "string" &&
      (receipt === undefined
        ? output.includes(TOOL_MARKER)
        : containsResult(output, receipt))
      ? [index]
      : [];
  });
  const toolIndex = toolIndexes.at(-1) ?? -1;
  return {
    toolObserved: tookToolTurn(toolIndexes.length, 0, reading),
    finalAnswerObserved:
      toolIndex >= 0 &&
      answersToolPrompt(
        finalClientAnswer("copilot", events.slice(toolIndex + 1)) ?? "",
        reading,
        receipt,
      ),
    compactionObserved: completedCopilotCompaction(events),
  };
}

export {
  containsResult,
  finalClientAnswer,
  renderedText,
  visibleToolAnswer,
  answersToolPrompt,
  uuidAnswer,
  boundedClientEvidence,
  clientLimitationEvidence,
  claudeAgentEvidence,
  codexAgentEvidence,
  completedCopilotCompaction,
  copilotAgentEvidence,
  eventLabel,
  hasCompletedUsage,
  hasProviderUsage,
  isPostToolAnswer,
  jsonEvents,
  tookToolTurn,
  toolTurnFailureEvidence,
};
