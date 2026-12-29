import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { createServer } from "node:http";
import { openAiCompatibleHost } from "@tokedex/openai-compatible";
import {
  decodeRequest,
  decodeChatSdkRequest,
  encodeResponse,
  encodeChatSdkResponse,
} from "@tokedex/codecs/openai-chat";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import {
  reasoningToolExpectation,
  reasoningToolTurn,
} from "../scenarios/reasoning-tool.ts";
import { cellFixtureKeys } from "../mock/scope.ts";
import { buildMatrix, buildReasoningToolCells } from "../matrix/cells.ts";
import { startMockProxy } from "../mock/server.ts";
import {
  compiledRoute,
  reasoningToolObservationPolicy,
  reasoningToolPolicy,
  reasoningToolSelection,
  reasoningToolChoice,
  reasoningToolRoute,
  type CompiledAuthorityDocument,
} from "../targets/compiled-route.ts";
import {
  CHAT_REASONING_OUTPUT,
  sealArtifact,
  validateCompiledProviderConfiguration,
} from "@tokedex/provider-configuration";
import { withReasoningEffort } from "../scenarios/bodies.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import { createEngine } from "@tokedex/engine";
import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import {
  buildDirectAdapterRegistry,
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
  buildModelGroupStrategyRegistry,
  buildBehaviorRegistry,
} from "../../../packages/provider-runtime-assets/src/trusted-registries.ts";
import { reasoningInventory } from "./reasoning-inventory.fixtures.ts";

const assistant = {
  role: "assistant",
  content: null,
  reasoning_content: "I must use the requested tool.",
  tool_calls: [
    {
      id: "call_synthetic",
      type: "function",
      function: {
        name: "bash",
        arguments: JSON.stringify({ command: `printf ${TOOL_MARKER}` }),
      },
    },
  ],
};

test("reviewed native Chat observations remove only two tool cells and request witnessed effort on both turns", async () => {
  const matrix = await buildMatrix();
  const cells = matrix.filter(
    (cell) =>
      cell.client === "curl" &&
      cell.scenario === "agent-tool-turn" &&
      cell.protocol === "chat-completions",
  );
  assert.deepEqual(
    cells.map((cell) => cell.id).sort(),
    engineAdmittedReasoningCells(readCatalogue()).sort(),
  );
  assert.deepEqual(
    cells
      .filter((cell) => cell.reasoningToolEffort !== undefined)
      .toSorted((a, b) => a.slug.localeCompare(b.slug))
      .map((cell) => [cell.slug, cell.reasoningToolEffort]),
    // Each slug has a reviewed two-turn witness at this effort in both fidelities.
    [
      ["deepseek/deepseek-v4.1-flash", "max"],
      ["deepseek/deepseek-v4.1-flash", "max"],
      ["qwen/qwen3.8-2.4t-a95b", "medium"],
      ["qwen/qwen3.8-2.4t-a95b", "medium"],
      ["xiaomi/mimo-v2.6-flash", "max"],
      ["xiaomi/mimo-v2.6-flash", "max"],
    ],
  );
  assert.deepEqual(
    cells
      .filter((cell) => reasoningToolExpectation(cell).allowAbsentReasoning)
      .map((cell) => cell.slug),
    [
      "rekaai/reka-flash-3",
      "rekaai/reka-flash-3",
      "stepfun/step-5",
      "stepfun/step-5",
    ],
  );
  for (const cell of cells) {
    const requests: Record<string, unknown>[] = [];
    await reasoningToolTurn(cell.slug, async (body) => {
      requests.push(withReasoningEffort(cell, body, undefined));
      return {
        choices: [
          {
            message:
              requests.length === 1
                ? assistant
                : { role: "assistant", content: TOOL_MARKER },
          },
        ],
      };
    });
    assert.deepEqual(
      requests.map((body) => body.reasoning_effort),
      cell.reasoningToolEffort === undefined
        ? [undefined, undefined]
        : [cell.reasoningToolEffort, cell.reasoningToolEffort],
    );
  }
});

test("a reasoning tool turn avoids forcing the call only when every member would disable reasoning", async () => {
  const { authority, group } = observedToolAuthority();
  const route = () =>
    compiledRoute(authority, group.publicModelId, "chat-completions")!;
  for (const member of authority.deployments) {
    assert.equal(reasoningToolChoice(route()), "required");
    const op = member.operations.find(
      (o) => o.operationId === singleWireOperation(group).operationId,
    )!;
    op.fidelityAdmission = {
      degradationDecisions: [
        { degradationId: "pin-reasoning-effort-none-with-forced-tool-choice" },
      ],
    };
  }
  assert.equal(reasoningToolChoice(route()), "auto");
  const cell = buildReasoningToolCells(authority, [group.publicModelId])[0]!;
  const choices: unknown[] = [];
  const result = await reasoningToolTurn(
    cell.slug,
    async (body) => {
      choices.push(body.tool_choice);
      return {
        choices: [
          {
            message:
              choices.length === 1
                ? assistant
                : { role: "assistant", content: TOOL_MARKER },
          },
        ],
      };
    },
    reasoningToolExpectation(cell),
  );
  assert.deepEqual(choices, ["auto", "none"]);
  assert.equal(result.reasoning_replayed, true);
});

