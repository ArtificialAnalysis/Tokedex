import type { CompiledDeploymentGroup } from '../schemas.js';

/** Refuses a fallback cycle, then a request attempt budget that is not what its fallbacks can use. */
export function assertFallbackPlans(deploymentGroups: readonly CompiledDeploymentGroup[], groupsById: ReadonlyMap<string, CompiledDeploymentGroup>): void {
  const visitingGroups = new Set<string>();
  const visitedGroups = new Set<string>();
  const visitGroup = (groupId: string): void => {
    if (visitingGroups.has(groupId)) throw new Error(`Compiled Deployment Group fallback cycle at ${groupId}`);
    if (visitedGroups.has(groupId)) return;
    visitingGroups.add(groupId);
    const group = groupsById.get(groupId);
    if (group === undefined) throw new Error(`Unknown compiled Deployment Group ${groupId}`);
    for (const fallbackId of group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds)) visitGroup(fallbackId);
    visitingGroups.delete(groupId);
    visitedGroups.add(groupId);
  };
  for (const group of deploymentGroups) visitGroup(group.groupId);
  const reachableAttemptCapacity = (groupId: string, seen = new Set<string>()): number => {
    if (seen.has(groupId)) throw new Error(`Compiled Deployment Group fallback cycle at ${groupId}`);
    const group = groupsById.get(groupId);
    if (group === undefined) throw new Error(`Unknown compiled Deployment Group ${groupId}`);
    const nextSeen = new Set(seen).add(groupId);
    const fallbackPathCapacity = group.routing.fallbackRules.reduce(
      (maximum, rule) => Math.max(
        maximum,
        rule.fallbackGroupIds.reduce((sum, targetId) => sum + reachableAttemptCapacity(targetId, nextSeen), 0),
      ),
      0,
    );
    return group.totalNativeAttemptCeiling + fallbackPathCapacity;
  };
  for (const group of deploymentGroups) {
    if (
      group.routing.fallbackRules.length > 0
      && group.routing.maxRequestNativeAttempts !== reachableAttemptCapacity(group.groupId)
    ) throw new Error(`Compiled Deployment Group ${group.groupId} request attempt budget must equal its reachable fallback plan`);
  }
}
