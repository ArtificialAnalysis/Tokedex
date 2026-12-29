import type { CanonicalResponseRequest, FidelityPolicy } from '@tokedex/core/ir';
import type { CompiledGroupRoute, CompiledModelGroupRoute } from '../host/inventory-types.js';
import type { DialectRoutePlan } from './dialect-bindings.js';
import { PublicError } from '../contracts/public-errors.js';
import { operatorRoute } from '../groups/operator-route.js';

/** The Group or ModelGroup a request is routed to, with the ModelGroup's candidate Groups. */
export type CompiledRouteTarget =
  | { readonly kind: 'group'; readonly group: CompiledGroupRoute; readonly alternate?: CompiledGroupRoute }
  | { readonly kind: 'model-group'; readonly modelGroup: CompiledModelGroupRoute; readonly candidates: readonly CompiledGroupRoute[] };

/** A public model on one client dialect of one tenant. */
export interface CompiledRouteAddress {
  readonly tenantId: string;
  readonly clientDialectId: string;
  readonly publicModelId: string;
}

/** The one sealed operation a URL-model route names. */
export interface CompiledRouteOperation {
  readonly semanticOperationId: string;
  readonly nativeOperationId: string;
}

/**
 * The addressable Group the plan serves at an address, on the operation a
 * URL-model route names. Undefined when there is none; each host answers in
 * its own error.
 */
export function routeableGroup(
  plan: DialectRoutePlan,
  address: CompiledRouteAddress,
  operation?: CompiledRouteOperation,
): CompiledGroupRoute | undefined {
  const group = plan.admittedGroups.find((entry) =>
    entry.addressable &&
    entry.tenantId === address.tenantId && entry.clientDialectId === address.clientDialectId &&
    entry.publicModelId === address.publicModelId,
  );
  if (group === undefined || group.gatewayStatus !== 'routeable') return undefined;
  if (operation !== undefined && (
    group.semanticOperationId !== operation.semanticOperationId ||
    group.nativeOperationId !== operation.nativeOperationId
  )) return undefined;
  return group;
}

/**
 * The Group or ModelGroup an address names. A ModelGroup is served only
 * whole: one the plan cannot serve, one a URL-model route names, or one
 * missing a candidate is refused, never served through a Group at the same
 * address. Undefined on refusal; each host answers in its own error.
 */
export function routeTarget(
  plan: DialectRoutePlan,
  address: CompiledRouteAddress,
  operation?: CompiledRouteOperation,
): CompiledRouteTarget | undefined {
  const modelGroup = plan.admittedModelGroups.find((entry) =>
    entry.tenantId === address.tenantId && entry.clientDialectId === address.clientDialectId &&
    entry.publicModelId === address.publicModelId,
  );
  if (modelGroup === undefined) {
    if (operation === undefined && plan.unavailableRouter?.(address) !== undefined) throw new PublicError('router_unavailable');
    const group = routeableGroup(plan, address, operation);
    if (group === undefined) return undefined;
    if (group.whenUnavailableGroupId === undefined) return { kind: 'group', group };
    const alternate = plan.admittedGroups.find((entry) => entry.groupId === group.whenUnavailableGroupId && entry.gatewayStatus === 'routeable');
    return alternate === undefined ? undefined : { kind: 'group', group, alternate };
  }
  if (modelGroup.gatewayStatus !== 'routeable' || (operation !== undefined && !operatorRoute(modelGroup))) return undefined;
  // A member another engine owns is served through that engine's Group.
  const groups = new Map([...plan.admittedGroups, ...(modelGroup.foreignCandidates ?? [])].map((group) => [group.groupId, group]));
  const candidates = modelGroup.candidateGroupIds.map((groupId) => groups.get(groupId));
  if (candidates.some((candidate) => candidate === undefined || (operation !== undefined && (
    candidate.semanticOperationId !== operation.semanticOperationId || candidate.nativeOperationId !== operation.nativeOperationId
  )))) return undefined;
  return { kind: 'model-group', modelGroup, candidates: candidates as CompiledGroupRoute[] };
}

// A codec's own policy governs wire parsing only; the caller's policy is what
// the Group's admission bounds.
export function withRequestedFidelity(request: CanonicalResponseRequest, policy: FidelityPolicy | undefined): CanonicalResponseRequest {
  const { fidelity: _parsed, ...rest } = request;
  return policy === undefined ? rest : { ...rest, fidelity: policy };
}
