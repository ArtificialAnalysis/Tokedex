import {
  CatalogueArtifactSchema, BehaviorContractRegistrySnapshotSchema, TenantConfigurationSchema, projectUpstreamCapabilities, sealArtifact,
} from '@tokedex/provider-configuration';
import type { CompiledGatewayAuthoring } from './authoring.js';
import type { MessagesNativeBlock } from '@tokedex/provider-configuration/native-registry/anthropic-messages';

/** A self-consistent package candidate whose new facts the current binary has not installed. */
export function changedEndpointAuthoring(installed: CompiledGatewayAuthoring, kind: 'upstream' | 'native' | 'unused-contract' | 'added' | 'modelId' | 'endpointId') {
  const source = structuredClone(installed);
  let tenantConfiguration = source.tenantConfiguration;
  const catalogue = CatalogueArtifactSchema.parse(source.catalogue);
  const endpoint = catalogue.endpoints.find((entry) => entry.native !== undefined && entry.routes.some((route) => route.behaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.anthropic.messages.reasoning.v1')))!;
  if (kind === 'upstream') endpoint.upstreamModelId = 'fixture-uninstalled-upstream';
  if (kind === 'modelId') endpoint.modelId = catalogue.endpoints.find((peer) => peer.providerApiId === endpoint.providerApiId && peer.modelId !== endpoint.modelId)!.modelId;
  if (kind === 'endpointId') {
    const previous = endpoint.endpointId;
    endpoint.endpointId += '--relabelled';
    const tenant = TenantConfigurationSchema.parse(source.tenantConfiguration);
    for (const deployment of tenant.deployments) if (deployment.endpointId === previous) deployment.endpointId = endpoint.endpointId;
    for (const account of tenant.providerTenants) account.enabledEndpointIds = account.enabledEndpointIds.map((id) => id === previous ? endpoint.endpointId : id);
    const { revision: _revision, contentDigest: _digest, ...body } = tenant;
    tenantConfiguration = sealArtifact('tenant-configuration.v1', body);
  }
  if (kind === 'native') (endpoint.native as MessagesNativeBlock).messagesWire.disabledThinking = (endpoint.native as MessagesNativeBlock).messagesWire.disabledThinking === 'accepted' ? 'refused' : 'accepted';
  if (kind === 'unused-contract') endpoint.routes[0]!.behaviorBindings.push({ behaviorContractId: 'behavior.anthropic.messages.default-fallback.v1', parameterBindings: [] });
  if (kind === 'added') catalogue.endpoints.push({ ...structuredClone(endpoint), endpointId: 'fixture-added-endpoint', upstreamModelId: 'fixture-added-upstream' });
  const { revision: _catalogueRevision, contentDigest: _catalogueDigest, ...catalogueBody } = catalogue;
  const updatedCatalogue = sealArtifact('catalogue.v1', catalogueBody);
  const { revision: _registryRevision, contentDigest: _registryDigest, ...registry } = BehaviorContractRegistrySnapshotSchema.parse(source.behaviorContractRegistry);
  const updatedRegistry = sealArtifact('behavior-contract-registry-snapshot.v1', { ...registry, ...projectUpstreamCapabilities(catalogue, registry.parameterDomains) });
  return { ...source, tenantConfiguration, catalogue: updatedCatalogue, behaviorContractRegistry: updatedRegistry };
}
