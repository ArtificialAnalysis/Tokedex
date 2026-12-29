import { memberSlice, singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import assert from "node:assert/strict";
import { test } from "vitest";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import {
  createPostSdkOfflinePublicTextStreamInventoryV2,
  postSdkEndpointMembersV2,
  postSdkSkippedGroupsV2,
} from "./offline-public-text-stream-inventory-v2.js";
import { createPostSdkOfflinePublicRichInventoryV2 } from "./offline-public-rich-inventory-v2.js";

const inventory = () => createPostSdkOfflinePublicTextStreamInventoryV2(COMPILED_PROVIDER_CONFIGURATION);
// Stated here, not read from the inventory's own constant.
const REVIEWED_CLIENT_DIALECTS = ["anthropic.messages", "openai.chat-completions", "openai.responses"];
const SUPPORTED_PROVIDER_DIALECTS = ["anthropic.messages", "google.generate-content", "openai.chat-completions", "openai.responses"];
const capabilityByBehavior = new Map(COMPILED_PROVIDER_CONFIGURATION.behaviorContractDefinitions.map((definition) => [
  definition.behaviorContractId,
  definition.capabilityId,
]));

// The first deployment of each distinct endpoint in a Group: deployments of one
// endpoint share one. A member that signs each request has no offline cell.
function endpointMembers(group: (typeof COMPILED_PROVIDER_CONFIGURATION.deploymentGroups)[number]) {
  const endpoints = new Set<string>();
  return group.deploymentIds.filter((id) => {
    const deployment = COMPILED_PROVIDER_CONFIGURATION.deployments.find((entry) => entry.deploymentId === id)!;
    if (deployment.operations.some((operation) => ["aws-sigv4", "oauth2-jwt-bearer"].includes(operation.authProfile?.type ?? ""))) return false;
    const endpointId = deployment.endpointId;
    if (endpoints.has(endpointId)) return false;
    endpoints.add(endpointId);
    return true;
  });
}

// A member keeps its Group's id when it is the Group's one endpoint, or the
// one among several that needs no tenant slot.
const keepsGroupId = (deploymentId: string, members: readonly string[]) => {
  const slotFree = members.filter((id) => Object.keys(COMPILED_PROVIDER_CONFIGURATION.deployments.find((entry) => entry.deploymentId === id)!.slotResolverRefs ?? {}).length === 0);
  return members.length === 1 || (slotFree.length === 1 && slotFree[0] === deploymentId);
};

test("offline public text/stream inventory covers every reviewed public Group deterministically", () => {
  const first = inventory();
  const second = inventory();
  assert.deepEqual(first, second);
  const expected = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups
    .filter((group) => group.enabled && group.discovery.listed
      && REVIEWED_CLIENT_DIALECTS.includes(group.clientDialectId))
    .flatMap((group) => endpointMembers(group).flatMap((deploymentId, _, members) => {
      const slice = memberSlice(group, COMPILED_PROVIDER_CONFIGURATION.deployments.find((entry) => entry.deploymentId === deploymentId)!);
      if (!SUPPORTED_PROVIDER_DIALECTS.includes(slice.providerDialectId)) return [];
      const id = keepsGroupId(deploymentId, members) ? group.groupId : `${group.groupId}.${deploymentId}`;
      return [
        `${id}.buffered`,
        ...slice.effectiveBehaviorBindings.some((binding) => capabilityByBehavior.get(binding.behaviorContractId) === "streaming.lifecycle")
          ? [`${id}.streamed`]
          : [],
      ];
    }));
  assert.ok(expected.length > 0);
  assert.deepEqual(first.map((cell) => cell.id).sort(), expected.sort());
  for (const dialect of REVIEWED_CLIENT_DIALECTS) {
    assert.ok(first.some((cell) => cell.clientDialectId === dialect), dialect);
  }
  for (const cell of first) {
    const group = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.find((entry) => entry.groupId === cell.groupId)!;
    const prefix = keepsGroupId(cell.deploymentId, endpointMembers(group)) ? cell.groupId : `${cell.groupId}.${cell.deploymentId}`;
    assert.equal(cell.id, `${prefix}.${cell.stream ? "streamed" : "buffered"}`);
    assert.ok(cell.deploymentId.length > 0);
    assert.ok(cell.canonicalModelId.length > 0);
    assert.ok(cell.publicModelId.length > 0);
    assert.ok(cell.upstreamModelId.length > 0);
    assert.ok(cell.providerDialectId.length > 0);
  }
  for (const groupId of new Set(first.map((cell) => cell.groupId))) {
    const group = COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.find((entry) => entry.groupId === groupId)!;
    for (const deploymentId of endpointMembers(group)) {
      const slice = memberSlice(group, COMPILED_PROVIDER_CONFIGURATION.deployments.find((entry) => entry.deploymentId === deploymentId)!);
      if (!SUPPORTED_PROVIDER_DIALECTS.includes(slice.providerDialectId)) continue;
      const admitsStreaming = slice.effectiveBehaviorBindings.some((binding) => capabilityByBehavior.get(binding.behaviorContractId) === "streaming.lifecycle");
      assert.deepEqual(first.filter((cell) => cell.deploymentId === deploymentId && cell.groupId === groupId).map((cell) => cell.stream), admitsStreaming ? [false, true] : [false]);
    }
  }
});

test("a Group on a provider dialect the suite has no fixtures for is skipped by both inventories and named with its reason", () => {
  const [{ groupId, deploymentId }] = inventory() as [ReturnType<typeof inventory>[number]];
  const served = COMPILED_PROVIDER_CONFIGURATION.deployments.find((entry) => entry.deploymentId === deploymentId)!;
  const privateMember = { ...served, deploymentId: "fixture-private", operations: served.operations.map((operation) => ({ ...operation, providerDialectId: "fixture.private-wire" })) };
  const compiled = {
    ...COMPILED_PROVIDER_CONFIGURATION,
    deployments: [...COMPILED_PROVIDER_CONFIGURATION.deployments, privateMember],
    deploymentGroups: COMPILED_PROVIDER_CONFIGURATION.deploymentGroups.map((group) => (
      group.groupId === groupId ? { ...group, deploymentIds: [privateMember.deploymentId], operations: [{ ...singleWireOperation(group), providerDialectId: "fixture.private-wire" }] } : group
    )),
  };
  assert.deepEqual(createPostSdkOfflinePublicTextStreamInventoryV2(compiled), inventory().filter((cell) => cell.groupId !== groupId));
  assert.ok(!createPostSdkOfflinePublicRichInventoryV2(compiled).some((cell) => cell.groupId === groupId));
  assert.deepEqual(postSdkSkippedGroupsV2(compiled).filter((skip) => skip.groupId === groupId),
    [{ groupId, providerDialectId: "fixture.private-wire", reason: "unsupported-provider-dialect" }]);
});

test("one member per endpoint is selected, and a member that signs each request has no offline cell", () => {
  const keyed = { endpointId: "fixture-endpoint", operations: [{ authProfile: { type: "api-key" } }] };
  const deployments = new Map<string, { endpointId: string; operations?: readonly object[] }>([
    ["fixture-first", keyed],
    ["fixture-same-endpoint", keyed],
    ["fixture-signed", { endpointId: "fixture-signed-endpoint", operations: [{ authProfile: { type: "aws-sigv4" } }] }],
    ["fixture-other", { endpointId: "fixture-other-endpoint" }],
  ]);
  assert.deepEqual(postSdkEndpointMembersV2([...deployments.keys(), "fixture-missing"], deployments), [
    "fixture-first",
    "fixture-other",
    "fixture-missing",
  ]);
});

test("a member that exchanges its credential for a token has no offline cell either", () => {
  const deployments = new Map<string, { endpointId: string; operations?: readonly object[] }>([
    ["fixture-keyed", { endpointId: "fixture-keyed-endpoint", operations: [{ authProfile: { type: "api-key" } }] }],
    ["fixture-exchanged", { endpointId: "fixture-exchanged-endpoint", operations: [{ authProfile: { type: "oauth2-jwt-bearer" } }] }],
  ]);
  assert.deepEqual(postSdkEndpointMembersV2([...deployments.keys()], deployments), ["fixture-keyed"]);
});
