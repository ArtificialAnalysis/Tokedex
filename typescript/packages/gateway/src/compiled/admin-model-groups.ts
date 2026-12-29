// Operator and reviewed ModelGroups in the derived tenant. A compiled Model
// Group has one public id, while addresses are per client dialect, so each (Model
// Group, address) pair compiles to its own ModelGroup over the dialects that
// address targets. A reviewed Group that lost its address but is still named by
// a ModelGroup member or a fallback rule stays reachable as a member-only
// instance, and every reference is rewritten to it.

import {
  addressedGroupRoutes,
  CatalogueArtifactSchema,
  ModelGroupStrategyRegistrySnapshotSchema,
  TenantConfigurationSchema,
  memberOnlyGroup,
  memberOnlyGroupId,
  referencedGroupIds,
  retargetGroupReferences,
  type DeploymentGroup,
  type ModelGroup,
  type TenantConfiguration,
  type StrategyTree,
  type ModelGroupStrategy,
  type TrustedModelMetadata,
  compileOperatorModelGroupStrategy,
  reviewedStrategyTree,
  parseStrategyTreeValue,
  indexModelMetadata,
  strategyTreeProviderSelections,
  type StrategyTreeEvaluation,
  type StrategyTreeMember,
} from '@tokedex/provider-configuration';
import { memberPriceValue } from '@tokedex/provider-configuration/strategy';
import { providerAllowed, evaluateModelGroupSelection } from '@tokedex/engine';
import { OPERATOR_PROVIDER_ID } from '@tokedex/custom-models';
import { getInstalledModelGroupStrategies, getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { validateModelMetadataArtifact } from '@tokedex/provider-configuration/model-metadata';
import { isCustomMember, type AdminAddressRow, type AdminIntent, type AdminModelGroup } from './admin-intent.js';
import { AdminIntentError, AdminModelGroupAddressError, AdminModelGroupError, AdminReferencedGroupError, quote } from './admin-intent-errors.js';
import { parsedDocument, type CompiledGatewayAuthoring } from './authoring.js';
import { releaseSlug } from './model-releases.js';
import { isDeepStrictEqual } from 'node:util';

/** Every class a pinned ModelGroup strategy may fall back on: what parsing admits and capabilities offer. */
export const MODEL_GROUP_FAILURE_CLASSES: readonly string[] = [
  ...new Set(getInstalledModelGroupStrategies().strategies.flatMap((strategy) => strategy.fallbackEligibleFailureClasses)),
].sort();

/** Compiled ModelGroup id to the id and address the operator wrote. */
export type ModelGroupLabels = ReadonlyMap<string, { readonly modelGroupId: string; readonly address?: string }>;

export interface DerivedModelGroups {
  readonly deploymentGroups: readonly DeploymentGroup[];
  readonly modelGroups: readonly ModelGroup[];
  readonly labels: ModelGroupLabels;
}

/**
 * The ModelGroup sources a derived closure compiles with: the installed
 * closure's own when it has ModelGroups, otherwise the pinned reviewed ones.
 */
export function modelGroupSources(baseline: CompiledGatewayAuthoring): Pick<CompiledGatewayAuthoring, 'modelGroupStrategyRegistry' | 'modelMetadata'> {
  if (baseline.modelGroupStrategyRegistry === undefined) {
    const runtime = getInstalledRuntime();
    return { modelGroupStrategyRegistry: runtime.registries.modelGroupStrategy, modelMetadata: runtime.modelMetadata };
  }
  return {
    modelGroupStrategyRegistry: baseline.modelGroupStrategyRegistry,
    ...(baseline.modelMetadata === undefined ? {} : { modelMetadata: baseline.modelMetadata }),
  };
}

/** A benchmarked variant of a model, such as a reasoning effort, that a ranking can read its measured facts at. */
export interface RankingVariant {
  readonly variantId: string;
  readonly effort: string | null;
  readonly reasoning: boolean;
  /** Null when the catalogue publishes no index for this variant. */
  readonly intelligenceIndex: { readonly value: number; readonly estimated: boolean } | null;
  /** Null when the catalogue publishes no cost per task for this variant. */
  readonly costPerTask: { readonly usd: string } | null;
  /** Null when the catalogue publishes no time per task for this variant. */
  readonly timePerTask: { readonly seconds: number } | null;
}

/** What an operator ModelGroup is checked against: the installed catalogue's reviewed Groups and its sealed ModelGroup sources. */
export interface OperatorModelGroupContext {
  readonly sources: ReadonlyMap<string, DeploymentGroup>;
  readonly modelIdOf: (group: DeploymentGroup) => string | undefined;
  readonly strategies: readonly ModelGroupStrategy[];
  readonly metadata?: TrustedModelMetadata;
  /** A model's benchmarked variants, by id; empty without reviewed model metadata. */
  readonly rankingVariants: (modelId: string) => readonly RankingVariant[];
  readonly displayName: (modelId: string) => string;
  readonly operatorStrategies: Readonly<Record<string, StrategyTree>>;
  readonly endpointIds: (member: ModelGroup['models'][number], selections?: readonly (readonly string[])[]) => readonly string[];
  readonly providerOfEndpoint: (endpointId: string) => string | undefined;
}

export function operatorModelGroupContext(
  baseline: CompiledGatewayAuthoring,
  tenant: TenantConfiguration = parsedDocument(TenantConfigurationSchema, baseline.tenantConfiguration),
  operatorStrategies: Readonly<Record<string, StrategyTree>> = {},
): OperatorModelGroupContext {
  const sealed = modelGroupSources(baseline);
  const metadata = sealed.modelMetadata === undefined ? undefined : validateModelMetadataArtifact(sealed.modelMetadata);
  const deployments = new Map(tenant.deployments.map((deployment) => [deployment.deploymentId, deployment.endpointId]));
  const catalogue = parsedDocument(CatalogueArtifactSchema, baseline.catalogue);
  const apis = new Map(catalogue.providerApis.map((api) => [api.providerApiId, api.providerId]));
  const providers = new Map(catalogue.endpoints.map((endpoint) => [endpoint.endpointId, apis.get(endpoint.providerApiId)!]));
  const sources = new Map(tenant.deploymentGroups.map((group) => [group.groupId, group]));
  // A metadata artifact sealed before any capture has no facts to rank by.
  const captured = metadata === undefined || metadata.revisionInputs.metadataSnapshotDigest === null ? undefined : metadata;
  const names = new Map(catalogue.models.map((model) => [model.modelId, model.displayName]));
  const variants = new Map((captured?.models ?? []).map((model) => [model.modelId, model.variants.map(({ variantId, effort, reasoning, intelligenceIndex, costPerTask, timePerTask }) => ({ variantId, effort, reasoning, intelligenceIndex, costPerTask, timePerTask }))]));
  return {
    sources,
    modelIdOf: groupModelResolver(tenant, baseline.catalogue),
    strategies: parsedDocument(ModelGroupStrategyRegistrySnapshotSchema, sealed.modelGroupStrategyRegistry).strategies,
    ...(captured === undefined ? {} : { metadata: indexModelMetadata(captured) }),
    rankingVariants: (modelId) => variants.get(modelId) ?? [],
    displayName: (modelId) => names.get(modelId) ?? 'Unnamed model',
    operatorStrategies,
    providerOfEndpoint: (endpointId) => providers.get(endpointId),
    endpointIds: (member, selections = []) => {
      const layers = selections.map((providers) => ({ source: 'router provider limit', providers }));
      return member.deploymentGroups.flatMap((entry) => sources.get(entry.groupId)?.deploymentIds ?? []).map((id) => deployments.get(id) ?? '')
        .filter((id) => providerAllowed(layers, providers.get(id) ?? ''));
    },
  };
}

/**
 * Checks an operator ModelGroup against the installed catalogue and returns
 * its members. Without `at`, every dialect a member names is checked: that is
 * the write-time check. With `at`, only the dialects that address targets.
 */
export function checkOperatorModelGroup(
  context: OperatorModelGroupContext,
  modelGroupId: string,
  authored: AdminModelGroup,
  at?: { readonly address: string; readonly clientDialects: readonly string[] },
  allowUnavailable = false,
): ModelGroup['models'] {
  const fail = (detail: string) => new AdminModelGroupError(modelGroupId, `${at === undefined ? '' : `at ${quote(at.address)}: `}${detail}`);
  const { tree, members, custom } = checkedOperatorModelGroup(context, authored, fail, at, allowUnavailable);
  if (at === undefined && !allowUnavailable) {
    const result = rankOperatorModelGroup(context, tree, members, custom, authored.providers);
    if (!result.providerConfined && result.ranked.length === 0) throw fail(`has no qualifying member: ${JSON.stringify(result.excluded)}`);
  }
  return members;
}

/** A router's members as the installed catalogue knows them, and how its strategy ranks them on the installed facts. */
export interface ModelGroupPreview {
  /** The checked rules, including thresholds and tie-breaks that the pick label omits. */
  readonly strategyTree: Pick<StrategyTree, 'strategy' | 'facts'>;
  /** Only a single, recognized sort earns a metric-specific presentation label. */
  readonly selection: 'ordered' | 'custom' | 'price' | 'intelligence' | 'cost-per-task' | 'time-per-task';
  /** Why the gateway could not attach a callable address to this draft. */
  readonly addressProblem?: string;
  /** One per member, in the order sent. */
  readonly members: readonly {
    /** The model the member's Groups serve. */
    readonly modelId: string;
    readonly displayName: string;
    readonly releaseSlug?: string | undefined;
    /** Currently addressable identities; filled by the publication projection, never from reviewed names. */
    readonly publicModelIds: Readonly<Record<string, string>>;
    /** Blended USD per million tokens, also available when price is only a filter. */
    readonly rankingPrice?: number;
    readonly rankingVariants: readonly RankingVariant[];
    readonly rankingVariantId?: string;
    readonly sourceGroupIds: Readonly<Record<string, string>>;
    readonly providerAllowed: boolean;
    readonly permittedProviders: readonly string[];
  }[];
  /**
   * Custom model members, which no catalogue fact describes. Each ranks in
   * the explanation as `modelId`, so a fact strategy shows why it leaves one out.
   */
  readonly customMembers: readonly (CustomMemberPosition & { readonly modelId: string })[];
  /** Provider-admitted members, joined by canonical identity, not authored position. */
  readonly explanation: StrategyTreeEvaluation<StrategyTreeMember>['explanation'];
}

/**
 * A dry run of saving an operator ModelGroup: checked as the write is, but
 * one no member qualifies for is answered, not refused, so an editor can show
 * why. Serving still skips a ranked member whose Group is not ready.
 */
export function previewOperatorModelGroup(context: OperatorModelGroupContext, authored: AdminModelGroup): ModelGroupPreview {
  const { tree, members, custom } = checkedOperatorModelGroup(context, authored, (detail) => new AdminIntentError(`ModelGroup: ${detail}`), undefined, true);
  const ranking = rankOperatorModelGroup(context, tree, members, custom, authored.providers);
  const explained = new Set(ranking.explanation.members.map((member) => member.model));
  const sorts = tree.strategy.pipeline.flatMap((step) => 'sort' in step ? [step.sort] : []);
  const sort = sorts.length === 1 && sorts[0]!.length === 1 ? sorts[0]![0] : undefined;
  const selection: ModelGroupPreview['selection'] = sorts.length === 0 ? 'ordered'
    : sort !== undefined && 'price' in sort && sort.price === 'asc' ? 'price'
      : sort !== undefined && 'intelligence' in sort && sort.intelligence === 'desc' ? 'intelligence'
        : sort !== undefined && 'cost-per-task' in sort && sort['cost-per-task'] === 'asc' ? 'cost-per-task'
          : sort !== undefined && 'time-per-task' in sort && sort['time-per-task'] === 'asc' ? 'time-per-task' : 'custom';
  return {
    selection,
    strategyTree: { strategy: tree.strategy, facts: tree.facts },
    members: members.map((member) => {
      const endpoints = context.endpointIds(member, [...(authored.providers === undefined ? [] : [authored.providers]),
        ...strategyTreeProviderSelections(tree), ...(member.providers === undefined ? [] : [member.providers])]);
      const price = tree.facts.price && memberPriceValue(tree.facts.price.priceBlend, endpoints, context.metadata);
      return {
        modelId: member.modelId, releaseSlug: releaseSlug(member.modelId),
        displayName: context.displayName(member.modelId), rankingVariants: context.rankingVariants(member.modelId),
        publicModelIds: {},
        ...(price && 'value' in price ? { rankingPrice: price.value } : {}),
        ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }),
        sourceGroupIds: Object.fromEntries(member.deploymentGroups.map((entry) => [entry.clientDialectId, entry.groupId])),
        providerAllowed: explained.has(member.modelId),
        permittedProviders: [...new Set(endpoints.flatMap((id) => context.providerOfEndpoint(id) ?? []))],
      };
    }),
    customMembers: custom.map((member) => ({ ...member, modelId: customMemberModelId(member.customModel) })),
    explanation: ranking.explanation,
  };
}

