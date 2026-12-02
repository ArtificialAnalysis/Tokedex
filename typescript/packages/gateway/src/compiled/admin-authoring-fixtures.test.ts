import assert from 'node:assert/strict';
import { it } from 'vitest';
import { PROVIDER_MANAGED_NAMED_FALLBACK, TenantConfigurationSchema, type AdapterRegistrySnapshot, type BehaviorContractRegistrySnapshot, type CatalogueArtifact, type ModelMetadataArtifact, type ProjectionContractRegistrySnapshot, type RoutingStrategyRegistrySnapshot } from '@tokedex/provider-configuration';
import { compactAdminAuthoring, compactAdminAuthority } from './admin-authoring.fixtures.js';
import { compileStoredAuthoring } from './authoring.js';
import { testAuthorityOver, testCatalogueInstalledAuthority } from './installed-authority.fixtures.js';

const AUTHORING = testCatalogueInstalledAuthority().authoring;

const PRIMARY_CHAT = 'openai-fixture-openai-chat-none-tools-chat';

it('admits a compact reviewed fixture with every candidate of a selected ModelGroup', () => {
  const tenant = TenantConfigurationSchema.parse(AUTHORING.tenantConfiguration);
  const registry = AUTHORING.behaviorContractRegistry as BehaviorContractRegistrySnapshot;
  const namedFallbacks = new Set(registry.behaviorContracts.filter((contract) => contract.capabilityId === PROVIDER_MANAGED_NAMED_FALLBACK).map((contract) => contract.behaviorContractId));
  const fallbackSource = tenant.deploymentGroups.find((group) => group.behaviorSelections.some((binding) => namedFallbacks.has(binding.behaviorContractId)));
  assert.ok(fallbackSource, 'the reviewed fixture exercises provider-managed fallback dependencies');
  const fixture = compactAdminAuthority([PRIMARY_CHAT, fallbackSource.groupId], ['aa-fast']);
  const compiled = compileStoredAuthoring(fixture.authoring);
  const admitted = fixture.admit(compiled);
  assert.deepEqual(admitted.input, compiled);
  const fast = tenant.modelGroups!.find((group) => group.modelGroupId === 'aa-fast')!;
  const members = new Set(fast.models.flatMap((member) => member.deploymentGroups.map((ref) => ref.groupId)));
  for (const id of members) assert.ok(compiled.deploymentGroups.some((group) => group.groupId === id), id);
  assert.ok(compiled.deploymentGroups.some((group) => group.groupId === fallbackSource.groupId));
  assert.deepEqual(compiled.modelGroups?.map((group) => group.modelGroupId), ['aa-fast']);
  assert.ok(compiled.deployments.length < tenant.deployments.length / 2);
});

it('preserves reviewed ModelGroup order and gives each fixture independent source and registry objects', () => {
  const first = compactAdminAuthoring([PRIMARY_CHAT], ['aa-cost', 'aa-fast']);
  const second = compactAdminAuthoring([PRIMARY_CHAT], ['aa-cost', 'aa-fast']);
  assert.deepEqual(TenantConfigurationSchema.parse(second.tenantConfiguration).modelGroups?.map((group) => group.modelGroupId), ['aa-fast', 'aa-cost']);
  const snapshot = structuredClone(second);
  const tenant = first.tenantConfiguration as { deploymentGroups: Array<{ publicModelId: string }> };
  tenant.deploymentGroups[0]!.publicModelId = 'changed-by-one-test';
  (first.adapterRegistry as { manifests: unknown[] }).manifests.splice(0);
  assert.deepEqual(second, snapshot);
  assert.ok(compileStoredAuthoring(second).deploymentGroups.some((group) => group.groupId === PRIMARY_CHAT));
});

it('admits a single-Group fixture with only its provider and registry dependency closure', () => {
  const installed = compactAdminAuthority([PRIMARY_CHAT]);
  const source = installed.authoring;
  const catalogue = source.catalogue as CatalogueArtifact;
  const adapters = source.adapterRegistry as AdapterRegistrySnapshot;
  const behaviors = source.behaviorContractRegistry as BehaviorContractRegistrySnapshot;
  const projections = source.projectionContractRegistry as ProjectionContractRegistrySnapshot;
  const routing = source.routingStrategyRegistry as RoutingStrategyRegistrySnapshot;
  const metadata = source.modelMetadata as ModelMetadataArtifact;
  assert.equal(catalogue.providers.length, 1);
  assert.equal(catalogue.endpoints.length, 1);
  assert.equal(adapters.manifests.length, 1);
  assert.equal(behaviors.upstreamCapabilities.length, 1);
  assert.ok(behaviors.behaviorContracts.length < (AUTHORING.behaviorContractRegistry as BehaviorContractRegistrySnapshot).behaviorContracts.length);
  assert.ok(behaviors.parameterDomains.length < (AUTHORING.behaviorContractRegistry as BehaviorContractRegistrySnapshot).parameterDomains.length);
  assert.equal(projections.contracts.length, 1);
  // Only the Group's own strategy: an operator's provider order keeps it.
  const groupStrategy = TenantConfigurationSchema.parse(source.tenantConfiguration).deploymentGroups[0]!.routing.routingStrategyRef.routingStrategyId;
  assert.deepEqual(routing.strategies.map((strategy) => strategy.routingStrategyId), [groupStrategy]);
  assert.equal(metadata.endpoints.length, 1);
  assert.equal(metadata.models.length, 1);
  const compiled = compileStoredAuthoring(source);
  assert.deepEqual(installed.admit(compiled).input, compiled);
  const reinstalled = testAuthorityOver(source);
  assert.deepEqual(reinstalled.authority.input, compiled, 'a later installation retains the compact source registry authority');
  assert.doesNotThrow(() => reinstalled.validate());
});
