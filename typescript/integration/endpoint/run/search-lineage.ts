import { createHash } from "node:crypto";
import { isRecord } from "../clients/types.ts";
import { renderedText } from "../scenarios/agent-events.ts";
import type { TargetAnswer } from "./request-budget.ts";

type Frame = Record<string, unknown>;
const records = (x: unknown): Frame[] =>
  Array.isArray(x) ? x.filter(isRecord) : [];
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const reply = (s: string) => digest(s.trim().replace(/\s+/gu, " "));

// Only retain digests in memory. Do not include tool arguments, call IDs,
// provider text or query hashes in the persisted diagnostics.
export type SearchLineage = {
  call?: string;
  secondary?: { query: string; answer: string };
  result?: { call: string; query: string; answer: string };
  next?: string;
  trail?: string[];
};

export function lineageDiagnostics(lineage?: SearchLineage) {
  return {
    clientSearchCalls: Number(Boolean(lineage?.call)),
    secondarySearch: Boolean(lineage?.secondary),
    clientSearchResults: Number(Boolean(lineage?.result)),
  };
}

function webSearch(item: Frame) {
  if (item.name !== "WebSearch") return;
  let input: unknown, id: unknown;
  if (item.type === "tool_use") {
    input = item.input;
    id = item.id;
  } else if (
    item.type === "function_call" &&
    typeof item.arguments === "string"
  ) {
    try {
      input = JSON.parse(item.arguments);
    } catch {
      return;
    }
    id = item.call_id;
  }
  if (!isRecord(input) || typeof id !== "string" || !id) return;
  const query = input.search_term ?? input.query;
  if (typeof query !== "string" || !query.trim()) return;
  return { id, query, call: digest(JSON.stringify([id, query])) };
}

const messagesPrompt = "Perform a web search for the query: ";
const responsesPrompt =
  "Search the web for the following query and return a concise answer with sources:\n";

// The two pinned clients send different WebSearch wrappers. Match only
// the actual tool result immediately following the replayed call.
function returned(
  item: Frame | undefined,
  result: Frame | undefined,
  responses: boolean,
) {
  if (
    !item ||
    !result ||
    result.is_error === true ||
    (result.status !== undefined && result.status !== "completed")
  )
    return;
  const use = webSearch(item);
  if (!use) return;
  const { id, call, query } = use;
  let output: string;
  if (responses) {
    if (
      item.type !== "function_call" ||
      result.type !== "function_call_output" ||
      result.call_id !== id ||
      typeof result.output !== "string"
    )
      return;
    const prefix = "Title: Web search results\nContent: ";
    const text = result.output.trimEnd();
    if (!text.startsWith(prefix) || !text.endsWith("\n---")) return;
    output = text.slice(prefix.length, -4);
  } else {
    if (
      item.type !== "tool_use" ||
      result.type !== "tool_result" ||
      result.tool_use_id !== id
    )
      return;
    const text = renderedText(result.content);
    const prefix = 'Web search results for query: "' + query + '"\n\n';
    if (!text.startsWith(prefix)) return;
    output = text
      .slice(prefix.length)
      .replace(
        /\n\nREMINDER: You MUST include the sources above in your response to the user using markdown hyperlinks\.(?:\s*<system-reminder>.*<\/system-reminder>)?\s*$/su,
        "",
      );
  }
  if (output.trim())
    return { call, query: digest(query), answer: reply(output) };
}

function toolId(item?: Frame) {
  if (
    item?.type === "tool_use" &&
    typeof item.id === "string" &&
    item.id &&
    typeof item.name === "string"
  )
    return digest(JSON.stringify([item.id, item.name]));
  return;
}

// The parent can use another tool before answering. Walk back only across
// paired tool exchanges, never across a new user prompt or another search.
function history(
  messages: Frame[],
  content: Frame[],
): SearchLineage | undefined {
  const trail: string[] = [];
  for (let i = messages.length - 1; i > 0; i -= 2) {
    // Claude Code can append its token counter to a tool exchange. Skip
    // that exact marker only. Other system and user turns break the chain.
    const marker = messages[i]!;
    if (
      marker.role === "system" &&
      typeof marker.content === "string" &&
      (/^<total_tokens>[0-9]+ tokens left<\/total_tokens>$/u.test(
        marker.content,
      ) ||
        /^<system-reminder>\n<total_tokens>[0-9]+ tokens left<\/total_tokens>\n<\/system-reminder>$/u.test(
          marker.content,
        ))
    )
      i--;
    if (i < 1) return;
    const prior = messages[i - 1]!;
    const last = messages[i]!;
    if (prior.role !== "assistant" || last.role !== "user") return;
    const call = records(prior.content).at(-1);
    const key = toolId(call);
    if (!key || !call) return;
    const outputs = records(last.content);
    const result = outputs[0];
    if (result?.type !== "tool_result" || result.tool_use_id !== call.id)
      return;
    if (
      outputs
        .slice(1)
        .some(
          (block) =>
            block.type !== "text" ||
            typeof block.text !== "string" ||
            !/^\s*<system-reminder>.*<\/system-reminder>\s*$/su.test(
              block.text,
            ),
        )
    )
      return;
    if (call.name === "WebSearch") {
      const verified = returned(call, result, false);
      if (verified)
        return { result: verified, trail, next: toolId(content.at(-1)) };
      return;
    }
    trail.unshift(key);
  }
  return;
}

