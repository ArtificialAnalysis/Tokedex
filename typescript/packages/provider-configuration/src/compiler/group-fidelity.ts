import type { CompiledOperationContract, CompiledDeploymentGroup, CompiledDeployment, CompiledDegradationDecision, ProjectionContract, BehaviorContractBinding } from '../schemas.js';
import { mixesContinuationDomains } from '../vertex-hosts.js';
import { indexUnique, compareId, exactJson } from './lookups.js';
import { canonicalJson } from '../canonical-json.js';
import type { BehaviorRegistryIndex } from './behavior-registry.js';
import { SHARED_FALLBACK_TARGET_PARAMETERS } from '../provider-managed-fallback.js';
import { isParameterDomainCovered } from '../behavior-coverage.js';
import { isParameterDomainSubset } from './behavior-bindings.js';

const SLICE_WIRE_FIELDS = [
  'operationId', 'providerDialectId', 'nativeOperationId', 'requestContractId',
  'responseContractId', 'streamContractId', 'replayContractId', 'errorContractId',
  'replayRetentionMs', 'continuationDomainId',
] as const;

function assertSameGroupOperation(
  groupId: string,
  left: CompiledOperationContract,
  right: CompiledOperationContract,
): void {
  for (const field of [...SLICE_WIRE_FIELDS, 'continuationPolicyId'] as const) {
    if (field === 'continuationDomainId' && mixesContinuationDomains(left.providerDialectId)) continue;
    if (left[field] !== right[field]) throw new Error(`Public exposure Group ${groupId} mixes incompatible ${String(field)}`);
  }
}

/** The membership and wire facts shared by current plans and recorded authorities. */
export function compiledGroupMembers(
  group: Pick<CompiledDeploymentGroup, 'groupId' | 'deploymentIds' | 'canonicalModelId' | 'operations' | 'continuationPolicyId'>,
  deploymentsById: ReadonlyMap<string, CompiledDeployment>,
) {
  indexUnique(group.deploymentIds, (id) => id, `member in compiled Deployment Group ${group.groupId}`);
  const members = group.deploymentIds.map((id) => {
    const deployment = deploymentsById.get(id);
    if (deployment === undefined) throw new Error(`Compiled Deployment Group ${group.groupId} references unknown deployment ${id}`);
    if (!deployment.enabled) throw new Error(`Compiled Deployment Group ${group.groupId} references disabled deployment ${id}`);
    return deployment;
  });
  const [firstMember, ...remainingMembers] = members;
  if (firstMember === undefined) throw new Error(`Compiled Deployment Group ${group.groupId} has no members`);
  if (group.canonicalModelId !== firstMember.modelId || remainingMembers.some((member) => member.modelId !== firstMember.modelId)) {
    throw new Error(`Compiled Deployment Group ${group.groupId} has inconsistent canonical model identity`);
  }
  const label = `Compiled Deployment Group ${group.groupId}`;
  const [operationId, ...otherOperationIds] = new Set(group.operations.map((slice) => slice.operationId));
  if (operationId === undefined) throw new Error(`${label} has no operation`);
  const wires = groupWires(group.groupId, members, operationId, label);
  const slices = wires.map((wire, index) => ({ ...wire, stored: group.operations[index] }));
  if (otherOperationIds.length > 0 || group.operations.length !== wires.length || slices.some(({ first, stored }) => stored === undefined
    || SLICE_WIRE_FIELDS.some((field) => stored[field] !== first[field])
    || group.continuationPolicyId !== first.continuationPolicyId)) {
    throw new Error(`${label} operation tuple is not derived from its members`);
  }
  return { members, slices: slices.map((slice) => ({ ...slice, stored: slice.stored! })) };
}

export function assertOneOperation(deploymentId: string, count: number): void {
  if (count !== 1) throw new Error(`Deployment ${deploymentId} has ${count} operations; it serves exactly one`);
}

interface GroupWire {
  readonly first: CompiledOperationContract;
  readonly members: readonly CompiledDeployment[];
  readonly operations: readonly CompiledOperationContract[];
}

/**
 * A Group's members partitioned by provider dialect, in the order the Group
 * first names each. Members that share a dialect must still share its whole
 * wire: two signers of one dialect are not two slices.
 */
export function groupWires(groupId: string, members: readonly CompiledDeployment[], operationId: string, label: string): GroupWire[] {
  const wires = new Map<string, { first: CompiledOperationContract; members: CompiledDeployment[]; operations: CompiledOperationContract[] }>();
  let policy: CompiledOperationContract | undefined;
  for (const member of members) {
    const operation = member.operations.find((candidate) => candidate.operationId === operationId);
    if (operation === undefined) throw new Error(`${label} selects unavailable operation ${operationId}`);
    policy ??= operation;
    const wire = wires.get(operation.providerDialectId);
    if (wire === undefined) {
      wires.set(operation.providerDialectId, { first: operation, members: [member], operations: [operation] });
    } else {
      assertSameGroupOperation(groupId, wire.first, operation);
      wire.members.push(member);
      wire.operations.push(operation);
    }
    // The Group holds one continuation policy, whichever wire a member speaks.
    if (operation.continuationPolicyId !== policy.continuationPolicyId) throw new Error(`Public exposure Group ${groupId} mixes incompatible continuationPolicyId`);
  }
  if (wires.size === 0) throw new Error(`${label} has no operation`);
  return [...wires.values()];
}

