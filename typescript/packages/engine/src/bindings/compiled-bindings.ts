import { UpstreamCapabilityError, upstreamCapabilityFailure } from '@tokedex/provider-configuration/upstream-capability-errors';
import { CompiledDeploymentSchema, ModelPathSegmentsSchema } from '@tokedex/provider-configuration/schemas';
import { isOpaqueGoogleToolContinuation, operatorOwnsParameters } from '@tokedex/provider-configuration/operator-capabilities';
import type {
  AdapterManifest,
  CompiledDeployment,
  CompiledOperationContract,
  CompiledProviderConfiguration,
  ParameterDomainDefinition,
  UpstreamCapabilityAuthority,
} from '@tokedex/provider-configuration';
import { sendsCustomToolAsStringFunction } from '@tokedex/provider-configuration/group-operations';
import type { ProviderClient, Route } from '@tokedex/core';
import { assertFinalProviderRequestUrl, nativeRequestUrl, type RequestAuthorizer } from '@tokedex/core/provider-utils';
import type { CompiledRequestGuard } from '@tokedex/codecs/internal/compiled-request-guard';
import { compiledCustomToolsAsStringFunctions, withStringFunctionTools } from '@tokedex/codecs/internal/compiled-request-guard';
import { assertDeploymentNative } from './messages-wire.js';
import { assertClassifiedChatControlBindings } from '@tokedex/provider-configuration/behavior-coverage';
import { CHAT_CONTROL_REQUIREMENTS } from '../contracts/request-behavior.js';
import { assertTenantEndpointTemplate, assertTenantSlotReferences, resolveTenantEndpoint, type SlotReference, type TenantEndpoint } from '@tokedex/provider-configuration/tenant-slots';
import { CompiledBindingError } from './binding-error.js';
import type { CompiledServingKey } from '../contracts/receipts.js';

// Catalogue bytes select an installed implementation by opaque ID. They never
// load code, name an SDK, or carry executable transforms. Concrete factories
// belong to gateway composition roots and are deliberately absent from this
// engine-only module.
export interface TrustedAdapterImplementation {
  readonly implementationId: string;
  readonly providerId: string;
  readonly manifests: readonly AdapterManifest[];
  assertBinding(identity: CompiledBindingIdentity): void;
  resolveRequestGuard(operation: CompiledOperationContract, capabilityIds: readonly string[]): CompiledRequestGuard;
  resolveChatControlApplicability(operation: CompiledOperationContract): boolean;
  /** Native Chat carries a caller-scoped prompt cache key. */
  readonly supportsScopedChatCaching?: true;
  /** Whether this adapter supplies an output limit when the request omits it. */
  readonly declaredProviderModel?: true;
  hasOutputTokenDefault?(deploymentId: string): boolean;
  /**
   * Code-owned implementation factory. The resolver is intentionally lazy so
   * a failed binding never reads a credential, and an admitted native request
   * is the first point at which a direct adapter may do so.
   */
  createProvider(input: CompiledProviderFactoryInput): ProviderClient;
}

export interface CompiledProviderFactoryInput {
  readonly requestGuard: CompiledRequestGuard;
  readonly capabilityIds: readonly string[];
  readonly deployment: CompiledDeployment;
  /**
   * The one operation selected by the sealed Engine route. Implementations
   * must not infer an operation from the remaining deployment inventory.
   */
  readonly operation: CompiledOperationContract;
  /**
   * Reviewed domains referenced by `operation.effectiveBehaviorBindings`.
   * They are copied at binding compilation so neither callers nor factories
   * can substitute configuration bytes after admission.
   */
  readonly parameterDomains: readonly ParameterDomainDefinition[];
  readonly endpoint: () => TenantEndpoint;
  readonly authorize: RequestAuthorizer;
  readonly fetchImpl?: typeof fetch;
  readonly keepRaw?: boolean;
  /** The host's guarded document URL fetch. */
  readonly documentFetch?: typeof fetch;
}

export interface TrustedAdapterRegistry {
  /** Digest of the installed reviewed manifest snapshot. */
  readonly adapterRegistryContentDigest: string;
  get(implementationId: string): TrustedAdapterImplementation | undefined;
}
export interface TrustedBindingBehaviorRegistry extends UpstreamCapabilityAuthority {}

/** Schema-owned validation is injected by a trusted composition root. */
export interface CompiledConfigurationValidator {
  validate(input: unknown, authority: UpstreamCapabilityAuthority): CompiledProviderConfiguration;
}

export interface CompiledBindingIdentity {
  readonly tenantId: string;
  readonly deployment: CompiledDeployment;
}

/** How a credential slot orders its keys for a request. */
export type CompiledKeyStrategy = 'fill-first' | 'rotate';

interface CompiledCredentialCandidateIdentity {
  /**
   * Stable and non-secret, and the same for one key on every deployment of
   * its slot: the engine compares ids across them. It never sees the key's
   * value or where it is stored.
   */
  readonly candidateId: string;
  /** Advances when the key's value is replaced or the key is enabled again. */
  readonly healthGeneration: number;
  /** Non-secret version of credentials whose rotation has no manifest generation. */
  readonly credentialVersion?: string;
  /** A key that names the request's workspace, one open to every workspace, or the environment credential. */
  readonly origin: 'workspace' | 'global' | 'environment';
}

