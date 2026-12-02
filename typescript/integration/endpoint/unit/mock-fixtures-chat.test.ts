import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { thinkingVariantKey } from "@tokedex/llm-replay";

import { foldMarkerText, REPLAY_MARKER } from "../config/markers.ts";
import { loadFixture } from "../mock/fixtures.ts";
import { toolCalls } from "../mock/tool-calls.ts";
import { generateFixtures } from "./recorded-fixture-generator.ts";

function chatRow(
  scenario: string,
  model: string,
  text: string,
  timestamp: string,
  toolCalls: unknown[] | undefined = undefined,
) {
  return JSON.stringify({
    timestamp,
    method: "POST",
    path: "/v1/chat/completions",
    provider: "openai",
    wire: "chat-completions",
    scenario,
    request_model: model,
    request_body: { messages: [{ content: "prompt", role: "user" }], model },
    response_status: 200,
    response_body: {
      choices: [
        {
          finish_reason: toolCalls === undefined ? "stop" : "tool_calls",
          index: 0,
          message: {
            content: text,
            role: "assistant",
            ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
          },
        },
      ],
      created: 1_788_000_000,
      id: `chatcmpl-${scenario}`,
      model,
      object: "chat.completion",
      usage: { completion_tokens: 3, prompt_tokens: 9, total_tokens: 12 },
    },
  });
}

/**
 * The Node gateway targets post Chat Completions upstream, so the generator
 * must read that wire's response shape when it checks a recorded exchange
 * can serve its key (the marker for one-shot, visible text for turn 1, the
 * recalled value for turn 2). Before this the rows were silently dropped as
 * unusable and the fixture set for those targets stayed incomplete.
 */
