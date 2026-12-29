import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import type { JsonValue } from "@tokedex/provider-configuration";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import {
  inventory,
  type Cell,
} from "../../../scripts/compiled-consumer/offline-plan.ts";
import {
  capabilityObligations,
  parameterCellRequest,
} from "../../../scripts/compiled-consumer/capability-obligations.ts";
import {
  memberProofGroup,
  memberProofRoute,
} from "../targets/member-proof-authority.ts";
import { evaluateMemberBehavior } from "../../../packages/engine/src/contracts/request-behavior.ts";
import { compiledRequestDecisionRelevant } from "@tokedex/engine";
import type { CanonicalResponseRequest } from "@tokedex/core/ir";
import {
  decodeChatSdkRequest,
  decodeRequest,
} from "@tokedex/codecs/openai-chat";
import { basicCaptureBody } from "../mock/capture-parameters.ts";

const reasoning = "behavior.openai.chat-completions.reasoning.v1";
const history = "behavior.chat.history.v1";
const tool = "chat.tools.parallel-calls-disabled";
const dialect = "openai.chat-completions";

function fixture() {
  const runtime = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  const source = runtime.compiled.deploymentGroups.find(
    (entry) =>
      entry.clientDialectId === dialect &&
      singleWireOperation(entry).providerDialectId === dialect &&
      entry.capabilities.includes("reasoning.control"),
  )!;
  assert.ok(source);
  const member = runtime.compiled.deployments.find(
    (entry) => entry.deploymentId === source.deploymentIds[0],
  )!;
  const operation = member.operations.find(
    (entry) => entry.providerDialectId === dialect,
  )!;
  member.operations = [operation];
  member.deploymentId = "proof-member-one";
  const bindings = [
    history,
    reasoning,
    "behavior.openai.chat-completions.function-roundtrip.v1",
    tool,
  ].map((behaviorContractId) => ({
    behaviorContractId,
    parameterBindings:
      behaviorContractId === reasoning
        ? [
            {
              parameterId: "reasoning.effort",
              parameterDomainId: "proof-effort-one",
            },
          ]
        : behaviorContractId === tool
          ? [
              {
                parameterId: "control.honoring",
                parameterDomainId: "proof-loss",
              },
            ]
          : [],
  }));
  for (const definitions of [
    runtime.registries.behaviorContract.behaviorContracts,
    runtime.compiled.behaviorContractDefinitions,
  ]) {
    const definition = definitions.find(
      (entry) => entry.behaviorContractId === reasoning,
    )!;
    definition.parameterRequirements = [
      { parameterId: "reasoning.effort", required: false },
    ];
    assert.ok(definitions.some((entry) => entry.behaviorContractId === tool));
  }
  const domains = [
    {
      parameterDomainId: "proof-effort-one",
      parameterId: "reasoning.effort",
      bindingScope: { kind: "unscoped" as const },
      domain: { kind: "enum" as const, values: ["low", "high"] },
    },
    {
      parameterDomainId: "proof-effort-two",
      parameterId: "reasoning.effort",
      bindingScope: { kind: "unscoped" as const },
      domain: { kind: "enum" as const, values: ["low", "high"] },
    },
    {
      parameterDomainId: "proof-effort-ceiling",
      parameterId: "reasoning.effort",
      bindingScope: { kind: "unscoped" as const },
      domain: { kind: "enum" as const, values: ["low", "high"] },
    },
    {
      parameterDomainId: "proof-loss",
      parameterId: "control.honoring",
      bindingScope: { kind: "unscoped" as const },
      domain: { kind: "enum" as const, values: ["LOSS_REQUIRED"] },
    },
  ];
  runtime.compiled.parameterDomainDefinitions.push(...structuredClone(domains));
  runtime.registries.behaviorContract.parameterDomains.push(
    ...structuredClone(domains),
  );
  operation.effectiveBehaviorBindings = bindings;
  const decision = {
    degradationId: "proof-parallel-loss",
    operationId: operation.operationId,
    clientDialectId: dialect,
    reportCarrierId: "proof-carrier",
    when: {
      semanticFeatureId: "operational.parallel-tool-calls-false" as const,
      canonicalPath: "$.parallelToolCalls",
    },
    semanticClass: "operational" as const,
    action: "forward_unhonoured" as const,
    resultContract: {
      kind: "reported-degradation" as const,
      reportCode: "provider.degradation.tools.parallel_false_unhonoured",
    },
  };
  operation.fidelityAdmission = {
    defaultMode: "strict",
    requestModes: ["strict", "best_effort"],
    degradationDecisions: [decision],
  };
  operation.reviewedDegradationApprovals = [decision];
  const manifest = runtime.registries.adapter.manifests.find(
    (entry) =>
      entry.adapterId === member.adapterManifestRef.adapterId &&
      entry.adapterVersion === member.adapterManifestRef.adapterVersion,
  )!;
  const adapter = manifest.operations.find(
    (entry) => entry.operationId === operation.operationId,
  )!;
  adapter.behaviorCeiling = structuredClone(bindings);
  adapter.behaviorCeiling.find(
    (entry) => entry.behaviorContractId === reasoning,
  )!.parameterBindings[0]!.parameterDomainId = "proof-effort-ceiling";
  adapter.degradationRules = [decision];
  adapter.reportCarriers = [
    {
      clientDialectId: dialect,
      reportCarrierId: decision.reportCarrierId,
      contractVersion: "degradation-report.v1",
    },
  ];
  source.groupId = "proof-group";
  source.publicModelId = "a-proof";
  source.deploymentIds = [member.deploymentId];
  const { continuationPolicyId, ...slice } = structuredClone(operation);
  source.clientDialectId = dialect;
  source.continuationPolicyId = continuationPolicyId;
  source.operations = [slice];
  source.capabilities = [
    "conversation.history",
    "reasoning.control",
    "tools.function-roundtrip",
    "tools.parallel-calls-disabled",
  ];
  const projection = runtime.registries.projectionContract.contracts.find(
    (entry) =>
      entry.projectionContractId ===
        source.projectionContract.projectionContractId &&
      entry.projectionContractVersion ===
        source.projectionContract.projectionContractVersion,
  )!;
  projection.behaviorCeiling = structuredClone(adapter.behaviorCeiling);
  projection.fidelityCeiling = {
    allowedRequestModes: ["strict", "best_effort"],
    allowedDegradationIds: [decision.degradationId],
    reportCarriers: structuredClone(adapter.reportCarriers),
  };
  source.projectionContract = structuredClone(projection);
  const sibling = structuredClone(member);
  sibling.deploymentId = "proof-member-two";
  sibling.operations[0]!.effectiveBehaviorBindings.find(
    (entry) => entry.behaviorContractId === reasoning,
  )!.parameterBindings[0]!.parameterDomainId = "proof-effort-two";
  runtime.compiled.deployments = [member, sibling];
  runtime.compiled.deploymentGroups = [source];
  delete runtime.compiled.modelGroups;
  return runtime;
}
const memberCells = (
  runtime: ReturnType<typeof fixture>,
  id = "proof-member-one",
) =>
  inventory(runtime).cells.filter(
    (cell) => cell.target.scope === "deployment" && cell.target.id === id,
  );
