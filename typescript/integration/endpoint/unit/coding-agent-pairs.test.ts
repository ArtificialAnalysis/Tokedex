import assert from "node:assert/strict";
import { test } from "vitest";

import {
  codingAgentApis,
  CODING_AGENTS as CONNECT_AGENTS,
} from "../../../packages/gateway-dashboard/src/agent-configs.ts";
import { codingAgentSetup } from "../run/coding-agent-setup.ts";
import {
  CODING_AGENTS,
  pairCost,
  codingAgentPairs,
  cachedSearchTargets,
  searchTargets,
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
    operations: [
      { operationId: "chat.completions", providerDialectId: speaks },
    ],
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
              operationId: "chat.completions",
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

test("a mixed named selector preserves the whole deployment set without expanding wildcards", () => {
  const pairs = codingAgentPairs(twoHosts, undefined, { mixedModels: true });
  assert.deepEqual(ids(selectPairs(pairs, "codex/*")), [
    "codex/acme/rocket@north",
    "codex/acme/rocket@south",
  ]);
  const [mixed] = selectPairs(pairs, "codex/acme/rocket@all-providers");
  assert.equal(mixed!.provider, undefined);
  assert.deepEqual(mixed!.routes[0]!.deploymentIds, ["a", "b"]);
});
test("cached search needs native support or the Responses translation on an actual member", () => {
  assert.deepEqual([...cachedSearchTargets(twoHosts)], []);
  const restricted = twoHosts.compiled.deployments.map((d, i) => ({
    ...d,
    operations: d.operations.map((op) => ({
      ...op,
      effectiveBehaviorBindings: [
        {
          behaviorContractId: "behavior.openai.responses.cached-web-search.v1",
        },
      ],
      fidelityAdmission: {
        degradationDecisions: i ? [["translate-hosted-web-search", CHAT]] : [],
      },
    })),
  }));
  assert.deepEqual(
    [
      ...searchTargets({
        compiled: { ...twoHosts.compiled, deployments: restricted },
      }).cachedOnlyTargets,
    ],
    ["a"],
  );
  const deployments = twoHosts.compiled.deployments.map((d, i) => ({
    ...d,
    operations: d.operations.map((op) => ({
      ...op,
      fidelityAdmission: {
        degradationDecisions: [
          ["translate-cached-web-search", i ? CHAT : RESPONSES],
        ],
      },
    })),
  }));
  assert.deepEqual(
    [
      ...cachedSearchTargets({
        compiled: { ...twoHosts.compiled, deployments },
      }),
    ],
    ["a"],
  );
});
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
    ).map((pair) => {
      assert.equal(pair.routes.length, 2);
      // The planner keeps both candidates, and Connect chooses the actual API.
      const { route } = codingAgentSetup(pair, (_, api) =>
        api === MESSAGES
          ? undefined
          : {
              providerDialectIds: [dialect],
              reasoningEfforts: [],
              reasoningModes: [],
              fidelityModes: ["strict"],
            },
      );
      return [pair.agent, route.protocol];
    });
  assert.deepEqual(speaks(CHAT), [
    ["pi", "chat-completions"],
    ["mirror", "chat-completions"],
  ]);
  assert.deepEqual(speaks(RESPONSES), [
    ["pi", "chat-completions"],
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

test("a host that serves a model only buffered stays listed as a pair no agent can use, and no route reaches it", () => {
  // North streams; south is the buffered-only host.
  const streamed: PairCatalogue = {
    compiled: {
      ...twoHosts.compiled,
      deployments: twoHosts.compiled.deployments.map((deployment) =>
        deployment.deploymentId === "a"
          ? {
              ...deployment,
              operations: deployment.operations.map((operation) => ({
                ...operation,
                effectiveBehaviorBindings: [
                  ...operation.effectiveBehaviorBindings,
                  { behaviorContractId: "behavior.acme.streaming.v1" },
                ],
              })),
            }
          : deployment,
      ),
    },
  };
  const groupId = streamed.compiled.deploymentGroups[0]!.groupId;
  const routers = {
    routers: [
      {
        publicModelId: "aa/best",
        row: {
          enabled: true,
          models: [{ deploymentGroups: [{ clientDialectId: CHAT, groupId }] }],
        },
      },
    ],
  };
  const pairs = codingAgentPairs(streamed, routers, {
    isolatedRouters: true,
    mixedModels: true,
  });
  const summary = (selector: string) =>
    selectPairs(pairs, selector).map(({ id, unsupported, routes }) => [
      id,
      unsupported ?? "runs",
      routes.flatMap(({ deploymentIds }) => deploymentIds),
    ]);
  assert.deepEqual(summary("codex/acme/rocket"), [
    ["codex/acme/rocket@north", "runs", ["a"]],
    ["codex/acme/rocket@south", "streaming", ["b"]],
  ]);
  assert.deepEqual(summary("codex/acme/rocket@all-providers"), [
    ["codex/acme/rocket@all-providers", "runs", ["a"]],
  ]);
  assert.deepEqual(summary("cline/aa/best"), [
    ["cline/aa/best", "runs", ["a"]],
  ]);
  assert.deepEqual(summary("cline/aa/best@*"), [
    ["cline/aa/best@north", "runs", ["a"]],
    ["cline/aa/best@south", "streaming", ["b"]],
  ]);
  // It is refused before dispatch, so it holds none of the budget.
  const [south] = selectPairs(pairs, "codex/acme/rocket@south");
  assert.equal(
    pairCost({ ...streamed, modelMetadata: { endpoints: [] } })(south!),
    0,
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

test("named hosts and routers need automatic tool selection on the serving operation", () => {
  const groups = [
    group("acme/limited", CHAT, ["text", "explicit"]),
    group("acme/mixed", RESPONSES, ["explicit", "auto"]),
  ];
  const { compiled } = catalogue(groups, [
    ["text", "north", 32_000, false],
    ["explicit", "east"],
    ["auto", "south"],
  ]);
  const deployments = compiled.deployments.map((deployment) => {
    if (deployment.deploymentId !== "explicit") return deployment;
    const [operation] = deployment.operations;
    return {
      ...deployment,
      operations: [
        { ...operation!, requiresExplicitToolChoice: true as const },
        { ...operation!, operationId: "another.operation" },
      ],
    };
  });
  const pairs = codingAgentPairs(
    { compiled: { ...compiled, deployments } },
    {
      routers: [
        {
          publicModelId: "acme/best",
          row: { enabled: true, models: [{ deploymentGroups: groups }] },
        },
      ],
    },
  );
  assert.throws(
    () => selectPairs(pairs, "*/acme/limited"),
    /no coding-agent pair/u,
  );
  assert.throws(() => selectPairs(pairs, "*/*@east"), /no coding-agent pair/u);
  assert.deepEqual(
    selectPairs(pairs, "cline/acme/best")[0]!.routes.map(
      (r) => r.deploymentIds,
    ),
    [["auto"]],
  );
  assert.deepEqual(
    selectPairs(pairs, "pi/*").map(({ id, routes }) => [
      id,
      ...routes.map(({ protocol, deploymentIds }) => [protocol, deploymentIds]),
    ]),
    [
      ["pi/acme/mixed@south", ["responses", ["auto"]]],
      ["pi/acme/best", ["responses", ["auto"]]],
    ],
  );
});

test("Vibe retains only hosts and router members that accept multiple tools", () => {
  const groups = [
    group("acme/mixed", RESPONSES, ["single", "wide"]),
    group("acme/limited", RESPONSES, ["single"]),
  ];
  const { compiled } = catalogue(groups, [
    ["single", "north"],
    ["wide", "south"],
  ]);
  const deployments = compiled.deployments.map((member) => {
    if (member.deploymentId !== "single") return member;
    const [operation] = member.operations;
    return {
      ...member,
      operations: [
        { ...operation!, maxToolDefinitions: 1 },
        { ...operation!, operationId: "other.operation" },
      ],
    };
  });
  const pairs = codingAgentPairs(
    { compiled: { ...compiled, deployments } },
    {
      routers: [
        {
          publicModelId: "acme/best",
          row: { enabled: true, models: [{ deploymentGroups: groups }] },
        },
        {
          publicModelId: "acme/only",
          row: {
            enabled: true,
            models: [{ deploymentGroups: groups.slice(1) }],
          },
        },
      ],
    },
  );
  for (const agent of ["mistral-vibe", "codex"]) {
    assert.deepEqual(
      selectPairs(pairs, `${agent}/*`).map(({ id, routes }) => [
        id,
        routes.flatMap((route) => route.deploymentIds),
      ]),
      [
        [`${agent}/acme/mixed@south`, ["wide"]],
        [`${agent}/acme/best`, ["wide"]],
      ],
    );
  }
  assert.ok(!pairs.some(({ id }) => id === "pi/acme/limited@north"));
  assert.ok(
    pairs.every(({ routes }) =>
      routes.every((route) => !route.deploymentIds.includes("single")),
    ),
  );
});

test("the paid planner collects every client API Connect can select", () => {
  const headless = CONNECT_AGENTS.filter((id) => id !== "cursor");
  assert.deepEqual(Object.keys(CODING_AGENTS).sort(), [...headless].sort());
  for (const id of headless) {
    const { protocols, routerProtocols = [] } = CODING_AGENTS[id]!;
    assert.deepEqual(
      [...protocols, ...routerProtocols],
      codingAgentApis(id).map((api) =>
        api === "chat" ? "chat-completions" : api,
      ),
      id,
    );
  }
});

test("parallel Groups for one model and API reach every eligible host in either order", () => {
  const groups = ["a", "b"].map((id) => ({
    ...group("acme/rocket", MESSAGES, [id]),
    groupId: id,
  }));
  const plan = (order: typeof groups) =>
    selectPairs(
      codingAgentPairs(
        catalogue(order, [
          ["a", "north", 16000],
          ["b", "south", 32000],
        ]),
      ),
      "claude-code/*",
    ).map(({ id, routes: [route] }) => [
      id,
      route!.groupId,
      route!.deploymentIds,
      route!.contextWindow,
    ]);
  const expected = [
    ["claude-code/acme/rocket@north", "a", ["a"], 16000],
    ["claude-code/acme/rocket@south", "b", ["b"], 32000],
  ];
  assert.deepEqual(plan(groups), expected);
  assert.deepEqual(plan([...groups].reverse()), expected);
});

test("router isolation keeps just the selected hosts and their limits without expanding other selections", () => {
  const groups = [
    group("acme/rocket", CHAT, ["a", "b"]),
    group("acme/rocket", RESPONSES, ["c"]),
    group("acme/rocket", MESSAGES, ["d"]),
  ];
  const inventory = catalogue(groups, [
    ["a", "north", 32_000],
    ["b", "south", 256_000],
    ["c", "east", 128_000],
    ["d", "west", 512_000],
  ]);
  const routers = {
    routers: [
      {
        publicModelId: "aa/fixture",
        row: { enabled: true, models: [{ deploymentGroups: groups }] },
      },
    ],
  };
  const ordinary = codingAgentPairs(inventory, routers);
  const every = codingAgentPairs(inventory, routers, { isolatedRouters: true });
  for (const selector of ["*", "cline/*@south", "*/aa/fixture", "cline/aa/*"]) {
    assert.deepEqual(
      selectPairs(every, selector),
      selectPairs(ordinary, selector),
    );
  }
  assert.deepEqual(
    selectPairs(
      every,
      "cline/aa/*@east kimi-code/aa/fixture@south copilot/aa/*@west",
    ).map(({ id, routes }) => [
      id,
      ...routes.map((route) => [
        route.protocol,
        route.deploymentIds,
        route.contextWindow,
      ]),
    ]),
    [
      ["copilot/aa/fixture@west", ["messages", ["d"], 512_000]],
      ["kimi-code/aa/fixture@south", ["chat-completions", ["b"], 256_000]],
      ["cline/aa/fixture@east", ["responses", ["c"], 128_000]],
    ],
  );
  assert.throws(
    () => selectPairs(every, "codex/aa/*@south"),
    /no coding-agent pair/u,
  );
  assert.throws(
    () => selectPairs(ordinary, "copilot/aa/*@west"),
    /no coding-agent pair/u,
  );
  const mixed = selectPairs(every, "cline/aa/fixture")[0]!;
  assert.deepEqual(
    mixed.routes.map((route) => route.contextWindow),
    [32_000, 128_000],
  );
});

test("an unpriced pair still reserves a positive share of the budget", () => {
  const estimate = pairCost({ ...twoHosts, modelMetadata: { endpoints: [] } });
  assert.ok(estimate(codingAgentPairs(twoHosts)[0]!) > 0);
});

function searchPrices(
  north: string | number | undefined,
  south: string | number,
) {
  const deployments = twoHosts.compiled.deployments.map((host) => ({
    ...host,
    operations: host.operations.map((op) =>
      host.deploymentId === "a"
        ? {
            ...op,
            effectiveBehaviorBindings: [
              ...op.effectiveBehaviorBindings,
              {
                behaviorContractId:
                  "behavior.openai.responses.cached-web-search.v1",
              },
            ],
          }
        : {
            ...op,
            fidelityAdmission: {
              degradationDecisions: [
                ["translate-cached-web-search", RESPONSES],
              ],
            },
          },
    ),
  }));
  return {
    compiled: { ...twoHosts.compiled, deployments },
    modelMetadata: {
      endpoints: [
        {
          endpointId: "a-endpoint",
          prices: {
            input: "1",
            output: "10",
            ...(north === undefined
              ? {}
              : { toolCalls: { web_search: north } }),
          },
        },
        {
          endpointId: "b-endpoint",
          prices: { input: "1", output: "5", toolCalls: { web_search: south } },
        },
      ],
    },
  };
}

test("only a search proof plans one unit using the highest combined deployment estimate", () => {
  const catalogue = searchPrices(0.001, "0.02");
  const pairs = codingAgentPairs(catalogue, undefined, { mixedModels: true });
  const mixed = selectPairs(pairs, "codex/acme/rocket@all-providers")[0]!;
  for (const mode of ["uuid", "smoke"] as const) {
    assert.deepEqual(pairCost(catalogue, mode).details(mixed), {
      estimateUsd: 0.04,
      unknownSearchFee: false,
    });
  }
  const cost = pairCost(catalogue, "search");
  assert.deepEqual(selectPairs(pairs, "codex/*").map(cost), [
    0.04 + 0.001,
    0.035 + 0.02,
  ]);
  assert.deepEqual(cost.details(mixed), {
    estimateUsd: 0.035 + 0.02,
    searchFeeUsd: 0.02,
    unknownSearchFee: false,
  });
});

test("an unknown fallback search rate remains visible when another host has a price", () => {
  const pairs = codingAgentPairs(twoHosts, undefined, { mixedModels: true });
  const mixed = selectPairs(pairs, "codex/acme/rocket@all-providers")[0]!;
  for (const rate of [undefined, " ", "invalid", -1, Infinity]) {
    const cost = pairCost(searchPrices(rate, "0.02"), "search");
    assert.deepEqual(cost.details(mixed), {
      estimateUsd: 0.035 + 0.02,
      searchFeeUsd: 0.02,
      unknownSearchFee: true,
    });
  }
  const zero = pairCost(searchPrices("0", 0), "search");
  assert.deepEqual(zero.details(mixed), {
    estimateUsd: 0.04,
    searchFeeUsd: 0,
    unknownSearchFee: false,
  });
  const noSearch = pairCost(
    { ...searchPrices(undefined, 0), ...twoHosts },
    "search",
  );
  assert.deepEqual(noSearch.details(mixed), {
    estimateUsd: 0.04,
    unknownSearchFee: false,
  });
});

test("a hosted fee adds to the positive shard reserve on a zero-token-price host", () => {
  const catalogue = searchPrices("0.014", 0);
  const [pair] = selectPairs(codingAgentPairs(catalogue), "codex/*@north");
  const north = catalogue.modelMetadata.endpoints[0]!.prices;
  north.input = north.output = "0";
  const reserve = pairCost(catalogue, "uuid")(pair!);
  assert.ok(reserve > 0);
  assert.deepEqual(pairCost(catalogue, "search").details(pair!), {
    estimateUsd: reserve + 0.014,
    searchFeeUsd: 0.014,
    unknownSearchFee: false,
  });
});
