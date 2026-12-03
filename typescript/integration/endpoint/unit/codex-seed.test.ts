import assert from "node:assert/strict";
import { test } from "vitest";

import { asArray, isRecord, type Fixture } from "@tokedex/llm-replay";

import {
  CODEX_COMPACTION,
  CODEX_DECIMAL_BUDGET_PROVIDERS,
  CODEX_DEFAULT_CALL_CAP_CHARS,
  CODEX_STATED_SEED,
  CODEX_UNSTATED_SEED,
  codexSeed,
} from "../config/compaction.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import { serveFixture } from "../mock/template.ts";
import { endpointExecutionContext } from "../run/run.ts";
import {
  CODEX_PADDING_FILE,
  codexPaddingPrompt,
  compactionPadding,
} from "../scenarios/prompts.ts";
import { CODEX_CODE_MODE_DECLARATION } from "./codex-code-mode-declaration.ts";

const [DECIMAL_PROVIDER = ""] = CODEX_DECIMAL_BUDGET_PROVIDERS;
const STATED_PROVIDER = "openai";

function cell(client: string, scenario: string): MatrixCell {
  return {
    id: `${client}-${scenario}`,
    scenario,
    client,
    protocol: "responses",
    slug: "fixture/codex",
    fidelity: "best_effort",
    static_limitation: undefined,
  };
}

test("a route reaching a provider that writes the budget as a decimal takes the unstated seed; every other keeps the stated one", () => {
  assert.notEqual(DECIMAL_PROVIDER, "");
  assert.equal(codexSeed([DECIMAL_PROVIDER]), CODEX_UNSTATED_SEED);
  assert.equal(
    codexSeed([STATED_PROVIDER, DECIMAL_PROVIDER]),
    CODEX_UNSTATED_SEED,
  );
  assert.equal(codexSeed([STATED_PROVIDER]), CODEX_STATED_SEED);
  assert.equal(codexSeed([]), CODEX_STATED_SEED);
  assert.equal(CODEX_STATED_SEED.paddingChars, CODEX_COMPACTION.paddingChars);
  assert.equal(
    CODEX_STATED_SEED.statedBudget,
    CODEX_COMPACTION.toolOutputTokenLimit,
  );
  assert.equal(CODEX_STATED_SEED.filler, "repeated");
});

test("only a Codex compaction cell's context carries a seed, chosen from its route's providers", () => {
  const base = { contextWindow: 128_000 };
  const compaction = cell("codex-cli", "agent-native-compaction");
  assert.equal(
    endpointExecutionContext(base, compaction, undefined, [DECIMAL_PROVIDER])
      .codexSeed,
    CODEX_UNSTATED_SEED,
  );
  assert.equal(
    endpointExecutionContext(base, compaction, undefined, [STATED_PROVIDER])
      .codexSeed,
    CODEX_STATED_SEED,
  );
  assert.equal(
    endpointExecutionContext(base, compaction, undefined).codexSeed,
    CODEX_STATED_SEED,
  );
  assert.equal(
    endpointExecutionContext(
      base,
      cell("claude-cli", "agent-native-compaction"),
      undefined,
      [DECIMAL_PROVIDER],
    ).codexSeed,
    undefined,
  );
  assert.equal(
    endpointExecutionContext(
      base,
      cell("codex-cli", "agent-tool-turn"),
      undefined,
      [DECIMAL_PROVIDER],
    ).codexSeed,
    undefined,
  );
});

test("each seed's padding straddles Codex's compaction limit, and the unstated one fits the default call budget", () => {
  const { autoCompactTokenLimit, contextWindow, floorChars } = CODEX_COMPACTION;
  for (const seed of [CODEX_STATED_SEED, CODEX_UNSTATED_SEED]) {
    assert.ok(
      floorChars / 4 < autoCompactTokenLimit,
      "what a compaction keeps stays under the limit",
    );
    assert.ok(
      (floorChars + seed.paddingChars) / 4 > autoCompactTokenLimit,
      "the seed turn starts above it",
    );
    assert.ok(
      (floorChars + seed.paddingChars) / 4 < contextWindow,
      "and within the window",
    );
  }
  // The read's output carries a header beside the padding.
  assert.ok(
    CODEX_UNSTATED_SEED.paddingChars + 1_000 <= CODEX_DEFAULT_CALL_CAP_CHARS,
  );
  assert.ok(
    CODEX_STATED_SEED.paddingChars > CODEX_DEFAULT_CALL_CAP_CHARS,
    "the stated seed needs its budget",
  );
});

