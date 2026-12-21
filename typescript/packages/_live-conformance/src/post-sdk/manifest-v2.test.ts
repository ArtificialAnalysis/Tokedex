import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { validateCompiledAuthority as validateCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-authority';
import assert from "node:assert/strict";
import { test } from "vitest";
import { MESSAGES_HOSTS } from "@tokedex/provider-configuration/messages-hosts";
import {
  contentDigest,
} from "@tokedex/provider-configuration";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import {
  EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2,
  externalGatewayExecutorClosureDigestFromRecordsV2,
  nativeRequestPredicateFromCompiledV2,
} from "./external-gateway-contract-v2.js";
import { syntheticCredentialDigestForPredicateV2 } from "./gateway-cell-fixtures-v2.js";
import { selectPostSdkGroupDeploymentV2 } from "./binding-v2.js";
import { createPostSdkCurrentConfigManifestV2 } from "./manifest-v2.js";
import { createPostSdkRichScenarioManifestsV2 } from "./rich-scenarios-v2.js";
import { createExternalGatewayPreloadV2 } from "./external-gateway-preload-v2.js";
import { postSdkWithoutStaticKeyV2 } from "./offline-public-text-stream-inventory-v2.js";
import {
  POST_SDK_GATEWAY_CELLS_V2,
  POST_SDK_RICH_SCENARIOS_V2,
} from "./cohort-v2.js";

const compiled = validateCompiledProviderConfiguration(
  COMPILED_PROVIDER_CONFIGURATION,
);
// Any native OpenAI Responses Group that binds history on one sealed deployment.
const native = compiled.deploymentGroups.flatMap((group) => {
  if (!group.enabled || !group.discovery.listed || group.clientDialectId !== "openai.responses") return [];
  if (!singleWireOperation(group).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === "behavior.responses.history.v1")) return [];
  try {
    const selected = selectPostSdkGroupDeploymentV2(compiled, group.groupId);
    const operation = selected.deployment.operations[0]!;
    return selected.deployment.providerId === "openai" && operation.providerDialectId === "openai.responses" ? [{ ...selected, operation }] : [];
  } catch {
    return [];
  }
})[0];
assert.ok(native, "the shipped authority needs a native OpenAI Responses Group with history");
const base = {
  compiled,
  reviewId: "review.post-sdk.current-config.test",
  implementationClosureDigest: contentDigest("post-sdk-manifest-test.v1", {
    closure: "trusted-runtime-adapter",
  }),
  caseId: "post-sdk.current-config.openai-responses.v2",
  groupId: native.group.groupId,
  behaviorContractIds: ["behavior.responses.history.v1"],
} as const;

const externalGatewayImplementationSources =
  EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map((repoRelativePath) => ({
    repoRelativePath,
    sourceText: `sealed source: ${repoRelativePath}`,
  }));
const externalGatewayClosureDigest =
  externalGatewayExecutorClosureDigestFromRecordsV2(
    externalGatewayImplementationSources,
  );

test("current-config post-SDK manifest seals the in-artifact SDK predicate", () => {
  const plan = planScenarios(
    createPostSdkCurrentConfigManifestV2(base),
    compiled,
  );
  const authority = plan.orderedCases[0]!;

  assert.equal(
    authority.executorContractId,
    `executor.post-sdk.current-config.in-artifact-sdk.${native.group.groupId}.v2`,
  );
  assert.deepEqual(authority.evidencePredicateIds, [
    "evidence.post-sdk.final-sdk-fetch.v2",
  ]);
  assert.equal(authority.scenario.route.deploymentId, native.deployment.deploymentId);
  assert.equal(authority.scenario.route.operationId, native.operation.operationId);
});

test("external proxy cannot select an arbitrary closure", () => {
  assert.throws(
    () =>
      createPostSdkCurrentConfigManifestV2({
        ...base,
        boundary: "external-proxy",
      }),
    /sealed gateway executor source closure/u,
  );
  assert.throws(
    () =>
      createPostSdkCurrentConfigManifestV2({
        ...base,
        boundary: "external-proxy",
        implementationClosureDigest: contentDigest("forged-gateway-closure", {}),
        externalGatewayImplementationSources,
      }),
    /sealed gateway executor source closure/u,
  );
});

