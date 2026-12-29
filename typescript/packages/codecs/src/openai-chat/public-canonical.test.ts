import assert from "node:assert/strict";
import { describe, it } from "vitest";

import type { CanonicalResponse, CanonicalStreamEvent, ModelStreamEvent } from "@tokedex/core/ir";
import { CanonicalResponseRequestSchema } from "@tokedex/core/ir";

import { createOpenAiChatPublicStreamProjector, encodeOpenAiChatPublicResponse } from "./public-canonical.js";
import { decodeChatSdkRequest } from './sdk/decode-request.js';
import { encodeChatSdkResponse } from './sdk/encode-response.js';
import { decodeRequest, withChatPublicIngress } from "./decode-request.js";
import { encodeResponse } from "./encode.js";

const meta = { id: "chat_public_1", model: "public-model", created: 42 };
const responseId = "response_1";

function wrap(event: CanonicalStreamEvent): ModelStreamEvent {
  return { responseIndex: 0, inputIndex: 0, candidateIndex: 0, event };
}

function inProgressResponse(): CanonicalResponse {
  return {
    id: responseId,
    object: "response",
    provider: "test",
    model: "provider-model",
    createdAt: 42,
    status: "in_progress",
    output: [],
  };
}

function completedResponse(output: CanonicalResponse["output"]): CanonicalResponse {
  return {
    ...inProgressResponse(),
    status: "completed",
    output,
    completedAt: 43,
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    termination: { reason: "stop" },
  };
}

function payload(frame: string): Record<string, unknown> {
  assert.ok(frame.startsWith("data: "));
  return JSON.parse(frame.slice("data: ".length)) as Record<string, unknown>;
}

