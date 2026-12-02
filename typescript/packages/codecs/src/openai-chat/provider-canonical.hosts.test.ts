import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";
import {
  fidelityDecision,
  fidelityReport,
  CanonicalValidationError,
  providerEgressContext,
  type CanonicalResponseRequest,
  type InputItem,
  type OutputItem,
  type ProviderIngressContext,
} from "@tokedex/core/ir";
import {
  analyzeOpenAiChatRequest,
  createOpenAiChatStreamDecoder,
  decodeOpenAiChatResponse,
  encodeOpenAiChatRequest,
  OPENAI_CHAT_PROFILE,
  type OpenAiChatHostConventions,
} from "./provider-canonical.js";

// Chat Completions shapes that OpenAI-compatible hosts send and OpenAI does
// not: reasoning under `reasoning` or `reasoning_content`, and an explicit
// empty content beside tool calls. A trusted host adapter opts into the
// stricter conventions; every other caller keeps the lenient defaults.

const HOST: OpenAiChatHostConventions = { exactReasoningAliases: true, preserveEmptyAssistantContent: true };

function ingress(): ProviderIngressContext {
  let next = 0;
  return { profile: OPENAI_CHAT_PROFILE, requestModel: "host-model", publicResponseIdFor: () => `resp_${(next += 1)}` };
}

function completion(message: Record<string, unknown>) {
  return {
    id: "chatcmpl-host", object: "chat.completion", created: 1, model: "host-model",
    choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", ...message } }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
}


function reasoning(message: Record<string, unknown>, conventions?: OpenAiChatHostConventions): string[] {
  return decodeOpenAiChatResponse(completion(message), ingress(), conventions).responses[0]!.output
    .flatMap((item) => item.type === "reasoning" ? [item.content.map((part) => part.text).join("")] : []);
}

function streamedReasoning(delta: Record<string, unknown>, conventions?: OpenAiChatHostConventions): string {
  const decoder = createOpenAiChatStreamDecoder(ingress(), conventions);
  return decoder.decode({ id: "chatcmpl-host", object: "chat.completion.chunk", created: 1, model: "host-model", choices: [{ index: 0, delta, finish_reason: null }] })
    .flatMap(({ event }) => event.type === "response.reasoning_text.delta" ? [event.delta] : []).join("");
}

function encodedAssistant(input: readonly InputItem[], conventions?: OpenAiChatHostConventions): Record<string, unknown> | undefined {
  const body = encodeOpenAiChatRequest(
    { model: "host-model", input: [{ type: "message", role: "user", content: "Hi" }, ...input] },
    providerEgressContext(OPENAI_CHAT_PROFILE, "https://host.test/v1/chat/completions", undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport())),
    conventions,
  ) as { messages: Record<string, unknown>[] };
  return body.messages.find((message) => message.role === "assistant");
}

describe("OpenAI-compatible host reasoning carriers", () => {
  it("opts into separated reasoning without changing effort or other hosts", () => {
    const context = providerEgressContext(OPENAI_CHAT_PROFILE, "https://host.test/v1/chat/completions", undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport()));
    const fields = ["separate_reasoning", "reasoning_split"] as const;
    for (const field of fields) {
      const other = fields.find((candidate) => candidate !== field)!;
      for (const stream of [false, true]) {
        for (const effort of [undefined, "none", "low", "high"] as const) {
          const request = { model: "host-model", input: "Hi", stream, ...(effort === undefined ? {} : { reasoning: { effort } }) };
          const body = encodeOpenAiChatRequest(request, context, { separateReasoningField: field }) as Record<string, unknown>;
          assert.equal(body[field], true);
          assert.equal(body[other], undefined);
          assert.equal(body["reasoning_effort"], effort);
          const control = encodeOpenAiChatRequest(request, context) as Record<string, unknown>;
          assert.equal(control[field], undefined);
          assert.equal(control["reasoning_effort"], effort);
        }
      }
    }
    const conventions: OpenAiChatHostConventions = { separateReasoningField: "separate_reasoning" };
    assert.throws(() => encodeOpenAiChatRequest({
      model: "host-model", input: "Hi", providerOptions: { other: { openai: { separate_reasoning: false } } },
    }, context, conventions), /canonical field override/);
    assert.throws(() => encodeOpenAiChatRequest({
      model: "host-model", input: "Hi", reasoning: { effort: "none" }, providerOptions: { other: { openai: { reasoning_effort: "high" } } },
    }, context, conventions), /canonical field override/);
  });


  it("refuses carriers that disagree for a host adapter, buffered and streamed", () => {
    assert.throws(() => reasoning({ content: "ok", reasoning: "thought", reasoning_content: "other" }, HOST), /reasoning and reasoning_content disagree/u);
    assert.throws(() => streamedReasoning({ reasoning: "thou", reasoning_content: "other" }, HOST), /reasoning and reasoning_content disagree/u);
  });


  it("replays reasoning through reasoning_content", () => {
    const assistant = encodedAssistant([
      { type: "reasoning", assistantMessageId: "a1", content: [{ type: "reasoning_text", text: "thought" }], summary: [] },
      { type: "message", role: "assistant", assistantMessageId: "a1", content: [{ type: "output_text", text: "ok", annotations: [] }] },
    ]);
    assert.equal(assistant?.["reasoning_content"], "thought");
    assert.equal(assistant !== undefined && "reasoning" in assistant, false);
  });

  it("replays reasoning through the host's reasoning field when it names one", () => {
    const assistant = encodedAssistant([
      { type: "reasoning", assistantMessageId: "a1", content: [{ type: "reasoning_text", text: "thou" }], summary: [] },
      { type: "reasoning", assistantMessageId: "a1", content: [{ type: "reasoning_text", text: "ght" }], summary: [] },
      { type: "message", role: "assistant", assistantMessageId: "a1", content: [{ type: "output_text", text: "ok", annotations: [] }] },
    ], { ...HOST, reasoningReplayField: "reasoning" });
    assert.equal(assistant?.["reasoning"], "thought");
    assert.equal(assistant !== undefined && "reasoning_content" in assistant, false);
  });
});