/** Inventory uses ordinary engine admission, not the matrix's control selector. */
function engineAdmittedReasoningCells(
  source: ReturnType<typeof readCatalogue>,
) {
  const engine = syntheticEngine(source, async () => {
    throw new Error("inventory admission must not dispatch");
  });
  const authority = source.compiled as CompiledAuthorityDocument;
  return engine.listed().flatMap(({ group }) => {
    if (
      group.clientDialectId !== "openai.chat-completions" ||
      group.addressable === false
    )
      return [];
    const slug = group.publicModelId;
    const raw = compiledRoute(authority, slug, "chat-completions")!;
    const address = {
      tenantId: source.compiled.tenantId,
      publicModelId: slug,
      clientDialectId: group.clientDialectId,
    };
    return (["strict", "best_effort"] as const).flatMap((fidelity) => {
      const admits = (
        tool_choice: "required" | "none" | "auto",
        effort?: string,
      ) =>
        engine.admittingDeploymentIds(address, {
          ...reasoningAdmissionRequest(slug, tool_choice, effort),
          fidelity,
        });
      const choice = group.deploymentIds.every((id) =>
        source.compiled.deployments
          .find((d) => d.deploymentId === id)
          ?.operations.some((op) =>
            op.fidelityAdmission.degradationDecisions.some(
              (decision) =>
                decision.degradationId ===
                "pin-reasoning-effort-none-with-forced-tool-choice",
            ),
          ),
      )
        ? "auto"
        : "required";
      const select = (effort?: string) => ({
        ...raw,
        deployments: raw.deployments.filter((member) =>
          admits(choice, effort).includes(member.deploymentId),
        ),
      });
      const initial = select();
      if (initial.deployments.length === 0) return [];
      const policy = reasoningToolObservationPolicy(initial);
      if (policy.excluded) return [];
      const selected = select(policy.effort);
      assert.deepEqual(
        reasoningToolPolicy(authority, selected, fidelity),
        policy,
      );
      const continuation = admits("none", policy.effort);
      return nativeReasoningMembers(selected) &&
        selected.deployments.every((member) =>
          continuation.includes(member.deploymentId),
        )
        ? [`agent-tool-turn::curl::chat-completions::${slug}::${fidelity}`]
        : [];
    });
  });
}