test("numbered padding is exactly as long as asked and repeats no word", () => {
  const padding = compactionPadding(
    CODEX_UNSTATED_SEED.paddingChars,
    "numbered",
  );
  assert.equal(padding.length, CODEX_UNSTATED_SEED.paddingChars);
  assert.equal(
    padding,
    compactionPadding(CODEX_UNSTATED_SEED.paddingChars, "numbered"),
  );
  const words = padding.trim().split(" ").slice(0, -1);
  assert.equal(new Set(words).size, words.length);
  assert.match(padding, /^inert-00001 inert-00002 /u);
  assert.equal(compactionPadding(19), "context-filler-731 ");
});

test("the unstated seed prompt asks for the read with no budget; the stated one keeps its integer budget", () => {
  const unstated = codexPaddingPrompt(CODEX_UNSTATED_SEED);
  assert.ok(
    unstated.includes(
      `run \`cat ${CODEX_PADDING_FILE}\`, and do not set max_output_tokens`,
    ),
  );
  assert.doesNotMatch(unstated, /\d{4,}/u);
  assert.equal(codexPaddingPrompt(), codexPaddingPrompt(CODEX_STATED_SEED));
  assert.ok(
    codexPaddingPrompt().includes(
      `with max_output_tokens set to the integer ${String(CODEX_COMPACTION.toolOutputTokenLimit)} (no decimal point)`,
    ),
  );
});

function seedFixture(
  provider: string,
  output: Record<string, unknown>[],
): Fixture {
  return {
    key: "agent-seed-tool",
    provider,
    responses: {
      "fixture-model": {
        body: {
          id: "resp_mock_fixture",
          model: "fixture-model",
          output,
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "responses",
  };
}

test("the replay double serves the seed read with the budget its provider's seed prompt asks for", () => {
  const recorded = {
    arguments: JSON.stringify({
      cmd: `cat ${CODEX_PADDING_FILE}`,
      max_output_tokens: 2_000,
    }),
    call_id: "call_mock",
    id: "fc_mock",
    name: "exec_command",
    type: "function_call",
  };
  const served = (provider: string) => {
    const result = serveFixture({
      fixture: seedFixture(provider, [recorded]),
      requestBody: { tools: [{ name: "exec_command", type: "function" }] },
      requestChars: 100,
      requestedModel: "fixture-model",
    });
    assert.ok(result !== undefined && isRecord(result.body));
    const call = asArray(result.body.output).find(
      (item) => isRecord(item) && item.type === "function_call",
    );
    assert.ok(isRecord(call) && typeof call.arguments === "string");
    const parsed: unknown = JSON.parse(call.arguments);
    return parsed;
  };
  assert.deepEqual(served(DECIMAL_PROVIDER), {
    cmd: `cat ${CODEX_PADDING_FILE}`,
  });
  assert.deepEqual(served(STATED_PROVIDER), {
    cmd: `cat ${CODEX_PADDING_FILE}`,
    max_output_tokens: CODEX_COMPACTION.toolOutputTokenLimit,
  });
  const codeMode = serveFixture({
    fixture: seedFixture(DECIMAL_PROVIDER, [
      {
        call_id: "call_mock",
        id: "ctc_mock",
        input: "",
        name: "exec",
        namespace: "functions",
        status: "completed",
        type: "custom_tool_call",
      },
    ]),
    requestBody: { input: [CODEX_CODE_MODE_DECLARATION], tools: [] },
    requestChars: 100,
    requestedModel: "fixture-model",
  });
  assert.ok(codeMode !== undefined && isRecord(codeMode.body));
  const [codeModeCall] = asArray(codeMode.body.output);
  assert.ok(isRecord(codeModeCall));
  assert.equal(
    codeModeCall.input,
    `text(await tools.exec_command({cmd:"cat ${CODEX_PADDING_FILE}"}));`,
  );
});
