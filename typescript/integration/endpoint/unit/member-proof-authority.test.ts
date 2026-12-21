import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";

import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import { deriveGroupOperationFidelity } from "@tokedex/provider-configuration/compiler";

import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { createInstalledCompiledGatewayAuthority } from "../targets/compiled-gateway-dist.ts";
import {
  memberProofAuthority,
  memberProofGroup,
  memberProofRoute,
} from "../targets/member-proof-authority.ts";

type Group = CatalogueRuntime["compiled"]["deploymentGroups"][number];

/** The shipped authority, read inside each case. */
function proofSetup() {
  const expected = readCatalogue() as unknown as CatalogueRuntime;
  const installed = createInstalledCompiledGatewayAuthority();
  const listed = expected.compiled.deploymentGroups.filter(
    (group) =>
      group.enabled &&
      group.discovery.listed === true &&
      group.addressable !== false,
  );
  const memberOperation = (group: Group, deploymentId: string) =>
    expected.compiled.deployments
      .find((entry) => entry.deploymentId === deploymentId)!
      .operations.find(
        (entry) => entry.operationId === singleWireOperation(group).operationId,
      )!;
  const projectionOf = (group: Group) =>
    expected.registries.projectionContract.contracts.find(
      (entry) =>
        entry.projectionContractId ===
          group.projectionContract.projectionContractId &&
        entry.projectionContractVersion ===
          group.projectionContract.projectionContractVersion,
    )!;
  const projected = (group: Group, deploymentId: string) => {
    const { authority } = memberProofAuthority(
      installed,
      expected,
      deploymentId,
      group.clientDialectId,
      group.groupId,
    );
    const compiled = (authority as { input: CatalogueRuntime["compiled"] })
      .input;
    return singleWireOperation(
      compiled.deploymentGroups.find(
        (entry) => entry.groupId === group.groupId,
      )!,
    );
  };
  return { expected, listed, memberOperation, projectionOf, projected };
}

test("a Group whose members disagree projects each member with the fidelity derived from it alone", () => {
  const { expected, listed, memberOperation, projectionOf, projected } =
    proofSetup();
  // Select on the default each member derives under the Group's projection:
  // stored defaults can differ while the projection makes them agree.
  const group = listed.find(
    (candidate) =>
      candidate.deploymentIds.every(
        (id) =>
          memberProofGroup(
            expected.compiled,
            id,
            candidate.clientDialectId,
            candidate.groupId,
          ) !== undefined,
      ) &&
      new Set(
        candidate.deploymentIds.map(
          (id) =>
            deriveGroupOperationFidelity(
              [memberOperation(candidate, id)],
              projectionOf(candidate),
            ).fidelityAdmission.defaultMode,
        ),
      ).size > 1,
  );
  assert.ok(group, "no listed Group whose members' fidelity defaults differ");
  const admissions = group.deploymentIds.map((deploymentId) => {
    const operation = projected(group, deploymentId);
    const derived = deriveGroupOperationFidelity(
      [memberOperation(group, deploymentId)],
      projectionOf(group),
    );
    assert.deepEqual(operation.fidelityAdmission, derived.fidelityAdmission);
    assert.deepEqual(
      operation.reviewedDegradationApprovals,
      derived.reviewedDegradationApprovals,
    );
    return operation.fidelityAdmission.defaultMode;
  });
  assert.ok(new Set(admissions).size > 1, admissions.join(", "));
});

test("a member whose continuation domain differs from its Group's projects with its own domain", () => {
  const runtime = structuredClone(
    readCatalogue(TEST_CATALOGUE_PATH),
  ) as unknown as CatalogueRuntime;
  const dialect = "google.generate-content";
  const group = runtime.compiled.deploymentGroups.find(
    (candidate) =>
      candidate.clientDialectId === dialect &&
      memberProofGroup(
        runtime.compiled,
        candidate.deploymentIds[0]!,
        dialect,
        candidate.groupId,
      ) !== undefined,
  );
  assert.ok(group, "no proof-eligible Group on the native Gemini dialect");
  const deploymentId = group.deploymentIds[0]!;
  const operation = runtime.compiled.deployments
    .find((entry) => entry.deploymentId === deploymentId)!
    .operations.find(
      (entry) =>
        entry.operationId === singleWireOperation(group).operationId &&
        entry.nativeOperationId ===
          singleWireOperation(group).nativeOperationId,
    )!;
  // As a second host's member does in a Group whose first member is another host.
  operation.continuationDomainId = "vertex.generate-content.conversation";
  assert.notEqual(
    singleWireOperation(group).continuationDomainId,
    operation.continuationDomainId,
  );
  const proof = memberProofRoute(runtime, deploymentId, dialect, group.groupId);
  assert.equal(
    singleWireOperation(proof).continuationDomainId,
    operation.continuationDomainId,
  );
});

