import type { DeploymentGroup } from './schemas.js';

/** Reviewed routes attached to an address. Each target is another Group for that same model and client API. */
export function addressedGroupRoutes(routing: Pick<DeploymentGroup['routing'], 'capabilityRoutes' | 'whenUnavailableGroupId'>) {
  return [
    ...(routing.capabilityRoutes ?? []).map(({ groupId, capabilityId }) => ({ groupId, reason: capabilityId })),
    ...(routing.whenUnavailableGroupId === undefined ? [] : [{ groupId: routing.whenUnavailableGroupId, reason: 'unavailable provider' as const }]),
  ];
}

/** Rewrite the targets of a renamed public address, preserving its conditions and order. */
export function retargetAddressRoutes<Routing extends DeploymentGroup['routing']>(routing: Routing, target: (id: string) => string): Routing {
  return {
    ...routing,
    ...(routing.capabilityRoutes === undefined ? {} : { capabilityRoutes: routing.capabilityRoutes.map((route) => ({ ...route, groupId: target(route.groupId) })) }),
    ...(routing.whenUnavailableGroupId === undefined ? {} : { whenUnavailableGroupId: target(routing.whenUnavailableGroupId) }),
  };
}