/** Reviewed routers use the same checked preview as operator routers, without adding editable aliases. */
export function previewReviewedModelGroup(context: OperatorModelGroupContext, group: ModelGroup): ModelGroupPreview {
  return previewOperatorModelGroup(context, {
    enabled: group.enabled, listed: group.discovery.listed,
    strategy: 'operator' in group.strategyRef ? { operator: group.strategyRef.operator } : { reviewed: group.strategyRef },
    ...(group.providers === undefined ? {} : { providers: group.providers }),
    maxRequestNativeAttempts: group.maxRequestNativeAttempts,
    fallbackEligibleFailureClasses: group.fallbackEligibleFailureClasses,
    members: group.models.map((member) => ({
      sourceGroupIds: Object.fromEntries(member.deploymentGroups.map((entry) => [entry.clientDialectId, entry.groupId])),
      ...(member.providers === undefined ? {} : { providers: member.providers }),
      ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }),
    })),
  });
}

/** A custom member's model in a ranking: no catalogue model, so no catalogue fact, answers for it. */
export function customMemberModelId(customModel: string): string {
  return `custom-model/${customModel}`;
}

function rankOperatorModelGroup(context: OperatorModelGroupContext, tree: StrategyTree, members: ModelGroup['models'], custom: readonly CustomMemberPosition[], providers?: readonly string[]): StrategyTreeEvaluation<StrategyTreeMember> & { readonly providerConfined: boolean } {
  const metadata = context.metadata;
  const endpoints = new Map(members.map((member) => [member.modelId, context.endpointIds(member,
    [...(providers === undefined ? [] : [providers]), ...strategyTreeProviderSelections(tree), ...(member.providers === undefined ? [] : [member.providers])])]));
  // A custom model is served by the operator provider; a strategy's provider selection still applies to it.
  const layers = strategyTreeProviderSelections(tree).map((selection) => ({ source: 'router provider limit', providers: selection }));
  for (const { customModel } of custom) endpoints.set(customMemberModelId(customModel), providerAllowed(layers, OPERATOR_PROVIDER_ID) ? [customMemberModelId(customModel)] : []);
  const ranked = evaluateModelGroupSelection(tree, rankedMembers(members, custom), (member) => endpoints.get(member.modelId)!, metadata);
  return { ...ranked, providerConfined: [...endpoints.values()].every((ids) => ids.length === 0) };
}

