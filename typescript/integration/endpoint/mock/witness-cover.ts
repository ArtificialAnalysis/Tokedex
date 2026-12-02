type WitnessCandidate = {
  id: string;
  obligationIds: readonly string[];
};

export type WitnessAssignment = {
  obligationId: string;
  witnessId: string;
};

/** Pure proposal only: callers must explicitly review and persist changes. */
export function proposeWitnessCover(
  obligationIds: readonly string[],
  candidates: readonly WitnessCandidate[],
  assignments: readonly WitnessAssignment[],
): {
  proposedAssignments: WitnessAssignment[];
  invalidAssignments: WitnessAssignment[];
  uncoveredObligationIds: string[];
} {
  const required = new Set(obligationIds);
  const available = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (available.has(candidate.id)) {
      throw new Error(`Duplicate witness id: ${candidate.id}`);
    }
    available.set(candidate.id, new Set(candidate.obligationIds));
  }
  const proposed = new Map<string, string>();
  const invalidAssignments: WitnessAssignment[] = [];
  const assigned = new Set<string>();
  for (const assignment of assignments) {
    const { obligationId, witnessId } = assignment;
    if (assigned.has(obligationId)) {
      throw new Error(`Duplicate assignment for obligation: ${obligationId}`);
    }
    assigned.add(obligationId);
    if (
      required.has(obligationId) &&
      available.get(witnessId)?.has(obligationId)
    ) {
      proposed.set(obligationId, witnessId);
    } else {
      invalidAssignments.push({ obligationId, witnessId });
    }
  }

  const uncovered = new Set(
    [...required].filter((id) => !proposed.has(id)).sort(),
  );
  // Reuse selected witnesses before breaking equal gains by sorted id.
  const witnessIds = [...available.keys()].sort();
  while (uncovered.size > 0) {
    const selected = new Set(proposed.values());
    let bestId: string | undefined;
    let bestGain = 0;
    for (const id of witnessIds) {
      const obligations = available.get(id)!;
      const gain = [...uncovered].filter((atom) =>
        obligations.has(atom),
      ).length;
      if (
        gain > bestGain ||
        (gain > 0 &&
          gain === bestGain &&
          selected.has(id) &&
          !selected.has(bestId!))
      ) {
        bestId = id;
        bestGain = gain;
      }
    }
    if (bestId === undefined) break;
    for (const atom of uncovered) {
      if (available.get(bestId)!.has(atom)) {
        proposed.set(atom, bestId);
        uncovered.delete(atom);
      }
    }
  }

  return {
    proposedAssignments: [...proposed.keys()].sort().map((obligationId) => ({
      obligationId,
      witnessId: proposed.get(obligationId)!,
    })),
    invalidAssignments: invalidAssignments.sort((a, b) =>
      a.obligationId < b.obligationId
        ? -1
        : a.obligationId > b.obligationId
          ? 1
          : 0,
    ),
    uncoveredObligationIds: [...uncovered],
  };
}