describe("OpenAI Chat public canonical stream projector", () => {
  const raw = 'line one\n"quoted" \\ café ✓\t';
  const custom = { type: "custom_tool_call" as const, id: "custom_item", callId: "custom_call", callIdSource: "provider" as const, assistantMessageId: "assistant", name: "edit", input: raw };
  const fn = { type: "function_call" as const, id: "function_item", callId: "function_call", callIdSource: "provider" as const, assistantMessageId: "assistant", name: "run", arguments: '{ "x": 1 }' };
  const result = (output: CanonicalResponse["output"]) => ({ invocation: { id: "invocation" }, coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }], responses: [completedResponse(output)] });

  it("projects hosted sources once after streaming the answer, with message-relative citation offsets and no client call", () => {
    const url = "https://example.org/report";
    const link = "https://example.org/source";
    const search = {
      type: "web_search_call", id: "search_item", status: "completed", assistantMessageId: "assistant",
      action: { type: "search", query: "private query", sources: [url, link, link, "javascript:bad"].map((url) => ({ type: "url", url })) },
      extensions: { "google.gemini": { toolType: "GOOGLE_SEARCH_WEB" } },
    } as const;
    const annotation = { type: "url_citation", url, title: "Report", startIndex: 0, endIndex: 6 } as const;
    const message = {
      type: "message", role: "assistant", id: "answer", assistantMessageId: "assistant", status: "completed",
      content: [{ type: "output_text", text: "See ", annotations: [] }, { type: "output_text", text: "report.", annotations: [annotation] }],
    } as const;
    const output = [search, message];
    const content = "See report.\n\nSources:\n" + link;
    const annotations = [
      { type: "url_citation", url_citation: { title: "Report", url, start_index: 4, end_index: 10 } },
      { type: "url_citation", url_citation: { title: link, url: link, start_index: content.indexOf(link), end_index: content.length } },
    ];
    const buffered = encodeOpenAiChatPublicResponse(result(output), meta).choices[0]!.message;
    assert.deepEqual(buffered, { role: "assistant", content, annotations });
    assert.throws(() => encodeChatSdkResponse(result(output)), /web_search_call/);

    const projector = createOpenAiChatPublicStreamProjector(meta);
    const events: CanonicalStreamEvent[] = [
      { type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() },
      { type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: { ...search, status: "in_progress", action: {} } },
      { type: "response.hosted_tool.progress", sequenceNumber: 2, responseId, itemId: search.id, outputIndex: 0, family: "web_search_call", nativeEventType: "response.web_search_call.searching" },
      { type: "response.output_item.added", sequenceNumber: 3, responseId, outputIndex: 1, item: message },
      { type: "response.output_item.done", sequenceNumber: 4, responseId, outputIndex: 1, item: message },
      { type: "response.output_item.done", sequenceNumber: 5, responseId, outputIndex: 0, item: search },
      { type: "response.completed", sequenceNumber: 6, responseId, response: completedResponse(output) },
    ];
    const frames = events.flatMap((event) => projector.project(wrap(event)));
    assert.equal(frames.pop(), "data: [DONE]\n\n");
    const choices = frames.flatMap((frame) => payload(frame).choices as { delta: Record<string, unknown>; finish_reason: string | null }[]);
    assert.deepEqual(choices.map((choice) => choice.delta), [
      { role: "assistant" }, { content: "See " }, { content: "report." }, { content: "\n\nSources:\n" + link }, { annotations }, {},
    ]);
    assert.equal(choices.at(-1)?.finish_reason, "stop");

    const replay = (echo: unknown) => {
      const decoded = decodeRequest({ model: "fixture", messages: [echo, { role: "user", content: "continue" }] });
      return withChatPublicIngress(decodeChatSdkRequest(decoded.request), decoded.rawRequest);
    };
    assert.equal(replay(buffered).extensions?.["tokedex.chat-public"], undefined);
    assert.equal(replay(buffered).tools, undefined);
    assert.ok(replay({ ...buffered, annotations: [{ ...annotations[0], state: "unknown" }] }).extensions?.["tokedex.chat-public"]);
  });

  it("keeps failed searches out of citations and rejects unfinished search or non-URL annotations", () => {
    const search = {
      type: "web_search_call", id: "search", status: "failed", assistantMessageId: "assistant",
      action: { type: "search", sources: [{ type: "url", url: "https://example.org/ignored" }] },
    } as const;
    const client = { ...fn, name: "web_search" };
    assert.deepEqual(encodeOpenAiChatPublicResponse(result([search, client]), meta), encodeOpenAiChatPublicResponse(result([client]), meta));
    assert.throws(() => encodeOpenAiChatPublicResponse(result([{ ...search, status: "in_progress" }]), meta), /unfinished web search/);
    assert.throws(() => encodeOpenAiChatPublicResponse(result([{
      type: "message", role: "assistant", id: "answer", assistantMessageId: "assistant",
      content: [{ type: "output_text", text: "text", annotations: [{ type: "file_path", index: 1, fileId: "file" }] }],
    }]), meta), /annotations/);
  });

  it("waits for a matching typed search result when Responses announces only the id", () => {
    const id = "search";
    const url = "https://example.org/source";
    const started = () => {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
      assert.deepEqual(projector.project(wrap({
        type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0,
        item: { type: "opaque", dialect: "openai.responses", nativeType: "web_search_call", id, assistantMessageId: "assistant", data: { id, type: "web_search_call", status: "in_progress" } },
      })), []);
      assert.deepEqual(projector.project(wrap({
        type: "response.hosted_tool.progress", sequenceNumber: 2, responseId, itemId: id, outputIndex: 0, family: "web_search_call", nativeEventType: "response.web_search_call.searching",
      })), []);
      return projector;
    };
    const projector = started();
    const item = { type: "web_search_call", id, assistantMessageId: "assistant", status: "completed", action: { type: "open_page", url } } as const;
    assert.deepEqual(projector.project(wrap({ type: "response.output_item.done", sequenceNumber: 3, responseId, item, outputIndex: 0 })), []);
    const terminal = { type: "response.completed", sequenceNumber: 4, responseId, response: completedResponse([item]) } as const;
    assert.match(projector.project(wrap(terminal)).join(""), /"url_citation"/);
    assert.throws(() => started().project(wrap({ ...terminal, response: completedResponse([{ ...item, id: "other" }]) })), /search identity/);
  });

  it("ends a stream whose text follows a tool call, which a buffered answer has no carrier for", () => {
    const message = { type: "message" as const, id: "message_item", assistantMessageId: "assistant", role: "assistant" as const, status: "completed" as const, content: [{ type: "output_text" as const, text: "Done.", annotations: [] }] };
    const completed = completedResponse([fn, message]);
    const projector = createOpenAiChatPublicStreamProjector(meta);
    const frames = [
      { type: "response.created" as const, sequenceNumber: 0, responseId, response: inProgressResponse() },
      { type: "response.output_item.added" as const, sequenceNumber: 1, responseId, outputIndex: 0, item: fn },
      { type: "response.output_item.done" as const, sequenceNumber: 2, responseId, outputIndex: 0, item: fn },
      { type: "response.output_item.added" as const, sequenceNumber: 3, responseId, outputIndex: 1, item: { ...message, content: [] } },
      { type: "response.output_text.delta" as const, sequenceNumber: 4, responseId, outputIndex: 1, contentIndex: 0, itemId: message.id, delta: "Done." },
      { type: "response.output_item.done" as const, sequenceNumber: 5, responseId, outputIndex: 1, item: message },
      { type: "response.completed" as const, sequenceNumber: 6, responseId, response: completed },
    ].flatMap((event) => [...projector.project(wrap(event as CanonicalStreamEvent))]);
    assert.match(frames.pop() ?? "", /\[DONE\]/u);
    const deltas = frames.map((frame) => (payload(frame) as { choices: { delta: Record<string, unknown>; finish_reason: string | null }[] }).choices[0]);
    const called = deltas.findIndex((choice) => choice?.delta["tool_calls"] !== undefined);
    const said = deltas.findIndex((choice) => choice?.delta["content"] === "Done.");
    assert.ok(called >= 0 && said > called);
    assert.ok(deltas.some((choice) => choice?.finish_reason === "tool_calls"));
    assert.throws(() => encodeOpenAiChatPublicResponse(result([fn, message]), meta), /message after tool call/u);
  });

  it("ends a stream whose plain reasoning follows its text, and still refuses reasoning a later turn must return in place", () => {
    const message = { type: "message" as const, id: "message_item", assistantMessageId: "assistant", role: "assistant" as const, status: "completed" as const, content: [{ type: "output_text" as const, text: "Done.", annotations: [] }] };
    const plain = { type: "reasoning" as const, id: "reasoning_item", assistantMessageId: "assistant", status: "completed" as const, content: [{ type: "reasoning_text" as const, text: "thought" }], summary: [] };
    const signed = { ...plain, providerState: [{ type: "anthropic.thinking" as const, signature: "signature" }] };
    const stream = (reasoning: typeof plain) => {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      return [
        { type: "response.created" as const, sequenceNumber: 0, responseId, response: inProgressResponse() },
        { type: "response.output_item.added" as const, sequenceNumber: 1, responseId, outputIndex: 0, item: { ...message, content: [] } },
        { type: "response.output_text.delta" as const, sequenceNumber: 2, responseId, outputIndex: 0, contentIndex: 0, itemId: message.id, delta: "Done." },
        { type: "response.output_item.done" as const, sequenceNumber: 3, responseId, outputIndex: 0, item: message },
        { type: "response.output_item.added" as const, sequenceNumber: 4, responseId, outputIndex: 1, item: { ...plain, content: [] } },
        { type: "response.reasoning_text.delta" as const, sequenceNumber: 5, responseId, outputIndex: 1, contentIndex: 0, itemId: plain.id, delta: "thought" },
        { type: "response.output_item.done" as const, sequenceNumber: 6, responseId, outputIndex: 1, item: plain },
        { type: "response.completed" as const, sequenceNumber: 7, responseId, response: completedResponse([message, reasoning]) },
      ].flatMap((event) => [...projector.project(wrap(event as CanonicalStreamEvent))]);
    };
    const frames = stream(plain);
    assert.match(frames.pop() ?? "", /\[DONE\]/u);
    const deltas = frames.map((frame) => (payload(frame) as { choices: { delta: Record<string, unknown> }[] }).choices[0]?.delta);
    const said = deltas.findIndex((delta) => delta?.["content"] === "Done.");
    const thought = deltas.findIndex((delta) => delta?.["reasoning_content"] === "thought");
    assert.ok(said >= 0 && thought > said);
    assert.throws(() => stream(signed), /interleaved reasoning/u);
    assert.throws(() => encodeOpenAiChatPublicResponse(result([message, plain]), meta), /interleaved reasoning/u);
  });

  it("keeps empty deltas visible without suppressing either completion fallback", () => {
    for (const payloadDone of [false, true]) {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
      projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: { ...custom, input: "" } }));
      const empty = projector.project(wrap({ type: "response.custom_tool_call_input.delta", sequenceNumber: 2, responseId, outputIndex: 0, itemId: custom.id, delta: "" }));
      assert.deepEqual((payload(empty[0]!).choices as { delta: unknown }[])[0]!.delta, { tool_calls: [{ index: 0, custom: { input: "" } }] });
      const frames = payloadDone ? [...projector.project(wrap({ type: "response.custom_tool_call_input.done", sequenceNumber: 3, responseId, outputIndex: 0, itemId: custom.id, value: raw }))] : [];
      frames.push(...projector.project(wrap({ type: "response.output_item.done", sequenceNumber: 4, responseId, outputIndex: 0, item: custom })));
      assert.equal(frames.length, 1);
      assert.deepEqual((payload(frames[0]!).choices as { delta: unknown }[])[0]!.delta, { tool_calls: [{ index: 0, custom: { input: raw } }] });
    }
  });

  it("projects unseen terminal custom calls and missing payloads without replaying published input", () => {
    for (const input of ["", raw]) {
      for (const prefix of [[], [fn], [custom], [fn, { ...custom, input: "" }], [custom, fn]]) {
        const projector = createOpenAiChatPublicStreamProjector(meta);
        projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
        prefix.forEach((item, outputIndex) => projector.project(wrap({ type: "response.output_item.added", sequenceNumber: outputIndex + 1, responseId, outputIndex, item })));
        const unseen = { ...custom, id: "unseen_item", callId: "unseen_call", input };
        const frames = projector.project(wrap({ type: "response.completed", sequenceNumber: prefix.length + 1, responseId, response: completedResponse([...prefix.map((item) => item.type === "custom_tool_call" ? custom : item), unseen]) }));
        const deltas = frames.filter((frame) => frame !== "data: [DONE]\n\n").flatMap((frame) => (payload(frame).choices as { delta: { tool_calls?: unknown[] }; finish_reason: string | null }[]));
        const expected: unknown[] = [];
        const missing = prefix.findIndex((item) => item.type === "custom_tool_call" && item.input === "");
        if (missing >= 0) expected.push({ index: missing, custom: { input: raw } });
        expected.push({ index: prefix.length, id: unseen.callId, type: "custom", custom: { name: unseen.name, input } });
        assert.deepEqual(deltas.flatMap((choice) => choice.delta.tool_calls ?? []), expected);
        assert.equal(deltas.at(-1)!.finish_reason, "tool_calls");
        assert.equal(frames.at(-1), "data: [DONE]\n\n");
      }
    }
  });

  for (const replacement of [false, true]) it(`rejects terminal custom ${replacement ? "replacement by function" : "removal"} after item completion`, () => {
    const projector = createOpenAiChatPublicStreamProjector(meta);
    projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
    projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: custom }));
    projector.project(wrap({ type: "response.output_item.done", sequenceNumber: 2, responseId, outputIndex: 0, item: custom }));
    assert.throws(() => projector.project(wrap({ type: "response.completed", sequenceNumber: 3, responseId, response: completedResponse(replacement ? [{ ...fn, id: custom.id }] : []) })), /identity/);
  });

  it("rejects terminal-only custom identity mutations after item completion", () => {
    for (const mutation of [{ callId: "other" }, { name: "renamed" }, { id: "other_item" }]) {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
      projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: custom }));
      projector.project(wrap({ type: "response.output_item.done", sequenceNumber: 2, responseId, outputIndex: 0, item: custom }));
      assert.throws(() => projector.project(wrap({ type: "response.completed", sequenceNumber: 3, responseId, response: completedResponse([{ ...custom, ...mutation }]) })), /identity/);
    }
    const projector = createOpenAiChatPublicStreamProjector(meta);
    projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
    projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 1, item: custom }));
    assert.throws(() => projector.project(wrap({ type: "response.completed", sequenceNumber: 2, responseId, response: completedResponse([custom]) })), /identity/);
  });

  it("projects buffered mixed calls in order, preserves custom bytes and unchanged function serialization, and restores public history family", () => {
    for (const output of [[custom, fn], [fn, custom]]) {
      const wire = encodeOpenAiChatPublicResponse(result(output), meta);
      const calls = wire.choices[0]!.message.tool_calls!;
      assert.deepEqual(calls.map((call) => call.type), output.map((item) => item.type === "function_call" ? "function" : "custom"));
      assert.deepEqual(calls.find((call) => call.type === "custom"), { id: custom.callId, type: "custom", custom: { name: custom.name, input: raw } });
      assert.deepEqual(calls.find((call) => call.type === "function"), encodeResponse(encodeChatSdkResponse(result([fn])), meta).choices[0]!.message.tool_calls![0]);
      const body = { model: "test", messages: [wire.choices[0]!.message, { role: "tool", tool_call_id: custom.callId, content: "ok" }] };
      const decoded = decodeRequest(body);
      const canonical = withChatPublicIngress(decodeChatSdkRequest(decoded.request), body);
      CanonicalResponseRequestSchema.parse(canonical);
      assert.ok(Array.isArray(canonical.input));
      const input = canonical.input as readonly { type: string; callId?: string; input?: string }[];
      assert.equal(input.find((item) => item.callId === custom.callId)?.type, "custom_tool_call");
      assert.equal(input.find((item) => item.type === "custom_tool_call")?.input, raw);
      assert.equal(input.find((item) => item.type === "custom_tool_call_output")?.callId, custom.callId);
      assert.equal(canonical.extensions?.['tokedex.chat-public'], undefined);
    }
    assert.throws(() => encodeChatSdkResponse(result([custom])), /custom_tool_call/);
    const duplicateHistory = { model: "test", messages: [{ role: "assistant", content: null, tool_calls: [
      { id: custom.callId, type: "custom", custom: { name: custom.name, input: raw } },
      { id: custom.callId, type: "function", function: { name: custom.name, arguments: "{}" } },
    ] }] };
    assert.throws(() => withChatPublicIngress(decodeChatSdkRequest(decodeRequest(duplicateHistory).request), duplicateHistory), /ambiguous custom/);
    assert.deepEqual(encodeOpenAiChatPublicResponse(result([fn]), meta), encodeResponse(encodeChatSdkResponse(result([fn])), meta));
  });


  it("handles initial whole-input replay once, done-only and empty input without normalizing bytes", () => {
    for (const initial of ["", raw]) {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
      projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: { ...custom, input: initial } }));
      if (initial !== "") {
        assert.deepEqual(projector.project(wrap({ type: "response.custom_tool_call_input.delta", sequenceNumber: 2, responseId, outputIndex: 0, itemId: custom.id, delta: raw })), []);
        assert.match(projector.project(wrap({ type: "response.custom_tool_call_input.delta", sequenceNumber: 3, responseId, outputIndex: 0, itemId: custom.id, delta: raw })).join(""), /"custom"/);
      } else {
        const done = projector.project(wrap({ type: "response.custom_tool_call_input.done", sequenceNumber: 2, responseId, outputIndex: 0, itemId: custom.id, value: raw }));
        assert.deepEqual((payload(done[0]!).choices as { delta: unknown }[])[0]!.delta, { tool_calls: [{ index: 0, custom: { input: raw } }] });
      }
    }
    assert.deepEqual(encodeOpenAiChatPublicResponse(result([{ ...custom, input: "" }]), meta).choices[0]!.message.tool_calls![0], { id: custom.callId, type: "custom", custom: { name: custom.name, input: "" } });
    for (const input of ["", raw]) {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
      projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: { ...custom, input: "" } }));
      const done = projector.project(wrap({ type: "response.output_item.done", sequenceNumber: 2, responseId, outputIndex: 0, item: { ...custom, input } }));
      assert.deepEqual((payload(done[0]!).choices as { delta: unknown }[])[0]!.delta, { tool_calls: [{ index: 0, custom: { input } }] });
    }
  });

  it("rejects unsupported custom metadata initially and late, and rejects decorated history", () => {
    for (const metadata of [{ namespace: "ns" }, { caller: {} }, { extensions: { opaque: {} } }]) {
      assert.throws(() => encodeOpenAiChatPublicResponse(result([{ ...custom, ...metadata }]), meta));
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
      projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: custom }));
      assert.throws(() => projector.project(wrap({ type: "response.output_item.done", sequenceNumber: 2, responseId, outputIndex: 0, item: { ...custom, ...metadata } })));
    }
    for (const event of [
      { type: "response.provider_replay_state.added" as const, state: { type: "google.thought_signature" as const, signature: "opaque", encoding: "base64" as const }, contentIndex: 0 },
      { type: "response.custom_tool_call_input.delta" as const, delta: raw, extensions: { opaque: {} } },
    ]) {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
      projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: custom }));
      assert.throws(() => projector.project(wrap({ ...event, sequenceNumber: 2, responseId, outputIndex: 0, itemId: custom.id })));
    }
    assert.throws(() => decodeRequest({ model: "test", messages: [{ role: "assistant", content: null, tool_calls: [{ id: "c", type: "custom", custom: { name: "edit", input: raw }, extra_content: {} }] }] }));
  });

  it("rejects an invocation-level terminal that Chat Completions cannot represent", () => {
    const invocationTerminal: ModelStreamEvent = {
      event: { type: "invocation.completed", sequenceNumber: 0, result: { invocation: { id: "blocked" }, responses: [], coordinates: [], extensions: { "google.gemini": { promptFeedback: { blockReason: "SAFETY" } } } } },
    };
    assert.throws(() => createOpenAiChatPublicStreamProjector(meta).project(invocationTerminal), /invocation-level terminal/);
  });

  it("streams signed Messages thinking as its text and leaves the signature out, as the buffered answer does", () => {
    for (const thinking of ["", "Check the result."]) for (const type of ['anthropic.thinking', 'minimax.thinking'] as const) {
      const reasoning = { type: "reasoning" as const, id: "reasoning_1", assistantMessageId: "assistant_1", status: "in_progress" as const, content: [], summary: [] };
      const message = { type: "message" as const, id: "message_1", assistantMessageId: "assistant_1", role: "assistant" as const, status: "in_progress" as const, content: [] };
      const state = { type, signature: "opaque-signature" };
      const reasoningDone = { ...reasoning, status: "completed" as const, content: [{ type: "reasoning_text" as const, text: thinking }], providerState: [state] as const };
      const messageDone = { ...message, status: "completed" as const, content: [{ type: "output_text" as const, text: "Done.", annotations: [] }] };
      const projector = createOpenAiChatPublicStreamProjector(meta);
      let sequenceNumber = 0;
      const frames = [
        { type: "response.created" as const, response: inProgressResponse() },
        { type: "response.output_item.added" as const, outputIndex: 0, item: reasoning },
        { type: "response.reasoning_text.delta" as const, outputIndex: 0, itemId: reasoning.id, contentIndex: 0, delta: thinking },
        { type: "response.provider_replay_state.added" as const, outputIndex: 0, itemId: reasoning.id, state },
        { type: "response.output_item.done" as const, outputIndex: 0, item: reasoningDone },
        { type: "response.output_item.added" as const, outputIndex: 1, item: message },
        { type: "response.output_text.delta" as const, outputIndex: 1, itemId: message.id, contentIndex: 0, delta: "Done." },
        { type: "response.output_item.done" as const, outputIndex: 1, item: messageDone },
        { type: "response.completed" as const, response: completedResponse([reasoningDone, messageDone]) },
      ].flatMap((event) => projector.project(wrap({ ...event, responseId, sequenceNumber: sequenceNumber++ })));
      assert.equal(frames.at(-1), "data: [DONE]\n\n");
      assert.doesNotMatch(frames.join(""), /opaque-signature/);
      const deltas = frames.slice(0, -1).flatMap((frame) => (payload(frame).choices as { delta: Record<string, string> }[]).map((choice) => choice.delta));
      const joined = (field: string) => deltas.map((delta) => delta[field] ?? "").join("");
      const buffered = encodeOpenAiChatPublicResponse(result([reasoningDone, messageDone]), meta).choices[0]!.message;
      assert.equal(joined("content"), buffered.content);
      assert.equal(joined("reasoning_content"), buffered.reasoning_content ?? "");
      assert.equal(buffered.reasoning_content, thinking === "" ? undefined : thinking);
    }
  });

  it("does not emit a role frame eagerly, then ties role/text/terminal frames to canonical lifecycle", () => {
    const projector = createOpenAiChatPublicStreamProjector(meta);
    const message = {
      type: "message" as const,
      id: "message_1",
      assistantMessageId: "assistant_1",
      role: "assistant" as const,
      status: "in_progress" as const,
      content: [],
    };

    // Construction is deliberately silent: no generator-start role or DONE.
    assert.equal(Object.isFrozen(projector), true);
    assert.deepEqual(
      projector.project(
        wrap({
          type: "response.created",
          sequenceNumber: 0,
          responseId,
          response: inProgressResponse(),
        }),
      ),
      [
        'data: {"id":"chat_public_1","object":"chat.completion.chunk","created":42,"model":"public-model","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n',
      ],
    );
    assert.deepEqual(
      projector.project(
        wrap({
          type: "response.output_item.added",
          sequenceNumber: 1,
          responseId,
          outputIndex: 0,
          item: message,
        }),
      ),
      [],
    );
    const text = projector.project(
      wrap({
        type: "response.output_text.delta",
        sequenceNumber: 2,
        responseId,
        itemId: message.id,
        outputIndex: 0,
        contentIndex: 0,
        delta: "hello",
      }),
    );
    assert.equal((payload(text[0] ?? "").choices as readonly Record<string, unknown>[])[0]?.delta !== undefined, true);
    assert.deepEqual(
      projector.project(
        wrap({
          type: "response.completed",
          sequenceNumber: 3,
          responseId,
          response: completedResponse([]),
        }),
      ),
      [
        'data: {"id":"chat_public_1","object":"chat.completion.chunk","created":42,"model":"public-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"chat_public_1","object":"chat.completion.chunk","created":42,"model":"public-model","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
        "data: [DONE]\n\n",
      ],
    );
  });



  it("never relabels failed, cancelled, or unknown incomplete terminals as a successful Chat stop", () => {
    for (const terminal of [
      {
        type: "response.failed" as const,
        status: "failed" as const,
        reason: "error" as const,
      },
      {
        type: "response.completed" as const,
        status: "completed" as const,
        reason: "cancelled" as const,
      },
      {
        type: "response.incomplete" as const,
        status: "incomplete" as const,
        reason: "unknown" as const,
      },
    ]) {
      const projector = createOpenAiChatPublicStreamProjector(meta);
      projector.project(
        wrap({
          type: "response.created",
          sequenceNumber: 0,
          responseId,
          response: inProgressResponse(),
        }),
      );
      const response: CanonicalResponse = {
        ...inProgressResponse(),
        status: terminal.status,
        completedAt: 43,
        error: { code: "server_error", message: "upstream failed" },
        termination: { reason: terminal.reason },
      };
      assert.throws(
        () =>
          projector.project(
            wrap({
              type: terminal.type,
              sequenceNumber: 1,
              responseId,
              response,
            }),
          ),
        /unsuccessful terminal lifecycle/,
      );
    }
  });

  it("ends a completed response whose reason nobody has named as a buffered one ends", () => {
    const projector = createOpenAiChatPublicStreamProjector(meta);
    projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
    const response: CanonicalResponse = { ...inProgressResponse(), status: "completed", completedAt: 43, termination: { reason: "unknown", nativeReason: "new_reason" } };
    const frames = projector.project(wrap({ type: "response.completed", sequenceNumber: 1, responseId, response }));
    assert.equal((payload(frames[0] ?? "").choices as readonly Record<string, unknown>[])[0]?.finish_reason, "new_reason");
    assert.equal(frames.at(-1), "data: [DONE]\n\n");
  });

  it("keeps a representable length-incomplete terminal in Chat's native length lane", () => {
    const projector = createOpenAiChatPublicStreamProjector(meta);
    projector.project(
      wrap({
        type: "response.created",
        sequenceNumber: 0,
        responseId,
        response: inProgressResponse(),
      }),
    );
    const incomplete: CanonicalResponse = {
      ...inProgressResponse(),
      status: "incomplete",
      completedAt: 43,
      incompleteDetails: {},
      termination: { reason: "length" },
    };
    const frames = projector.project(
      wrap({
        type: "response.incomplete",
        sequenceNumber: 1,
        responseId,
        response: incomplete,
      }),
    );
    assert.equal((payload(frames[0] ?? "").choices as readonly Record<string, unknown>[])[0]?.finish_reason, "length");
    assert.equal(frames.at(-1), "data: [DONE]\n\n");
  });

  it("rejects malformed lifecycle order and unrepresentable canonical semantics", () => {
    const beforeCreated = createOpenAiChatPublicStreamProjector(meta);
    assert.throws(
      () =>
        beforeCreated.project(
          wrap({
            type: "response.in_progress",
            sequenceNumber: 0,
            responseId,
            response: inProgressResponse(),
          }),
        ),
      /before response.created/,
    );

    const unsupported = createOpenAiChatPublicStreamProjector(meta);
    unsupported.project(
      wrap({
        type: "response.created",
        sequenceNumber: 0,
        responseId,
        response: inProgressResponse(),
      }),
    );
    assert.throws(
      () =>
        unsupported.project(
          wrap({
            type: "response.audio.delta",
            sequenceNumber: 1,
            responseId,
            itemId: "audio_1",
            outputIndex: 0,
            contentIndex: 0,
            delta: "opaque-audio",
          }),
        ),
      /response.audio.delta/,
    );
  });
  it("streams a Gemini-signed text part as ordinary content without a signature carrier", () => {
    const projector = createOpenAiChatPublicStreamProjector(meta);
    const message = {
      type: "message" as const,
      id: "message_1",
      assistantMessageId: "assistant_1",
      role: "assistant" as const,
      status: "in_progress" as const,
      content: [],
    };
    projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
    projector.project(wrap({ type: "response.output_item.added", sequenceNumber: 1, responseId, outputIndex: 0, item: message }));
    projector.project(wrap({
      type: "response.content_part.added", sequenceNumber: 2, responseId,
      itemId: message.id, outputIndex: 0, contentIndex: 0, part: { type: "output_text", text: "", annotations: [] },
    }));
    assert.deepEqual(
      projector.project(wrap({
        type: "response.provider_replay_state.added", sequenceNumber: 3, responseId,
        itemId: message.id, outputIndex: 0, contentIndex: 0,
        state: { type: "google.thought_signature", signature: "text-state", encoding: "base64" },
      })),
      [],
    );
    const text = projector.project(wrap({
      type: "response.output_text.delta", sequenceNumber: 4, responseId,
      itemId: message.id, outputIndex: 0, contentIndex: 0, delta: "Rome.",
    }));
    assert.deepEqual((payload(text[0] ?? "").choices as readonly Record<string, unknown>[])[0]?.delta, { content: "Rome." });
    projector.project(wrap({
      type: "response.content_part.done", sequenceNumber: 5, responseId,
      itemId: message.id, outputIndex: 0, contentIndex: 0,
      part: { type: "output_text", text: "Rome.", annotations: [], providerState: [{ type: "google.thought_signature", signature: "text-state", encoding: "base64" }] },
    }));
    const terminal = projector.project(wrap({
      type: "response.completed", sequenceNumber: 6, responseId,
      response: completedResponse([{
        ...message, status: "completed",
        content: [{ type: "output_text", text: "Rome.", annotations: [], providerState: [{ type: "google.thought_signature", signature: "text-state", encoding: "base64" }] }],
      }]),
    }));
    assert.equal(terminal[terminal.length - 1], "data: [DONE]\n\n");
    assert.doesNotMatch(terminal.join(""), /text-state/);
  });
});