describe("OpenAI-compatible host assistant content", () => {
  const call: InputItem = { type: "function_call", assistantMessageId: "a1", callId: "call_1", callIdSource: "provider", name: "lookup", arguments: "{}" };

  const empty: readonly InputItem[] = [
    { type: "message", role: "assistant", assistantMessageId: "a1", content: [{ type: "output_text", text: "", annotations: [] }] },
    call,
  ];

  it("replays an explicit empty text part as \"\" and an absent one as null for a host adapter", () => {
    assert.equal(encodedAssistant(empty, HOST)?.["content"], "");
    assert.equal(encodedAssistant([call], HOST)?.["content"], null);
  });

  it("keeps the lenient default for every other caller: both replay as null", () => {
    assert.equal(encodedAssistant(empty)?.["content"], null);
    assert.equal(encodedAssistant([call])?.["content"], null);
  });

});

describe("OpenAI-compatible host output cap field", () => {
  const capFields = (conventions?: OpenAiChatHostConventions): Record<string, unknown> => {
    const body = encodeOpenAiChatRequest(
      { model: "host-model", input: "Hi", maxOutputTokens: 20 },
      providerEgressContext(OPENAI_CHAT_PROFILE, "https://host.test/v1/chat/completions", undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport())),
      conventions,
    ) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(body).filter(([key]) => key.startsWith("max_")));
  };

  it("writes the caller's cap as max_completion_tokens unless the host names another field", () => {
    assert.deepEqual(capFields(), { max_completion_tokens: 20 });
    assert.deepEqual(capFields(HOST), { max_completion_tokens: 20 });
    assert.deepEqual(capFields({ ...HOST, maxTokensField: "max_tokens" }), { max_tokens: 20 });
  });
});

// Moonshot refuses a named tool_choice but honours "required", which over the
// named tool alone forces the same call.
describe("OpenAI-compatible host named tool choice as required", () => {
  const AS_REQUIRED: OpenAiChatHostConventions = { ...HOST, namedToolChoiceAsRequired: true };
  const CODE = "provider.openai_compatible.named_tool_choice_as_required";
  const context = providerEgressContext(OPENAI_CHAT_PROFILE, "https://host.test/v1/chat/completions", undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport()));
  const fn = (name: string) => ({ type: "function" as const, name, parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } });
  const request = (toolChoice: NonNullable<CanonicalResponseRequest["toolChoice"]>, extra: Partial<CanonicalResponseRequest> = {}): CanonicalResponseRequest => ({
    model: "host-model", input: "Hi", tools: [fn("get_weather"), fn("get_time")], toolChoice, parallelToolCalls: false, ...extra,
  });
  const sent = (body: CanonicalResponseRequest, conventions: OpenAiChatHostConventions) => {
    const encoded = encodeOpenAiChatRequest(body, context, conventions) as Record<string, unknown>;
    return {
      tools: (encoded["tools"] as { function: { name: string } }[]).map((tool) => tool.function.name),
      tool_choice: encoded["tool_choice"],
      parallel_tool_calls: encoded["parallel_tool_calls"],
    };
  };
  const disclosed = (body: CanonicalResponseRequest, conventions: OpenAiChatHostConventions) =>
    analyzeOpenAiChatRequest(body, OPENAI_CHAT_PROFILE, "strict", conventions).issues.filter((issue) => issue.code === CODE);

  it("sends a named function choice as required over the named tool alone, disclosed once", () => {
    for (const stream of [false, true]) {
      const named = request({ type: "function", name: "get_time" }, { stream });
      assert.deepEqual(sent(named, AS_REQUIRED), { tools: ["get_time"], tool_choice: "required", parallel_tool_calls: false });
      const analysis = analyzeOpenAiChatRequest(named, OPENAI_CHAT_PROFILE, "strict", AS_REQUIRED);
      assert.equal(analysis.fidelity, "lossless_transform");
      assert.deepEqual(analysis.issues.filter((issue) => issue.code === CODE), [{
        code: CODE, path: "$.toolChoice", feature: "named tool choice", fidelity: "lossless_transform",
        reason: 'This host refuses a named tool_choice, so the choice is sent as "required" with the named tool the only one declared.',
      }]);
    }
  });


  it("sends auto, required, none and a choice naming no declared tool as they came", () => {
    for (const choice of ["auto", "required", "none"] as const) {
      assert.deepEqual(sent(request(choice), AS_REQUIRED), { tools: ["get_weather", "get_time"], tool_choice: choice, parallel_tool_calls: false }, choice);
      assert.deepEqual(disclosed(request(choice), AS_REQUIRED), [], choice);
    }
    const undeclared = request({ type: "function", name: "get_stock" });
    assert.deepEqual(sent(undeclared, AS_REQUIRED), { tools: ["get_weather", "get_time"], tool_choice: { type: "function", function: { name: "get_stock" } }, parallel_tool_calls: false });
    assert.deepEqual(disclosed(undeclared, AS_REQUIRED), []);
  });

});

const chunk = (body: Record<string, unknown>) => ({ id: "chatcmpl-host", object: "chat.completion.chunk", created: 1, model: "host-model", ...body });
const answer = { choices: [{ index: 0, delta: { content: "READY" }, finish_reason: null }] };

function completedUsage(chunks: readonly Record<string, unknown>[]) {
  const decoder = createOpenAiChatStreamDecoder(ingress());
  const events = [...chunks.flatMap((body) => decoder.decode(chunk(body))), ...decoder.finish()];
  const completed = events.find(({ event }) => event.type === "response.completed")?.event;
  return completed !== undefined && "response" in completed ? completed.response.usage : undefined;
}

