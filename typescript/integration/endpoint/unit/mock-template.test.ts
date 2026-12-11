import assert from "node:assert/strict";
import { test } from "vitest";

import {
  computedTokens,
  serveFixture as serveFixtureCore,
} from "../mock/template.ts";
import { CODEX_COMPACTION } from "../config/compaction.ts";
import {
  CODEX_PADDING_FILE,
  codexPaddingPrompt,
} from "../scenarios/prompts.ts";
import { CODEX_CODE_MODE_DECLARATION } from "./codex-code-mode-declaration.ts";
import type { ServeFixtureOptions, Fixture } from "@tokedex/llm-replay";

/**
 * Preserve the concrete fixture shape in these template assertions. The
 * runtime assertions below verify each transformed field independently.
 * */
function serveFixture<T>(
  options: Omit<ServeFixtureOptions, "fixture"> & {
    fixture: Omit<Fixture, "responses"> & {
      responses: Record<string, { status: number; body: T }>;
    };
  },
): { status: number; body: T } {
  const served = serveFixtureCore(options);
  assert.ok(served);
  return served as { status: number; body: T };
}

const FIXTURE = {
  key: "one-shot",
  provider: "openai",
  responses: {
    "gpt-4o-mini": {
      body: {
        id: "resp_mock_fixture",
        model: "gpt-4o-mini",
        output: [
          {
            // 40 characters of visible text: 10 computed output tokens.
            content: [{ text: "A".repeat(40), type: "output_text" }],
            type: "message",
          },
        ],
        usage: {
          input_tokens: 0,
          input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
          output_tokens: 0,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 0,
        },
      },
      status: 200,
    },
  },
  schema: "aa-router.endpoint-mock/v2",
  wire: "responses",
};

test("serving echoes the requested model with a fallback recording", () => {
  const exact = serveFixture({
    fixture: FIXTURE,
    requestChars: 100,
    requestedModel: "gpt-4o-mini",
  });
  assert.equal(exact.body.model, "gpt-4o-mini");
  const fallback = serveFixture({
    fixture: FIXTURE,
    requestChars: 100,
    requestedModel: "gpt-5-mini-2025-08-07",
  });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.model, "gpt-5-mini-2025-08-07");
  // Serving never mutates the fixture itself.
  assert.equal(FIXTURE.responses["gpt-4o-mini"].body.model, "gpt-4o-mini");
  assert.equal(FIXTURE.responses["gpt-4o-mini"].body.id, "resp_mock_fixture");
});

test("every served response carries a unique id", () => {
  // The gateway's continuation store keys persisted history by provider
  // response id; two cells served the same id would overwrite each other.
  const first = serveFixture({
    fixture: FIXTURE,
    requestChars: 100,
    requestedModel: "gpt-4o-mini",
  });
  const second = serveFixture({
    fixture: FIXTURE,
    requestChars: 100,
    requestedModel: "gpt-4o-mini",
  });
  assert.match(first.body.id, /^resp_mock_/u);
  assert.match(second.body.id, /^resp_mock_/u);
  assert.notEqual(first.body.id, second.body.id);
});

test("usage is computed from request and served text, not replayed", () => {
  assert.equal(computedTokens(400), 100);
  assert.equal(computedTokens(0), 1);
  const served = serveFixture({
    fixture: FIXTURE,
    requestChars: 400,
    requestedModel: "gpt-4o-mini",
  });
  assert.equal(served.body.usage.input_tokens, 100);
  assert.equal(served.body.usage.output_tokens, 10);
  assert.equal(served.body.usage.total_tokens, 110);
});

