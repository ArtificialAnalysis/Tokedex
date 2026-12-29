import type { AdapterManifest, FidelityAdmissionPolicy } from '../schemas.js';
import { type BehaviorRegistryIndex, assertDegradationRuleValid } from './behavior-registry.js';
import { indexUnique, manifestKey, compareId } from './lookups.js';
import { validateBinding, assertDependencyClosure } from './behavior-bindings.js';

export function validateManifest(manifest: AdapterManifest, behaviorRegistry: BehaviorRegistryIndex): void {
  indexUnique(manifest.operations, (operation) => operation.operationId, `operation in ${manifestKey(manifest)}`);
  for (const operation of manifest.operations) {
    indexUnique(operation.nativeOperationIds, (value) => value, `native operation in ${manifestKey(manifest)}`);
    indexUnique(operation.continuationDomainIds, (value) => value, `continuation domain in ${manifestKey(manifest)}`);
    indexUnique(operation.continuationPolicyIds, (value) => value, `continuation policy in ${manifestKey(manifest)}`);
    indexUnique(operation.behaviorCeiling, (binding) => binding.behaviorContractId, `behavior ceiling in ${manifestKey(manifest)}`);
    for (const binding of operation.behaviorCeiling) {
      validateBinding(binding, operation.operationId, behaviorRegistry, `Adapter ${manifestKey(manifest)}`);
    }
    assertDependencyClosure(operation.behaviorCeiling, behaviorRegistry, `Adapter ${manifestKey(manifest)}`);
    indexUnique(operation.degradationRules, (rule) => rule.degradationId, `degradation rule in ${manifestKey(manifest)}`);
    for (const rule of operation.degradationRules) {
      assertDegradationRuleValid(rule, operation.operationId);
    }
  }
}

export function compileAdmission(
  policy: FidelityAdmissionPolicy,
  operationId: string,
  routeDegradationIds: readonly string[],
  manifestOperation: AdapterManifest['operations'][number],
) {
  const routeAllowed = indexUnique(
    routeDegradationIds,
    (degradationId) => degradationId,
    `route degradation for ${operationId}`,
  );
  const manifestRules = indexUnique(
    manifestOperation.degradationRules,
    (rule) => rule.degradationId,
    `degradation rule for ${operationId}`,
  );
  for (const degradationId of routeAllowed.keys()) {
    if (!manifestRules.has(degradationId)) {
      throw new Error(`Route fact for ${operationId} exceeds adapter degradation ceiling ${degradationId}`);
    }
  }
  if (policy.mode === 'strict') {
    return { fidelityAdmission: { defaultMode: 'strict', requestModes: ['strict'], degradationDecisions: [] } };
  }
  const approvals = policy.operationApprovals.filter((approval) => approval.operationId === operationId);
  if (approvals.length === 0) {
    throw new Error(`Best-effort policy ${policy.policyId} must contain an approval for ${operationId}`);
  }
  // One Deployment operation serves several client dialects. Each one reviews
  // its own drops against its own carrier; the projection ceiling then keeps
  // only the decisions minted for the dialect actually being served.
  indexUnique(approvals, (approval) => approval.clientDialectId, `approval dialect for ${operationId} in ${policy.policyId}`);
  const decisions = approvals.flatMap((approval) => {
    const carrier = manifestOperation.reportCarriers.find(
      (candidate) =>
        candidate.clientDialectId === approval.clientDialectId &&
        candidate.reportCarrierId === approval.reportCarrierId,
    );
    if (carrier === undefined) {
      throw new Error(`Best-effort policy ${policy.policyId} selects an unreviewed public report carrier`);
    }
    return approval.approvedDegradationIds.map((degradationId) => {
      if (!routeAllowed.has(degradationId)) {
        throw new Error(`Best-effort policy ${policy.policyId} exceeds route fact ${degradationId}`);
      }
      const rule = manifestRules.get(degradationId);
      if (rule === undefined) {
        throw new Error(`Best-effort policy ${policy.policyId} exceeds adapter ceiling ${degradationId}`);
      }
      return {
        ...rule,
        clientDialectId: approval.clientDialectId,
        reportCarrierId: approval.reportCarrierId,
      };
    });
  });
  indexUnique(decisions, (decision) => `${decision.clientDialectId}\u0000${decision.degradationId}`, `approved degradation in ${policy.policyId}`);
  const defaultMode = policy.defaultMode ?? 'best_effort';
  const retained = [...decisions].sort((a, b) => compareId(a.degradationId, b.degradationId)
    || compareId(a.clientDialectId, b.clientDialectId) || compareId(a.reportCarrierId, b.reportCarrierId));
  return {
    ...(retained.length === 0 ? {} : { reviewedDegradationApprovals: retained }),
    fidelityAdmission: {
      defaultMode,
      requestModes: ['strict', 'best_effort'],
      degradationDecisions: decisions.sort((a, b) => compareId(a.degradationId, b.degradationId)),
    },
  };
}
