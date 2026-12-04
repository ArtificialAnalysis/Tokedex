// Synthetic catalogues and access stores for catalogue upgrade reviews.
import type { AccessStore, StoredAccessKey } from '@tokedex/ports';
import { sealArtifact, TenantConfigurationSchema, type CompiledDeployment } from '@tokedex/provider-configuration';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { defaultTestAuthority, testAuthorityOver } from '../compiled/installed-authority.fixtures.js';

// The test catalogue with some of its Groups removed: the build that serves less than the store's catalogue.
export function without(authoring: CompiledGatewayAuthoring, groupIds: readonly string[]): CompiledGatewayAuthoring {
  const tenant = TenantConfigurationSchema.parse(authoring.tenantConfiguration);
  const { revision: _revision, contentDigest: _digest, ...body } = { ...tenant, deploymentGroups: tenant.deploymentGroups.filter((group) => !groupIds.includes(group.groupId)) };
  return { ...authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', body as never) } as CompiledGatewayAuthoring;
}
// The test catalogue with some of its Groups turned off: they stay in the catalogue with enabled false.
export function disabling(authoring: CompiledGatewayAuthoring, groupIds: readonly string[]): CompiledGatewayAuthoring {
  const tenant = TenantConfigurationSchema.parse(authoring.tenantConfiguration);
  const { revision: _revision, contentDigest: _digest, ...body } = { ...tenant,
    deploymentGroups: tenant.deploymentGroups.map((group) => groupIds.includes(group.groupId) ? { ...group, enabled: false, discovery: { ...group.discovery, listed: false } } : group) };
  return { ...authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', body as never) } as CompiledGatewayAuthoring;
}
// The test catalogue without one provider: its deployments, and every Group served on one of them, are gone.
export function withoutProvider(authoring: CompiledGatewayAuthoring, providerId: string): { readonly authoring: CompiledGatewayAuthoring; readonly removed: CompiledDeployment } {
  const deployments = (testAuthorityOver(authoring).authority.input as { readonly deployments: readonly CompiledDeployment[] }).deployments.filter((deployment) => deployment.providerId === providerId);
  const gone = new Set(deployments.map((deployment) => deployment.deploymentId));
  const tenant = TenantConfigurationSchema.parse(authoring.tenantConfiguration);
  const { revision: _revision, contentDigest: _digest, ...body } = { ...tenant,
    deploymentGroups: tenant.deploymentGroups.filter((group) => !group.deploymentIds.some((id) => gone.has(id))),
    deployments: tenant.deployments.filter((deployment) => !gone.has(deployment.deploymentId)) };
  return { authoring: { ...authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', body as never) } as CompiledGatewayAuthoring, removed: deployments[0]! };
}
// The test catalogue with one Group no longer served by one provider; it keeps its other hosts.
export function droppingHost(authoring: CompiledGatewayAuthoring, groupId: string, providerId: string): CompiledGatewayAuthoring {
  const gone = new Set((testAuthorityOver(authoring).authority.input as { readonly deployments: readonly CompiledDeployment[] }).deployments
    .filter((deployment) => deployment.providerId === providerId).map((deployment) => deployment.deploymentId));
  const tenant = TenantConfigurationSchema.parse(authoring.tenantConfiguration);
  const { revision: _revision, contentDigest: _digest, ...body } = { ...tenant, deploymentGroups: tenant.deploymentGroups.map((group) => {
    if (group.groupId !== groupId) return group;
    const deploymentIds = group.deploymentIds.filter((id) => !gone.has(id));
    return { ...group, deploymentIds, routing: { ...group.routing, maxTotalNativeAttempts: Math.min(group.routing.maxTotalNativeAttempts, deploymentIds.length) } };
  }) };
  return { ...authoring, tenantConfiguration: sealArtifact('tenant-configuration.v1', body as never) } as CompiledGatewayAuthoring;
}
export function models() {
  const full = defaultTestAuthority().authoring;
  const groups = TenantConfigurationSchema.parse(full.tenantConfiguration).deploymentGroups.filter((group) => group.addressable !== false);
  const byModel = new Map<string, typeof groups>();
  for (const group of groups) byModel.set(group.publicModelId, [...(byModel.get(group.publicModelId) ?? []), group]);
  const multi = [...byModel.values()].find((entries) => new Set(entries.map((group) => group.clientDialectId)).size >= 2)!;
  const single = [...byModel.values()].find((entries) => entries.length === 1)!;
  return { full, multi, single: single[0]! };
}
/** An access store holding these keys, as store mode keeps them. */
export function accessStore(keys: readonly Partial<StoredAccessKey>[]) {
  const stored = keys.map((key, index) => ({ keyId: `key-${index}`, type: 'inference', status: 'active', allowedModels: null, allowedProviders: null, expiresAt: null, ...key }));
  return async () => ({ store: { load: async () => ({ revision: 1, keys: stored, entities: [] }) } as unknown as AccessStore });
}
