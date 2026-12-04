// An invented catalogue in the shape builds before ordered routing stored:
// its multi-host Groups route least-busy, sealed as those builds sealed it.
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
