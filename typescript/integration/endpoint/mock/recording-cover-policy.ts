import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import type { JsonValue } from "@tokedex/provider-configuration";
import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import { canonicalJson } from "@tokedex/provider-configuration";
import { thinkingVariantKey } from "@tokedex/llm-replay";
import {
  proposeRecordingCover,
  type RecordingWitness,
} from "./recording-cover.ts";
import { COMPILED_NATIVE_WIRES } from "./providers.ts";
import { staticLimitation } from "../matrix/static-limitations.ts";
import { SCENARIOS } from "../matrix/dimensions.ts";
import { FINISH_TOOL_CLIENTS } from "../config/client-tools.ts";
import {
  buildMatrixCells,
  isCompactionScenario,
  type MatrixCell,
} from "../matrix/cells.ts";
import { cellFixtureKeys } from "./scope.ts";
import { knownRequestControls } from "./member-admission.ts";
import {
  groupContextWindowTokens,
  groupDeployments,
  replayUnready,
  type CompiledAuthorityDocument,
  type CompiledAuthorityGroup,
} from "../targets/compiled-route.ts";
import {
  copilotEffortUnadmitted,
  copilotEffortUnbound,
  customToolUnadmitted,
} from "./copilot-admission.ts";
import {
  classifyExchange,
  requiresToolRoundtrip,
  NON_AGENT_KEYS,
  AGENT_TOOL_KEYS,
  COMPACTION_KEYS,
  TOOL_ROUNDTRIP_KEYS,
} from "./classify.ts";
import {
  COMPACTION_SEED_MARKER,
  COMPACTION_TOOL_SEED_MARKER,
  TOOL_MARKER,
} from "../config/markers.ts";
import {
  CODEX_SUMMARIZER_MARKER,
  CODEX_SUMMARY_MARKER,
  STIRRUP_BRIDGE_MARKER,
} from "./client-markers.ts";

// Ask the classifier which keys belong to Codex's padding-only seed protocol.
const codexSeedKeys = new Set<string | undefined>(
  [
    [COMPACTION_TOOL_SEED_MARKER],
    [COMPACTION_TOOL_SEED_MARKER, CODEX_SUMMARY_MARKER],
    [COMPACTION_TOOL_SEED_MARKER, CODEX_SUMMARIZER_MARKER],
  ].map((texts) =>
    classifyExchange("responses", {
      input: texts.map((content) => ({ role: "user", content })),
    }),
  ),
);
const finishKey = classifyExchange("responses", {
  input: STIRRUP_BRIDGE_MARKER,
  tools: [{ type: "function", name: "finish" }],
});
const textSeedKey = classifyExchange("responses", {
  input: COMPACTION_SEED_MARKER,
});
const postToolKey = classifyExchange("responses", {
  input: [
    { role: "user", content: TOOL_MARKER },
    { type: "function_call_output", call_id: "probe", output: TOOL_MARKER },
  ],
});

function clientProduces(key: string, client: string) {
  if (codexSeedKeys.has(key)) return client === "codex-cli";
  const finishes = FINISH_TOOL_CLIENTS.includes(client);
  if (key === finishKey) return finishes;
  // Codex seeds with a tool; Stirrup embeds filler in the tool prompt. A
  // finish-tool client finishes after tool output instead of sending a plain
  // post-tool turn.
  if (key === textSeedKey)
    return client !== "codex-cli" && client !== "stirrup-agent";
  return key !== postToolKey || !finishes;
}

export function keysForScenario(scenario: string) {
  switch (scenario) {
    case "agent-native-compaction":
      return COMPACTION_KEYS;
    case "agent-tool-turn":
      return AGENT_TOOL_KEYS;
    case "non-agent-one-shot":
      return NON_AGENT_KEYS.filter((key) => key === "one-shot");
    case "non-agent-transcript-replay":
    case "non-agent-native-continuation":
      return NON_AGENT_KEYS.filter((key) => key !== "one-shot");
    default:
      throw new Error(`unmapped recording-cover scenario ${scenario}`);
  }
}

// Scenario declarations own membership. Only protocol-specific ownership is
// selected here: Codex reads padding; Stirrup advertises the finish tool.
const scenarioProducers = SCENARIOS.map((scenario) => ({
  scenario: scenario.id,
  producers: new Map(
    keysForScenario(scenario.id).map((key) => [
      key,
      scenario.clients.filter((client) => clientProduces(key, client)),
    ]),
  ),
}));