test("the generator distills Chat Completions recordings", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-fixtures-chat-"));
  try {
    const recordingPath = join(root, "recordings.jsonl");
    await writeFile(
      recordingPath,
      [
        chatRow("one-shot", "gpt-5-mini", "AA_MATRIX_ONE_SHOT_419", "t1"),
        chatRow("transcript-replay-turn1", "gpt-4o-mini", "ACK", "t2"),
        chatRow("transcript-replay-turn2", "gpt-4o-mini", "violet-731", "t3"),
        // A wrap-up that missed its marker is not a usable one-shot.
        chatRow("one-shot", "gpt-4o-mini", "sure, here you go", "t4"),
      ].join("\n"),
      "utf8",
    );
    const fixturesRoot = join(root, "fixtures");
    const written = await generateFixtures(recordingPath, fixturesRoot);
    assert.equal(written.length, 3);
    assert.ok(
      written.every((path) =>
        path.includes(join("openai", "chat-completions")),
      ),
    );
    const oneShot = await loadFixture(
      { key: "one-shot", provider: "openai", wire: "chat-completions" },
      fixturesRoot,
    );
    assert.ok(oneShot);
    const body = oneShot.responses["gpt-5-mini"].body as {
      choices: { message: { content: string } }[];
    };
    assert.deepEqual(Object.keys(oneShot.responses), ["gpt-5-mini"]);
    assert.equal(body.choices[0].message.content, "AA_MATRIX_ONE_SHOT_419");
    // `include` is a Responses field; no other wire records one.
    assert.equal("request_include" in oneShot.responses["gpt-5-mini"], false);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("a recalled marker written with Unicode hyphens and spaces passes the marker comparison, is kept as recorded, and a missing one still fails", async () => {
  const typographic = "The codename you mentioned is\u202fviolet\u2011731.";
  const recall = (text: string) =>
    foldMarkerText(text).toLowerCase().includes(REPLAY_MARKER);
  assert.ok(recall(typographic));
  assert.ok(!recall("The codename you mentioned is violet."));
  const root = await mkdtemp(join(tmpdir(), "mock-fixtures-fold-"));
  try {
    const recordingPath = join(root, "recordings.jsonl");
    await writeFile(
      recordingPath,
      [
        chatRow(
          "transcript-replay-turn2",
          "invented-typographic",
          typographic,
          "t1",
        ),
        chatRow(
          "transcript-replay-turn2",
          "invented-forgetful",
          "The codename you mentioned is violet.",
          "t2",
        ),
      ].join("\n"),
      "utf8",
    );
    const fixturesRoot = join(root, "fixtures");
    await generateFixtures(recordingPath, fixturesRoot, {
      keys: ["transcript-replay-turn2"],
    });
    const turn2 = await loadFixture(
      {
        key: "transcript-replay-turn2",
        provider: "openai",
        wire: "chat-completions",
      },
      fixturesRoot,
    );
    assert.deepEqual(Object.keys(turn2!.responses), ["invented-typographic"]);
    const body = turn2!.responses["invented-typographic"].body as {
      choices: { message: { content: string } }[];
    };
    // The fixture keeps the provider's own characters: only the comparison folds.
    assert.equal(body.choices[0].message.content, typographic);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("generation selects the first response satisfying its advertised tool schema", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-schema-selection-"));
  try {
    const response = (name: string, args: string) => {
      const row = JSON.parse(
        chatRow("agent-finish", "synthetic-model", "", "t1", [
          {
            type: "function",
            id: "call_finish",
            function: { name, arguments: args },
          },
        ]),
      );
      row.request_body.tools = [
        {
          type: "function",
          function: {
            name: "finish",
            parameters: {
              $id: "https://example.com/finish.schema.json",
              type: "object",
              required: ["reason", "receipt"],
              additionalProperties: false,
              properties: {
                reason: { type: "string" },
                receipt: { type: "integer", minimum: 7 },
              },
            },
          },
        },
      ];
      return JSON.stringify(row);
    };
    const valid = { reason: "AA_MATRIX_TOOL_731 valid later", receipt: 11 };
    const recordingPath = join(root, "recordings.jsonl");
    await writeFile(
      recordingPath,
      [
        response(
          "finish",
          JSON.stringify({ reason: "AA_MATRIX_TOOL_731 invalid first" }),
        ),
        response("unknown", JSON.stringify(valid)),
        response("finish", "not JSON"),
        response("finish", JSON.stringify({ ...valid, receipt: 1 })),
        response("finish", JSON.stringify(valid)),
        response("finish", JSON.stringify({ ...valid, receipt: 12 })),
      ].join("\n"),
    );
    const fixturesRoot = join(root, "fixtures");
    await generateFixtures(recordingPath, fixturesRoot, {
      keys: ["agent-finish"],
    });
    const fixture = await loadFixture(
      { key: "agent-finish", provider: "openai", wire: "chat-completions" },
      fixturesRoot,
    );
    const body = fixture!.responses["synthetic-model"].body as {
      choices: {
        message: { tool_calls: { function: { arguments: string } }[] };
      }[];
    };
    assert.deepEqual(
      JSON.parse(body.choices[0].message.tool_calls[0].function.arguments),
      valid,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const receiptSchema = {
  type: "object",
  required: ["receipt"],
  properties: { receipt: { type: "integer" } },
};

async function selectedToolArguments(
  wire: "responses" | "generate-content",
  request: Record<string, unknown>,
  calls: { name: string; receipt: number }[],
) {
  const root = await mkdtemp(join(tmpdir(), "mock-tool-branches-"));
  try {
    const recordingPath = join(root, "recordings.jsonl");
    await writeFile(
      recordingPath,
      calls
        .map(({ name, receipt }, index) =>
          JSON.stringify({
            timestamp: `t${index}`,
            method: "POST",
            path:
              wire === "responses"
                ? "/v1/responses"
                : "/v1beta/models/synthetic-model:generateContent",
            provider: wire === "responses" ? "openai" : "google",
            wire,
            scenario: "agent-tool",
            request_model: "synthetic-model",
            request_body: request,
            response_status: 200,
            response_body:
              wire === "responses"
                ? {
                    output: [
                      {
                        type: "function_call",
                        call_id: "call_receipt",
                        name,
                        arguments: JSON.stringify({ receipt }),
                      },
                    ],
                  }
                : {
                    candidates: [
                      {
                        content: {
                          role: "model",
                          parts: [
                            { functionCall: { name, args: { receipt } } },
                          ],
                        },
                        finishReason: "STOP",
                      },
                    ],
                  },
          }),
        )
        .join("\n"),
    );
    const fixturesRoot = join(root, "fixtures");
    await generateFixtures(recordingPath, fixturesRoot, {
      keys: ["agent-tool"],
    });
    const fixture = await loadFixture(
      {
        key: "agent-tool",
        provider: wire === "responses" ? "openai" : "google",
        wire,
      },
      fixturesRoot,
    );
    assert.ok(fixture);
    const selected = toolCalls(wire, fixture.responses["synthetic-model"].body);
    assert.equal(selected.length, 1);
    const args = selected[0].args;
    return typeof args === "string" ? JSON.parse(args) : args;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("generation rejects undeclared tools before selecting an agent-tool response", async () => {
  assert.deepEqual(
    await selectedToolArguments(
      "responses",
      {
        tools: [
          { type: "function", name: "receipt", parameters: receiptSchema },
        ],
      },
      [
        { name: "undeclared", receipt: 13 },
        { name: "receipt", receipt: 29 },
      ],
    ),
    { receipt: 29 },
  );
});

test("generation expands Responses namespace tool declarations", async () => {
  assert.deepEqual(
    await selectedToolArguments(
      "responses",
      {
        tools: [
          {
            type: "namespace",
            name: "ledger",
            tools: [
              { type: "function", name: "receipt", parameters: receiptSchema },
            ],
          },
        ],
      },
      [{ name: "ledger.receipt", receipt: 31 }],
    ),
    { receipt: 31 },
  );
});

test("generation reads Responses additional_tools input declarations", async () => {
  assert.deepEqual(
    await selectedToolArguments(
      "responses",
      {
        input: [
          {
            type: "additional_tools",
            tools: [
              { type: "function", name: "receipt", parameters: receiptSchema },
            ],
          },
        ],
      },
      [{ name: "receipt", receipt: 37 }],
    ),
    { receipt: 37 },
  );
});

test("generation reads Gemini functionDeclarations", async () => {
  assert.deepEqual(
    await selectedToolArguments(
      "generate-content",
      {
        tools: [
          {
            functionDeclarations: [
              { name: "receipt", parameters: receiptSchema },
            ],
          },
        ],
      },
      [{ name: "receipt", receipt: 41 }],
    ),
    { receipt: 41 },
  );
});

function messagesRow(model: string, thinking: boolean, timestamp: string) {
  return JSON.stringify({
    timestamp,
    method: "POST",
    path: "/v1/messages",
    provider: "anthropic",
    wire: "messages",
    scenario: "one-shot",
    request_model: model,
    request_body: {
      max_tokens: 8192,
      messages: [{ content: "prompt", role: "user" }],
      model,
      ...(thinking
        ? { thinking: { budget_tokens: 4096, type: "enabled" } }
        : {}),
    },
    response_status: 200,
    response_body: {
      content: [
        ...(thinking
          ? [
              {
                signature: "c2lnbmVk",
                thinking: "Say the marker.",
                type: "thinking",
              },
            ]
          : []),
        { text: "AA_MATRIX_ONE_SHOT_419", type: "text" },
      ],
      id: `msg_${timestamp}`,
      model,
      role: "assistant",
      stop_reason: "end_turn",
      type: "message",
      usage: { input_tokens: 9, output_tokens: 3 },
    },
  });
}

test("the generator keeps a recording made with thinking on beside the model's plain one", async () => {
  const root = await mkdtemp(join(tmpdir(), "mock-fixtures-thinking-"));
  try {
    const recordingPath = join(root, "recordings.jsonl");
    const model = "claude-haiku-4-5-20251001";
    await writeFile(
      recordingPath,
      [messagesRow(model, true, "t1"), messagesRow(model, false, "t2")].join(
        "\n",
      ),
      "utf8",
    );
    const fixturesRoot = join(root, "fixtures");
    await generateFixtures(recordingPath, fixturesRoot, { keys: ["one-shot"] });
    const fixture = await loadFixture(
      { key: "one-shot", provider: "anthropic", wire: "messages" },
      fixturesRoot,
    );
    assert.ok(fixture);
    assert.deepEqual(Object.keys(fixture.responses).sort(), [
      model,
      thinkingVariantKey(model),
    ]);
    assert.doesNotMatch(
      JSON.stringify(fixture.responses[model]),
      /"thinking"/u,
    );
    assert.match(
      JSON.stringify(fixture.responses[thinkingVariantKey(model)]),
      /"type":"thinking"/u,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
