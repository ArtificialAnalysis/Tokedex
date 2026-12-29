import { addressedGroupRoutes } from '@tokedex/provider-configuration/address-routes';
import { canonicalStringify } from '@tokedex/core/ir';
import { upstreamCapabilityFailure } from '@tokedex/provider-configuration/upstream-capability-errors';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import { providerAllowed } from '../contracts/provider-confinement.js';
import { isImmutableUpstreamCapabilityAuthority } from '@tokedex/provider-configuration/upstream-capability-authority';
import type { CompiledProviderConfiguration, CompiledDeployment, CompiledModelGroup, CompiledModelGroupStrategy, ModelGroupStrategy, StrategyTree, StrategyTreeError, TrustedModelMetadata } from '@tokedex/provider-configuration';
import { canonicalJson, type JsonValue, operatorStrategyIdentity, reviewedModelGroupStrategyIdentity, compiledStrategyTree, parseStrategyTreeValue, strategyTreeFactSources, evaluateEffortRankings, type EffortRanking, type EffortRankings, type StrategyTreeEvaluation, type StrategyTreeMember } from '@tokedex/provider-configuration/strategy';
import { evaluateModelGroupSelection } from '../groups/strategy-tree.js';
import { resolveShadowRouterPool, type RouterSelectionFacts, type ShadowRouterAmbiguity, type ShadowRouterDefinition, type ShadowRouterUnavailable } from './shadow-router.js';
import { modelGroupAttemptBudgetMaximum, projectionContractJson, projectModelGroupDialects } from '@tokedex/provider-configuration/model-group-projection';
import { isParameterDomainCovered } from '@tokedex/provider-configuration/behavior-coverage';
import { compileValidatedCatalogueAdapterBindings, precomputedBinding, restoreBuildValidatedBinding, type PrecomputedBinding, type CompiledAdapterBinding, type CompiledAuthenticationResolver, resolveCompiledEndpoint, type CompiledConfigurationValidator, type TrustedAdapterImplementation, type TrustedAdapterRegistry } from '../bindings/compiled-bindings.js';
import { PROVIDER_MANAGED_NAMED_FALLBACK, SHARED_FALLBACK_TARGET_PARAMETERS } from '@tokedex/provider-configuration/provider-managed-fallback';
import { CompiledGroupError } from '../groups/compiled-group-errors.js';
import type { TrustedProjectionRegistry, TrustedRoutingStrategyRegistry, TrustedModelGroupStrategyRegistry, TrustedBehaviorRegistry, CompiledEnginePorts, CompiledDocumentLimits } from '../host/engine-ports.js';
import { captureMethod } from '../groups/capture-method.js';
import { type CompiledConfigurationIdentity, type ApprovedCompiledGroup, APPROVED_GROUPS, type ApprovedModelGroup, APPROVED_MODEL_GROUPS, deepFreeze, sameJson, addressKey, groupAddress, CompiledPublicGroup, CompiledPublicModelGroup, type CompiledPublicTarget } from '../groups/approved-groups.js';
import { searchTranslation } from '../admission/hosted-search.js';
import { memberFidelityAdmission, assertClosedBehaviorBindings } from '../admission/behaviour-admission.js';
import { hasQualifyingMember, groupClientProfile, fidelityAdmissionWithinMembers, assertBoundOperation, approvedGroup, snapshotProjection } from '../admission/client-profiles.js';
import { DETACHED_ROUTER_AUTHORITY } from '../admission/router-continuation.js';
import { modelGroupProviderLayers } from '../groups/model-group-scope.js';

export interface CompileCompiledGroupsOptions {
  readonly adapters: TrustedAdapterRegistry;
  readonly projections: TrustedProjectionRegistry;
  readonly routingStrategies: TrustedRoutingStrategyRegistry;
  readonly behaviors: TrustedBehaviorRegistry;
  readonly validator: CompiledConfigurationValidator;
  /** Required when the admitted configuration authors ModelGroups. */
  readonly modelGroupStrategies?: TrustedModelGroupStrategyRegistry;
  /** Facts for cost and quality ModelGroups; a gap makes only those ModelGroups unavailable. */
  readonly modelMetadata?: TrustedModelMetadata;
  /** An explicitly admitted immutable plan; changed inputs or registrations take the full admission path. */
  readonly admittedPlan?: AdmittedCompiledGroupPlan;
}

declare const ADMITTED_PLAN_BRAND: unique symbol;

/** Opaque admission capability. Its factory performs every ordinary compiled trust check. */
export interface AdmittedCompiledGroupPlan {
  readonly [ADMITTED_PLAN_BRAND]: true;
  readonly input: CompiledProviderConfiguration;
  readonly modelGroups: readonly CompiledModelGroup[];
  readonly detachedRouterReview?: object;
  readonly installedRouters: readonly { readonly modelGroupId: string; readonly publicModelId: string; readonly clientDialectIds: readonly string[]; readonly unavailableReason?: string }[];
  createComposition(): CompileCompiledGroupsOptions;
}

interface AdmittedPlanRecord {
  readonly compilation: CompiledGroupCompilation;
  readonly hasModelGroupStrategies: boolean;
  readonly hasModelMetadata: boolean;
}

export const ADMITTED_PLANS = new WeakMap<AdmittedCompiledGroupPlan, AdmittedPlanRecord>();

const ADMITTED_REGISTRATIONS = new WeakMap<object, {
  readonly plan: AdmittedCompiledGroupPlan;
  readonly entries: readonly (readonly [string, unknown])[];
}>();

const REGISTRATION_KEYS = ['adapters', 'projections', 'routingStrategies', 'behaviors', 'validator', 'modelGroupStrategies', 'modelMetadata'] as const;

export function matchingAdmittedPlan(input: unknown, options: CompileCompiledGroupsOptions): AdmittedCompiledGroupPlan | undefined {
  const plan = options.admittedPlan;
  if (plan === undefined) return undefined;
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined || input !== plan.input) return undefined;
  for (const key of REGISTRATION_KEYS) {
    const registration = options[key];
    if (registration === undefined) {
      if (key === 'modelGroupStrategies' && !record.hasModelGroupStrategies || key === 'modelMetadata' && !record.hasModelMetadata) continue;
      return undefined;
    }
    const admitted = ADMITTED_REGISTRATIONS.get(registration);
    if (admitted?.plan !== plan) return undefined;
    const fields = Object.getOwnPropertyDescriptors(registration);
    if (Reflect.ownKeys(fields).length !== admitted.entries.length || admitted.entries.some(([name, value]) => {
      const field = fields[name];
      return field === undefined || !('value' in field) || field.value !== value;
    })) return undefined;
  }
  return plan;
}

/**
 * Admit fixed authority once, then create independent runtimes with fresh ports.
 * Registries must be immutable: selected executable callbacks retain their
 * original receivers. Per-request and per-runtime state belongs in ports.
 */
let groupAdmissions = 0;

/** How many times `admitCompiledGroups` admitted a document's Groups in this process; tests read the difference. */
export function compiledGroupAdmissions(): number {
  return groupAdmissions;
}

export function admitCompiledGroups(input: unknown, options: CompileCompiledGroupsOptions): AdmittedCompiledGroupPlan {
  groupAdmissions += 1;
  for (const key of REGISTRATION_KEYS) {
    const registration = options[key];
    if (registration !== undefined && !Object.isFrozen(registration)) {
      throw new CompiledGroupError(`reusable compiled admission requires an immutable ${key} registry`);
    }
  }
  const snapshot = snapshotCompileOptions(options);
  const owned = deepFreeze(structuredClone(snapshot.validator.validate(input, snapshot.behaviors)));
  const compilation = compileGroups(owned, { ...snapshot, validator: {
    validate(candidate, authority) {
      return candidate === owned && authority === snapshot.behaviors ? owned : snapshot.validator.validate(candidate, authority);
    },
  } });
  return registeredPlan(owned, snapshot, compilation);
}