/** Catalogue and custom members together, in authored order. */
function rankedMembers(members: ModelGroup['models'], custom: readonly CustomMemberPosition[]): ModelGroup['models'] {
  const all: ModelGroup['models'][number][] = [...members];
  for (const { position, customModel } of custom) all.splice(position, 0, { modelId: customMemberModelId(customModel), deploymentGroups: [] });
  return all;
}

/** A custom member and its zero-based place among all of the router's authored members. */
export interface CustomMemberPosition {
  readonly position: number;
  readonly customModel: string;
}

function checkedOperatorModelGroup(
  context: OperatorModelGroupContext,
  authored: AdminModelGroup,
  fail: (detail: string) => Error,
  at?: { readonly address: string; readonly clientDialects: readonly string[] },
  allowUnavailable = false,
): { readonly tree: StrategyTree; readonly members: ModelGroup['models']; readonly custom: readonly CustomMemberPosition[] } {
  const id = 'operator' in authored.strategy ? authored.strategy.operator : authored.strategy.reviewed.modelGroupStrategyId;
  let tree: StrategyTree;
  if ('operator' in authored.strategy) {
    if (context.strategies.some((entry) => entry.id === id)) throw fail('operator strategy id uses the reviewed namespace');
    const stored = Object.hasOwn(context.operatorStrategies, id) ? context.operatorStrategies[id] : undefined;
    if (stored === undefined) throw fail(`references unknown operator strategy ${quote(id)}`);
    const parsed = parseStrategyTreeValue(stored, at === undefined && !allowUnavailable ? { publishedMetrics: context.metadata?.publishedMetrics ?? [] } : {});
    if (!parsed.success) throw fail(`invalid operator strategy: ${JSON.stringify(parsed.errors)}`);
    tree = parsed.value;
    if (authored.maxRequestNativeAttempts > tree.maximumNativeAttempts) throw fail('request attempt budget exceeds its operator strategy');
  } else {
    const version = authored.strategy.reviewed.modelGroupStrategyVersion;
    const reviewed = context.strategies.find((entry) => entry.id === id && entry.version === version);
    if (reviewed === undefined) throw fail(`references unknown ModelGroup strategy ${quote(id)} version ${quote(version)}`);
    tree = reviewedStrategyTree(reviewed);
  }
  const outside = authored.fallbackEligibleFailureClasses.filter((failureClass) => !tree.fallbackEligibleFailureClasses.some((allowed) => allowed === failureClass));
  if (outside.length > 0) throw fail(`fallbackEligibleFailureClasses ${outside.join(', ')} are outside strategy ${id}'s ceiling`);
  const custom = authored.members.flatMap((member, position) => isCustomMember(member) ? [{ position, customModel: member.customModel }] : []);
  // Custom models are served by the operator provider, which no provider limit names.
  if (custom.length > 0 && authored.providers !== undefined) throw fail('a router with custom model members cannot limit providers; custom models are not served by a catalogue provider');
  const members = authored.members.flatMap((member, index) => {
    if (isCustomMember(member)) return [];
    const dialects = at?.clientDialects ?? Object.keys(member.sourceGroupIds).sort();
    const deploymentGroups = dialects.map((clientDialectId) => {
      const groupId = Object.hasOwn(member.sourceGroupIds, clientDialectId) ? member.sourceGroupIds[clientDialectId] : undefined;
      if (groupId === undefined) throw fail(`member ${index + 1} names no Group on ${clientDialectId}`);
      const source = context.sources.get(groupId);
      if (source === undefined || source.clientDialectId !== clientDialectId) {
        throw fail(`member ${index + 1} names ${quote(groupId)} on ${clientDialectId}, which is no reviewed Group on that client dialect`);
      }
      return { clientDialectId, groupId };
    });
    const modelIds = [...new Set(deploymentGroups.map((entry) => context.modelIdOf(context.sources.get(entry.groupId)!)))];
    if (modelIds.length !== 1 || modelIds[0] === undefined) {
      throw fail(`member ${index + 1} names Groups of different models (${modelIds.map((modelId) => modelId ?? 'unknown').join(', ')}); one member is one model`);
    }
    return [{
      modelId: modelIds[0],
      deploymentGroups,
      ...(member.providers === undefined ? {} : { providers: [...member.providers] }),
      ...(member.rankingVariantId === undefined ? {} : { rankingVariantId: member.rankingVariantId }),
    }];
  });
  const authoredIndex = authored.members.flatMap((member, index) => isCustomMember(member) ? [] : [index]);
  const seen = new Map<string, number>();
  members.forEach((member, position) => {
    const index = authoredIndex[position]!;
    const first = seen.get(member.modelId);
    if (first !== undefined) throw fail(`members ${first + 1} and ${index + 1} are both ${member.modelId}; list each model once`);
    seen.set(member.modelId, index);
  });
  return { tree, members, custom };
}