const keys = (cells: Cell[]) =>
  cells.map(({ selector, key }) => ({ selector, key }));
const captures = (cells: Cell[]) =>
  cells.filter((cell) => cell.kind === "basic-response" || cell.fidelity);
const keyAt = (runtime: ReturnType<typeof fixture>, cell: Cell) =>
  inventory(runtime).cells.find((entry) => entry.selector === cell.selector)
    ?.key;

test("singleton-to-multi membership and ordering preserve selected proof route and every existing member key", () => {
  const runtime = fixture();
  const competitor = structuredClone(runtime.compiled.deploymentGroups[0]!);
  competitor.groupId = "proof-competitor";
  competitor.publicModelId = "z-proof";
  runtime.compiled.deploymentGroups.push(competitor);
  const before = memberCells(runtime);
  assert.ok(
    captures(before).some((cell) => cell.kind === reasoning && cell.fidelity),
  );
  assert.equal(
    memberProofGroup(runtime.compiled, "proof-member-one", dialect)!
      .publicModelId,
    "a-proof",
  );
  runtime.compiled.deploymentGroups[0]!.deploymentIds.push("proof-member-two");
  assert.equal(
    memberProofGroup(runtime.compiled, "proof-member-one", dialect)!
      .publicModelId,
    "a-proof",
  );
  assert.deepEqual(keys(memberCells(runtime)), keys(before));
  const joined = keys(memberCells(runtime, "proof-member-two"));
  runtime.compiled.deploymentGroups[0]!.deploymentIds.reverse();
  runtime.compiled.deploymentGroups.reverse();
  assert.deepEqual(keys(memberCells(runtime)), keys(before));
  assert.deepEqual(keys(memberCells(runtime, "proof-member-two")), joined);
});

