import assert from "node:assert/strict";
import { test } from "vitest";

import type { CompiledClientProfile } from "@tokedex/engine";

import type { CodingAgentPair } from "../matrix/coding-agent-pairs.ts";
import { codingAgentSetup } from "../run/coding-agent-setup.ts";

const CHAT = "openai.chat-completions";
const RESPONSES = "openai.responses";

const route = (clientDialectId: string, maxOutputTokens?: number) => ({
  protocol:
    clientDialectId === CHAT
      ? ("chat-completions" as const)
      : ("responses" as const),
  clientDialectId,
  contextWindow: 32_000,
  ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  deploymentIds: ["a"],
});

/** The setup of one agent, given the profile the gateway lists on each API. */
function setup(
  agent: string,
  profiles: Record<string, Partial<CompiledClientProfile>>,
  routes: CodingAgentPair["routes"] = [route(CHAT), route(RESPONSES)],
  model = "acme/rocket",
) {
  return codingAgentSetup(
    {
      id: `${agent}/acme/rocket@north`,
      agent,
      model,
      provider: "north",
      client: "pi",
      routes,
    },
    (_model, dialect) =>
      profiles[dialect] === undefined
        ? undefined
        : {
            providerDialectIds: [CHAT],
            reasoningEfforts: [],
            reasoningModes: [],
            fidelityModes: ["strict"],
            ...profiles[dialect],
          },
  );
}

test("an agent starts at a moderate effort that the model and the agent both take", () => {
  const effort = (agent: string, reasoningEfforts: readonly string[]) =>
    setup(agent, { [CHAT]: { reasoningEfforts } }).settings.effort;
  assert.equal(effort("pi", ["none", "low", "medium", "high"]), "medium");
  assert.equal(effort("pi", ["none", "max"]), "max");
  assert.equal(effort("cline", ["max"]), undefined);
  assert.equal(effort("mirror", ["minimal"]), undefined);
  assert.equal(effort("pi", ["none"]), undefined);
});

test("an agent calls its first API on which the model takes a thinking effort", () => {
  const protocol = (profiles: Record<string, Partial<CompiledClientProfile>>) =>
    setup("pi", profiles).route.protocol;
  assert.equal(
    protocol({ [RESPONSES]: { reasoningEfforts: ["low"] }, [CHAT]: {} }),
    "responses",
  );
  assert.equal(protocol({ [RESPONSES]: {}, [CHAT]: {} }), "chat-completions");
});

test("sub-agents are off on an OpenAI model without tool search", () => {
  const subAgents = (model: string, profile: Partial<CompiledClientProfile>) =>
    setup("codex", { [RESPONSES]: profile }, [route(RESPONSES)], model).settings
      .subAgents;
  assert.equal(subAgents("openai/rocket", {}), false);
  assert.equal(subAgents("openai/rocket", { toolSearch: true }), true);
  assert.equal(subAgents("acme/rocket", {}), true);
});

test("an agent's output limit is its host's own before the model's", () => {
  const profiles = { [CHAT]: { maxOutputTokens: 8_000 } };
  const limit = (routes: CodingAgentPair["routes"]) =>
    setup("pi", profiles, routes).settings.maxOutputTokens;
  assert.equal(limit([route(CHAT, 4_000)]), 4_000);
  assert.equal(limit([route(CHAT)]), 8_000);
  assert.equal(limit([route(RESPONSES)]), undefined);
});

test("Grok budgets reasoning on Chat hosts even through Responses", () => {
  const cap = (providerDialectIds: string[], maxOutputTokens?: number) =>
    setup(
      "grok-build",
      { [RESPONSES]: { providerDialectIds, reasoningEfforts: ["high"] } },
      [route(RESPONSES, maxOutputTokens)],
    ).settings.maxOutputTokens;
  assert.equal(cap([CHAT]), 8192);
  assert.equal(cap([CHAT], 2048), 2048);
  assert.equal(cap([CHAT, RESPONSES]), undefined);
  assert.equal(cap([RESPONSES]), undefined);
  assert.equal(cap([RESPONSES], 2048), 2048);
  assert.equal(cap([CHAT, RESPONSES], 2048), 2048);
  assert.equal(
    setup("grok-build", {
      [CHAT]: { reasoningEfforts: ["high"], contextWindowTokens: 8192 },
    }).settings.maxOutputTokens,
    4096,
  );
  assert.equal(
    setup("grok-build", { [CHAT]: {} }).settings.maxOutputTokens,
    undefined,
  );
  assert.equal(
    setup("grok-build", { [CHAT]: { maxOutputTokens: 2048 } }).settings
      .maxOutputTokens,
    2048,
  );
});

test("Pi requests explicit tool choice only on the route that requires it", () => {
  const profiles = {
    [CHAT]: { requiresExplicitToolChoice: true as const },
    [RESPONSES]: {},
  };
  assert.equal(
    setup("pi", profiles, [route(CHAT)]).settings.requiresExplicitToolChoice,
    true,
  );
  assert.equal(
    setup("pi", profiles, [route(RESPONSES)]).settings
      .requiresExplicitToolChoice,
    undefined,
  );
});
