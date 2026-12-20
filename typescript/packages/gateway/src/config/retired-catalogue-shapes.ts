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
 * Forwarding a required or named tool choice the model does not honour, retired
 * by "Refuse a forced tool choice the model may not honour, under either policy":
 * such a choice is refused instead, and a Group serves it only through a member
 * that honours it. Each rule, as every build that shipped it stored it.
 */
const FORCED_CHOICE = {
  shape: 'forward-unhonoured-forced-tool-choice.v1',
  retiredBy: 'Refuse a forced tool choice the model may not honour, under either policy',
  change: 'A required or named tool choice the model does not honour is refused instead of forwarded',
  rules: new Map<string, Json>([
    ['forward-unhonoured-named-choice', {
      action: 'forward_unhonoured', semanticClass: 'operational', when: { canonicalPath: '$.toolChoice', semanticFeatureId: 'operational.named-tool-choice' },
      resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.tools.named_choice_unhonoured' },
    }],
    ['forward-unhonoured-required-choice', {
      action: 'forward_unhonoured', semanticClass: 'operational', when: { canonicalPath: '$.toolChoice', semanticFeatureId: 'operational.required-tool-choice' },
      resultContract: { kind: 'reported-degradation', reportCode: 'provider.degradation.tools.required_choice_unhonoured' },
    }],
  ]),
} as const;

/**
 * The measured output speed, stored in each model metadata variant as
 * `medianAnswerOutputTokensPerSecond` until "Charge a cut stream at four times
 * AA's Perf v3 output speed, and rename the speed field" named it
 * `outputTokensPerSecond`. Only the name changed, so it retires no behaviour.
 */
const SPEED_NAME = { earlier: 'medianAnswerOutputTokensPerSecond', current: 'outputTokensPerSecond' } as const;

/** One retired shape's rewrite: 'absent' when the stored authoring has none of it, undefined on a near miss. */
type Rewrite = (stored: CompiledGatewayAuthoring, installed: CompiledGatewayAuthoring) =>
  { readonly authoring: CompiledGatewayAuthoring; readonly retiredBehaviour: readonly RetiredBehaviour[] } | 'absent' | undefined;

/**
 * The stored authoring with every retired shape rewritten for comparison, or
 * undefined when it holds none, or holds one that does not match the table
 * exactly. The caller verifies the stored seals first.
 */
export function comparableRetiredAuthoring(stored: CompiledGatewayAuthoring, installed: CompiledGatewayAuthoring):
  { readonly authoring: CompiledGatewayAuthoring; readonly retiredBehaviour: readonly RetiredBehaviour[] } | undefined {
  let authoring = stored;
  const retiredBehaviour: RetiredBehaviour[] = [];
  let rewritten = false;
  for (const rewrite of [withoutLeastBusy, withoutForwardedForcedChoice, withCurrentSpeedName]) {
    const result = rewrite(authoring, installed);
    if (result === undefined) return undefined;
    if (result === 'absent') continue;
    rewritten = true;
    authoring = result.authoring;
    retiredBehaviour.push(...result.retiredBehaviour);
  }
  return rewritten ? { authoring, retiredBehaviour } : undefined;
}

const withoutLeastBusy: Rewrite = (stored, installed) => {
  const routing = stored.routingStrategyRegistry as unknown as Json & { strategies: readonly Json[] };
  const modelGroups = stored.modelGroupStrategyRegistry as unknown as (Json & { strategies: readonly Json[] }) | undefined;
  const tenant = stored.tenantConfiguration as unknown as Json & { deploymentGroups: readonly (Json & { groupId: string; routing: Json })[] };
  const installedRouting = (installed.routingStrategyRegistry as unknown as { strategies: readonly Json[] }).strategies;
  const replacement = installedRouting.find((entry) => entry['routingStrategyId'] === LEAST_BUSY.replacement);
  const retired = routing.strategies.filter((entry) => entry['routingStrategyId'] === LEAST_BUSY.reference.routingStrategyId);
  const text = JSON.stringify(stored);
  if (!text.includes(LEAST_BUSY.reference.routingStrategyId) && !text.includes(LEAST_BUSY.modelGroup.id)) return 'absent';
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
};