test("own effort domain changes only dependent member cells and changes real behavior admission", () => {
  const runtime = fixture();
  runtime.compiled.deploymentGroups[0]!.deploymentIds.push("proof-member-two");
  const before = memberCells(runtime),
    sibling = keys(memberCells(runtime, "proof-member-two"));
  const admission = () => {
    const operation = runtime.compiled.deployments[0]!.operations[0]!;
    const { contracts, domains } = capabilityObligations(runtime);
    return evaluateMemberBehavior(
      [
        {
          capabilityId: "reasoning.control",
          parameters: [["reasoning.effort", "high"]],
        },
      ],
      operation.effectiveBehaviorBindings,
      operation.effectiveBehaviorBindings,
      contracts,
      domains,
      { "reasoning.effort": "high" },
      operation.operationId,
    );
  };
  assert.ok(admission().every((entry) => entry.kind === "supported"));
  runtime.compiled.parameterDomainDefinitions.find(
    (entry) => entry.parameterDomainId === "proof-effort-one",
  )!.domain = { kind: "enum", values: ["low"] };
  assert.ok(admission().some((entry) => entry.kind === "domain-mismatch"));
  assert.deepEqual(keys(memberCells(runtime, "proof-member-two")), sibling);
  for (const cell of before) {
    if (cell.kind === reasoning)
      assert.notEqual(keyAt(runtime, cell), cell.key);
    else assert.equal(keyAt(runtime, cell), cell.key);
  }
});

test("projection binding presence, fidelity ceiling and member limit retain positive invalidation controls", () => {
  for (const mutation of ["binding", "mode", "limit", "projection"] as const) {
    const runtime = fixture();
    runtime.compiled.deploymentGroups[0]!.deploymentIds.push(
      "proof-member-two",
    );
    const before = captures(memberCells(runtime));
    const group = runtime.compiled.deploymentGroups[0]!;
    if (mutation === "binding")
      singleWireOperation(group).effectiveBehaviorBindings =
        singleWireOperation(group).effectiveBehaviorBindings.filter(
          (entry) => entry.behaviorContractId !== reasoning,
        );
    if (mutation === "mode") {
      const projection = runtime.registries.projectionContract.contracts.find(
        (entry) =>
          entry.projectionContractId ===
          group.projectionContract.projectionContractId,
      )!;
      projection.fidelityCeiling.allowedRequestModes = ["strict"];
    }
    if (mutation === "limit")
      runtime.compiled.deployments[0]!.limits.maxOutputTokens = 1024;
    if (mutation === "projection")
      group.projectionContract.requestContractId += ".changed";
    const dependent = before.filter((cell) =>
      mutation === "binding" ? cell.kind === reasoning : true,
    );
    assert.ok(dependent.length > 0);
    assert.ok(
      dependent.some((cell) => keyAt(runtime, cell) !== cell.key),
      mutation,
    );
  }
});