function nativeWire(dialect: string) {
  const wire = COMPILED_NATIVE_WIRES[dialect];
  if (typeof wire !== "string")
    throw new Error(`unmapped recording-cover dialect ${dialect}`);
  return wire;
}

interface ListedGroupFacts {
  readonly groupId: string;
  readonly enabled: boolean;
  readonly addressable?: false | undefined;
  readonly discovery?: { readonly listed?: boolean };
  readonly publicModelId: string;
  readonly operations: readonly { readonly providerDialectId: string }[];
}

function listedPublicGroup(group: ListedGroupFacts) {
  return (
    group.enabled &&
    group.addressable !== false &&
    group.discovery?.listed === true &&
    Boolean(group.publicModelId)
  );
}

/** A listed public Group the recording cover leaves out, and why. */
export interface UncoveredGroup {
  readonly groupId: string;
  readonly providerDialectId: string;
  readonly reason: "unserved-provider-wire";
}

/**
 * The listed public Groups whose provider wire the loopback double does not
 * serve (Cohere's cohere.chat): the cover skips them, and this names each one
 * with its reason.
 */
export function uncoveredGroups(
  groups: readonly ListedGroupFacts[],
): readonly UncoveredGroup[] {
  return groups
    .filter(
      (group) =>
        listedPublicGroup(group) &&
        typeof COMPILED_NATIVE_WIRES[
          singleWireOperation(group).providerDialectId
        ] !== "string",
    )
    .map((group) => ({
      groupId: group.groupId,
      providerDialectId: singleWireOperation(group).providerDialectId,
      reason: "unserved-provider-wire" as const,
    }));
}

function publicExposures(runtime: CatalogueRuntime) {
  return runtime.compiled.deploymentGroups.flatMap((group) => {
    if (!listedPublicGroup(group)) return [];
    // Named by uncoveredGroups.
    if (
      typeof COMPILED_NATIVE_WIRES[
        singleWireOperation(group).providerDialectId
      ] !== "string"
    )
      return [];
    // Validate even Groups that have no native cover assignment or member.
    nativeWire(group.clientDialectId);
    nativeWire(singleWireOperation(group).providerDialectId);
    return runtime.compiled.deployments
      .filter(
        (deployment) =>
          group.deploymentIds.includes(deployment.deploymentId) &&
          deployment.enabled &&
          // Replay leaves a replay-unready member unready, so it records nothing.
          !replayUnready(deployment) &&
          deployment.operations.some(
            (operation) =>
              operation.providerDialectId ===
                singleWireOperation(group).providerDialectId &&
              operation.operationId ===
                singleWireOperation(group).operationId &&
              operation.nativeOperationId ===
                singleWireOperation(group).nativeOperationId,
          ),
      )
      .map((deployment) => ({
        group,
        deployment,
        contextWindowTokens: groupContextWindowTokens(
          runtime.compiled as CompiledAuthorityDocument,
          group as CompiledAuthorityGroup,
        ),
        route: {
          deployments: groupDeployments(
            runtime.compiled as CompiledAuthorityDocument,
            group as CompiledAuthorityGroup,
          ),
        },
      }));
  });
}

/** Agent scenarios need the tool roundtrip; the matrix holds compaction cells unavailable without a route window. */
function scenarioReachable(
  scenario: string,
  group: ReturnType<typeof publicExposures>[number]["group"],
  contextWindowTokens: number | undefined,
) {
  if (isCompactionScenario(scenario) && contextWindowTokens === undefined)
    return false;
  return (
    !scenario.startsWith("agent-") ||
    group.capabilities?.includes("tools.function-roundtrip") === true
  );
}