test("external proxy derives its native target and secret-free auth shape from compiled authority", () => {
  const { deployment, operation } = native;
  assert.deepEqual(
    nativeRequestPredicateFromCompiledV2({ deployment, operation }),
    {
      method: "POST",
      url: "https://api.openai.com/v1/responses",
      model: deployment.upstreamModelId,
      providerDialectId: "openai.responses",
      nativeOperationId: "openai.responses.create",
      authProfileId: "openai.bearer",
      authorizationHeader: "authorization",
      authorizationScheme: "Bearer",
      modelLocation: "body",
      stream: false,
      streamLocation: "body",
    },
  );
  assert.throws(
    () =>
      nativeRequestPredicateFromCompiledV2({
        deployment,
        operation: { ...operation, authProfileId: "forged.profile" },
      }),
    /auth profile/u,
  );
});

test("a Messages host row that names its own bearer profile is held to it, not to the Anthropic api-key profile", () => {
  const host = MESSAGES_HOSTS.find((candidate) => candidate.authProfileId?.endsWith(".bearer") === true)!;
  const deployment = { ...native.deployment, providerId: host.providerId };
  const operation = { ...native.operation, providerDialectId: "anthropic.messages", nativeOperationId: "anthropic.messages.create", authProfileId: host.authProfileId! };
  const predicate = nativeRequestPredicateFromCompiledV2({ deployment, operation });
  assert.deepEqual([predicate.authProfileId, predicate.authorizationHeader, predicate.authorizationScheme], [host.authProfileId, "authorization", "Bearer"]);
  assert.throws(
    () => nativeRequestPredicateFromCompiledV2({ deployment, operation: { ...operation, authProfileId: "anthropic.api-key" } }),
    /auth profile/u,
  );
});

test("generated preload seals authorization grammar and credential digest without holding the value", () => {
  // The x-api-key grammar is the fact under test: select by auth profile, not by
  // catalogue order, since other Messages hosts authenticate with a bearer.
  const isApiKeyMessages = (item: { providerDialectId: string; authProfileId: string }) =>
    item.providerDialectId === "anthropic.messages" && item.authProfileId === "anthropic.api-key";
  const deployment = compiled.deployments.find((item) =>
    !postSdkWithoutStaticKeyV2(item) && item.operations.some(isApiKeyMessages),
  )!;
  const operation = deployment.operations.find(isApiKeyMessages)!;
  const source = createExternalGatewayPreloadV2({
    proxyEndpoint: "http://127.0.0.1:4312/post-sdk-final-fetch",
    relayCapability: "test-only-relay-capability",
    predicate: nativeRequestPredicateFromCompiledV2({ deployment, operation }),
    expectedCredentialSha256: syntheticCredentialDigestForPredicateV2(nativeRequestPredicateFromCompiledV2({ deployment, operation })),
  });
  assert.match(source, /authorization\.length === 0/u);
  assert.doesNotMatch(source, /synthetic|ANTHROPIC_API_KEY|Bearer /u);
  assert.match(source, /relay-capability/u);
});

test("an operation's own reviewed auth profile must match its native wire grammar", () => {
  // An invented tenant-templated Messages host whose operation carries its own profile.
  const operation = {
    operationId: "chat.completions",
    providerDialectId: "anthropic.messages",
    nativeOperationId: "anthropic.messages.create",
    authProfileId: "fixture-templated.messages.key",
    authProfile: { type: "api-key" as const, header: "x-api-key" },
  };
  const deployment = {
    providerId: "fixture-templated",
    providerApiOrigin: "https://{tenant}.templated.example/messages",
    slots: { tenant: { kind: "host-label" as const, pattern: "^[a-z0-9][a-z0-9-]{1,62}$" } },
    slotResolverRefs: { tenant: { kind: "environment" as const, reference: "FIXTURE_TENANT_NAME" } },
    upstreamModelId: "fixture-model",
    operations: [operation],
  } as unknown as Parameters<typeof nativeRequestPredicateFromCompiledV2>[0]["deployment"];
  const predicate = (authProfile: unknown) => nativeRequestPredicateFromCompiledV2({
    deployment,
    operation: { ...operation, authProfile } as unknown as Parameters<typeof nativeRequestPredicateFromCompiledV2>[0]["operation"],
    resolveSlot: () => "synthetic-tenant",
  });
  const accepted = predicate(operation.authProfile);
  assert.equal(accepted.authProfileId, operation.authProfileId);
  assert.equal(accepted.authorizationHeader, "x-api-key");
  assert.equal(accepted.url, "https://synthetic-tenant.templated.example/messages/v1/messages");
  for (const authProfile of [{ type: "api-key", header: "x-invented-key" }, { type: "bearer", header: "authorization" }]) {
    assert.throws(() => predicate(authProfile), /does not match its installed native wire contract/u);
  }
  // Without its own definition, an unknown profile id is refused as before.
  assert.throws(() => predicate(undefined), /does not match its installed native wire contract/u);
});

