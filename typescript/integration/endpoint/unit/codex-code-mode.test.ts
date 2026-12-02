import assert from "node:assert/strict";
import { test } from "vitest";

import {
  codeModeExecCall,
  codeModeExecDeclared,
  declaredResponsesTools,
  isResponsesToolOutput,
  responsesCallName,
} from "../clients/codex-code-mode.ts";
import { CODEX_CODE_MODE_DECLARATION } from "./codex-code-mode-declaration.ts";

test("the captured Codex code-mode declaration is recognised by its grammar", () => {
  const request = { input: [CODEX_CODE_MODE_DECLARATION], tools: [] };
  assert.equal(codeModeExecDeclared(request), true);
  assert.deepEqual(declaredResponsesTools(request), [
    "functions.exec",
    "functions.wait",
    "functions.request_user_input",
  ]);
  const [namespace] = CODEX_CODE_MODE_DECLARATION.tools;
  const [exec, ...rest] = namespace?.tools ?? [];
  const otherGrammar = {
    input: [
      {
        ...CODEX_CODE_MODE_DECLARATION,
        tools: [
          {
            ...namespace,
            tools: [
              {
                ...exec,
                format: { ...exec?.format, definition: "start: SOURCE\n" },
              },
              ...rest,
            ],
          },
        ],
      },
    ],
  };
  assert.equal(codeModeExecDeclared(otherGrammar), false);
  assert.equal(
    codeModeExecDeclared({
      input: [{ ...CODEX_CODE_MODE_DECLARATION, role: "user" }],
    }),
    false,
  );
});

test("top-level and additional tools are both declared, namespaces as namespace.name", () => {
  assert.deepEqual(
    declaredResponsesTools({
      input: [CODEX_CODE_MODE_DECLARATION],
      tools: [
        { name: "exec_command", type: "function" },
        {
          name: "multi_agent_v1",
          tools: [{ name: "spawn_agent", type: "function" }],
          type: "namespace",
        },
      ],
    }),
    [
      "exec_command",
      "multi_agent_v1.spawn_agent",
      "functions.exec",
      "functions.wait",
      "functions.request_user_input",
    ],
  );
});

test("a code-mode call names its namespace, and its output is a tool output", () => {
  const call = codeModeExecCall({
    callId: "call_1",
    command: "printf AA_MATRIX_TOOL_731",
    id: "ctc_1",
  });
  assert.equal(
    call.input,
    'text(await tools.exec_command({cmd:"printf AA_MATRIX_TOOL_731"}));',
  );
  assert.equal(responsesCallName(call), "functions.exec");
  // A stated output budget travels in the tool's own argument.
  assert.equal(
    codeModeExecCall({
      callId: "call_3",
      command: "cat AA_MATRIX_PADDING_731.txt",
      id: "ctc_3",
      maxOutputTokens: 20_000,
    }).input,
    'text(await tools.exec_command({cmd:"cat AA_MATRIX_PADDING_731.txt",max_output_tokens:20000}));',
  );
  // The command is embedded as a string literal, so quotes and backslashes
  // stay inside it.
  assert.equal(
    codeModeExecCall({
      callId: "call_2",
      command: 'printf "a\\b"',
      id: "ctc_2",
    }).input,
    'text(await tools.exec_command({cmd:"printf \\"a\\\\b\\""}));',
  );
  assert.equal(
    responsesCallName({ name: "exec_command", type: "function_call" }),
    "exec_command",
  );
  assert.equal(responsesCallName({ type: "message" }), undefined);
  assert.equal(
    isResponsesToolOutput({
      call_id: "call_1",
      type: "custom_tool_call_output",
    }),
    true,
  );
  assert.equal(
    isResponsesToolOutput({ call_id: "call_1", type: "function_call_output" }),
    true,
  );
  assert.equal(isResponsesToolOutput({ type: "message" }), false);
});
