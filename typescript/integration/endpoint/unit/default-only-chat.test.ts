import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { createEngine } from "@tokedex/engine";
import { staticRequestAuthorizer } from "@tokedex/core/provider-utils";
import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import {
  compileProviderConfiguration,
  sealArtifact,
} from "@tokedex/provider-configuration";
import {
  decodeRequest,
  decodeChatSdkRequest,
} from "../../../packages/codecs/dist/openai-chat/index.js";
import { validateCompiledProviderConfiguration } from "../../../packages/provider-configuration/dist/compiler.js";
import {
  buildDirectAdapterRegistry,
  buildProjectionRegistry,
  buildRoutingStrategyRegistry,
  buildModelGroupStrategyRegistry,
  buildBehaviorRegistry,
} from "../../../packages/provider-runtime-assets/dist/trusted-registries.js";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import {
  selectGroup,
  traits,
} from "../../../packages/provider-configuration/src/catalogue-traits.fixtures.ts";

/** Synthetic default-only trait with explicit effort-only, not tool-loss, permission. */
function fixture(effortPermission = true) {
  const source = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  const selected = selectGroup(
    source,
    traits.onProvider("deepinfra"),
    traits.onClientDialect("openai.chat-completions"),
    traits.textOnly,
    traits.binds("behavior.openai.chat-completions.reasoning.v1"),
    traits.binds("behavior.openai.chat-completions.function-roundtrip.v1"),
  );
  assert.ok(
    !singleWireOperation(
      selected.group,
    ).fidelityAdmission.degradationDecisions.some(
      (entry) =>
        entry.clientDialectId === "openai.chat-completions" &&
        entry.degradationId === "drop-unbound-reasoning-effort",
    ),
  );
  const group = source.tenantConfiguration.deploymentGroups.find(
    (entry) => entry.groupId === selected.group.groupId,
  )!;
  const member = source.tenantConfiguration.deployments.find(
    (entry) => entry.deploymentId === group.deploymentIds[0],
  )!;
  const endpoint = source.catalogue.endpoints.find(
    (entry) => entry.endpointId === member.endpointId,
  )!;
  if (effortPermission) {
    const policyId = "synthetic-default-only-effort-permission";
    source.tenantConfiguration.fidelityPolicies.push({
      policyVersion: "fidelity-admission-policy.v1",
      policyId,
      mode: "best_effort",
      defaultMode: "best_effort",
      operationApprovals: [
        {
          operationId: "chat.completions",
          clientDialectId: "openai.chat-completions",
          reportCarrierId: "fidelity-report-header",
          approvedDegradationIds: ["drop-unbound-reasoning-effort"],
        },
      ],
    });
    member.fidelityPolicyId = policyId;
  }
  const lossDomain = "domain.synthetic.control.loss.v1";
  source.registries.behaviorContract.parameterDomains.push({
    parameterDomainId: lossDomain,
    parameterId: "control.honoring",
    bindingScope: {
      kind: "upstreams",
      upstreams: [
        {
          providerApiId: endpoint.providerApiId,
          upstreamModelId: endpoint.upstreamModelId,
        },
      ],
    },
    domain: { kind: "enum", values: ["LOSS_REQUIRED"] },
  });
  const control = (behaviorContractId: string, loss = false) => ({
    behaviorContractId,
    parameterBindings: [
      {
        parameterId: "control.honoring",
        parameterDomainId: loss
          ? lossDomain
          : "domain.control.honoring.exact.v1",
      },
    ],
  });
  const bindings = [
    ...group.behaviorSelections.filter(
      (entry) =>
        !entry.behaviorContractId.includes("reasoning") &&
        !entry.behaviorContractId.startsWith("chat."),
    ),
    control("chat.tools.named-function-choice", true),
    control("chat.tools.required-choice"),
    control("chat.tools.parallel-calls-disabled", true),
    control("chat.output.json-object"),
    control("chat.output.json-schema"),
  ];
  group.behaviorSelections = structuredClone(bindings);
  member.behaviorSelections[0]!.bindings = structuredClone(bindings);
  endpoint.routes[0]!.behaviorBindings = structuredClone(bindings);
  source.registries.behaviorContract.upstreamCapabilities.find(
    (entry) => entry.endpointId === endpoint.endpointId,
  )!.routes[0]!.behaviorBindings = structuredClone(bindings);
  endpoint.variants = [
    {
      variantId: "default",
      displayName: "Synthetic default-only",
      reasoning: "enabled",
    },
  ];
  delete endpoint.maxOutputTokens;
  delete endpoint.contextWindowTokens;
  const reseal = <
    T extends {
      revision: string;
      contentDigest: string;
      revisionInputs: Parameters<typeof sealArtifact>[1]["revisionInputs"];
    },
  >(
    domain: string,
    input: T,
  ) => {
    const { revision: _revision, contentDigest: _digest, ...body } = input;
    return sealArtifact(domain, body);
  };
  const registries = {
    ...source.registries,
    behaviorContract: reseal(
      "behavior-contract-registry-snapshot.v1",
      source.registries.behaviorContract,
    ),
  };
  const compiled = compileProviderConfiguration({
    catalogue: reseal("catalogue.v1", source.catalogue),
    tenantConfiguration: reseal(
      "tenant-configuration.v1",
      source.tenantConfiguration,
    ),
    adapterRegistry: registries.adapter,
    behaviorContractRegistry: registries.behaviorContract,
    projectionContractRegistry: registries.projectionContract,
    routingStrategyRegistry: registries.routingStrategy,
    modelGroupStrategyRegistry: registries.modelGroupStrategy,
    modelMetadata: source.modelMetadata,
  });
  const compiledGroup = compiled.deploymentGroups.find(
    (entry) => entry.groupId === group.groupId,
  )!;
  assert.deepEqual(
    singleWireOperation(compiledGroup)
      .fidelityAdmission.degradationDecisions.filter(
        (entry) => entry.clientDialectId === "openai.chat-completions",
      )
      .map((entry) => entry.degradationId),
    effortPermission ? ["drop-unbound-reasoning-effort"] : [],
  );
  const compiledMember = compiled.deployments.find(
    (entry) => entry.deploymentId === member.deploymentId,
  )!;
  assert.equal(
    compiledMember.operations.some((operation) =>
      operation.reviewedDegradationApprovals?.some(
        (entry) =>
          entry.clientDialectId === "openai.chat-completions" &&
          entry.degradationId === "drop-unbound-reasoning-effort",
      ),
    ),
    effortPermission,
  );
  const calls: Record<string, unknown>[] = [];
  const admit = () => undefined;
  const engine = createEngine({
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
          resolve: () =>
            staticRequestAuthorizer(
              { type: "bearer", header: "authorization" },
              () => "synthetic-placeholder",
            ),
        },
        continuationStore: createInMemoryContinuationLeaseStore(),
        fetchImpl: async (_input, init) => {
          calls.push(JSON.parse(String(init?.body)));
          return Response.json({
            id: "synthetic-response",
            object: "chat.completion",
            created: 1,
            model: endpoint.upstreamModelId,
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: "ok",
                  reasoning_content: "Still reasoning.",
                },
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
          });
        },
      },
    },
  });
  const send = (
    body: Record<string, unknown>,
    fidelity: "strict" | "best_effort",
  ) =>
    engine.respond(
      {
        tenantId: compiled.tenantId,
        publicModelId: group.publicModelId,
        clientDialectId: "openai.chat-completions",
      },
      {
        ...decodeChatSdkRequest(
          decodeRequest({
            model: group.publicModelId,
            messages: [{ role: "user", content: "Hello" }],
            ...body,
          }).request,
        ),
        fidelity,
      },
      {
        ownerKey: "synthetic-owner",
      },
    );
  return { send, calls };
}

