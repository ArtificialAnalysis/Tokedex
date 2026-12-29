import assert from "node:assert/strict";
import { test } from "vitest";

import {
  catalogueSlugs,
  ASTRA_SLUG,
  GEMINI_WITNESS_SLUGS,
} from "../matrix/cells.ts";
import { ROUTER_SLUGS } from "../matrix/router-coverage.ts";
import {
  compiledProviderScopes,
  credentialHostAddresses,
  installedRouterAvailability,
  fidelityProbeModel,
  PUBLIC_PROTOCOLS,
  runPreflight,
} from "../run/preflight.ts";
import { compiledAddress } from "../run/target.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import {
  CLIENT_DIALECT_IDS_BY_PROTOCOL,
  slugBindings,
  type CompiledAuthorityDocument,
} from "../targets/slug-bindings.ts";
import { fixtureValue } from "./fixture-values.ts";
import {
  AUTHORITY,
  BINDINGS,
  KEY,
  COMPILED_TARGET,
  listedHostDirectAddresses,
  nodeDiscoveryRows,
  codexDiscoveryRows,
  sealedGroupWindow,
  stubGateway,
} from "./preflight-compiled-fixtures.ts";
import type { RouterCapabilities } from "../run/target.ts";
// The same authority before any matrix slug was sealed, as a ModelGroup or a
// Group: both the explicitly selected routes and host direct ids.
const MATRIX_SLUG_SET = new Set(await catalogueSlugs());
const SEALED_CONTROL = "aa/aaa-sealed-fixture";
const { modelGroups: _sealedModelGroups, ...WITHOUT_MODEL_GROUPS } = AUTHORITY;
const UNSEALED = {
  ...WITHOUT_MODEL_GROUPS,
  deploymentGroups: WITHOUT_MODEL_GROUPS.deploymentGroups.filter(
    (group) => !MATRIX_SLUG_SET.has(group.publicModelId),
  ),
};

test("compiled provider scopes union every enabled candidate across dialects and deduplicate providers", () => {
  const group = (clientDialectId: string, deploymentIds: string[]) => ({
    groupId: `mixed-${clientDialectId}`,
    enabled: true,
    discovery: { listed: true },
    publicModelId: "aa/mixed",
    clientDialectId,
    deploymentIds,
    operations: [
      {
        operationId: "chat.completions",
        providerDialectId: clientDialectId,
        effectiveBehaviorBindings: [],
      },
    ],
  });
  const authority: CompiledAuthorityDocument = {
    deploymentGroups: [
      group(CLIENT_DIALECT_IDS_BY_PROTOCOL["chat-completions"], [
        "a",
        "b",
        "disabled",
      ]),
      group(CLIENT_DIALECT_IDS_BY_PROTOCOL.messages, ["c"]),
    ],
    deployments: [
      {
        deploymentId: "a",
        enabled: true,
        providerId: "openai",
        upstreamModelId: "a",
        operations: [
          {
            operationId: "chat.completions",
            providerDialectId:
              CLIENT_DIALECT_IDS_BY_PROTOCOL["chat-completions"],
            effectiveBehaviorBindings: [],
          },
        ],
      },
      {
        deploymentId: "b",
        enabled: true,
        providerId: "google",
        upstreamModelId: "b",
        operations: [
          {
            operationId: "chat.completions",
            providerDialectId:
              CLIENT_DIALECT_IDS_BY_PROTOCOL["chat-completions"],
            effectiveBehaviorBindings: [],
          },
        ],
      },
      {
        deploymentId: "c",
        enabled: true,
        providerId: "openai",
        upstreamModelId: "c",
        operations: [
          {
            operationId: "chat.completions",
            providerDialectId: CLIENT_DIALECT_IDS_BY_PROTOCOL.messages,
            effectiveBehaviorBindings: [],
          },
        ],
      },
      {
        deploymentId: "disabled",
        enabled: false,
        providerId: "anthropic",
        upstreamModelId: "d",
        operations: [
          {
            operationId: "chat.completions",
            providerDialectId:
              CLIENT_DIALECT_IDS_BY_PROTOCOL["chat-completions"],
            effectiveBehaviorBindings: [],
          },
        ],
      },
    ],
  };
  const scopes = compiledProviderScopes(
    authority,
    slugBindings("compiled-authority", ["aa/mixed", "aa/unbound"], authority),
  );
  assert.deepEqual(scopes.get("aa/mixed"), ["google", "openai"]);
  assert.equal(scopes.has("aa/unbound"), false);
});

