// The operator authority: admitted operator models compiled into their own
// artifact, under their own tenant, beside (never inside) the sealed reviewed
// authority. Code writes every document here from the admitted list; the only
// reviewed inputs are the pinned projection, routing and behavior registries,
// so an operator group can select only contracts reviewed serving already
// trusts.
//
// A model on a server URL is served by the operator adapter under provider
// `operator`. A model on a catalogue provider (`provider`) is served through
// that provider's reviewed adapter and API, under the provider's own id, with
// only the behaviors `providerHostedBehaviors` allows.

import {
  AdapterRegistrySnapshotSchema,
  createUpstreamCapabilityAuthority,
  customReasoningBindings,
  type UpstreamCapabilityAuthority,
  compileProviderConfiguration,
  contentDigest,
  sealArtifact,
  type AdapterManifest,
  type AdapterRegistrySnapshot,
  type BehaviorContractBinding,
  type BehaviorContractRegistrySnapshot,
  type CompiledDegradationDecision,
  type CompiledDeployment,
  type CompiledProviderConfiguration,
  type ModelGroup,
  type OperatorCapabilityProfile,
  type ProjectionContract,
  type ProjectionContractRegistrySnapshot,
  type RoutingStrategyRegistrySnapshot,
} from '@tokedex/provider-configuration';
import { assertArtifactDigest } from '@tokedex/provider-configuration/artifact-digests';
import { blendedTokenPrice } from '@tokedex/provider-configuration/model-metadata';
import { validateCompiledAuthority } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { createTrustedGatewayBehaviorRegistry } from '@tokedex/provider-runtime-assets/trusted-composition';
import { isOperatorProtocol, OPERATOR_MESSAGES_API_VERSION, OPERATOR_PROTOCOLS, operatorProfile, type OperatorProtocol } from './capability-profile.js';
import { assertProviderHostedModelId, bindsProviderHostedEffort, providerHostedBehaviors, providerHostedClientDialects, providerHostedDegradations, providerHostedShadow, providerHostedTemplate, providerHostedToolProof, ProviderHostedError, withinProjection, type OperatorClientDialect, type OperatorInput, type ProviderHostedProtocol, type ProviderHostedScope, type ProviderHostedTemplate } from './provider-hosted.js';
import type { DialectBinding } from '@tokedex/engine';

export const OPERATOR_TENANT_ID = 'operator';
export const OPERATOR_PROVIDER_ID = 'operator';
export const OPERATOR_IMPLEMENTATION_ID = 'operator.openai-compatible';
const OPERATOR_AUTHORITY_REVISION = 'operator-models.v2';
const OPERATOR_PROVIDER_API_PREFIX = 'operator-';
const POOLED_ATTEMPT_LIMIT = 2;
/** Names no credential; `AA_OPERATOR_KEY_` is never a prefix of it, so no environment variable can answer it. */
export const OPERATOR_NO_CREDENTIAL = 'AA_OPERATOR_NO_CREDENTIAL';


/**
 * The Messages wire of a provider-hosted model. The selected adapter decides
 * which thinking controls have a carrier. The provider decides what the model accepts.
 */
const HOSTED_MESSAGES_WIRE = Object.freeze({
  midConversationSystem: 'accepted', thinkingBlock: 'absent', adaptiveThinking: 'accepted', outputEffort: 'accepted', disabledThinking: 'absent',
} as const);

const HOSTED_CONVERSE_NATIVE = Object.freeze({
  adapterId: 'amazon-bedrock.converse',
  converseWire: Object.freeze({ namedToolChoice: 'absent', toolResultStatus: 'absent' }),
} as const);

/** A host-owned credential reference, never credential bytes. */
export type OperatorCredentialReference =
  | { readonly custody: string }
  | { readonly provider: string }
  | { readonly pool: string }
  | { readonly environment: string };

/** A custom model as its host admitted it. Hosts carry their own fields beside the declaration. */
export interface OperatorModel {
  /** A request-selected Messages model has a wire default and no known deployment ceiling. */
  readonly messagesOutputDefault?: number;
  readonly declaration: {
    readonly publicModelId: string;
    readonly upstreamModelId: string;
    readonly protocol: ProviderHostedProtocol;
    /** Messages wire version and output ceiling. Required for server-URL models. */
    readonly messages?: { readonly apiVersion: string; readonly maxOutputTokens: number };
    /**
     * Omitted: the upstream is called without an Authorization header. A
     * provider-hosted model always names its provider here, and borrows that
     * provider's key.
     */
    readonly credential?: OperatorCredentialReference;
    /** A catalogue provider whose reviewed API serves the model, in place of a server URL. */
    readonly provider?: string;
    /** Inputs beyond text a provider-hosted model accepts. */
    readonly inputs?: readonly OperatorInput[];
    readonly listed: boolean;
    readonly price?: { readonly free: true } | { readonly input: string; readonly output: string };
  };
}