/** Static limitations, and refusals the Group gives at either fidelity, record nothing. */
function runnable(
  client: string,
  scenario: string,
  key: string,
  { group, route, deployment }: ReturnType<typeof publicExposures>[number],
) {
  const cell = {
    client,
    protocol: nativeWire(group.clientDialectId),
    scenario,
    fidelity: "strict" as const,
  };
  const bestEffort = { ...cell, fidelity: "best_effort" as const };
  // A tool-free turn may reach a different member than the turn that called a tool.
  // Check the controls on this client's request before requiring that member's recording.
  const needsTools =
    requiresToolRoundtrip(key) ||
    knownRequestControls(cell, key, undefined)?.tools !== undefined;
  if (
    needsTools &&
    !route.deployments.some(
      (member) =>
        member.deploymentId === deployment.deploymentId &&
        member.capabilities.includes("tools.function-roundtrip"),
    )
  )
    return false;
  return (
    !staticLimitation({
      ...cell,
      slug: group.publicModelId,
    }) &&
    !customToolUnadmitted(cell, route) &&
    !copilotEffortUnadmitted(bestEffort, route) &&
    !copilotEffortUnbound(bestEffort, route)
  );
}

function exposureServes(
  { group, deployment }: ReturnType<typeof publicExposures>[number],
  witness: RecordingWitness,
  atom: {
    operation: string;
    nativeOperation: string;
    capabilityId: string | null;
  },
) {
  return (
    group.clientDialectId === group.clientDialectId &&
    singleWireOperation(group).providerDialectId === witness.dialect &&
    singleWireOperation(group).operationId === atom.operation &&
    singleWireOperation(group).nativeOperationId === atom.nativeOperation &&
    deployment.providerId === witness.provider &&
    deployment.upstreamModelId === witness.model &&
    (atom.capabilityId === null ||
      group.capabilities?.includes(atom.capabilityId) === true)
  );
}

type SelectedCell = Pick<
  MatrixCell,
  "slug" | "protocol" | "scenario" | "client"
>;

const selectedKey = (cell: SelectedCell, key: string) =>
  JSON.stringify([cell.slug, cell.protocol, cell.scenario, cell.client, key]);

/** Every fixture key each cell sends, as reachableKeys looks it up. */
function selectedKeys(cells: readonly SelectedCell[]): ReadonlySet<string> {
  return new Set(
    cells.flatMap((cell) =>
      cellFixtureKeys(cell).map((key) => selectedKey(cell, key)),
    ),
  );
}

function reachableKeys(
  exposures: ReturnType<typeof publicExposures>,
  witness: RecordingWitness,
  atom: {
    operation: string;
    nativeOperation: string;
    capabilityId: string | null;
  },
  selected?: ReadonlySet<string>,
) {
  const keys = new Set<string>();
  for (const exposure of exposures) {
    if (!exposureServes(exposure, witness, atom)) continue;
    const { group, contextWindowTokens } = exposure;
    for (const { scenario, producers } of scenarioProducers) {
      if (!scenarioReachable(scenario, group, contextWindowTokens)) continue;
      for (const [key, clients] of producers)
        if (
          clients.some(
            (client) =>
              runnable(client, scenario, key, exposure) &&
              (selected === undefined ||
                selected.has(
                  selectedKey(
                    {
                      slug: group.publicModelId,
                      protocol: nativeWire(group.clientDialectId),
                      scenario,
                      client,
                    },
                    key,
                  ),
                )),
          )
        )
          keys.add(key);
    }
  }
  return keys;
}

export interface RecordingCoordinate {
  provider: string;
  wire: string;
  key: string;
  model: string;
}
export interface RecordingRetention extends RecordingCoordinate {
  cells: string[];
  requiresReasoning?: true;
}
export interface RecordingCoverData {
  assignments: {
    witness: RecordingWitness;
    atoms: [string, string, string, JsonValue][];
  }[];
}
export const coordinateId = (entry: RecordingCoordinate) =>
  JSON.stringify([entry.provider, entry.wire, entry.key, entry.model]);

/** Scenario intents, not model facts. Effort-specific evidence remains advisory. */
export function scenarioKeys(atom: {
  kind: string;
  capabilityId: string | null;
}) {
  if (
    atom.kind === "basic-response" ||
    atom.capabilityId === "reasoning.control" ||
    atom.capabilityId === "streaming.lifecycle"
  )
    return ["one-shot"];
  if (atom.capabilityId === "conversation.history")
    return [
      "transcript-replay-turn1",
      "transcript-replay-turn2",
      "agent-seed",
      "agent-summarize",
      "agent-seed-summarize",
    ];
  if (atom.capabilityId === "tools.function-roundtrip")
    return TOOL_ROUNDTRIP_KEYS;
  return [];
}

