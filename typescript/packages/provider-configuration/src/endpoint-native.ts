import type { AdapterManifest, CatalogueArtifact, CompiledDeploymentGroup, CompiledDeployment } from './schemas.js';
import { nativeBlockRegistry } from './native-registry/registry.js';
import { memberSlice } from './group-operations.js';

export function assertEndpointNative(native: unknown, adapterId: string, label: string): void {
  const declared = typeof native === 'object' && native !== null && 'adapterId' in native ? native.adapterId : undefined;
  if (native !== undefined && declared !== adapterId) {
    throw new Error(`${label} native adapter does not match its ProviderApi manifest`);
  }
  const registration = nativeBlockRegistry.get(adapterId);
  if (native === undefined) {
    if (registration?.required) throw new Error(`${label} has no reviewed native block for ${adapterId}`);
    return;
  }
  if (registration === undefined) throw new Error(`${label} has no registered native schema for ${adapterId}`);
  registration.schema.parse(native);
}

export function assertCatalogueNativeEndpoints(catalogue: CatalogueArtifact, manifests: readonly AdapterManifest[]): void {
  for (const endpoint of catalogue.endpoints) {
    const api = catalogue.providerApis.find((candidate) => candidate.providerApiId === endpoint.providerApiId)!;
    const manifest = manifests.find((candidate) => candidate.adapterId === api.adapterManifestRef.adapterId && candidate.adapterVersion === api.adapterManifestRef.adapterVersion);
    if (manifest === undefined) throw new Error(`Endpoint ${endpoint.endpointId} references an unknown adapter manifest`);
    assertEndpointNative(endpoint.native, manifest.adapterId, `Endpoint ${endpoint.endpointId}`);
  }
}

export function assertWireApprovals(groups: readonly CompiledDeploymentGroup[], deployments: readonly CompiledDeployment[]): void {
  const byId = new Map(deployments.map((deployment) => [deployment.deploymentId, deployment]));
  for (const group of groups) {
    for (const deploymentId of group.deploymentIds) {
      const deployment = byId.get(deploymentId);
      const native = deployment?.native;
      if (deployment === undefined || native === undefined) continue;
      const approved = new Set(memberSlice(group, deployment).fidelityAdmission.degradationDecisions.map((decision) => decision.degradationId));
      const registration = nativeBlockRegistry.get(native.adapterId);
      for (const rule of registration?.approximationRules ?? []) {
        if (rule.requiresApproval(native) && rule.clientDialectIds.includes(group.clientDialectId) && !approved.has(rule.degradationId)) {
          throw new Error(`Deployment Group ${group.groupId} serves ${deploymentId}, whose wire lacks ${rule.capability}, without approving ${rule.degradationId}`);
        }
      }
    }
  }
}

export function requiresMaxOutputTokens(adapterId: string): boolean {
  return nativeBlockRegistry.get(adapterId)?.requiresMaxOutputTokens === true;
}
