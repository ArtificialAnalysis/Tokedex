import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { openAiCompatibleHost } from "@tokedex/openai-compatible";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import { buildMatrixCells } from "../matrix/cells.ts";
import { proposeRecordingCover } from "../mock/recording-cover.ts";
import {
  coordinateId,
  addBasicCaptureBindings,
  proposeCoverData,
  recordingCoverPolicy,
} from "../mock/recording-cover-policy.ts";

const history = "behavior.chat.history.v1";

test("Group capabilities gate agent reach without borrowing a sibling Group's tools", () => {
  const runtime = toolFixture();
  const group = runtime.compiled.deploymentGroups[0]!;
  group.capabilities = ["conversation.history"];
  assert.deepEqual(
    requiredKeys(runtime),
    ["one-shot", "transcript-replay-turn1", "transcript-replay-turn2"].sort(),
  );
  const sibling = addResponsesGroup(runtime);
  sibling.capabilities = ["tools.function-roundtrip"];
  const withoutHistory = requiredKeys(runtime);
  assert.ok(withoutHistory.includes("agent-tool"));
  assert.ok(!withoutHistory.includes("agent-seed-summarize"));
  sibling.capabilities.push("conversation.history");
  assert.ok(requiredKeys(runtime).includes("agent-seed-summarize"));
});

// A public id the matrix selects, chosen by which clients its Chat tool turn keeps.
function matrixSlug(select: (clients: readonly string[]) => boolean) {
  const { compiled } = readCatalogue(TEST_CATALOGUE_PATH);
  const cells = buildMatrixCells({
    ...compiled,
    deploymentGroups: [],
  } as Parameters<typeof buildMatrixCells>[0]);
  const slug = [...new Set(cells.map((cell) => cell.slug))].find((slug) =>
    select(
      cells
        .filter(
          (cell) =>
            cell.slug === slug &&
            cell.protocol === "chat-completions" &&
            cell.scenario === "agent-tool-turn",
        )
        .map((cell) => cell.client),
    ),
  );
  assert.ok(slug !== undefined);
  return slug;
}
// Every client, Stirrup included, runs this route's state flows.
const STATE_ROUTE = matrixSlug((clients) => clients.includes("stirrup-agent"));

function fixture(dialect = "openai.chat-completions") {
  const runtime = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  // A compatible host's Group is a direct route with a <maker>/<model> id,
  // which no state route carries.
  const deployment = runtime.compiled.deployments.find(
    (entry) =>
      openAiCompatibleHost(entry.providerId) === undefined &&
      entry.operations.some(
        (operation) => operation.providerDialectId === dialect,
      ),
  )!;
  runtime.compiled.deployments = [deployment];
  const group = structuredClone(runtime.compiled.deploymentGroups[0]!);
  Object.assign(group, {
    enabled: true,
    publicModelId: STATE_ROUTE,
    clientDialectId: dialect,
    deploymentIds: [deployment.deploymentId],
  });
  runtime.compiled.deploymentGroups = [group];
  // Its aliases name Groups this fixture drops.
  delete runtime.compiled.modelGroups;
  deployment.operations = [
    deployment.operations.find((entry) => entry.providerDialectId === dialect)!,
  ];
  deployment.operations[0]!.effectiveBehaviorBindings = [
    { behaviorContractId: history, parameterBindings: [] },
  ];
  delete group.addressable;
  group.discovery.listed = true;
  const { continuationPolicyId, ...native } = deployment.operations[0]!;
  group.operations = [{ ...singleWireOperation(group), ...native }];
  group.clientDialectId = dialect;
  group.continuationPolicyId = continuationPolicyId;
  group.routing.fallbackRules = [];
  return runtime;
}

function toolFixture(dialect = "openai.chat-completions") {
  const runtime = fixture(dialect);
  runtime.compiled.deployments[0]!.operations[0]!.effectiveBehaviorBindings.push(
    {
      behaviorContractId: `behavior.${dialect}.function-roundtrip.v1`,
      parameterBindings: [],
    },
  );
  return runtime;
}

const chatKeys = [
  "one-shot",
  "transcript-replay-turn1",
  "transcript-replay-turn2",
  "agent-seed",
  "agent-summarize",
  "agent-tool",
  "agent-post-tool",
  "agent-finish",
].sort();
const responsesKeys = [
  ...chatKeys,
  "agent-seed-tool",
  "agent-seed-post-tool",
  "agent-seed-summarize",
].sort();

