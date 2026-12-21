import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { postSdkReachableDeploymentsV2 } from './binding-v2.js';
import { nativeRequestPredicateFromCompiledV2 } from './external-gateway-contract-v2.js';
import { createPostSdkOfflinePublicRichInventoryV2, type PostSdkOfflinePublicRichCellV2 } from './offline-public-rich-inventory-v2.js';
import { createPostSdkOfflinePublicTextStreamInventoryV2, type PostSdkOfflinePublicTextStreamCellV2 } from './offline-public-text-stream-inventory-v2.js';

type ArtifactCell = PostSdkOfflinePublicTextStreamCellV2 | PostSdkOfflinePublicRichCellV2;

/**
 * Artifact smoke coverage follows installed execution paths, rather than every
 * catalogue model. Exact model identities, limits and unused parameter domains
 * are deliberately absent: these representatives do not verify omitted models.
 * The complete inventories still validate every listed Group structurally.
 * A runner's sealed binding serves the one member of a Group a run can reach
 * (one that needs no tenant slot), so a cell is executable only on that
 * member, and only where it is its Group's sole reachable host. A cloud host
 * joining a Group therefore leaves the representatives unchanged. A Group
 * that reaches several hosts is never a representative; the inventories check
 * each of its members' own deployment, origin, upstream id and native
 * predicate structurally instead, as they do an unreachable member's.
 */
function representatives<T extends ArtifactCell>(compiled: CompiledProviderConfiguration, cells: readonly T[], rich: boolean): Readonly<{ selected: readonly T[]; unexecuted: readonly T[] }> {
  const groups = new Map(compiled.deploymentGroups.map((group) => [group.groupId, group]));
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const selected = new Map<string, T>();
  const multiHost = new Map<string, T[]>();
  for (const cell of [...cells].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
    const group = groups.get(cell.groupId);
    const deployment = deployments.get(cell.deploymentId);
    const operation = deployment?.operations.find((candidate) => group !== undefined && candidate.operationId === singleWireOperation(group).operationId);
    if (group === undefined || deployment === undefined || operation === undefined) throw new Error(`artifact representative ${cell.id} has no compiled operation`);
    const stream = 'stream' in cell && cell.stream;
    const wire = nativeRequestPredicateFromCompiledV2({ deployment, operation, stream });
    const url = new URL(wire.url);
    // Google locates its model in the path. Retain the origin, prefix, method
    // suffix and query while treating the model segment as a catalogue value.
    const path = wire.modelLocation === 'path'
      ? url.pathname.replace(`/${encodeURIComponent(wire.model)}:`, '/{model}:')
      : url.pathname;
    const key = JSON.stringify([
      cell.clientDialectId, cell.providerDialectId,
      deployment.adapterManifestRef, group.projectionContract,
      wire.nativeOperationId, wire.authProfileId, wire.authorizationHeader, wire.authorizationScheme,
      url.origin, path, url.search, wire.modelLocation, wire.streamLocation, stream,
      operation.requestContractId, operation.responseContractId, operation.streamContractId,
      operation.continuationDomainId, operation.continuationPolicyId, operation.replayContractId,
      // The three-turn transcript exercises native history and tool state, and
      // may need an explicitly stated none-only effort or a Chat convention.
      // Plain text exercises none of those branches, so its model-specific
      // native facts add no case.
      ...(rich && 'behaviorContractIds' in cell ? [deployment.native, cell.behaviorContractIds, cell.parameterValues, cell.chatConventionIds] : []),
    ]);
    const reachable = postSdkReachableDeploymentsV2(compiled, group);
    const hosts = new Set(reachable.map((member) => member.endpointId)).size;
    // A rich cell's behaviors are the Group's, which is the union of its
    // members'. A Group spanning several hosts can therefore offer a behavior
    // only a member this harness cannot reach binds: a request routed there
    // gets it, and the one member a runner can reach does not have it to give.
    // That cell belongs to per-request host selection, like any other on a
    // Group of several hosts, so it is not executable here.
    const bound = new Set(reachable.find((member) => member.deploymentId === cell.deploymentId)
      ?.operations.find((candidate) => candidate.operationId === singleWireOperation(group).operationId)
      ?.effectiveBehaviorBindings.map((binding) => binding.behaviorContractId) ?? []);
    const served = !rich || !('behaviorContractIds' in cell) || cell.behaviorContractIds.every((id) => bound.has(id));
    const executable = hosts === 1 && served && reachable.some((member) => member.deploymentId === cell.deploymentId);
    if (!executable) multiHost.set(key, [...multiHost.get(key) ?? [], cell]);
    else if (!selected.has(key)) selected.set(key, cell);
  }
  const unexecuted = [...multiHost].filter(([key]) => !selected.has(key)).flatMap(([, members]) => members);
  return Object.freeze({ selected: Object.freeze([...selected.values()]), unexecuted: Object.freeze(unexecuted) });
}

export function createPostSdkArtifactTextStreamRepresentativesV2(compiled: CompiledProviderConfiguration): readonly PostSdkOfflinePublicTextStreamCellV2[] {
  return representatives(compiled, createPostSdkOfflinePublicTextStreamInventoryV2(compiled), false).selected;
}

export function createPostSdkArtifactRichRepresentativesV2(compiled: CompiledProviderConfiguration): readonly PostSdkOfflinePublicRichCellV2[] {
  return representatives(compiled, createPostSdkOfflinePublicRichInventoryV2(compiled), true).selected;
}

/**
 * Cells whose native path only a Group reaching several hosts, or an
 * unreachable member, serves, so no artifact runner executes it; the
 * inventories check them structurally.
 */
export function createPostSdkArtifactUnexecutedCellsV2(compiled: CompiledProviderConfiguration): readonly ArtifactCell[] {
  return Object.freeze([
    ...representatives(compiled, createPostSdkOfflinePublicTextStreamInventoryV2(compiled), false).unexecuted,
    ...representatives(compiled, createPostSdkOfflinePublicRichInventoryV2(compiled), true).unexecuted,
  ]);
}
