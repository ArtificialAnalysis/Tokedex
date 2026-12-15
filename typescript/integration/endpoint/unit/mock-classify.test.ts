import assert from "node:assert/strict";
import { test } from "vitest";

import { readClientPins } from "../clients/pins.ts";
import {
  classifyExchange,
  isCopilotChatSummary,
  userText,
} from "../mock/classify.ts";
import { CODEX_CODE_MODE_DECLARATION } from "./codex-code-mode-declaration.ts";
import {
  CLAUDE_CONTINUATION_MARKER,
  CLAUDE_SUMMARIZER_MARKER,
  CODEX_MARKER_VERSION,
  CODEX_SUMMARIZER_MARKER,
  COPILOT_SUMMARIZER_MARKER,
} from "../mock/client-markers.ts";
import {
  firstReplayBody,
  oneShotBody,
  secondReplayBody,
} from "../scenarios/bodies.ts";
import { codexPaddingPrompt, toolPrompt } from "../scenarios/prompts.ts";

const RESPONSES_CELL = { protocol: "responses", slug: "aa/openai-fast" };

test("classification agrees with the real scenario body builders", () => {
  assert.equal(
    classifyExchange("responses", oneShotBody(RESPONSES_CELL)),
    "one-shot",
  );
  assert.equal(
    classifyExchange("responses", firstReplayBody(RESPONSES_CELL)),
    "transcript-replay-turn1",
  );
  const firstPayload = {
    output: [
      {
        content: [{ annotations: [], text: "ACK", type: "output_text" }],
        id: "msg_1",
        role: "assistant",
        status: "completed",
        type: "message",
      },
    ],
  };
  assert.equal(
    classifyExchange(
      "responses",
      secondReplayBody(RESPONSES_CELL, firstPayload),
    ),
    "transcript-replay-turn2",
  );
});

test("assistant, reasoning, and tool items never influence classification", () => {
  // A fixture-served turn-1 reply that itself contains the replay marker
  // must not turn an unrelated request into a replay turn.
  const body = {
    input: [
      {
        content: [{ text: "the code is violet-731", type: "output_text" }],
        role: "assistant",
        type: "message",
      },
      {
        content: [{ text: "unrelated request", type: "input_text" }],
        role: "user",
      },
    ],
  };
  assert.equal(classifyExchange("responses", body), undefined);
  assert.equal(userText("responses", body), "unrelated request");
  assert.equal(
    classifyExchange("chat-completions", {
      messages: [
        { content: "the code is violet-731", role: "assistant" },
        { content: "unrelated", role: "user" },
      ],
    }),
    undefined,
  );
});

test("agent turns split on tool output and the finish-tool protocol", () => {
  const toolPrompt =
    "Use the shell tool exactly once to run `printf AA_MATRIX_TOOL_731`.";
  // Initial turn: marker present, no tool output yet.
  assert.equal(
    classifyExchange("responses", {
      input: [
        { content: [{ text: toolPrompt, type: "input_text" }], role: "user" },
      ],
      tools: [{ name: "shell", type: "function" }],
    }),
    "agent-tool",
  );
  // Wrap-up turn for a plain client: tool output, no finish tool.
  assert.equal(
    classifyExchange("responses", {
      input: [
        { content: [{ text: toolPrompt, type: "input_text" }], role: "user" },
        {
          call_id: "call_1",
          output: "AA_MATRIX_TOOL_731",
          type: "function_call_output",
        },
      ],
      tools: [{ name: "shell", type: "function" }],
    }),
    "agent-post-tool",
  );
  // Wrap-up turn for a finish-protocol client (Stirrup).
  assert.equal(
    classifyExchange("responses", {
      input: [
        { content: [{ text: toolPrompt, type: "input_text" }], role: "user" },
        {
          call_id: "call_1",
          output: "AA_MATRIX_TOOL_731",
          type: "function_call_output",
        },
      ],
      tools: [
        { name: "exec_command", type: "function" },
        { name: "finish", type: "function" },
      ],
    }),
    "agent-finish",
  );
  // Cline's finish tool is submit_and_exit, and run_commands answers with a
  // JSON list of per-command results; a failed command voids the output.
  const clineTurn = (success: boolean) =>
    classifyExchange("chat-completions", {
      messages: [
        { content: toolPrompt, role: "user" },
        {
          content: JSON.stringify([
            {
              query: "printf AA_MATRIX_TOOL_731",
              result: "AA_MATRIX_TOOL_731",
              success,
            },
          ]),
          role: "tool",
          tool_call_id: "call_1",
        },
      ],
      tools: [
        { function: { name: "run_commands" }, type: "function" },
        { function: { name: "submit_and_exit" }, type: "function" },
      ],
    });
  assert.equal(clineTurn(true), "agent-finish");
  assert.equal(clineTurn(false), undefined);
  // Anthropic wire: tool_result blocks are the output signal.
  assert.equal(
    classifyExchange("messages", {
      messages: [
        { content: toolPrompt, role: "user" },
        {
          content: [
            {
              content: "AA_MATRIX_TOOL_731",
              tool_use_id: "toolu_1",
              type: "tool_result",
            },
          ],
          role: "user",
        },
      ],
      tools: [{ name: "Bash" }],
    }),
    "agent-post-tool",
  );
  // Google wire: functionResponse parts are the output signal.
  assert.equal(
    classifyExchange("generate-content", {
      contents: [
        { parts: [{ text: toolPrompt }], role: "user" },
        {
          parts: [
            {
              functionResponse: {
                name: "bash",
                response: { output: "AA_MATRIX_TOOL_731" },
              },
            },
          ],
          role: "user",
        },
      ],
      tools: [{ functionDeclarations: [{ name: "bash" }] }],
    }),
    "agent-post-tool",
  );
});