/** Ordinary writes bind changed trees to installed facts; catalogue activation only derives them. */
export function checkAdminStrategyChanges(baseline: CompiledGatewayAuthoring, before: AdminIntent, after: AdminIntent): void {
  const context = operatorModelGroupContext(baseline, undefined, after.modelGroupStrategies);
  for (const [id, tree] of Object.entries(after.modelGroupStrategies ?? {})) {
    if (context.strategies.some((entry) => entry.id === id)) throw new AdminModelGroupError(id, 'operator strategy id uses the reviewed namespace');
    if (isDeepStrictEqual(before.modelGroupStrategies?.[id], tree)) continue;
    const parsed = parseStrategyTreeValue(tree, { publishedMetrics: context.metadata?.publishedMetrics ?? [] });
    if (!parsed.success) throw new AdminModelGroupError(id, `invalid operator strategy: ${JSON.stringify(parsed.errors)}`);
    try { compileOperatorModelGroupStrategy(id, parsed.value); }
    catch (error) { throw new AdminModelGroupError(id, error instanceof Error ? error.message : 'strategy dependency is unavailable'); }
  }
  for (const [id, group] of Object.entries(after.modelGroups ?? {})) {
    if (!('operator' in group.strategy)) continue;
    const strategyId = group.strategy.operator;
    if (isDeepStrictEqual(before.modelGroups?.[id], group) && isDeepStrictEqual(before.modelGroupStrategies?.[strategyId], after.modelGroupStrategies?.[strategyId])) continue;
    checkOperatorModelGroup(context, id, group);
  }
}

