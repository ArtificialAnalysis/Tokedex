import assert from "node:assert/strict";
import { test } from "vitest";

import { synthesizeStream } from "./sse.js";
import { recordedModels, thinkingVariantKey } from "./fixtures.js";
import { requestsThinking, serveFixture } from "./template.js";

test("keeps Anthropic thinking usage within its inclusive output total", () => {
  const served = serveFixture({
    fixture: {
      key: "thinking-usage",
      provider: "anthropic",
      responses: {
        "claude-opus-5": {
          body: {
            content: [
              { signature: "signature", thinking: "reasoning", type: "thinking" },
              { text: "ok", type: "text" },
            ],
            id: "msg_fixture",
            model: "claude-opus-5",
            role: "assistant",
            stop_reason: "end_turn",
            type: "message",
            usage: {
              input_tokens: 1,
              output_tokens: 21,
              output_tokens_details: { thinking_tokens: 21 },
            },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "messages",
    },
    requestChars: 1,
    requestedModel: "claude-opus-5",
  });

  assert.ok(served);
  assert.ok(typeof served.body === "object" && served.body !== null);
  const body = served.body as { usage?: Record<string, unknown> };
  assert.deepEqual(body.usage?.output_tokens, 21);
});

const REASONING_ITEM = Object.freeze({
  encrypted_content: "MOCKENC:recorded",
  id: "rs_fixture",
  summary: [],
  type: "reasoning",
});

function reasoningFixture(provider = "openai") {
  return {
    key: "one-shot",
    provider,
    responses: {
      "gpt-5-mini-2025-08-07": {
        body: {
          id: "resp_fixture",
          model: "gpt-5-mini-2025-08-07",
          object: "response",
          output: [
            { ...REASONING_ITEM },
            {
              content: [{ text: "AA_MATRIX_ONE_SHOT_419", type: "output_text" }],
              id: "msg_fixture",
              role: "assistant",
              status: "completed",
              type: "message",
            },
          ] as Record<string, unknown>[],
          status: "completed",
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "responses",
  };
}


// On 2026-09-26 three live gpt-5-mini-2025-08-07 Responses calls with no
// include (store false twice, store true once) each returned encrypted_content
// on their one reasoning item. The double serves what the provider sends.
const REQUESTS: (Record<string, unknown> | undefined)[] = [
  undefined,
  { include: null, model: "gpt-5-mini-2025-08-07", store: false },
  { model: "gpt-5-mini-2025-08-07", store: true },
  { include: ["message.output_text.logprobs"], model: "m" },
  { include: ["reasoning.encrypted_content"], model: "m", store: false },
];

test("an OpenAI reasoning item is served as recorded, whatever the request's include and store", () => {
  for (const requestBody of REQUESTS) {
    const served = serveFixture({
      fixture: reasoningFixture(),
      requestChars: 1,
      requestedModel: "gpt-5-mini-2025-08-07",
      ...(requestBody === undefined ? {} : { requestBody }),
    });
    assert.ok(served);
    assert.equal(
      JSON.stringify((served.body as { output: unknown[] }).output[0]),
      JSON.stringify(REASONING_ITEM),
      JSON.stringify(requestBody),
    );
    assert.equal(served.mismatch, undefined, JSON.stringify(requestBody));
  }
});

/** The stream's events, parsed from its data frames. */
function streamEvents(include: unknown, status = "completed") {
  const fixture = reasoningFixture();
  fixture.responses["gpt-5-mini-2025-08-07"].body.status = status;
  const served = serveFixture({
    fixture,
    requestBody: { include, model: "m", stream: true },
    requestChars: 1,
    requestedModel: "gpt-5-mini-2025-08-07",
  });
  return synthesizeStream("responses", served?.body as never)
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: {"))
    .map(
      (frame) =>
        JSON.parse(frame.slice("data: ".length)) as {
          type: string;
          item?: Record<string, unknown>;
          response?: { output: Record<string, unknown>[] };
        },
    );
}

test("a streamed Responses answer carries the recorded encrypted reasoning, whatever the request's include", () => {
  for (const status of ["completed", "incomplete", "failed"]) {
    for (const include of [null, ["reasoning.encrypted_content"]]) {
      const events = streamEvents(include, status);
      const reasoningItems = events.flatMap((event) =>
        event.item?.type === "reasoning" ? [event.item] : [],
      );
      // The reasoning item's added and done events, and the terminal output.
      assert.equal(reasoningItems.length, 2);
      assert.ok(
        reasoningItems.every(
          (item) => item.encrypted_content === "MOCKENC:recorded",
        ),
      );
      const terminal = events.at(-1);
      assert.equal(terminal?.type, `response.${status}`);
      assert.equal(
        terminal?.response?.output[0]?.encrypted_content,
        "MOCKENC:recorded",
      );
    }
  }
});

// grok-4.7 returned encrypted_content without the include (live probe,
// 2026-10-16), and the router asks for it on every request, so the double
// serves xAI's reasoning as recorded.
test("xAI's reasoning item is served as recorded, whatever the request's include", () => {
  for (const [include, stream] of [
    [undefined, false],
    [null, true],
    [["message.output_text.logprobs"], false],
    [["reasoning.encrypted_content"], true],
  ] as const) {
    const served = serveFixture({
      fixture: reasoningFixture("xai"),
      requestBody: { model: "grok-4.7", stream, ...(include === undefined ? {} : { include }) },
      requestChars: 1,
      requestedModel: "gpt-5-mini-2025-08-07",
    });
    assert.ok(served);
    assert.equal(
      JSON.stringify((served.body as { output: unknown[] }).output[0]),
      JSON.stringify(REASONING_ITEM),
      JSON.stringify(include),
    );
    assert.equal(served.mismatch, undefined);
    assert.ok(synthesizeStream("responses", served.body as never).includes("MOCKENC:recorded"), JSON.stringify(include));
  }
});

test("a recording whose reasoning lacks encrypted content is a mismatch for any request", () => {
  const unencrypted = reasoningFixture();
  delete (
    unencrypted.responses["gpt-5-mini-2025-08-07"].body.output[0] as {
      encrypted_content?: string;
    }
  ).encrypted_content;
  for (const requestBody of REQUESTS) {
    const serve = (fixture: ReturnType<typeof reasoningFixture>) =>
      serveFixture({
        fixture,
        requestChars: 1,
        requestedModel: "gpt-5-mini-2025-08-07",
        ...(requestBody === undefined ? {} : { requestBody }),
      });
    assert.match(
      serve(unencrypted)?.mismatch ?? "",
      /the recording's reasoning carries no encrypted_content, which the provider returns with every reasoning item/u,
      JSON.stringify(requestBody),
    );
    assert.equal(serve(reasoningFixture())?.mismatch, undefined);
  }
  // One reasoning item without it is enough.
  const partly = reasoningFixture();
  const partlyBody = partly.responses["gpt-5-mini-2025-08-07"].body;
  partlyBody.output = [
    partlyBody.output[0] as Record<string, unknown>,
    { id: "rs_second", summary: [], type: "reasoning" },
    ...partlyBody.output.slice(1),
  ];
  assert.match(
    serveFixture({
      fixture: partly,
      requestChars: 1,
      requestedModel: "gpt-5-mini-2025-08-07",
    })?.mismatch ?? "",
    /carries no encrypted_content/u,
  );
  // Only OpenAI's reasoning is held to it.
  const other = reasoningFixture("azure");
  delete (
    other.responses["gpt-5-mini-2025-08-07"].body.output[0] as {
      encrypted_content?: string;
    }
  ).encrypted_content;
  assert.equal(
    serveFixture({
      fixture: other,
      requestChars: 1,
      requestedModel: "gpt-5-mini-2025-08-07",
    })?.mismatch,
    undefined,
  );
});

test("a recording from a model that does not reason is no mismatch", () => {
  const fixture = reasoningFixture();
  const recorded = fixture.responses["gpt-5-mini-2025-08-07"];
  const withoutReasoning = {
    ...fixture,
    responses: {
      "gpt-4o-mini-2024-07-18": {
        ...recorded,
        body: {
          ...recorded.body,
          model: "gpt-4o-mini-2024-07-18",
          output: recorded.body.output.filter(
            (item) => item.type !== "reasoning",
          ),
        },
      },
    },
  };
  for (const requestBody of REQUESTS) {
    const served = serveFixture({
      fixture: withoutReasoning,
      requestChars: 1,
      requestedModel: "gpt-4o-mini-2024-07-18",
      ...(requestBody === undefined ? {} : { requestBody }),
    });
    assert.ok(served);
    assert.equal(served.mismatch, undefined);
    assert.deepEqual(
      (served.body as { output: { type: string }[] }).output.map(
        (item) => item.type,
      ),
      ["message"],
    );
  }
});

test("other providers' signatures are served as recorded", () => {
  const anthropic = serveFixture({
    fixture: {
      key: "one-shot",
      provider: "anthropic",
      responses: {
        "claude-opus-5": {
          body: {
            content: [
              { signature: "MOCKENC:sig", thinking: "t", type: "thinking" },
              { text: "ok", type: "text" },
            ],
            id: "msg_fixture",
            model: "claude-opus-5",
            role: "assistant",
            stop_reason: "end_turn",
            type: "message",
            usage: { input_tokens: 1, output_tokens: 2 },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "messages",
    },
    requestBody: { model: "claude-opus-5" },
    requestChars: 1,
    requestedModel: "claude-opus-5",
  });
  assert.match(JSON.stringify(anthropic?.body), /"signature":"MOCKENC:sig"/u);
  const google = serveFixture({
    fixture: {
      key: "one-shot",
      provider: "google",
      responses: {
        "gemini-2.5-flash": {
          body: {
            candidates: [
              {
                content: {
                  parts: [
                    { text: "ok", thoughtSignature: "MOCKENC:thought" },
                  ],
                  role: "model",
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: { candidatesTokenCount: 1, promptTokenCount: 1 },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "generate-content",
    },
    requestBody: {},
    requestChars: 1,
    requestedModel: "gemini-2.5-flash",
  });
  assert.match(
    JSON.stringify(google?.body),
    /"thoughtSignature":"MOCKENC:thought"/u,
  );
  // A Responses recording from any provider but OpenAI is left alone.
  const other = serveFixture({
    fixture: reasoningFixture("other"),
    requestBody: {},
    requestChars: 1,
    requestedModel: "gpt-5-mini-2025-08-07",
  });
  assert.match(JSON.stringify(other?.body), /MOCKENC:recorded/u);
});

test("reports the recorded model that stands in for an unrecorded one", () => {
  const fixture = {
    key: "one-shot",
    provider: "openai",
    responses: {
      "gpt-4o-mini": {
        body: { id: "resp_fixture", model: "gpt-4o-mini", object: "response", output: [], status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "responses",
  };
  const exact = serveFixture({ fixture, requestChars: 1, requestedModel: "gpt-4o-mini" });
  assert.equal(exact?.fallbackFrom, undefined);
  const fallback = serveFixture({ fixture, requestChars: 1, requestedModel: "gpt-5.6-luna" });
  assert.equal(fallback?.fallbackFrom, "gpt-4o-mini");
});

test("a request that turns Anthropic thinking on is served the model's thinking recording", () => {
  const message = (text: string, thinking: boolean) => ({
    body: {
      content: [
        ...(thinking
          ? [
              {
                signature: "MOCKENC:signed",
                thinking: "Plan the call.",
                type: "thinking",
              },
            ]
          : []),
        { text, type: "text" },
      ],
      id: "msg_fixture",
      model: "claude-haiku-4-5-20251001",
      role: "assistant",
      stop_reason: "end_turn",
      type: "message",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    status: 200,
  });
  const fixture = {
    key: "agent-tool",
    provider: "anthropic",
    responses: {
      "claude-haiku-4-5-20251001": message("plain", false),
      [thinkingVariantKey("claude-haiku-4-5-20251001")]: message(
        "thought",
        true,
      ),
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "messages",
  };
  const serve = (
    requestBody: Record<string, unknown> | undefined,
    requestedModel = "claude-haiku-4-5-20251001",
  ) => serveFixture({ fixture, requestBody, requestChars: 1, requestedModel });
  for (const thinking of [
    { type: "enabled", budget_tokens: 4096 },
    { type: "adaptive" },
  ]) {
    assert.match(
      JSON.stringify(serve({ thinking })?.body),
      /MOCKENC:signed/u,
      thinking.type,
    );
  }
  for (const body of [undefined, {}, { thinking: { type: "disabled" } }]) {
    const served = serve(body);
    assert.doesNotMatch(
      JSON.stringify(served?.body),
      /"thinking"/u,
      JSON.stringify(body),
    );
    assert.match(JSON.stringify(served?.body), /plain/u, JSON.stringify(body));
  }
  // The variant is not a model: an unrecorded model stands in with the plain
  // recording, and with its thinking recording only when thinking is on.
  assert.deepEqual(recordedModels(fixture), ["claude-haiku-4-5-20251001"]);
  const fallback = serve({}, "claude-sonnet-5");
  assert.equal(fallback?.fallbackFrom, "claude-haiku-4-5-20251001");
  assert.match(JSON.stringify(fallback?.body), /plain/u);
  assert.match(
    JSON.stringify(
      serve(
        { thinking: { type: "enabled", budget_tokens: 1024 } },
        "claude-sonnet-5",
      )?.body,
    ),
    /MOCKENC:signed/u,
  );
});

test("an exact thinking-only recording needs no plain recording and never serves a plain request", () => {
  const thinkingModel = "fixture-thinking-model";
  const plainModel = "fixture-plain-model";
  const message = (text: string) => ({
    status: 200,
    body: {
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      model: thinkingModel,
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  const fixture = {
    schema: "aa-router.endpoint-mock/v2",
    provider: "anthropic",
    wire: "messages",
    key: "agent-post-tool",
    responses: {
      [thinkingVariantKey(thinkingModel)]: message("thinking answer"),
      [plainModel]: message("plain fallback"),
    },
  };
  const original = structuredClone(fixture);
  const serve = (requestBody: Record<string, unknown> | undefined, requestedModel = thinkingModel) =>
    serveFixture({ fixture, requestBody, requestedModel, requestChars: 1 });
  for (const type of ["enabled", "adaptive"]) {
    const served = serve({ thinking: { type } });
    assert.equal(served?.fallbackFrom, undefined);
    assert.match(JSON.stringify(served?.body), /thinking answer/u);
    assert.equal(serve({ thinking: { type } }, "unrecorded-model")?.fallbackFrom, plainModel);
  }
  for (const body of [undefined, {}, { thinking: { type: "disabled" } }]) {
    const served = serve(body);
    assert.equal(served?.fallbackFrom, plainModel);
    assert.match(JSON.stringify(served?.body), /plain fallback/u);
  }
  assert.deepEqual(fixture, original);
  const variantOnly = { ...fixture, responses: {
    [thinkingVariantKey(thinkingModel)]: fixture.responses[thinkingVariantKey(thinkingModel)]!,
  } };
  assert.ok(serveFixture({ fixture: variantOnly, requestedModel: thinkingModel,
    requestChars: 1, requestBody: { thinking: { type: "adaptive" } } }));
  assert.equal(serveFixture({ fixture: variantOnly, requestedModel: thinkingModel,
    requestChars: 1, requestBody: {} }), undefined);
  assert.equal(serveFixture({ fixture: { ...variantOnly, wire: "responses" },
    requestedModel: thinkingModel, requestChars: 1,
    requestBody: { thinking: { type: "adaptive" } } }), undefined);
});

test("only an Anthropic Messages request with thinking enabled or adaptive asks for thinking", () => {
  assert.equal(
    requestsThinking("messages", {
      thinking: { type: "enabled", budget_tokens: 1024 },
    }),
    true,
  );
  assert.equal(
    requestsThinking("messages", { thinking: { type: "adaptive" } }),
    true,
  );
  assert.equal(
    requestsThinking("messages", { thinking: { type: "disabled" } }),
    false,
  );
  assert.equal(requestsThinking("messages", {}), false);
  assert.equal(
    requestsThinking("chat-completions", { thinking: { type: "enabled" } }),
    false,
  );
});
