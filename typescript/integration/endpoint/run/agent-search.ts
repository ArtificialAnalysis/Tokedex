import { createHash } from "node:crypto";

import {
  finalAssistant,
  searchLineage,
  type SearchLineage,
} from "./search-lineage.ts";
import { isRecord } from "../clients/types.ts";
import { renderedText, visibleToolAnswer } from "../scenarios/agent-events.ts";

/** Match client and gateway output without retaining answer text. */
export function searchAnswerHash(text: string): string {
  return createHash("sha256")
    .update(visibleToolAnswer(text).replace(/\s+/gu, " "))
    .digest("hex");
}

type Frame = Record<string, unknown>;

const records = (value: unknown): Frame[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

// Compare full URLs transiently before redacting query strings and fragments.
function citationUrl(value: unknown): string[] {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !/^https?:\/\//iu.test(value) ||
    !URL.canParse(value)
  )
    return [];
  const url = new URL(value);
  if (url.username || url.password) return [];
  return [url.href];
}

function location(value: unknown) {
  return citationUrl(value).map((href) => {
    const url = new URL(href);
    return url.origin + url.pathname;
  });
}

// The RFC Editor lists RFC 9110 as the sole document for STD 97.
// Accept its exact record alongside the RFC pages, never a substring match.
export function officialRfc(url: string) {
  return /^https:\/\/(?:www\.)?rfc-editor\.org\/(?:info\/(?:rfc9110|std97)|rfc\/rfc9110(?:\.(?:html|txt|pdf|xml))?)\/?$/iu.test(
    url,
  );
}