export function deriveModelGroups(input: {
  readonly tenant: TenantConfiguration;
  readonly context: OperatorModelGroupContext;
  readonly rows: readonly AdminAddressRow[];
  readonly intent: AdminIntent;
  /** One compiled Group per served address, with source edits applied. */
  readonly served: readonly DeploymentGroup[];
  /** A reviewed Group with the operator's toggles applied. */
  readonly edited: (groupId: string) => DeploymentGroup;
  readonly detachedMembers?: readonly string[];
}): DerivedModelGroups {
  const { tenant, rows, intent, context } = input;
  const sources = context.sources;
  assertModelGroupAddresses(rows);
  const labels = new Map<string, { modelGroupId: string; address?: string }>();
  const modelGroups: ModelGroup[] = [];

  for (const reviewed of tenant.modelGroups ?? []) {
    const held = new Set(rows.filter((row) => row.modelGroupId === reviewed.modelGroupId).map((row) => row.clientDialectId));
    labels.set(reviewed.modelGroupId, { modelGroupId: reviewed.modelGroupId, address: reviewed.publicModelId });
    if (held.size === 0) continue;
    const edit = intent.modelGroupEdits?.[reviewed.modelGroupId];
    const enabled = edit?.enabled ?? reviewed.enabled;
    modelGroups.push({
      ...reviewed,
      enabled,
      discovery: { ...reviewed.discovery, listed: enabled && (edit?.listed ?? reviewed.discovery.listed) },
      models: reviewed.models.map((member) => ({ ...member, deploymentGroups: member.deploymentGroups.filter((entry) => held.has(entry.clientDialectId)) })),
    });
  }

  const operator = new Map<string, { modelGroupId: string; address: string; clientDialects: string[] }>();
  for (const row of rows) {
    if (row.modelGroupId === undefined || !Object.hasOwn(intent.modelGroups ?? {}, row.modelGroupId)) continue;
    const entry = operator.get(row.groupId) ?? { modelGroupId: row.modelGroupId, address: row.address, clientDialects: [] };
    entry.clientDialects.push(row.clientDialectId);
    operator.set(row.groupId, entry);
  }
  for (const [compiledId, { modelGroupId, address, clientDialects }] of operator) {
    const authored = intent.modelGroups![modelGroupId]!;
    labels.set(compiledId, { modelGroupId, address });
    const models = checkOperatorModelGroup(context, modelGroupId, authored, { address, clientDialects: clientDialects.sort() });
    modelGroups.push(operatorModelGroup(compiledId, address, authored, models));
  }

  // Member-only instances, until every named reviewed Group is served under an id that still reaches it.
  // A reviewed Group that never had an address, such as a capability route's
  // target, keeps its own id: no address of its own can be re-pointed onto it.
  const holdsOwnAddress = (groupId: string) => rows.some((row) => row.reviewedHolder === groupId && row.sourceGroupId === groupId);
  let configuration = { deploymentGroups: [...input.served], modelGroups };
  const rewrites = new Map<string, string>();
  const unaddressed = new Set<string>();
  for (;;) {
    const needed = [...new Set([...referencedGroupIds(configuration), ...(input.detachedMembers ?? [])])].filter((groupId) =>
      sources.has(groupId) && !holdsOwnAddress(groupId) && !rewrites.has(groupId) && !unaddressed.has(groupId));
    if (needed.length === 0) break;
    for (const groupId of needed) {
      const source = input.edited(groupId);
      if (source.addressable === false) unaddressed.add(groupId);
      else rewrites.set(groupId, memberOnlyGroupId(groupId));
      configuration = { ...configuration, deploymentGroups: [...configuration.deploymentGroups, source.addressable === false ? source : memberOnlyGroup(source)] };
    }
  }
  const retargeted = retargetGroupReferences(configuration, rewrites);
  const reviewedIds = new Set((tenant.modelGroups ?? []).map((modelGroup) => modelGroup.modelGroupId));
  assertReferencedGroupsEnabled(retargeted.deploymentGroups, retargeted.modelGroups, labels, rewrites, reviewedIds);
  // Reviewed Groups keep their reviewed order, an unaddressed one included, so
  // the installed catalogue derives to itself; every other Group follows.
  const reviewedOrder = new Map(tenant.deploymentGroups.map((group, index) => [group.groupId, index]));
  const position = (group: DeploymentGroup) => reviewedOrder.get(group.groupId) ?? reviewedOrder.size;
  const deploymentGroups = [...retargeted.deploymentGroups].sort((left, right) => position(left) - position(right));
  return { deploymentGroups, modelGroups: retargeted.modelGroups, labels };
}