/** One key a request may use for a deployment. Only an enabled key can sign. */
export type CompiledCredentialCandidate =
  | (CompiledCredentialCandidateIdentity & {
    readonly enabled: true;
    /** Lazy, as `resolve` is: listing a candidate never reads its credential. */
    authorizer(operation: CompiledOperationContract): RequestAuthorizer;
  })
  | (CompiledCredentialCandidateIdentity & { readonly enabled: false });

export interface CompiledCredentialCandidates {
  readonly strategy: CompiledKeyStrategy;
  /** The slot holds more than one key in any state, whatever this request's candidates are. */
  readonly pooled: boolean;
  /** This request's keys in pool order, a workspace's own before any other, enabled or not. */
  readonly candidates: readonly CompiledCredentialCandidate[];
}

export interface CompiledAuthenticationResolver {
  /** The optional observer receives provenance only after a credential successfully authorizes the request. */
  resolve(identity: CompiledBindingIdentity, operation: CompiledOperationContract, onCredentialSigned?: (origin: CompiledServingKey['origin']) => void): RequestAuthorizer;
  isReady(identity: CompiledBindingIdentity): boolean;
  /** Whether continued turns stay on their original credential. `require-lease` also refuses tool results without an owned lease. */
  credentialAffinity?(identity: CompiledBindingIdentity): boolean | 'require-lease';
  /**
   * The keys a request in `credentialScope` may use for a deployment. A host
   * that supplies it answers every request through it: `resolve` then signs
   * nothing and `isReady` answers only inventory, which has no request. The
   * engine passes the scope through unread. A lease or receipt may continue
   * on a pooled deployment when it carries an admitted credential pin.
   * Named fallback and Batch still require an unpooled deployment.
   */
  candidates?(identity: CompiledBindingIdentity, credentialScope: string | undefined): CompiledCredentialCandidates;
}

export interface CompiledSlotResolver {
  resolve(identity: CompiledBindingIdentity, reference: SlotReference): string | undefined;
}

// A deployment without tenant slots has one endpoint whatever the resolver,
// yet readiness and discovery resolve it again for every Group it serves. So
// a deeply frozen one is checked once and its endpoint remembered. A slotted
// deployment reads its slot values on every call, a mutable one is checked
// every time, and a refused endpoint is never remembered.
const LITERAL_ENDPOINTS = new WeakMap<CompiledDeployment, TenantEndpoint>();

function deeplyFrozen(value: unknown): boolean {
  return value === null || typeof value !== 'object'
    || (Object.isFrozen(value) && Object.values(value).every(deeplyFrozen));
}

/** Readiness and route creation validate the entire effective endpoint without reading credentials. */
export function resolveCompiledEndpoint(identity: CompiledBindingIdentity, resolver?: CompiledSlotResolver): TenantEndpoint {
  const deployment = identity.deployment;
  const remembered = LITERAL_ENDPOINTS.get(deployment);
  if (remembered !== undefined) return remembered;
  const endpoint = checkCompiledEndpoint(identity, resolver);
  if (deployment.slots === undefined && deeplyFrozen(deployment)) LITERAL_ENDPOINTS.set(deployment, endpoint);
  return endpoint;
}

function checkCompiledEndpoint(identity: CompiledBindingIdentity, resolver?: CompiledSlotResolver): TenantEndpoint {
  const deployment = identity.deployment;
  const endpoint = resolveTenantEndpoint(deployment.providerApiOrigin, deployment.slots, deployment.slotResolverRefs,
    (reference) => resolver?.resolve(identity, reference));
  const transport = deployment.nativeTransport;
  if (transport !== undefined) {
    const segments = deployment.modelPathSegments ?? [deployment.wireModelId ?? deployment.upstreamModelId];
    if ([transport.requestPath, transport.streamPath].some((path) => path?.includes('{model}'))
      && !ModelPathSegmentsSchema.safeParse(segments).success) throw new CompiledBindingError('effective native model path is invalid');
    for (const streaming of [false, true]) {
      assertFinalProviderRequestUrl(nativeRequestUrl(endpoint.origin, transport, segments, streaming), endpoint.origin);
    }
  }
  return endpoint;
}

interface ApprovedBindingRecord {
  readonly tenantId: string;
  readonly deployment: CompiledDeployment;
  readonly implementation: TrustedAdapterImplementation;
  readonly operations: ReadonlyMap<string, ApprovedOperationRecord>;
  readonly providerHosted?: true;
  readonly declaredProviderModel?: true;
  readonly hasOutputTokenDefault?: true;
}

interface ApprovedOperationRecord {
  readonly requestGuard: CompiledRequestGuard;
  readonly chatControlsApplicable: boolean;
  readonly customToolsAsStringFunctions: boolean;
  readonly capabilityIds: readonly string[];
  readonly operation: CompiledOperationContract;
  readonly parameterDomains: readonly ParameterDomainDefinition[];
}

const APPROVED_BINDINGS = new WeakMap<CompiledAdapterBinding, ApprovedBindingRecord>();