// Without stream_options.include_usage, Moonshot reports usage only in the
// finish chunk's choice. A top-level usage chunk always wins over it.
describe("OpenAI Chat streamed usage", () => {
  const choiceUsage = { prompt_tokens: 90, completion_tokens: 33, total_tokens: 123, completion_tokens_details: { reasoning_tokens: 17 } };






  it("leaves incomplete buffered, top-level and choice usage absent", () => {
    for (const usage of [undefined, null, {}, { prompt_tokens: 90 }, { completion_tokens: 33 }, { total_tokens: 123 }, { prompt_tokens_details: { cached_tokens: 20 } }]) {
      assert.equal(decodeOpenAiChatResponse({ ...completion({ content: "READY" }), usage }, ingress()).responses[0]!.usage, undefined);
      assert.equal(completedUsage([answer, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }]), undefined);
      assert.equal(completedUsage([answer, { choices: [{ index: 0, delta: {}, finish_reason: "stop", usage }] }]), undefined);
    }
  });

  it("retains explicitly reported zero totals and validates complete counts", () => {
    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    const expected = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    assert.deepEqual(decodeOpenAiChatResponse({ ...completion({ content: "READY" }), usage }, ingress()).responses[0]!.usage, expected);
    assert.deepEqual(completedUsage([answer, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }]), expected);
    for (const invalid of [{ prompt_tokens: -1, completion_tokens: 2 }, { prompt_tokens: 1, completion_tokens: 0.5 }, { prompt_tokens: 1, completion_tokens: 2, total_tokens: 4 }]) {
      assert.throws(() => decodeOpenAiChatResponse({ ...completion({ content: "READY" }), usage: invalid }, ingress()));
      assert.throws(() => completedUsage([answer, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: invalid }]));
    }
  });

  it("waits for both cumulative counters and retains them through partial updates", () => {
    const reports = [
      { completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 3 } },
      { prompt_tokens: 20, total_tokens: 30, prompt_tokens_details: { cached_tokens: 5 } },
      {},
      { completion_tokens: 12, total_tokens: 32 },
    ];
    const expected = { inputTokens: 20, outputTokens: 12, totalTokens: 32, inputTokensDetails: { cachedTokens: 5 }, outputTokensDetails: { reasoningTokens: 3, answerTokens: 9 } };
    const finish = { index: 0, delta: {}, finish_reason: "stop" };
    assert.deepEqual(completedUsage([answer, { choices: [finish] }, ...reports.map((usage) => ({ choices: [], usage }))]), expected);
    assert.deepEqual(completedUsage([answer, ...reports.map((usage) => ({ choices: [{ ...finish, usage }] }))]), expected);
  });


  it("rejects invalid partial delta counts before they can sum into valid totals", () => {
    for (const invalid of [-1, 0.5]) for (const source of ["top-level", "choice"]) {
      const decoder = createOpenAiChatStreamDecoder({ ...ingress(), profile: { ...OPENAI_CHAT_PROFILE, usage: { ...OPENAI_CHAT_PROFILE.usage, streaming: "delta" } } });
      assert.throws(() => {
        decoder.decode(chunk(answer));
        for (const usage of [{ prompt_tokens: invalid }, { prompt_tokens: invalid === -1 ? 2 : 0.5, completion_tokens: 1 }]) {
          decoder.decode(chunk(source === "choice"
            ? { choices: [{ index: 0, delta: {}, finish_reason: "stop", usage }] }
            : { choices: [], usage }));
        }
        decoder.decode(chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }));
        decoder.finish();
      }, (error: unknown) => error instanceof CanonicalValidationError && error.path === "$.usage.inputTokens");
    }
  });

  it("keeps complete multi-candidate usage at invocation level once", () => {
    for (const [usage, expected] of [
      [{ prompt_tokens: 9 }, undefined],
      [{ prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 }, { inputTokens: 9, outputTokens: 4, totalTokens: 13 }],
    ] as const) {
      const choices = [0, 1].map((index) => ({ index, finish_reason: "stop", message: { role: "assistant", content: "READY" } }));
      const buffered = decodeOpenAiChatResponse({ ...completion({ content: "READY" }), choices, usage }, ingress());
      assert.deepEqual(buffered.invocation?.usage, expected);
      assert.ok(buffered.responses.every((response) => response.usage === undefined));
      const decoder = createOpenAiChatStreamDecoder(ingress());
      decoder.decode(chunk({ choices: choices.map(({ index }) => ({ index, delta: { content: "READY" }, finish_reason: "stop" })) }));
      decoder.decode(chunk({ choices: [], usage }));
      const terminals = decoder.finish();
      assert.deepEqual(terminals.flatMap((event) => "invocation" in event ? [event.invocation?.usage] : []), [expected]);
      assert.ok(terminals.filter(({ event }) => "response" in event).every(({ event }) => "response" in event && event.response.usage === undefined));
    }
  });
});

// OpenAI, Novita and Moonshot count prompt-cache writes in
// `prompt_tokens_details.cache_write_tokens`, inside `prompt_tokens`;
// DeepInfra sends null there. Only a number is a report, and a reported zero
// stays zero rather than unknown.
describe("OpenAI Chat cache-write usage", () => {
  const usageWith = (cacheWrite: unknown) => ({
    prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40, ...(cacheWrite === undefined ? {} : { cache_write_tokens: cacheWrite }) },
  });
  const cases = [
    { name: "a written count", cacheWrite: 12, details: { cachedTokens: 40, cacheWriteTokens: 12 } },
    { name: "a reported zero", cacheWrite: 0, details: { cachedTokens: 40, cacheWriteTokens: 0 } },
    { name: "a null count", cacheWrite: null, details: { cachedTokens: 40 } },
    { name: "an absent count", cacheWrite: undefined, details: { cachedTokens: 40 } },
  ];

  for (const { name, cacheWrite, details } of cases) {
    const expected = { inputTokens: 100, outputTokens: 20, totalTokens: 120, inputTokensDetails: details };

    it(`decodes ${name} from a buffered completion`, () => {
      const body = { ...completion({ content: "READY" }), usage: usageWith(cacheWrite) };
      assert.deepEqual(decodeOpenAiChatResponse(body, ingress()).responses[0]!.usage, expected);
    });

    it(`decodes ${name} from a streamed usage chunk and from a choice's usage`, () => {
      const finish = { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
      assert.deepEqual(completedUsage([answer, finish, { choices: [], usage: usageWith(cacheWrite) }]), expected);
      assert.deepEqual(completedUsage([answer, { choices: [{ ...finish.choices[0], usage: usageWith(cacheWrite) }] }]), expected);
    });
  }
});