export interface OperatorDeployment<M extends OperatorModel = OperatorModel> {
  readonly model: M;
  readonly deploymentId: string;
  /** The Group on the model's native API or its first reviewed client API. */
  readonly groupId: string;
  /**
   * Every Group that serves the model, by client API. A server-URL model has
   * only its own; a provider-hosted model one for each API the host installs,
   * the others translated to its own.
   */
  readonly groupIds: ReadonlyMap<OperatorClientDialect, string>;
  /** The Provider the model is served under: `operator`, or the catalogue provider that hosts it. */
  readonly providerId: string;
  /**
   * The ProviderAPI origin the artifact records. A server-URL model's never
   * resolves (RFC 6761 `.invalid`): its real base URL stays with the trusted
   * operator binding, so no inventory or log built from the artifact carries
   * it. A provider-hosted model records its provider's reviewed origin.
   */
  readonly recordedOrigin: string;
  readonly credentialName: string;
  /** The reviewed deployment whose API serves a provider-hosted model. */
  readonly template?: ProviderHostedTemplate;
}

export interface OperatorAuthority<M extends OperatorModel = OperatorModel> {
  readonly compiled: CompiledProviderConfiguration;
  readonly capabilityAuthority: UpstreamCapabilityAuthority;
  readonly adapterRegistry: AdapterRegistrySnapshot;
  readonly deployments: ReadonlyMap<string, OperatorDeployment<M>>;
}

export interface OperatorRegistries {
  /** The reviewed manifest whose Chat Completions operation contract operator models reuse. */
  readonly reviewedAdapterRegistry: AdapterRegistrySnapshot;
  readonly projectionContractRegistry: ProjectionContractRegistrySnapshot;
  readonly routingStrategyRegistry: RoutingStrategyRegistrySnapshot;
  readonly behaviorContractRegistry: BehaviorContractRegistrySnapshot;
}

export interface OperatorAuthorityOptions {
  readonly groupHostedProviders?: boolean;
  /** Embedded Routers retain the prior identity of models with one declaration. */
  readonly preserveHostedSingletonIds?: boolean;
  readonly pooledCredentials?: ReadonlySet<string>;
  /** Server-URL model IDs whose admitted host credential binding permits retries. */
  readonly pooledModels?: ReadonlySet<string>;
  /** Use the passthrough API scope and optionally narrow it to this Router's reviewed authority. */
  readonly passthrough?: { readonly reviewedAuthority?: CompiledProviderConfiguration };
}

function operatorModelSlug(publicModelId: string, provider?: string): string {
  return contentDigest('operator-model', { publicModelId, ...(provider === undefined ? {} : { provider }) }).slice(7, 23);
}

/** The deployment that hosted a model before providers could share an address. */
export function legacyOperatorDeploymentId(publicModelId: string): string {
  return `${OPERATOR_PROVIDER_API_PREFIX}${operatorModelSlug(publicModelId)}`;
}

function operatorOperation(registry: AdapterRegistrySnapshot, protocol: OperatorProtocol, profile: OperatorCapabilityProfile): AdapterManifest['operations'][number] {
  const operation = registry.manifests
    .flatMap((manifest) => manifest.operations)
    .find((candidate) => candidate.operationId === profile.operationId && candidate.providerDialectId === protocol);
  if (operation === undefined) throw new Error(`the reviewed adapter registry has no ${protocol} operation contract`);
  return {
    ...operation,
    authProfileId: 'operator.credential',
    continuationDomainIds: [`${protocol}.conversation`],
    continuationPolicyIds: ['canonical-history'],
    behaviorCeiling: [...profile.behaviorBindings],
    degradationRules: [],
    reportCarriers: [],
  };
}

function operatorAdapterRegistry(registries: OperatorRegistries, serverProfiles: ReadonlyMap<OperatorProtocol, OperatorCapabilityProfile>, reviewed: readonly AdapterManifest[]): AdapterRegistrySnapshot {
  return AdapterRegistrySnapshotSchema.parse(sealArtifact('adapter-registry-snapshot.v1', {
    schemaVersion: 'adapter-registry-snapshot.v1' as const,
    revisionInputs: { authorityRevision: OPERATOR_AUTHORITY_REVISION },
    manifests: [
      ...[...serverProfiles].map(([protocol, profile]) => ({
        schemaVersion: 'adapter-manifest.v1' as const,
        adapterId: profile.adapterId,
        adapterVersion: profile.adapterVersion,
        trustedImplementationId: profile.trustedImplementationId,
        operations: [operatorOperation(registries.reviewedAdapterRegistry, protocol, profile)],
      })),
      // A provider-hosted model runs its provider's reviewed adapter, under its reviewed manifest.
      ...reviewed,
    ],
  }));
}

