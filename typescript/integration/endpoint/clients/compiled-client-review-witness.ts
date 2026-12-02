import { createHash } from "node:crypto";
import {
  closedAnthropicCache,
  closedResponsesObservation,
  toolResultDigest,
} from "../targets/compiled-client.ts";
import {
  projectedNativeFacts,
  projectedReadHasResult,
} from "../targets/compiled-client-native-observations.ts";
import type { DriverObservation } from "./compiled-client-driver.ts";

export type ImageFact = { sha256: string; bytes: number; mime: string };
export type ReviewFixture = {
  diffPath: string;
  diffSha256: string;
  imagePath: string;
  image: ImageFact;
};
export type ReviewFacts = {
  diffReadLinked: boolean;
  imagePresent: boolean;
  imageReadLinked: boolean;
  historyRetained: boolean;
  toolResultIds: string[];
  cache?: DriverObservation["cache"];
};
export function isReviewRecord(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function reviewRecord(value: unknown): Record<string, unknown> {
  return isReviewRecord(value) ? value : {};
}
function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isReviewRecord) : [];
}
const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
const marker = "COMPILED_REVIEW_TURN_1";
const text = (content: unknown) =>
  typeof content === "string"
    ? content
    : records(content)
        .filter(
          (part) =>
            part.type === "text" ||
            part.type === "input_text" ||
            part.type === "output_text",
        )
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("\n");
const exactImage = (value: unknown, expected: ImageFact) =>
  isReviewRecord(value) &&
  value.sha256 === expected.sha256 &&
  value?.bytes === expected.bytes &&
  value?.mime === expected.mime;
function anthropicImage(value: unknown, expected: ImageFact) {
  const part = reviewRecord(value);
  const source = reviewRecord(part.source);
  if (
    part?.type !== "image" ||
    source.type !== "base64" ||
    source.media_type !== expected.mime ||
    typeof source.data !== "string"
  )
    return false;
  const bytes = Buffer.from(source.data, "base64");
  return bytes.length === expected.bytes && hash(bytes) === expected.sha256;
}

/** Private native wire becomes closed facts only; no raw IDs, paths or payloads escape.
 * */
