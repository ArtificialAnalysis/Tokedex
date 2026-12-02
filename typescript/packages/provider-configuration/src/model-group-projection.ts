import { canonicalJson, type JsonValue } from './canonical-json.js';
import type { CompiledDeployment, CompiledDeploymentGroup, CompiledModelGroup, CompiledModelGroupStrategy, ModelGroup } from './schemas.js';

export type ModelGroupProjectionCandidate = Pick<CompiledDeploymentGroup, 'groupId' | 'canonicalModelId' | 'clientDialectId' | 'enabled' | 'projectionContract' | 'capabilities' | 'deploymentIds' | 'totalNativeAttemptCeiling'>;

// Installed routers and authored ModelGroups compare the same Groups' contracts, so encode each contract once.
const contractJsonCache = new WeakMap<ModelGroupProjectionCandidate['projectionContract'], string>();

/** The canonical JSON of a candidate's projection contract, encoded once per contract object. */
export function projectionContractJson(candidate: Pick<ModelGroupProjectionCandidate, 'projectionContract'>): string {
  let json = contractJsonCache.get(candidate.projectionContract);
  if (json === undefined) contractJsonCache.set(candidate.projectionContract, json = canonicalJson(candidate.projectionContract as JsonValue));
  return json;
}

/** The maximum native attempts allowed by both the strategy and every dialect's candidate capacity. */
export function modelGroupAttemptBudgetMaximum(strategyMaximum: number, candidateCeilingsByClientDialect: readonly (readonly number[])[]): number {
  return Math.min(strategyMaximum, ...candidateCeilingsByClientDialect.map((ceilings) => ceilings.reduce((sum, ceiling) => sum + ceiling, 0)));
}

/** Shared structural projection for authored ModelGroups and shadow routers over admitted own Groups. */
export function projectModelGroupDialects(
  group: ModelGroup,
  strategy: CompiledModelGroupStrategy,
  groupsById: ReadonlyMap<string, ModelGroupProjectionCandidate>,
  modelGroupIds: ReadonlySet<string>,
  deploymentsById: ReadonlyMap<string, { readonly limits: Pick<CompiledDeployment['limits'], 'contextWindowTokens'> }>,
  refuse: (detail: string) => Error,
): CompiledModelGroup['clientDialects'] {
  const clientDialectsOf = (member: ModelGroup['models'][number]) => member.deploymentGroups.map((entry) => entry.clientDialectId).sort();
  const firstMember = group.models[0];
  if (firstMember === undefined) throw refuse('has no members');
  const perDialect = group.candidateCoverage === 'per-dialect';
  const clientDialectIds = perDialect ? [...new Set(group.models.flatMap(clientDialectsOf))].sort() : clientDialectsOf(firstMember);
  if (!perDialect && group.models.some((member) => canonicalJson(clientDialectsOf(member)) !== canonicalJson(clientDialectIds))) {
    throw refuse('members do not all serve the same client dialects');
  }
  if (perDialect && group.maxRequestNativeAttempts > strategy.maximumNativeAttempts) throw refuse('request attempt budget exceeds its strategy');
  return clientDialectIds.map((clientDialectId) => {
    const candidates = group.models.flatMap((member) => {
      const groupId = member.deploymentGroups.find((entry) => entry.clientDialectId === clientDialectId)?.groupId;
      if (groupId === undefined) return [];
      if (modelGroupIds.has(groupId)) throw refuse(`nests ModelGroup ${groupId}`);
      const candidate = groupsById.get(groupId);
      if (candidate === undefined) throw refuse(`references unknown Deployment Group ${groupId}`);
      if (candidate.canonicalModelId !== member.modelId) throw refuse(`member ${member.modelId} references Deployment Group ${groupId} of another model`);
      if (candidate.clientDialectId !== clientDialectId) throw refuse(`lists Deployment Group ${groupId} under client dialect ${clientDialectId}`);
      if (!candidate.enabled) throw refuse(`references disabled Deployment Group ${groupId}`);
      return [candidate];
    });
    const [first, ...rest] = candidates;
    const contract = projectionContractJson(first!);
    if (rest.some((candidate) => projectionContractJson(candidate) !== contract)) {
      throw refuse(`candidates on client dialect ${clientDialectId} do not share one projection contract`);
    }
    const capabilities = first!.capabilities.filter((capability) => rest.every((candidate) => candidate.capabilities.includes(capability)));
    const windows = candidates.flatMap((candidate) => candidate.deploymentIds.map((deploymentId) => deploymentsById.get(deploymentId)?.limits.contextWindowTokens));
    const ceilings = candidates.map((candidate) => candidate.totalNativeAttemptCeiling);
    if (!perDialect && group.maxRequestNativeAttempts > modelGroupAttemptBudgetMaximum(strategy.maximumNativeAttempts, [ceilings])) {
      throw refuse(`request attempt budget exceeds its strategy or candidate capacity on client dialect ${clientDialectId}`);
    }
    return {
      clientDialectId,
      candidates: candidates.map((candidate) => ({ modelId: candidate.canonicalModelId, groupId: candidate.groupId })),
      capabilities,
      ...(windows.every((window): window is number => window !== undefined)
        ? { contextWindowTokens: Math.min(...windows, group.advertisedContextWindowCeilingTokens ?? Infinity) }
        : {}),
      totalNativeAttemptCeiling: ceilings.reduce((sum, ceiling) => sum + ceiling, 0),
    };
  });
}