function registeredPlan(owned: CompiledProviderConfiguration, snapshot: CompileCompiledGroupsOptions, compilation: CompiledGroupCompilation, detachedRouterReview?: object): AdmittedCompiledGroupPlan {
  const copy = <Registry extends object>(registry: Registry, plan: AdmittedCompiledGroupPlan): Registry => {
    const wrapper = { ...registry };
    ADMITTED_REGISTRATIONS.set(wrapper, { plan, entries: Object.entries(wrapper) });
    return wrapper;
  };
  const plan = Object.freeze({
    input: owned,
    ...(detachedRouterReview === undefined ? {} : { detachedRouterReview }),
    installedRouters: compilation.installedRouters ?? Object.freeze([]),
    modelGroups: Object.freeze([...new Map(compilation.modelGroups.map((handle) => {
      const row = APPROVED_MODEL_GROUPS.get(handle)!.modelGroup;
      return [row.modelGroupId, row];
    })).values()]),
    createComposition: (): CompileCompiledGroupsOptions => ({
      adapters: copy(snapshot.adapters, plan),
      projections: copy(snapshot.projections, plan),
      routingStrategies: copy(snapshot.routingStrategies, plan),
      behaviors: copy(snapshot.behaviors, plan),
      validator: copy(snapshot.validator, plan),
      ...(snapshot.modelGroupStrategies === undefined ? {} : { modelGroupStrategies: copy(snapshot.modelGroupStrategies, plan) }),
      ...(snapshot.modelMetadata === undefined ? {} : { modelMetadata: copy(snapshot.modelMetadata, plan) }),
      admittedPlan: plan,
    }),
  }) as AdmittedCompiledGroupPlan;
  ADMITTED_PLANS.set(plan, { compilation, hasModelGroupStrategies: snapshot.modelGroupStrategies !== undefined, hasModelMetadata: snapshot.modelMetadata !== undefined });
  return plan;
}

/**
 * Keep the installed composition's callable authority fixed across replacement
 * while retaining its receiver and any state it deliberately owns.
 */
export function snapshotCompileOptions(options: CompileCompiledGroupsOptions): CompileCompiledGroupsOptions {
  const adapters = options.adapters;
  const projections = options.projections;
  const routingStrategies = options.routingStrategies;
  const behaviors = options.behaviors;
  const validator = options.validator;
  const modelGroupStrategies = options.modelGroupStrategies;
  const modelMetadata = options.modelMetadata;
  return Object.freeze({
    adapters: Object.freeze({
      adapterRegistryContentDigest: adapters.adapterRegistryContentDigest,
      get: captureMethod(adapters, adapters.get, 'trusted adapter registry.get'),
    }),
    projections: Object.freeze({
      projectionRegistryContentDigest: projections.projectionRegistryContentDigest,
      get: captureMethod(projections, projections.get, 'trusted projection registry.get'),
    }),
    routingStrategies: Object.freeze({
      routingStrategyRegistryContentDigest: routingStrategies.routingStrategyRegistryContentDigest,
      get: captureMethod(routingStrategies, routingStrategies.get, 'trusted routing-strategy registry.get'),
    }),
    behaviors: isImmutableUpstreamCapabilityAuthority(behaviors) ? behaviors : Object.freeze({
      ...(behaviors.operatorProfiles === undefined ? {} : { operatorProfiles: deepFreeze(structuredClone(behaviors.operatorProfiles)) }),
      behaviorRegistryContentDigest: behaviors.behaviorRegistryContentDigest,
      getBehaviorContract: captureMethod(behaviors, behaviors.getBehaviorContract, 'trusted behavior registry.getBehaviorContract'),
      getParameterDomain: captureMethod(behaviors, behaviors.getParameterDomain, 'trusted behavior registry.getParameterDomain'),
      getUpstreamCapability: captureMethod(behaviors, behaviors.getUpstreamCapability, 'trusted behavior registry.getUpstreamCapability'),
      getAdapterManifest: captureMethod(behaviors, behaviors.getAdapterManifest, 'trusted behavior registry.getAdapterManifest'),
    }),
    validator: Object.freeze({
      validate: captureMethod(validator, validator.validate, 'compiled configuration validator.validate'),
    }),
    ...(modelGroupStrategies === undefined ? {} : { modelGroupStrategies: Object.freeze({
      modelGroupStrategyRegistryContentDigest: modelGroupStrategies.modelGroupStrategyRegistryContentDigest,
      strategies: deepFreeze(structuredClone(modelGroupStrategies.strategies)),
      get: captureMethod(modelGroupStrategies, modelGroupStrategies.get, 'trusted ModelGroup strategy registry.get'),
    }) }),
    ...(modelMetadata === undefined ? {} : { modelMetadata: Object.freeze({
      modelMetadataContentDigest: modelMetadata.modelMetadataContentDigest,
      publishedMetrics: Object.freeze([...modelMetadata.publishedMetrics]),
      price: captureMethod(modelMetadata, modelMetadata.price, 'trusted model metadata.price'),
      intelligence: captureMethod(modelMetadata, modelMetadata.intelligence, 'trusted model metadata.intelligence'),
      costPerTask: captureMethod(modelMetadata, modelMetadata.costPerTask, 'trusted model metadata.costPerTask'),
      timePerTask: captureMethod(modelMetadata, modelMetadata.timePerTask, 'trusted model metadata.timePerTask'),
      variants: captureMethod(modelMetadata, modelMetadata.variants, 'trusted model metadata.variants'),
    }) }),
  });
}

export function snapshotPorts(ports: CompiledEnginePorts): CompiledEnginePorts {
  const authentication = ports.authentication;
  const slotResolver = ports.slotResolver === undefined ? undefined : Object.freeze({
    resolve: captureMethod(ports.slotResolver, ports.slotResolver.resolve, 'compiled slot resolver.resolve'),
  });
  const credentialReady = captureMethod(authentication, authentication.isReady, 'compiled authentication.isReady');
  const continuationStore = ports.continuationStore;
  const secrets = ports.secrets;
  if (
    ports.continuationStorageTtlMs !== undefined
    && (!Number.isSafeInteger(ports.continuationStorageTtlMs) || ports.continuationStorageTtlMs <= 0)
  ) {
    throw new CompiledGroupError('compiled continuation storage TTL must be a positive safe integer');
  }
  const documentLimits = snapshotDocumentLimits(ports.documentLimits);
  return Object.freeze({
    authentication: Object.freeze({
      resolve: captureMethod(authentication, authentication.resolve, 'compiled authentication.resolve'),
      isReady: (identity: Parameters<CompiledAuthenticationResolver['isReady']>[0]) => {
        try { resolveCompiledEndpoint(identity, slotResolver); } catch { return false; }
        return credentialReady(identity);
      },
      ...(authentication.candidates === undefined ? {} : {
        candidates: captureMethod(authentication, authentication.candidates, 'compiled authentication.candidates'),
      }),
      ...(authentication.credentialAffinity === undefined ? {} : {
        credentialAffinity: captureMethod(authentication, authentication.credentialAffinity, 'compiled authentication.credentialAffinity'),
      }),
    }),
    ...(slotResolver === undefined ? {} : { slotResolver }),
    continuationStore: Object.freeze({
      put: captureMethod(continuationStore, continuationStore.put, 'compiled continuation store.put'),
      resolve: captureMethod(continuationStore, continuationStore.resolve, 'compiled continuation store.resolve'),
      consume: captureMethod(continuationStore, continuationStore.consume, 'compiled continuation store.consume'),
    }),
    ...(ports.continuationStorageTtlMs === undefined ? {} : { continuationStorageTtlMs: ports.continuationStorageTtlMs }),
    ...(ports.leaseTtlMs === undefined ? {} : { leaseTtlMs: ports.leaseTtlMs }),
    ...(ports.operatorOrderedGroups === undefined ? {} : { operatorOrderedGroups: new Set(ports.operatorOrderedGroups) }),
    ...(ports.now === undefined ? {} : { now: ports.now }),
    ...(ports.sleep === undefined ? {} : { sleep: ports.sleep }),
    ...(ports.randomUuid === undefined ? {} : { randomUuid: ports.randomUuid }),
    ...(secrets === undefined ? {} : { secrets: Object.freeze({
      resolve: captureMethod(secrets, secrets.resolve, 'compiled sensitive value resolver.resolve'),
    }) }),
    ...(ports.observer === undefined ? {} : { observer: ports.observer }),
    ...(ports.health === undefined ? {} : { health: ports.health }),
    ...(ports.fetchImpl === undefined ? {} : { fetchImpl: ports.fetchImpl }),
    ...(ports.nativeBatch === undefined ? {} : { nativeBatch: Object.freeze({ ...ports.nativeBatch }) }),
    ...(ports.keepRaw === undefined ? {} : { keepRaw: ports.keepRaw }),
    ...(ports.documentFetch === undefined ? {} : { documentFetch: ports.documentFetch }),
    ...(documentLimits === undefined ? {} : { documentLimits }),
  });
}

