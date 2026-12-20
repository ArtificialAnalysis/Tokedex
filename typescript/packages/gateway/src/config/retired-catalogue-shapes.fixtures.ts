// Invented catalogues in shapes earlier builds stored and this build retired,
// sealed as those builds sealed them.
import assert from 'node:assert/strict';
import { sealArtifact, TenantConfigurationSchema } from '@tokedex/provider-configuration';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';

const FAILURE_CLASSES = ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error'];
export const COOLDOWN = { cooldownMs: 30000, shared: { cooldownMs: 30000, minConsumers: 5, signalThreshold: 2, windowMs: 60000 }, threshold: 2, windowMs: 60000 };

/** An invented catalogue as builds before ordered routing stored it: its multi-host Groups route least-busy. */
export function leastBusyAuthoring(current: CompiledGatewayAuthoring, cooldown: object = COOLDOWN) {
  const unseal = ({ revision: _revision, contentDigest: _digest, ...body }: Record<string, unknown>) => body;
  const routing = structuredClone(current.routingStrategyRegistry) as unknown as Record<string, unknown> & { strategies: Record<string, unknown>[] };
  const modelGroups = structuredClone(current.modelGroupStrategyRegistry) as unknown as Record<string, unknown> & { strategies: Record<string, unknown>[] };
  routing.strategies = [...routing.strategies.filter((entry) => entry['routingStrategyId'] !== 'routing.ordered.v1'), {
    cooldown, fallbackEligibleFailureClasses: FAILURE_CLASSES, maximumNativeAttempts: 2,
    routingStrategyId: 'routing.least-busy.v1', routingStrategyVersion: '1.0.0', withinGroupRetryableFailureClasses: FAILURE_CLASSES,
  }];
  modelGroups.strategies = [...modelGroups.strategies, {
    cooldown: COOLDOWN, facts: {}, fallbackEligibleFailureClasses: [...FAILURE_CLASSES, 'context-length-exceeded'], id: 'model-group.least-busy.v1',
    language: 'strategy-tree.v1', maximumNativeAttempts: 16, strategy: { pipeline: [{ sort: [{ 'least-busy': 'asc' }] }] }, version: '2.0.0',
  }];
  const tenant = TenantConfigurationSchema.parse(current.tenantConfiguration);
  const leastBusy: string[] = [];
  for (const group of tenant.deploymentGroups) {
    if (group.routing.routingStrategyRef.routingStrategyId !== 'routing.ordered.v1') continue;
    group.routing.routingStrategyRef = { routingStrategyId: 'routing.least-busy.v1', routingStrategyVersion: '1.0.0' };
    leastBusy.push(group.groupId);
  }
  assert.ok(leastBusy.length > 0, 'the invented catalogue needs a least-busy Group');
  const authoring = { ...current,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', unseal(tenant as unknown as Record<string, unknown>) as never),
    routingStrategyRegistry: sealArtifact('routing-strategy-registry-snapshot.v1', unseal(routing) as never),
    modelGroupStrategyRegistry: sealArtifact('model-group-strategy-registry-snapshot.v1', unseal(modelGroups) as never),
  } as unknown as CompiledGatewayAuthoring;
  return { authoring, leastBusy };
}

const FORWARDED_CHOICES = [
  ['forward-unhonoured-named-choice', 'operational.named-tool-choice', 'provider.degradation.tools.named_choice_unhonoured'],
  ['forward-unhonoured-required-choice', 'operational.required-tool-choice', 'provider.degradation.tools.required_choice_unhonoured'],
] as const;

/**
 * An invented catalogue as builds before forced-choice refusal stored it: one
 * Chat deployment's policy approves forwarding a required or named tool choice
 * its model does not honour. `reportCode` replaces the rules' report code.
 */