test("a pinned member cannot use another Group when its provider is unavailable", () => {
  const runtime = structuredClone(
    readCatalogue(TEST_CATALOGUE_PATH),
  ) as unknown as CatalogueRuntime;
  const group = runtime.compiled.deploymentGroups.find(
    (candidate) =>
      memberProofGroup(
        runtime.compiled,
        candidate.deploymentIds[0]!,
        singleWireOperation(candidate).providerDialectId,
        candidate.groupId,
      ) !== undefined,
  );
  assert.ok(group);
  const other = runtime.compiled.deploymentGroups.find(
    (candidate) => candidate.groupId !== group.groupId,
  );
  assert.ok(other);
  group.routing.whenUnavailableGroupId = other.groupId;
  const member = group.deploymentIds[0]!;
  const proof = memberProofRoute(
    runtime,
    member,
    singleWireOperation(group).providerDialectId,
    group.groupId,
  );
  assert.deepEqual(proof.deploymentIds, [member]);
  assert.ok(!Object.hasOwn(proof.routing, "whenUnavailableGroupId"));
  assert.equal(group.routing.whenUnavailableGroupId, other.groupId);
});

test("a one-member Group projects with its own stored fidelity, as before", () => {
  const { expected, listed, projected } = proofSetup();
  const singles = listed
    .filter(
      (group) =>
        group.deploymentIds.length === 1 &&
        memberProofGroup(
          expected.compiled,
          group.deploymentIds[0]!,
          group.clientDialectId,
          group.groupId,
        ) !== undefined,
    )
    .slice(0, 5);
  assert.ok(singles.length > 0);
  for (const group of singles) {
    const operation = projected(group, group.deploymentIds[0]!);
    assert.deepEqual(
      operation.fidelityAdmission,
      singleWireOperation(group).fidelityAdmission,
      group.groupId,
    );
    assert.deepEqual(
      operation.reviewedDegradationApprovals,
      singleWireOperation(group).reviewedDegradationApprovals,
      group.groupId,
    );
  }
});

test("a member on a provider dialect no client speaks is proved through its one lane, and only that lane", () => {
  const member = {
    deploymentId: "fixture-converse-member",
    enabled: true,
    operations: [
      {
        operationId: "chat.completions",
        nativeOperationId: "bedrock.converse.create",
        providerDialectId: "bedrock.converse",
      },
    ],
  };
  const group = (clientDialectId: string) => ({
    groupId: `fixture-converse-${clientDialectId}`,
    publicModelId: "fixture/converse-model",
    clientDialectId,
    enabled: true,
    discovery: { listed: true },
    deploymentIds: [member.deploymentId],
    operations: [
      {
        operationId: "chat.completions",
        nativeOperationId: "bedrock.converse.create",
        providerDialectId: "bedrock.converse",
      },
    ],
  });
  const compiled = (clientDialects: string[]) =>
    ({
      deployments: [member],
      deploymentGroups: clientDialects.map(group),
    }) as unknown as CatalogueRuntime["compiled"];
  assert.equal(
    memberProofGroup(
      compiled(["openai.chat-completions", "openai.responses"]),
      member.deploymentId,
      "bedrock.converse",
    )?.groupId,
    "fixture-converse-openai.responses",
  );
  // Another client dialect does not stand in for the lane.
  assert.equal(
    memberProofGroup(
      compiled(["openai.chat-completions"]),
      member.deploymentId,
      "bedrock.converse",
    ),
    undefined,
  );
  // The lane is not a client dialect of its own for this member.
  assert.equal(
    memberProofGroup(
      compiled(["openai.responses"]),
      member.deploymentId,
      "openai.responses",
    ),
    undefined,
  );
});