function snapshotDocumentLimits(limits: CompiledDocumentLimits | undefined): CompiledDocumentLimits | undefined {
  if (limits === undefined) return undefined;
  const { maxDocuments, maxTotalDocumentBytes } = limits;
  for (const [name, value] of [['maxDocuments', maxDocuments], ['maxTotalDocumentBytes', maxTotalDocumentBytes]] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new CompiledGroupError(`compiled document limit ${name} must be a positive safe integer`);
  }
  return Object.freeze({
    ...(maxDocuments === undefined ? {} : { maxDocuments }),
    ...(maxTotalDocumentBytes === undefined ? {} : { maxTotalDocumentBytes }),
  });
}

export interface CompiledGroupCompilation {
  readonly input: CompiledProviderConfiguration;
  readonly identity: CompiledConfigurationIdentity;
  readonly groups: readonly CompiledPublicGroup[];
  readonly modelGroups: readonly CompiledPublicModelGroup[];
  readonly unavailableRouters?: ReadonlyMap<string, string>;
  readonly installedRouters?: AdmittedCompiledGroupPlan['installedRouters'];
  readonly byAddress: ReadonlyMap<string, CompiledPublicTarget>;
  readonly byId: ReadonlyMap<string, CompiledPublicGroup>;
}

/** Build output, not a caller configuration. Only the release build may establish its provenance. */
export interface PrecomputedCompiledGroups {
  readonly schemaVersion: 'engine-group-index.v1';
  readonly bindings: readonly PrecomputedBinding[];
  readonly groups: readonly {
    readonly groupId: string;
    readonly deploymentIds: readonly string[];
    readonly providerManagedFallback: ApprovedCompiledGroup['providerManagedFallback'];
  }[];
  readonly modelGroups: readonly {
    readonly handle: CompiledPublicModelGroup;
    readonly modelGroupId: string;
    readonly providerConfined: boolean;
    readonly clientDialectId: string;
    readonly candidateGroupIds: readonly string[];
    readonly tree: StrategyTree;
    readonly selection: StrategyTreeEvaluation<StrategyTreeMember>;
    readonly efforts?: EffortRankings<StrategyTreeMember>;
    readonly strategyErrors?: readonly StrategyTreeError[];
  }[];
  readonly byAddress: readonly (readonly [string, 'group' | 'modelGroup', number])[];
  readonly byId: readonly (readonly [string, number])[];
}

/** Run ordinary engine admission offline and retain the actual reusable private index. */
export function precomputeCompiledGroups(input: unknown, options: CompileCompiledGroupsOptions): PrecomputedCompiledGroups {
  const compilation = compileGroups(input, options);
  const { groups, modelGroups } = compilation;
  const bindings = new Map<string, CompiledAdapterBinding>();
  for (const group of groups) for (const member of APPROVED_GROUPS.get(group)!.members) bindings.set(member.deploymentId, member.binding);
  return {
    schemaVersion: 'engine-group-index.v1',
    bindings: [...bindings.values()].map(precomputedBinding),
    groups: groups.map((group) => ({
      groupId: group.group.groupId,
      deploymentIds: group.deploymentIds,
      providerManagedFallback: APPROVED_GROUPS.get(group)!.providerManagedFallback,
    })),
    modelGroups: modelGroups.map((handle) => {
      const { modelGroup, dialect, candidates, ...record } = APPROVED_MODEL_GROUPS.get(handle)!;
      return { handle, modelGroupId: modelGroup.modelGroupId, clientDialectId: dialect.clientDialectId,
        candidateGroupIds: candidates.map((group) => group.group.groupId), ...record };
    }),
    byAddress: [...compilation.byAddress].map(([key, target]) => target instanceof CompiledPublicGroup
      ? [key, 'group', groups.indexOf(target)] : [key, 'modelGroup', modelGroups.indexOf(target)]),
    byId: [...compilation.byId].map(([key, group]) => [key, groups.indexOf(group)]),
  };
}

/**
 * Restore build-proven data, never user input: the caller has established that
 * `index` is what the build admitted from exactly `input`. No validation, Group
 * compilation, strategy evaluation, or public address derivation runs here.
 * Executable callbacks still come exclusively from installed code registries.
 */
export function restoreBuildValidatedCompiledGroups(
  input: CompiledProviderConfiguration,
  index: PrecomputedCompiledGroups,
  options: CompileCompiledGroupsOptions,
): AdmittedCompiledGroupPlan {
  if (index.schemaVersion !== 'engine-group-index.v1') throw new CompiledGroupError('unsupported precomputed Group index');
  const owned = deepFreeze(input);
  deepFreeze(index);
  const snapshot = snapshotCompileOptions(options);
  const behaviorContracts = new Map(owned.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, definition]));
  const parameterDomains = new Map(owned.parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, definition]));
  const deployments = new Map(owned.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const implementations = new Map<TrustedAdapterImplementation, TrustedAdapterImplementation>();
  const bindings = new Map(index.bindings.map((entry) => [entry.deploymentId,
    restoreBuildValidatedBinding(owned.tenantId, deployments.get(entry.deploymentId)!, entry, snapshot.adapters, parameterDomains, implementations)]));
  const authored = new Map(owned.deploymentGroups.map((group) => [group.groupId, group]));
  const groups = index.groups.map((entry) => {
    const group = authored.get(entry.groupId)!;
    const projection = snapshot.projections.get(group.projectionContract.trustedImplementationId, group.projectionContract.trustedImplementationVersion);
    if (projection === undefined) throw new CompiledGroupError('precomputed Group has no installed projection');
    const handle = new CompiledPublicGroup(owned.revision, owned.contentDigest, owned.tenantId, group, entry.deploymentIds);
    APPROVED_GROUPS.set(handle, Object.freeze({ configurationRevision: owned.revision, tenantId: owned.tenantId,
      group, projection: snapshotProjection(projection), members: Object.freeze(entry.deploymentIds.map((deploymentId) => Object.freeze({ deploymentId, binding: bindings.get(deploymentId)! }))),
      providerManagedFallback: entry.providerManagedFallback, behaviorContracts, parameterDomains }));
    return handle;
  });
  const byId = new Map(index.byId.map(([key, offset]) => [key, groups[offset]!]));
  const modelGroups = index.modelGroups.map((entry) => {
    const handle = new CompiledPublicModelGroup(entry.handle);
    const modelGroup = owned.modelGroups!.find((group) => group.modelGroupId === entry.modelGroupId)!;
    APPROVED_MODEL_GROUPS.set(handle, Object.freeze({ modelGroup, providerConfined: entry.providerConfined,
      dialect: modelGroup.clientDialects.find((dialect) => dialect.clientDialectId === entry.clientDialectId)!,
      candidates: Object.freeze(entry.candidateGroupIds.map((id) => byId.get(id)!)), tree: entry.tree, selection: entry.selection,
      ...(entry.efforts === undefined ? {} : { efforts: entry.efforts }),
      ...(entry.strategyErrors === undefined ? {} : { strategyErrors: entry.strategyErrors }) }));
    return handle;
  });
  return registeredPlan(owned, snapshot, Object.freeze({
    input: owned,
    identity: Object.freeze({ tenantId: owned.tenantId, configurationRevision: owned.revision, configurationContentDigest: owned.contentDigest }),
    groups: Object.freeze(groups), modelGroups: Object.freeze(modelGroups), byId,
    byAddress: new Map(index.byAddress.map(([key, kind, offset]) => [key, kind === 'group' ? groups[offset]! : modelGroups[offset]!])),
  }));
}