describe("OpenAI request options on Chat Completions", () => {
  const OPENAI: OpenAiChatHostConventions = { openAiRequestOptions: true };
  const request = (extra: Partial<CanonicalResponseRequest>): CanonicalResponseRequest => ({ model: "gpt-test", input: [{ type: "message", role: "user", content: "Hi" }], ...extra });
  const encode = (input: CanonicalResponseRequest, conventions?: OpenAiChatHostConventions) =>
    encodeOpenAiChatRequest(input, providerEgressContext(OPENAI_CHAT_PROFILE, "https://openai.test/v1/chat/completions", undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport())), conventions) as Record<string, unknown>;
  const issues = (input: CanonicalResponseRequest, conventions?: OpenAiChatHostConventions) =>
    analyzeOpenAiChatRequest(input, OPENAI_CHAT_PROFILE, "strict", conventions).issues.map((issue) => issue.path);

  it("sends a cache key and retention, a safety identifier and a prediction to OpenAI", () => {
    const body = encode(request({
      promptCache: { key: "conversation-1", retention: "24h" },
      providerOptions: { openai: { safetyIdentifier: "user-hash", prediction: { type: "content", content: "draft" } } },
    }), OPENAI);
    assert.equal(body["prompt_cache_key"], "conversation-1");
    assert.equal(body["prompt_cache_retention"], "24h");
    assert.equal(body["safety_identifier"], "user-hash");
    assert.deepEqual(body["prediction"], { type: "content", content: "draft" });
  });

  it("still refuses what Chat Completions has no field for, and every option on another host", () => {
    assert.deepEqual(issues(request({ providerOptions: { openai: { moderation: { model: "omni" } } } }), OPENAI), ["$.providerOptions.openai.moderation"]);
    assert.deepEqual(issues(request({ promptCache: { key: "k", mode: "explicit" } }), OPENAI), ["$.promptCache"]);
    assert.deepEqual(issues(request({ promptCache: { key: "k" }, providerOptions: { openai: { safetyIdentifier: "u" } } })), ["$.promptCache", "$.providerOptions.openai"]);
  });
});

describe("OpenAI Chat malformed responses", () => {
  const chunk = (delta: Record<string, unknown>) => ({ id: "chatcmpl-host", object: "chat.completion.chunk", created: 1, model: "host-model", choices: [{ index: 0, delta, finish_reason: null }] });
  const call = (fields: Record<string, unknown> = {}) => ({ id: "call_1", type: "function", function: { name: "weather", arguments: "{}" }, ...fields });

  it("refuses a buffered turn it could only read by dropping or guessing", () => {
    for (const message of [
      { role: "user", content: "hi" },
      { content: [{ type: "text", text: "lost" }] },
      { content: 7 },
      { content: null, tool_calls: [call({ type: "custom" })] },
      { content: null, tool_calls: [call(), call()] },
    ]) {
      const body = completion({});
      body.choices[0]!.message = message as never;
      assert.throws(() => decodeOpenAiChatResponse(body, ingress()), TypeError, JSON.stringify(message));
    }
  });

  it("refuses a streamed delta it could only read by dropping or guessing", () => {
    for (const delta of [
      { role: "tool", content: "hi" },
      { content: [{ type: "text", text: "lost" }] },
      { tool_calls: [{ index: 0, ...call({ type: "custom" }) }] },
    ]) {
      assert.throws(() => createOpenAiChatStreamDecoder(ingress()).decode(chunk(delta)), TypeError, JSON.stringify(delta));
    }
  });

  const toolDelta = (index: number, id: string | null, name: string | null, args: string | null) => chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] });
  const streamedCalls = (deltas: Record<string, unknown>[], context: Partial<ProviderIngressContext> = {}, conventions: OpenAiChatHostConventions = {}) => {
    const decoder = createOpenAiChatStreamDecoder({ ...ingress(), ...context }, conventions);
    const events = [...deltas, { ...chunk({}), choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }].flatMap((raw) => decoder.decode(raw));
    const completed = [...events, ...decoder.finish()].flatMap(({ event }) => event.type === "response.completed" ? [event.response] : [])[0];
    return completed?.output.map((item) => item.type === "function_call" ? [item.callId, item.callIdSource, item.name, item.arguments]
      : item.type === "custom_tool_call" ? [item.callId, item.callIdSource, item.name, item.input] : [item.type]);
  };



});