function captureMethod<Args extends unknown[], Result>(
  receiver: object,
  method: ((...args: Args) => Result) | undefined,
  name: string,
): (...args: Args) => Result {
  if (typeof method !== 'function') throw new CompiledBindingError(`${name} must be a callable trusted composition method`);
  return Object.freeze((...args: Args) => Reflect.apply(method, receiver, args));
}

function deepFreeze<Value>(value: Value): Value {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function immutableRecord(
  tenantId: string,
  deployment: CompiledDeployment,
  implementation: TrustedAdapterImplementation,
  resolvedDomains: ReadonlyMap<string, readonly ParameterDomainDefinition[]>,
  behaviors: TrustedBindingBehaviorRegistry,
  providerHosted: boolean,
): ApprovedBindingRecord {
  const frozenDeployment = deepFreeze(structuredClone(deployment));
  const frozenImplementation = snapshotImplementation(implementation);
  const operations = new Map<string, ApprovedOperationRecord>();
  for (const operation of frozenDeployment.operations) {
    const domains = resolvedDomains.get(operation.operationId);
    if (domains === undefined) {
      throw new CompiledBindingError(`Deployment ${deployment.deploymentId} operation ${operation.operationId} has no captured parameter domains`);
    }
    const capabilityIds = Object.freeze([...new Set(operation.effectiveBehaviorBindings.map((binding) => {
      const definition = behaviors.getBehaviorContract(binding.behaviorContractId);
      if (definition === undefined) throw new CompiledBindingError('approved operation has an unknown behavior contract');
      return definition.capabilityId;
    }))]);
    const requestGuard = frozenImplementation.resolveRequestGuard(operation, capabilityIds);
    if (typeof requestGuard !== 'function') throw new CompiledBindingError(`Operation ${operation.operationId} has no callable trusted request guard`);
    const chatControlsApplicable = frozenImplementation.resolveChatControlApplicability(operation);
    if (typeof chatControlsApplicable !== 'boolean') throw new CompiledBindingError('Unknown execution applicability');
    operations.set(operation.operationId, Object.freeze({
      requestGuard,
      chatControlsApplicable,
      customToolsAsStringFunctions: compiledCustomToolsAsStringFunctions(requestGuard),
      capabilityIds,
      operation,
      parameterDomains: deepFreeze(structuredClone(domains)),
    }));
  }
  return Object.freeze({ tenantId, deployment: frozenDeployment, implementation: frozenImplementation, operations,
    ...(implementation.declaredProviderModel ? { declaredProviderModel: true as const } : {}),
    ...(implementation.hasOutputTokenDefault?.(deployment.deploymentId) === true ? { hasOutputTokenDefault: true as const } : {}),
    ...(providerHosted ? { providerHosted: true as const } : {}) });
}

function snapshotImplementation(implementation: TrustedAdapterImplementation): TrustedAdapterImplementation {
  return Object.freeze({
    implementationId: implementation.implementationId,
    providerId: implementation.providerId,
    manifests: deepFreeze(structuredClone(implementation.manifests)),
    ...(implementation.supportsScopedChatCaching === true ? { supportsScopedChatCaching: true as const } : {}),
    assertBinding: captureMethod(implementation, implementation.assertBinding, 'trusted adapter implementation.assertBinding'),
    resolveRequestGuard: captureMethod(implementation, implementation.resolveRequestGuard, 'trusted adapter implementation.resolveRequestGuard'),
    resolveChatControlApplicability: captureMethod(implementation, implementation.resolveChatControlApplicability, 'trusted adapter implementation.resolveChatControlApplicability'),
    createProvider: captureMethod(implementation, implementation.createProvider, 'trusted adapter implementation.createProvider'),
  });
}

// Construction is private to this module and every use is checked against the
// private WeakSet. A structural object from a config/API caller therefore
// cannot bypass compilation before a factory receives its credential resolver.
export class CompiledAdapterBinding {
  readonly deployment: CompiledDeployment;
  readonly implementation: TrustedAdapterImplementation;
  readonly tenantId: string;

  constructor(tenantId: string, deployment: CompiledDeployment, implementation: TrustedAdapterImplementation) {
    this.tenantId = tenantId;
    this.deployment = deployment;
    this.implementation = implementation;
  }

}

function approvedBinding(
  tenantId: string,
  deployment: CompiledDeployment,
  implementation: TrustedAdapterImplementation,
  resolvedDomains: ReadonlyMap<string, readonly ParameterDomainDefinition[]>,
  behaviors: TrustedBindingBehaviorRegistry,
  providerHosted: boolean,
): CompiledAdapterBinding {
  const record = immutableRecord(tenantId, deployment, implementation, resolvedDomains, behaviors, providerHosted);
  const binding = new CompiledAdapterBinding(record.tenantId, record.deployment, record.implementation);
  APPROVED_BINDINGS.set(binding, record);
  return binding;
}

export interface CompiledRouteOptions {
  /** The reviewed semantic operation selected by the public Group or gateway. */
  readonly operationId: string;
  readonly authentication: CompiledAuthenticationResolver;
  readonly onCredentialSigned?: Parameters<CompiledAuthenticationResolver['resolve']>[2];
  readonly slotResolver?: CompiledSlotResolver;
  readonly fetchImpl?: typeof fetch;
  readonly keepRaw?: boolean;
  readonly documentFetch?: typeof fetch;
}

/** The same sealed operation guard used by route construction, including fallback targets. */
export function approvedCompiledRequestGuard(binding: CompiledAdapterBinding, operationId: string): CompiledRequestGuard {
  const selected = APPROVED_BINDINGS.get(binding)?.operations.get(operationId);
  if (selected === undefined) throw new CompiledBindingError('request guard requires an approved binding operation');
  return selected.requestGuard;
}

/** The frozen selected capability authority shared with the guard and provider factory. */
export function approvedCompiledCapabilityIds(binding: CompiledAdapterBinding, operationId: string): readonly string[] {
  const selected = APPROVED_BINDINGS.get(binding)?.operations.get(operationId);
  if (selected === undefined) throw new CompiledBindingError('capabilities require an approved binding operation');
  return selected.capabilityIds;
}

export function approvedProviderHosted(binding: CompiledAdapterBinding): boolean {
  return APPROVED_BINDINGS.get(binding)?.providerHosted === true;
}

export function declaredProviderModel(binding: CompiledAdapterBinding): boolean {
  return APPROVED_BINDINGS.get(binding)?.declaredProviderModel === true;
}

export function approvedHasOutputTokenDefault(binding: CompiledAdapterBinding): boolean {
  return APPROVED_BINDINGS.get(binding)?.hasOutputTokenDefault === true;
}

/** Applicability comes from the captured installed execution tuple, never selected facts. */
export function approvedCompiledChatControls(binding: CompiledAdapterBinding, operationId: string): boolean {
  const selected = APPROVED_BINDINGS.get(binding)?.operations.get(operationId);
  if (selected === undefined) throw new CompiledBindingError('Chat controls require an approved binding operation');
  return selected.chatControlsApplicable;
}

/** The xAI codec handles its own custom projection, including provider-owned tool events. */
function projectsStringFunction({ operation, capabilityIds }: ApprovedOperationRecord): boolean {
  if (!capabilityIds.includes('tools.custom-roundtrip') || !capabilityIds.includes('tools.function-roundtrip')) return false;
  if (operation.continuationDomainId === 'xai.responses.conversation') return false;
  const translated = operation.providerDialectId === 'cohere.chat' || operation.providerDialectId === 'bedrock.converse'
    || operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.openai.responses.translated.custom-roundtrip.v1');
  return translated && operation.fidelityAdmission.degradationDecisions.some((decision) =>
    decision.degradationId === 'custom-tool-as-string-function' && decision.clientDialectId === 'openai.responses'
    && decision.when.semanticFeatureId === 'operational.custom-tool' && decision.when.canonicalPath === '$.tools');
}

export function approvedCompiledCustomToolLowering(binding: CompiledAdapterBinding, operationId: string): boolean {
  const selected = APPROVED_BINDINGS.get(binding)?.operations.get(operationId);
  if (selected === undefined) throw new CompiledBindingError('custom representation requires an approved binding operation');
  return selected.customToolsAsStringFunctions || sendsCustomToolAsStringFunction(selected.operation) || projectsStringFunction(selected);
}

/**
 * Whether this member refuses a custom tool whose format is a grammar. It
 * sends custom tools to an API that has only functions, through a codec that
 * can't describe a grammar to the model. Other members that lower custom tools
 * describe the grammar under best effort.
 */
export function approvedCompiledCustomGrammarRefused(binding: CompiledAdapterBinding, operationId: string): boolean {
  const selected = APPROVED_BINDINGS.get(binding)?.operations.get(operationId);
  if (selected === undefined) throw new CompiledBindingError('custom grammar admission requires an approved binding operation');
  return projectsStringFunction(selected);
}

/** Exact installed wire tuple; behavior narrowing never installs another grammar. */
export function assertInstalledOperationTuple(manifests: readonly AdapterManifest[], operation: CompiledOperationContract): void {
  if (!manifests.some((manifest) => manifest.operations.some((candidate) =>
    candidate.operationId === operation.operationId
    && candidate.providerDialectId === operation.providerDialectId
    && candidate.nativeOperationIds.includes(operation.nativeOperationId)
    && candidate.requestContractId === operation.requestContractId
    && candidate.responseContractId === operation.responseContractId
    && candidate.streamContractId === operation.streamContractId
    && candidate.replayContractId === operation.replayContractId
  ))) throw new CompiledBindingError('request guard selects an uninstalled operation tuple');
}

const CREDENTIAL_REFERENCE = /^[A-Z][A-Z0-9_]*$/;

function same(value: unknown, other: unknown): boolean { return JSON.stringify(value) === JSON.stringify(other); }
function domainSubset(narrower: ParameterDomainDefinition, broader: ParameterDomainDefinition): boolean {
  if (narrower.parameterId !== broader.parameterId) return false;
  if (narrower.domain.kind === 'enum' && broader.domain.kind === 'enum') {
    const broaderValues = broader.domain.values;
    return narrower.domain.values.every((v) => broaderValues.some((b) => same(v, b)));
  }
  return narrower.domain.kind === 'integer-range' && broader.domain.kind === 'integer-range'
    && narrower.domain.minimum >= broader.domain.minimum && narrower.domain.maximum <= broader.domain.maximum
    && (narrower.domain.minimum - broader.domain.minimum) % broader.domain.step === 0 && narrower.domain.step % broader.domain.step === 0;
}
/** Check ownership independently of the injected schema validator and the adapter ceiling. */
function assertEndpointOwnership(deployment: CompiledDeployment, trusted: TrustedBindingBehaviorRegistry, manifest: AdapterManifest): boolean {
  const fail = (field: string): never => { throw new UpstreamCapabilityError(deployment, field); };
  const profile = trusted.operatorProfiles?.find((candidate) => deployment.providerId === candidate.providerId && deployment.trustedImplementationId === candidate.trustedImplementationId
    && deployment.adapterManifestRef.adapterId === candidate.adapterId && deployment.adapterManifestRef.adapterVersion === candidate.adapterVersion);
  const operator = profile !== undefined;
  if (operator && (deployment.providerApiId !== deployment.deploymentId || !deployment.providerApiId.startsWith(profile.providerApiPrefix))) fail('operator ProviderApi');
  const declared = operator ? undefined : trusted.getUpstreamCapability(deployment.providerApiId, deployment.upstreamModelId);
  if (!operator && declared === undefined) fail('capability declaration (contracts, domains and native)');
  if (!operator && !same(deployment.adapterManifestRef, declared!.adapterManifestRef)) fail('adapterManifestRef');
  if (!operator && deployment.modelId !== declared!.modelId) fail('modelId');
  if (!operator && deployment.endpointId !== declared!.endpointId) fail('endpointId');
  if (!same(deployment.native ?? null, operator ? profile.native ?? null : declared!.native)) fail('native');
  for (const operation of deployment.operations) {
    const route = operator ? { operationId: profile.operationId, nativeOperationId: profile.nativeOperationId, behaviorBindings: profile.behaviorBindings }
      : declared!.routes.find((candidate) => candidate.operationId === operation.operationId);
    if (route === undefined || route.operationId !== operation.operationId || route.nativeOperationId !== operation.nativeOperationId) fail(`operation ${operation.operationId}/${operation.nativeOperationId}`);
    for (const decision of operation.reviewedDegradationApprovals ?? []) {
      const approved = operator ? profile.degradationIds?.includes(decision.degradationId) === true
        : declared!.routes.some((candidate) => candidate.operationId === operation.operationId && candidate.degradationIds.includes(decision.degradationId));
      if (!approved) fail(`degradation ${decision.degradationId}`);
    }
    for (const binding of operation.effectiveBehaviorBindings) {
      const owned = route!.behaviorBindings.find((candidate) => candidate.behaviorContractId === binding.behaviorContractId);
      if (owned === undefined) fail(`contract ${binding.behaviorContractId}`);
      const opaqueToolProof = operator && operation.nativeOperationId === 'google.generate-content.create'
        && isOpaqueGoogleToolContinuation(binding) && isOpaqueGoogleToolContinuation(owned!);
      const operatorReasoning = operator && binding.parameterBindings.length !== 0 && !opaqueToolProof
        && operatorOwnsParameters(profile, operation, binding, trusted, manifest);
      if (operator && !opaqueToolProof && !operatorReasoning && binding.parameterBindings.length !== 0) fail(`contract ${binding.behaviorContractId} parameter domains`);
      for (const parameter of binding.parameterBindings) {
        const domain = trusted.getParameterDomain(parameter.parameterDomainId);
        const bound = owned!.parameterBindings.find((candidate) => candidate.parameterId === parameter.parameterId);
        const ceiling = bound === undefined ? undefined : trusted.getParameterDomain(bound.parameterDomainId);
        if (domain === undefined || ceiling === undefined || domain.parameterId !== parameter.parameterId) fail(`contract ${binding.behaviorContractId} domain ${parameter.parameterDomainId}`);
        const scope = domain!.bindingScope;
        if (!operatorReasoning && (scope.kind === 'ceiling-only' || (scope.kind === 'upstreams' && !opaqueToolProof
          && !scope.upstreams.some((owner) => owner.providerApiId === deployment.providerApiId && owner.upstreamModelId === deployment.upstreamModelId)))) fail(`domain ${parameter.parameterDomainId} binding scope`);
        if (!domainSubset(domain!, ceiling!)) fail(`contract ${binding.behaviorContractId} domain ${parameter.parameterDomainId} bound`);
      }
    }
  }
  return profile?.providerHosted === true;
}

function bindingWithinCeiling(
  left: readonly { readonly behaviorContractId: string; readonly parameterBindings: readonly unknown[] }[],
  right: readonly { readonly behaviorContractId: string; readonly parameterBindings: readonly unknown[] }[],
  compiled: CompiledProviderConfiguration, trusted: TrustedBindingBehaviorRegistry,
): boolean {
  const embeddedDomains = new Map(compiled.parameterDomainDefinitions.map((d) => [d.parameterDomainId, d]));
  const embeddedContracts = new Map(compiled.behaviorContractDefinitions.map((d) => [d.behaviorContractId, d]));
  return left.every((binding) => right.some((ceiling) => {
    if (ceiling.behaviorContractId !== binding.behaviorContractId) return false;
    const contract = trusted.getBehaviorContract(binding.behaviorContractId);
    if (contract === undefined || !same(embeddedContracts.get(binding.behaviorContractId), contract)) return false;
    const selected = binding.parameterBindings as readonly { parameterId: string; parameterDomainId: string }[];
    const allowed = ceiling.parameterBindings as readonly { parameterId: string; parameterDomainId: string }[];
    if (contract.parameterRequirements.some((p) => p.required && !selected.some((s) => s.parameterId === p.parameterId))) return false;
    return selected.every((parameter) => {
      const ceilingParameter = allowed.find((p) => p.parameterId === parameter.parameterId);
      const narrow = embeddedDomains.get(parameter.parameterDomainId);
      const trustedNarrow = trusted.getParameterDomain(parameter.parameterDomainId);
      const broad = ceilingParameter === undefined ? undefined : trusted.getParameterDomain(ceilingParameter.parameterDomainId);
      return narrow !== undefined && trustedNarrow !== undefined && same(narrow, trustedNarrow) && broad !== undefined && domainSubset(trustedNarrow, broad);
    });
  }));
}

function resolvedOperationDomains(
  deployment: CompiledDeployment,
  compiled: CompiledProviderConfiguration,
  trusted: TrustedBindingBehaviorRegistry,
): ReadonlyMap<string, readonly ParameterDomainDefinition[]> {
  const embeddedDomains = new Map(compiled.parameterDomainDefinitions.map((domain) => [domain.parameterDomainId, domain]));
  const operations = new Map<string, readonly ParameterDomainDefinition[]>();
  for (const operation of deployment.operations) {
    const domains = operation.effectiveBehaviorBindings.flatMap((binding) => binding.parameterBindings.map((parameter) => {
      const embedded = embeddedDomains.get(parameter.parameterDomainId);
      const reviewed = trusted.getParameterDomain(parameter.parameterDomainId);
      if (
        embedded === undefined
        || reviewed === undefined
        || !same(embedded, reviewed)
        || embedded.parameterId !== parameter.parameterId
      ) {
        throw new CompiledBindingError(`Deployment ${deployment.deploymentId} operation ${operation.operationId} has an unreviewed behavior parameter domain`);
      }
      return reviewed;
    }));
    operations.set(operation.operationId, domains);
  }
  return operations;
}

function sameDegradation(
  left: { readonly degradationId: string; readonly operationId: string; readonly when: unknown; readonly action: string; readonly semanticClass: string; readonly resultContract: unknown },
  right: { readonly degradationId: string; readonly operationId: string; readonly when: unknown; readonly action: string; readonly semanticClass: string; readonly resultContract: unknown },
): boolean {
  return left.degradationId === right.degradationId
    && left.operationId === right.operationId
    && left.action === right.action
    && left.semanticClass === right.semanticClass
    && JSON.stringify(left.when) === JSON.stringify(right.when)
    && JSON.stringify(left.resultContract) === JSON.stringify(right.resultContract);
}

function validateDeployment(tenantId: string, deployment: CompiledDeployment, registry: TrustedAdapterRegistry, compiled: CompiledProviderConfiguration, behaviors: TrustedBindingBehaviorRegistry): CompiledAdapterBinding {
  assertTenantEndpointTemplate(deployment.providerApiOrigin, deployment.slots);
  assertTenantSlotReferences(deployment.slots, deployment.slotResolverRefs);
  if (!CompiledDeploymentSchema.shape.limits.shape.maxNativeAttempts.safeParse(deployment.limits.maxNativeAttempts).success) {
    throw new CompiledBindingError(`Deployment ${deployment.deploymentId} has an invalid native-attempt limit`);
  }
  if (deployment.credentialResolverRef.kind !== 'environment' || !CREDENTIAL_REFERENCE.test(deployment.credentialResolverRef.reference)) {
    throw new CompiledBindingError(`Deployment ${deployment.deploymentId} has an invalid credential reference`);
  }

  const implementation = registry.get(deployment.trustedImplementationId);
  if (implementation === undefined) {
    throw new CompiledBindingError(`Deployment ${deployment.deploymentId} selects an unknown trusted implementation`);
  }
  const manifest = implementation.manifests.find((candidate) => (
    candidate.adapterId === deployment.adapterManifestRef.adapterId
    && candidate.adapterVersion === deployment.adapterManifestRef.adapterVersion
  ));
  if (
    implementation.implementationId !== deployment.trustedImplementationId
    || manifest === undefined
    || manifest.trustedImplementationId !== deployment.trustedImplementationId
  ) {
    throw new CompiledBindingError(`Deployment ${deployment.deploymentId} manifest does not match its installed implementation`);
  }
  assertDeploymentNative(deployment, manifest.adapterId);
  if (implementation.providerId !== deployment.providerId) {
    throw new CompiledBindingError(`Deployment ${deployment.deploymentId} crosses Provider and trusted implementation`);
  }
  try {
    implementation.assertBinding({ tenantId, deployment: structuredClone(deployment) });
  } catch (error) {
    throw new CompiledBindingError(`Deployment ${deployment.deploymentId} does not match its trusted ProviderAPI, origin, tenant, or credential binding`, { cause: error });
  }

  for (const operation of deployment.operations) {
    assertClassifiedChatControlBindings(operation.effectiveBehaviorBindings, behaviors, 'serving-singleton', operation.operationId);
    for (const control of CHAT_CONTROL_REQUIREMENTS) {
      const selected = operation.effectiveBehaviorBindings.find((binding) => behaviors.getBehaviorContract(binding.behaviorContractId)?.capabilityId === control.capabilityId);
      const domain = selected === undefined ? undefined : behaviors.getParameterDomain(selected.parameterBindings[0]!.parameterDomainId)?.domain;
      if (domain?.kind === 'enum' && domain.values.includes('EXACT') && operation.reviewedDegradationApprovals?.some((decision) => decision.when.semanticFeatureId === control.semanticFeatureId)) {
        throw new CompiledBindingError('Exact Chat control contradicts its retained loss approval');
      }
    }
    const trusted = manifest.operations.find((candidate) => candidate.operationId === operation.operationId);
    if (
      trusted === undefined
      || trusted.providerDialectId !== operation.providerDialectId
      || !trusted.nativeOperationIds.includes(operation.nativeOperationId)
      || trusted.authProfileId !== operation.authProfileId
      || trusted.requestContractId !== operation.requestContractId
      || trusted.responseContractId !== operation.responseContractId
      || trusted.streamContractId !== operation.streamContractId
      || trusted.replayContractId !== operation.replayContractId
      || trusted.replayRetentionMs !== operation.replayRetentionMs
      || trusted.errorContractId !== operation.errorContractId
      || !trusted.continuationDomainIds.includes(operation.continuationDomainId)
      || !trusted.continuationPolicyIds.includes(operation.continuationPolicyId)
      || !bindingWithinCeiling(operation.effectiveBehaviorBindings, trusted.behaviorCeiling, compiled, behaviors)
      || operation.reviewedDegradationApprovals?.length === 0
      || !operation.fidelityAdmission.requestModes.includes(operation.fidelityAdmission.defaultMode)
      || (!operation.fidelityAdmission.requestModes.includes('best_effort') && operation.fidelityAdmission.degradationDecisions.length !== 0)
      || operation.fidelityAdmission.degradationDecisions.some((decision) =>
        !operation.reviewedDegradationApprovals?.some((candidate) => sameDegradation(candidate, decision)
          && candidate.clientDialectId === decision.clientDialectId && candidate.reportCarrierId === decision.reportCarrierId),
      )
      || (operation.reviewedDegradationApprovals ?? []).some((decision, index, decisions) =>
        !trusted.degradationRules.some((rule) => sameDegradation(decision, rule))
        || !trusted.reportCarriers.some((carrier) => carrier.clientDialectId === decision.clientDialectId
          && carrier.reportCarrierId === decision.reportCarrierId && carrier.contractVersion === 'degradation-report.v1')
        || decisions.slice(0, index).some((candidate) => candidate.degradationId === decision.degradationId
          && candidate.clientDialectId === decision.clientDialectId)
        || (index > 0 && `${decisions[index - 1]!.degradationId}\0${decisions[index - 1]!.clientDialectId}\0${decisions[index - 1]!.reportCarrierId}`
          >= `${decision.degradationId}\0${decision.clientDialectId}\0${decision.reportCarrierId}`),
      )
    ) {
      throw new CompiledBindingError(`Deployment ${deployment.deploymentId} operation ${operation.operationId} does not match its installed contract`);
    }
  }
  const providerHosted = assertEndpointOwnership(deployment, behaviors, manifest);
  return approvedBinding(tenantId, deployment, implementation, resolvedOperationDomains(deployment, compiled, behaviors), behaviors, providerHosted);
}

/**
 * Validate digest-bound compiler output against installed trusted manifests.
 * It performs no credential lookup and invokes no provider factory.
 */
export function compileCatalogueAdapterBindings(
  input: unknown,
  registry: TrustedAdapterRegistry,
  validator: CompiledConfigurationValidator,
  behaviors: TrustedBindingBehaviorRegistry,
): readonly CompiledAdapterBinding[] {
  let compiled: CompiledProviderConfiguration;
  try {
    compiled = validator.validate(input, behaviors);
  } catch (error) {
    throw new CompiledBindingError(`compiled provider configuration is invalid${upstreamCapabilityFailure(error) === undefined ? '' : ': ' + upstreamCapabilityFailure(error)!.message}`, { cause: error });
  }
  return compileValidatedCatalogueAdapterBindings(compiled, registry, behaviors);
}

/** Internal admission of an already validated snapshot; public callers validate above. */
export function compileValidatedCatalogueAdapterBindings(
  compiled: CompiledProviderConfiguration,
  registry: TrustedAdapterRegistry,
  behaviors: TrustedBindingBehaviorRegistry,
): readonly CompiledAdapterBinding[] {
  if (compiled.revisionInputs.adapterRegistryDigest !== registry.adapterRegistryContentDigest) {
    throw new CompiledBindingError('compiled adapter-registry digest does not match installed trusted manifests');
  }
  if (compiled.revisionInputs.behaviorContractRegistry.contentDigest !== behaviors.behaviorRegistryContentDigest) throw new CompiledBindingError('compiled behavior registry digest does not match installed trusted behavior registry');
  return compiled.deployments
    .map((deployment) => validateDeployment(compiled.tenantId, deployment, registry, compiled, behaviors))
    .sort((left, right) => left.deployment.deploymentId.localeCompare(right.deployment.deploymentId));
}

/** Data captured by ordinary binding admission, with executable guards represented by installed code. */
export interface PrecomputedBinding {
  readonly deploymentId: string;
  readonly operations: readonly {
    readonly operationId: string;
    readonly parameterDomainIds: readonly string[];
    readonly capabilityIds: readonly string[];
    readonly chatControlsApplicable: boolean;
    readonly customToolsAsStringFunctions: boolean;
  }[];
}

export function precomputedBinding(binding: CompiledAdapterBinding): PrecomputedBinding {
  const record = APPROVED_BINDINGS.get(binding);
  if (record === undefined) throw new CompiledBindingError('cannot serialize an unadmitted binding');
  return {
    deploymentId: record.deployment.deploymentId,
    operations: [...record.operations.values()].map((operation) => ({
      operationId: operation.operation.operationId,
      parameterDomainIds: operation.parameterDomains.map((domain) => domain.parameterDomainId),
      capabilityIds: operation.capabilityIds,
      chatControlsApplicable: operation.chatControlsApplicable,
      customToolsAsStringFunctions: operation.customToolsAsStringFunctions,
    })),
  };
}

/**
 * Only for data proved by the build's ordinary admission; this is not an input validator.
 * `snapshots` lets one restore snapshot each installed implementation once
 * for all the deployments it serves, rather than cloning its manifests again
 * for every binding.
 */
export function restoreBuildValidatedBinding(
  tenantId: string,
  deployment: CompiledDeployment,
  data: PrecomputedBinding,
  registry: TrustedAdapterRegistry,
  domains: ReadonlyMap<string, ParameterDomainDefinition>,
  snapshots: Map<TrustedAdapterImplementation, TrustedAdapterImplementation> = new Map(),
): CompiledAdapterBinding {
  const installed = registry.get(deployment.trustedImplementationId);
  if (installed === undefined) throw new CompiledBindingError('precomputed binding has no installed implementation');
  const implementation = snapshots.get(installed) ?? snapshots.set(installed, snapshotImplementation(installed)).get(installed)!;
  const operations = new Map(data.operations.map((entry) => {
    const operation = deployment.operations.find((candidate) => candidate.operationId === entry.operationId)!;
    return [entry.operationId, Object.freeze({
      operation,
      parameterDomains: Object.freeze(entry.parameterDomainIds.map((id) => domains.get(id)!)),
      capabilityIds: entry.capabilityIds,
      chatControlsApplicable: entry.chatControlsApplicable,
      customToolsAsStringFunctions: entry.customToolsAsStringFunctions,
      requestGuard: implementation.resolveRequestGuard(operation, entry.capabilityIds),
    })] as const;
  }));
  const binding = Object.freeze(new CompiledAdapterBinding(tenantId, deployment, implementation));
  APPROVED_BINDINGS.set(binding, Object.freeze({ tenantId, deployment, implementation, operations }));
  return binding;
}

/**
 * Construct a route only from a binding already selected by
 * `compileCatalogueAdapterBindings`. The gateway owns its lazy credential
 * resolver; this engine seam never inspects environment state itself.
 */
export function createCompiledRoute(binding: CompiledAdapterBinding, options: CompiledRouteOptions): Route {
  const record = APPROVED_BINDINGS.get(binding);
  if (record === undefined) {
    throw new CompiledBindingError('route creation requires a binding admitted by compileCatalogueAdapterBindings');
  }
  const selected = record.operations.get(options.operationId);
  if (selected === undefined) {
    throw new CompiledBindingError(`Deployment ${record.deployment.deploymentId} does not admit operation ${options.operationId}`);
  }
  let endpoint: TenantEndpoint | undefined;
  const slotValues: string[] = [];
  const resolveEndpoint = () => endpoint ??= resolveCompiledEndpoint(record, {
    resolve: (identity, reference) => {
      const value = options.slotResolver?.resolve(identity, reference);
      if (value !== undefined) slotValues.push(value);
      return value;
    },
  });
  // Resolve the entire endpoint before resolving authentication or constructing a provider.
  resolveEndpoint();
  const model = record.deployment.wireModelId ?? record.deployment.upstreamModelId;
  const authorize = options.authentication.resolve(record, selected.operation, options.onCredentialSigned);
  const provider = record.implementation.createProvider({
    deployment: record.deployment,
    operation: selected.operation,
    requestGuard: selected.requestGuard,
    capabilityIds: selected.capabilityIds,
    parameterDomains: selected.parameterDomains,
    endpoint: resolveEndpoint,
    authorize: (request, context) => {
      context.registerSensitiveValues(...slotValues);
      return authorize(request, context);
    },
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.keepRaw === undefined ? {} : { keepRaw: options.keepRaw }),
    ...(options.documentFetch === undefined ? {} : { documentFetch: options.documentFetch }),
  });
  return {
    provider: projectsStringFunction(selected) ? withStringFunctionTools(provider) : provider,
    model,
    operationId: selected.operation.operationId,
  };
}