test("member keys ignore measured speed, routing strategy, retry classes and a default mode no degradation reaches", () => {
  const runtime = fixture();
  const before = memberCells(runtime);
  const basic = before.filter((cell) => cell.kind === "basic-response");
  assert.ok(basic.length > 0 && before.length > basic.length);
  const member = runtime.compiled.deployments[0]!;
  const group = runtime.compiled.deploymentGroups[0]!;
  member.outputTokensPerSecond = 987;
  group.routingStrategy = {
    ...group.routingStrategy,
    maximumNativeAttempts: 6,
    followUpRetry: {
      attemptsPerDeployment: 3,
      backoffMs: [500, 1000],
      maxRetryAfterMs: 10000,
    },
  };
  group.routing.withinGroupRetryableFailureClasses = [];
  assert.deepEqual(keys(memberCells(runtime)), keys(before));
  const mode = member.operations[0]!.fidelityAdmission;
  mode.defaultMode = "best_effort";
  for (const cell of basic) assert.equal(keyAt(runtime, cell), cell.key);
  mode.defaultMode = "strict";
  mode.requestModes = ["strict"];
  for (const cell of basic) assert.equal(keyAt(runtime, cell), cell.key);
  // A reachable degradation makes the projected mode part of the key.
  const reached = fixture();
  const decision =
    reached.compiled.deployments[0]!.operations[0]!.fidelityAdmission
      .degradationDecisions[0]!;
  decision.when = {
    ...decision.when,
    semanticFeatureId:
      "operational.proof-unconditional" as typeof decision.when.semanticFeatureId,
    canonicalPath: "$.proof",
  };
  const reachedBasic = memberCells(reached).filter(
    (cell) => cell.kind === "basic-response",
  );
  const admission =
    reached.compiled.deployments[0]!.operations[0]!.fidelityAdmission;
  // The projection already selects best effort when the loss is approved,
  // even if the member still stores a strict default.
  admission.defaultMode = "best_effort";
  for (const cell of reachedBasic) assert.equal(keyAt(reached, cell), cell.key);
  admission.defaultMode = "strict";
  admission.requestModes = ["strict"];
  assert.ok(reachedBasic.some((cell) => keyAt(reached, cell) !== cell.key));
});

test("a deployment field the key tables do not classify leaves the member's cells unresolved", () => {
  const runtime = fixture();
  assert.ok(captures(memberCells(runtime)).every((cell) => cell.resolved));
  Object.assign(runtime.compiled.deployments[0]!, { simulatedField: true });
  const cells = captures(memberCells(runtime));
  assert.ok(cells.length > 0 && cells.every((cell) => !cell.resolved));
});

test("the custom-tool projection reaches a declared custom tool or custom-tool history, never the READY request", () => {
  const operation = fixture().compiled.deployments[0]!.operations[0]!;
  const decision = {
    ...operation.fidelityAdmission.degradationDecisions[0]!,
    degradationId: "custom-tool-as-string-function",
    when: {
      semanticFeatureId: "operational.custom-tool" as const,
      canonicalPath: "$.tools",
    },
    action: "approximate" as const,
  };
  const ready = decodeChatSdkRequest(
    decodeRequest(
      basicCaptureBody("chat-completions", "proof-model", {
        "reasoning.effort": { state: "explicit", value: "high" },
      }),
    ).request,
  );
  const call = {
    type: "custom_tool_call",
    id: "item",
    callId: "call",
    callIdSource: "provider",
    assistantMessageId: "assistant",
    name: "lookup",
    input: "text",
  };
  const reached = (request: CanonicalResponseRequest) =>
    compiledRequestDecisionRelevant(request, decision, operation);
  assert.equal(reached(ready), false);
  assert.equal(
    reached({
      ...ready,
      tools: [{ type: "custom", name: "lookup" }],
    }),
    true,
  );
  assert.equal(
    reached({
      ...ready,
      input: [...(Array.isArray(ready.input) ? ready.input : []), call],
    }),
    true,
  );
});

test("member-projected admission ignores aggregate modes and domains but uses the real member request", () => {
  const runtime = fixture();
  const before = keys(captures(memberCells(runtime)));
  const group = runtime.compiled.deploymentGroups[0]!;
  singleWireOperation(group).fidelityAdmission.requestModes = ["strict"];
  singleWireOperation(group).effectiveBehaviorBindings.find(
    (entry) => entry.behaviorContractId === reasoning,
  )!.parameterBindings[0]!.parameterDomainId = "proof-effort-two";
  runtime.compiled.parameterDomainDefinitions.find(
    (entry) => entry.parameterDomainId === "proof-effort-two",
  )!.domain = { kind: "enum", values: ["low"] };
  assert.deepEqual(keys(captures(memberCells(runtime))), before);
  const proof = memberProofRoute(runtime, "proof-member-one", dialect);
  assert.deepEqual(singleWireOperation(proof).fidelityAdmission.requestModes, [
    "strict",
    "best_effort",
  ]);
  const cell = memberCells(runtime).find(
    (entry) =>
      entry.kind === reasoning &&
      entry.fidelity === "best_effort" &&
      JSON.stringify(entry.parameters).includes("high"),
  )!;
  assert.ok(cell);
  assert.equal(
    parameterCellRequest(cell.kind, proof.publicModelId, cell.parameters)
      .reasoning_effort,
    "high",
  );
});