const withoutForwardedForcedChoice: Rewrite = (stored) => {
  const retiredIds = [...FORCED_CHOICE.rules.keys()];
  const mentions = (value: unknown) => { const text = JSON.stringify(value ?? null); return retiredIds.some((id) => text.includes(id)); };
  if (!mentions(stored)) return 'absent';
  type Rule = Json & { degradationId: string; operationId: string };
  type Manifest = Json & { operations: (Json & { degradationRules: Rule[] })[] };
  type Routed = Json & { routes: (Json & { degradationIds: string[] })[] };
  type Approval = Json & { clientDialectId: string; approvedDegradationIds: string[] };
  type Policy = Json & { policyId: string; operationApprovals: Approval[] };
  type Tenant = Json & { fidelityPolicies: Policy[]; deployments: (Json & { deploymentId: string; fidelityPolicyId: string })[];
    deploymentGroups: (Json & { groupId: string; clientDialectId: string; deploymentIds: string[] })[] };
  const adapter = structuredClone(stored.adapterRegistry) as Json & { manifests: Manifest[] };
  const catalogue = structuredClone(stored.catalogue) as Json & { endpoints: Routed[] };
  const behaviour = structuredClone(stored.behaviorContractRegistry) as Json & { upstreamCapabilities: Routed[] };
  const projection = structuredClone(stored.projectionContractRegistry) as Json & { contracts: (Json & { fidelityCeiling: Json & { allowedDegradationIds: string[] } })[] };
  const tenant = structuredClone(stored.tenantConfiguration) as Tenant;
  const retired = (id: string) => FORCED_CHOICE.rules.has(id);
  for (const operation of adapter.manifests.flatMap((manifest) => manifest.operations)) {
    for (const { degradationId, operationId: _operationId, ...rule } of operation.degradationRules) {
      if (retired(degradationId) && !isDeepStrictEqual(rule, FORCED_CHOICE.rules.get(degradationId))) return undefined;
    }
    operation.degradationRules = operation.degradationRules.filter((rule) => !retired(rule.degradationId));
  }
  const kept = (ids: string[]) => ids.filter((id) => !retired(id));
  for (const route of [...catalogue.endpoints, ...behaviour.upstreamCapabilities].flatMap((entry) => entry.routes)) route.degradationIds = kept(route.degradationIds);
  for (const contract of projection.contracts) contract.fidelityCeiling.allowedDegradationIds = kept(contract.fidelityCeiling.allowedDegradationIds);
  // The Groups that served a forced choice unhonoured: a member's policy approved forwarding it to the Group's callers.
  const forwarding = new Map(tenant.fidelityPolicies.map((policy) => [policy.policyId, new Set(policy.operationApprovals
    .filter((approval) => approval.approvedDegradationIds.some(retired)).map((approval) => approval.clientDialectId))]));
  const policyOf = new Map(tenant.deployments.map((deployment) => [deployment.deploymentId, deployment.fidelityPolicyId]));
  const groupIds = tenant.deploymentGroups.filter((group) => group.deploymentIds
    .some((id) => forwarding.get(policyOf.get(id) ?? '')?.has(group.clientDialectId))).map((group) => group.groupId);
  for (const policy of tenant.fidelityPolicies) {
    for (const approval of policy.operationApprovals) {
      approval.approvedDegradationIds = kept(approval.approvedDegradationIds);
      // Forwarding the choice was never an approval's only loss in a shipped build.
      if (approval.approvedDegradationIds.length === 0) return undefined;
    }
  }
  const rewritten = { catalogue, tenantConfiguration: tenant, adapterRegistry: adapter, behaviorContractRegistry: behaviour, projectionContractRegistry: projection };
  // Any other reference to the retired rules is not this shape.
  if (mentions({ ...stored, ...rewritten })) return undefined;
  const authoring = {
    ...stored,
    catalogue: reseal('catalogue.v1', catalogue),
    tenantConfiguration: reseal('tenant-configuration.v1', tenant),
    adapterRegistry: reseal('adapter-registry-snapshot.v1', adapter),
    behaviorContractRegistry: reseal('behavior-contract-registry-snapshot.v1', behaviour),
    projectionContractRegistry: reseal('projection-contract-registry-snapshot.v1', projection),
  } as unknown as CompiledGatewayAuthoring;
  return { authoring, retiredBehaviour: groupIds.length === 0 ? [] : [{ shape: FORCED_CHOICE.shape, change: FORCED_CHOICE.change, retiredBy: FORCED_CHOICE.retiredBy, groupIds }] };
};

const withCurrentSpeedName: Rewrite = (stored) => {
  const mentions = (value: unknown) => JSON.stringify(value ?? null).includes(JSON.stringify(SPEED_NAME.earlier));
  if (!mentions(stored.modelMetadata)) return 'absent';
  const metadata = stored.modelMetadata as unknown as Json & { models: unknown };
  if (!Array.isArray(metadata.models)) return undefined;
  let both = false;
  const models = (metadata.models as unknown[]).map((model) => {
    const variants = (model as { variants?: unknown } | null)?.variants;
    if (!Array.isArray(variants)) return model;
    return { ...(model as Json), variants: variants.map((variant: unknown) => {
      if (variant === null || typeof variant !== 'object' || !Object.hasOwn(variant, SPEED_NAME.earlier)) return variant;
      if (Object.hasOwn(variant, SPEED_NAME.current)) both = true;
      return Object.fromEntries(Object.entries(variant).map(([key, value]) => [key === SPEED_NAME.earlier ? SPEED_NAME.current : key, value]));
    }) };
  });
  const rewritten = { ...metadata, models };
  // A variant that carries both names, or the earlier name anywhere but a variant, is not this shape.
  if (both || mentions(rewritten)) return undefined;
  return { authoring: { ...stored, modelMetadata: reseal('model-metadata.v3', rewritten) } as unknown as CompiledGatewayAuthoring, retiredBehaviour: [] };
};

function reseal(domain: string, artifact: Json): Json {
  const { revision: _revision, contentDigest: _digest, ...unsealed } = artifact;
  return sealArtifact(domain, unsealed as Json & { revisionInputs: Record<string, string> });
}