/** The catalogue holds no facts for another authority's members or endpoints. */
function withoutForeignFacts(metadata: TrustedModelMetadata | undefined, modelIds: ReadonlySet<string>, endpointIds: ReadonlySet<string>): TrustedModelMetadata | undefined {
  if (metadata === undefined) return undefined;
  return {
    modelMetadataContentDigest: metadata.modelMetadataContentDigest,
    publishedMetrics: metadata.publishedMetrics,
    price: (endpointId) => endpointIds.has(endpointId) ? undefined : metadata.price(endpointId),
    intelligence: (modelId, variantId) => modelIds.has(modelId) ? undefined : metadata.intelligence(modelId, variantId),
    costPerTask: (modelId, variantId) => modelIds.has(modelId) ? undefined : metadata.costPerTask(modelId, variantId),
    timePerTask: (modelId, variantId) => modelIds.has(modelId) ? undefined : metadata.timePerTask(modelId, variantId),
    variants: (modelId) => modelIds.has(modelId) ? undefined : metadata.variants(modelId),
  };
}

/**
 * The public contract a router's candidates on one dialect share. Another
 * authority's Group seals its behavior and fidelity ceilings against its own
 * registries and admits each request under them, so only these must agree.
 */
function publicProjectionContract(group: CompiledPublicGroup) {
  const { behaviorCeiling: _behaviors, fidelityCeiling: _fidelity, ...contract } = group.group.projectionContract;
  return contract;
}

function reviewedStrategyTreeForLoad(input: unknown, label: string): StrategyTree {
  const parsed = parseStrategyTreeValue(input, {});
  if (!parsed.success) throw new CompiledGroupError(`${label} has an invalid reviewed strategy tree`);
  return deepFreeze(parsed.value);
}

function approvedModelGroups(
  compiled: CompiledProviderConfiguration,
  groups: readonly CompiledPublicGroup[],
  options: CompileCompiledGroupsOptions,
): readonly CompiledPublicModelGroup[] {
  if (compiled.modelGroups === undefined) return [];
  const registry = options.modelGroupStrategies;
  if (registry === undefined || compiled.revisionInputs.modelGroupStrategyRegistryDigest !== registry.modelGroupStrategyRegistryContentDigest) {
    throw new CompiledGroupError('compiled ModelGroup strategy registry digest does not match installed trusted ModelGroup strategies');
  }
  return approveModelGroupRows(compiled.modelGroups, compiled, new Map(groups.map((group) => [group.group.groupId, group])), registry, options.modelMetadata);
}