test("tool requests without implicit effort are independent of optional effort; pinned tools retain that dependency", () => {
  for (const pinned of [false, true]) {
    const runtime = fixture();
    const operation = runtime.compiled.deployments[0]!.operations[0]!;
    if (pinned) {
      const pin = {
        ...structuredClone(
          operation.fidelityAdmission.degradationDecisions[0]!,
        ),
        degradationId: "pin-reasoning-effort-none-with-tools",
        when: {
          semanticFeatureId: "advisory.reasoning-effort" as const,
          canonicalPath: "$.reasoning.effort",
        },
        action: "approximate" as const,
      };
      operation.fidelityAdmission.degradationDecisions.push(pin);
      operation.reviewedDegradationApprovals!.push(pin);
      const group = runtime.compiled.deploymentGroups[0]!;
      group.projectionContract.fidelityCeiling.allowedDegradationIds.push(
        pin.degradationId,
      );
      runtime.registries.projectionContract.contracts
        .find(
          (entry) =>
            entry.projectionContractId ===
            group.projectionContract.projectionContractId,
        )!
        .fidelityCeiling.allowedDegradationIds.push(pin.degradationId);
    }
    const before = memberCells(runtime).find(
      (cell) => cell.kind === tool && cell.fidelity,
    )!;
    assert.ok(before);
    runtime.compiled.parameterDomainDefinitions.find(
      (entry) => entry.parameterDomainId === "proof-effort-one",
    )!.domain = { kind: "enum", values: ["low", "medium", "high"] };
    if (pinned) assert.notEqual(keyAt(runtime, before), before.key);
    else assert.equal(keyAt(runtime, before), before.key);
  }
});

test("optional same-capability bindings outside the proof Group are not exercised until exposed", () => {
  const runtime = fixture();
  const operation = runtime.compiled.deployments[0]!.operations[0]!;
  const group = runtime.compiled.deploymentGroups[0]!;
  for (const definitions of [
    runtime.compiled.behaviorContractDefinitions,
    runtime.registries.behaviorContract.behaviorContracts,
  ]) {
    const original = definitions.find(
      (entry) => entry.behaviorContractId === reasoning,
    )!;
    original.parameterRequirements[0]!.required = true;
    definitions.push({
      ...structuredClone(original),
      behaviorContractId: "proof.unexposed-effort",
      parameterRequirements: [
        { parameterId: "reasoning.effort", required: false },
      ],
    });
  }
  const optional = {
    behaviorContractId: "proof.unexposed-effort",
    parameterBindings: [
      {
        parameterId: "reasoning.effort",
        parameterDomainId: "proof-effort-two",
      },
    ],
  };
  const effortCells = () =>
    memberCells(runtime).filter(
      (cell) => cell.kind === reasoning && cell.fidelity,
    );
  const before = effortCells();
  assert.ok(before.some((cell) => cell.fidelity === "strict"));
  assert.ok(before.some((cell) => cell.fidelity === "best_effort"));
  operation.effectiveBehaviorBindings.push(optional);
  assert.deepEqual(keys(effortCells()), keys(before));
  const basic = memberCells(runtime).find(
    (cell) => cell.kind === "basic-response",
  )!;
  assert.deepEqual(basic.parameters, {
    "reasoning.effort": { state: "explicit", value: "low" },
  });
  const admit = () => {
    const { contracts, domains } = capabilityObligations(runtime);
    return evaluateMemberBehavior(
      [
        {
          capabilityId: "reasoning.control",
          parameters: [["reasoning.effort", "low"]],
        },
      ],
      singleWireOperation(
        memberProofRoute(runtime, "proof-member-one", dialect),
      ).effectiveBehaviorBindings,
      operation.effectiveBehaviorBindings,
      contracts,
      domains,
      { "reasoning.effort": "low" },
      operation.operationId,
    );
  };
  assert.ok(admit().every((entry) => entry.kind === "supported"));
  runtime.compiled.parameterDomainDefinitions.find(
    (entry) => entry.parameterDomainId === "proof-effort-two",
  )!.domain = { kind: "enum", values: ["high"] };
  assert.ok(admit().every((entry) => entry.kind === "supported"));
  assert.equal(keyAt(runtime, basic), basic.key);
  assert.deepEqual(keys(effortCells()), keys(before));
  singleWireOperation(group).effectiveBehaviorBindings.push(
    structuredClone(optional),
  );
  assert.ok(admit().some((entry) => entry.kind === "domain-mismatch"));
  assert.notEqual(keyAt(runtime, basic), basic.key);
  const exposed = effortCells();
  assert.ok(exposed.length > 0 && exposed.length < before.length);
  for (const cell of before) {
    const atom = cell.parameters["reasoning.effort"];
    assert.ok(atom && typeof atom === "object" && !Array.isArray(atom));
    const { value } = atom as Readonly<Record<string, JsonValue>>;
    const after = exposed.find((entry) => entry.selector === cell.selector);
    if (value === "low") assert.equal(after, undefined);
    else {
      assert.equal(value, "high");
      assert.ok(after);
      assert.notEqual(after.key, cell.key);
    }
  }
});