test("Codex's mid-turn compaction classifies by its summarizer literal", async () => {
  // Bumping the Codex pin means reading the literals again from the new
  // version's compaction requests.
  assert.equal(CODEX_MARKER_VERSION, (await readClientPins()).codex?.version);
  const toolPrompt =
    "Use the shell tool exactly once to run `printf AA_MATRIX_TOOL_731`.";
  const summarizer = `${CODEX_SUMMARIZER_MARKER}. Create a handoff summary for another LLM that will resume the task.`;
  assert.equal(
    classifyExchange("responses", {
      input: [
        { content: [{ text: toolPrompt, type: "input_text" }], role: "user" },
        {
          arguments: '{"cmd":"printf AA_MATRIX_TOOL_731"}',
          call_id: "call_1",
          name: "exec_command",
          type: "function_call",
        },
        {
          call_id: "call_1",
          output: "AA_MATRIX_TOOL_731",
          type: "function_call_output",
        },
        { content: [{ text: summarizer, type: "input_text" }], role: "user" },
      ],
      tools: [],
    }),
    "agent-summarize",
  );
  assert.equal(
    classifyExchange("messages", {
      messages: [
        { content: toolPrompt, role: "user" },
        {
          content: [
            {
              id: "toolu_1",
              input: { cmd: "printf AA_MATRIX_TOOL_731" },
              name: "exec_command",
              type: "tool_use",
            },
          ],
          role: "assistant",
        },
        {
          content: [
            {
              content: "AA_MATRIX_TOOL_731",
              tool_use_id: "toolu_1",
              type: "tool_result",
            },
            { text: summarizer, type: "text" },
          ],
          role: "user",
        },
      ],
      tools: [],
    }),
    "agent-summarize",
  );
});

test("a tool result counts only after the prompt of its own turn, on every wire", () => {
  const paddingResult = [
    { content: "filler", tool_use_id: "toolu_padding", type: "tool_result" },
  ];
  assert.equal(
    classifyExchange("messages", {
      messages: [
        { content: codexPaddingPrompt(), role: "user" },
        { content: paddingResult, role: "user" },
        { content: [{ text: toolPrompt(), type: "text" }], role: "user" },
      ],
    }),
    "agent-tool",
  );
  // Anthropic merges consecutive user content into one message; block order
  // still separates the turns.
  assert.equal(
    classifyExchange("messages", {
      messages: [
        {
          content: [
            ...paddingResult,
            { text: toolPrompt(), type: "text" },
            {
              content: "AA_MATRIX_TOOL_731",
              tool_use_id: "t",
              type: "tool_result",
            },
          ],
          role: "user",
        },
      ],
    }),
    "agent-post-tool",
  );
  const padded = [
    { parts: [{ text: codexPaddingPrompt() }], role: "user" },
    { parts: [{ functionResponse: { name: "shell" } }], role: "user" },
    { parts: [{ text: toolPrompt() }], role: "user" },
  ];
  assert.equal(
    classifyExchange("generate-content", { contents: padded }),
    "agent-tool",
  );
  assert.equal(
    classifyExchange("generate-content", {
      contents: [
        ...padded,
        {
          parts: [
            {
              functionResponse: {
                name: "shell",
                response: { output: "AA_MATRIX_TOOL_731" },
              },
            },
          ],
          role: "user",
        },
      ],
    }),
    "agent-post-tool",
  );
  assert.equal(
    classifyExchange("chat-completions", {
      messages: [
        { content: codexPaddingPrompt(), role: "user" },
        { content: "filler", role: "tool", tool_call_id: "c1" },
        { content: toolPrompt(), role: "user" },
      ],
    }),
    "agent-tool",
  );
});