const atomKey = (atom: {
  operation: string;
  nativeOperation: string;
  kind: string;
  parameters: JsonValue;
}) =>
  canonicalJson([
    atom.operation,
    atom.nativeOperation,
    atom.kind,
    atom.parameters,
  ]);

type RecordingCoverProposal = ReturnType<typeof proposeRecordingCover>;

function persistedAssignments(
  initial: RecordingCoverProposal,
  data: RecordingCoverData,
) {
  return data.assignments.flatMap(({ witness, atoms }) => {
    const ids = new Set(atoms.map((atom) => canonicalJson(atom)));
    return [...ids].map((key) => {
      const match = Object.entries(initial.obligations)
        .filter(
          ([, atom]) =>
            atom.provider === witness.provider &&
            atom.dialect === witness.dialect &&
            key === atomKey(atom),
        )
        .map(([obligationId]) => obligationId)[0];
      return {
        obligationId:
          match ?? `retired:${canonicalJson({ ...witness })}:${key}`,
        witnessId: canonicalJson({ ...witness }),
      };
    });
  });
}

/** Extra model-bound basic bindings do not compete for generic capability cover. */
function partitionAssignments(
  runtime: CatalogueRuntime,
  data: RecordingCoverData,
  initial: RecordingCoverProposal,
) {
  const primary: ReturnType<typeof persistedAssignments> = [];
  const basic: ReturnType<typeof persistedAssignments> = [];
  const stale: ReturnType<typeof persistedAssignments> = [];
  const seen = new Set<string>();
  const pairs = new Set<string>();
  const exposures = publicExposures(runtime);
  for (const assignment of persistedAssignments(initial, data)) {
    const atom = initial.obligations[assignment.obligationId];
    if (!seen.has(assignment.obligationId) || atom?.kind !== "basic-response") {
      primary.push(assignment);
      seen.add(assignment.obligationId);
      pairs.add(canonicalJson(assignment));
      continue;
    }
    const pair = canonicalJson(assignment);
    if (pairs.has(pair)) throw new Error("Duplicate basic capture binding");
    pairs.add(pair);
    const witness = JSON.parse(assignment.witnessId) as RecordingWitness;
    const valid =
      initial.nativeBasicCandidates.some(
        (candidate) =>
          candidate.witnessId === assignment.witnessId &&
          candidate.obligationIds.includes(assignment.obligationId),
      ) &&
      exposures.some(
        ({ group, deployment }) =>
          group.clientDialectId === witness.dialect &&
          singleWireOperation(group).providerDialectId === witness.dialect &&
          singleWireOperation(group).operationId === atom.operation &&
          singleWireOperation(group).nativeOperationId ===
            atom.nativeOperation &&
          deployment.providerId === witness.provider &&
          deployment.upstreamModelId === witness.model,
      );
    (valid ? basic : stale).push(assignment);
  }
  return { primary, basic, stale };
}

export function proposeCoverData(
  runtime: CatalogueRuntime,
  seeds: readonly RecordingWitness[] = [],
  existing?: RecordingCoverData,
): RecordingCoverData {
  const persisted = existing
    ? partitionAssignments(runtime, existing, proposeRecordingCover(runtime))
    : undefined;
  const proposal = proposeRecordingCover(
    runtime,
    persisted?.primary ?? [],
    seeds,
  );
  const groups = new Map<string, RecordingCoverData["assignments"][number]>();
  for (const assignment of [
    ...proposal.proposedAssignments,
    ...(persisted?.basic ?? []),
  ]) {
    const witness = JSON.parse(assignment.witnessId) as RecordingWitness;
    const group = groups.get(assignment.witnessId) ?? { witness, atoms: [] };
    const atom = proposal.obligations[assignment.obligationId]!;
    group.atoms.push([
      atom.operation,
      atom.nativeOperation,
      atom.kind,
      atom.parameters,
    ]);
    groups.set(assignment.witnessId, group);
  }
  return { assignments: [...groups.values()] };
}