/** A ModelGroup id names that ModelGroup on every client dialect it answers on, and nothing else. */
function assertModelGroupAddresses(rows: readonly AdminAddressRow[]): void {
  const byAddress = new Map<string, AdminAddressRow[]>();
  for (const row of rows) byAddress.set(row.address, [...(byAddress.get(row.address) ?? []), row]);
  for (const [address, sharing] of byAddress) {
    const modelGroupRows = sharing.filter((row) => row.modelGroupId !== undefined);
    if (modelGroupRows.length === 0) continue;
    const first = modelGroupRows[0]!;
    const other = sharing.find((row) => row.sourceGroupId !== null || (row.modelGroupId !== undefined && row.groupId !== first.groupId));
    if (other === undefined) continue;
    const what = (row: AdminAddressRow) => row.modelGroupId === undefined ? `Group ${quote(row.sourceGroupId!)}` : `ModelGroup ${quote(row.modelGroupId)}`;
    throw new AdminModelGroupAddressError(address, `names ${what(first)} on ${first.clientDialectId} but ${what(other)} on ${other.clientDialectId}`);
  }
}

function operatorModelGroup(compiledId: string, address: string, authored: AdminModelGroup, models: ModelGroup['models']): ModelGroup {
  return {
    modelGroupId: compiledId,
    publicModelId: address,
    enabled: authored.enabled,
    discovery: { listed: authored.enabled && authored.listed },
    strategyRef: 'reviewed' in authored.strategy ? authored.strategy.reviewed : { operator: authored.strategy.operator },
    ...(authored.providers === undefined ? {} : { providers: [...authored.providers] }),
    // The sealed row holds only catalogue members; serving adds a custom member's one attempt back.
    maxRequestNativeAttempts: Math.max(1, authored.maxRequestNativeAttempts - authored.members.filter(isCustomMember).length),
    fallbackEligibleFailureClasses: [...authored.fallbackEligibleFailureClasses] as ModelGroup['fallbackEligibleFailureClasses'],
    models,
  };
}