test("a request that forbids tool calls never takes a tool-call key, on any wire", () => {
  const tool = toolPrompt();
  const bodies: [string, Record<string, unknown>][] = [
    [
      "responses",
      {
        input: [
          { content: [{ text: tool, type: "input_text" }], role: "user" },
        ],
        tool_choice: "none",
      },
    ],
    [
      "chat-completions",
      { messages: [{ content: tool, role: "user" }], tool_choice: "none" },
    ],
    [
      "messages",
      {
        messages: [{ content: [{ text: tool, type: "text" }], role: "user" }],
        tool_choice: { type: "none" },
      },
    ],
    [
      "generate-content",
      {
        contents: [{ parts: [{ text: tool }], role: "user" }],
        toolConfig: { functionCallingConfig: { mode: "NONE" } },
      },
    ],
  ];
  for (const [wire, body] of bodies) {
    const { tool_choice: _choice, toolConfig: _config, ...allowed } = body;
    assert.equal(classifyExchange(wire, allowed), "agent-tool", wire);
    assert.equal(classifyExchange(wire, body), undefined, wire);
  }
  const padding = codexPaddingPrompt();
  assert.equal(
    classifyExchange("responses", {
      input: [
        { content: [{ text: padding, type: "input_text" }], role: "user" },
      ],
    }),
    "agent-seed-tool",
  );
  assert.equal(
    classifyExchange("responses", {
      input: [
        { content: [{ text: padding, type: "input_text" }], role: "user" },
      ],
      tool_choice: "none",
    }),
    undefined,
  );
  // A wrap-up turn that forbids tools keeps its key: its answer is text.
  assert.equal(
    classifyExchange("chat-completions", {
      messages: [
        { content: tool, role: "user" },
        { content: "AA_MATRIX_TOOL_731", role: "tool", tool_call_id: "c1" },
      ],
      tool_choice: "none",
    }),
    "agent-post-tool",
  );
});

test("unclassifiable bodies and unknown wires fail closed", () => {
  assert.equal(classifyExchange("responses", {}), undefined);
  assert.equal(classifyExchange("responses", { input: "hello" }), undefined);
  assert.equal(classifyExchange("responses", undefined), undefined);
  assert.equal(classifyExchange("chat-completions", {}), undefined);
  assert.throws(
    () => classifyExchange("embeddings", {}),
    /no request classifier for wire embeddings/u,
  );
});

test("a code-mode tool turn splits on the custom tool's output", () => {
  const prompt = {
    content: [
      {
        text: "Use the shell tool exactly once to run `printf AA_MATRIX_TOOL_731`.",
        type: "input_text",
      },
    ],
    role: "user",
  };
  assert.equal(
    classifyExchange("responses", {
      input: [CODEX_CODE_MODE_DECLARATION, prompt],
      tools: [],
    }),
    "agent-tool",
  );
  assert.equal(
    classifyExchange("responses", {
      input: [
        CODEX_CODE_MODE_DECLARATION,
        prompt,
        {
          call_id: "call_1",
          input:
            'text(await tools.exec_command({cmd:"printf AA_MATRIX_TOOL_731"}));',
          name: "exec",
          namespace: "functions",
          type: "custom_tool_call",
        },
        {
          call_id: "call_1",
          output: [{ text: "AA_MATRIX_TOOL_731", type: "input_text" }],
          type: "custom_tool_call_output",
        },
      ],
      tools: [],
    }),
    "agent-post-tool",
  );
});

test("failed tool outputs after the prompt remain unclassified on every wire", () => {
  const prompt = toolPrompt();
  const failed = "Operation not permitted";
  for (const [wire, body] of [
    [
      "responses",
      {
        input: [
          { role: "user", content: prompt },
          { type: "function_call_output", call_id: "c", output: failed },
        ],
      },
    ],
    [
      "responses",
      {
        input: [
          { role: "user", content: prompt },
          {
            type: "custom_tool_call_output",
            call_id: "c",
            output: [{ type: "input_text", text: failed }],
          },
        ],
      },
    ],
    [
      "chat-completions",
      {
        messages: [
          { role: "user", content: prompt },
          { role: "tool", content: failed, tool_call_id: "c" },
        ],
      },
    ],
    [
      "messages",
      {
        messages: [
          { role: "user", content: prompt },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "c",
                content: failed,
                is_error: true,
              },
            ],
          },
        ],
      },
    ],
    [
      "generate-content",
      {
        contents: [
          { role: "user", parts: [{ text: prompt }] },
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  name: "shell",
                  response: { error: failed },
                },
              },
            ],
          },
        ],
      },
    ],
  ] as const) {
    assert.equal(classifyExchange(wire, body), undefined, wire);
  }
});