/** Operator-selected bindings add no evidence and never reassign generic cover. */
export function addBasicCaptureBindings(
  runtime: CatalogueRuntime,
  data: RecordingCoverData,
  bindings: readonly { groupId: string; deploymentId: string }[],
): RecordingCoverData {
  const result = structuredClone(data);
  const initial = proposeRecordingCover(runtime);
  for (const binding of bindings) {
    const exposure = publicExposures(runtime).find(
      ({ group, deployment }) =>
        group.groupId === binding.groupId &&
        deployment.deploymentId === binding.deploymentId &&
        group.clientDialectId === singleWireOperation(group).providerDialectId,
    );
    if (!exposure)
      throw new Error(
        "basic capture binding has no exact enabled native public exposure",
      );
    const { group, deployment } = exposure;
    const witness = {
      provider: deployment.providerId,
      dialect: group.clientDialectId,
      model: deployment.upstreamModelId,
    };
    const candidate = initial.nativeBasicCandidates.find(
      (candidate) => candidate.witnessId === canonicalJson(witness),
    );
    const obligation = candidate?.obligationIds
      .map((id) => initial.obligations[id]!)
      .find(
        (atom) =>
          atom.operation === singleWireOperation(group).operationId &&
          atom.nativeOperation === singleWireOperation(group).nativeOperationId,
      );
    if (!obligation)
      throw new Error("basic capture binding has no reviewed basic obligation");
    const atom: RecordingCoverData["assignments"][number]["atoms"][number] = [
      obligation.operation,
      obligation.nativeOperation,
      obligation.kind,
      obligation.parameters,
    ];
    const existing = result.assignments.find(
      (entry) => canonicalJson({ ...entry.witness }) === canonicalJson(witness),
    );
    if (existing) {
      if (
        !existing.atoms.some(
          (value) => canonicalJson(value) === canonicalJson(atom),
        )
      )
        existing.atoms.push(atom);
    } else result.assignments.push({ witness, atoms: [atom] });
  }
  return result;
}