/** How one admitted model is served: by the operator adapter, or through its provider's reviewed API. */
interface ServingPlan {
  readonly providerId: string;
  readonly adapterManifestRef: { readonly adapterId: string; readonly adapterVersion: string };
  readonly operationId: string;
  readonly nativeOperationId: string;
  readonly continuation: { readonly continuationDomainId: string; readonly continuationPolicyId: string };
  readonly native?: CompiledDeployment['native'];
  readonly behaviors: readonly BehaviorContractBinding[];
  readonly hosted?: {
    readonly template: ProviderHostedTemplate;
    readonly manifest: AdapterManifest;
    readonly profile: OperatorCapabilityProfile;
    /** The losses every reviewed model on the provider's API is approved for. */
    readonly degradations: readonly CompiledDegradationDecision[];
  };
}

function manifestOf(registry: AdapterRegistrySnapshot, ref: { readonly adapterId: string; readonly adapterVersion: string }): AdapterManifest {
  const manifest = registry.manifests.find((candidate) => candidate.adapterId === ref.adapterId && candidate.adapterVersion === ref.adapterVersion);
  if (manifest === undefined) throw new ProviderHostedError(`the reviewed adapter registry has no ${ref.adapterId}@${ref.adapterVersion}`);
  return manifest;
}

function servingPlan(model: OperatorModel, registries: OperatorRegistries, serverProfiles: ReadonlyMap<OperatorProtocol, OperatorCapabilityProfile>, reviewed: readonly CompiledDeployment[], installed: readonly CompiledDeployment[], scope: ProviderHostedScope): ServingPlan {
  const { declaration } = model;
  const native = declaration.protocol === 'anthropic.messages';
  if (declaration.provider === undefined) {
    if (declaration.inputs !== undefined) throw new Error('only a provider-hosted model declares inputs');
    if (!isOperatorProtocol(declaration.protocol)) throw new Error('unsupported server-URL protocol');
    const profile = serverProfiles.get(declaration.protocol)!;
    return {
      providerId: OPERATOR_PROVIDER_ID,
      adapterManifestRef: { adapterId: profile.adapterId, adapterVersion: profile.adapterVersion },
      operationId: profile.operationId,
      nativeOperationId: profile.nativeOperationId,
      continuation: { continuationDomainId: `${declaration.protocol}.conversation`, continuationPolicyId: 'canonical-history' },
      ...(profile.native === undefined ? {} : { native: profile.native }),
      behaviors: profile.behaviorBindings,
    };
  }
  const credential = declaration.credential;
  if (credential === undefined || !('provider' in credential) || credential.provider !== declaration.provider) {
    throw new Error('a provider-hosted model borrows its own provider\'s key');
  }
  const shadowed = providerHostedShadow(reviewed, declaration.provider, declaration.upstreamModelId)
    ?? (reviewed === installed ? undefined : providerHostedShadow(installed, declaration.provider, declaration.upstreamModelId));
  if (shadowed !== undefined) throw new ProviderHostedError(`provider ${declaration.provider} already serves ${declaration.upstreamModelId} as catalogue model ${shadowed}`);
  const template = providerHostedTemplate(reviewed, declaration.provider, declaration.protocol, scope);
  assertProviderHostedModelId(template, declaration.upstreamModelId);
  const manifest = manifestOf(registries.reviewedAdapterRegistry, template.deployment.adapterManifestRef);
  const manifestOperation = manifest.operations.find((candidate) => candidate.operationId === template.operation.operationId)!;
  const policy = manifestOperation.continuationPolicyIds.includes('canonical-history') ? 'canonical-history' : template.operation.continuationPolicyId;
  const registry = registries.behaviorContractRegistry;
  // Apply both installed and supplied approvals when the Router narrows authority.
  const approvedDeployments = reviewed === installed ? installed : [...installed, ...reviewed];
  const toolProof = providerHostedToolProof(approvedDeployments, template);
  const ceiling = providerHostedBehaviors(manifest, template.operation.operationId, registry, ['image', 'file'], toolProof, scope);
  const parameters = ceiling.flatMap(({ parameterBindings }) => parameterBindings);
  const disablesThinking = parameters.some(({ parameterId, parameterDomainId }) => {
    if (parameterId !== 'reasoning.effort') return false;
    const domain = registry.parameterDomains.find((candidate) => candidate.parameterDomainId === parameterDomainId)?.domain;
    return domain?.kind === 'enum' && domain.values.includes('none');
  });
  const hostedNative = native ? Object.freeze({ adapterId: manifest.adapterId, messagesWire: Object.freeze({
    ...HOSTED_MESSAGES_WIRE, disabledThinking: disablesThinking ? 'accepted' : 'absent',
    thinkingBlock: parameters.some(({ parameterId }) => parameterId === 'reasoning.thinking-budget-tokens') ? 'accepted' : 'absent',
  }) }) as CompiledDeployment['native']
    : declaration.protocol === 'bedrock.converse' ? HOSTED_CONVERSE_NATIVE : undefined;
  const degradations = providerHostedDegradations(approvedDeployments, template, scope);
  const profile: OperatorCapabilityProfile = Object.freeze({
    providerId: template.deployment.providerId,
    providerApiPrefix: OPERATOR_PROVIDER_API_PREFIX,
    adapterId: manifest.adapterId,
    adapterVersion: manifest.adapterVersion,
    trustedImplementationId: manifest.trustedImplementationId,
    operationId: template.operation.operationId,
    nativeOperationId: template.operation.nativeOperationId,
    providerHosted: true,
    ...(hostedNative === undefined ? {} : { native: hostedNative }),
    // The ceiling every provider-hosted model on this API shares; each model selects within it.
    behaviorBindings: ceiling,
    degradationIds: degradationIdsOf(degradations),
  });
  return {
    providerId: template.deployment.providerId,
    adapterManifestRef: template.deployment.adapterManifestRef,
    operationId: template.operation.operationId,
    nativeOperationId: template.operation.nativeOperationId,
    continuation: { continuationDomainId: template.operation.continuationDomainId, continuationPolicyId: policy },
    ...(hostedNative === undefined ? {} : { native: hostedNative }),
    behaviors: providerHostedBehaviors(manifest, template.operation.operationId, registry, declaration.inputs ?? [], toolProof, scope),
    hosted: { template, manifest, profile, degradations },
  };
}