test("every external-gateway closure byte is canonical and mutation-sensitive", () => {
  for (const changedPath of EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2) {
    const changed = externalGatewayImplementationSources.map((record) =>
      record.repoRelativePath === changedPath
        ? { ...record, sourceText: `${record.sourceText}// mutation\n` }
        : record,
    );
    assert.notEqual(
      externalGatewayExecutorClosureDigestFromRecordsV2(changed),
      externalGatewayClosureDigest,
      `${changedPath} mutation must invalidate the closure`,
    );
  }
  assert.throws(
    () =>
      externalGatewayExecutorClosureDigestFromRecordsV2(
        externalGatewayImplementationSources.slice(1),
      ),
    /exactly match/u,
  );
});

test("public gateway closure contains no application or packed Worker paths", () => {
  for (const path of EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2) {
    assert.doesNotMatch(path, /(?:^|\/)apps\/|packed-worker/u);
  }
});

test("Google rich scenarios select v2 caller-owned thinking controls and reject retired v1", () => {
  const scenarios = POST_SDK_RICH_SCENARIOS_V2.filter(
    (scenario) =>
      scenario.cellId.startsWith("google-") &&
      scenario.kind.includes("reasoning"),
  );
  assert.deepEqual(
    scenarios.map((scenario) => ({
      behaviorContractIds: scenario.behaviorContractIds.filter((id) =>
        id.startsWith("behavior.google.generate-content."),
      ),
      parameterValues: scenario.parameterValues.filter((value) =>
        value.parameterId.startsWith("reasoning."),
      ),
    })),
    [
      {
        behaviorContractIds: [
          "behavior.google.generate-content.reasoning.v2",
          "behavior.google.generate-content.include-thoughts.v2",
        ],
        parameterValues: [
          {
            behaviorContractId:
              "behavior.google.generate-content.reasoning.v2",
            parameterId: "reasoning.thinking-budget-tokens",
            value: 256,
          },
          {
            behaviorContractId:
              "behavior.google.generate-content.include-thoughts.v2",
            parameterId: "reasoning.include-thoughts",
            value: true,
          },
        ],
      },
      {
        behaviorContractIds: [
          "behavior.google.generate-content.function-roundtrip.v1",
          "behavior.google.generate-content.reasoning.v2",
          "behavior.google.generate-content.include-thoughts.v2",
          "behavior.google.generate-content.signed-tool-continuation.v1",
        ],
        parameterValues: [
          {
            behaviorContractId:
              "behavior.google.generate-content.reasoning.v2",
            parameterId: "reasoning.thinking-budget-tokens",
            value: 256,
          },
          {
            behaviorContractId:
              "behavior.google.generate-content.include-thoughts.v2",
            parameterId: "reasoning.include-thoughts",
            value: true,
          },
        ],
      },
    ],
  );
  assert.throws(
    () =>
      createPostSdkCurrentConfigManifestV2({
        ...base,
        caseId: "google-rejects-retired-thinking-authority.v2",
        groupId: POST_SDK_GATEWAY_CELLS_V2.find((cell) => cell.id === scenarios[0]!.cellId)!.groupId,
        behaviorContractIds: [
          "behavior.google.generate-content.reasoning.v1",
          "behavior.google.generate-content.include-thoughts.v1",
        ],
      }),
    /behavior is outside the selected compiled operation/,
  );
});

test("every rich scenario is planner-admitted with its sealed current-config parameters", () => {
  const manifests = createPostSdkRichScenarioManifestsV2({
    compiled,
    reviewId: "review.post-sdk.rich-scenarios.test",
    implementationClosureDigest: contentDigest(
      "post-sdk-rich-scenarios-test.v1",
      { closure: "planner-admission" },
    ),
  });
  assert.equal(manifests.length, POST_SDK_RICH_SCENARIOS_V2.length);
  for (const [index, scenario] of POST_SDK_RICH_SCENARIOS_V2.entries()) {
    const plan = planScenarios(manifests[index]!, compiled);
    assert.deepEqual(
      [
        plan.orderedCases[0]?.scenario.minCalls,
        plan.orderedCases[0]?.scenario.maxCalls,
      ],
      [scenario.minCalls, scenario.maxCalls],
      scenario.id,
    );
  }
});