export function finalAssistant(item: Frame) {
  return (
    item.type === "message" &&
    item.role === "assistant" &&
    item.phase !== "commentary"
  );
}

// Grok Build wraps every assistant output_text from its secondary request
// in one WebSearch result, including any preamble. It separates parts with
// newlines. Only this wrapper uses the whole transcript; the final answer
// and its search evidence are still checked on the answer message.
function grokSearchResult(output: Frame[]) {
  return output
    .flatMap((item) =>
      item.type === "message" && item.role === "assistant"
        ? records(item.content)
        : [],
    )
    .flatMap((part) =>
      part.type === "output_text" && typeof part.text === "string"
        ? [part.text]
        : [],
    )
    .join("\n");
}

// Claude Code renders a Links list for each hosted result, interleaved
// with the helper's text. Reconstruct that wrapper rather than trusting a
// matching final line or discarding the sources supplied to the parent.
function claudeSearchResult(content: Frame[]) {
  const parts: string[] = [];
  let text = "";
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string")
      text += block.text;
    if (block.type !== "web_search_tool_result") continue;
    if (!Array.isArray(block.content)) return "";
    const links = records(block.content).map(({ title, url }) => ({
      title,
      url,
    }));
    parts.push(text, "Links: " + JSON.stringify(links));
    text = "";
  }
  if (!text.trim()) return "";
  return [...parts, text].join("\n\n");
}

export function searchLineage(
  body: unknown,
  response: unknown,
): SearchLineage | undefined {
  if (!isRecord(body) || !isRecord(response)) return;
  const tools = records(body.tools);
  const messages = records(body.messages);
  const output = records(response.output);
  const content = records(response.content);
  if (
    tools.length === 1 &&
    typeof tools[0]?.type === "string" &&
    tools[0].type.startsWith("web_search")
  ) {
    const responses = typeof body.input === "string";
    const prompt = responses
      ? String(body.input)
      : messages.length === 1 && messages[0]?.role === "user"
        ? renderedText(messages[0].content)
        : "";
    const prefix = responses ? responsesPrompt : messagesPrompt;
    const text = responses
      ? grokSearchResult(output)
      : claudeSearchResult(content);
    if (
      prompt.startsWith(prefix) &&
      prompt.length > prefix.length &&
      text.trim()
    ) {
      return {
        secondary: {
          query: digest(prompt.slice(prefix.length)),
          answer: reply(text),
        },
      };
    }
  }
  const call = tools.some((tool) => tool.name === "WebSearch")
    ? webSearch((output.length ? output : content).at(-1) ?? {})?.call
    : undefined;
  if (call) return { call };
  const input = records(body.input);
  if (input.length) {
    const result = returned(input.at(-2), input.at(-1), true);
    return result ? { result } : undefined;
  }
  return history(messages, content);
}

/** Match the parent call, hosted request and returned result on successive
 * turns. Require every later tool exchange to carry the same result. */
export function linkedSearch(
  turns: readonly TargetAnswer[],
  final: TargetAnswer,
): TargetAnswer | undefined {
  const result = final.searchLineage?.result;
  const trail = final.searchLineage?.trail ?? [];
  const index = turns.indexOf(final) - trail.length;
  if (!result || index < 2) return;
  const origin = turns[index - 2]!;
  const hosted = turns[index - 1]!;
  const parent = (turn: TargetAnswer) =>
    turn.completed &&
    turn.terminal === "success" &&
    turn.agentRequest?.automatic &&
    turn.agentRequest.api === final.agentRequest?.api &&
    turn.route.deployment === final.route.deployment;
  if (!parent(origin) || !parent(final)) return;
  for (const [step, key] of trail.entries()) {
    const turn = turns[index + step]!;
    const earlier = turn.searchLineage;
    if (
      !parent(turn) ||
      earlier?.next !== key ||
      earlier.result?.call !== result.call ||
      earlier.result.answer !== result.answer ||
      earlier.trail?.length !== step ||
      earlier.trail.some((id, i) => id !== trail[i])
    )
      return;
  }
  const secondary = hosted.searchLineage?.secondary;
  if (
    origin.searchLineage?.call === result.call &&
    secondary?.query === result.query &&
    secondary.answer === result.answer
  )
    return hosted;
  return;
}
