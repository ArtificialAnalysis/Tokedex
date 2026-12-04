// A stored catalogue from an earlier build can use shapes this build's schemas
// no longer accept, so the review cannot compile it to compare with the
// installed catalogue. Each table entry names one retired shape exactly, as
// every build that shipped it stored it, and the in-memory rewrite that lets
// the comparison compile. A near miss is not rewritten and stays unknown.
// Rewritten documents are only ever a comparison baseline: nothing here is
// written to the store, and the installed catalogue is never rewritten.
import { isDeepStrictEqual } from 'node:util';
import { sealArtifact } from '@tokedex/provider-configuration';
import type { CompiledGatewayAuthoring } from '../compiled/authoring.js';

/** A behaviour the stored catalogue had that this build retired, and the Groups it changes. */
export interface RetiredBehaviour {
  readonly shape: string;
  readonly change: string;
  readonly retiredBy: string;
  readonly groupIds: readonly string[];
}

type Json = Record<string, unknown>;
const FAILURE_CLASSES = ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error'];
const COOLDOWN = { cooldownMs: 30000, shared: { cooldownMs: 30000, minConsumers: 5, signalThreshold: 2, windowMs: 60000 }, threshold: 2, windowMs: 60000 };

/** Least-busy routing, retired by "Remove the least-busy routing strategy": multi-host Groups route in order instead. */
const LEAST_BUSY = {
  shape: 'least-busy-routing.v1',
  retiredBy: 'Remove the least-busy routing strategy',
  change: 'Routing changes from least-busy to ordered',
  routing: {
    cooldown: COOLDOWN, fallbackEligibleFailureClasses: FAILURE_CLASSES, maximumNativeAttempts: 2,
    routingStrategyId: 'routing.least-busy.v1', routingStrategyVersion: '1.0.0', withinGroupRetryableFailureClasses: FAILURE_CLASSES,
  },
  modelGroup: {
    cooldown: COOLDOWN, facts: {}, fallbackEligibleFailureClasses: [...FAILURE_CLASSES, 'context-length-exceeded'], id: 'model-group.least-busy.v1',
    language: 'strategy-tree.v1', maximumNativeAttempts: 16, strategy: { pipeline: [{ sort: [{ 'least-busy': 'asc' }] }] }, version: '2.0.0',
  },
  reference: { routingStrategyId: 'routing.least-busy.v1', routingStrategyVersion: '1.0.0' },
  replacement: 'routing.ordered.v1',
} as const;

/**
 * The stored authoring with every retired shape rewritten for comparison, or
 * undefined when it holds none, or holds one that does not match the table
 * exactly. The caller verifies the stored seals first.
 */
export function comparableRetiredAuthoring(stored: CompiledGatewayAuthoring, installed: CompiledGatewayAuthoring):
  { readonly authoring: CompiledGatewayAuthoring; readonly retiredBehaviour: readonly RetiredBehaviour[] } | undefined {
  const routing = stored.routingStrategyRegistry as unknown as Json & { strategies: readonly Json[] };
  const modelGroups = stored.modelGroupStrategyRegistry as unknown as (Json & { strategies: readonly Json[] }) | undefined;
  const tenant = stored.tenantConfiguration as unknown as Json & { deploymentGroups: readonly (Json & { groupId: string; routing: Json })[] };
  const installedRouting = (installed.routingStrategyRegistry as unknown as { strategies: readonly Json[] }).strategies;
  const replacement = installedRouting.find((entry) => entry['routingStrategyId'] === LEAST_BUSY.replacement);
  const retired = routing.strategies.filter((entry) => entry['routingStrategyId'] === LEAST_BUSY.reference.routingStrategyId);
  if (replacement === undefined || retired.length !== 1 || !isDeepStrictEqual(retired[0], LEAST_BUSY.routing)) return undefined;
  if (routing.strategies.some((entry) => entry['routingStrategyId'] === LEAST_BUSY.replacement)) return undefined;
  const retiredModelGroup = modelGroups?.strategies.filter((entry) => entry['id'] === LEAST_BUSY.modelGroup.id) ?? [];
  if (retiredModelGroup.length > 1 || (retiredModelGroup.length === 1 && !isDeepStrictEqual(retiredModelGroup[0], LEAST_BUSY.modelGroup))) return undefined;
  const keptRouting = routing.strategies.filter((entry) => entry !== retired[0]);
  const keptModelGroups = modelGroups?.strategies.filter((entry) => entry !== retiredModelGroup[0]);
  // Cooldown went with least-busy; any other strategy that carries one is not this shape.
  if ([...keptRouting, ...(keptModelGroups ?? [])].some((entry) => 'cooldown' in entry)) return undefined;
  const groupIds: string[] = [];
  const deploymentGroups = tenant.deploymentGroups.map((group) => {
    if (!isDeepStrictEqual(group.routing['routingStrategyRef'], LEAST_BUSY.reference)) return group;
    groupIds.push(group.groupId);
    return { ...group, routing: { ...group.routing, routingStrategyRef: {
      routingStrategyId: replacement['routingStrategyId'], routingStrategyVersion: replacement['routingStrategyVersion'] } } };
  });
  const rewrittenTenant = { ...tenant, deploymentGroups };
  // The retired model-group strategy must be unreferenced, and no other reference to least-busy may remain.
  const remaining = JSON.stringify([rewrittenTenant, stored.catalogue]);
  if (remaining.includes(LEAST_BUSY.reference.routingStrategyId) || remaining.includes(LEAST_BUSY.modelGroup.id)) return undefined;
  const authoring = {
    ...stored,
    tenantConfiguration: reseal('tenant-configuration.v1', rewrittenTenant),
    routingStrategyRegistry: reseal('routing-strategy-registry-snapshot.v1', { ...routing, strategies: [...keptRouting, replacement] }),
    ...(modelGroups === undefined ? {} : { modelGroupStrategyRegistry: reseal('model-group-strategy-registry-snapshot.v1', { ...modelGroups, strategies: keptModelGroups }) }),
  } as unknown as CompiledGatewayAuthoring;
  return { authoring, retiredBehaviour: groupIds.length === 0 ? [] : [{ shape: LEAST_BUSY.shape, change: LEAST_BUSY.change, retiredBy: LEAST_BUSY.retiredBy, groupIds }] };
}

function reseal(domain: string, artifact: Json): Json {
  const { revision: _revision, contentDigest: _digest, ...unsealed } = artifact;
  return sealArtifact(domain, unsealed as Json & { revisionInputs: Record<string, string> });
}