function degradationIdsOf(decisions: readonly CompiledDegradationDecision[]): readonly string[] {
  return Object.freeze([...new Set(decisions.map(({ degradationId }) => degradationId))].sort());
}

/**
 * A provider-hosted model's fidelity policy: best effort within the losses its
 * provider's API shares, each client API approving only its own. With none,
 * the model is strict on every API.
 */
function hostedFidelityPolicy(policyId: string, operationId: string, degradations: readonly CompiledDegradationDecision[]) {
  const byClient = new Map<string, { reportCarrierId: string; ids: string[] }>();
  for (const decision of degradations) {
    const entry = byClient.get(decision.clientDialectId) ?? { reportCarrierId: decision.reportCarrierId, ids: [] };
    if (entry.reportCarrierId !== decision.reportCarrierId) throw new ProviderHostedError(`the reviewed losses for ${decision.clientDialectId} name two report carriers`);
    entry.ids.push(decision.degradationId);
    byClient.set(decision.clientDialectId, entry);
  }
  if (byClient.size === 0) return undefined;
  return {
    policyVersion: 'fidelity-admission-policy.v1' as const, policyId, mode: 'best_effort' as const, defaultMode: 'best_effort' as const,
    operationApprovals: [...byClient].sort(([left], [right]) => left.localeCompare(right)).map(([clientDialectId, { reportCarrierId, ids }]) => ({
      operationId, clientDialectId, reportCarrierId, approvedDegradationIds: [...new Set(ids)].sort(),
    })),
  };
}

const GROUP_SUFFIX: Readonly<Record<OperatorClientDialect, string>> = {
  'openai.chat-completions': 'chat', 'openai.responses': 'responses', 'anthropic.messages': 'messages', 'google.generate-content': 'generate-content',
};

/**
 * Compile each admitted model. A server-URL model is served on its own API
 * only. A provider-hosted model is served on every API the host installs a
 * binding for: its own natively, the others translated to it.
 */