test("unsupported discovery profiles are refused before any HTTP probe", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("unexpected probe");
  };
  try {
    for (const discovery of ["self-host", "unknown-profile"]) {
      await assert.rejects(
        runPreflight({
          apiKey: KEY,
          target: {
            baseUrl: "http://127.0.0.1:9",
            kind: "router",
            protocol: "router",
            source: "configured",
            label: "invalid-discovery",
            loopback: true,
            gatewayVariant: "gateway",
            capabilities: {
              ...TARGET_CAPABILITIES.gateway,
              discovery,
            } as unknown as RouterCapabilities,
          },
        }),
        /unsupported router discovery/u,
      );
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("router preflight refuses incomplete owner facts instead of discovering them by identity", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("unexpected probe");
  };
  try {
    const cases = [
      { discovery: undefined },
      { modelsAuth: undefined },
      { modelsAuth: "unknown" },
      { discovery: "managed", capabilitiesAuth: undefined },
      { discovery: "managed", capabilitiesAuth: "unknown" },
    ];
    for (const omitted of cases) {
      await assert.rejects(
        runPreflight({
          apiKey: KEY,
          target: {
            ...COMPILED_TARGET,
            capabilities: {
              ...COMPILED_TARGET.capabilities,
              ...omitted,
            } as unknown as RouterCapabilities,
          },
        }),
        /unsupported router discovery|requires explicit .*authentication/u,
      );
    }
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/**
 * The enabled deployments a public id reaches on one dialect, read from the
 * authority: its own listed Group's, else its listed ModelGroup's declared
 * candidates'.
 */
function declaredDeployments(model: string, dialect: string | undefined) {
  const listed = (group: {
    enabled: boolean;
    discovery?: { listed?: boolean };
  }) => group.enabled && group.discovery?.listed === true;
  const own = AUTHORITY.deploymentGroups.find(
    (group) =>
      listed(group) &&
      group.publicModelId === model &&
      group.clientDialectId === dialect,
  );
  const groups =
    own !== undefined
      ? [own]
      : (AUTHORITY.modelGroups
          ?.find((group) => listed(group) && group.publicModelId === model)
          ?.clientDialects.find(
            (candidate) => candidate.clientDialectId === dialect,
          )
          ?.candidates.map(({ groupId }) =>
            fixtureValue(
              AUTHORITY.deploymentGroups.find(
                (group) => group.groupId === groupId,
              ),
            ),
          ) ?? []);
  return groups.flatMap((group) =>
    group.deploymentIds
      .map((id) =>
        fixtureValue(
          AUTHORITY.deployments.find(
            (deployment) => deployment.deploymentId === id,
          ),
        ),
      )
      .filter((deployment) => deployment.enabled),
  );
}

test("the compiled profile follows compiled discovery, never the legacy catalogue", async () => {
  const originalFetch = globalThis.fetch;
  const probedModels: unknown[] = [];
  const requested: string[] = [];
  // Gemini is missing from the Messages dialect.
  const data = nodeDiscoveryRows().filter(
    (row) =>
      !(
        row.id === "google/gemini-3.8-flash" &&
        row.client_dialect_id === "anthropic.messages"
      ),
  );
  globalThis.fetch = stubGateway(data, probedModels, requested);
  try {
    const result = await runPreflight({
      apiKey: KEY,
      authority: AUTHORITY,
      bindings: BINDINGS,
      target: COMPILED_TARGET,
    });
    const names = result.checks.map((check) => check.name);
    assert.ok(!names.includes("catalogue capabilities"));
    assert.ok(!names.includes("model discovery"));
    assert.ok(!requested.includes("/v1/router/capabilities"));
    // Every envelope probe, and the sealed-id fidelity probe, addresses the
    // first bound slug, Haiku; the other fidelity probe
    // addresses an id no legacy lane can take.
    assert.deepEqual(
      new Set(probedModels),
      new Set([
        "anthropic/claude-haiku-5.5",
        fidelityProbeModel(AUTHORITY, new Set(await catalogueSlugs())),
      ]),
    );
    const discovery = result.checks.find(
      (check) => check.name === "compiled model discovery",
    );
    assert.equal(discovery?.ok, false);
    assert.match(
      discovery?.error ?? "",
      /gemini-3\.8-flash.* is not discoverable on anthropic\.messages/u,
    );
    // Its Codex row is missing too, so its sealed window goes unadvertised.
    const compaction = result.checks.find(
      (check) => check.name === "compiled compaction discovery",
    );
    assert.equal(compaction?.ok, false);
    assert.match(
      compaction?.error ?? "",
      /gemini-3\.8-flash on anthropic\.messages has no Codex discovery row/u,
    );
    assert.deepEqual(
      result.errors.filter(
        (error) =>
          !error.startsWith("compiled model") &&
          !error.startsWith("compiled compaction discovery"),
      ),
      [],
    );
    const available = [...(result.availableAddresses ?? [])].sort();
    const allDialects = [
      "anthropic/claude-haiku-5.5",
      ...GEMINI_WITNESS_SLUGS,
      ASTRA_SLUG,
      "openai/gpt-6-luna",
      "x-ai/grok-4.7",
      ...ROUTER_SLUGS,
    ].flatMap((slug) =>
      Object.keys(CLIENT_DIALECT_IDS_BY_PROTOCOL).map((protocol) =>
        compiledAddress(slug, protocol),
      ),
    );
    const expected = new Set([
      ...allDialects,
      ...listedHostDirectAddresses(AUTHORITY),
      compiledAddress("google/gemini-3.8-flash", "chat-completions"),
      compiledAddress("google/gemini-3.8-flash", "responses"),
    ]);
    assert.deepEqual(available, [...expected].sort());
    // Each sealed id reports the window its Codex row advertises on the last
    // public protocol it is listed on, as sealedGroupWindow states it from the
    // authority; and its scope is the providers its declared Groups reach.
    const sealedSlugs = [...BINDINGS.values()]
      .filter((binding) => binding.kind === "sealed")
      .map((binding) => binding.slug);
    const expectedWindows = new Map<string, number>();
    const expectedScopes = new Map<string, string[]>();
    for (const slug of sealedSlugs) {
      const providers = new Set<string>();
      for (const { id } of PUBLIC_PROTOCOLS) {
        const dialect = CLIENT_DIALECT_IDS_BY_PROTOCOL[id];
        for (const deployment of declaredDeployments(slug, dialect)) {
          providers.add(deployment.providerId);
        }
        if (
          !data.some(
            (row) => row.id === slug && row.client_dialect_id === dialect,
          )
        )
          continue;
        const window = sealedGroupWindow(slug, dialect);
        if (window !== undefined) expectedWindows.set(slug, window);
      }
      expectedScopes.set(slug, [...providers].sort());
    }
    assert.ok(expectedWindows.size > 0);
    assert.deepEqual(
      [...result.contextWindows.entries()].sort(),
      [...expectedWindows.entries()].sort(),
    );
    assert.deepEqual(
      [...result.providerScopes.entries()].sort(),
      [...expectedScopes.entries()].sort(),
    );
    assert.ok(
      [...expectedScopes.values()].some((providers) => providers.length > 1),
    );

    // An unreviewed row fails compiled discovery outright.
    globalThis.fetch = stubGateway(
      [
        ...nodeDiscoveryRows(),
        {
          id: "unreviewed-model",
          object: "model",
          client_dialect_id: "openai.responses",
        },
      ],
      [],
      [],
    );
    const rejected = await runPreflight({
      apiKey: KEY,
      authority: AUTHORITY,
      bindings: BINDINGS,
      target: COMPILED_TARGET,
    });
    assert.match(
      rejected.checks.find((check) => check.name === "compiled model discovery")
        ?.error ?? "",
      /unreviewed compiled discovery/u,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/** A gateway that refuses a fidelity policy that is not one. */
function applyingFidelityPolicy(
  gateway: ReturnType<typeof stubGateway>,
  policies: (string | null)[],
) {
  return async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const policy = new Headers(init.headers).get("x-tokedex-fidelity-policy");
    if (init.method === "POST") policies.push(policy);
    if (
      init.method === "POST" &&
      policy !== null &&
      !["strict", "best_effort"].includes(policy.trim())
    ) {
      return Response.json(
        {
          error: {
            code: "invalid_request",
            message: "x-tokedex-fidelity-policy must be strict or best_effort",
            type: "invalid_request_error",
          },
        },
        { status: 400 },
      );
    }
    return gateway(input, init);
  };
}

test("the compiled profile records whether the gateway applies the caller's fidelity policy", async () => {
  const originalFetch = globalThis.fetch;
  try {
    // A gateway that ignores the header refuses the probe's body instead.
    globalThis.fetch = stubGateway(nodeDiscoveryRows(), [], []);
    const ignoring = await runPreflight({
      apiKey: KEY,
      authority: AUTHORITY,
      bindings: BINDINGS,
      target: COMPILED_TARGET,
    });
    assert.equal(ignoring.fidelityHeader, "ignored");
    assert.equal(
      (ignoring.raw.fidelity_header_probe as { status: number }).status,
      400,
    );
    // Recorded, not failed: the run goes ahead and its stamp says why it
    // cannot be green.
    assert.deepEqual(
      ignoring.errors.filter((error) => /fidelity/iu.test(error)),
      [],
    );

    const policies: (string | null)[] = [];
    globalThis.fetch = applyingFidelityPolicy(
      stubGateway(nodeDiscoveryRows(), [], []),
      policies,
    );
    const applying = await runPreflight({
      apiKey: KEY,
      authority: AUTHORITY,
      bindings: BINDINGS,
      target: COMPILED_TARGET,
    });
    assert.equal(applying.fidelityHeader, "honoured");
    assert.ok(policies.includes("integration-invalid"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a sealed ModelGroup must advertise its reviewed window, ceiling included", async () => {
  const dialect = CLIENT_DIALECT_IDS_BY_PROTOCOL["chat-completions"];
  const ceiling = 128_000;
  const membersWindow = 256_000;
  const member = fixtureValue(
    UNSEALED.deploymentGroups.find(
      (group) => group.enabled && group.clientDialectId === dialect,
    ),
  );
  const authority: CompiledAuthorityDocument = {
    deploymentGroups: [member],
    deployments: UNSEALED.deployments
      .filter((deployment) =>
        member.deploymentIds.includes(deployment.deploymentId),
      )
      .map((deployment) => ({
        ...deployment,
        limits: { ...deployment.limits, contextWindowTokens: membersWindow },
      })),
    modelGroups: [
      {
        modelGroupId: "window-fixture",
        publicModelId: SEALED_CONTROL,
        enabled: true,
        discovery: { listed: true },
        modelGroupStrategy: { modelGroupStrategyId: "fixture-strategy" },
        maxRequestNativeAttempts: 1,
        clientDialects: [
          {
            clientDialectId: dialect,
            contextWindowTokens: ceiling,
            candidates: [{ modelId: "fixture-model", groupId: member.groupId }],
          },
        ],
      },
    ],
  };
  const data = nodeDiscoveryRows(authority);
  const bindings = slugBindings(
    "compiled-authority",
    [SEALED_CONTROL],
    authority,
  );
  const run = async (models: Record<string, unknown>[]) => {
    const originalFetch = globalThis.fetch;
    const gateway = stubGateway(data, [], []);
    globalThis.fetch = async (input, init) =>
      new URL(String(input)).pathname === "/v1/models"
        ? Response.json({ data, models, object: "list" })
        : gateway(input, init);
    try {
      return await runPreflight({
        apiKey: KEY,
        authority,
        bindings,
        target: COMPILED_TARGET,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  };
  const compaction = (result: Awaited<ReturnType<typeof run>>) =>
    result.checks.find(
      (entry) => entry.name === "compiled compaction discovery",
    );
  const sealed = await run(codexDiscoveryRows(data, authority));
  assert.equal(compaction(sealed)?.ok, true, compaction(sealed)?.error);
  assert.equal(sealed.contextWindows.get(SEALED_CONTROL), ceiling);
  // A gateway advertising the members' own window has dropped the ceiling.
  const uncapped = await run(
    codexDiscoveryRows(data, authority).map((row) =>
      row.slug === SEALED_CONTROL
        ? {
            ...row,
            auto_compact_token_limit: Math.floor((membersWindow * 55) / 100),
            context_window: membersWindow,
            max_context_window: membersWindow,
          }
        : row,
    ),
  );
  assert.match(
    compaction(uncapped)?.error ?? "",
    new RegExp(
      `${SEALED_CONTROL} on .* advertises window ${membersWindow}, sealed ${ceiling}`,
      "u",
    ),
  );
});

// The independently reviewed addresses served with only CoreWeave configured.
const COREWEAVE_ADDRESSES = [
  ...[
    "aa/cheapest",
    "aa/cheapest-30-intelligence",
    "aa/fastest",
    "aa/fastest-under-1-dollars-per-task",
    "aa/most-intelligent",
    "aa/most-intelligent-under-1-dollars-per-task",
    "aa/most-intelligent-under-5-dollars-per-task",
  ].flatMap((model) =>
    ["anthropic.messages", "openai.chat-completions", "openai.responses"].map(
      (dialect) => [model, dialect],
    ),
  ),
  ...[
    "deepseek/deepseek-v4-flash-0731",
    "deepseek/deepseek-v4.1-flash-1017",
    "deepseek/deepseek-v4.1-flash-1214",
    "ibm-granite/granite-4.2-8b",
    "nvidia/nemotron-3.5-lightning",
    "nvidia/nemotron-3.5-super-vl",
    "qwen/qwen3.6-35b-a3b",
    "google/gemma-4-26b-a4b-it",
    "google/gemma-4-31b-it",
    "meta-llama/llama-3.3-70b-instruct",
    "moonshotai/kimi-k2.7-code",
    "openai/gpt-oss-120b",
    "qwen/qwen3.8-27b",
    "qwen/qwen4-35b-a3b",
    "z-ai/glm-5.3-flash",
  ].flatMap((model) =>
    ["anthropic.messages", "openai.chat-completions", "openai.responses"].map(
      (dialect) => [model, dialect],
    ),
  ),
].sort(([a, ad], [b, bd]) => (`${a}\0${ad}` < `${b}\0${bd}` ? -1 : 1));

test("a named-host run owes discovery only for models whose Group has a member on a named host; an unnamed run owes every bound model", async () => {
  const originalFetch = globalThis.fetch;
  assert.deepEqual(
    [
      ...credentialHostAddresses(
        AUTHORITY,
        ["coreweave"],
        installedRouterAvailability(["coreweave"]),
      ),
    ].sort(),
    COREWEAVE_ADDRESSES.map(([model, dialect]) => `${model}\0${dialect}`),
  );
  const data = nodeDiscoveryRows().filter((row) =>
    COREWEAVE_ADDRESSES.some(
      ([model, dialect]) =>
        row.id === model && row.client_dialect_id === dialect,
    ),
  );
  assert.equal(data.length, COREWEAVE_ADDRESSES.length);
  const discovery = async (
    rows: Record<string, unknown>[],
    credentialHosts?: readonly string[],
  ) => {
    globalThis.fetch = stubGateway(rows, [], []);
    try {
      const result = await runPreflight({
        apiKey: KEY,
        authority: AUTHORITY,
        bindings: BINDINGS,
        target: COMPILED_TARGET,
        ...(credentialHosts === undefined ? {} : { credentialHosts }),
      });
      return ["compiled model discovery", "compiled compaction discovery"].map(
        (name) => result.checks.find((check) => check.name === name)?.ok,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  };
  assert.deepEqual(await discovery(data, ["coreweave"]), [true, true]);
  // Without named hosts the full check still owes every bound model.
  assert.deepEqual(await discovery(data), [false, false]);
  // The GLM Flash Group's CoreWeave member is owed: dropping its row fails.
  assert.deepEqual(
    (
      await discovery(
        data.filter((row) => row.id !== "z-ai/glm-5.3-flash"),
        ["coreweave"],
      )
    )[0],
    false,
  );
});

test("an only-credential host whose members are ineligible on one dialect doesn't make that dialect owe the router", () => {
  const deployment = (
    deploymentId: string,
    operationId: string,
    providerDialectId: string,
  ) => ({
    deploymentId,
    enabled: true,
    providerId: "fixture-host",
    upstreamModelId: "fixture/model",
    operations: [
      { operationId, providerDialectId, effectiveBehaviorBindings: [] },
    ],
  });
  const group = (
    groupId: string,
    clientDialectId: string,
    deploymentId: string,
    operationId: string,
  ) => ({
    groupId,
    enabled: true,
    discovery: { listed: true },
    publicModelId: "fixture/model",
    clientDialectId,
    deploymentIds: [deploymentId],
    operations: [
      {
        operationId,
        providerDialectId: clientDialectId,
        effectiveBehaviorBindings: [],
      },
    ],
  });
  const authority = {
    deployments: [
      deployment(
        "fixture-chat-member",
        "chat.completions",
        "openai.chat-completions",
      ),
      deployment("fixture-messages-member", "messages", "anthropic.messages"),
    ],
    deploymentGroups: [
      group(
        "fixture-chat",
        "openai.chat-completions",
        "fixture-chat-member",
        "chat.completions",
      ),
      group(
        "fixture-messages",
        "anthropic.messages",
        "fixture-messages-member",
        "messages",
      ),
    ],
    modelGroups: [
      {
        modelGroupId: "fixture-router",
        enabled: true,
        discovery: { listed: true },
        publicModelId: "fixture/router",
        modelGroupStrategy: { modelGroupStrategyId: "fixture-strategy" },
        maxRequestNativeAttempts: 1,
        clientDialects: [
          {
            clientDialectId: "openai.chat-completions",
            candidates: [{ modelId: "fixture-model", groupId: "fixture-chat" }],
          },
          {
            clientDialectId: "anthropic.messages",
            candidates: [
              { modelId: "fixture-model", groupId: "fixture-messages" },
            ],
          },
        ],
      },
    ],
  };
  const owed = (availability?: ReadonlyMap<string, boolean>) =>
    [
      ...credentialHostAddresses(authority, ["fixture-host"], availability),
    ].sort();
  const groups = [
    "fixture/model\0anthropic.messages",
    "fixture/model\0openai.chat-completions",
  ];
  // A router without an installed ranking retains its catalogue membership.
  assert.deepEqual(
    owed(),
    [
      ...groups,
      "fixture/router\0anthropic.messages",
      "fixture/router\0openai.chat-completions",
    ].sort(),
  );
  // On Chat the installed strategy ranks no ready member. The direct Group is still owed.
  assert.deepEqual(
    owed(
      new Map([
        ["fixture-router\0openai.chat-completions", false],
        ["fixture-router\0anthropic.messages", true],
      ]),
    ),
    [...groups, "fixture/router\0anthropic.messages"].sort(),
  );
});