export function approveModelGroupRows(
  rows: readonly CompiledModelGroup[],
  compiled: CompiledProviderConfiguration,
  groupsById: ReadonlyMap<string, CompiledPublicGroup>,
  registry: TrustedModelGroupStrategyRegistry,
  metadata: TrustedModelMetadata | undefined,
  detachedAuthorityDigest?: string,
  foreign?: ReadonlySet<CompiledPublicGroup>,
  authorityDigest?: string,
): readonly CompiledPublicModelGroup[] {
  const deploymentsById = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const handles: CompiledPublicModelGroup[] = [];
  for (const source of rows) {
    const modelGroup = deepFreeze(structuredClone(source));
    const label = `ModelGroup ${modelGroup.modelGroupId}`;
    const sealed = modelGroup.modelGroupStrategy;
    const strategy = sealed;
    let tree: StrategyTree;
    let strategyErrors: readonly StrategyTreeError[] | undefined;
    if (modelGroup.strategySource === 'reviewed') {
      const reviewed = registry.get(sealed.modelGroupStrategyId, sealed.modelGroupStrategyVersion);
      if (reviewed === undefined || canonicalJson(reviewedModelGroupStrategyIdentity(reviewed)) !== canonicalJson(sealed)) throw new CompiledGroupError(`${label} does not match its trusted ModelGroup strategy`);
      tree = reviewedStrategyTreeForLoad(compiledStrategyTree(sealed), label);
    } else if (modelGroup.strategySource === 'operator') {
      if (sealed.modelGroupStrategyId.startsWith('model-group.') || registry.strategies.some((entry) => entry.id === sealed.modelGroupStrategyId)) throw new CompiledGroupError(`${label} operator strategy id uses the reviewed namespace`);
      const syntax = parseStrategyTreeValue(compiledStrategyTree(sealed), {});
      if (!syntax.success) throw new CompiledGroupError(`${label} has an invalid operator strategy`, { cause: syntax.errors });
      let identity: CompiledModelGroupStrategy;
      // The Node write paths compute this digest; the artifact seal binds its provenance, without rehashing here.
      try { identity = operatorStrategyIdentity(sealed.modelGroupStrategyId, syntax.value, sealed.strategyDigest); }
      catch (cause) { throw new CompiledGroupError(`${label} has an inconsistent operator strategy`, { cause }); }
      const closure = compiled.modelGroupStrategies?.filter((entry) => entry.modelGroupStrategyId === sealed.modelGroupStrategyId && entry.modelGroupStrategyVersion === sealed.modelGroupStrategyVersion);
      if (canonicalJson(sealed) !== canonicalJson(identity)
        || closure?.length !== 1 || canonicalJson(closure[0] as unknown as JsonValue) !== canonicalJson(sealed)) throw new CompiledGroupError(`${label} has an inconsistent operator strategy`);
      tree = deepFreeze(syntax.value);

    } else throw new CompiledGroupError(`${label} has an invalid strategy source`);
    const parsed = parseStrategyTreeValue(tree, { publishedMetrics: metadata?.publishedMetrics ?? [] });
    if (!parsed.success) strategyErrors = deepFreeze([...parsed.errors]);
    if (
      modelGroup.maxRequestNativeAttempts > strategy.maximumNativeAttempts
      || modelGroup.fallbackEligibleFailureClasses.some((failure) => !strategy.fallbackEligibleFailureClasses.includes(failure))
    ) {
      throw new CompiledGroupError(`${label} has routing outside its trusted ModelGroup strategy`);
    }
    // Another authority's endpoints are keyed under its tenant, where no catalogue fact answers for them.
    const foreignEndpoint = (group: CompiledPublicGroup, deployment: CompiledDeployment) => `${group.tenantId}\0${deployment.endpointId}`;
    const facts = foreign === undefined ? metadata : withoutForeignFacts(metadata,
      new Set([...foreign].map((group) => group.group.canonicalModelId)),
      new Set([...foreign].flatMap((group) => APPROVED_GROUPS.get(group)!.members.map((member) => foreignEndpoint(group, member.binding.deployment)))));
    const sources = strategyTreeFactSources(facts);
    const endpointIds = (member: CompiledModelGroup['models'][number]) => {
      const layers = modelGroupProviderLayers(modelGroup, member);
      return member.deploymentGroups.flatMap((entry) => {
        const group = groupsById.get(entry.groupId);
        if (group === undefined || !foreign?.has(group)) {
          return (group?.deploymentIds ?? []).flatMap((id) => deploymentsById.get(id) ?? [])
            .filter((deployment) => providerAllowed(layers, deployment.providerId)).map((deployment) => deployment.endpointId);
        }
        return APPROVED_GROUPS.get(group)!.members.map((entry) => entry.binding.deployment)
          .filter((deployment) => providerAllowed(layers, deployment.providerId)).map((deployment) => foreignEndpoint(group, deployment));
      });
    };
    // Authored endpoint inventories determine facts; trusted request layers only narrow dispatch.
    const members = modelGroup.models.filter((member) => endpointIds(member).length > 0);
    const strategyFacts = { source: modelGroup.strategySource, id: strategy.modelGroupStrategyId, digest: strategy.strategyDigest };
    const pinnedSelection = deepFreeze(evaluateModelGroupSelection(tree, modelGroup.models, endpointIds, facts, strategyFacts));

    for (const dialect of modelGroup.clientDialects) {
      const candidates = dialect.candidates.map((candidate) => {
        const group = groupsById.get(candidate.groupId);
        if (group === undefined || group.group.canonicalModelId !== candidate.modelId || group.group.clientDialectId !== dialect.clientDialectId) {
          throw new CompiledGroupError(`${label} references an unadmitted candidate Group ${candidate.groupId}`);
        }
        return group;
      });
      const capacity = candidates.reduce((sum, candidate) => sum + candidate.group.totalNativeAttemptCeiling, 0);
      const first = candidates.find((candidate) => !foreign?.has(candidate)) ?? candidates[0]!;
      if (
        (modelGroup.candidateCoverage !== 'per-dialect' && modelGroup.maxRequestNativeAttempts > capacity)
        || candidates.some((candidate) => foreign?.has(candidate)
          ? !sameJson(publicProjectionContract(candidate), publicProjectionContract(first))
          : projectionContractJson(candidate.group) !== projectionContractJson(first.group))
      ) {
        throw new CompiledGroupError(`${label} dialect ${dialect.clientDialectId} does not match its candidate Groups`);
      }
      // Accepted efforts are the candidate Group's, so each dialect ranks on its
      // own. Only a group whose strategy source is reviewed ranks by effort. That
      // includes a group an admin created that references a reviewed strategy,
      // which the admin preview still evaluates at pinned variants. A group with
      // an operator-authored strategy keeps the pinned evaluation.
      const rankings = modelGroup.strategySource !== 'reviewed' ? undefined : evaluateEffortRankings(tree, members, { sources, endpointIds, strategy: strategyFacts,
        acceptedEfforts: (member) => {
          const candidate = candidates.find((entry) => entry.group.canonicalModelId === member.modelId);
          return candidate === undefined ? [] : groupClientProfile(candidate).reasoningEfforts;
        } });
      const efforts = rankings === undefined ? undefined : deepFreeze(rankings);
      const selection = efforts === undefined ? pinnedSelection : efforts.best.selection;
      // A member qualifies when any ranking holds it: a filter can admit one only at a lower effort.
      const qualifying = new Set([selection, ...(efforts === undefined ? [] : [efforts.other, efforts.disabled, ...efforts.byEffort.map((entry) => entry.ranking)].map((ranking) => ranking.selection))]
        .flatMap((ranking) => ranking.ranked.map((member) => member.modelId)));
      const handle = new CompiledPublicModelGroup({
        configurationRevision: compiled.revision,
        configurationContentDigest: detachedAuthorityDigest ?? authorityDigest ?? compiled.contentDigest,
        tenantId: compiled.tenantId,
        modelGroupId: modelGroup.modelGroupId,
        publicModelId: modelGroup.publicModelId,
        clientDialectId: dialect.clientDialectId,
        enabled: modelGroup.enabled,
        listed: modelGroup.discovery.listed,
        modelGroupStrategyId: strategy.modelGroupStrategyId,
        candidateGroupIds: candidates.map((candidate) => candidate.group.groupId),
      });
      if (detachedAuthorityDigest !== undefined) DETACHED_ROUTER_AUTHORITY.set(handle, detachedAuthorityDigest);
      APPROVED_MODEL_GROUPS.set(handle, Object.freeze({
        modelGroup, providerConfined: members.length === 0, dialect, candidates: Object.freeze(candidates.filter((candidate) => qualifying.has(candidate.group.canonicalModelId))),
        tree, selection, ...(efforts === undefined ? {} : { efforts }), ...(strategyErrors === undefined ? {} : { strategyErrors }),
      }));
      handles.push(handle);
    }
  }
  return Object.freeze(handles);
}

function inspectRanking(handle: CompiledPublicModelGroup) {
  const approved = APPROVED_MODEL_GROUPS.get(handle)!;
  const describe = (selection: ApprovedModelGroup['selection']) => ({
    order: selection.ranked.map((member) => member.modelId),
    explanation: selection.explanation,
    excluded: selection.excluded,
  });
  const describeEffort = (ranking: EffortRanking<StrategyTreeMember>) => ({ ...describe(ranking.selection), sends: ranking.sends, notes: ranking.notes });
  const { efforts } = approved;
  return {
    id: handle.clientDialectId,
    ranking: describe(approved.selection),
    ...(efforts === undefined ? {} : { efforts: {
      offered: efforts.offered, best: describeEffort(efforts.best), disabled: describeEffort(efforts.disabled), other: describeEffort(efforts.other),
      byEffort: efforts.byEffort.map(({ effort, ranking }) => ({ effort, ranking: describeEffort(ranking) })),
    } }),
  };
}

/** Non-executable baseline evidence: rankings already computed by normal Group admission. */
export function inspectAdmittedRouterRankings(plan: AdmittedCompiledGroupPlan) {
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  return record.compilation.modelGroups.map((handle) => ({ modelGroupId: handle.modelGroupId, ...inspectRanking(handle) }));
}

/** Resolve and rank against an admitted catalogue without adding any address, handle or dispatch path. */
export function resolveShadowRouter(plan: AdmittedCompiledGroupPlan, catalogueRevision: string, facts: RouterSelectionFacts, definition: ShadowRouterDefinition):
  ShadowRouterUnavailable | { readonly state: 'resolved'; readonly row: CompiledModelGroup; readonly ambiguities: readonly ShadowRouterAmbiguity[]; readonly rankings: readonly ReturnType<typeof inspectRanking>[] } {
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  const { modelGroupStrategies: registry, modelMetadata: metadata } = plan.createComposition();
  const binding = facts.revisionInputs;
  if (metadata === undefined || binding.modelMetadataContentDigest !== metadata.modelMetadataContentDigest
    || binding.configurationContentDigest !== plan.input.contentDigest || binding.catalogueRevision !== catalogueRevision) {
    return { state: 'unavailable', code: 'selection-facts', diagnostics: ['Selection facts do not match admitted authority'] };
  }
  const { modelGroupStrategyId, modelGroupStrategyVersion } = definition.strategyRef;
  const strategy = registry?.get(modelGroupStrategyId, modelGroupStrategyVersion);
  if (strategy === undefined || registry === undefined) return { state: 'unavailable', code: 'strategy', diagnostics: ['No matching reviewed strategy'] };
  const identity = reviewedModelGroupStrategyIdentity(strategy);
  const tree = parseStrategyTreeValue(compiledStrategyTree(identity), { publishedMetrics: metadata.publishedMetrics });
  if (!tree.success) return { state: 'unavailable', code: 'strategy', diagnostics: ['Invalid reviewed strategy for installed facts'] };
  const groups = record.compilation.byId;
  const result = resolveShadowRouterPool({ definition, strategy: identity, tree: tree.value, metadata, facts,
    groups: new Map([...groups].map(([id, handle]) => [id, handle.group])),
    deployments: new Map(plan.input.deployments.map((deployment) => [deployment.deploymentId, deployment])),
    modelGroupIds: new Set(plan.input.modelGroups?.map((row) => row.modelGroupId)),
  });
  if (result.state === 'unavailable') return result;
  return inspectShadowRouterRowRankings(plan, result.row, result.ambiguities);
}

