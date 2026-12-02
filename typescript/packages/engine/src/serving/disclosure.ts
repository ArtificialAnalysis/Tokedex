import type { CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { strategyTreeInputs } from '@tokedex/provider-configuration/strategy';
import type { CompiledServingReceipt } from '../catalogue/compiled-groups.js';
import { strategyDecisionEvidence } from '../catalogue/strategy-tree.js';
import { GatewayError } from '../errors.js';

/** Who served a response, as its host discloses it. Each host writes its own headers. */
export interface ServedDisclosure {
  readonly provider: string;
  readonly model: string;
  readonly deployment?: string;
  /** The sealed strategy that chose the serving deployment. */
  readonly strategy?: string;
  /** What that strategy ranked by, when it ranks by more than authored order. */
  readonly strategyEvidence?: string;
  /** The compiled ModelGroup the request addressed, when it addressed one. */
  readonly modelGroup?: string;
}

/**
 * What a served response discloses, read once from one admitted authority:
 * each deployment's provider and upstream model, each Group's routing
 * strategy, and each ModelGroup's strategy and the inputs it ranks by.
 */
export interface DisclosureIndex {
  readonly deployments: ReadonlyMap<string, { readonly provider: string; readonly model: string }>;
  readonly strategies: ReadonlyMap<string, string>;
  readonly modelGroupStrategies: ReadonlyMap<string, { readonly strategyId: string; readonly staticFacts: boolean }>;
}

// Keyed by authority, then by the effective ModelGroups: one admitted plan's
// ModelGroups can accompany several authorities.
const INDEXES = new WeakMap<object, WeakMap<object, DisclosureIndex>>();

/** The authority's disclosure index, built once per authority and effective ModelGroups. */
export function disclosureIndex(authority: unknown, effective?: Readonly<NonNullable<CompiledProviderConfiguration['modelGroups']>>): DisclosureIndex {
  const configuration = authority as Partial<Pick<CompiledProviderConfiguration, 'deployments' | 'deploymentGroups' | 'modelGroups'>> | null | undefined;
  const deployments = configuration?.deployments;
  const groups = configuration?.deploymentGroups;
  if (configuration === null || configuration === undefined || !Array.isArray(deployments) || !Array.isArray(groups)) {
    throw new GatewayError('Configuration', 'compiled gateway configuration has no deployments or groups to disclose');
  }
  const key = effective ?? configuration;
  let byEffective = INDEXES.get(configuration);
  if (byEffective === undefined) INDEXES.set(configuration, byEffective = new WeakMap());
  const cached = byEffective.get(key);
  if (cached !== undefined) return cached;
  const text = (value: unknown): string => {
    if (typeof value !== 'string' || value.length === 0) throw new GatewayError('Configuration', 'compiled gateway configuration has an unnamed disclosure field');
    return value;
  };
  const modelGroups = effective ?? configuration.modelGroups;
  const index: DisclosureIndex = Object.freeze({
    deployments: new Map(deployments.map((deployment) => [
      text(deployment.deploymentId), Object.freeze({ provider: text(deployment.providerId), model: text(deployment.upstreamModelId) }),
    ])),
    strategies: new Map(groups.map((group) => [text(group.groupId), text(group.routingStrategy?.routingStrategyId)])),
    modelGroupStrategies: new Map((Array.isArray(modelGroups) ? modelGroups : []).map((group) => [
      text(group.modelGroupId),
      Object.freeze({ strategyId: text(group.modelGroupStrategy?.modelGroupStrategyId), ...strategyTreeInputs(group.modelGroupStrategy) }),
    ])),
  });
  byEffective.set(key, index);
  return index;
}

// The serving receipt names no provider or model, so they are read from the
// authority the Engine admitted: the deployment that served, after any retry
// or cross-Group fallback, and the sealed strategy that chose it, the
// addressed ModelGroup's or else that of the Group it served from.
export function servedDisclosure(
  index: DisclosureIndex,
  receipt: CompiledServingReceipt | undefined,
  metadataDigest: string | undefined,
): ServedDisclosure | undefined {
  if (receipt === undefined) return undefined;
  if (receipt.kind === 'provider-managed') return Object.freeze({ provider: receipt.serving.provider, model: receipt.serving.model });
  const served = index.deployments.get(receipt.serving.deploymentId);
  if (served === undefined) return undefined;
  const { modelGroupId } = receipt.serving;
  const modelGroup = modelGroupId === undefined ? undefined : index.modelGroupStrategies.get(modelGroupId);
  const strategy = modelGroupId === undefined ? index.strategies.get(receipt.serving.groupId) : modelGroup?.strategyId;
  const evidence = modelGroup === undefined ? undefined : strategyDecisionEvidence(modelGroup, metadataDigest);
  return Object.freeze({
    provider: served.provider,
    model: served.model,
    deployment: receipt.serving.deploymentId,
    ...(strategy === undefined ? {} : { strategy }),
    ...(evidence === undefined ? {} : { strategyEvidence: evidence }),
    ...(modelGroupId === undefined ? {} : { modelGroup: modelGroupId }),
  });
}