function reasoningAdmissionRequest(
  model: string,
  tool_choice: "required" | "none" | "auto",
  effort?: string,
) {
  return decodeChatSdkRequest(
    decodeRequest({
      model,
      messages: [{ role: "user", content: "Use the requested tool." }],
      tools: [
        {
          type: "function",
          function: {
            name: "bash",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
      tool_choice,
      ...(effort === undefined ? {} : { reasoning_effort: effort }),
    }).request,
  );
}

function nativeReasoningMembers(
  route: NonNullable<ReturnType<typeof compiledRoute>>,
) {
  return (
    route.deployments.length > 0 &&
    route.deployments.every(
      (member) =>
        member.providerDialectId === "openai.chat-completions" &&
        openAiCompatibleHost(member.providerId)?.reasoningReplayField !==
          undefined &&
        member.variants?.some((variant) => variant.reasoning === "enabled") &&
        member.capabilities.includes("tools.function-roundtrip"),
    )
  );
}

function observedToolAuthority() {
  const source = readCatalogue(TEST_CATALOGUE_PATH)
    .compiled as CompiledAuthorityDocument;
  const shared = source.deploymentGroups.find(
    (group) => group.groupId === "fixture-multi-host-chat",
  )!;
  const authority = structuredClone(source);
  authority.deploymentGroups = [structuredClone(shared)];
  authority.deploymentGroups[0]!.publicModelId = "synthetic/observed";
  authority.modelGroups = [];
  authority.deployments = authority.deployments.filter((deployment) =>
    shared.deploymentIds.includes(deployment.deploymentId),
  );
  const group = authority.deploymentGroups[0]!;
  // The cases name a member by its index, in the Group and in the deployments
  // alike, so the Group walks its members in the deployments' order.
  group.deploymentIds = authority.deployments.map(
    (deployment) => deployment.deploymentId,
  );
  const control = source.behaviorContractDefinitions!.find(
    (definition) => definition.capabilityId === "tools.required-choice",
  )!;
  const required = source.deployments
    .flatMap((deployment) => deployment.operations ?? [])
    .flatMap((operation) => operation.effectiveBehaviorBindings)
    .find(
      (binding) => binding.behaviorContractId === control.behaviorContractId,
    )!;
  for (const operation of [
    singleWireOperation(group),
    ...authority.deployments.map((deployment) =>
      deployment.operations.find(
        (operation) =>
          operation.operationId === singleWireOperation(group).operationId,
      )!,
    ),
  ]) {
    operation.effectiveBehaviorBindings = [
      ...operation.effectiveBehaviorBindings!.filter(
        (entry) => entry.behaviorContractId !== required.behaviorContractId,
      ),
      structuredClone(required),
    ];
  }
  authority.behaviorContractDefinitions!.push(CHAT_REASONING_OUTPUT);
  const parameters = {
    "observation.tool-call.omitted.output": "null",
    "observation.tool-call.explicit.output": "nonempty",
    "observation.final.explicit.output": "nonempty",
    "observation.witness-effort": "high",
  };
  const binding = {
    behaviorContractId: CHAT_REASONING_OUTPUT.behaviorContractId,
    parameterBindings: Object.entries(parameters).map(
      ([parameterId, value], index) => {
        const parameterDomainId = `domain.synthetic.observation.${index}`;
        authority.parameterDomainDefinitions!.push({
          parameterDomainId,
          parameterId,
          domain: { kind: "enum", values: [value] },
        });
        return { parameterId, parameterDomainId };
      },
    ),
  };
  singleWireOperation(group).effectiveBehaviorBindings!.push(binding);
  authority.deployments[0]!.operations.find(
    (operation) =>
      operation.operationId === singleWireOperation(group).operationId,
  )!.effectiveBehaviorBindings.push(binding);
  return { authority, group, binding };
}

test("asymmetric public/member observations preserve unknown and refuse unadmitted or degraded effort without dropping coverage", () => {
  const { authority, group, binding } = observedToolAuthority();
  const route = () =>
    compiledRoute(authority, "synthetic/observed", "chat-completions")!;
  for (const fidelity of ["strict", "best_effort"])
    assert.deepEqual(reasoningToolPolicy(authority, route(), fidelity), {
      excluded: false,
      effort: "high",
    });
  const unknown = structuredClone(authority);
  singleWireOperation(unknown.deploymentGroups[0]!).effectiveBehaviorBindings =
    singleWireOperation(
      unknown.deploymentGroups[0]!,
    ).effectiveBehaviorBindings!.filter(
      (entry) =>
        entry.behaviorContractId !== CHAT_REASONING_OUTPUT.behaviorContractId,
    );
  assert.deepEqual(
    reasoningToolPolicy(
      unknown,
      compiledRoute(unknown, "synthetic/observed", "chat-completions")!,
      "strict",
    ),
    { excluded: false },
  );
  // Public and every selectable member must independently admit the witness.
  for (const target of [
    singleWireOperation(group),
    ...authority.deployments.map((deployment) =>
      deployment.operations.find(
        (operation) =>
          operation.operationId === singleWireOperation(group).operationId,
      )!,
    ),
  ]) {
    const before = target.effectiveBehaviorBindings!;
    target.effectiveBehaviorBindings = before.filter(
      (entry) =>
        !entry.parameterBindings.some(
          (parameter) => parameter.parameterId === "reasoning.effort",
        ),
    );
    for (const fidelity of ["strict", "best_effort"])
      assert.throws(
        () => reasoningToolPolicy(authority, route(), fidelity),
        /cannot be admitted unchanged/,
      );
    target.effectiveBehaviorBindings = before;
  }
  const observation = route().deployments[0]!.reasoningOutputObservation!;
  assert.equal(observation["observation.witness-effort"], "high");
  const absentRoute = route();
  absentRoute.deployments[0]!.reasoningOutputObservation = {
    ...observation,
    "observation.tool-call.explicit.output": "empty",
  };
  assert.deepEqual(reasoningToolPolicy(authority, absentRoute, "strict"), {
    excluded: true,
  });
  const finalOnly = route();
  finalOnly.deployments[0]!.reasoningOutputObservation = {
    "observation.final.omitted.output": "absent",
  };
  assert.deepEqual(reasoningToolPolicy(authority, finalOnly, "strict"), {
    excluded: false,
  });
  const unadmitted = route();
  unadmitted.deployments[1]!.reasoningEffortValues = ["none", "low"];
  for (const fidelity of ["strict", "best_effort"])
    assert.throws(
      () => reasoningToolPolicy(authority, unadmitted, fidelity),
      /cannot be admitted unchanged/,
    );
  const refusedFidelity = route();
  refusedFidelity.deployments[1]!.fidelityRequestModes = [];
  assert.throws(
    () => reasoningToolPolicy(authority, refusedFidelity, "best_effort"),
    /cannot be admitted unchanged/,
  );
  const incomplete = route();
  incomplete.deployments[0]!.reasoningOutputObservation = {
    "observation.tool-call.omitted.output": "null",
  };
  assert.throws(
    () => reasoningToolPolicy(authority, incomplete, "strict"),
    /requires an evidenced/,
  );

  // Transfer the omitted-effort recording expectation through the same
  // catalogue-to-matrix path used in production, without a model identity.
  binding.parameterBindings = binding.parameterBindings.filter(
    (parameter) =>
      parameter.parameterId === "observation.tool-call.omitted.output",
  );
  authority.deployments[1]!.operations.find(
    (operation) =>
      operation.operationId === singleWireOperation(group).operationId,
  )!.effectiveBehaviorBindings.push(binding);
  const cells = buildReasoningToolCells(authority, [group.publicModelId]);
  assert.equal(cells.length, 2);
  for (const cell of cells) {
    assert.equal(reasoningToolExpectation(cell).allowAbsentReasoning, true);
    assert.equal(cell.reasoningToolEffort, undefined);
  }
  for (const fidelity of ["strict", "best_effort"]) {
    assertOmittedObservationIsolation(authority, route, fidelity);
  }
});

function assertOmittedObservationIsolation(
  authority: CompiledAuthorityDocument,
  route: () => NonNullable<ReturnType<typeof compiledRoute>>,
  fidelity: string,
) {
  for (const state of ["null", "absent"])
    for (const reversed of [false, true]) {
      const original = route();
      const observed = {
        ...original,
        deployments: [...original.deployments],
      };
      observed.deployments.forEach((deployment) => {
        deployment.reasoningOutputObservation = {
          "observation.tool-call.omitted.output": state,
        };
      });
      if (reversed) observed.deployments.reverse();
      assert.deepEqual(reasoningToolPolicy(authority, observed, fidelity), {
        excluded: false,
        allowAbsentReasoning: true,
      });
      for (const siblingOutput of [undefined, "nonempty"]) {
        observed.deployments[1]!.reasoningOutputObservation =
          siblingOutput === undefined
            ? {}
            : { "observation.tool-call.omitted.output": siblingOutput };
        assert.throws(
          () => reasoningToolPolicy(authority, observed, fidelity),
          /requires an evidenced/,
          "an absent member cannot relax an unknown or reasoning-bearing sibling",
        );
      }
    }
  const empty = route();
  empty.deployments.forEach((deployment) => {
    deployment.reasoningOutputObservation = {
      "observation.tool-call.omitted.output": "empty",
    };
  });
  assert.throws(
    () => reasoningToolPolicy(authority, empty, fidelity),
    /requires an evidenced/,
    "empty is not permission for absent reasoning",
  );
}

test("native Chat replays every call and exact reasoning for one or multiple calls", async () => {
  for (const count of [1, 2]) {
    const message = {
      ...assistant,
      reasoning_content: "  exact reasoning\nwith whitespace  ",
      tool_calls: Array.from({ length: count }, (_, index) => ({
        ...assistant.tool_calls[0]!,
        id: `call_synthetic_${index}`,
      })),
    };
    const before = structuredClone(message);
    const requests: Record<string, unknown>[] = [];
    await reasoningToolTurn("synthetic-model", async (body) => {
      requests.push(body);
      return {
        choices: [
          {
            message:
              requests.length === 1
                ? message
                : {
                    role: "assistant",
                    content: TOOL_MARKER,
                  },
          },
        ],
      };
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.tool_choice, "required");
    assert.equal(requests[0]!.parallel_tool_calls, undefined);
    assert.equal(requests[1]!.tool_choice, "none");
    const messages = requests[1]!.messages as Record<string, unknown>[];
    assert.equal(messages[1], message);
    assert.deepEqual(messages[1], before);
    assert.deepEqual(
      messages.slice(2),
      message.tool_calls.map((call) => ({
        role: "tool",
        tool_call_id: call.id,
        content: TOOL_MARKER,
      })),
    );
    assert.deepEqual(message, before);
  }
});

test("native Chat rejects an invalid later call, duplicate id, or empty id before replay", async () => {
  const first = assistant.tool_calls[0]!;
  for (const second of [
    {
      ...first,
      id: "later",
      function: { name: "bash", arguments: '{"command":"wrong"}' },
    },
    {
      ...first,
      id: "later",
      function: { name: "unexpected", arguments: first.function.arguments },
    },
    {
      ...first,
      id: "later",
      function: { name: "bash", arguments: "not-json" },
    },
    { ...first },
    { ...first, id: "" },
  ]) {
    let requests = 0;
    await assert.rejects(
      reasoningToolTurn("synthetic-model", async () => {
        requests++;
        return {
          choices: [{ message: { ...assistant, tool_calls: [first, second] } }],
        };
      }),
    );
    assert.equal(requests, 1);
  }
});

test("native Chat reasoning survives the replay proxy's advertised-tool retargeting", async () => {
  const model = "synthetic-replay-model";
  const recorded = {
    ...assistant,
    reasoning_content: "  Recorded reasoning\nwith exact whitespace.  ",
    tool_calls: [
      {
        ...assistant.tool_calls[0]!,
        function: {
          name: "exec_command",
          arguments: JSON.stringify({ cmd: `printf ${TOOL_MARKER}` }),
        },
      },
    ],
  };
  const fixture = (key: string, message: Record<string, unknown>) => ({
    schema: "aa-router.endpoint-mock/v2",
    provider: "deepinfra",
    wire: "chat-completions",
    key,
    responses: {
      [model]: {
        status: 200,
        body: {
          id: "synthetic-completion",
          object: "chat.completion",
          model,
          choices: [{ index: 0, message }],
        },
      },
    },
  });
  const fixtures = {
    "deepinfra/chat-completions/agent-tool": fixture("agent-tool", recorded),
    "deepinfra/chat-completions/agent-post-tool": fixture("agent-post-tool", {
      role: "assistant",
      content: `${TOOL_MARKER}; 97 is prime.`,
    }),
  };
  const original = structuredClone(fixtures);
  const proxy = await startMockProxy({ mode: "replay", fixtures });
  const calls: Record<string, unknown>[] = [];
  try {
    assert.deepEqual(
      await reasoningToolTurn(model, async (body) => {
        calls.push(body);
        const response = await fetch(
          `${proxy.origin}/_upstream/api.deepinfra.com/v1/openai/chat/completions`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        assert.equal(response.status, 200);
        return response.json();
      }),
      { reasoning_replayed: true, tool_result_replayed: true, turns: 2 },
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.tool_choice, "required");
    assert.equal(calls[1]!.tool_choice, "none");
    const replayed = (calls[1]!.messages as Record<string, unknown>[])[1]!;
    assert.equal(replayed.reasoning_content, recorded.reasoning_content);
    const call = (replayed.tool_calls as typeof assistant.tool_calls)[0]!;
    assert.equal(call.function.name, "bash");
    assert.equal(
      JSON.parse(call.function.arguments).command,
      `printf ${TOOL_MARKER}`,
    );
    assert.deepEqual(
      fixtures,
      original,
      "serve-time rewrites do not mutate evidence",
    );
  } finally {
    await proxy.close();
  }
});

function syntheticEngine(
  { compiled, registries }: ReturnType<typeof readCatalogue>,
  fetchImpl: typeof fetch,
) {
  const admit = () => undefined;
  return createEngine({
    mode: "compiled",
    compiled: {
      input: compiled,
      composition: {
        adapters: buildDirectAdapterRegistry(
          registries.adapter,
          admit,
          compiled.deployments,
        ),
        projections: buildProjectionRegistry(
          registries.projectionContract,
          admit,
        ),
        routingStrategies: buildRoutingStrategyRegistry(
          registries.routingStrategy,
          admit,
        ),
        modelGroupStrategies: buildModelGroupStrategyRegistry(
          registries.modelGroupStrategy!,
          admit,
        ),
        behaviors: buildBehaviorRegistry(
          registries.behaviorContract,
          admit,
          registries.adapter,
        ),
        validator: { validate: validateCompiledProviderConfiguration },
      },
      ports: {
        authentication: {
          isReady: () => true,
          resolve: () => async (request) => ({
            ...request.headers,
            authorization: "Bearer synthetic-placeholder",
          }),
        },
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl,
      },
    },
  });
}

test("required first-turn selection excludes an unknown host and ordinary tool continuation stays on the serving member", async () => {
  for (const fidelity of ["strict", "best_effort"] as const) {
    await assertSelectedToolContinuation(fidelity);
  }
});

async function assertSelectedToolContinuation(
  fidelity: "strict" | "best_effort",
) {
  const source = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  const group = source.compiled.deploymentGroups.find(
    (entry) => entry.groupId === "fixture-multi-host-chat",
  )!;
  const requiredId = source.compiled.behaviorContractDefinitions.find(
    (entry) => entry.capabilityId === "tools.required-choice",
  )!.behaviorContractId;
  const bindsRequired = (
    member: (typeof source.compiled.deployments)[number],
  ) =>
    member.operations
      .find((entry) => entry.operationId === "chat.completions")!
      .effectiveBehaviorBindings.some(
        (entry) => entry.behaviorContractId === requiredId,
      );
  // The member that binds required choice, then the one that does not.
  const members = group.deploymentIds
    .map((id) =>
      source.compiled.deployments.find((entry) => entry.deploymentId === id)!,
    )
    .sort((a, b) => Number(bindsRequired(b)) - Number(bindsRequired(a)));
  const required = members[0]!.operations
    .find((entry) => entry.operationId === "chat.completions")!
    .effectiveBehaviorBindings.find(
      (entry) => entry.behaviorContractId === requiredId,
    )!;
  assert.ok(required);
  assert.ok(
    !members[1]!.operations[0]!.effectiveBehaviorBindings.some(
      (entry) => entry.behaviorContractId === requiredId,
    ),
  );
  singleWireOperation(group).effectiveBehaviorBindings.push(
    structuredClone(required),
  );
  group.capabilities.push("tools.required-choice");
  group.capabilities.sort();
  // The unknown host ranks first for a fresh none request, but cannot serve required.
  group.deploymentIds = members.map((member) => member.deploymentId).reverse();
  const {
    revision: _revision,
    contentDigest: _digest,
    ...body
  } = source.compiled;
  const compiled = sealArtifact("compiled-provider-configuration.v1", body);
  const authority = compiled as CompiledAuthorityDocument;
  const raw = compiledRoute(
    authority,
    group.publicModelId,
    "chat-completions",
  )!;
  const selectedMember = raw.deployments.find(
    (entry) => entry.deploymentId === members[0]!.deploymentId,
  )!;
  selectedMember.reasoningOutputObservation = {
    "observation.tool-call.omitted.output": "null",
  };
  const selection = reasoningToolSelection(authority, raw, fidelity)!;
  assert.deepEqual(
    selection.route.deployments.map((entry) => entry.deploymentId),
    [members[0]!.deploymentId],
  );
  assert.equal(selection.policy.allowAbsentReasoning, true);
  assert.equal(
    reasoningToolRoute(authority, raw, fidelity)!.deployments.length,
    1,
  );
  const calls: Record<string, unknown>[] = [];
  const engine = syntheticEngine(
    { ...source, compiled },
    async (_input, init) => {
      const request = JSON.parse(String(init?.body));
      calls.push(request);
      return Response.json({
        id: "synthetic-completion",
        object: "chat.completion",
        created: 1,
        model: request.model,
        choices: [
          {
            index: 0,
            finish_reason:
              request.tool_choice === "required" ? "tool_calls" : "stop",
            message:
              request.tool_choice === "required"
                ? { ...assistant, reasoning_content: null }
                : { role: "assistant", content: TOOL_MARKER },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    },
  );
  const served: string[] = [];
  const respond = async (request: Record<string, unknown>) => {
    const result = await engine.respond(
      {
        tenantId: source.compiled.tenantId,
        publicModelId: group.publicModelId,
        clientDialectId: "openai.chat-completions",
      },
      { ...decodeChatSdkRequest(decodeRequest(request).request), fidelity },
      {
        ownerKey: "synthetic-owner",
        onServingReceipt: (receipt) => {
          assert.ok("deploymentId" in receipt.serving);
          served.push(receipt.serving.deploymentId);
        },
      },
    );
    return encodeResponse(encodeChatSdkResponse(result), {
      id: "synthetic-completion",
      model: group.publicModelId,
      created: 1,
    }) as unknown as Record<string, unknown>;
  };
  await respond({
    model: group.publicModelId,
    messages: [{ role: "user", content: "hello" }],
    tool_choice: "none",
  });
  assert.deepEqual(
    calls.map((entry) => entry.model),
    [members[1]!.upstreamModelId],
    "the second-turn-eligible unknown host really ranks first without a continuation lease",
  );
  calls.length = 0;
  served.length = 0;
  const observation = await reasoningToolTurn(
    group.publicModelId,
    respond,
    selection.policy,
  );
  assert.equal(observation.reasoning_replayed, false);
  assert.deepEqual(
    calls.map((entry) => entry.model),
    [members[0]!.upstreamModelId, members[0]!.upstreamModelId],
  );
  assert.deepEqual(served, [
    members[0]!.deploymentId,
    members[0]!.deploymentId,
  ]);
  assert.deepEqual(
    calls.map((entry) => entry.tool_choice),
    ["required", "none"],
  );
}

test("compiled engine forwards the synthetic reasoning and matching tool exchange to DeepInfra", async () => {
  const source = readCatalogue(TEST_CATALOGUE_PATH);
  const { compiled } = source;
  const groups = compiled.deploymentGroups.filter(
    (group) =>
      group.clientDialectId === "openai.chat-completions" &&
      group.deploymentIds.length > 0 &&
      group.deploymentIds.every((id) =>
        compiled.deployments.some(
          (deployment) =>
            deployment.deploymentId === id &&
            deployment.providerId === "deepinfra",
        ),
      ),
  );
  assert.equal(groups.length, 2);
  const calls: Record<string, unknown>[] = [];
  let turnAssistant: Record<string, unknown> = assistant;
  const provider = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      calls.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "synthetic-completion",
          object: "chat.completion",
          created: 1,
          model: body.model,
          choices: [
            {
              index: 0,
              finish_reason: calls.length % 2 ? "tool_calls" : "stop",
              message:
                calls.length % 2
                  ? turnAssistant
                  : { role: "assistant", content: TOOL_MARKER },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    });
  });
  const origin = await listenLoopback(provider);
  try {
    const engine = syntheticEngine(source, async (_input, init) =>
      fetch(origin, init),
    );
    for (const group of groups) {
      for (const fidelity of ["strict", "best_effort"] as const) {
        for (const reasoning of [
          null,
          undefined,
          assistant.reasoning_content,
        ]) {
          const toolCalls = [
            assistant.tool_calls[0]!,
            { ...assistant.tool_calls[0]!, id: "call_synthetic_second" },
          ];
          turnAssistant = { ...assistant, tool_calls: toolCalls };
          if (reasoning === undefined) delete turnAssistant.reasoning_content;
          else turnAssistant.reasoning_content = reasoning;
          const before = calls.length;
          const observation = await reasoningToolTurn(
            group.publicModelId,
            async (body) => {
              const result = await engine.respond(
                {
                  tenantId: compiled.tenantId,
                  publicModelId: group.publicModelId,
                  clientDialectId: "openai.chat-completions",
                },
                {
                  ...decodeChatSdkRequest(decodeRequest(body).request),
                  fidelity,
                },
                {
                  ownerKey: "synthetic-owner",
                },
              );
              return encodeResponse(encodeChatSdkResponse(result), {
                id: "synthetic-completion",
                model: group.publicModelId,
                created: 1,
              }) as unknown as Record<string, unknown>;
            },
            { allowAbsentReasoning: true },
          );
          assert.equal(
            observation.reasoning_replayed,
            typeof reasoning === "string",
          );
          assert.equal(calls.length, before + 2);
          const messages = calls[before + 1]!.messages as Record<
            string,
            unknown
          >[];
          // The codecs omit absent reasoning; nonempty reasoning must survive unchanged.
          const expectedAssistant = { ...turnAssistant };
          if (reasoning == null) delete expectedAssistant.reasoning_content;
          assert.deepEqual(messages[1], expectedAssistant);
          assert.deepEqual(
            messages.slice(2),
            toolCalls.map((call) => ({
              role: "tool",
              tool_call_id: call.id,
              content: TOOL_MARKER,
            })),
          );
        }
      }
    }
  } finally {
    await closeServer(provider);
  }
});

test("reviewed absence still requires a complete tool replay and successful second turn", async () => {
  for (const reasoning of [null, undefined, "real synthetic reasoning"]) {
    const message: Record<string, unknown> = { ...assistant };
    if (reasoning === undefined) delete message.reasoning_content;
    else message.reasoning_content = reasoning;
    for (const answer of [TOOL_MARKER, "wrong answer"]) {
      const calls: Record<string, unknown>[] = [];
      const run = reasoningToolTurn(
        "synthetic-model",
        async (body) => {
          calls.push(body);
          return {
            choices: [
              {
                message:
                  calls.length === 1
                    ? message
                    : { role: "assistant", content: answer },
              },
            ],
          };
        },
        { allowAbsentReasoning: true },
      );
      if (answer === TOOL_MARKER) {
        assert.deepEqual(await run, {
          reasoning_replayed: typeof reasoning === "string",
          tool_result_replayed: true,
          turns: 2,
        });
      } else await assert.rejects(run, /post-tool answer omitted/);
      assert.equal(calls.length, 2);
      const messages = calls[1]!.messages as Record<string, unknown>[];
      assert.deepEqual(messages[1], message);
      assert.deepEqual(messages[2], {
        role: "tool",
        tool_call_id: assistant.tool_calls[0]!.id,
        content: TOOL_MARKER,
      });
      assert.equal(calls[0]!.tool_choice, "required");
      assert.equal(calls[1]!.tool_choice, "none");
    }
  }
  for (const reasoning of [null, undefined, 0, false, {}, [], "", "   "]) {
    for (const allowAbsentReasoning of [false, true]) {
      if (allowAbsentReasoning && reasoning == null) continue;
      let calls = 0;
      await assert.rejects(
        reasoningToolTurn(
          "synthetic-model",
          async () => {
            calls++;
            return {
              choices: [
                { message: { ...assistant, reasoning_content: reasoning } },
              ],
            };
          },
          { allowAbsentReasoning },
        ),
        /requires assistant reasoning_content/,
      );
      assert.equal(calls, 1);
    }
  }
  for (const tool_calls of [
    [],
    [assistant.tool_calls[0], assistant.tool_calls[0]],
    [
      {
        ...assistant.tool_calls[0],
        function: { name: "wrong", arguments: "{}" },
      },
    ],
    [
      {
        ...assistant.tool_calls[0],
        function: { name: "bash", arguments: '{"command":"wrong"}' },
      },
    ],
  ]) {
    let calls = 0;
    await assert.rejects(
      reasoningToolTurn(
        "synthetic-model",
        async () => {
          calls++;
          return {
            choices: [
              {
                message: { ...assistant, reasoning_content: null, tool_calls },
              },
            ],
          };
        },
        { allowAbsentReasoning: true },
      ),
    );
    assert.equal(calls, 1);
  }
});

test("reasoning tool eligibility pairs each member's native replay convention and behavior with its public ceiling", () => {
  const source = readCatalogue(TEST_CATALOGUE_PATH)
    .compiled as CompiledAuthorityDocument;
  const shared = source.deploymentGroups.find(
    (group) => group.groupId === "fixture-multi-host-chat",
  )!;
  const authority: CompiledAuthorityDocument = {
    ...source,
    deploymentGroups: [structuredClone(shared)],
    deployments: source.deployments
      .filter((deployment) =>
        shared.deploymentIds.includes(deployment.deploymentId),
      )
      .map((deployment) => structuredClone(deployment)),
    modelGroups: [],
  };
  authority.deploymentGroups[0]!.publicModelId = "synthetic/replay";
  const control = source.behaviorContractDefinitions!.find(
    (definition) => definition.capabilityId === "tools.required-choice",
  )!;
  const binding = source.deployments
    .flatMap((deployment) => deployment.operations ?? [])
    .flatMap((operation) => operation.effectiveBehaviorBindings)
    .find(
      (binding) => binding.behaviorContractId === control.behaviorContractId,
    )!;
  singleWireOperation(
    authority.deploymentGroups[0]!,
  ).effectiveBehaviorBindings!.push(structuredClone(binding));
  for (const deployment of authority.deployments) {
    const operation = deployment.operations.find(
      (operation) =>
        operation.operationId === singleWireOperation(shared).operationId,
    )!;
    if (
      !operation.effectiveBehaviorBindings.some(
        (entry) => entry.behaviorContractId === binding.behaviorContractId,
      )
    )
      operation.effectiveBehaviorBindings.push(structuredClone(binding));
  }
  const expected = [
    "agent-tool-turn::curl::chat-completions::synthetic/replay::strict",
    "agent-tool-turn::curl::chat-completions::synthetic/replay::best_effort",
  ];
  const cells = buildReasoningToolCells(authority, [
    "synthetic/replay",
    "synthetic/replay",
  ]);
  assert.deepEqual(
    cells.map((cell) => cell.id),
    expected,
  );
  const gaps = authority.deployments.map((deployment) => ({
    provider: deployment.providerId,
    wire: "chat-completions",
    key: "agent-post-tool",
    model: deployment.upstreamModelId,
    reason: "Invented missing reasoning replay recording",
  }));
  assert.deepEqual(
    reasoningInventory(authority, gaps).debtIds,
    [...expected].sort(),
  );
  for (const cell of cells) {
    assert.deepEqual(cellFixtureKeys(cell), ["agent-tool", "agent-post-tool"]);
  }
  assert.deepEqual(
    buildReasoningToolCells(authority, ["synthetic/absent"]),
    [],
  );
  const omitCapability = (
    candidate: CompiledAuthorityDocument,
    capability: string,
    from: "public" | "first" | "second",
  ) => {
    const contracts = new Set(
      candidate
        .behaviorContractDefinitions!.filter(
          (definition) => definition.capabilityId === capability,
        )
        .map((definition) => definition.behaviorContractId),
    );
    const operation =
      from === "public"
        ? singleWireOperation(candidate.deploymentGroups[0]!)
        : candidate.deployments[from === "first" ? 0 : 1]!.operations.find(
            (operation) =>
              operation.operationId === singleWireOperation(shared).operationId,
          )!;
    operation.effectiveBehaviorBindings =
      operation.effectiveBehaviorBindings!.filter(
        (binding) => !contracts.has(binding.behaviorContractId),
      );
  };
  const mutations: ((candidate: CompiledAuthorityDocument) => void)[] = [
    (candidate) => {
      candidate.deploymentGroups[0]!.enabled = false;
    },
    (candidate) => {
      candidate.deploymentGroups[0]!.discovery = { listed: false };
    },
    (candidate) => {
      candidate.deploymentGroups[0]!.addressable = false;
    },
    (candidate) => {
      candidate.deployments.forEach((deployment) => {
        deployment.enabled = false;
      });
    },
    (candidate) => {
      candidate.deploymentGroups[0]!.clientDialectId = "openai.responses";
    },
    (candidate) => {
      singleWireOperation(candidate.deploymentGroups[0]!).providerDialectId =
        "openai.responses";
      for (const { operations } of candidate.deployments)
        for (const operation of operations)
          operation.providerDialectId = "openai.responses";
    },
    (candidate) => {
      candidate.deployments[1]!.providerId = "unreviewed-host";
    },
    (candidate) => {
      candidate.deployments[0]!.variants = [];
    },
    (candidate) => {
      candidate.deployments[1]!.variants = [{ reasoning: "disabled" }];
    },
    (candidate) => {
      candidate.deploymentGroups[0]!.capabilities = ["reasoning.control"];
    },
    (candidate) =>
      omitCapability(candidate, "tools.function-roundtrip", "public"),
    (candidate) => omitCapability(candidate, "tools.required-choice", "public"),
  ];
  for (const [index, mutate] of mutations.entries()) {
    const candidate = { ...structuredClone(authority) };
    mutate(candidate);
    assert.deepEqual(
      buildReasoningToolCells(candidate, ["synthetic/replay"]),
      [],
      `mutation ${index}`,
    );
    assert.deepEqual(
      reasoningInventory(candidate, gaps).debtIds,
      [],
      `ineligible route must not create recording debt: mutation ${index}`,
    );
  }
  // Members lacking a concrete first-turn requirement are alternatives the
  // engine cannot select, not a veto over an independently eligible sibling.
  assertSelectableSiblings();
  function assertSelectableSiblings() {
    for (const capability of [
      "tools.function-roundtrip",
      "tools.required-choice",
    ]) {
      for (const from of ["first", "second"] as const) {
        const candidate = structuredClone(authority);
        omitCapability(candidate, capability, from);
        assert.deepEqual(
          buildReasoningToolCells(candidate, ["synthetic/replay"]).map(
            (cell) => cell.id,
          ),
          expected,
        );
        const raw = compiledRoute(
          candidate,
          "synthetic/replay",
          "chat-completions",
        )!;
        const selected = reasoningToolRoute(candidate, raw, "strict")!;
        assert.deepEqual(
          selected.deployments.map((member) => member.deploymentId),
          [authority.deployments[from === "first" ? 1 : 0]!.deploymentId],
        );
      }
    }
  }
  // Always-on reasoning needs no optional reasoning-control binding.
  const alwaysOn = structuredClone(authority);
  omitCapability(alwaysOn, "reasoning.control", "public");
  omitCapability(alwaysOn, "reasoning.control", "first");
  omitCapability(alwaysOn, "reasoning.control", "second");
  assert.deepEqual(
    buildReasoningToolCells(alwaysOn, ["synthetic/replay"]).map(
      (cell) => cell.id,
    ),
    expected,
  );
  // Reasoning in one member and tools in another do not form a valid pair.
  const asymmetric = structuredClone(authority);
  asymmetric.deployments[0]!.variants = [];
  omitCapability(asymmetric, "tools.function-roundtrip", "second");
  assert.deepEqual(
    buildReasoningToolCells(asymmetric, ["synthetic/replay"]),
    [],
  );
  // A disabled member cannot be selected and must not veto an eligible sibling.
  const disabled = structuredClone(authority);
  disabled.deployments[1]!.enabled = false;
  disabled.deployments[1]!.providerId = "unreviewed-host";
  assert.deepEqual(
    buildReasoningToolCells(disabled, ["synthetic/replay"]).map(
      (cell) => cell.id,
    ),
    expected,
  );
  // Neither deployment order nor the spelling of the public id selects a host.
  authority.deploymentGroups[0]!.deploymentIds.reverse();
  assert.deepEqual(
    buildReasoningToolCells(authority, ["synthetic/replay"]).map(
      (cell) => cell.id,
    ),
    expected,
  );
  const loss = structuredClone(authority);
  const group = loss.deploymentGroups[0]!;
  singleWireOperation(group).fidelityAdmission!.requestModes = [
    "strict",
    "best_effort",
  ];
  const domain = structuredClone(
    loss.parameterDomainDefinitions!.find(
      (domain) =>
        domain.parameterDomainId ===
        binding.parameterBindings[0]!.parameterDomainId,
    )!,
  );
  domain.parameterDomainId = "synthetic.loss";
  domain.domain = { kind: "enum", values: ["LOSS_REQUIRED"] };
  loss.parameterDomainDefinitions!.push(domain);
  const operations = [
    singleWireOperation(group),
    ...loss.deployments.map((deployment) =>
      deployment.operations.find(
        (operation) =>
          operation.operationId === singleWireOperation(group).operationId,
      )!,
    ),
  ];
  for (const operation of operations)
    operation.effectiveBehaviorBindings!.find(
      (entry) => entry.behaviorContractId === control.behaviorContractId,
    )!.parameterBindings[0]!.parameterDomainId = domain.parameterDomainId;
  const decision = {
    degradationId: "synthetic-required-choice-loss",
    operationId: "chat.completions",
    when: {
      semanticFeatureId: "operational.required-tool-choice",
      canonicalPath: "$.toolChoice",
    },
    semanticClass: "operational",
    action: "forward_unhonoured",
    resultContract: {
      kind: "reported-degradation",
      reportCode: "provider.degradation.tools.required_choice_unhonoured",
    },
  };
  singleWireOperation(group).fidelityAdmission!.degradationDecisions = [
    decision,
  ];
  assert.deepEqual(buildReasoningToolCells(loss, ["synthetic/replay"]), []);
  for (const operation of operations)
    operation.reviewedDegradationApprovals = [structuredClone(decision)];
  assert.deepEqual(
    buildReasoningToolCells(loss, ["synthetic/replay"]).map(
      (cell) => cell.fidelity,
    ),
    ["best_effort"],
  );
  // As the engine admits: the Group's approval gates every member, and a
  // member without its own approval leaves the turn to its sibling.
  const [ceiling, ...members] = operations;
  ceiling!.reviewedDegradationApprovals = [];
  assert.deepEqual(buildReasoningToolCells(loss, ["synthetic/replay"]), []);
  ceiling!.reviewedDegradationApprovals = [structuredClone(decision)];
  for (const [index, operation] of members.entries()) {
    operation.reviewedDegradationApprovals = [];
    const raw = compiledRoute(loss, "synthetic/replay", "chat-completions")!;
    assert.deepEqual(
      reasoningToolSelection(loss, raw, "best_effort")?.route.deployments.map(
        (member) => member.deploymentId,
      ),
      [loss.deployments[1 - index]!.deploymentId],
    );
    operation.reviewedDegradationApprovals = [structuredClone(decision)];
  }
  for (const operation of members) operation.reviewedDegradationApprovals = [];
  assert.deepEqual(buildReasoningToolCells(loss, ["synthetic/replay"]), []);
  for (const operation of members)
    operation.reviewedDegradationApprovals = [structuredClone(decision)];
  singleWireOperation(group).fidelityAdmission!.requestModes = ["strict"];
  assert.deepEqual(buildReasoningToolCells(loss, ["synthetic/replay"]), []);
  singleWireOperation(group).fidelityAdmission!.requestModes = [
    "strict",
    "best_effort",
  ];
  decision.action = "omit";
  assert.deepEqual(buildReasoningToolCells(loss, ["synthetic/replay"]), []);
});

test("compiled recording expectations apply absence only to selected native Chat tool cells in both fidelities", async () => {
  for (const allowAbsentReasoning of [false, true]) {
    for (const fidelity of ["strict", "best_effort"]) {
      await assertCompiledAbsenceExpectation(allowAbsentReasoning, fidelity);
    }
  }
});

async function assertCompiledAbsenceExpectation(
  allowAbsentReasoning: boolean,
  fidelity: string,
) {
  const cell = {
    id: "synthetic-cell",
    slug: "synthetic/observed",
    fidelity,
    scenario: "agent-tool-turn",
    client: "curl",
    protocol: "chat-completions",
    static_limitation: undefined,
    ...(allowAbsentReasoning
      ? { reasoningToolAllowAbsentReasoning: true as const }
      : {}),
  };
  const expectation = reasoningToolExpectation(cell);
  assert.equal(expectation.allowAbsentReasoning, allowAbsentReasoning);
  for (const patch of [
    { client: "copilot-cli" },
    { protocol: "responses" },
    { scenario: "non-agent-one-shot" },
    { reasoningToolEffort: "high" },
  ])
    assert.equal(
      reasoningToolExpectation({ ...cell, ...patch }).allowAbsentReasoning,
      false,
    );
  for (const effort of ["none", "high", "max"])
    assert.equal(
      reasoningToolExpectation(cell, effort).allowAbsentReasoning,
      false,
      "an omitted-effort observation says nothing about explicit effort",
    );
  let calls = 0;
  const run = reasoningToolTurn(
    "synthetic-model",
    async () => ({
      choices: [
        {
          message:
            ++calls === 1
              ? { ...assistant, reasoning_content: null }
              : { role: "assistant", content: TOOL_MARKER },
        },
      ],
    }),
    expectation,
  );
  if (expectation.allowAbsentReasoning) {
    assert.equal((await run).reasoning_replayed, false);
    assert.equal(calls, 2);
  } else {
    await assert.rejects(run, /requires assistant reasoning_content/);
    assert.equal(calls, 1);
  }
}
