import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from "@tokedex/engine";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";

const compiled: CompiledProviderConfiguration = readCatalogue(
  TEST_CATALOGUE_PATH,
).compiled as never;

// Chat Completions tool admission per test-catalogue model, as its reviewed
// supplement authors it: a Chat function-roundtrip binding admits tools, and
// the reviewed tools pin (the upstream rule OpenAI applies to some models on
// /v1/chat/completions) gates them behind a stated effort none.
const CHAT_TOOL_CELLS = Object.freeze([
  Object.freeze({
    publicModelId: "fixture/fixture-openai-chat-none-tools",
    admitsTools: true,
    pinsEffortForTools: true,
  }),
  Object.freeze({
    publicModelId: "fixture/fixture-anthropic-adaptive",
    admitsTools: true,
    pinsEffortForTools: false,
  }),
  Object.freeze({
    publicModelId: "fixture/fixture-google-thinking-budget",
    admitsTools: true,
    pinsEffortForTools: false,
  }),
  Object.freeze({
    publicModelId: "fixture/fixture-xai-chat",
    admitsTools: true,
    pinsEffortForTools: false,
  }),
  Object.freeze({
    publicModelId: "fixture/fixture-openai-responses-native",
    admitsTools: false,
    pinsEffortForTools: false,
  }),
]);

function chatGroup(publicModelId: string) {
  const group = compiled.deploymentGroups.find(
    (candidate) =>
      candidate.clientDialectId === "openai.chat-completions" &&
      candidate.publicModelId === publicModelId,
  );
  assert.ok(group, `no compiled Chat group for ${publicModelId}`);
  return group;
}

// Mirrors the Engine predicate: the Group carries the reviewed degradation
// that pins effort none for tools, whatever its effort domain admits.
function refusesToolsWithoutStatedEffort(group: ReturnType<typeof chatGroup>) {
  return singleWireOperation(group).fidelityAdmission.degradationDecisions.some(
    (decision) =>
      decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
  );
}

test("compiled Chat Groups admit tools exactly where the catalogue binds them", () => {
  for (const cell of CHAT_TOOL_CELLS) {
    const group = chatGroup(cell.publicModelId);
    assert.equal(
      group.capabilities.includes("tools.function-roundtrip"),
      cell.admitsTools,
      cell.publicModelId,
    );
  }
});

test("only the reviewed tools pin gates Chat tools behind a stated effort", () => {
  for (const cell of CHAT_TOOL_CELLS) {
    assert.equal(
      refusesToolsWithoutStatedEffort(chatGroup(cell.publicModelId)),
      cell.pinsEffortForTools,
      cell.publicModelId,
    );
  }
});