function requiredKeys(
  runtime: ReturnType<typeof fixture>,
  wire = "chat-completions",
) {
  const policy = recordingCoverPolicy(runtime, proposeCoverData(runtime), []);
  assert.ok(policy.required.length > 0);
  assert.ok(policy.required.every((id) => JSON.parse(id)[1] === wire));
  const deployment = runtime.compiled.deployments[0]!;
  for (const key of responsesKeys) {
    const coordinate = {
      provider: deployment.providerId,
      wire,
      model: deployment.upstreamModelId,
      key,
    };
    assert.equal(
      policy.allows(coordinate),
      policy.required.includes(coordinateId(coordinate)),
      `approval and requirement agree for ${key}`,
    );
  }
  return policy.required
    .map((id) => JSON.parse(id))
    .filter(
      ([provider, , , model]) =>
        provider === deployment.providerId &&
        model === deployment.upstreamModelId,
    )
    .map(([, , key]) => key)
    .sort();
}

function addResponsesGroup(runtime: ReturnType<typeof fixture>) {
  const group = structuredClone(runtime.compiled.deploymentGroups[0]!);
  group.groupId = "synthetic-responses";
  group.publicModelId = STATE_ROUTE;
  group.clientDialectId = "openai.responses";
  group.clientDialectId = "openai.responses";
  runtime.compiled.deploymentGroups.push(group);
  return group;
}

test("selected Stirrup tool producer still requires finish and fails when it is deleted", () => {
  const runtime = toolFixture();
  const policy = recordingCoverPolicy(runtime, proposeCoverData(runtime), []);
  const deployment = runtime.compiled.deployments[0]!;
  const finish = coordinateId({
    provider: deployment.providerId,
    wire: "chat-completions",
    model: deployment.upstreamModelId,
    key: "agent-finish",
  });
  assert.ok(policy.required.includes(finish));
  const present = new Set(policy.required);
  assert.deepEqual(policy.check(present), { extras: [], missing: [] });
  present.delete(finish);
  assert.ok(
    policy.check(present).missing.some((message) => message.includes(finish)),
  );
});

test("unknown public client dialect throws even without an assigned native witness or member", () => {
  for (const variant of ["assigned", "cross-only", "no-member"]) {
    const runtime = toolFixture();
    const data = proposeCoverData(runtime);
    const group =
      variant === "assigned"
        ? addResponsesGroup(runtime)
        : runtime.compiled.deploymentGroups[0]!;
    group.clientDialectId = "synthetic.unknown";
    group.clientDialectId = "synthetic.unknown";
    if (variant === "no-member") group.deploymentIds = [];
    assert.throws(
      () =>
        recordingCoverPolicy(
          runtime,
          variant === "assigned" ? data : { assignments: [] },
          [],
        ),
      /unmapped recording-cover dialect synthetic\.unknown/,
      variant,
    );
  }
});

test("public one-shot floor covers unselected models and cross-only Groups without assignments", () => {
  const runtime = fixture();
  const other = structuredClone(runtime.compiled.deployments[0]!);
  other.deploymentId = "synthetic-other";
  other.upstreamModelId = "synthetic-other-model";
  runtime.compiled.deployments.push(other);
  const group = structuredClone(runtime.compiled.deploymentGroups[0]!);
  group.groupId = "synthetic-other";
  group.publicModelId = "synthetic/other";
  group.deploymentIds = [other.deploymentId];
  runtime.compiled.deploymentGroups.push(group);
  const data = proposeCoverData(runtime);
  assert.equal(
    data.assignments.length,
    1,
    "greedy cover selects only one model",
  );
  const expected = runtime.compiled.deployments
    .map((deployment) =>
      coordinateId({
        provider: deployment.providerId,
        wire: "chat-completions",
        key: "one-shot",
        model: deployment.upstreamModelId,
      }),
    )
    .sort();
  const assigned = recordingCoverPolicy(runtime, data, []);
  assert.deepEqual(
    assigned.required.filter((id) => JSON.parse(id)[2] === "one-shot").sort(),
    expected,
  );
  for (const entry of runtime.compiled.deploymentGroups) {
    entry.clientDialectId = "openai.responses";
    entry.clientDialectId = "openai.responses";
  }
  assert.deepEqual(proposeCoverData(runtime).assignments, []);
  const policy = recordingCoverPolicy(runtime, { assignments: [] }, []);
  assert.deepEqual(policy.required.sort(), expected);
  for (const id of expected) {
    const [provider, wire, key, model] = JSON.parse(id);
    assert.ok(policy.allows({ provider, wire, key, model }));
  }
  assert.equal(
    policy
      .check(new Set())
      .missing.filter((line) => line.includes("public basic floor")).length,
    2,
  );
});