/** A Group's canonical model, as its deployments' endpoints name it. */
function groupModelResolver(tenant: TenantConfiguration, catalogueValue: unknown): (group: DeploymentGroup) => string | undefined {
  const catalogue = parsedDocument(CatalogueArtifactSchema, catalogueValue);
  const endpoints = new Map(catalogue.endpoints.map((endpoint) => [endpoint.endpointId, endpoint.modelId]));
  const deployments = new Map(tenant.deployments.map((deployment) => [deployment.deploymentId, deployment.endpointId]));
  return (group) => {
    const models = new Set(group.deploymentIds.map((deploymentId) => endpoints.get(deployments.get(deploymentId) ?? '')));
    return models.size === 1 ? [...models][0] : undefined;
  };
}

/**
 * A disabled Group can serve neither a ModelGroup member nor a fallback; the
 * compiler refuses both, and this names who still uses it.
 */
function assertReferencedGroupsEnabled(
  deploymentGroups: readonly DeploymentGroup[],
  modelGroups: readonly ModelGroup[] | undefined,
  labels: ModelGroupLabels,
  rewrites: ReadonlyMap<string, string>,
  reviewedModelGroupIds: ReadonlySet<string>,
): void {
  const reviewedIdOf = new Map([...rewrites].map(([reviewed, instance]) => [instance, reviewed]));
  const byId = new Map(deploymentGroups.map((group) => [group.groupId, group]));
  const referrers = new Map<string, string[]>();
  const refer = (groupId: string, referrer: string) => referrers.set(groupId, [...(referrers.get(groupId) ?? []), referrer]);
  // A reviewed ModelGroup's members are the catalogue's, so its address is what the operator can move.
  const reviewedNames = new Set<string>();
  for (const modelGroup of modelGroups ?? []) {
    const name = `ModelGroup ${quote(labels.get(modelGroup.modelGroupId)?.modelGroupId ?? modelGroup.modelGroupId)}`;
    if (reviewedModelGroupIds.has(modelGroup.modelGroupId)) reviewedNames.add(name);
    for (const member of modelGroup.models) for (const entry of member.deploymentGroups) refer(entry.groupId, name);
  }
  for (const group of deploymentGroups) {
    for (const groupId of group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds))
      refer(groupId, `the fallback of Group ${quote(reviewedIdOf.get(group.groupId) ?? group.groupId)}`);
    for (const route of addressedGroupRoutes(group.routing))
      refer(route.groupId, `the ${route.reason} route of Group ${quote(reviewedIdOf.get(group.groupId) ?? group.groupId)}`);
  }
  for (const [groupId, names] of referrers) {
    if (byId.get(groupId)?.enabled !== false) continue;
    const unique = [...new Set(names)];
    const reviewed = unique.filter((name) => reviewedNames.has(name));
    const hint = reviewed.length === 0 ? undefined
      : unique.length === 1 ? 'release or re-point its address first' : `release or re-point the address of ${reviewed.join(' and ')} first`;
    throw new AdminReferencedGroupError(reviewedIdOf.get(groupId) ?? groupId, unique, hint);
  }
}
