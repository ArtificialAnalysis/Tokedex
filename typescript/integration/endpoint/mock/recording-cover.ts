import { canonicalJson, type JsonValue } from "@tokedex/provider-configuration";
import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import { capabilityObligations } from "../../../scripts/compiled-consumer/capability-obligations.ts";
import {
  inventoryWithNativeOperations,
  memberBasicParameters,
} from "../../../scripts/compiled-consumer/offline-plan.ts";
import { nativePublicGroup } from "./native-public-group.ts";
import {
  proposeWitnessCover,
  type WitnessAssignment,
} from "./witness-cover.ts";

export interface RecordingWitness {
  provider: string;
  dialect: string;
  model: string;
}

const canonical = (value: unknown) =>
  canonicalJson(JSON.parse(JSON.stringify(value)) as JsonValue);

/** Native host/dialect coordinates only; never a substitute for routed cells. */
export function proposeRecordingCover(
  runtime: CatalogueRuntime,
  assignments: readonly WitnessAssignment[] = [],
  seeds: readonly RecordingWitness[] = [],
) {
  const boundary = capabilityObligations(runtime);
  const candidates = new Map<
    string,
    {
      witness: RecordingWitness;
      obligations: Set<string>;
      mapped: Map<string, boolean>;
    }
  >();
  const obligations = new Map<
    string,
    {
      provider: string;
      dialect: string;
      operation: string;
      nativeOperation: string;
      capabilityId: string | null;
      semanticOperationId: string | null;
      kind: string;
      parameters: JsonValue;
      mapped: boolean;
    }
  >();
  const gaps: { witness: RecordingWitness; reason: string }[] = [];
  // Native witnesses have no public-route obligations. Use the planner's
  // deployment traversal and resolution gate without expanding group closures.
  const { plan, nativeOperations } = inventoryWithNativeOperations({
    ...runtime,
    compiled: { ...runtime.compiled, deploymentGroups: [], modelGroups: [] },
  });
  const targetGaps = new Map<string, Set<string>>();
  for (const gap of plan.gaps) {
    const target =
      gap.target !== null &&
      typeof gap.target === "object" &&
      !Array.isArray(gap.target) &&
      "target" in gap.target
        ? gap.target.target
        : gap.target;
    const key = canonical(target);
    const reasons = targetGaps.get(key) ?? new Set<string>();
    reasons.add(gap.reason);
    targetGaps.set(key, reasons);
  }
  const reported = new Set<string>();
  const deployments = new Map(
    runtime.compiled.deployments.map((entry) => [entry.deploymentId, entry]),
  );
  for (const cell of plan.cells) {
    if (cell.target.scope !== "deployment") continue;
    const deployment = deployments.get(cell.target.id)!;
    const witness = {
      provider: deployment.providerId,
      dialect: cell.target.dialect,
      model: deployment.upstreamModelId,
    };
    const id = canonical(witness);
    const candidate = candidates.get(id) ?? {
      witness,
      obligations: new Set<string>(),
      mapped: new Map<string, boolean>(),
    };
    candidates.set(id, candidate);
    const emit = (kind: string, parameters: JsonValue, mapped: boolean) => {
      const atom = {
        provider: witness.provider,
        dialect: witness.dialect,
        operation: cell.target.operation!,
        nativeOperation: nativeOperations.get(cell.selector)!,
        ...boundary.semanticMetadata(kind),
        kind,
        parameters,
      };
      const obligationId = canonical(atom);
      obligations.set(obligationId, {
        ...atom,
        mapped: false,
      });
      candidate.obligations.add(obligationId);
      candidate.mapped.set(
        obligationId,
        mapped || candidate.mapped.get(obligationId) === true,
      );
    };
    // Groups are removed above, so apply the member's Group admission here.
    emit(
      cell.kind,
      memberBasicParameters(
        runtime.compiled,
        cell.target,
        cell.kind,
        cell.parameters,
      ),
      cell.mapping === "mapped-plan-only",
    );
    for (const reason of [
      ...(targetGaps.get(canonical(cell.target)) ?? []),
      ...(!cell.resolved ? ["Unresolved planner dependency"] : []),
    ]) {
      const key = canonical([witness, reason]);
      if (reported.has(key)) continue;
      reported.add(key);
      gaps.push({ witness, reason });
    }
  }
  const nativeBasicCandidates = [...candidates].map(
    ([witnessId, candidate]) => ({
      witnessId,
      obligationIds: [...candidate.obligations].filter(
        (id) =>
          obligations.get(id)?.kind === "basic-response" &&
          candidate.mapped.get(id) === true,
      ),
    }),
  );
  // Seeds are explicit proposal inputs, not a second capability table. Existing
  // assignments win; a seed assigns only obligations the catalogue gives it.
  for (const [id, candidate] of candidates) {
    if (nativePublicGroup(runtime.compiled, candidate.witness)) continue;
    candidates.delete(id);
    gaps.push({
      witness: candidate.witness,
      reason: "No exclusive enabled native public group",
    });
  }
  const initial = [...assignments];
  const assigned = new Set(initial.map((entry) => entry.obligationId));
  const missingSeeds: RecordingWitness[] = [];
  for (const witness of seeds) {
    const id = canonical(witness);
    const candidate = candidates.get(id);
    if (!candidate) {
      missingSeeds.push(witness);
      continue;
    }
    for (const obligationId of candidate.obligations) {
      if (assigned.has(obligationId)) continue;
      initial.push({ obligationId, witnessId: id });
      assigned.add(obligationId);
    }
  }
  const proposal = proposeWitnessCover(
    [...obligations.keys()],
    [...candidates].map(([id, candidate]) => ({
      id,
      obligationIds: [...candidate.obligations],
    })),
    initial,
  );
  const selectedIds = [
    ...new Set(proposal.proposedAssignments.map((entry) => entry.witnessId)),
  ].sort();
  for (const { obligationId, witnessId } of proposal.proposedAssignments) {
    obligations.get(obligationId)!.mapped =
      candidates.get(witnessId)!.mapped.get(obligationId) === true;
  }
  return {
    ...proposal,
    nativeBasicCandidates,
    missingSeeds,
    selected: selectedIds.map((id) => candidates.get(id)!.witness),
    candidateCount: candidates.size,
    obligationCount: obligations.size,
    mappedObligationCount: [...obligations.values()].filter(
      (entry) => entry.mapped,
    ).length,
    obligations: Object.fromEntries(
      [...obligations].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    ),
    gaps,
    evidence:
      "Recording presence is not proof of live behavior or acceptance of each parameter assignment.",
  };
}