test("public floor excludes hidden disabled missing-member and mismatched-operation exposure", () => {
  for (const variant of [
    "disabled",
    "hidden",
    "unlisted",
    "empty-public",
    "disabled-member",
    "missing-member",
    "other-operation",
    "other-native",
    "other-wire",
  ]) {
    const runtime = fixture();
    const group = runtime.compiled.deploymentGroups[0]!;
    if (variant === "disabled") group.enabled = false;
    if (variant === "hidden") group.addressable = false;
    if (variant === "unlisted") group.discovery.listed = false;
    if (variant === "empty-public") group.publicModelId = "";
    if (variant === "disabled-member")
      runtime.compiled.deployments[0]!.enabled = false;
    if (variant === "missing-member") group.deploymentIds = ["missing"];
    if (variant === "other-operation")
      singleWireOperation(group).operationId = "synthetic.other";
    if (variant === "other-native")
      singleWireOperation(group).nativeOperationId = "synthetic.other";
    if (variant === "other-wire")
      singleWireOperation(group).providerDialectId = "openai.responses";
    assert.deepEqual(
      recordingCoverPolicy(runtime, { assignments: [] }, []).required,
      [],
      variant,
    );
  }
});

test("client reach stays within public enabled exact deployment and native operation boundaries", () => {
  for (const variant of [
    "disabled",
    "hidden",
    "unlisted",
    "empty-public",
    "missing-deployment",
    "disabled-deployment",
    "other-model",
    "other-provider",
    "other-wire",
    "other-operation",
    "other-native-operation",
    "different-deployment-wire",
  ]) {
    const runtime = toolFixture();
    const group = addResponsesGroup(runtime);
    if (variant === "disabled") group.enabled = false;
    if (variant === "hidden") group.addressable = false;
    if (variant === "unlisted") group.discovery.listed = false;
    if (variant === "empty-public") group.publicModelId = "";
    if (variant === "missing-deployment") group.deploymentIds = ["missing"];
    if (variant === "other-wire")
      singleWireOperation(group).providerDialectId = "openai.responses";
    if (variant === "other-operation")
      singleWireOperation(group).operationId = "synthetic.other";
    if (variant === "other-native-operation")
      singleWireOperation(group).nativeOperationId = "synthetic.other";
    if (
      [
        "disabled-deployment",
        "other-model",
        "other-provider",
        "different-deployment-wire",
      ].includes(variant)
    ) {
      const other = structuredClone(runtime.compiled.deployments[0]!);
      other.deploymentId = "synthetic-other";
      if (variant === "disabled-deployment") other.enabled = false;
      if (variant === "other-model") other.upstreamModelId = "synthetic-other";
      if (variant === "other-provider") other.providerId = "synthetic-other";
      if (variant === "different-deployment-wire")
        other.operations[0]!.providerDialectId = "openai.responses";
      runtime.compiled.deployments.push(other);
      group.deploymentIds = [other.deploymentId];
    }
    assert.deepEqual(requiredKeys(runtime), chatKeys, variant);
  }
});