export function forwardedForcedChoiceAuthoring(current: CompiledGatewayAuthoring, reportCode?: string) {
  type Json = Record<string, unknown>;
  type Routed = Json & { endpointId: string; routes: (Json & { operationId: string; degradationIds: string[] })[] };
  const unseal = ({ revision: _revision, contentDigest: _digest, ...body }: Json) => body;
  const catalogue = structuredClone(current.catalogue) as Json & { endpoints: Routed[] };
  const tenant = structuredClone(current.tenantConfiguration) as Json & {
    fidelityPolicies: (Json & { policyId: string; operationApprovals: (Json & { operationId: string; clientDialectId: string; approvedDegradationIds: string[] })[] })[];
    deployments: (Json & { deploymentId: string; endpointId: string; fidelityPolicyId: string })[];
    deploymentGroups: (Json & { groupId: string; clientDialectId: string; deploymentIds: string[] })[];
  };
  const adapter = structuredClone(current.adapterRegistry) as Json & { manifests: (Json & { adapterId: string; operations: (Json & { operationId: string; degradationRules: Json[] })[] })[] };
  const behaviour = structuredClone(current.behaviorContractRegistry) as Json & { upstreamCapabilities: (Routed & { adapterManifestRef: { adapterId: string } })[] };
  const projection = structuredClone(current.projectionContractRegistry) as Json & { contracts: (Json & { clientDialectId: string; fidelityCeiling: Json & { allowedDegradationIds: string[] } })[] };
  const ids = FORWARDED_CHOICES.map(([id]) => id);
  const chat = (approval: { operationId: string; clientDialectId: string }) => approval.operationId === 'chat.completions' && approval.clientDialectId === 'openai.chat-completions';
  const deployment = tenant.deployments.find((candidate) => tenant.fidelityPolicies.find((policy) => policy.policyId === candidate.fidelityPolicyId)
    ?.operationApprovals.some(chat) && tenant.deploymentGroups.some((group) => group.clientDialectId === 'openai.chat-completions' && group.deploymentIds.includes(candidate.deploymentId)));
  assert.ok(deployment !== undefined, 'the invented catalogue needs a Chat deployment with a best-effort Chat approval');
  const policy = tenant.fidelityPolicies.find((candidate) => candidate.policyId === deployment.fidelityPolicyId)!;
  policy.operationApprovals.find(chat)!.approvedDegradationIds.push(...ids);
  const capability = behaviour.upstreamCapabilities.find((entry) => entry.endpointId === deployment.endpointId)!;
  for (const routed of [capability, catalogue.endpoints.find((entry) => entry.endpointId === deployment.endpointId)!]) {
    for (const route of routed.routes) if (route.operationId === 'chat.completions') route.degradationIds.push(...ids);
  }
  const operation = adapter.manifests.find((manifest) => manifest.adapterId === capability.adapterManifestRef.adapterId)!
    .operations.find((entry) => entry.operationId === 'chat.completions')!;
  operation.degradationRules.push(...FORWARDED_CHOICES.map(([degradationId, semanticFeatureId, code]) => ({
    action: 'forward_unhonoured', degradationId, operationId: 'chat.completions',
    resultContract: { kind: 'reported-degradation', reportCode: reportCode ?? code }, semanticClass: 'operational',
    when: { canonicalPath: '$.toolChoice', semanticFeatureId },
  })));
  for (const contract of projection.contracts) if (contract.clientDialectId === 'openai.chat-completions') contract.fidelityCeiling.allowedDegradationIds.push(...ids);
  const forwarding = new Set(tenant.deployments.filter((entry) => entry.fidelityPolicyId === policy.policyId).map((entry) => entry.deploymentId));
  const groups = tenant.deploymentGroups.filter((group) => group.clientDialectId === 'openai.chat-completions' && group.deploymentIds.some((id) => forwarding.has(id)))
    .map((group) => group.groupId);
  const authoring = { ...current,
    catalogue: sealArtifact('catalogue.v1', unseal(catalogue) as never),
    tenantConfiguration: sealArtifact('tenant-configuration.v1', unseal(tenant) as never),
    adapterRegistry: sealArtifact('adapter-registry-snapshot.v1', unseal(adapter) as never),
    behaviorContractRegistry: sealArtifact('behavior-contract-registry-snapshot.v1', unseal(behaviour) as never),
    projectionContractRegistry: sealArtifact('projection-contract-registry-snapshot.v1', unseal(projection) as never),
  } as unknown as CompiledGatewayAuthoring;
  return { authoring, groups };
}

/**
 * `current` with a measured output speed on every model metadata variant,
 * under each of `names`: `medianAnswerOutputTokensPerSecond` alone is how
 * builds before the rename stored it.
 */
export function measuredSpeedAuthoring(current: CompiledGatewayAuthoring, names: readonly string[]): CompiledGatewayAuthoring {
  const { revision: _revision, contentDigest: _digest, ...metadata } = structuredClone(current.modelMetadata) as unknown as Record<string, unknown> & { models: { variants: Record<string, unknown>[] }[] };
  for (const variant of metadata.models.flatMap((model) => model.variants)) for (const name of names) variant[name] = 100;
  return { ...current, modelMetadata: sealArtifact('model-metadata.v3', metadata as never) } as unknown as CompiledGatewayAuthoring;
}