test("default-only Chat does not receive effort permission by default", async () => {
  const probe = fixture(false);
  for (const effort of ["none", "minimal"]) {
    await assert.rejects(
      probe.send({ reasoning_effort: effort }, "best_effort"),
    );
    assert.equal(probe.calls.length, 0);
  }
});

test("default-only Chat omits effort and bounds and refuses strict efforts", async () => {
  const probe = fixture();
  await probe.send({}, "strict");
  assert.equal(probe.calls[0]!.reasoning_effort, undefined);
  assert.equal(probe.calls[0]!.max_tokens, undefined);
  assert.equal(probe.calls[0]!.max_completion_tokens, undefined);
  for (const effort of [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]) {
    const before = probe.calls.length;
    await assert.rejects(probe.send({ reasoning_effort: effort }, "strict"));
    assert.equal(probe.calls.length, before);
  }
  for (const fidelity of ["strict", "best_effort"] as const) {
    assert.throws(
      () => probe.send({ reasoning_effort: "off" }, fidelity),
      /reasoning_effort/,
    );
  }
});

test("default-only Chat refuses explicit off even with best-effort permission to drop effort", async () => {
  const probe = fixture();
  await assert.rejects(
    probe.send({ reasoning_effort: "none" }, "best_effort"),
    {
      kind: "UnsupportedRequest",
      publicReason: "reasoning-effort-unadmitted",
    },
  );
  assert.deepEqual(probe.calls, []);
});

for (const effort of ["minimal", "low", "medium", "high"]) {
  test(`default-only Chat discloses best-effort ${effort} as provider default`, async () => {
    const probe = fixture();
    const result = await probe.send(
      { reasoning_effort: effort },
      "best_effort",
    );
    assert.ok(
      result.fidelity?.degradations.some(
        (entry) => entry.target === "provider_default",
      ),
    );
    assert.equal(probe.calls.at(-1)!.reasoning_effort, undefined);
  });
}

test("loss-required named and parallel controls refuse before HTTP without permission; JSON controls remain exact", async () => {
  const probe = fixture();
  const tools = [
    {
      type: "function",
      function: {
        name: "lookup",
        parameters: { type: "object", properties: {} },
      },
    },
  ];
  for (const fidelity of ["strict", "best_effort"] as const) {
    for (const body of [
      {
        tools,
        tool_choice: { type: "function", function: { name: "lookup" } },
      },
      { tools, parallel_tool_calls: false },
    ]) {
      await assert.rejects(probe.send(body, fidelity));
      assert.equal(probe.calls.length, 0);
    }
  }
  for (const format of [
    { type: "json_object" },
    {
      type: "json_schema",
      json_schema: {
        name: "answer",
        strict: true,
        schema: { type: "object", properties: {}, additionalProperties: false },
      },
    },
  ]) {
    await probe.send({ response_format: format }, "strict");
    assert.deepEqual(probe.calls.at(-1)!.response_format, format);
  }
});