test("Grok's serialized shell output requires a successful exit and the marker", () => {
  for (const [output, expected] of [
    ["exit: 0\nAA_MATRIX_TOOL_731", "agent-post-tool"],
    ["exit: 1\nAA_MATRIX_TOOL_731", undefined],
    ["exit: 0\nno marker", undefined],
  ] as const) {
    assert.equal(
      classifyExchange("chat-completions", {
        messages: [
          { role: "user", content: toolPrompt() },
          { role: "tool", tool_call_id: "c", content: JSON.stringify(output) },
        ],
      }),
      expected,
    );
  }
});

test("Responses code-mode results check serialized exit metadata before output", () => {
  for (const exit_code of [0, 127]) {
    const body = {
      input: [
        { role: "user", content: toolPrompt() },
        {
          type: "custom_tool_call_output",
          call_id: "c",
          output: [
            {
              type: "input_text",
              text: JSON.stringify({
                output: "AA_MATRIX_TOOL_731",
                metadata: { exit_code },
              }),
            },
          ],
        },
      ],
    };
    assert.equal(
      classifyExchange("responses", body),
      exit_code === 0 ? "agent-post-tool" : undefined,
    );
  }
});

test("a reported unsuccessful result cannot pass with marker stdout", () => {
  for (const success of [false, true]) {
    assert.equal(
      classifyExchange("responses", {
        input: [
          { role: "user", content: toolPrompt() },
          {
            type: "function_call_output",
            call_id: "c",
            output: "AA_MATRIX_TOOL_731",
            success,
          },
        ],
      }),
      success ? "agent-post-tool" : undefined,
    );
    assert.equal(
      classifyExchange("chat-completions", {
        messages: [
          { role: "user", content: toolPrompt() },
          {
            role: "tool",
            tool_call_id: "c",
            content: JSON.stringify({ output: "AA_MATRIX_TOOL_731", success }),
          },
        ],
      }),
      success ? "agent-post-tool" : undefined,
    );
  }
});

test("a resumed padding turn takes precedence over a tool marker in the summary", async () => {
  const { COMPACTION_SEED_MARKER, TOOL_MARKER } =
    await import("../config/markers.ts");
  const messages = [
    { role: "user", content: `Summary of task: ${TOOL_MARKER}` },
    { role: "user", content: COMPACTION_SEED_MARKER },
  ];
  assert.equal(
    classifyExchange("chat-completions", { messages }),
    "agent-seed",
  );
  assert.equal(
    classifyExchange("chat-completions", {
      messages: [...messages, { role: "user", content: TOOL_MARKER }],
    }),
    "agent-tool",
  );
});

test("a Claude Code summary quoting its summarize request leaves the continued session's turn to the tool marker", async () => {
  const { TOOL_MARKER } = await import("../config/markers.ts");
  const summarize = `CRITICAL: Respond with TEXT ONLY. ${CLAUDE_SUMMARIZER_MARKER}.`;
  const continued = {
    role: "user",
    content: [
      {
        type: "text",
        text: `${CLAUDE_CONTINUATION_MARKER} that ran out of context. <summary>Bash printed ${TOOL_MARKER}. Message 4: "${summarize}"</summary>`,
      },
    ],
  };
  assert.equal(
    classifyExchange("messages", { messages: [continued] }),
    "agent-tool",
  );
  // Compacting the continued session again is still a summarize request.
  assert.equal(
    classifyExchange("messages", {
      messages: [
        continued,
        { role: "assistant", content: [{ type: "text", text: "Working." }] },
        { role: "user", content: [{ type: "text", text: summarize }] },
      ],
    }),
    "agent-summarize",
  );
  // Outside a continuation the literal opens a summary, as before.
  assert.equal(
    classifyExchange("messages", {
      messages: [{ role: "user", content: `${TOOL_MARKER}\n${summarize}` }],
    }),
    "agent-summarize",
  );
});

test("a Copilot summary receipt belongs only to its current Chat request", () => {
  const summary = {
    role: "user",
    content: [{ type: "text", text: COPILOT_SUMMARIZER_MARKER }],
  };
  assert.equal(isCopilotChatSummary({ messages: [summary] }), true);
  for (const message of [
    { role: "user", content: "continue" },
    { role: "tool", content: COPILOT_SUMMARIZER_MARKER },
    { role: "user", content: "quoted: " + COPILOT_SUMMARIZER_MARKER },
  ])
    assert.equal(isCopilotChatSummary({ messages: [summary, message] }), false);
});
