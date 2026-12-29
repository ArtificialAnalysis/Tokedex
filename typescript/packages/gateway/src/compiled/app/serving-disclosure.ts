import type { PriceKey } from '../../pricing/types.js';
import type { StreamCutPolicy } from '../../limits/port.js';
import { type DisclosureIndex, disclosureIndex, GatewayError } from '@tokedex/engine';
import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';

export interface ServingDisclosure {
  readonly deployments: ReadonlyMap<string, PriceKey & { readonly providerApiId: string; readonly endpointId: string }>;
  readonly streamCutPolicies: ReadonlyMap<string, { readonly wireModelId: string; readonly operations: ReadonlyMap<string, StreamCutPolicy> }>;
  /** The most output each deployment that declares a ceiling produces (`limits.maxOutputTokens`), by id. */
  readonly outputCeilings: ReadonlyMap<string, number>;
  /** The largest of `outputCeilings` and the installed floor; undefined when neither declares one. */
  readonly largestOutputCeiling: number | undefined;
  /** Whether each deployment that declares variants may reason (any variant's `reasoning` is `enabled`), by id. */
  readonly reasoning: ReadonlyMap<string, boolean>;
  /** Each Group's deployments and the Groups it may fall back or route to, for pricing every candidate a request may reach. */
  readonly groups: ReadonlyMap<string, { readonly deploymentIds: readonly string[]; readonly onwardGroupIds: readonly string[] }>;
  /** Who served a response, as its disclosure headers name it. */
  readonly served: DisclosureIndex;
  /**
   * The provider access judges each custom model's deployment by
   * (`customModelProviders`); absent for reviewed serving, whose deployments
   * it judges by their own `provider`.
   */
  readonly accessProviders?: ReadonlyMap<string, string>;
}

/** The provider a deployment is turned off with in a workspace. */
export function accessProviderOf(disclosure: ServingDisclosure, deploymentId: string): string | undefined {
  return disclosure.accessProviders?.get(deploymentId) ?? disclosure.deployments.get(deploymentId)?.provider;
}

// The serving receipt names no provider or model. Like the managed Worker,
// read them from the exact configuration the Engine has just admitted.
/** The largest `limits.maxOutputTokens` any deployment of a compiled configuration declares; undefined when none does. */
export function largestDeclaredOutputCeiling(input: unknown): number | undefined {
  const deployments = (input as { readonly deployments?: unknown } | null)?.deployments;
  const ceilings = (Array.isArray(deployments) ? deployments : []).flatMap((deployment) => {
    const ceiling: unknown = (deployment as { readonly limits?: { readonly maxOutputTokens?: unknown } } | null)?.limits?.maxOutputTokens;
    return typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling > 0 ? [ceiling] : [];
  });
  return ceilings.length === 0 ? undefined : Math.max(...ceilings);
}

export function servingDisclosure(input: unknown, outputCeilingFloor?: number, effective?: Parameters<typeof disclosureIndex>[1]): ServingDisclosure {
  const configuration = input as Partial<Pick<CompiledProviderConfiguration, 'deployments' | 'deploymentGroups'>> | null;
  const deployments: CompiledProviderConfiguration['deployments'] | undefined = configuration?.deployments;
  const groups = configuration?.deploymentGroups;
  if (!Array.isArray(deployments) || !Array.isArray(groups)) {
    throw new GatewayError('Configuration', 'compiled gateway configuration has no deployments or groups to disclose');
  }
  const text = (value: unknown): string => {
    if (typeof value !== 'string' || value.length === 0) throw new GatewayError('Configuration', 'compiled gateway configuration has an unnamed disclosure field');
    return value;
  };
  const outputCeilings = new Map(deployments.flatMap((deployment) => {
    const ceiling: unknown = deployment.limits?.maxOutputTokens;
    return typeof ceiling === 'number' && Number.isSafeInteger(ceiling) && ceiling > 0 ? [[text(deployment.deploymentId), ceiling] as const] : [];
  }));
  const reasoning = new Map(deployments.flatMap((deployment) => {
    const variants: unknown = (deployment as { readonly variants?: unknown }).variants;
    if (!Array.isArray(variants) || variants.length === 0) return [];
    return [[text(deployment.deploymentId), variants.some((variant) => (variant as { readonly reasoning?: unknown } | null)?.reasoning === 'enabled')] as const];
  }));
  const streamCutPolicies: ServingDisclosure['streamCutPolicies'] = new Map(deployments.flatMap((deployment: CompiledProviderConfiguration['deployments'][number]) => {
    const outputTokensPerSecond = deployment.outputTokensPerSecond;
    if (outputTokensPerSecond === undefined) return [];
    const operations = new Map(deployment.operations.flatMap((operation) => operation.streamCancellation === undefined ? [] : [[
      operation.operationId, { ...operation.streamCancellation, outputTokensPerSecond },
    ] as const]));
    return operations.size === 0 ? [] : [[deployment.deploymentId, { wireModelId: deployment.wireModelId ?? deployment.upstreamModelId, operations }] as const];
  }));
  return {
    reasoning,
    streamCutPolicies,
    deployments: new Map(deployments.map((deployment) => [
      text(deployment.deploymentId), Object.freeze({
        provider: text(deployment.providerId), model: text(deployment.upstreamModelId),
        providerApiId: text(deployment.providerApiId), endpointId: text(deployment.endpointId),
      }),
    ])),
    outputCeilings,
    largestOutputCeiling: outputCeilings.size === 0 && outputCeilingFloor === undefined ? undefined : Math.max(...outputCeilings.values(), outputCeilingFloor ?? 0),
    groups: new Map(groups.map((group) => [text(group.groupId), Object.freeze({
      deploymentIds: Object.freeze([...(group.deploymentIds ?? [])]),
      onwardGroupIds: Object.freeze([
        ...(group.routing?.fallbackRules ?? []).flatMap((rule) => rule.fallbackGroupIds ?? []),
        ...(group.routing?.capabilityRoutes ?? []).map((route) => route.groupId),
        ...(group.routing?.whenUnavailableGroupId === undefined ? [] : [group.routing.whenUnavailableGroupId]),
      ]),
    })])),
    served: disclosureIndex(input, effective),
  };
}

/** Reviewed disclosure with the operator tier's deployments and Groups added; ModelGroups stay the reviewed ones. */
export function combinedDisclosure(reviewed: ServingDisclosure, operator: ServingDisclosure): ServingDisclosure {
  const outputCeilings = new Map([...reviewed.outputCeilings, ...operator.outputCeilings]);
  const largest = [reviewed.largestOutputCeiling, operator.largestOutputCeiling].filter((ceiling) => ceiling !== undefined);
  return Object.freeze({
    deployments: new Map([...reviewed.deployments, ...operator.deployments]),
    streamCutPolicies: new Map([...reviewed.streamCutPolicies].filter(([id]) => !operator.deployments.has(id))),
    outputCeilings,
    largestOutputCeiling: largest.length === 0 ? undefined : Math.max(...largest),
    reasoning: new Map([...reviewed.reasoning, ...operator.reasoning]),
    groups: new Map([...reviewed.groups, ...operator.groups]),
    served: Object.freeze({
      deployments: new Map([...reviewed.served.deployments, ...operator.served.deployments]),
      strategies: new Map([...reviewed.served.strategies, ...operator.served.strategies]),
      modelGroupStrategies: reviewed.served.modelGroupStrategies,
    }),
    accessProviders: new Map([...reviewed.deployments].map(([id, deployment]) => [id, deployment.provider] as const).concat([...operator.accessProviders ?? []])),
  });
}