export function observeClientReviewNativeRequest({
  body,
  providerDialectId,
  fixture,
  expectedPreviousResponseId,
  model,
  profile = "image",
  stream,
  priorReports = [],
}: {
  body: Record<string, unknown>;
  providerDialectId: string;
  fixture: ReviewFixture;
  expectedPreviousResponseId?: string;
  model?: string;
  profile?: string;
  stream?: boolean;
  priorReports?: string[];
}) {
  if (profile !== "image" && profile !== "text-tools")
    throw new Error("unreviewed client review profile");
  const facts: ReviewFacts = {
    diffReadLinked: false,
    imagePresent: false,
    imageReadLinked: false,
    historyRetained: false,
    toolResultIds: [],
  };
  let initialUser = false;
  let historyMessages: Record<string, unknown>[] = [];
  let continuation = false;
  if (providerDialectId === "anthropic.messages") {
    historyMessages = records(body.messages);
    const pending = new Map();
    const seen = new Set();
    const results = new Set();
    for (const message of records(body.messages)) {
      if (message.role === "user")
        initialUser ||= text(message.content).includes(marker);
      for (const part of records(message.content)) {
        if (
          message.role === "assistant" &&
          part?.type === "tool_use" &&
          part.name === "Read" &&
          typeof part.id === "string"
        ) {
          if (seen.has(part.id))
            throw new Error("client native tool identity duplicated");
          seen.add(part.id);
          pending.set(part.id, reviewRecord(part.input).file_path);
        }
        if (
          message.role !== "user" ||
          part?.type !== "tool_result" ||
          typeof part.tool_use_id !== "string"
        )
          continue;
        if (results.has(part.tool_use_id))
          throw new Error("client native tool result duplicated");
        results.add(part.tool_use_id);
        const path = pending.get(part.tool_use_id);
        pending.delete(part.tool_use_id);
        if (path === undefined || part.is_error === true) continue;
        if (
          path === fixture.diffPath &&
          toolResultDigest(part.content) === fixture.diffSha256
        )
          facts.diffReadLinked = true;
        if (
          path === fixture.imagePath &&
          Array.isArray(part.content) &&
          part.content.some((image) => anthropicImage(image, fixture.image))
        )
          facts.imagePresent = facts.imageReadLinked = true;
        facts.toolResultIds.push(hash(part.tool_use_id));
      }
    }
    facts.historyRetained =
      initialUser &&
      facts.diffReadLinked &&
      (profile === "text-tools" || facts.imageReadLinked);
    const cache = closedAnthropicCache(body);
    if (cache !== undefined) facts.cache = cache;
  } else if (providerDialectId === "openai.responses") {
    historyMessages = records(body.input);
    const pending = new Map();
    const seen = new Set();
    const results = new Set();
    for (const item of records(body.input)) {
      if (item.role === "user")
        initialUser ||= text(item.content).includes(marker);
      if (
        item.type === "custom_tool_call" &&
        item.namespace === "functions" &&
        item.name === "exec" &&
        typeof item.call_id === "string"
      ) {
        if (seen.has(item.call_id))
          throw new Error("client native tool identity duplicated");
        seen.add(item.call_id);
        pending.set(
          item.call_id,
          typeof item.input === "string" &&
            item.input.includes(fixture.diffPath),
        );
      }
      if (
        item.type !== "custom_tool_call_output" ||
        typeof item.call_id !== "string"
      )
        continue;
      if (results.has(item.call_id))
        throw new Error("client native tool result duplicated");
      results.add(item.call_id);
      const linked = pending.get(item.call_id) === true;
      pending.delete(item.call_id);
      if (!linked || item.is_error === true || item.isError === true) continue;
      if (toolResultDigest(item.output) === fixture.diffSha256)
        facts.diffReadLinked = true;
      facts.toolResultIds.push(hash(item.call_id));
    }
    const native = closedResponsesObservation(body, expectedPreviousResponseId);
    facts.imagePresent = exactImage(native.image, fixture.image);
    continuation = native.continuation;
    facts.historyRetained =
      native.continuation || (initialUser && facts.diffReadLinked);
    if (native.cache !== undefined) facts.cache = native.cache;
  } else if (
    providerDialectId === "google.generate-content" ||
    providerDialectId === "openai.chat-completions"
  ) {
    const native = projectedNativeFacts(body, {
      providerDialectId,
      model,
      stream,
    });
    historyMessages = native.items.filter((item) => item.type === "message");
    initialUser = native.items.some(
      (item) =>
        item.type === "message" &&
        item.role === "user" &&
        text(item.content).includes(marker),
    );
    for (const call of native.calls) {
      if (call.name !== "Read") continue;
      if (
        projectedReadHasResult(
          native,
          fixture.diffPath,
          call.callId,
          fixture.diffSha256,
          toolResultDigest,
        )
      )
        facts.diffReadLinked = true;
      if (
        projectedReadHasResult(native, fixture.imagePath, call.callId) &&
        exactImage(native.resultImages.get(call.callId), fixture.image)
      )
        facts.imageReadLinked = true;
    }
    facts.imagePresent = native.images.some((image) =>
      exactImage(image, fixture.image),
    );
    facts.toolResultIds = native.results.map((result) => hash(result.callId));
    facts.historyRetained =
      initialUser &&
      facts.diffReadLinked &&
      (profile === "text-tools" || facts.imageReadLinked);
  } else throw new Error("unreviewed client native evidence protocol");
  if (!continuation && priorReports.length > 0) {
    let cursor = 0;
    for (const [index, report] of priorReports.entries()) {
      while (
        cursor < historyMessages.length &&
        !(
          historyMessages[cursor]?.role === "assistant" &&
          text(historyMessages[cursor]?.content).includes(report)
        )
      )
        cursor++;
      if (cursor === historyMessages.length) {
        facts.historyRetained = false;
        break;
      }
      cursor++;
      while (
        cursor < historyMessages.length &&
        !(
          historyMessages[cursor]?.role === "user" &&
          text(historyMessages[cursor]?.content).includes(
            `COMPILED_REVIEW_TURN_${index + 2}`,
          )
        )
      )
        cursor++;
      if (cursor === historyMessages.length) {
        facts.historyRetained = false;
        break;
      }
      cursor++;
    }
  }
  return Object.freeze({
    ...facts,
    toolResultIds: Object.freeze(facts.toolResultIds),
  });
}
