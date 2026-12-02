import assert from "node:assert/strict";
import { test } from "vitest";

import { validToolArguments } from "../mock/generate-fixtures.ts";

// Claude Code's Bash tool, as its pinned client declares it: JSON Schema 2020-12.
const BASH_2020 = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: {
    command: { description: "The command to execute", type: "string" },
    timeout: {
      description: "Optional timeout in milliseconds",
      type: "number",
    },
    description: { description: "What the command does", type: "string" },
  },
  required: ["command"],
  additionalProperties: false,
};

function messagesExchange(schema: Record<string, unknown>, input: unknown) {
  return {
    request: {
      model: "fixture-model",
      messages: [{ role: "user", content: "Run it." }],
      tools: [{ name: "Bash", input_schema: schema }],
    },
    response: {
      type: "message",
      role: "assistant",
      content: [{ type: "tool_use", id: "call_1", name: "Bash", input }],
    },
  };
}

test("a 2020-12 tool schema validates recorded arguments under its own dialect", () => {
  const valid = messagesExchange(BASH_2020, {
    command: "printf AA_MATRIX_TOOL_731",
    description: "Print the marker",
  });
  assert.equal(
    validToolArguments("messages", valid.request, valid.response),
    true,
  );
  const invalid = messagesExchange(BASH_2020, { command: 731 });
  assert.equal(
    validToolArguments("messages", invalid.request, invalid.response),
    false,
  );
  const extra = messagesExchange(BASH_2020, { command: "ls", force: true });
  assert.equal(
    validToolArguments("messages", extra.request, extra.response),
    false,
  );
  // 2020-12 keywords are read as 2020-12: prefixItems constrains each position.
  const tuple = messagesExchange(
    {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        pair: {
          type: "array",
          prefixItems: [{ type: "string" }, { type: "number" }],
        },
      },
    },
    { pair: ["a", "b"] },
  );
  assert.equal(
    validToolArguments("messages", tuple.request, tuple.response),
    false,
  );
});

test("a schema without $schema, or with draft-07, keeps the draft-07 validator", () => {
  const { $schema: _omitted, ...undeclared } = BASH_2020;
  for (const schema of [
    undeclared,
    { ...undeclared, $schema: "http://json-schema.org/draft-07/schema#" },
  ]) {
    const exchange = messagesExchange(schema, { command: "ls" });
    assert.equal(
      validToolArguments("messages", exchange.request, exchange.response),
      true,
    );
  }
});

test("a tool schema that does not compile fails loudly with the tool name", () => {
  const exchange = messagesExchange(
    { $schema: "https://json-schema.org/draft/2019-09/schema", type: "object" },
    { command: "ls" },
  );
  assert.throws(
    () => validToolArguments("messages", exchange.request, exchange.response),
    /tool Bash: recorded request schema does not compile/u,
  );
});
