// Narrow mutable authoring for the gateway. The operator may change only
// Deployment Groups in the tenant document; catalogue, deployments, adapter
// manifests, and every executable registry remain the installed authority's
// responsibility.

import {
  TenantConfigurationSchema,
  sealArtifact,
  type CompiledProviderConfiguration,
  type DeploymentGroup,
} from '@tokedex/provider-configuration';
import { GatewayError } from '@tokedex/engine';
import { compileStoredAuthoring, narrowCompiledGatewayAuthoring, type CompiledGatewayAuthoring } from './authoring.js';
import type { StoreState } from '../config/store-state.js';
import { applyReviewedToggle, assertExpectedToggle, type ModelToggleChange } from './toggle-changes.js';

export type DeploymentGroupMutation =
  | { readonly kind: 'enable'; readonly groupId: string; readonly listed?: boolean }
  | { readonly kind: 'disable'; readonly groupId: string };

export interface PreparedDeploymentGroupMutation {
  /** Complete durable authoring closure with only tenant Groups changed. */
  readonly authoring: CompiledGatewayAuthoring;
  /** Recompiled candidate; installed trusted composition must admit it before persistence. */
  readonly compiled: CompiledProviderConfiguration;
}

/** Gateway bridge used by the control plane; it never exposes raw registry edits. */
export interface CompiledGroupManager {
  mutate(state: StoreState, mutation: DeploymentGroupMutation): StoreState;
  mutateToggles(state: StoreState, changes: readonly ModelToggleChange[]): StoreState;
  group(state: StoreState, groupId: string): DeploymentGroup;
}

/**
 * Bind Group authoring to the gateway's installed-composition admission gate.
 * Admission runs during control-plane preparation, before durable publication
 * and before the compiled controller is allowed to activate the candidate.
 */
export function createCompiledGroupManager(
  admit: (compiled: CompiledProviderConfiguration) => unknown,
): CompiledGroupManager {
  return {
    mutateToggles(state, changes) {
      const authoring = narrowCompiledGatewayAuthoring(state.compiledAuthoring);
      const tenant = narrowTenantConfiguration(authoring.tenantConfiguration);
      const groups = new Map(tenant.deploymentGroups.map((group) => [group.groupId, group]));
      for (const change of changes) {
        const group = change.kind === 'group' ? groups.get(change.id) : undefined;
        if (group === undefined) throw new GatewayError('NotFound', `no Group ${JSON.stringify(change.id.slice(0, 128))}`);
        assertExpectedToggle(change, { enabled: group.enabled, listed: group.enabled && group.discovery.listed });
        const flags = applyReviewedToggle({ enabled: group.enabled, listed: group.discovery.listed }, change);
        groups.set(change.id, { ...group, enabled: flags.enabled, discovery: { listed: flags.listed } });
      }
      const prepared = prepareChangedGroups(authoring, tenant, [...groups.values()]);
      try { admit(prepared.compiled); }
      catch { throw new GatewayError('Configuration', 'compiled Deployment Group candidate is not admitted by installed authority'); }
      return { ...state, compiledAuthoring: prepared.authoring };
    },
    mutate(state, mutation) {
      if (state.compiledAuthoring === undefined) {
        throw new GatewayError('Configuration', 'compiled Deployment Group authoring is not initialized for this store');
      }
      const prepared = prepareDeploymentGroupMutation(state.compiledAuthoring, mutation);
      try {
        admit(prepared.compiled);
      } catch {
        throw new GatewayError('Configuration', 'compiled Deployment Group candidate is not admitted by installed authority');
      }
      return { ...state, compiledAuthoring: prepared.authoring };
    },
    group(state, groupId) {
      if (state.compiledAuthoring === undefined) {
        throw new GatewayError('Configuration', 'compiled Deployment Group authoring is not initialized for this store');
      }
      const tenant = narrowTenantConfiguration(state.compiledAuthoring.tenantConfiguration);
      const group = tenant.deploymentGroups.find((candidate) => candidate.groupId === mutationGroupId(groupId));
      if (group === undefined) throw new GatewayError('Configuration', 'compiled Deployment Group does not exist');
      return group;
    },
  };
}

/**
 * Prepare a Deployment Group mutation without broadening editable authority.
 *
 * The returned candidate has already passed the sealed compiler closure. The
 * gateway still performs its installed-composition admission before credentials,
 * persistence, or activation; recompilation proves coherent source documents,
 * not approval of arbitrary newly-resealed executable registries.
 */
export function prepareDeploymentGroupMutation(
  stored: unknown,
  mutation: DeploymentGroupMutation,
): PreparedDeploymentGroupMutation {
  const authoring = narrowCompiledGatewayAuthoring(stored);
  const tenant = narrowTenantConfiguration(authoring.tenantConfiguration);
  const groups = mutateGroups(tenant.deploymentGroups, mutation);
  return prepareChangedGroups(authoring, tenant, groups);
}

function prepareChangedGroups(
  authoring: CompiledGatewayAuthoring,
  tenant: ReturnType<typeof narrowTenantConfiguration>,
  groups: readonly DeploymentGroup[],
): PreparedDeploymentGroupMutation {
  const { revision: _revision, contentDigest: _contentDigest, ...tenantBody } = tenant;
  const nextTenant = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...tenantBody,
    deploymentGroups: groups,
  }));
  const next: CompiledGatewayAuthoring = { ...authoring, tenantConfiguration: nextTenant };
  try {
    return { authoring: next, compiled: compileStoredAuthoring(next) };
  } catch {
    // Control-plane input must not reflect arbitrary caller tokens back
    // through compiler diagnostic text.
    throw new GatewayError('Configuration', 'compiled Deployment Group candidate is not admitted by the sealed authority');
  }
}

/**
 * The stored tenant document, proven against its schema.
 *
 * Exported because the control plane reads `providerTenants[].credentialResolverRef`
 * off the same document to report which provider credentials this gateway binds.
 * It parses rather than structurally pokes at the value so that reader and this
 * one cannot disagree about what a valid tenant document is.
 */
export function narrowTenantConfiguration(value: unknown) {
  try {
    return TenantConfigurationSchema.parse(value);
  } catch {
    throw new GatewayError('Configuration', 'stored compiled tenant authoring is invalid');
  }
}

function mutationGroupId(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    throw new GatewayError('Configuration', 'compiled Deployment Group identifier is invalid');
  }
  return value;
}

function mutateGroups(
  current: readonly DeploymentGroup[],
  mutation: DeploymentGroupMutation,
): readonly DeploymentGroup[] {
  const groupId = mutationGroupId(mutation.groupId);
  let found = false;
  const next = current.map((group) => {
    if (group.groupId !== groupId) return group;
    found = true;
    if (mutation.kind === 'disable') {
      return { ...group, enabled: false, discovery: { listed: false } };
    }
    // Re-enabling a public Group restores discovery by default. A caller can
    // explicitly retain an enabled-but-undiscoverable Group with listed:false.
    return { ...group, enabled: true, discovery: { listed: mutation.listed ?? true } };
  });
  if (!found) throw new GatewayError('Configuration', 'compiled Deployment Group does not exist');
  return next;
}