test("generic parameter atoms preserve contract identity, omission and scope independence", () => {
  const runtime = fixture();
  const operation = runtime.compiled.deployments[0]!.operations[0]!;
  const definition = runtime.compiled.behaviorContractDefinitions.find(
    (entry) => entry.behaviorContractId === history,
  )!;
  definition.parameterRequirements = [
    { parameterId: "synthetic.mode", required: false },
  ];
  operation.effectiveBehaviorBindings[0]!.parameterBindings = [
    {
      parameterId: "synthetic.mode",
      parameterDomainId: "domain.synthetic.mode",
    },
  ];
  runtime.compiled.parameterDomainDefinitions.push({
    parameterDomainId: "domain.synthetic.mode",
    parameterId: "synthetic.mode",
    bindingScope: { kind: "unscoped" },
    domain: { kind: "enum", values: ["opaque", "omitted"] },
  });
  const second = structuredClone(definition);
  second.behaviorContractId = "behavior.synthetic.other.v1";
  runtime.compiled.behaviorContractDefinitions.push(second);
  operation.effectiveBehaviorBindings.push({
    behaviorContractId: second.behaviorContractId,
    parameterBindings: structuredClone(
      operation.effectiveBehaviorBindings[0]!.parameterBindings,
    ),
  });
  const before = structuredClone(runtime);
  const proposal = proposeRecordingCover(runtime);
  const atoms = Object.values(proposal.obligations).filter(
    (entry) => entry.kind === history,
  );
  assert.deepEqual(
    atoms.map((entry) => entry.parameters),
    [
      { "synthetic.mode": { state: "explicit", value: "omitted" } },
      { "synthetic.mode": { state: "explicit", value: "opaque" } },
      { "synthetic.mode": { state: "omitted" } },
      {},
    ],
  );
  assert.ok(
    atoms.every(
      (entry) =>
        !entry.mapped &&
        entry.capabilityId === definition.capabilityId &&
        entry.semanticOperationId === definition.semanticOperationId,
    ),
  );
  assert.ok(
    Object.values(proposal.obligations).some(
      (entry) => entry.kind === second.behaviorContractId,
    ),
  );
  assert.deepEqual(runtime, before);
  assert.deepEqual(
    proposeRecordingCover(runtime, proposal.proposedAssignments)
      .proposedAssignments,
    proposal.proposedAssignments,
  );
});

test("unresolved registry dependencies prevent otherwise supported native admission", () => {
  const runtime = fixture();
  delete runtime.compiled.modelGroups;
  assert.ok(proposeRecordingCover(runtime).mappedObligationCount > 0);
  runtime.compiled.deployments[0]!.operations[0]!.effectiveBehaviorBindings.push(
    {
      behaviorContractId: "behavior.synthetic.unresolved.v1",
      parameterBindings: [],
    },
  );
  const proposal = proposeRecordingCover(runtime);
  assert.equal(proposal.mappedObligationCount, 0);
  assert.ok(
    Object.values(proposal.obligations).some((atom) => atom.kind === history),
  );
});

test("without an exclusive native public group obligations remain but witnesses are never selected", () => {
  const runtime = fixture();
  const eligible = proposeRecordingCover(runtime);
  assert.ok(eligible.selected.length > 0);
  runtime.compiled.deploymentGroups = [];
  const proposal = proposeRecordingCover(runtime, eligible.proposedAssignments);
  assert.equal(proposal.obligationCount, eligible.obligationCount);
  assert.deepEqual(proposal.selected, []);
  assert.equal(
    proposal.uncoveredObligationIds.length,
    proposal.obligationCount,
  );
  assert.ok(proposal.gaps.some((gap) => gap.reason.includes("exclusive")));
});

test("a basic cover atom sends only what the member's public Group admits", () => {
  const model = "fixture-openai-responses-native";
  const basicAtom = (runtime: ReturnType<typeof readCatalogue>) => {
    const proposal = proposeRecordingCover(runtime);
    const candidate = proposal.nativeBasicCandidates.find(
      (entry) =>
        JSON.parse(entry.witnessId).model === model &&
        JSON.parse(entry.witnessId).dialect === "openai.responses",
    );
    assert.ok(candidate);
    assert.equal(candidate.obligationIds.length, 1);
    return proposal.obligations[candidate.obligationIds[0]!]!.parameters;
  };
  const runtime = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  assert.deepEqual(basicAtom(runtime), {
    "reasoning.effort": { state: "explicit", value: "low" },
  });
  const deployment = runtime.compiled.deployments.find(
    (entry) =>
      entry.upstreamModelId === model &&
      entry.operations.some(
        (operation) => operation.providerDialectId === "openai.responses",
      ),
  )!;
  const group = runtime.compiled.deploymentGroups.find(
    (entry) =>
      entry.clientDialectId === "openai.responses" &&
      entry.deploymentIds.includes(deployment.deploymentId),
  )!;
  group.capabilities = group.capabilities.filter(
    (capability) => capability !== "reasoning.control",
  );
  assert.deepEqual(basicAtom(runtime), {});
  const data = addBasicCaptureBindings(runtime, { assignments: [] }, [
    { groupId: group.groupId, deploymentId: deployment.deploymentId },
  ]);
  assert.deepEqual(data.assignments[0]!.atoms, [
    ["responses", "openai.responses.create", "basic-response", {}],
  ]);
});