export function compileOperatorAuthority<M extends OperatorModel>(
  models: readonly M[],
  registries: OperatorRegistries,
  bindingInput: DialectBinding | readonly DialectBinding[],
  options: OperatorAuthorityOptions = {},
): OperatorAuthority<M> {
  const bindings: readonly DialectBinding[] = Array.isArray(bindingInput) ? bindingInput : [bindingInput as DialectBinding];
  const bindingOn = (protocol: OperatorClientDialect): DialectBinding => {
    const matching = bindings.filter((binding) => binding.clientDialectId === protocol);
    if (matching.length !== 1) throw new Error(`operator model requires exactly one ${protocol} binding`);
    return matching[0]!;
  };
  const clientProtocols = ({ declaration }: M): readonly OperatorClientDialect[] => {
    if (declaration.provider === undefined) {
      if (!isOperatorProtocol(declaration.protocol)) throw new Error('unsupported server-URL protocol');
      return [declaration.protocol];
    }
    return providerHostedClientDialects(declaration.protocol).filter((protocol) => bindings.some((binding) => binding.clientDialectId === protocol));
  };
  for (const model of models) {
    const protocols = clientProtocols(model);
    if (protocols.length === 0) throw new Error('operator model requires a reviewed client API binding');
    protocols.forEach(bindingOn);
    const { messages, protocol, provider } = model.declaration;
    if (model.messagesOutputDefault !== undefined) {
      if (protocol !== 'anthropic.messages' || provider === undefined
        || messages !== undefined || !Number.isSafeInteger(model.messagesOutputDefault)
        || model.messagesOutputDefault < 1 || model.messagesOutputDefault > 1_000_000) {
        throw new Error('a wire output default requires a provider-hosted Messages model without a declared maximum');
      }
    } else if (protocol === 'anthropic.messages' && (provider === undefined || messages !== undefined)) {
      if (messages === undefined || messages.apiVersion !== OPERATOR_MESSAGES_API_VERSION
        || !Number.isSafeInteger(messages.maxOutputTokens) || messages.maxOutputTokens < 1 || messages.maxOutputTokens > 1_000_000) {
        throw new Error('operator Messages requires the installed version and an explicit output maximum');
      }
    } else if (messages !== undefined) throw new Error('Messages profile requires the Messages protocol');
  }
  // Operator models reuse the reviewed operation contracts, so they must come from the installed registry.
  assertArtifactDigest('adapter-registry-snapshot.v1', registries.reviewedAdapterRegistry);
  const installed = getInstalledRuntime();
  if (registries.reviewedAdapterRegistry.contentDigest !== installed.registries.adapter.contentDigest) {
    throw new Error('operator models reuse only the installed reviewed adapter registry');
  }
  const reviewedAuthority = options.passthrough?.reviewedAuthority;
  const reviewed = reviewedAuthority === undefined ? installed.compiled : validateCompiledAuthority(reviewedAuthority);
  const scope = options.passthrough === undefined ? 'declared' : 'passthrough';
  const groupHostedProviders = options.groupHostedProviders || scope === 'passthrough';
  const installedProjection = (reference: Pick<DialectBinding, 'projectionContractId' | 'projectionContractVersion'>): ProjectionContract => {
    const { projectionContractId, projectionContractVersion } = reference;
    const projection = registries.projectionContractRegistry.contracts.find((contract) => contract.projectionContractId === projectionContractId
      && contract.projectionContractVersion === projectionContractVersion);
    if (projection === undefined) throw new Error(`the reviewed projection registry has no ${projectionContractId}`);
    return projection;
  };
  const behaviorRegistry = createUpstreamCapabilityAuthority(registries.behaviorContractRegistry);
  const serverProfiles = new Map(OPERATOR_PROTOCOLS.map((protocol) => {
    const profile = operatorProfile(protocol);
    const binding = bindings.find((candidate) => candidate.clientDialectId === protocol);
    const ceiling = binding === undefined ? [] : installedProjection(binding).behaviorCeiling;
    const nativeContracts = new Set(registries.reviewedAdapterRegistry.manifests.flatMap(({ operations }) => operations
      .filter((operation) => operation.operationId === profile.operationId && operation.providerDialectId === protocol)
      .flatMap(({ behaviorCeiling }) => behaviorCeiling.map(({ behaviorContractId }) => behaviorContractId))));
    const reasoning = customReasoningBindings(protocol, ceiling.filter(({ behaviorContractId }) => nativeContracts.has(behaviorContractId)), behaviorRegistry);
    return [protocol, { ...profile, behaviorBindings: [...profile.behaviorBindings, ...reasoning] }] as const;
  }));
  const plans = new Map(models.map((model) => [model, servingPlan(model, registries, serverProfiles, reviewed.deployments, installed.compiled.deployments, scope)]));
  const planOf = (model: M): ServingPlan => plans.get(model)!;
  const groups = new Map(models.map((model) => [model, new Map(clientProtocols(model).map((protocol) => {
    const binding = bindingOn(protocol);
    const base = installedProjection(binding);
    const plan = planOf(model);
    if (plan.hosted === undefined) return [protocol, { projection: base, behaviors: plan.behaviors }] as const;
    const registry = registries.behaviorContractRegistry;
    const behaviors = withinProjection(plan.behaviors, base.behaviorCeiling, registry);
    // A reviewed Chat projection variant can carry a Responses target's effort
    // where the default projection does not. Keep the default's other selections.
    if (bindsProviderHostedEffort(plan.behaviors) && !bindsProviderHostedEffort(behaviors)) {
      for (const variant of binding.projectionVariants ?? []) {
        const projection = installedProjection(variant);
        const effort = withinProjection(plan.behaviors, projection.behaviorCeiling, registry)
          .filter((candidate) => bindsProviderHostedEffort([candidate]));
        if (effort.length > 0) return [protocol, { projection, behaviors: [...behaviors, ...effort] }] as const;
      }
    }
    return [protocol, { projection: base, behaviors }] as const;
  }))]));
  if (groupHostedProviders) {
    // A ModelGroup uses one reviewed public projection per dialect. A provider
    // that needs the effort variant brings that projection to the other
    // candidates without adding to their selected behaviors or losses.
    const variantFor = new Map<string, ProjectionContract>();
    const keyOf = (model: M, protocol: OperatorClientDialect): string => `${protocol}\0${model.declaration.publicModelId}`;
    for (const [model, selections] of groups) {
      for (const [protocol, { projection }] of selections) {
        if (projection !== installedProjection(bindingOn(protocol))) variantFor.set(keyOf(model, protocol), projection);
      }
    }
    for (const [model, selections] of groups) {
      for (const [protocol, selection] of selections) {
        const projection = variantFor.get(keyOf(model, protocol));
        if (projection !== undefined && projection !== selection.projection) selections.set(protocol, { ...selection, projection });
      }
    }
  }
  const hostedManifests = [...new Map([...plans.values()].flatMap((plan) => plan.hosted === undefined ? []
    : [[`${plan.hosted.manifest.adapterId}@${plan.hosted.manifest.adapterVersion}`, plan.hosted.manifest] as const])).values()];
  const adapterRegistry = operatorAdapterRegistry(registries, serverProfiles, hostedManifests);
  const modelCounts = new Map<string, number>();
  for (const { declaration: { publicModelId } } of models) modelCounts.set(publicModelId, (modelCounts.get(publicModelId) ?? 0) + 1);
  const deployments = models.map((model): OperatorDeployment<M> => {
    const { publicModelId, provider } = model.declaration;
    const memberId = groupHostedProviders && (!options.preserveHostedSingletonIds || modelCounts.get(publicModelId)! > 1);
    const credential = model.declaration.credential;
    const hosted = planOf(model).hosted;
    const reviewedTarget = hosted?.template.deployment;
    const identity = scope === 'passthrough' && reviewedTarget !== undefined
      ? JSON.stringify([reviewedTarget.providerId, reviewedTarget.providerApiId, reviewedTarget.providerTenantId, reviewedTarget.providerApiOrigin, reviewedTarget.credentialResolverRef])
      : memberId ? provider : undefined;
    const slug = operatorModelSlug(publicModelId, identity);
    const groupId = `${OPERATOR_PROVIDER_API_PREFIX}${slug}`;
    return Object.freeze({
      model,
      deploymentId: `${OPERATOR_PROVIDER_API_PREFIX}${slug}`,
      groupId,
      groupIds: new Map(clientProtocols(model).map((protocol, index) => [protocol, index === 0 ? groupId : `${groupId}-${GROUP_SUFFIX[protocol]}`] as const)),
      providerId: planOf(model).providerId,
      recordedOrigin: hosted === undefined ? `https://operator-${slug}.invalid` : hosted.template.deployment.providerApiOrigin,
      credentialName: credential === undefined ? OPERATOR_NO_CREDENTIAL : 'custody' in credential ? credential.custody
        : 'provider' in credential ? `AA_OPERATOR_PROVIDER_${slug.toUpperCase()}` : 'pool' in credential ? `AA_OPERATOR_POOL_${slug.toUpperCase()}` : credential.environment,
      ...(hosted === undefined ? {} : { template: hosted.template }),
    });
  });
  const degradationsFor = (model: M): readonly CompiledDegradationDecision[] => (planOf(model).hosted?.degradations ?? []).filter((decision) => {
    const protocol = decision.clientDialectId as OperatorClientDialect;
    const selected = groups.get(model)!.get(protocol)?.projection;
    if (selected === undefined || selected.projectionContractId === bindingOn(protocol).projectionContractId) return true;
    return installedProjection(bindingOn(protocol)).fidelityCeiling.allowedDegradationIds.includes(decision.degradationId);
  });
  const degradations = new Map(models.map((model) => [model, degradationsFor(model)]));
  const byPublicId = new Map<string, OperatorDeployment<M>[]>();
  for (const deployment of deployments) {
    const id = deployment.model.declaration.publicModelId;
    const members = byPublicId.get(id) ?? [];
    members.push(deployment);
    byPublicId.set(id, members);
  }
  const isPooled = ({ model, template }: OperatorDeployment<M>): boolean => template === undefined
    ? options.pooledModels?.has(model.declaration.publicModelId) === true
    : options.pooledCredentials?.has(template.deployment.credentialResolverRef.reference) === true;
  const attempts = (deployment: OperatorDeployment<M>): number => isPooled(deployment) ? POOLED_ATTEMPT_LIMIT : 1;
  const strategyRegistry = installed.registries.modelGroupStrategy;
  const defaultOrder = strategyRegistry.strategies.find((entry) => entry.id === 'model-group.ordered.v1')!;
  const priceBlend = strategyRegistry.strategies.find((entry) => entry.id === 'model-group.cost.v1')!.facts.price!.priceBlend;
  const strategyId = 'operator-hosted-provider-order';
  const modelGroups: ModelGroup[] = [];
  for (const [publicModelId, members] of byPublicId) {
    if (members.length < 2 && scope === 'declared') continue;
    if (!groupHostedProviders || members.some((deployment) => deployment.template === undefined)
      || new Set(members.map((member) => member.providerId)).size !== members.length
      || members.some((member) => member.model.declaration.listed !== members[0]!.model.declaration.listed)) {
      throw new Error(`incompatible declarations for custom model ${publicModelId}`);
    }
    const priced = members.map((member) => {
      const price = member.model.declaration.price;
      return { member, blend: blendedTokenPrice(price !== undefined && 'free' in price ? { input: '0', output: '0' } : price, priceBlend) };
    });
    if (scope === 'declared') priced.sort((left, right) => {
      if (left.blend !== right.blend) {
        if (left.blend === undefined) return 1;
        if (right.blend === undefined) return -1;
        return left.blend < right.blend ? -1 : 1;
      }
      return left.member.providerId < right.member.providerId ? -1 : 1;
    });
    modelGroups.push({
      modelGroupId: `operator-model-group-${operatorModelSlug(publicModelId)}`, publicModelId, candidateCoverage: 'per-dialect',
      enabled: true, discovery: { listed: members[0]!.model.declaration.listed }, strategyRef: { operator: strategyId },
      maxRequestNativeAttempts: Math.min(defaultOrder.maximumNativeAttempts, scope === 'passthrough' || members.some(isPooled) ? POOLED_ATTEMPT_LIMIT : members.length),
      fallbackEligibleFailureClasses: defaultOrder.fallbackEligibleFailureClasses,
      models: priced.map(({ member }) => ({ modelId: member.deploymentId,
        deploymentGroups: [...member.groupIds].map(([clientDialectId, groupId]) => ({ clientDialectId, groupId })),
      })),
    });
  }
  const policies = new Map(deployments.flatMap(({ deploymentId, model }) => {
    const policy = hostedFidelityPolicy(`operator-hosted-${deploymentId.slice(OPERATOR_PROVIDER_API_PREFIX.length)}`, planOf(model).operationId, degradations.get(model)!);
    return policy === undefined ? [] : [[deploymentId, policy] as const];
  }));
  const policyOf = (deploymentId: string) => policies.get(deploymentId);
  const providers = [...new Set([OPERATOR_PROVIDER_ID, ...deployments.map(({ providerId }) => providerId)])];
  const outputDefaults = deployments.flatMap(({ deploymentId, model }) => model.messagesOutputDefault === undefined
    ? [] : [[deploymentId, model.messagesOutputDefault] as const]);
  const nativeOutputLimitExemptions = new Set(deployments.flatMap(({ deploymentId, model: { declaration } }) =>
    declaration.provider !== undefined && declaration.protocol === 'anthropic.messages' && declaration.messages === undefined ? [deploymentId] : []));
  const catalogue = sealArtifact('catalogue.v1', {
    schemaVersion: 'catalogue.v1' as const,
    revisionInputs: {
      kind: 'source-projection' as const,
      sourceSnapshotDigest: contentDigest('operator-models-source', {
        models: deployments.map(({ deploymentId }) => deploymentId),
        ...(reviewedAuthority === undefined ? {} : { reviewedConfiguration: reviewed.contentDigest }),
        ...(outputDefaults.length === 0 ? {} : { messagesOutputDefaults: Object.fromEntries(outputDefaults) }),
      }),
      selectorDigest: contentDigest('operator-models-selector', { revision: OPERATOR_AUTHORITY_REVISION }),
      generatorContractVersion: 'provider-catalogue-generator.v1' as const,
    },
    providers: providers.map((providerId) => ({ providerId, displayName: providerId === OPERATOR_PROVIDER_ID ? 'Operator' : providerId })),
    providerApis: deployments.map(({ deploymentId, recordedOrigin, model, providerId, template }) => ({
      providerApiId: deploymentId, providerId, displayName: template === undefined ? 'Operator native endpoint' : `${providerId} custom model`,
      origin: recordedOrigin, adapterManifestRef: { ...planOf(model).adapterManifestRef },
      ...(template?.operation.authProfile === undefined ? {} : { authProfiles: { [template.operation.authProfileId]: template.operation.authProfile } }),
      ...(template?.deployment.slots === undefined ? {} : { slots: template.deployment.slots }),
      ...(template?.deployment.nativeTransport === undefined ? {} : { nativeTransport: template.deployment.nativeTransport }),
    })),
    models: deployments.map(({ deploymentId }) => ({ modelId: deploymentId, displayName: deploymentId })),
    endpoints: deployments.map(({ deploymentId, model }) => ({
      endpointId: deploymentId, providerApiId: deploymentId, modelId: deploymentId, upstreamModelId: model.declaration.upstreamModelId,
      ...(planOf(model).native === undefined ? {} : { native: planOf(model).native }),
      ...(model.declaration.messages === undefined ? {} : { maxOutputTokens: model.declaration.messages.maxOutputTokens }),
      routes: [{ operationId: planOf(model).operationId, nativeOperationId: planOf(model).nativeOperationId, behaviorBindings: [...planOf(model).behaviors],
        degradationIds: [...degradationIdsOf(degradations.get(model)!)] }],
    })),
  });
  const tenantConfiguration = sealArtifact('tenant-configuration.v1', {
    schemaVersion: 'tenant-configuration.v1' as const,
    revisionInputs: { authorityRevision: OPERATOR_AUTHORITY_REVISION },
    tenantId: OPERATOR_TENANT_ID,
    providerTenants: deployments.map(({ deploymentId, credentialName, providerId, template }) => ({
      providerTenantId: deploymentId, providerId,
      credentialResolverRef: { kind: 'environment' as const, reference: credentialName }, enabledEndpointIds: [deploymentId],
      ...(template?.deployment.slotResolverRefs === undefined ? {} : { slotResolverRefs: template.deployment.slotResolverRefs }),
    })),
    fidelityPolicies: [{ policyVersion: 'fidelity-admission-policy.v1' as const, policyId: 'operator-strict', mode: 'strict' as const },
      ...deployments.flatMap(({ deploymentId }) => { const policy = policyOf(deploymentId); return policy === undefined ? [] : [policy]; })],
    deployments: deployments.map((deployment) => {
      const { deploymentId, model } = deployment;
      return {
        deploymentId, endpointId: deploymentId, providerTenantId: deploymentId, operationIds: [planOf(model).operationId], fidelityPolicyId: policyOf(deploymentId)?.policyId ?? 'operator-strict',
        continuationPolicies: [{ operationId: planOf(model).operationId, ...planOf(model).continuation }],
        behaviorSelections: [{ operationId: planOf(model).operationId, bindings: [...planOf(model).behaviors] }], limits: { maxNativeAttempts: attempts(deployment) }, enabled: true,
      };
    }),
    deploymentGroups: deployments.flatMap((deployment) => {
      const { deploymentId, groupIds, model } = deployment;
      const member = scope === 'passthrough' || byPublicId.get(model.declaration.publicModelId)!.length > 1;
      return [...groupIds].map(([protocol, groupId]) => {
        const { projection, behaviors } = groups.get(model)!.get(protocol)!;
        const { projectionContractId, projectionContractVersion, semanticOperationId } = projection;
        const target = planOf(model).operationId;
        return {
          groupId, clientDialectId: bindingOn(protocol).clientDialectId, publicModelId: model.declaration.publicModelId,
          projectionContractRef: { projectionContractId, projectionContractVersion },
          enabled: true, discovery: { listed: !member && model.declaration.listed }, ...(member ? { addressable: false as const } : {}), deploymentIds: [deploymentId],
          operationId: semanticOperationId, ...(semanticOperationId === target ? {} : { targetOperationId: target }),
          behaviorSelections: [...behaviors],
          routing: {
            routingStrategyRef: isPooled(deployment)
              ? { routingStrategyId: 'routing.ordered.v1', routingStrategyVersion: '2.0.0' }
              : { routingStrategyId: 'routing.single.v1', routingStrategyVersion: '1.0.0' },
            maxTotalNativeAttempts: attempts(deployment),
            withinGroupRetryableFailureClasses: isPooled(deployment) ? ['provider-unavailable' as const, 'rate-limited' as const] : [], fallbackRules: [],
          },
        };
      });
    }),
    ...(modelGroups.length === 0 ? {} : { modelGroups, modelGroupStrategies: { [strategyId]: {
      language: defaultOrder.language, strategy: defaultOrder.strategy, facts: defaultOrder.facts,
      maximumNativeAttempts: defaultOrder.maximumNativeAttempts, fallbackEligibleFailureClasses: defaultOrder.fallbackEligibleFailureClasses,
    } } }),
  });
  // Opting into host policy must not bypass the installed registry pin.
  createTrustedGatewayBehaviorRegistry(registries.behaviorContractRegistry);
  const hostedProfiles = [...new Map([...plans.values()].flatMap((plan) => plan.hosted === undefined ? [] : [[
    JSON.stringify([plan.hosted.profile.providerId, plan.hosted.profile.trustedImplementationId, plan.hosted.profile.adapterId, plan.hosted.profile.adapterVersion]),
    plan.hosted.profile,
  ] as const])).values()];
  const capabilityAuthority = createUpstreamCapabilityAuthority(registries.behaviorContractRegistry, { operatorProfiles: [...serverProfiles.values(), ...hostedProfiles], adapterRegistry });
  const compiled = compileProviderConfiguration({
    catalogue,
    tenantConfiguration,
    adapterRegistry,
    behaviorContractRegistry: registries.behaviorContractRegistry,
    projectionContractRegistry: registries.projectionContractRegistry,
    routingStrategyRegistry: registries.routingStrategyRegistry,
    ...(modelGroups.length === 0 ? {} : { modelGroupStrategyRegistry: strategyRegistry }),
  }, capabilityAuthority, undefined, nativeOutputLimitExemptions.size === 0 ? undefined : { nativeOutputLimitExemptions });
  return Object.freeze({ compiled, capabilityAuthority, adapterRegistry, deployments: new Map(deployments.map((deployment) => [deployment.deploymentId, deployment])) });
}