/** Assignments authorize scenario rows; every public exposure also has a basic floor. */
export function recordingCoverPolicy(
  runtime: CatalogueRuntime,
  data: RecordingCoverData,
  protectedRetentions: readonly RecordingRetention[],
) {
  const exposures = publicExposures(runtime);
  const selectedCellKeys = selectedKeys(
    buildMatrixCells({
      ...runtime.compiled,
      deploymentGroups: exposures.map(({ group }) => group),
    } as CompiledAuthorityDocument),
  );
  const retainedWorkflowKeys = selectedKeys([
    // The ordinary matrix samples other Google routes. These two direct
    // workflows still witness the assigned native tool and history contracts.
    // They select cover requirements only, not replay cells or new assignments.
    {
      slug: "google/gemini-3.5-flash-lite",
      protocol: "messages",
      scenario: "agent-tool-turn",
      client: "claude-cli",
    },
    {
      slug: "google/gemini-3.5-flash-lite",
      protocol: "chat-completions",
      scenario: "non-agent-transcript-replay",
      client: "curl",
    },
  ]);
  const initial = proposeRecordingCover(runtime);
  const persisted = partitionAssignments(runtime, data, initial);
  const assignments = persisted.primary;
  const proposal = proposeRecordingCover(runtime, assignments);
  const approved = new Set<string>();
  const required = new Set<string>();
  const reports: string[] = [];
  const reasons = new Map<string, string[]>();
  for (const { group, deployment } of exposures) {
    const coordinate = coordinateId({
      provider: deployment.providerId,
      wire: nativeWire(singleWireOperation(group).providerDialectId),
      key: "one-shot",
      model: deployment.upstreamModelId,
    });
    approved.add(coordinate);
    required.add(coordinate);
    reasons.set(coordinate, [
      ...(reasons.get(coordinate) ?? []),
      `public basic floor ${group.groupId}`,
    ]);
  }
  const valid = [
    ...persisted.basic,
    ...assignments.filter(
      (assignment) =>
        !proposal.invalidAssignments.some(
          (entry) => entry.obligationId === assignment.obligationId,
        ),
    ),
  ];
  const missingScenarios: string[] = [];
  for (const assignment of valid) {
    const witness = JSON.parse(assignment.witnessId) as RecordingWitness;
    const atom = proposal.obligations[assignment.obligationId]!;
    const keys = scenarioKeys(atom);
    const reachable = reachableKeys(exposures, witness, atom);
    // Retain existing recorded evidence approvals, but require only keys a
    // maintained representative cell can actually produce.
    const selected = reachableKeys(exposures, witness, atom, selectedCellKeys);
    const retained = reachableKeys(
      exposures,
      witness,
      atom,
      retainedWorkflowKeys,
    );
    for (const key of keys) {
      if (!reachable.has(key)) continue;
      const coordinate = coordinateId({
        provider: witness.provider,
        wire: COMPILED_NATIVE_WIRES[witness.dialect]!,
        key,
        model: witness.model,
      });
      approved.add(coordinate);
      reasons.set(coordinate, [
        ...(reasons.get(coordinate) ?? []),
        `cover ${assignment.obligationId}`,
      ]);
      if (witness.dialect === "anthropic.messages")
        approved.add(
          coordinateId({
            provider: witness.provider,
            wire: "messages",
            key,
            model: thinkingVariantKey(witness.model),
          }),
        );
      if ((atom.mapped && selected.has(key)) || retained.has(key))
        required.add(coordinate);
    }
    if (atom.mapped && keys.length === 0)
      missingScenarios.push(
        `missing recording scenario for mapped obligation ${assignment.obligationId}`,
      );
    if (
      !atom.mapped ||
      keys.length === 0 ||
      Object.keys(atom.parameters as object).length > 0
    )
      reports.push(`report-only obligation ${assignment.obligationId}`);
  }
  for (const id of proposal.uncoveredObligationIds)
    reports.push(
      `report-only uncovered ${id}: no eligible exclusive enabled native public group`,
    );
  const stale = [...proposal.invalidAssignments, ...persisted.stale].map(
    (entry) => `stale assignment ${entry.obligationId} ${entry.witnessId}`,
  );
  const missingAssignments = Object.entries(initial.obligations)
    .filter(
      ([id, atom]) =>
        atom.mapped &&
        !valid.some((assignment) => assignment.obligationId === id),
    )
    .map(([id]) => `missing assigned witness ${id}`);
  for (const retention of protectedRetentions) {
    const id = coordinateId(retention);
    approved.add(id);
    reasons.set(id, [
      ...(reasons.get(id) ?? []),
      ...retention.cells.map((cell) => `protected ${cell}`),
    ]);
    if (retention.wire === "messages")
      approved.add(
        coordinateId({
          ...retention,
          model: thinkingVariantKey(retention.model),
        }),
      );
  }
  for (const retention of protectedRetentions)
    required.add(coordinateId(retention));
  for (const [id, why] of [...reasons]) {
    const [provider, wire, key, model] = JSON.parse(id) as [
      string,
      string,
      string,
      string,
    ];
    if (wire === "messages") {
      const variant = coordinateId({
        provider,
        wire,
        key,
        model: thinkingVariantKey(model),
      });
      approved.add(variant);
      reasons.set(variant, [...(reasons.get(variant) ?? []), ...why]);
    }
  }
  return {
    allows: (entry: RecordingCoordinate) => approved.has(coordinateId(entry)),
    check(present: ReadonlySet<string>) {
      return {
        extras: [
          ...stale,
          ...[...present]
            .filter((id) => !approved.has(id))
            .map((id) => `unassigned response ${id}`),
        ],
        missing: [
          ...missingAssignments,
          ...missingScenarios,
          ...[...required]
            .filter((id) => {
              if (present.has(id)) return false;
              const [provider, wire, key, model] = JSON.parse(id) as string[];
              // A plain Messages tool call needs a plain follow-up. The
              // replay cannot borrow a thinking-only answer for that turn.
              if (
                wire === "messages" &&
                key === "agent-post-tool" &&
                present.has(
                  coordinateId({
                    provider: provider!,
                    wire,
                    key: "agent-tool",
                    model: model!,
                  }),
                )
              )
                return true;
              return (
                wire !== "messages" ||
                !present.has(
                  coordinateId({
                    provider: provider!,
                    wire,
                    key: key!,
                    model: thinkingVariantKey(model!),
                  }),
                )
              );
            })
            .map(
              (id) =>
                `missing assigned or protected recording ${id}: ${(reasons.get(id) ?? []).join("; ")}`,
            ),
        ],
      };
    },
    reports,
    reasons: Object.fromEntries(reasons),
    required: [...required],
    requiredReasoning: [
      ...new Set(
        protectedRetentions
          .filter((entry) => entry.requiresReasoning)
          .map(coordinateId),
      ),
    ],
    proposal,
  };
}
export type RecordingCoverPolicy = ReturnType<typeof recordingCoverPolicy>;