// Chat clients see the prompt-cache write count beside the read count. A count
// the provider did not report stays absent; a reported zero stays zero.
describe("OpenAI Chat public cache-write usage", () => {
  const usage = (details: { cachedTokens?: number; cacheWriteTokens?: number }) => ({ inputTokens: 100, outputTokens: 20, totalTokens: 120, inputTokensDetails: details });
  const result = (response: CanonicalResponse) => ({ invocation: { id: "invocation" }, coordinates: [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }], responses: [response] });
  const streamedUsage = (response: CanonicalResponse) => {
    const projector = createOpenAiChatPublicStreamProjector(meta);
    projector.project(wrap({ type: "response.created", sequenceNumber: 0, responseId, response: inProgressResponse() }));
    const frames = projector.project(wrap({ type: "response.completed", sequenceNumber: 1, responseId, response }));
    return frames.filter((frame) => frame !== "data: [DONE]\n\n").map(payload).filter((chunk) => "usage" in chunk).map((chunk) => chunk.usage);
  };

  it("leaves prompt_tokens_details out when neither count is known", () => {
    const response = { ...completedResponse([]), usage: usage({}) };
    const expected = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    assert.deepEqual(encodeOpenAiChatPublicResponse(result(response), meta).usage, expected);
    assert.deepEqual(streamedUsage(response), [expected]);
  });
});
