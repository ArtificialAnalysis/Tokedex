import assert from "node:assert/strict";
import { test } from "vitest";

import {
  codingAgentPairs,
  selectPairs,
  type PairCatalogue,
} from "../matrix/coding-agent-pairs.ts";

const CHAT = "openai.chat-completions";
const RESPONSES = "openai.responses";
const MESSAGES = "anthropic.messages";

function group(
  publicModelId: string,
  clientDialectId: string,
  deploymentIds: readonly string[],
  {
    speaks = CHAT,
    tools = true,
    enabled = true,
  }: { speaks?: string; tools?: boolean; enabled?: boolean } = {},
) {
  return {
    groupId: `${publicModelId}-${clientDialectId}`,
    publicModelId,
    clientDialectId,
    enabled,
    deploymentIds,
    capabilities: tools
      ? ["tools.function-roundtrip"]
      : ["streaming.lifecycle"],
    operation: { providerDialectId: speaks },
  };
}

function catalogue(
  groups: readonly ReturnType<typeof group>[],
  deployments: readonly [
    id: string,
    provider: string,
    window?: number,
    tools?: boolean,
  ][],
): PairCatalogue {
  return {
    compiled: {
      deployments: deployments.map(
        ([deploymentId, providerId, window, tools = true]) => ({
          deploymentId,
          providerId,
          endpointId: `${deploymentId}-endpoint`,
          ...(window === undefined
            ? {}
            : { limits: { contextWindowTokens: window } }),
          operations: [
            {
              effectiveBehaviorBindings: tools
                ? [
                    {
                      behaviorContractId: "behavior.acme.function-roundtrip.v1",
                    },
                  ]
                : [],
            },
          ],
        }),
      ),
      deploymentGroups: groups,
    },
  };
}

const twoHosts = catalogue(
  [
    group("acme/rocket", CHAT, ["a", "b"]),
    group("acme/rocket", RESPONSES, ["a", "b"]),
    group("acme/rocket", MESSAGES, ["a"]),
  ],
  [
    ["a", "north", 32_000],
    ["b", "south"],
  ],
);

const ids = (pairs: readonly { id: string }[]) => pairs.map(({ id }) => id);

test("an agent is paired with each host that serves the model on one of its APIs", () => {
  const pairs = codingAgentPairs(twoHosts);
  assert.deepEqual(ids(selectPairs(pairs, "codex/*")), [
    "codex/acme/rocket@north",
    "codex/acme/rocket@south",
  ]);
  // Only one host serves the API Claude Code speaks.
  assert.deepEqual(ids(selectPairs(pairs, "claude-code/*")), [
    "claude-code/acme/rocket@north",
  ]);
  // Kimi Code prefers that API and speaks the other where a host lacks it.
  assert.deepEqual(
    selectPairs(pairs, "kimi-code/*").map(({ provider, routes }) => [
      provider,
      ...routes.map(({ protocol }) => protocol),
    ]),
    [
      ["north", "messages", "responses"],
      ["south", "responses"],
    ],
  );
});

test("an agent that can speak a host's own API does", () => {
  const speaks = (dialect: string) =>
    selectPairs(
      codingAgentPairs(
        catalogue(
          [
            group("acme/rocket", CHAT, ["a"], { speaks: dialect }),
            group("acme/rocket", RESPONSES, ["a"], { speaks: dialect }),
          ],
          [["a", "north"]],
        ),
      ),
      "mirror/* pi/*",
    ).map(({ agent, routes }) => [
      agent,
      ...routes.map(({ protocol }) => protocol),
    ]);
  assert.deepEqual(speaks(CHAT), [
    ["pi", "chat-completions", "responses"],
    ["mirror", "chat-completions"],
  ]);
  assert.deepEqual(speaks(RESPONSES), [
    ["pi", "chat-completions", "responses"],
    ["mirror", "responses"],
  ]);
});

test("a host with a small context window gets tool turns when it supports function calls", () => {
  const pairs = codingAgentPairs(
    catalogue(
      [group("acme/rocket", CHAT, ["a", "b", "c"])],
      [
        ["a", "north", 8_192],
        ["b", "south", 32_000, false],
        ["c", "east", 32_000],
      ],
    ),
  );
  assert.deepEqual(ids(selectPairs(pairs, "cline/*")), [
    "cline/acme/rocket@east",
    "cline/acme/rocket@north",
  ]);
  assert.equal(
    selectPairs(pairs, "cline/acme/rocket@north")[0]!.routes[0]!.contextWindow,
    8_192,
  );
});

test("a model without function tools, or whose Group is off, has no pairs", () => {
  assert.deepEqual(
    codingAgentPairs(
      catalogue(
        [
          group("acme/mute", CHAT, ["a"], { tools: false }),
          group("acme/off", CHAT, ["a"], { enabled: false }),
        ],
        [["a", "north"]],
      ),
    ),
    [],
  );
});

test("a pair states its host's own window", () => {
  const pairs = selectPairs(codingAgentPairs(twoHosts), "codex/*");
  assert.equal(pairs[0]!.routes[0]!.contextWindow, 32_000);
  assert.ok(pairs[1]!.routes[0]!.contextWindow > 32_000);
});

test("a router is paired with each agent that speaks one of its APIs, pinned to no host", () => {
  const routers = {
    routers: [
      {
        publicModelId: "acme/best",
        row: {
          enabled: true,
          models: [
            {
              deploymentGroups: [
                {
                  clientDialectId: CHAT,
                  groupId: twoHosts.compiled.deploymentGroups[0]!.groupId,
                },
              ],
            },
          ],
        },
      },
    ],
  };
  const pairs = codingAgentPairs(twoHosts, routers);
  const [pair] = selectPairs(pairs, "cline/acme/best");
  assert.equal(pair!.provider, undefined);
  assert.throws(
    () => selectPairs(pairs, "codex/acme/best"),
    /no coding-agent pair matches codex\/acme\/best/u,
  );
});

test("a selection names pairs by id, by wildcard, and without a host for every host", () => {
  const pairs = codingAgentPairs(twoHosts);
  assert.deepEqual(ids(selectPairs(pairs, "cline/acme/rocket")), [
    "cline/acme/rocket@north",
    "cline/acme/rocket@south",
  ]);
  assert.deepEqual(
    ids(selectPairs(pairs, "cline/*@south, codex/acme/rocket@north")),
    ["codex/acme/rocket@north", "cline/acme/rocket@south"],
  );
  assert.throws(
    () => selectPairs(pairs, "cline/* typo/*"),
    /no coding-agent pair matches typo\/\*/u,
  );
});
