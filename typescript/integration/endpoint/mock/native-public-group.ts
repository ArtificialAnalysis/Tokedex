import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import type { RecordingWitness } from "./recording-cover.ts";

export function nativePublicGroup(
  compiled: CatalogueRuntime["compiled"],
  witness: RecordingWitness,
) {
  const exclusive = (
    root: CatalogueRuntime["compiled"]["deploymentGroups"][number],
  ) => {
    const pending = [root.groupId];
    const visited = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      const group = compiled.deploymentGroups.find(
        (entry) => entry.groupId === id,
      );
      if (!group || !group.enabled) return false;
      if (
        group.clientDialectId !== witness.dialect ||
        singleWireOperation(group).providerDialectId !== witness.dialect ||
        group.clientDialectId !== witness.dialect ||
        !group.deploymentIds.length ||
        !group.deploymentIds.every((id) =>
          compiled.deployments.some(
            (deployment) =>
              deployment.deploymentId === id &&
              deployment.enabled &&
              deployment.providerId === witness.provider &&
              deployment.upstreamModelId === witness.model &&
              deployment.operations.some(
                (operation) =>
                  operation.operationId ===
                    singleWireOperation(group).operationId &&
                  operation.nativeOperationId ===
                    singleWireOperation(group).nativeOperationId &&
                  operation.providerDialectId === witness.dialect,
              ),
          ),
        )
      )
        return false;
      for (const rule of group.routing.fallbackRules)
        pending.push(...rule.fallbackGroupIds);
    }
    return true;
  };
  return compiled.deploymentGroups
    .filter(
      (group) =>
        group.enabled &&
        group.addressable !== false &&
        group.discovery.listed === true &&
        group.publicModelId.length > 0 &&
        group.clientDialectId === witness.dialect &&
        exclusive(group),
    )
    .sort((a, b) => a.publicModelId.localeCompare(b.publicModelId))[0];
}
