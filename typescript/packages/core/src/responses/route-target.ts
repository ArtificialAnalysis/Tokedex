import type { Route } from '../router.js';
import type { ProviderContinuationTarget } from '../ir/continuation-types.js';

/** Describes a route as a continuation target: the deployment, provider profile and domain a lease is pinned to. */
export function responseContinuationTarget(route: Route): ProviderContinuationTarget {
  const originDeploymentId = route.deploymentId ?? stableRouteIdentity(route);
  const profile = route.provider.profile;
  return {
    originDeploymentId,
    providerProfileId: profile?.id ?? route.provider.name,
    provider: profile?.provider ?? route.provider.name,
    continuationDomain: profile?.continuationDomain ?? originDeploymentId,
    model: route.model,
  };
}

/** A deployment id for a route that has none, from its provider, profile and model. */
export function stableRouteIdentity(route: Route): string {
  const profile = route.provider.profile;
  return `route:${JSON.stringify([
    profile?.provider ?? route.provider.name,
    profile?.id ?? route.provider.name,
    route.model,
  ])}`;
}

/** Whether two targets are the same deployment, not only the same domain. */
export function sameLeaseTarget(
  left: ProviderContinuationTarget,
  right: ProviderContinuationTarget,
): boolean {
  return (
    left.originDeploymentId === right.originDeploymentId &&
    left.providerProfileId === right.providerProfileId &&
    left.provider === right.provider &&
    left.continuationDomain === right.continuationDomain &&
    left.model === right.model
  );
}

/** Whether a route can continue a lease: the same provider, model and continuation domain. */
export function routeMatchesLease(
  route: Route,
  target: ProviderContinuationTarget,
): boolean {
  const candidate = responseContinuationTarget(route);
  return (
    candidate.provider === target.provider &&
    candidate.model === target.model &&
    candidate.continuationDomain === target.continuationDomain
  );
}