/**
 * The Group's selections that one slice's members bind. Where another slice
 * covers part of a parameter's domain, the slice keeps its own members' part.
 */
export function sliceSelections(
  selections: readonly BehaviorContractBinding[],
  wire: GroupWire,
  registry: BehaviorRegistryIndex,
  label: string,
): BehaviorContractBinding[] {
  return selections.flatMap((binding) => {
    const bound = wire.operations.flatMap((operation) => operation.effectiveBehaviorBindings
      .filter((candidate) => candidate.behaviorContractId === binding.behaviorContractId));
    if (bound.length === 0) return [];
    return [{ ...binding, parameterBindings: binding.parameterBindings.map((parameter) => {
      if (SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameter.parameterId)) return parameter;
      const own = [...new Set(bound.flatMap((candidate) => candidate.parameterBindings)
        .filter((candidate) => candidate.parameterId === parameter.parameterId).map((candidate) => candidate.parameterDomainId))];
      const target = registry.domains.get(parameter.parameterDomainId);
      if (target !== undefined && isParameterDomainCovered(target.domain, own.flatMap((id) => registry.domains.get(id)?.domain ?? []))) return parameter;
      const widest = own.find((id) => isParameterDomainSubset(id, parameter.parameterDomainId, registry)
        && own.every((other) => isParameterDomainSubset(other, id, registry)));
      if (widest === undefined) {
        throw new Error(`${label} has no one parameter domain for the ${wire.first.providerDialectId} members of ${binding.behaviorContractId}/${parameter.parameterId}`);
      }
      return { ...parameter, parameterDomainId: widest };
    }) }];
  });
}

export const behaviorCapabilities = (bindings: readonly BehaviorContractBinding[], registry: BehaviorRegistryIndex): string[] => [...new Set(bindings
  .map((binding) => registry.contracts.get(binding.behaviorContractId)?.capabilityId)
  .filter((capability): capability is string => capability !== undefined)
)].sort(compareId);

const compareDecision = (a: CompiledDegradationDecision, b: CompiledDegradationDecision) => compareId(a.degradationId, b.degradationId)
  || compareId(a.clientDialectId, b.clientDialectId) || compareId(a.reportCarrierId, b.reportCarrierId);

/**
 * Members' decisions merged at their (degradation, dialect, carrier) identity,
 * which is all a catalogue reference carries. Members agreeing on everything
 * but the sealed defaultEligible marker retain the unmarked decision if
 * present. The engine still checks each member's own approvals. Any other
 * disagreement is refused. The result is sorted,
 * so member order never changes it.
 */
function mergeMemberDecisions(decisions: Iterable<CompiledDegradationDecision>): CompiledDegradationDecision[] {
  const merged = new Map<string, CompiledDegradationDecision>();
  for (const decision of decisions) {
    const key = `${decision.degradationId}\u0000${decision.clientDialectId}\u0000${decision.reportCarrierId}`;
    const existing = merged.get(key);
    if (existing === undefined) {
      merged.set(key, decision);
      continue;
    }
    const { defaultEligible: _existingEligible, ...existingRule } = existing;
    const { defaultEligible: _eligible, ...rule } = decision;
    if (canonicalJson(existingRule) !== canonicalJson(rule)) {
      throw new Error(`Deployment Group members disagree on degradation ${decision.degradationId} for ${decision.clientDialectId}`);
    }
    if (decision.defaultEligible !== false) merged.set(key, decision);
  }
  return [...merged.values()].sort(compareDecision);
}

/**
 * A Group admits what any member admits within its projection: the union of
 * members' request modes and decisions, each member first narrowed to the
 * ceiling. A member never narrows another; per request the engine skips a
 * member that cannot honour the request's mode or degradations. The Group
 * serves best effort by default whenever a member retains a reviewed
 * approximation under the projection. Exact-only Groups apply strict.
 */
function groupFidelityAdmission(
  members: readonly CompiledOperationContract[],
  ceiling: ProjectionContract['fidelityCeiling'],
  exact: ReadonlySet<string>,
): CompiledOperationContract['fidelityAdmission'] {
  const narrowed = members.map((member) => narrowFidelityAdmission({
    ...member.fidelityAdmission,
    degradationDecisions: member.fidelityAdmission.degradationDecisions.filter((decision) => !exact.has(decision.when.semanticFeatureId ?? '')),
  }, ceiling));
  const requestModes = (['strict', 'best_effort'] as const).filter((mode) => narrowed.some((admission) => admission.requestModes.includes(mode)));
  const defaultMode = narrowed.some((admission) => admission.defaultMode === 'best_effort') ? 'best_effort' : 'strict';
  return { defaultMode, requestModes: [...requestModes], degradationDecisions: mergeMemberDecisions(narrowed.flatMap((admission) => admission.degradationDecisions)) };
}

