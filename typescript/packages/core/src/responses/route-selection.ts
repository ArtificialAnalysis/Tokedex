import type { Route, TokedexRouter } from '../router.js';
import type { ResponseDeploymentSelection, ResponseRouteSelectionPolicy } from './options.js';
import { stableRouteIdentity } from './route-target.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type { ProviderContinuationTarget } from '../ir/continuation-types.js';
import { ConfigurationError } from '../errors.js';

/** What a caller is told about the route that served. */
export function responseDeploymentSelection(
  route: Route,
  routeIndex: number,
): ResponseDeploymentSelection {
  const profile = route.provider.profile;
  return {
    deploymentId: route.deploymentId ?? stableRouteIdentity(route),
    provider: profile?.provider ?? route.provider.name,
    model: route.model,
    routeIndex,
    ...(profile?.id !== undefined ? { providerProfileId: profile.id } : {}),
  };
}

/** A route to try and its place in the router's own list. */
export interface SelectedRoute {
  /** The route to try. */
  readonly route: Route;
  /** Its position in the router's routes, before any policy reordered them. */
  readonly routeIndex: number;
}

/** The routes to try, in order: the policy's choice, or every route. */
export async function selectRoutes(
  router: TokedexRouter,
  request: CanonicalResponseRequest,
  continuationTarget: ProviderContinuationTarget | undefined,
  policy: ResponseRouteSelectionPolicy | undefined,
): Promise<readonly SelectedRoute[]> {
  const selected =
    policy === undefined
      ? [...router.routes]
      : [...(await policy.select(router.routes, request, continuationTarget))];
  const indexes = new Map(
    router.routes.map((route, routeIndex) => [route, routeIndex]),
  );
  const seen = new Set<Route>();
  const routes: SelectedRoute[] = [];
  for (const route of selected) {
    const routeIndex = indexes.get(route);
    if (routeIndex === undefined || seen.has(route)) {
      throw new ConfigurationError({
        kind: "Configuration",
        subkind: "InvalidConfig",
        message:
          "canonical route selection policy returned an unregistered or duplicate route",
      });
    }
    seen.add(route);
    routes.push({ route, routeIndex });
  }
  // A gateway policy is authoritative for health, quota, context-fit, and
  // capability admission. Do not resurrect a continuation target that the
  // policy removed: the caller below will surface the stable affinity error
  // without dispatching an ineligible deployment.
  if (routes.length === 0) {
    if (continuationTarget !== undefined) return [];
    throw new ConfigurationError({
      kind: "Configuration",
      subkind: "InvalidConfig",
      message: "canonical route selection policy returned no eligible routes",
    });
  }
  return routes;
}