test("the chat wire serves with its own id and usage shapes", () => {
  const served = serveFixture({
    fixture: {
      key: "one-shot",
      provider: "openai",
      responses: {
        "gpt-4o-mini": {
          body: {
            // 20 characters of content: 5 computed completion tokens.
            choices: [
              { message: { content: "B".repeat(20), role: "assistant" } },
            ],
            id: "chatcmpl_mock_fixture",
            model: "gpt-4o-mini",
            usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "chat-completions",
    },
    requestChars: 200,
    requestedModel: "gpt-5-mini-2025-08-07",
  });
  assert.equal(served.body.model, "gpt-5-mini-2025-08-07");
  assert.match(served.body.id, /^chatcmpl_mock_/u);
  assert.notEqual(served.body.id, "chatcmpl_mock_fixture");
  assert.equal(served.body.usage.prompt_tokens, 50);
  assert.equal(served.body.usage.completion_tokens, 5);
  assert.equal(served.body.usage.total_tokens, 55);
});

test("the anthropic and google wires serve with their own shapes", () => {
  const messages = serveFixture({
    fixture: {
      key: "one-shot",
      provider: "anthropic",
      responses: {
        "claude-haiku-4-5-20251001": {
          body: {
            content: [{ text: "C".repeat(40), type: "text" }],
            id: "msg_mock_fixture",
            model: "claude-haiku-4-5-20251001",
            usage: { input_tokens: 0, output_tokens: 0 },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "messages",
    },
    requestChars: 200,
    requestedModel: "claude-opus-5",
  });
  assert.equal(messages.body.model, "claude-opus-5");
  assert.match(messages.body.id, /^msg_mock_/u);
  assert.notEqual(messages.body.id, "msg_mock_fixture");
  assert.equal(messages.body.usage.input_tokens, 50);
  assert.equal(messages.body.usage.output_tokens, 10);

  const google = serveFixture({
    fixture: {
      key: "one-shot",
      provider: "google",
      responses: {
        "gemini-2.5-flash": {
          body: {
            candidates: [
              {
                content: { parts: [{ text: "D".repeat(20) }], role: "model" },
                finishReason: "STOP",
              },
            ],
            modelVersion: "gemini-2.5-flash",
            responseId: "resp_mock_fixture",
            usageMetadata: {
              candidatesTokenCount: 0,
              promptTokenCount: 0,
              totalTokenCount: 0,
            },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "generate-content",
    },
    requestChars: 400,
    requestedModel: "gemini-2.5-pro",
  });
  assert.equal(google.body.modelVersion, "gemini-2.5-pro");
  assert.match(google.body.responseId, /^resp_mock_/u);
  assert.notEqual(google.body.responseId, "resp_mock_fixture");
  assert.equal(google.body.usageMetadata.promptTokenCount, 100);
  assert.equal(google.body.usageMetadata.candidatesTokenCount, 5);
  assert.equal(google.body.usageMetadata.totalTokenCount, 105);
});

test("a google total still covers the thought and tool-use counts it keeps", () => {
  const google = serveFixture({
    fixture: {
      key: "agent-tool",
      provider: "google",
      responses: {
        "gemini-x": {
          body: {
            candidates: [
              {
                content: { parts: [{ text: "D".repeat(20) }], role: "model" },
                finishReason: "STOP",
              },
            ],
            modelVersion: "gemini-x",
            usageMetadata: {
              candidatesTokenCount: 25,
              promptTokenCount: 338,
              thoughtsTokenCount: 130,
              toolUsePromptTokenCount: 7,
              totalTokenCount: 500,
            },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "generate-content",
    },
    requestChars: 400,
    requestedModel: "gemini-y",
  });
  const usage = google.body.usageMetadata;
  assert.equal(usage.promptTokenCount, 100);
  assert.equal(usage.candidatesTokenCount, 5);
  assert.equal(usage.thoughtsTokenCount, 130);
  assert.equal(usage.toolUsePromptTokenCount, 7);
  // The Google codec refuses a total below the sum of the counts it reports.
  assert.equal(usage.totalTokenCount, 100 + 5 + 130 + 7);
});

test("agent tool calls retarget to the tools the request advertises", () => {
  const fixture = {
    key: "agent-tool",
    provider: "openai",
    responses: {
      "gpt-5-mini-2025-08-07": {
        body: {
          id: "resp_mock_fixture",
          model: "gpt-5-mini-2025-08-07",
          output: [
            {
              arguments: '{"cmd":"printf AA_MATRIX_TOOL_731"}',
              call_id: "call_mock",
              id: "fc_mock",
              name: "exec_command",
              type: "function_call",
            },
          ],
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "responses",
  };
  // A copilot-shaped request advertises bash, not the recorded exec_command.
  const served = serveFixture({
    fixture,
    requestBody: {
      tools: [
        { name: "bash", type: "function" },
        { name: "view", type: "function" },
      ],
    },
    requestChars: 100,
    requestedModel: "gpt-5-mini-2025-08-07",
  });
  const call = served.body.output.find((item) => item.type === "function_call");
  assert.ok(call);
  assert.equal(call.name, "bash");
  assert.match(call.arguments, /printf AA_MATRIX_TOOL_731/u);
  assert.match(call.arguments, /"command"/u);
  // A claude-shaped anthropic fixture retargets tool_use blocks the same way.
  const anthropic = serveFixture({
    fixture: {
      key: "agent-tool",
      provider: "anthropic",
      responses: {
        "claude-haiku-4-5-20251001": {
          body: {
            content: [
              {
                id: "toolu_mock",
                input: { cmd: "printf AA_MATRIX_TOOL_731" },
                name: "exec_command",
                type: "tool_use",
              },
            ],
            id: "msg_mock",
            model: "claude-haiku-4-5-20251001",
            usage: { input_tokens: 0, output_tokens: 0 },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "messages",
    },
    requestBody: { tools: [{ name: "Bash" }] },
    requestChars: 60,
    requestedModel: "claude-haiku-4-5-20251001",
  });
  const block = anthropic.body.content.find(
    (entry) => entry.type === "tool_use",
  );
  assert.ok(block);
  assert.ok("command" in block.input);
  assert.equal(block.name, "Bash");
  assert.equal(block.input.command, "printf AA_MATRIX_TOOL_731");
});

test("headless agents' shell calls take the arguments their schemas declare", () => {
  const fixture = {
    key: "agent-tool",
    provider: "openai",
    responses: {
      "fixture-model": {
        body: {
          choices: [
            {
              finish_reason: "tool_calls",
              index: 0,
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    function: {
                      arguments: '{"cmd":"printf AA_MATRIX_TOOL_731"}',
                      name: "exec_command",
                    },
                    id: "call_mock",
                    type: "function",
                  },
                ],
              },
            },
          ],
          id: "chatcmpl_mock",
          model: "fixture-model",
          usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 },
        },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "chat-completions",
  };
  const declare = (name: string, properties: readonly string[]) => ({
    function: {
      name,
      parameters: {
        properties: Object.fromEntries(
          properties.map((property) => [property, { type: "string" }]),
        ),
        type: "object",
      },
    },
    type: "function",
  });
  const served = (tools: unknown[]) => {
    const [call] = serveFixture({
      fixture,
      requestBody: { tools },
      requestChars: 100,
      requestedModel: "fixture-model",
    }).body.choices[0]!.message.tool_calls;
    return [call!.function.name, JSON.parse(call!.function.arguments)];
  };
  const marker = "printf AA_MATRIX_TOOL_731";
  // OpenCode lists glob before its shell tool.
  assert.deepEqual(
    served([declare("glob", ["pattern"]), declare("shell", ["command"])]),
    ["shell", { command: marker }],
  );
  // Pi's bash takes no description; DeepSeek Harness's does.
  assert.deepEqual(served([declare("bash", ["command", "timeout"])]), [
    "bash",
    { command: marker },
  ]);
  assert.deepEqual(served([declare("bash", ["command", "description"])]), [
    "bash",
    { command: marker, description: "Print the matrix marker" },
  ]);
  assert.deepEqual(
    served([declare("run_terminal_command", ["command", "description"])]),
    [
      "run_terminal_command",
      { command: marker, description: "Print the matrix marker" },
    ],
  );
  assert.deepEqual(served([declare("Shell", ["command"])]), [
    "Shell",
    { command: marker },
  ]);
  // Cline runs a list of commands, and never ends the turn with its finish tool here.
  assert.deepEqual(
    served([
      declare("read_files", ["paths"]),
      declare("submit_and_exit", ["summary", "verified"]),
      declare("run_commands", ["commands"]),
    ]),
    ["run_commands", { commands: [marker] }],
  );
});

test("a recorded finish call is served as the finish tool the request declares", () => {
  const fixture = {
    key: "agent-finish",
    provider: "openai",
    responses: {
      "fixture-model": {
        body: {
          choices: [
            {
              finish_reason: "tool_calls",
              index: 0,
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    function: {
                      arguments: '{"reason":"AA_MATRIX_TOOL_731","paths":[]}',
                      name: "finish",
                    },
                    id: "call_mock",
                    type: "function",
                  },
                ],
              },
            },
          ],
          id: "chatcmpl_mock",
          model: "fixture-model",
          usage: { completion_tokens: 0, prompt_tokens: 0, total_tokens: 0 },
        },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "chat-completions",
  };
  const call = (names: readonly string[]) =>
    serveFixture({
      fixture,
      requestBody: {
        tools: names.map((name) => ({ function: { name }, type: "function" })),
      },
      requestChars: 100,
      requestedModel: "fixture-model",
    }).body.choices[0]!.message.tool_calls[0]!.function;
  const cline = call(["run_commands", "submit_and_exit"]);
  assert.equal(cline.name, "submit_and_exit");
  assert.deepEqual(JSON.parse(cline.arguments), {
    summary: "AA_MATRIX_TOOL_731",
    verified: true,
  });
  // Stirrup's own request keeps the recorded call.
  const stirrup = call(["exec_command", "finish"]);
  assert.equal(stirrup.name, "finish");
  assert.deepEqual(JSON.parse(stirrup.arguments), {
    reason: "AA_MATRIX_TOOL_731",
    paths: [],
  });
});

test("an empty fixture and an unknown wire fail closed", () => {
  assert.equal(
    serveFixtureCore({
      fixture: { ...FIXTURE, responses: {} },
      requestChars: 1,
      requestedModel: "gpt-4o-mini",
    }),
    undefined,
  );
  assert.throws(
    () =>
      serveFixtureCore({
        fixture: { ...FIXTURE, wire: "embeddings" },
        requestChars: 1,
        requestedModel: "gpt-4o-mini",
      }),
    /no serve templating for wire embeddings/u,
  );
});

/** An agent-tool fixture whose one recorded call is `call`. */
function recordedCallFixture(
  call: Record<string, unknown>,
  key = "agent-tool",
) {
  return {
    key,
    provider: "openai",
    responses: {
      "gpt-5.6-luna": {
        body: {
          id: "resp_mock_fixture",
          model: "gpt-5.6-luna",
          output: [call],
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "responses",
  };
}

const RECORDED_FUNCTION_CALL = {
  arguments: JSON.stringify({
    cmd: "printf AA_MATRIX_TOOL_731",
    workdir: "/private/tmp/aa-router-endpoint-cell-recorded",
  }),
  call_id: "call_recorded",
  id: "fc_recorded",
  name: "exec_command",
  type: "function_call",
};

test("a request offering only Codex's code-mode exec is served a code-mode call", () => {
  const served = serveFixtureCore({
    fixture: recordedCallFixture(RECORDED_FUNCTION_CALL),
    requestBody: { input: [CODEX_CODE_MODE_DECLARATION], tools: [] },
    requestChars: 100,
    requestedModel: "gpt-5.6-luna",
  });
  assert.ok(served);
  assert.equal(served.mismatch, undefined);
  assert.deepEqual((served.body as { output: unknown[] }).output, [
    {
      call_id: "call_recorded",
      id: "fc_recorded",
      input:
        'text(await tools.exec_command({cmd:"printf AA_MATRIX_TOOL_731"}));',
      name: "exec",
      namespace: "functions",
      status: "completed",
      type: "custom_tool_call",
    },
  ]);
});

test("a recorded code-mode call is served as a function call where exec_command is offered", () => {
  const served = serveFixtureCore({
    fixture: recordedCallFixture({
      call_id: "call_recorded",
      id: "ctc_recorded",
      input:
        'text(await tools.exec_command({cmd:"printf AA_MATRIX_TOOL_731"}));',
      name: "exec",
      namespace: "functions",
      status: "completed",
      type: "custom_tool_call",
    }),
    requestBody: {
      input: [],
      tools: [{ name: "exec_command", type: "function" }],
    },
    requestChars: 100,
    requestedModel: "gpt-5.6-luna",
  });
  assert.ok(served);
  assert.equal(served.mismatch, undefined);
  const [call] = (served.body as { output: Record<string, unknown>[] }).output;
  assert.equal(call?.type, "function_call");
  assert.equal(call?.name, "exec_command");
  assert.equal(call?.call_id, "call_recorded");
  assert.deepEqual(JSON.parse(String(call?.arguments)), {
    cmd: "printf AA_MATRIX_TOOL_731",
  });
});

test("a served call the request never declared is a replay mismatch", () => {
  // A finish call is served as recorded; a request without the finish tool
  // could never have received it from the provider.
  const finish = serveFixtureCore({
    fixture: recordedCallFixture(
      {
        arguments: JSON.stringify({ reason: "AA_MATRIX_TOOL_731" }),
        call_id: "call_finish",
        id: "fc_finish",
        name: "finish",
        type: "function_call",
      },
      "agent-finish",
    ),
    requestBody: {
      input: [],
      tools: [{ name: "exec_command", type: "function" }],
    },
    requestChars: 100,
    requestedModel: "gpt-5.6-luna",
  });
  assert.equal(
    finish?.mismatch,
    "the served tool call names finish, which the request did not declare",
  );
  // A request that declares no tool at all can't be retargeted onto one.
  const bare = serveFixtureCore({
    fixture: recordedCallFixture(RECORDED_FUNCTION_CALL),
    requestBody: { input: [], tools: [] },
    requestChars: 100,
    requestedModel: "gpt-5.6-luna",
  });
  assert.equal(
    bare?.mismatch,
    "the served tool call names exec_command, which the request did not declare",
  );
  const declared = serveFixtureCore({
    fixture: recordedCallFixture(RECORDED_FUNCTION_CALL),
    requestBody: {
      input: [],
      tools: [{ name: "exec_command", type: "function" }],
    },
    requestChars: 100,
    requestedModel: "gpt-5.6-luna",
  });
  assert.equal(declared?.mismatch, undefined);
});

test("a seed call replays as a read of the padding in the cell's workspace", () => {
  // A live Codex call often names the record run's working directory, which
  // is gone by replay time; the served call must not carry it.
  const served = serveFixture({
    fixture: {
      key: "agent-seed-tool",
      provider: "openai",
      responses: {
        "gpt-5.6-luna": {
          body: {
            id: "resp_mock_fixture",
            model: "gpt-5.6-luna",
            output: [
              {
                arguments: JSON.stringify({
                  cmd: "cat /private/tmp/aa-router-endpoint-cell-recorded/AA_MATRIX_PADDING_731.txt",
                  workdir: "/private/tmp/aa-router-endpoint-cell-recorded",
                }),
                call_id: "call_mock",
                id: "fc_mock",
                name: "exec_command",
                type: "function_call",
              },
            ],
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "responses",
    },
    requestBody: { tools: [{ name: "exec_command", type: "function" }] },
    requestChars: 100,
    requestedModel: "gpt-5.6-luna",
  });
  const call = served.body.output.find((item) => item.type === "function_call");
  assert.ok(call);
  assert.equal(call.name, "exec_command");
  assert.deepEqual(JSON.parse(call.arguments), {
    cmd: `cat ${CODEX_PADDING_FILE}`,
    max_output_tokens: CODEX_COMPACTION.toolOutputTokenLimit,
  });
});

test("a seed call states the output budget the padding needs in code mode too", () => {
  // A recorded code-mode read may ask for less than the whole padding.
  const served = serveFixture({
    fixture: {
      key: "agent-seed-tool",
      provider: "openai",
      responses: {
        "gpt-5.6-luna": {
          body: {
            id: "resp_mock_fixture",
            model: "gpt-5.6-luna",
            output: [
              {
                call_id: "call_mock",
                id: "ctc_mock",
                input:
                  'const r = await tools.exec_command({cmd:"cat AA_MATRIX_PADDING_731.txt",max_output_tokens:2000}); text(r.output);',
                name: "exec",
                namespace: "functions",
                status: "completed",
                type: "custom_tool_call",
              },
            ],
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          },
          status: 200,
        },
      },
      schema: "aa-router.endpoint-mock/v2",
      wire: "responses",
    },
    requestBody: { input: [CODEX_CODE_MODE_DECLARATION], tools: [] },
    requestChars: 100,
    requestedModel: "gpt-5.6-luna",
  });
  assert.ok(
    CODEX_COMPACTION.toolOutputTokenLimit >= CODEX_COMPACTION.paddingChars / 4,
  );
  assert.deepEqual(served.body.output, [
    {
      call_id: "call_mock",
      id: "ctc_mock",
      input: `text(await tools.exec_command({cmd:"cat ${CODEX_PADDING_FILE}",max_output_tokens:${String(CODEX_COMPACTION.toolOutputTokenLimit)}}));`,
      name: "exec",
      namespace: "functions",
      status: "completed",
      type: "custom_tool_call",
    },
  ]);
  // The seed prompt asks the live model for the same budget, as an integer.
  assert.match(
    codexPaddingPrompt(),
    new RegExp(
      `with max_output_tokens set to the integer ${String(CODEX_COMPACTION.toolOutputTokenLimit)} \\(no decimal point\\),`,
      "u",
    ),
  );
});