// Request coverage is admitted per candidate at runtime, not a property of a
// fallback edge. Execution, continuation, and provider delegation still agree.
function fallbackOperationCompatible(
  left: Omit<CompiledOperationContract, 'authProfileId'>,
  right: Omit<CompiledOperationContract, 'authProfileId'>,
  registry: BehaviorRegistryIndex,
): boolean {
  const execution = ({ reviewedDegradationApprovals: _retained, ...operation }: Omit<CompiledOperationContract, 'authProfileId'>) => ({
    ...operation,
    effectiveBehaviorBindings: operation.effectiveBehaviorBindings.filter((binding) => {
      const contract = registry.contracts.get(binding.behaviorContractId);
      return contract?.phase !== 'request'
        || contract.capabilityId.startsWith('routing.provider-managed-fallback.');
    }),
  });
  return exactJson(execution(left), execution(right));
}

// A fallback Group continues on the same wires, policy and defaults; its
// members may differ.
export function fallbackGroupCompatible(left: CompiledDeploymentGroup, right: CompiledDeploymentGroup, registry: BehaviorRegistryIndex): boolean {
  const execution = (group: CompiledDeploymentGroup, wire: CompiledDeploymentGroup['operations'][number]) => ({ ...wire, continuationPolicyId: group.continuationPolicyId });
  return left.defaultReasoningEffort === right.defaultReasoningEffort
    && left.alwaysSendDefaultReasoningEffort === right.alwaysSendDefaultReasoningEffort
    && left.defaultReasoningSummary === right.defaultReasoningSummary
    && left.operations.length === right.operations.length
    && left.operations.every((wire) => {
      const other = right.operations.find((candidate) => candidate.providerDialectId === wire.providerDialectId);
      return other !== undefined && fallbackOperationCompatible(execution(left, wire), execution(right, other), registry);
    });
}

// A Deployment serving several dialects narrows to each projection's ceiling
// rather than refusing to compile; the client dialect is below the tenant in
// the stricter-wins order.
function narrowFidelityAdmission(
  admission: CompiledOperationContract['fidelityAdmission'],
  ceiling: ProjectionContract['fidelityCeiling'],
): CompiledOperationContract['fidelityAdmission'] {
  const requestModes = admission.requestModes.filter((mode) => ceiling.allowedRequestModes.includes(mode));
  if (!requestModes.includes('strict')) {
    throw new Error('a projection fidelity ceiling must admit the strict mode');
  }
  const degradationDecisions = requestModes.includes('best_effort')
    ? admission.degradationDecisions.filter((decision) => (
      ceiling.allowedDegradationIds.includes(decision.degradationId)
      && ceiling.reportCarriers.some((carrier) => (
        carrier.clientDialectId === decision.clientDialectId && carrier.reportCarrierId === decision.reportCarrierId
      ))
    ))
    : [];
  if (requestModes.includes('best_effort') && degradationDecisions.length === 0) {
    return { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] };
  }
  // Every reviewed decision on this projection applies equally to omitted
  // fidelity and explicit best effort. Exact-only projections still clamp.
  const defaultMode = requestModes.includes('best_effort') ? 'best_effort' : 'strict';
  return { defaultMode, requestModes, degradationDecisions };
}

function groupDegradationApprovals(
  members: readonly CompiledOperationContract[],
  projection: ProjectionContract,
  exact: ReadonlySet<string>,
): { reviewedDegradationApprovals?: CompiledDegradationDecision[] } {
  const ceiling = projection.fidelityCeiling;
  const decisions = mergeMemberDecisions(members.flatMap((member) => member.reviewedDegradationApprovals ?? []).filter((decision) => (
    !exact.has(decision.when.semanticFeatureId ?? '')
    && decision.clientDialectId === projection.clientDialectId
    && ceiling.allowedDegradationIds.includes(decision.degradationId)
    && ceiling.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId
      && carrier.reportCarrierId === decision.reportCarrierId))));
  return decisions.length === 0 ? {} : { reviewedDegradationApprovals: decisions };
}

/**
 * A Group's fidelity admission and degradation approvals, derived from its
 * member operations under its projection. The compiler and the validator use
 * it, and so does a proof that narrows a Group to one member. `exact` names
 * the request features the Group's Chat controls promise to honour exactly
 * (exactChatControlFeatures); a member's loss decision for one is left out.
 */
export function deriveGroupOperationFidelity(
  members: readonly CompiledOperationContract[],
  projection: ProjectionContract,
  exact: ReadonlySet<string> = new Set(),
): Pick<CompiledOperationContract, 'fidelityAdmission' | 'reviewedDegradationApprovals'> {
  return {
    fidelityAdmission: groupFidelityAdmission(members, projection.fidelityCeiling, exact),
    ...groupDegradationApprovals(members, projection, exact),
  };
}