// Mistral's Chat Completions sends reasoning as `thinking` chunks in the
// assistant content and refuses fields its schema does not name.
describe("Mistral Chat convention", () => {
  // The reviewed row as the SDK runtime facts project it, which holds the request schema.
  const row = (JSON.parse(readFileSync(new URL("../../../../catalogue/sdk-runtime/provider-facts.v1.json", import.meta.url), "utf8")) as { readonly openAiCompatibleHosts: readonly Record<string, unknown>[] })
    .openAiCompatibleHosts.find((host) => host["providerId"] === "mistral")!;
  const SCHEMA = { hostName: row["displayName"] as string, fields: row["requestFields"] as string[] };
  const MISTRAL: OpenAiChatHostConventions = {
    ...HOST, maxTokensField: "max_tokens", reasoningReplayField: "thinking-chunk", instructionsRole: "system", seedField: "random_seed", omitStreamOptions: true,
    thinkingChunks: true, nativeFinishReasons: { model_length: "length", error: "error" }, objectCallArguments: true, requestFields: SCHEMA,
  };
  const think = (...texts: string[]) => ({ type: "thinking", thinking: texts.map((text) => ({ type: "text", text })) });
  const text = (value: string) => ({ type: "text", text: value });
  const call = (args: unknown) => ({ id: "call_1", type: "function", function: { name: "lookup", arguments: args } });
  const decoded = (message: Record<string, unknown>, conventions: OpenAiChatHostConventions = MISTRAL, choice: Record<string, unknown> = {}) => {
    const body = completion(message);
    body.choices[0] = { ...body.choices[0]!, ...choice };
    return decodeOpenAiChatResponse(body, ingress(), conventions).responses[0]!;
  };
  const lanes = (message: Record<string, unknown>) => decoded(message).output.map((item) =>
    item.type === "reasoning" ? ["reasoning", ...item.content.map((part) => part.text)]
      : item.type === "message" ? ["message", ...(typeof item.content === "string" ? [item.content] : item.content.map((part) => part.type === "output_text" ? part.text : part.type))]
        : [item.type]);
  const streamed = (deltas: readonly Record<string, unknown>[], conventions: OpenAiChatHostConventions = MISTRAL) => {
    const decoder = createOpenAiChatStreamDecoder(ingress(), conventions);
    const events = [
      ...deltas.flatMap((delta, index) => decoder.decode(chunk({ choices: [{ index: 0, delta, finish_reason: index === deltas.length - 1 ? "stop" : null }] }))),
      ...decoder.finish(),
    ].map(({ event }) => event);
    return events;
  };
  const context = providerEgressContext(OPENAI_CHAT_PROFILE, "https://host.test/v1/chat/completions", undefined, fidelityDecision(OPENAI_CHAT_PROFILE, fidelityReport()));
  const encode = (request: Partial<CanonicalResponseRequest>, conventions: OpenAiChatHostConventions = MISTRAL) =>
    encodeOpenAiChatRequest({ model: "host-model", input: "Hi", ...request }, context, conventions) as Record<string, unknown>;

  it("decodes thinking and text chunks into separate lanes, in order, one item per run", () => {
    assert.deepEqual(lanes({ content: [think("Weigh ", "both."), text("First."), think("Then"), text("Sec"), text("ond.")] }), [
      ["reasoning", "Weigh both."], ["message", "First."], ["reasoning", "Then"], ["message", "Second."],
    ]);
    assert.deepEqual(lanes({ content: [text("Lead."), think("Afterthought")] }), [["message", "Lead."], ["reasoning", "Afterthought"]]);
    assert.deepEqual(lanes({ content: [think("a"), think("b"), text("c")] }), [["reasoning", "ab"], ["message", "c"]]);
    // A thinking chunk carrying no text splits nothing and leaves no item.
    assert.deepEqual(lanes({ content: [text("a"), { type: "thinking", thinking: [], closed: true }, text("b")] }), [["message", "ab"]]);
    assert.deepEqual(lanes({ content: [think(""), text("b")] }), [["message", "b"]]);
  });


  it("keeps string content, an explicit empty string and usage as on any host", () => {
    assert.deepEqual(lanes({ content: "Plain." }), [["message", "Plain."]]);
    assert.deepEqual(lanes({ content: "" }), [["message", ""]]);
    assert.deepEqual(decoded({ content: [think("t"), text("a")] }).usage, { inputTokens: 2, outputTokens: 3, totalTokens: 5 });
  });

  it("keeps a tool-only turn with omitted, null, empty or thinking-only content, and reads object arguments as their JSON", () => {
    for (const [content, expected] of [
      [undefined, [["function_call"]]],
      [null, [["function_call"]]],
      [[], [["function_call"]]],
      [[think("Need lookup")], [["reasoning", "Need lookup"], ["function_call"]]],
    ] as const) {
      const message = { ...(content === undefined ? {} : { content }), tool_calls: [call({ key: "value", n: 2 })] };
      assert.deepEqual(lanes(message), expected, JSON.stringify(content));
      const fn = decoded(message, MISTRAL, { finish_reason: "tool_calls" }).output.find((item) => item.type === "function_call");
      assert.equal(fn?.type === "function_call" ? fn.arguments : undefined, '{"key":"value","n":2}');
    }
    const asString = decoded({ content: null, tool_calls: [call('{"key":"value"}')] }).output[0];
    assert.equal(asString?.type === "function_call" ? asString.arguments : undefined, '{"key":"value"}');
  });

  it("refuses unknown, malformed and built-in-tool chunks rather than answering empty", () => {
    for (const [content, pattern] of [
      [[{ type: "image_url", image_url: "https://example.test/a.png" }], /unsupported Mistral content chunk "image_url"/u],
      [[{ type: "future_chunk", text: "lost" }], /unsupported Mistral content chunk "future_chunk"/u],
      [[{ text: "untyped" }], /unsupported Mistral content chunk undefined/u],
      [["bare string"], /expected object/u],
      [[{ type: "text" }], /\.text: expected string/u],
      [[{ type: "text", text: 7 }], /\.text: expected string/u],
      [[{ type: "text", text: "ok", extra: true }], /\.extra: not a field/u],
      [[{ type: "thinking", thinking: "flat" }], /\.thinking: expected a chunk list/u],
      [[{ type: "thinking" }], /\.thinking: expected a chunk list/u],
      [[{ type: "thinking", thinking: [], closed: "yes" }], /\.closed: expected a boolean/u],
      [[{ type: "thinking", thinking: [], extra: 1 }], /\.extra: not a field/u],
      [[think("ok"), { type: "thinking", thinking: [{ type: "reference", reference_ids: [1] }] }], /\[1\]\.thinking\[0\]\.type: a reference chunk comes from a Mistral built-in tool/u],
      [[{ type: "thinking", thinking: [{ type: "tool_reference", tool: "web_search", title: "t" }] }], /a tool_reference chunk comes from a Mistral built-in tool/u],
      [[{ type: "thinking", thinking: [{ type: "image_url" }] }], /unsupported Mistral thinking chunk "image_url"/u],
      [[{ type: "thinking", thinking: [{ type: "text", text: "a", extra: 1 }] }], /\.extra: not a field/u],
    ] as const) {
      assert.throws(() => decoded({ content }), pattern, JSON.stringify(content));
      assert.throws(() => streamed([{ content }]), pattern, JSON.stringify(content));
    }
  });

  it("ends reasoning incomplete when its latest thinking chunk was left open, buffered or streamed", () => {
    const statuses = (output: readonly OutputItem[]) => output.map((item) => [item.type, "status" in item ? item.status : undefined]);
    const streamedStatuses = (deltas: readonly Record<string, unknown>[]) => {
      const completed = streamed(deltas).at(-1);
      return statuses(completed !== undefined && "response" in completed ? completed.response.output : []);
    };
    const open = (...texts: string[]) => ({ ...think(...texts), closed: false });
    const closing = { type: "thinking", thinking: [], closed: true };
    for (const [content, expected] of [
      [[think("a"), open("b"), text("c"), { ...think("d"), closed: true }], [["reasoning", "incomplete"], ["message", "completed"], ["reasoning", "completed"]]],
      // An empty closing chunk closes the reasoning before it; an empty open one reopens nothing.
      [[open("a"), closing, text("c")], [["reasoning", "completed"], ["message", "completed"]]],
      [[think("a"), { ...closing, closed: false }], [["reasoning", "incomplete"]]],
      [[text("a"), { ...closing, closed: false }, text("b")], [["message", "completed"]]],
      [[open("a")], [["reasoning", "incomplete"]]],
    ] as const) {
      assert.deepEqual(statuses(decoded({ content }).output), expected, JSON.stringify(content));
      assert.deepEqual(streamedStatuses(content.map((part) => ({ content: [part] }))), expected, JSON.stringify(content));
    }
    // Open chunks stay one reasoning run; a closing chunk beside the first text ends it.
    assert.deepEqual(streamedStatuses([{ content: [open("a")] }, { content: [open("b")] }, { content: [closing, text("c")] }, { content: "d" }]), [["reasoning", "completed"], ["message", "completed"]]);
    // A stream that ends while thinking is still open leaves the reasoning unfinished.
    assert.deepEqual(streamedStatuses([{ content: [open("a")] }, { content: [open("b")] }]), [["reasoning", "incomplete"]]);
  });

  it("refuses a signed thinking chunk it cannot replay, and reads a null or empty signature as none", () => {
    const signed = [{ ...think("t"), signature: "sig-abc" }, text("a")];
    assert.throws(() => decoded({ content: signed }), /\[0\]\.signature: a signed Mistral thinking chunk cannot be replayed/u);
    assert.throws(() => streamed([{ content: signed }]), /signature: a signed Mistral thinking chunk cannot be replayed/u);
    for (const signature of [null, ""]) {
      assert.deepEqual(lanes({ content: [{ ...think("t"), signature, closed: true }, text("a")] }), [["reasoning", "t"], ["message", "a"]]);
    }
  });

  it("refuses tool-call arguments that are neither a string nor an object", () => {
    for (const args of [["a"], 3, true, null]) {
      assert.throws(() => decoded({ content: null, tool_calls: [call(args)] }), /tool_calls\[0\]\.function\.arguments: expected a string or an object/u, JSON.stringify(args));
      assert.throws(() => streamed([{ content: null, tool_calls: [{ index: 0, ...call(args) }] }]), /function\.arguments: expected a string or an object/u, JSON.stringify(args));
    }
  });

  it("streams object arguments only as a call's whole arguments", () => {
    const fragment = (args: unknown) => ({ tool_calls: [{ index: 0, function: { arguments: args } }] });
    const opened = { content: null, tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup" } }] };
    assert.throws(() => streamed([opened, fragment('{"key":'), fragment({ key: "value" })]), /object arguments must carry the whole call in one delta/u);
    assert.throws(() => streamed([opened, fragment({ key: "value" }), fragment("}")]), /object arguments must carry the whole call in one delta/u);
    assert.throws(() => streamed([opened, fragment({ key: "value" }), fragment({ n: 2 })]), /object arguments must carry the whole call in one delta/u);
    const completed = streamed([opened, fragment(""), fragment({ key: "value" })]).at(-1);
    const output = completed !== undefined && "response" in completed ? completed.response.output : [];
    assert.deepEqual(output.map((item) => item.type === "function_call" ? item.arguments : item.type), ['{"key":"value"}']);
  });

  it("refuses token logprobs and a refusal beside a chunk list", () => {
    const logprobs = { content: [{ token: "a", logprob: -0.1, bytes: [97] }] };
    assert.throws(() => decoded({ content: [think("t"), text("a")] }, MISTRAL, { logprobs }), /logprobs beside Mistral content chunks/u);
    assert.throws(() => decoded({ content: [text("a")], refusal: "no" }), /refusal: Mistral content chunks carry no refusal/u);
    assert.throws(() => streamed([{ content: [think("t"), text("a")], refusal: "no" }]), /delta\.refusal: Mistral content chunks carry no refusal/u);
    assert.throws(() => streamed([{ content: [think("t"), text("a")] }, { refusal: "no" }]), /delta\.refusal: Mistral content chunks carry no refusal/u);
    assert.throws(() => streamed([{ refusal: "no" }, { content: [think("t"), text("a")] }]), /delta\.refusal: Mistral content chunks carry no refusal/u);
    assert.equal(streamed([{ refusal: "no" }, { content: "a" }]).at(-1)?.type, "response.completed");
    assert.equal(streamed([{ content: [think("t"), text("a")], refusal: null }]).at(-1)?.type, "response.completed");
    assert.deepEqual(decoded({ content: "a" }, MISTRAL, { logprobs }).output.length, 1);
  });

  it("ends an error turn as a failed error, on Mistral only", () => {
    const failed = decoded({ content: "partial" }, MISTRAL, { finish_reason: "error" });
    assert.deepEqual([failed.termination, failed.status], [{ reason: "error", nativeReason: "error" }, "failed"]);
    const generic = decoded({ content: "partial" }, HOST, { finish_reason: "error" });
    assert.deepEqual([generic.termination, generic.status], [{ reason: "unknown", nativeReason: "error" }, "completed"]);
    const decoder = createOpenAiChatStreamDecoder(ingress(), MISTRAL);
    decoder.decode(chunk({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "error" }] }));
    const terminal = decoder.finish().at(-1)?.event;
    assert.equal(terminal?.type, "response.failed");
    assert.deepEqual(terminal !== undefined && "response" in terminal ? [terminal.response.termination, terminal.response.status] : undefined, [{ reason: "error", nativeReason: "error" }, "failed"]);
  });


  it("streams thinking chunk lists then text, closing the reasoning item before text starts", () => {
    const events = streamed([
      { role: "assistant", content: [{ ...think("Weigh "), closed: false }] },
      { content: [think("bo", "th.")] },
      { content: [{ type: "thinking", thinking: [], closed: true }, text("Ans")] },
      { content: "wer." },
      { content: "" },
    ]);
    const trace = events.flatMap((event) =>
      event.type === "response.output_item.added" ? [`+${event.item.type}`]
        : event.type === "response.output_item.done" ? [`-${event.item.type}`]
          : event.type === "response.reasoning_text.delta" ? [`r:${event.delta}`]
            : event.type === "response.output_text.delta" ? [`t:${event.delta}`] : []);
    assert.deepEqual(trace, ["+reasoning", "r:Weigh ", "r:bo", "r:th.", "-reasoning", "+message", "t:Ans", "t:wer.", "-message"]);
    const completed = events.at(-1);
    assert.equal(completed?.type, "response.completed");
    const output = completed !== undefined && "response" in completed ? completed.response.output : [];
    assert.deepEqual(output.map((item) => item.type === "reasoning" ? item.content.map((part) => part.text).join("") : item.type === "message" && typeof item.content !== "string" ? item.content.map((part) => part.type === "output_text" ? part.text : "").join("") : item.type), ["Weigh both.", "Answer."]);
  });

  it("streams object tool-call arguments as their JSON beside thinking", () => {
    const events = streamed([
      { role: "assistant", content: [think("Need lookup")] },
      { content: null, tool_calls: [{ index: 0, ...call({ key: "value" }) }] },
    ]);
    const completed = events.at(-1);
    const output = completed !== undefined && "response" in completed ? completed.response.output : [];
    assert.deepEqual(output.map((item) => item.type === "function_call" ? item.arguments : item.type), ["reasoning", '{"key":"value"}']);
  });

  it("keeps refusing typed content and object arguments on every other host", () => {
    for (const conventions of [undefined, HOST, { ...HOST, reasoningReplayField: "reasoning" as const }]) {
      assert.throws(() => decodeOpenAiChatResponse(completion({ content: [think("t"), text("a")] }), ingress(), conventions), /content: expected a string or null/u);
      assert.throws(() => streamedReasoning({ content: [think("t")] }, conventions), /content: expected a string or null/u);
      const fn = decodeOpenAiChatResponse(completion({ content: null, tool_calls: [call({ key: "value" })] }), ingress(), conventions).responses[0]!.output[0];
      assert.equal(fn?.type === "function_call" ? fn.arguments : undefined, "");
    }
  });

  it("writes instructions and developer or system input as system messages", () => {
    assert.deepEqual(encode({ instructions: "Be brief." })["messages"], [{ role: "system", content: "Be brief." }, { role: "user", content: "Hi" }]);
    assert.deepEqual(encode({ instructions: "Be brief." }, HOST)["messages"], [{ role: "developer", content: "Be brief." }, { role: "user", content: "Hi" }]);
    assert.deepEqual(encode({ input: [
      { type: "message", role: "developer", content: "Rule one." },
      { type: "message", role: "system", content: [{ type: "input_text", text: "Rule two." }] },
      { type: "message", role: "user", content: "Hi" },
    ] })["messages"], [
      { role: "system", content: "Rule one." },
      { role: "system", content: [{ type: "text", text: "Rule two." }] },
      { role: "user", content: "Hi" },
    ]);
  });

  // One message's text parts replay as one text chunk, as they replay as one string elsewhere.
  it("replays reasoning as a thinking chunk ahead of the text, never as a field", () => {
    const messages = encode({ input: [
      { type: "message", role: "user", content: "Look up the value" },
      { type: "reasoning", assistantMessageId: "a1", content: [{ type: "reasoning_text", text: "Need " }, { type: "reasoning_text", text: "lookup" }], summary: [] },
      { type: "function_call", assistantMessageId: "a1", callId: "call_1", callIdSource: "provider", name: "lookup", arguments: '{"key":"value"}' },
      { type: "function_call_output", callId: "call_1", output: "found" },
      { type: "reasoning", assistantMessageId: "a2", content: [{ type: "reasoning_text", text: "Got it" }], summary: [] },
      { type: "message", role: "assistant", assistantMessageId: "a2", content: [{ type: "output_text", text: "It is ", annotations: [] }, { type: "output_text", text: "found.", annotations: [] }] },
      { type: "message", role: "assistant", assistantMessageId: "a3", content: [{ type: "output_text", text: "Plain turn.", annotations: [] }] },
      { type: "message", role: "user", content: "Again" },
    ] })["messages"];
    assert.deepEqual(messages, [
      { role: "user", content: "Look up the value" },
      { role: "assistant", content: [{ type: "thinking", thinking: [{ type: "text", text: "Need lookup" }] }], tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"key":"value"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "found" },
      { role: "assistant", content: [{ type: "thinking", thinking: [{ type: "text", text: "Got it" }] }, { type: "text", text: "It is found." }] },
      { role: "assistant", content: "Plain turn." },
      { role: "user", content: "Again" },
    ]);
    assert.equal(JSON.stringify(messages).includes("reasoning"), false);
  });

  it("replays no thinking chunk for empty reasoning", () => {
    const messages = encode({ input: [
      { type: "message", role: "user", content: "Hi" },
      { type: "reasoning", assistantMessageId: "a1", content: [{ type: "reasoning_text", text: "" }], summary: [] },
      { type: "message", role: "assistant", assistantMessageId: "a1", content: [{ type: "output_text", text: "Hello.", annotations: [] }] },
      { type: "reasoning", assistantMessageId: "a2", content: [], summary: [] },
      { type: "function_call", assistantMessageId: "a2", callId: "call_1", callIdSource: "provider", name: "lookup", arguments: "{}" },
    ] })["messages"];
    assert.deepEqual(messages, [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello." },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
    ]);
  });

  it("keeps an empty assistant text as the host adapter's empty string and an absent one as null", () => {
    const fnCall: InputItem = { type: "function_call", assistantMessageId: "a1", callId: "call_1", callIdSource: "provider", name: "lookup", arguments: "{}" };
    const empty: InputItem = { type: "message", role: "assistant", assistantMessageId: "a1", content: [{ type: "output_text", text: "", annotations: [] }] };
    const assistantOf = (input: InputItem[]) => (encode({ input: [{ type: "message", role: "user", content: "Hi" }, ...input] })["messages"] as Record<string, unknown>[])[1];
    assert.equal(assistantOf([empty, fnCall])?.["content"], "");
    assert.equal(assistantOf([fnCall])?.["content"], null);
  });

  it("sends a seed as random_seed, the cap as max_tokens and no stream_options", () => {
    const body = encode({ seed: 7, maxOutputTokens: 20, stream: true, streamOptions: { includeUsage: true }, reasoning: { effort: "high" } });
    assert.deepEqual(body, { model: "host-model", messages: [{ role: "user", content: "Hi" }], max_tokens: 20, stream: true, reasoning_effort: "high", random_seed: 7 });
    assert.deepEqual(encode({ seed: 7, stream: true, streamOptions: { includeUsage: true } }, HOST)["seed"], 7);
    assert.deepEqual(encode({ stream: true, streamOptions: { includeUsage: true } }, HOST)["stream_options"], { include_usage: true });
  });

  it("refuses before encoding what Mistral's request schema has no field for", () => {
    const refused = (request: Partial<CanonicalResponseRequest>) =>
      analyzeOpenAiChatRequest({ model: "host-model", input: "Hi", ...request }, OPENAI_CHAT_PROFILE, "strict", MISTRAL).issues.filter((issue) => issue.fidelity === "unsupported").map((issue) => [issue.path, issue.feature]);
    assert.deepEqual(refused({ user: "end-user-1" }), [["$.user", "end-user identifier"]]);
    assert.deepEqual(refused({ stream: true, streamOptions: { includeUsage: false } }), [["$.streamOptions.includeUsage", "usage left out of the stream"]]);
    assert.deepEqual(analyzeOpenAiChatRequest({ model: "host-model", input: "Hi", stream: true, streamOptions: { includeUsage: false } }, OPENAI_CHAT_PROFILE, "strict", MISTRAL).issues.filter((issue) => issue.path === "$.streamOptions.includeUsage").map((issue) => issue.reason), ["usage on the stream without stream_options is unverified"]);
    assert.deepEqual(refused({ stream: true, streamOptions: { includeUsage: true } }), []);
    assert.deepEqual(refused({ logitBias: { "42": 5 } }), [["$.logitBias", "logit bias"]]);
    assert.deepEqual(refused({ providerOptions: { other: { openai: { safe_prompt: true, store_hint: 1 } } } }), [["$.providerOptions.other.openai.store_hint", "request field store_hint"]]);
    assert.deepEqual(refused({ input: [{ type: "message", role: "user", name: "ana", content: "Hi" }] }), [["$.input[0].name", "message name"]]);
    assert.deepEqual(refused({ input: [{ type: "message", role: "assistant", assistantMessageId: "a1", content: [{ type: "refusal", refusal: "No." }] }] }), [["$.input[0].content", "assistant refusal"]]);
    assert.deepEqual(refused({ input: [{ type: "message", role: "assistant", assistantMessageId: "a1", name: "bot", content: "ok" }] }), [["$.input[0].name", "assistant message name"]]);
    assert.deepEqual(refused({ input: [{ type: "message", role: "user", content: [{ type: "input_file", filename: "a.pdf", source: { type: "base64", mediaType: "application/pdf", data: "JVBERi0=" } }] }] }), [["$.input[0].content[0]", "inline PDF"]]);
    assert.deepEqual(refused({ input: [{ type: "function_call", assistantMessageId: "a1", callId: "call_1", callIdSource: "provider", name: "lookup", arguments: "{}", providerState: [{ type: "google.thought_signature", signature: "c2ln", encoding: "base64" }] }] }), [["$.input[0]", "function call metadata/replay state"]]);
    for (const request of [{ user: "end-user-1" }, { logitBias: { "42": 5 } }]) {
      assert.throws(() => encode(request), /unsupported/u);
      assert.doesNotThrow(() => encode(request, HOST));
    }
    // A safe_prompt option is a Mistral field, so it is sent as given.
    assert.equal(encode({ providerOptions: { other: { openai: { safe_prompt: true } } } })["safe_prompt"], true);
  });


  // Each capability is a row field of its own: alone, it takes effect and
  // every other behaviour stays as on a generic host.
});

describe("String-only message content host", () => {
  // Sarvam's schema refuses a content list: "Input should be a valid string".
  it("refuses a tool result's image before dispatch, since it would go as a content part", () => {
    const request: CanonicalResponseRequest = {
      model: "host-model",
      input: [
        { type: "message", role: "user", content: "Look." },
        { type: "function_call", assistantMessageId: "a1", callId: "call_1", callIdSource: "provider", name: "look", arguments: "{}" },
        { type: "function_call_output", callId: "call_1", output: [{ type: "input_image", source: { type: "url", url: "https://host.test/a.png" } }] },
      ],
    };
    const analysis = analyzeOpenAiChatRequest(request, OPENAI_CHAT_PROFILE, "strict", { stringMessageContent: true });
    assert.equal(analysis.fidelity, "unsupported");
    const refused = analysis.issues.filter(({ fidelity }) => fidelity === "unsupported");
    assert.deepEqual(refused.map(({ path, reason }) => [path, reason]), [["$.input[2].output[0]", "this host takes message content as a string only"]]);
  });
});
