import { retargetAddressRoutes } from './address-routes.js';
import { contentDigest } from './artifact-digests.js';
import type { DeploymentGroup, TenantConfiguration } from './schemas.js';

interface GroupReferenceSource {
  readonly deploymentGroups: readonly {
    readonly routing: {
      readonly fallbackRules: readonly { readonly fallbackGroupIds: readonly string[] }[];
      readonly whenUnavailableGroupId?: string | undefined;
      readonly capabilityRoutes?: readonly { readonly groupId: string }[] | undefined;
    };
  }[];
  readonly modelGroups?: readonly {
    readonly models: readonly { readonly deploymentGroups: readonly { readonly groupId: string }[] }[];
  }[] | undefined;
}

/** Every DeploymentGroup id a fallback, an address route or a ModelGroup member names. */
export function referencedGroupIds(configuration: GroupReferenceSource): ReadonlySet<string> {
  return new Set([
    ...configuration.deploymentGroups.flatMap((group) => group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds)),
    ...configuration.deploymentGroups.flatMap((group) => (group.routing.capabilityRoutes ?? []).map((route) => route.groupId)),
    ...configuration.deploymentGroups.flatMap((group) => group.routing.whenUnavailableGroupId ?? []),
    ...(configuration.modelGroups ?? []).flatMap((modelGroup) => modelGroup.models.flatMap((member) => member.deploymentGroups.map((entry) => entry.groupId))),
  ]);
}

/**
 * The id of a reviewed Group's member-only instance. It depends only on the
 * reviewed id, so every reference to that Group keeps one stable target.
 */
export function memberOnlyGroupId(reviewedGroupId: string): string {
  return `admin-member-${contentDigest('member-only-group.v1', reviewedGroupId).slice('sha256:'.length, 28)}`;
}

/**
 * A reviewed Group that lost its address but is still referenced: reachable,
 * never addressed or listed. Its capability routes go with the address, since
 * only an addressed Group follows one.
 */
export function memberOnlyGroup(reviewed: DeploymentGroup): DeploymentGroup {
  const { capabilityRoutes: _capabilities, whenUnavailableGroupId: _whenUnavailable, ...routing } = reviewed.routing;
  return { ...reviewed, groupId: memberOnlyGroupId(reviewed.groupId), addressable: false, discovery: { listed: false }, routing };
}

type GroupReferences = Pick<TenantConfiguration, 'deploymentGroups' | 'modelGroups'>;

/**
 * Rewrites fallback targets, capability routes and ModelGroup members through `rewrites`.
 * Each Group keeps its own id; adding the target instances is the caller's.
 */
export function retargetGroupReferences<Configuration extends GroupReferences>(
  configuration: Configuration,
  rewrites: ReadonlyMap<string, string>,
): Configuration {
  const target = (groupId: string) => rewrites.get(groupId) ?? groupId;
  return {
    ...configuration,
    deploymentGroups: configuration.deploymentGroups.map((group) => ({
      ...group,
      routing: {
        ...retargetAddressRoutes(group.routing, target),
        fallbackRules: group.routing.fallbackRules.map((rule) => ({ ...rule, fallbackGroupIds: rule.fallbackGroupIds.map(target) })),
      },
    })),
    ...(configuration.modelGroups === undefined ? {} : {
      modelGroups: configuration.modelGroups.map((modelGroup) => ({
        ...modelGroup,
        models: modelGroup.models.map((member) => ({
          ...member,
          deploymentGroups: member.deploymentGroups.map((entry) => ({ ...entry, groupId: target(entry.groupId) })),
        })),
      })),
    }),
  };
}