export interface InstalledRouterAuthority {
  readonly schemaVersion: 'installed-router-authority.v1';
  readonly facts: RouterSelectionFacts;
  readonly definitions: readonly ShadowRouterDefinition[];
  readonly strategies: readonly (ModelGroupStrategy & { readonly strategyDigest: string })[];
}

/** Attach the separately build-validated router closure, never from caller options. */
export function admitInstalledRouters(base: AdmittedCompiledGroupPlan, catalogueRevision: string, artifact: InstalledRouterAuthority, closureDigest: string, effective = base, rebind: (id: string) => string = (id) => id) {
  const record = ADMITTED_PLANS.get(base);
  const execution = ADMITTED_PLANS.get(effective);
  if (record === undefined || execution === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  const composition = base.createComposition();
  const binding = artifact.facts.revisionInputs;
  if (artifact.schemaVersion !== 'installed-router-authority.v1' || binding.catalogueRevision !== catalogueRevision
    || binding.configurationContentDigest !== base.input.contentDigest
    || binding.modelMetadataContentDigest !== composition.modelMetadata?.modelMetadataContentDigest) {
    throw new CompiledGroupError('Installed routers do not match admitted authority');
  }
  const registry: TrustedModelGroupStrategyRegistry = {
    modelGroupStrategyRegistryContentDigest: closureDigest,
    strategies: artifact.strategies,
    get: (id, version) => artifact.strategies.find((strategy) => strategy.id === id && strategy.version === version),
  };
  const addresses = new Set([...execution.compilation.groups, ...execution.compilation.modelGroups].map((handle) =>
    handle instanceof CompiledPublicGroup ? handle.group.publicModelId : handle.publicModelId));
  const ids = new Set([...(effective.input.modelGroups ?? []).map((row) => row.modelGroupId)]);
  const groups = new Map([...execution.compilation.byId].map(([id, handle]) => [id, handle.group]));
  const deployments = new Map(effective.input.deployments.map((entry) => [entry.deploymentId, entry]));
  const handles: CompiledPublicModelGroup[] = [];
  const resolutions = artifact.definitions.map((definition) => {
    const { modelGroupId: id, publicModelId: address, strategyRef } = definition;
    if (ids.has(id) || groups.has(id) || addresses.has(address)) throw new CompiledGroupError('Installed router collides with an admitted identity');
    ids.add(id);
    addresses.add(address);
    const reviewed = registry.get(strategyRef.modelGroupStrategyId, strategyRef.modelGroupStrategyVersion);
    if (reviewed === undefined) throw new CompiledGroupError('Installed router lacks its reviewed strategy');
    const strategy = reviewedModelGroupStrategyIdentity(reviewed);
    const metadata = composition.modelMetadata!;
    const tree = parseStrategyTreeValue(compiledStrategyTree(strategy), { publishedMetrics: metadata.publishedMetrics });
    if (!tree.success) throw new CompiledGroupError('Installed router has an invalid reviewed strategy');
    const result = resolveShadowRouterPool({ definition, strategy, tree: tree.value, metadata, facts: artifact.facts,
      groups: new Map([...record.compilation.byId].map(([key, handle]) => [key, handle.group])),
      deployments: new Map(base.input.deployments.map((deployment) => [deployment.deploymentId, deployment])), modelGroupIds: ids,
    });
    if (result.state === 'unavailable') return { id, address, ...result };
    let row = result.row;
    if (effective !== base) {
      // A member stays on each client dialect whose Group is still enabled.
      const models = row.models.flatMap((member) => {
        const deploymentGroups = member.deploymentGroups.map((entry) => ({ ...entry, groupId: rebind(entry.groupId) }))
          .filter(({ groupId }) => groups.get(groupId)?.enabled === true);
        return deploymentGroups.length === 0 ? [] : [{ ...member, deploymentGroups }];
      });
      if (models.length === 0) return { id, address, state: 'unavailable' as const, code: 'no-candidates' as const };
      const maxRequestNativeAttempts = modelGroupAttemptBudgetMaximum(row.maxRequestNativeAttempts, definition.clientDialectIds.map((dialect) => models.flatMap((member) => member.deploymentGroups.filter((entry) => entry.clientDialectId === dialect).map(({ groupId }) => groups.get(groupId)!.totalNativeAttemptCeiling))).filter((ceilings) => ceilings.length > 0));
      row = { ...row, models, maxRequestNativeAttempts, clientDialects: projectModelGroupDialects({ ...row, models, maxRequestNativeAttempts, strategyRef }, strategy, groups, ids, deployments, (detail) => new CompiledGroupError(detail)) };
    }
    const approved = approveModelGroupRows([row], effective.input, execution.compilation.byId, registry, metadata,
      `${effective.input.contentDigest}:${closureDigest}`);
    if (approved.some((handle) => !hasQualifyingMember(APPROVED_MODEL_GROUPS.get(handle)!))) {
      return { id, address, state: 'unavailable' as const, code: 'ranking' as const };
    }
    handles.push(...approved);
    return { id, address, ...result, row, rankings: approved.map(inspectRanking) };
  });
  const modelGroups = Object.freeze([...execution.compilation.modelGroups, ...handles]);
  // A resolved router serves only the client dialects some member qualifies on.
  const unavailableRouters = new Map(resolutions.flatMap((result, index) => artifact.definitions[index]!.clientDialectIds
    .filter((clientDialectId) => result.state !== 'resolved' || !result.row.clientDialects.some((dialect) => dialect.clientDialectId === clientDialectId))
    .map((clientDialectId) => [addressKey({ tenantId: effective.input.tenantId, clientDialectId, publicModelId: result.address }),
      result.state === 'resolved' ? 'no-candidates' : result.code] as const)));
  const installedRouters = deepFreeze(resolutions.map((result, index) => ({ modelGroupId: result.id,
    publicModelId: result.address, clientDialectIds: [...artifact.definitions[index]!.clientDialectIds],
    ...(result.state === 'resolved' ? {} : { unavailableReason: result.code }),
  })));
  // An address release can retain the very same reviewed Group under a
  // member-only instance ID. Compare the reviewed binding, not its spelling.
  const reviewedIds = new Map([...record.compilation.byId.keys()].map((id) => [rebind(id), id]));
  const reviewedBinding = <T extends { readonly groupId: string }>(entry: T) => ({
    ...entry, groupId: reviewedIds.get(entry.groupId) ?? entry.groupId,
  });
  const review = deepFreeze({ closureDigest, routers: resolutions.map((entry) => entry.state === 'resolved'
    ? { id: entry.id, status: entry.state, row: { ...entry.row,
      models: entry.row.models.map((member) => ({ ...member, deploymentGroups: member.deploymentGroups.map(reviewedBinding) })),
      clientDialects: entry.row.clientDialects.map((dialect) => ({ ...dialect, candidates: dialect.candidates.map(reviewedBinding) })),
    }, rankings: entry.rankings }
    : { id: entry.id, status: entry.state, reason: entry.code }) });
  const plan = registeredPlan(effective.input, effective.createComposition(), Object.freeze({ ...execution.compilation, modelGroups, unavailableRouters, installedRouters, ...indexCompiledGroups(execution.compilation.groups, modelGroups) }), review);
  return Object.freeze({ plan, resolutions: deepFreeze(resolutions) });
}

/** Build output: the installed routers' approved rows over one build-validated Group index. Never caller input. */
export interface PrecomputedInstalledRouters {
  readonly schemaVersion: 'engine-router-index.v1';
  readonly configurationContentDigest: string;
  readonly closureDigest: string;
  readonly modelGroups: readonly (PrecomputedCompiledGroups['modelGroups'][number] & {
    readonly row: CompiledModelGroup;
    readonly detachedAuthority: string;
  })[];
  readonly unavailableRouters: readonly (readonly [string, string])[];
  readonly installedRouters: AdmittedCompiledGroupPlan['installedRouters'];
}

/** Run installed router admission offline and keep what serving reads, without the review. */
export function precomputeInstalledRouters(base: AdmittedCompiledGroupPlan, catalogueRevision: string, artifact: InstalledRouterAuthority, closureDigest: string): PrecomputedInstalledRouters {
  const { plan } = admitInstalledRouters(base, catalogueRevision, artifact, closureDigest);
  const own = new Set(ADMITTED_PLANS.get(base)!.compilation.modelGroups);
  const { compilation } = ADMITTED_PLANS.get(plan)!;
  return {
    schemaVersion: 'engine-router-index.v1',
    configurationContentDigest: base.input.contentDigest,
    closureDigest,
    modelGroups: compilation.modelGroups.filter((handle) => !own.has(handle)).map((handle) => {
      const { modelGroup, dialect, candidates, ...record } = APPROVED_MODEL_GROUPS.get(handle)!;
      return { handle, modelGroupId: modelGroup.modelGroupId, clientDialectId: dialect.clientDialectId,
        candidateGroupIds: candidates.map((group) => group.group.groupId), ...record, row: modelGroup, detachedAuthority: DETACHED_ROUTER_AUTHORITY.get(handle)! };
    }),
    unavailableRouters: [...compilation.unavailableRouters ?? []],
    installedRouters: plan.installedRouters,
  };
}

/**
 * Restore build-proven router admission over the plan it was precomputed on, as
 * `restoreBuildValidatedCompiledGroups` restores Groups: no resolution or ranking runs.
 */
export function restoreBuildValidatedInstalledRouters(base: AdmittedCompiledGroupPlan, index: PrecomputedInstalledRouters, closureDigest: string): AdmittedCompiledGroupPlan {
  const record = ADMITTED_PLANS.get(base);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  if (index.schemaVersion !== 'engine-router-index.v1' || index.closureDigest !== closureDigest || index.configurationContentDigest !== base.input.contentDigest) {
    throw new CompiledGroupError('Precomputed installed routers do not match admitted authority');
  }
  deepFreeze(index);
  const handles = index.modelGroups.map((entry) => {
    const handle = new CompiledPublicModelGroup(entry.handle);
    APPROVED_MODEL_GROUPS.set(handle, Object.freeze({ modelGroup: entry.row, providerConfined: entry.providerConfined,
      dialect: entry.row.clientDialects.find((dialect) => dialect.clientDialectId === entry.clientDialectId)!,
      candidates: Object.freeze(entry.candidateGroupIds.map((id) => record.compilation.byId.get(id)!)), tree: entry.tree, selection: entry.selection,
      ...(entry.efforts === undefined ? {} : { efforts: entry.efforts }),
      ...(entry.strategyErrors === undefined ? {} : { strategyErrors: entry.strategyErrors }) }));
    DETACHED_ROUTER_AUTHORITY.set(handle, entry.detachedAuthority);
    return handle;
  });
  const modelGroups = Object.freeze([...record.compilation.modelGroups, ...handles]);
  return registeredPlan(base.input, base.createComposition(), Object.freeze({ ...record.compilation, modelGroups,
    unavailableRouters: new Map(index.unavailableRouters), installedRouters: index.installedRouters,
    ...indexCompiledGroups(record.compilation.groups, modelGroups) }));
}

/** Rank an unaddressed row without registering it. Checkout diagnostics only. */
export function inspectShadowRouterRowRankings(plan: AdmittedCompiledGroupPlan, row: CompiledModelGroup, ambiguities: readonly ShadowRouterAmbiguity[] = []):
  ShadowRouterUnavailable | { readonly state: 'resolved'; readonly row: CompiledModelGroup; readonly ambiguities: readonly ShadowRouterAmbiguity[]; readonly rankings: readonly ReturnType<typeof inspectRanking>[] } {
  const record = ADMITTED_PLANS.get(plan);
  if (record === undefined) throw new CompiledGroupError('Unknown admitted Group plan');
  const { modelGroupStrategies: registry, modelMetadata: metadata } = plan.createComposition();
  if (registry === undefined) return { state: 'unavailable', code: 'strategy', diagnostics: ['No matching reviewed strategy'] };
  const handles = approveModelGroupRows([row], plan.input, record.compilation.byId, registry, metadata);
  const unranked = handles.filter((handle) => !hasQualifyingMember(APPROVED_MODEL_GROUPS.get(handle)!));
  if (unranked.length > 0) return { state: 'unavailable', code: 'ranking', diagnostics: unranked.map((handle) => `No ranked member on ${handle.clientDialectId}`), ambiguities };
  return { state: 'resolved', row, ambiguities, rankings: handles.map(inspectRanking) };
}

export function compileGroups(input: unknown, options: CompileCompiledGroupsOptions): CompiledGroupCompilation {
  let compiled: CompiledProviderConfiguration;
  try {
    compiled = options.validator.validate(input, options.behaviors);
  } catch (error) {
    throw new CompiledGroupError(`compiled provider configuration is invalid${upstreamCapabilityFailure(error) === undefined ? '' : ': ' + upstreamCapabilityFailure(error)!.message}`, { cause: error });
  }
  if (compiled.revisionInputs.projectionContractRegistryDigest !== options.projections.projectionRegistryContentDigest) {
    throw new CompiledGroupError('compiled projection-contract registry digest does not match installed trusted projections');
  }
  if (compiled.revisionInputs.routingStrategyRegistryDigest !== options.routingStrategies.routingStrategyRegistryContentDigest) {
    throw new CompiledGroupError('compiled routing-strategy registry digest does not match installed trusted routing strategies');
  }
  if (compiled.revisionInputs.behaviorContractRegistry.contentDigest !== options.behaviors.behaviorRegistryContentDigest) {
    throw new CompiledGroupError('compiled behavior-contract registry digest does not match installed trusted behaviors');
  }

  let bindings: readonly CompiledAdapterBinding[];
  try {
    // Keep adapter callbacks on their own snapshot, as the former second
    // schema parse did, without repeating digest and semantic validation.
    bindings = compileValidatedCatalogueAdapterBindings(structuredClone(compiled), options.adapters, options.behaviors);
  } catch (error) {
    throw new CompiledGroupError(`compiled deployment bindings are not admitted${upstreamCapabilityFailure(error) === undefined ? '' : ': ' + upstreamCapabilityFailure(error)!.message}`, { cause: error });
  }
  const bindingsByDeployment = new Map(bindings.map((binding) => [binding.deployment.deploymentId, binding]));
  const parameterDomains = new Map(compiled.parameterDomainDefinitions.map((domain) => [domain.parameterDomainId, domain]));
  // Every Group's private record reads the same frozen copy of the configuration's
  // definitions: copying them all once per Group made compilation quadratic.
  const approvedDefinitions = Object.freeze({
    behaviorContracts: new Map(compiled.behaviorContractDefinitions.map((definition) => [definition.behaviorContractId, deepFreeze(structuredClone(definition))] as const)),
    parameterDomains: new Map(compiled.parameterDomainDefinitions.map((definition) => [definition.parameterDomainId, deepFreeze(structuredClone(definition))] as const)),
  });
  const groups: CompiledPublicGroup[] = [];
  for (const group of compiled.deploymentGroups) {
    // Historical snapshots remain readable for fingerprint comparisons.
    // Only a reviewed translation can authorize serving hosted search.
    for (const decision of group.operations.flatMap((slice) => slice.fidelityAdmission.degradationDecisions)) {
      if (decision.when.semanticFeatureId === 'operational.hosted-tool-access' && !searchTranslation(decision)) {
        throw new CompiledGroupError(`Group ${group.groupId} may only translate hosted web search`);
      }
    }
    const routingStrategy = options.routingStrategies.get(
      group.routingStrategy.routingStrategyId,
      group.routingStrategy.routingStrategyVersion,
    );
    if (routingStrategy === undefined || !sameJson(routingStrategy, group.routingStrategy)) {
      throw new CompiledGroupError(`Group ${group.groupId} does not match its trusted routing strategy`);
    }
    const projection = options.projections.get(
      group.projectionContract.trustedImplementationId,
      group.projectionContract.trustedImplementationVersion,
    );
    if (
      projection === undefined
      || projection.implementationId !== group.projectionContract.trustedImplementationId
      || projection.implementationVersion !== group.projectionContract.trustedImplementationVersion
    ) {
      throw new CompiledGroupError(`Group ${group.groupId} selects an unknown trusted projection implementation`);
    }
    try {
      projection.assertProjection({ tenantId: compiled.tenantId, group, projection: group.projectionContract });
    } catch (error) {
      throw new CompiledGroupError(`Group ${group.groupId} does not match its trusted projection implementation`, { cause: error });
    }
    assertClosedBehaviorBindings(compiled, group, options.behaviors);
    const members = group.deploymentIds.map((deploymentId) => {
      const binding = bindingsByDeployment.get(deploymentId);
      if (binding === undefined) throw new CompiledGroupError(`Group ${group.groupId} references an unadmitted deployment ${deploymentId}`);
      assertBoundOperation(group, group.projectionContract, binding, parameterDomains);
      return Object.freeze({ deploymentId, binding });
    });
    for (const slice of group.operations) {
      const memberOperations = members.filter((member) => memberSlice(group, member.binding.deployment) === slice)
        .map((member) => member.binding.deployment.operations.find((operation) => operation.operationId === slice.operationId)!);
      if (
        !fidelityAdmissionWithinMembers(slice.fidelityAdmission, memberOperations.map((operation) => memberFidelityAdmission(operation.fidelityAdmission, group.projectionContract.fidelityCeiling)))
        || (slice.reviewedDegradationApprovals ?? []).some((decision) => !memberOperations.some((operation) => operation.reviewedDegradationApprovals?.some((candidate) => sameJson(candidate, decision))))
      ) {
        throw new CompiledGroupError(`Group ${group.groupId} admits fidelity no member admits`);
      }
      for (const selected of slice.effectiveBehaviorBindings) {
        const matching = memberOperations.flatMap((operation) => operation.effectiveBehaviorBindings.filter((binding) => binding.behaviorContractId === selected.behaviorContractId));
        const definition = compiled.behaviorContractDefinitions.find((candidate) => candidate.behaviorContractId === selected.behaviorContractId);
        if (matching.length === 0 || selected.parameterBindings.some((parameter) => {
          if (definition?.capabilityId === PROVIDER_MANAGED_NAMED_FALLBACK && SHARED_FALLBACK_TARGET_PARAMETERS.includes(parameter.parameterId)) return false;
          const domain = parameterDomains.get(parameter.parameterDomainId);
          const domains = matching.flatMap((binding) => binding.parameterBindings
            .filter((candidate) => candidate.parameterId === parameter.parameterId)
            .flatMap((candidate) => {
              const memberDomain = parameterDomains.get(candidate.parameterDomainId);
              return memberDomain === undefined || memberDomain.parameterId !== parameter.parameterId ? [] : [memberDomain.domain];
            }));
          return domain === undefined || !isParameterDomainCovered(domain.domain, domains);
        })) throw new CompiledGroupError(`Group ${group.groupId} exceeds its admitted member behavior union`);
      }
    }
    // The schema validator proves the complete compiler derivation. Repeat
    // the load-bearing routing bounds against the installed strategy here so
    // a custom validator cannot smuggle executable retry/fallback authority.
    const memberCapacity = members.reduce((sum, member) => sum + member.binding.deployment.limits.maxNativeAttempts, 0);
    if (
      group.totalNativeAttemptCeiling !== group.routing.maxTotalNativeAttempts
      || group.totalNativeAttemptCeiling > memberCapacity
      || group.totalNativeAttemptCeiling > routingStrategy.maximumNativeAttempts
      || group.routing.withinGroupRetryableFailureClasses.some((failure) => !routingStrategy.withinGroupRetryableFailureClasses.includes(failure))
      || group.routing.fallbackRules.some((rule) => !routingStrategy.fallbackEligibleFailureClasses.includes(rule.failureClassId))
      || (group.routing.fallbackRules.length > 0 && group.routing.maxRequestNativeAttempts === undefined)
      || (group.routing.maxRequestNativeAttempts !== undefined && group.routing.maxRequestNativeAttempts < group.totalNativeAttemptCeiling)
      // A follow-up turn's in-place retries stay inside the strategy's attempt maximum, and are not combined with
      // cross-group fallback.
      || (routingStrategy.followUpRetry !== undefined && (
        group.totalNativeAttemptCeiling * routingStrategy.followUpRetry.attemptsPerDeployment > routingStrategy.maximumNativeAttempts
        || group.routing.fallbackRules.length > 0
      ))
    ) {
      throw new CompiledGroupError(`Group ${group.groupId} has routing outside its trusted strategy and member ceiling`);
    }
    groups.push(approvedGroup(
      compiled.revision,
      compiled.contentDigest,
      compiled.tenantId,
      group,
      projection,
      members,
      compiled.behaviorContractDefinitions,
      compiled.parameterDomainDefinitions,
      approvedDefinitions,
    ));
  }
  const modelGroups = approvedModelGroups(compiled, groups, options);
  return Object.freeze({
    input: compiled,
    // This identity is taken from the exact validator result whose deployments
    // and Groups were admitted above. Gateways must not infer tenant authority
    // from a non-empty inventory: an empty, sealed configuration is valid.
    identity: Object.freeze({
      tenantId: compiled.tenantId,
      configurationRevision: compiled.revision,
      configurationContentDigest: compiled.contentDigest,
    }),
    groups: Object.freeze(groups),
    modelGroups,
    ...indexCompiledGroups(groups, modelGroups),
  });
}

export function indexCompiledGroups(groups: readonly CompiledPublicGroup[], modelGroups: readonly CompiledPublicModelGroup[]): Pick<CompiledGroupCompilation, 'byAddress' | 'byId'> {
  const byAddress = new Map<string, CompiledPublicTarget>();
  const byId = new Map<string, CompiledPublicGroup>();
  for (const group of groups) {
    const key = addressKey(groupAddress(group.tenantId, group.group));
    const addressable = group.group.addressable !== false;
    if ((addressable && byAddress.has(key)) || byId.has(group.group.groupId)) {
      throw new CompiledGroupError(`ambiguous compiled public Group ${group.group.groupId}`);
    }
    if (addressable) byAddress.set(key, group);
    byId.set(group.group.groupId, group);
  }
  for (const group of groups) {
    for (const route of addressedGroupRoutes(group.group.routing)) {
      const target = byId.get(route.groupId);
      if (
        target === undefined || target.group.addressable !== false || target.tenantId !== group.tenantId
        || addressKey(groupAddress(target.tenantId, target.group)) !== addressKey(groupAddress(group.tenantId, group.group))
        || canonicalStringify(target.group.projectionContract) !== canonicalStringify(group.group.projectionContract)
      ) throw new CompiledGroupError(`Group ${group.group.groupId} has a capability route outside its address`);
    }
  }
  for (const modelGroup of modelGroups) {
    const key = addressKey(modelGroup);
    if (byAddress.has(key) || byId.has(modelGroup.modelGroupId)) {
      throw new CompiledGroupError(`ambiguous compiled public ModelGroup ${modelGroup.modelGroupId}`);
    }
    byAddress.set(key, modelGroup);
  }
  return { byAddress, byId };
}