test("missing projection authority fails closed and unrelated behavior contracts remain outside capture closures", () => {
  const runtime = fixture();
  const before = keys(captures(memberCells(runtime)));
  const definition = runtime.compiled.behaviorContractDefinitions.find(
    (entry) => entry.capabilityId === "input.image",
  )!;
  assert.ok(definition);
  runtime.compiled.deployments[0]!.operations[0]!.effectiveBehaviorBindings.push(
    {
      behaviorContractId: definition.behaviorContractId,
      parameterBindings: [],
    },
  );
  definition.phase = "response";
  assert.deepEqual(keys(captures(memberCells(runtime))), before);
  runtime.registries.projectionContract.contracts = [];
  assert.ok(
    captures(memberCells(runtime)).every(
      (cell) => !cell.resolved && cell.mapping === "gap",
    ),
  );
});

test("own binding and isolated adapter ceiling invalidate only their exact member behavior consumers", () => {
  for (const mutation of ["binding", "adapter-ceiling"]) {
    const runtime = fixture();
    runtime.compiled.deploymentGroups[0]!.deploymentIds.push(
      "proof-member-two",
    );
    const member = runtime.compiled.deployments[0]!;
    const operation = member.operations[0]!;
    const manifest = structuredClone(
      runtime.registries.adapter.manifests.find(
        (entry) => entry.adapterId === member.adapterManifestRef.adapterId,
      )!,
    );
    manifest.adapterId = "proof-isolated-adapter";
    member.adapterManifestRef.adapterId = manifest.adapterId;
    runtime.registries.adapter.manifests.push(manifest);
    const domain = {
      parameterDomainId: "proof-isolated-domain",
      parameterId: "reasoning.effort",
      bindingScope: { kind: "unscoped" as const },
      domain: { kind: "enum" as const, values: ["low", "high"] },
    };
    runtime.compiled.parameterDomainDefinitions.push(domain);
    const ceiling = manifest.operations
      .find((entry) => entry.operationId === operation.operationId)!
      .behaviorCeiling.find((entry) => entry.behaviorContractId === reasoning)!;
    if (mutation === "adapter-ceiling")
      ceiling.parameterBindings[0]!.parameterDomainId =
        domain.parameterDomainId;
    const before = memberCells(runtime);
    const control = keys(memberCells(runtime, "proof-member-two"));
    if (mutation === "adapter-ceiling") domain.domain.values = ["low"];
    else
      operation.effectiveBehaviorBindings.find(
        (entry) => entry.behaviorContractId === reasoning,
      )!.parameterBindings[0]!.parameterDomainId = domain.parameterDomainId;
    assert.deepEqual(keys(memberCells(runtime, "proof-member-two")), control);
    for (const cell of before) {
      if (cell.kind === reasoning)
        assert.notEqual(keyAt(runtime, cell), cell.key, mutation);
      else assert.equal(keyAt(runtime, cell), cell.key, mutation);
    }
  }
});