function hasDocumentLink(text: string) {
  // Ignore code samples. A single URL can itself be formatted as code.
  // Check Markdown destinations independently of surrounding text and
  // labels. A source marker can follow the last word without a space.
  let linked = false;
  const plain = text
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/gu, "CODE")
    .replace(/`([^`\n]*)`/gu, (_, body: string) =>
      /^https:\/\/\S+$/iu.test(body) ? body : "CODE",
    )
    .replace(
      /\[(?:\[[0-9]+\]|[^[\]\r\n]*)\]\(([^()\s]+)(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\)/gu,
      (_, target: string) => {
        const url = target.replace(/^<(.+)>$/u, "$1");
        linked ||= location(url).some(officialRfc);
        return " ";
      },
    );
  if (linked) return true;
  // Keep plain URLs intact so an embedded query cannot qualify.
  return plain.split(/\s+/u).some((token) => {
    const url = token
      .replace(/^(?:source|link|url|rfc|citation|reference)[:：—]/iu, "")
      .replace(/^[\p{Ps}\p{Pi}—<"\x27\x60*]+/u, "")
      .replace(
        /(?:\[\^?[0-9]+\]|[\p{Pe}\p{Pf}>"\x27\x60*.,;:!…。．，；：！]){1,16}$/u,
        "",
      )
      .replace(/^(_{1,3})(https:\/\/.+)\1$/iu, "$2");
    return location(url).some(officialRfc);
  });
}

export function searchAnswerProof(answer: string) {
  const visible = visibleToolAnswer(answer);
  const hasTitle = /\bHTTP\s+Semantics\b/iu.test(visible);
  const hasUrl = hasDocumentLink(visible);
  return {
    searchAnswerHash: searchAnswerHash(answer),
    ...(hasTitle && hasUrl ? { searchAnswer: true as const } : {}),
    hasTitle,
    hasUrl,
  };
}

function searchCall(item: Frame) {
  return (
    item.type === "web_search_call" &&
    isRecord(item.action) &&
    item.action.type === "search"
  );
}

function completedSearch(item: Frame) {
  return searchCall(item) && item.status === "completed";
}

function sourceUrls(call: Frame) {
  return isRecord(call.action)
    ? records(call.action.sources).flatMap((source) =>
        source.type === "url" ? citationUrl(source.url) : [],
      )
    : [];
}

function responsesEvidence(response: Frame) {
  if (response.status !== "completed") return;
  const output = records(response.output);
  const final = output.findLastIndex(finalAssistant);
  const content = records(output[final]?.content).filter(
    (part) => part.type === "output_text",
  );
  const citations = content.flatMap((part) =>
    records(part.annotations).flatMap((annotation) =>
      annotation.type === "url_citation" ? citationUrl(annotation.url) : [],
    ),
  );
  const calls = output.filter(completedSearch);
  // A hosted operation must belong to this answer. Never reach back
  // across a different final message or a client-side tool turn.
  const previous = output.slice(0, final);
  const boundary = previous.findLastIndex(
    (item) =>
      finalAssistant(item) ||
      item.type === "function_call" ||
      item.type === "custom_tool_call",
  );
  const searched =
    final >= 0 && previous.slice(boundary + 1).some(completedSearch);
  // Some streaming providers send the search summary after the answer.
  // A completed suffix proves execution. Matching a returned source to
  // a structured annotation is a separate citation check.
  const tail = output.slice(final + 1);
  const late = final >= 0 && tail.length > 0 && tail.every(completedSearch);
  const sources = new Set(calls.flatMap(sourceUrls));
  const urls = searched
    ? citations
    : late
      ? citations.filter((url) => sources.has(url))
      : [];
  return {
    answer: renderedText(content),
    urls: urls.flatMap(location),
    response,
    completedSearches: calls.length,
    failedSearches: output.filter(
      (item) => searchCall(item) && item.status === "failed",
    ).length,
    searchForAnswer: searched || late,
    lateSearch: !searched && late,
    officialSource: [...sources].flatMap(location).some(officialRfc),
    annotations: citations.length,
  };
}

// Messages identifies a server call and its result in separate blocks.
// Only successful matched pairs qualify. Open-page actions share this name.
function messagesEvidence(content: Frame[]) {
  const pending = new Set<string>();
  let searches = 0;
  let matchedSearch = false;
  let searchForAnswer = false;
  let officialSource = false;
  const urls: string[] = [];
  for (const block of content) {
    // Claude passes the text after the last server result to the parent.
    // An earlier citation cannot vouch for a later, uncited answer.
    if (
      block.type === "web_search_tool_result" ||
      block.type === "server_tool_use"
    ) {
      urls.length = 0;
      matchedSearch = false;
      searchForAnswer = false;
    }
    if (
      block.type === "server_tool_use" &&
      block.name === "web_search" &&
      typeof block.id === "string" &&
      block.id &&
      isRecord(block.input) &&
      (block.input.type === undefined || block.input.type === "search")
    )
      pending.add(block.id);
    if (
      block.type === "web_search_tool_result" &&
      typeof block.tool_use_id === "string" &&
      pending.delete(block.tool_use_id) &&
      Array.isArray(block.content) &&
      block.content.length > 0 &&
      block.content.every(
        (value) => isRecord(value) && value.type === "web_search_result",
      )
    ) {
      matchedSearch = true;
      searches++;
      officialSource ||= records(block.content).some((source) =>
        location(source.url).some(officialRfc),
      );
    }
    if (
      matchedSearch &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim()
    ) {
      searchForAnswer = true;
      for (const citation of records(block.citations))
        if (citation.type === "web_search_result_location")
          urls.push(...location(citation.url));
    }
  }
  return {
    answer: renderedText(content),
    urls,
    response: { type: "message", role: "assistant", content },
    completedSearches: searches,
    searchForAnswer,
    officialSource,
    lateSearch: false,
    annotations: urls.length,
  };
}

function messageBlocks(frames: Frame[]) {
  const content: Frame[] = [];
  let partial = "";
  for (const frame of frames) {
    if (frame.type === "content_block_start" && isRecord(frame.content_block)) {
      content.push(frame.content_block);
      partial = "";
    }
    const block = content.at(-1);
    if (!block) continue;
    if (frame.type === "content_block_delta" && isRecord(frame.delta)) {
      const delta = frame.delta;
      if (delta.type === "text_delta" && typeof delta.text === "string")
        block.text =
          (typeof block.text === "string" ? block.text : "") + delta.text;
      if (
        delta.type === "input_json_delta" &&
        typeof delta.partial_json === "string"
      )
        partial += delta.partial_json;
      if (delta.type === "citations_delta")
        block.citations = [...records(block.citations), delta.citation];
    }
    if (frame.type === "content_block_stop" && partial !== "")
      block.input = JSON.parse(partial);
  }
  return content;
}

// A client-side function called web_search is just a request to the agent.
// Even a URL annotation alone does not establish a hosted operation.
function chatEvidence(frames: Frame[]) {
  const choices = frames
    .flatMap((frame) => records(frame.choices))
    .filter((choice) => (choice.index ?? 0) === 0);
  if (!choices.some((choice) => choice.finish_reason === "stop")) return;
  const messages = choices.flatMap((choice) =>
    records([choice.message ?? choice.delta]),
  );
  const annotations = messages.flatMap((message) =>
    records(message.annotations),
  );
  const completed =
    messages.some((message) =>
      records(message.server_tool_calls).some((step) =>
        records(step.calls).some(
          (call) =>
            call.type === "deepseek_web_search" &&
            call.status === "completed" &&
            isRecord(call.action) &&
            call.action.type === "search",
        ),
      ),
    ) ||
    annotations.some(
      (annotation) =>
        annotation.type === "tool_use" &&
        isRecord(annotation.tool_use) &&
        annotation.tool_use.name === "web_search" &&
        annotation.tool_use.status === "completed",
    );
  const urls = completed
    ? annotations.flatMap((annotation) =>
        annotation.type === "url_citation" && isRecord(annotation.url_citation)
          ? location(annotation.url_citation.url)
          : [],
      )
    : [];
  return {
    answer: messages.map((message) => renderedText(message.content)).join(""),
    urls,
    response: undefined,
    completedSearches: Number(completed),
    searchForAnswer: completed,
    officialSource: false,
    lateSearch: false,
    annotations: annotations.filter((a) => a.type === "url_citation").length,
  };
}

function readEvidence(text: string) {
  if (!/^data:/mu.test(text)) {
    const body: unknown = JSON.parse(text);
    if (!isRecord(body) || body.error) return;
    if (body.type === "message" && body.role === "assistant")
      return messagesEvidence(records(body.content));
    if (Array.isArray(body.choices)) return chatEvidence([body]);
    return responsesEvidence(body);
  }

  const frames: Frame[] = [];
  let done = false;
  for (const frame of text.split(/\r?\n\r?\n/u)) {
    if (/^event:\s*error\s*$/mu.test(frame)) return;
    const data = [...frame.matchAll(/^data: ?(.*)$/gmu)]
      .map((match) => match[1])
      .join("\n");
    if (!data) continue;
    if (done) return;
    if (data === "[DONE]") {
      done = true;
      continue;
    }
    const value: unknown = JSON.parse(data);
    if (
      !isRecord(value) ||
      value.error ||
      [
        "error",
        "response.error",
        "response.failed",
        "response.incomplete",
      ].includes(String(value.type))
    )
      return;
    frames.push(value);
  }
  const last = frames.at(-1);
  if (last?.type === "response.completed" && isRecord(last.response))
    return responsesEvidence(last.response);
  if (last?.type === "message_stop")
    return messagesEvidence(messageBlocks(frames));
  return done ? chatEvidence(frames) : undefined;
}

export type SearchFacts = {
  completedSearches: number;
  /** Responses distinguishes an unconfirmed attempt from no search call. */
  failedSearches?: number;
  searchForAnswer: boolean;
  lateSearch: boolean;
  officialSource: boolean;
  annotations: number;
};

/** Collect hosted operations and citations independently. Malformed and
 * interrupted streams establish neither. */
export function searchEvidence(
  text: string | undefined,
  request?: unknown,
): {
  searchLineage?: SearchLineage;
  searchFacts?: SearchFacts;
  searchSources: string[];
  searchAnswerHash?: string;
} {
  try {
    const evidence = text && readEvidence(text);
    if (!evidence) return { searchSources: [] };
    const { completedSearches, lateSearch, officialSource, annotations } =
      evidence;
    return {
      ...(request === undefined
        ? {}
        : {
            searchLineage: searchLineage(request, evidence.response),
            searchFacts: {
              completedSearches,
              ...("failedSearches" in evidence && {
                failedSearches: evidence.failedSearches,
              }),
              searchForAnswer: evidence.searchForAnswer,
              lateSearch,
              officialSource,
              annotations,
            },
          }),
      searchSources: [...new Set(evidence.urls)].slice(0, 32),
      ...(evidence.answer
        ? { searchAnswerHash: searchAnswerHash(evidence.answer) }
        : {}),
    };
  } catch {
    return { searchSources: [] };
  }
}
