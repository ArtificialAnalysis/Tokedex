import assert from "node:assert/strict";
import { test } from "vitest";

import type { CompiledClientProfile } from "@tokedex/engine";

import { CODING_AGENTS } from "../matrix/coding-agent-pairs.ts";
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
) {
  return codingAgentSetup(
    {
      id: `${agent}/acme/rocket@north`,
      agent,
      model: "acme/rocket",
      provider: "north",
      client: "pi",
      routes,
    },
    (_model, dialect) =>
      profiles[dialect] === undefined
        ? undefined
        : {
            providerDialectIds: [dialect],
            toolNamespaceModes: ["strict"],
            reasoningEfforts: [],
            reasoningModes: [],
            fidelityModes: ["strict"],
            ...profiles[dialect],
          },
  );
}

test("an agent starts at a moderate effort that the model and the agent both take", () => {
  const effort = (agent: string, reasoningEfforts: readonly string[]) =>
    setup(agent, { [CHAT]: { reasoningEfforts } }).connection.effort;
  assert.equal(effort("pi", ["none", "low", "medium", "high"]), "medium");
  assert.equal(effort("pi", ["none", "max"]), "max");
  assert.equal(effort("cline", ["max"]), undefined);
  assert.equal(effort("cline", ["none", "max"]), undefined);
  assert.equal(effort("cline", ["low", "max"]), "low");
  assert.throws(() => effort("cline", ["minimal"]), /no ordinary/u);
  assert.throws(() => effort("mirror", ["minimal"]), /no ordinary/u);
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

test("the paid Codex setup leaves search and ordinary tools to the client", () => {
  const result = setup("codex", {
    [RESPONSES]: { reasoningEfforts: ["medium"] },
  });
  const config = result
    .generate("http://localhost:8080")
    .methods.find((m) => m.kind === "config")!.text;
  assert.match(config, /model_reasoning_effort = "medium"/u);
  assert.match(config, /plan_mode_reasoning_effort = "medium"/u);
  assert.doesNotMatch(
    config,
    /web_search|multi_agent|model_instructions_file/u,
  );
});

test("an agent's output limit is its host's own before the model's", () => {
  const source = setup(
    "pi",
    { [CHAT]: { maxOutputTokens: 4_000, contextWindowTokens: 128_000 } },
    [route(CHAT, 8_000)],
  );
  const config = source
    .generate("http://localhost:8080")
    .methods.find((m) => m.kind === "config")!.text;
  assert.equal(JSON.parse(config).providers.tokedex.models[0].maxTokens, 4000);
  assert.equal(source.route.contextWindow, 128_000);
});

test("Grok budgets reasoning on Chat hosts even through Responses", () => {
  const cap = (
    providers: string[],
    maxOutputTokens?: number,
    contextWindowTokens = 32_000,
  ) => {
    const result = setup(
      "grok-build",
      {
        [RESPONSES]: {
          providerDialectIds: providers,
          reasoningEfforts: ["high"],
          contextWindowTokens,
          maxOutputTokens,
        },
      },
      [route(RESPONSES)],
    );
    const config = result
      .generate("http://localhost:8080")
      .methods.find((m) => m.kind === "config")!.text;
    return config.match(/max_completion_tokens = (\d+)/u)?.[1];
  };
  assert.equal(cap([CHAT]), "8192");
  assert.equal(cap([CHAT], 2048), "2048");
  assert.equal(cap([CHAT], undefined, 8192), "4096");
  assert.equal(cap([RESPONSES]), undefined);
});

test("ordinary paid setups preserve all agents' tools and exclude restricted templates", () => {
  const messages = "anthropic.messages";
  for (const agent of Object.keys(CODING_AGENTS)) {
    const make = (single: boolean) =>
      setup(
        agent,
        Object.fromEntries(
          [CHAT, RESPONSES, messages].map((d) => [
            d,
            single ? { maxToolDefinitions: 1 } : {},
          ]),
        ),
        [
          route(CHAT),
          route(RESPONSES),
          { ...route(messages), protocol: "messages" },
        ],
      );
    const result = make(false);
    const generated = result.generate("http://localhost:8080");
    assert.equal(generated.api, result.connection.api);
    assert.ok(
      generated.methods.some(
        (m) => m.kind === "command" || m.kind === "config",
      ),
      agent,
    );
    assert.doesNotMatch(
      generated.methods
        .filter((m) => m.kind === "command" || m.kind === "config")
        .map((m) => m.text)
        .join(" "),
      /--(?:available-tools|tools|extension|agent-file|system-prompt)\b|tool-executor-ptc|disabled: true/u,
    );
    assert.throws(() => make(true), /no ordinary/u, agent);
  }
});

test("Pi uses an automatic alternative and never forces a tool sequence", () => {
  const profiles = {
    [CHAT]: {
      requiresExplicitToolChoice: true as const,
      reasoningEfforts: ["high"],
    },
    [RESPONSES]: {},
  };
  assert.equal(setup("pi", profiles).route.protocol, "responses");
  assert.throws(
    () => setup("pi", { [CHAT]: profiles[CHAT] }, [route(CHAT)]),
    /automatic tool selection/u,
  );
  assert.throws(
    () => setup("pi", { ...profiles, [RESPONSES]: { functionTools: false } }),
    /automatic tool selection/u,
  );
});
