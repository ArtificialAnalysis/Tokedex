import type { DialectRoutePlan, GatewayModelGroupInventory } from '@tokedex/engine';

/** One operator row per ModelGroup, with each dialect's gateway status and candidates. */
export function modelGroupInventoryView(plan: DialectRoutePlan) {
  const byId = new Map<string, GatewayModelGroupInventory[]>();
  for (const row of plan.modelGroupInventory()) byId.set(row.modelGroupId, [...(byId.get(row.modelGroupId) ?? []), row]);
  return [...byId.values()].map((dialects) => {
    const first = dialects[0]!;
    return {
      modelGroupId: first.modelGroupId,
      publicModelId: first.publicModelId,
      enabled: first.enabled,
      listed: first.listed,
      strategy: { id: first.modelGroupStrategyId, version: first.modelGroupStrategyVersion },
      maxRequestNativeAttempts: first.maxRequestNativeAttempts,
      fallbackEligibleFailureClasses: first.fallbackEligibleFailureClasses,
      clientDialects: dialects.map((row) => ({
        clientDialectId: row.clientDialectId,
        gatewayStatus: row.gatewayStatus,
        unboundCandidateGroupIds: row.unboundCandidateGroupIds,
        available: row.available,
        nativeBatch: row.nativeBatch ?? [],
        ...(row.strategyExplanation === undefined ? {} : { strategyExplanation: row.strategyExplanation }),
        readiness: row.gatewayStatus === 'routeable' ? row.readiness : { candidates: row.readiness.candidates.map((candidate) => ({ ...candidate, available: false, reason: row.gatewayStatus })) },
        ...(row.unavailableReason === undefined ? {} : { unavailableReason: row.unavailableReason }),
        ...(row.contextWindowTokens === undefined ? {} : { contextWindowTokens: row.contextWindowTokens }),
        candidates: row.candidates.map((candidate) => ({ ...candidate, available: row.readiness.candidates.find((entry) => entry.modelId === candidate.modelId && entry.groupId === candidate.groupId)?.available ?? false })),
        // Custom model members, each with why it is skipped when it is.
        ...(row.foreignMembers === undefined ? {} : { customMembers: row.foreignMembers.map(({ publicModelId, available, reason }) => ({ customModel: publicModelId, available, ...(reason === undefined ? {} : { reason }) })) }),
      })),
    };
  });
}
