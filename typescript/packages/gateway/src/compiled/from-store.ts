// Mutable-store composition for the gateway.
//
// The sealed provider authority is supplied by the portable runtime-assets
// package at the Node/Docker composition root. This module deliberately owns
// none of those bytes: it only supplies gateway state (authentication,
// continuations, and credential lookup) to the already-admitted compiled
// engine. Gateway configuration does not define provider authority.

import { createInMemoryContinuationLeaseStore, type ContinuationLeaseStore } from '@tokedex/core/ir';
import { AMBIENT_AWS_CREDENTIAL_NAMES, authorizationReady, companionReferences, createRequestAuthorizerRegistry, publicAwsRegion, workloadIdentityUse, type RequestAuthorizer, type WorkloadIdentityMinter } from '@tokedex/core/provider-utils';
import type { CompiledDeployment } from '@tokedex/provider-configuration';
import { assertCloudCredentialBinding, resolveAuthProfile, workloadIdentityOf } from '@tokedex/provider-runtime-assets/trusted-composition';
import { DEFAULT_CONTINUATION_TTL_MS, GatewayError, type CompiledAuthenticationResolver, type CompiledCredentialCandidates, type CompiledEngineOptions, type CompiledSlotResolver, type EnvSource, type HealthTracker, type ReservableResponseContinuationStore } from '@tokedex/engine';
import type { ProviderFileStore } from '@tokedex/ports';
import { parsePublicUrl, PUBLIC_URL_ENV } from '../access/identity/http-guards.js';
import { credentialReady, credentialSpellings, environmentSpelling, principalSet, sealedSpelling } from '../config/credential-spellings.js';
import { bindPoolEnvironmentKey, createProviderKeyPoolResolver, narrowProviderKeyPools, type ProviderKeyPools } from '../config/provider-key-pools.js';
import { largestDeclaredOutputCeiling } from './app/serving-disclosure.js';
import type { CompiledGatewayDeps } from './app/gateway-inputs.js';
import type { StoreState } from '../config/store-state.js';
import type { GatewayObservability } from '../observability/observability-recorder.js';
import type { GatewayLogger } from '../logging/logger.js';
import { releaseIdentity, type StatusRouteDeps } from '../status/routes.js';
import type { GatewayUserManagement } from '../limits/port.js';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { exchangeBindingCredentials, signingBindingCredentials, trustedBindingCredentials } from '@tokedex/provider-runtime-assets/trusted-composition';
import type { CompiledOperatorServing } from './app/snapshot.js';
import type { OperatorOriginPolicy } from './operator/address-policy.js';
import type { OperatorAdapterOptions } from './operator/composition.js';
import { adminClaimedAddresses, operatorRoutedGroups, routerCustomMembers, servedPublicModelIds } from './admin-configuration.js';
import { OperatorCredentialError, reviewedCredentialNames } from './operator/credentials.js';
import { createEndpointKeyPools, NO_ENABLED_POOL_KEY, type QualificationPoolCredential } from './operator/endpoint-key-pools.js';
import { admitOperatorAddresses, inspectOperatorDeclarations, narrowOperatorDeclaration, storedOperatorModelId, type OperatorModelProblem } from './operator/declarations.js';
import { operatorCredentialBinding, operatorDeclarationRevision, operatorQualificationMatches, operatorQualificationRunMatches } from './operator/qualification-state.js';
import { createOperatorServing } from './operator/serving.js';
import { assertOperatorProviderEligible, operatorProviderAuthentication, operatorProviderSlots, type resolveOperatorProviderCredential } from './operator/provider-credentials.js';
import { isOperatorPublicRouteId } from './operator/route-id.js';
import type { GatewayDialectBinding } from './standard-bindings.js';
import type { ModelMetadataIndex } from '@tokedex/provider-configuration/model-metadata';
import type { ModelAddedAtIndex } from './model-added-at.js';
import type { ProviderNameIndex } from './provider-names.js';
import type { DeploymentPriceInputs } from '../pricing/pricer.js';

/** One sealed authority input, owned by the portable runtime-assets package. */
/** `TOKEDEX_PUBLIC_URL`'s origin, which the identity guards validate at boot; nothing when unset. */
function publicOriginOf(env: EnvSource): { readonly publicOrigin?: string } {
  try {
    const parsed = parsePublicUrl(env[PUBLIC_URL_ENV]);
    return parsed === undefined ? {} : { publicOrigin: parsed.origin };
  } catch {
    return {};
  }
}

export interface CompiledGatewayAuthority {
  readonly tenantId: string;
  readonly input: CompiledEngineOptions['compiled']['input'];
  readonly composition: CompiledEngineOptions['compiled']['composition'];
  /** Gateway projections are trusted code supplied beside the sealed authority. */
  readonly bindings: readonly GatewayDialectBinding[];
  /** The pinned reviewed list prices shipped beside the sealed authority. */
  readonly modelMetadata?: ModelMetadataIndex;
  /** The day each Model of the catalogue this authority was compiled from was added, for the Models page. */
  readonly modelAddedAt?: ModelAddedAtIndex;
  /** Each provider's name in the catalogue this authority was compiled from, for the Models page. */
  readonly providerNames?: ProviderNameIndex;
}

export interface CompiledGatewayFromStoreOptions {
  readonly readiness?: StatusRouteDeps['readiness'];
  readonly state: StoreState;
  /** Immutable startup configuration, never read from or persisted to the store. */
  readonly providerKeyPools?: ProviderKeyPools;
  /** Provider environment fallback; read only for the sealed binding at execution. */
  readonly baseEnv: EnvSource;
  readonly authority: CompiledGatewayAuthority;
  /** The installed authority `authority` was resolved from (the same one when nothing narrowed it): its largest output ceiling is the floor of the undeclared-output charge. None leaves only the meter's policy floor. */
  readonly installed?: Pick<CompiledGatewayAuthority, 'input'>;
  /** Resolves one already-primed stored credential after compiled route admission. */
  readonly resolveSealedKey?: (state: StoreState, name: string) => string;
  /** Boolean-only check for an exact already-primed stored credential. */
  readonly isSealedKeyReady?: (state: StoreState, name: string) => boolean;
  readonly continuationStore?: ContinuationLeaseStore;
  readonly responseContinuationStore?: ReservableResponseContinuationStore;
  /** Who owns each Gemini file uploaded through this gateway; one instance across configuration swaps. */
  readonly providerFileStore?: ProviderFileStore;
  readonly continuationTtlMs?: number;
  readonly maxRequestBytes?: number;
  readonly now?: () => number;
  readonly fetchImpl?: typeof fetch;
  /** The process's workload identity minter, one across configuration swaps; absent when the deployer declared no identity source. */
  readonly workloadIdentity?: WorkloadIdentityMinter;
  /** The guarded fetch for document URLs callers send; see `createCompiledDocumentServices`. */
  readonly documentFetch?: typeof fetch;
  readonly observability?: GatewayObservability;
  readonly observabilityEnabled?: boolean;
  readonly traceByDefault?: boolean;
  readonly health?: HealthTracker;
  readonly logger?: GatewayLogger;
  /** User Management's holder and gate, owned by the standalone runtime and shared by every candidate. */
  readonly userManagement?: GatewayUserManagement;
  /** The operator tier; absent, no operator-declared model is served. Its policy is startup configuration. */
  readonly operatorModels?: {
    readonly policy: OperatorOriginPolicy;
    readonly selfPorts?: readonly number[];
    readonly limits?: OperatorAdapterOptions['limits'];
    /** DNS test seam; production resolves with the system resolver. */
    readonly resolve?: OperatorAdapterOptions['resolve'];
    /** Called once per disabled custom model, for the operator's startup log. */
    readonly onDisabled?: (problem: OperatorModelProblem) => void;
  };
}

interface AdmittedDeployment {
  readonly providerId: string;
  readonly credentialResolverRef: { readonly kind: string; readonly reference: string };
  readonly operations?: readonly Parameters<typeof resolveAuthProfile>[0][];
}

function admittedList<Entry>(input: unknown, key: 'deployments' | 'deploymentGroups' | 'modelGroups'): readonly Entry[] {
  const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>)[key] : undefined;
  return Array.isArray(value) ? value as Entry[] : [];
}

/** The credential names an operator may not claim: every spelling the authority's own deployments and the trusted bindings use. */
export function reviewedCredentialNamesOf(authority: CompiledGatewayAuthority): ReadonlySet<string> {
  const names = new Set(reviewedCredentialNames(admittedList<AdmittedDeployment>(authority.input, 'deployments'), trustedBindingCredentials()));
  for (const name of companionNamesOf(authority.input)) names.add(name);
  return names;
}

/** Every companion name the authority's reviewed auth profiles read, such as an AWS access key id. */
function companionNamesOf(input: unknown): ReadonlySet<string> {
  return new Set(admittedList<AdmittedDeployment>(input, 'deployments').flatMap((deployment) => (deployment.operations ?? []).flatMap((operation) => {
    try {
      const { required, optional } = companionReferences(resolveAuthProfile(operation));
      return [...required, ...optional];
    } catch { return []; }
  })));
}

/**
 * The operator tier for this store state. Declarations are checked again at
 * load: a stored list that no longer passes (the private-network opt-in was
 * turned off, say) disables the operator models and names why. Reviewed
 * serving never depends on it.
 */
interface QualificationCandidate {
  readonly publicModelId: string;
  readonly provider?: string;
  readonly runId: string;
  readonly revision: string;
  readonly credential?: QualificationPoolCredential;
  readonly onFailure?: NonNullable<CompiledGatewayDeps['onQualificationFailure']>;
}

function operatorServing(options: CompiledGatewayFromStoreOptions, reviewedAddresses: readonly string[], authentication: CompiledAuthenticationResolver, slots: CompiledSlotResolver | undefined, candidate?: QualificationCandidate): (CompiledOperatorServing & { readonly deploymentPrices: DeploymentPriceInputs }) | undefined {
  const operator = options.operatorModels;
  const stored = options.state.adminConfiguration?.customModels ?? [];
  const declared = candidate === undefined ? stored : stored.filter((entry) => {
    const declaration = narrowOperatorDeclaration(entry);
    return typeof declaration !== 'string' && declaration.publicModelId === candidate.publicModelId && declaration.provider === candidate.provider;
  });
  if (operator === undefined || declared.length === 0) return undefined;
  const reviewedNames = reviewedCredentialNamesOf(options.authority);
  const endpointPools = createEndpointKeyPools(options.providerKeyPools, options.baseEnv, operator.policy, reviewedNames);
  const reserved = new Set([...reviewedNames, ...endpointPools.names]);
  const report = (problems: readonly OperatorModelProblem[]) => {
    for (const problem of problems) operator.onDisabled?.(problem);
  };
  const workspaceIds = options.providerKeyPools?.workspaces.map((workspace) => workspace.id) ?? [];
  const pooledReferences = new Set(options.providerKeyPools?.slots.map(({ slot }) => slot));
  const providerCredential = (declaration: Parameters<typeof resolveOperatorProviderCredential>[1]) => {
    if (declaration.credential !== undefined && 'pool' in declaration.credential) {
      const pool = endpointPools.lookup(declaration);
      if (!endpointPools.eligible(pool, candidate?.credential?.workspaceId)) throw new OperatorCredentialError(NO_ENABLED_POOL_KEY);
      return { binding: endpointPools.binding(declaration), pooled: true };
    }
    const resolved = assertOperatorProviderEligible(options.authority.input, declaration,
      options.authority.tenantId, authentication, workspaceIds, candidate?.credential?.workspaceId, slots);
    return { binding: resolved.binding, pooled: pooledReferences.has(resolved.deployment.credentialResolverRef.reference) };
  };
  const admission = inspectOperatorDeclarations(declared, { policy: operator.policy, reservedCredentialNames: reserved, custody: true, providerCredential });
  const addressed = admitOperatorAddresses(admission.admitted, reviewedAddresses);
  // Admission preserves order but removes invalid entries. Carry that positional
  // identity forward; raw ids of malformed neighbors are not unique identities.
  const rejected = new Set(admission.disabled.map((problem) => problem.index));
  const positions = declared.flatMap((_, index) => rejected.has(index) ? [] : [index]);
  const positionOf = new Map(admission.admitted.map((model, index) => [model, positions[index]!]));
  const disabled: OperatorModelProblem[] = [...admission.disabled, ...addressed.disabled.map((problem) => ({ ...problem,
    index: positionOf.get(admission.admitted[problem.index]!)! }))];
  const models = addressed.admitted.filter((model) => {
    const declaration = model.declaration;
    const binding = operatorCredentialBinding(declaration, options.state, options.baseEnv, () => providerCredential(declaration).binding);
    if (candidate !== undefined) return operatorQualificationRunMatches(declaration, binding, candidate);
    // A provider-hosted model runs on its provider's reviewed API and key, which
    // admission has already checked, so it serves at once: a test is optional,
    // and without a price its calls are recorded as unpriced.
    if (declaration.provider !== undefined) return true;
    if (declaration.price !== undefined && operatorQualificationMatches(declaration, binding)) return true;
    const stale = declaration.qualification?.status === 'enabled';
    disabled.push({ index: positionOf.get(model)!, publicModelId: declaration.publicModelId,
      code: stale ? 'stale_qualification' : 'qualification_required',
      message: stale ? 'custom model qualification no longer matches its declaration or credential; test and enable it again' : 'custom model is pending qualification and is not served' });
    return false;
  });
  if (candidate !== undefined && models.length !== 1) throw new GatewayError('BadRequest', 'the qualification candidate is no longer admitted for this exact run');
  disabled.sort((left, right) => left.index - right.index);
  report(disabled);
  const runtime = getInstalledRuntime();
  const pooledModels = new Set(models.flatMap(({ declaration }) =>
    declaration.provider === undefined && declaration.credential !== undefined && ('provider' in declaration.credential || 'pool' in declaration.credential)
      && providerCredential(declaration).pooled ? [declaration.publicModelId] : []));
  // The lease namespace includes the operator tenant. A served native tool
  // turn must carry its key pin through configured snapshot replacement.
  const keepOperatorLeases = candidate === undefined && models.some(({ declaration }) => declaration.provider === undefined
    && declaration.credential !== undefined && ('pool' in declaration.credential || 'provider' in declaration.credential));
  const serving = createOperatorServing({
    models,
    reviewedAddresses,
    bindings: options.authority.bindings,
    snapshots: {
      adapterRegistry: runtime.registries.adapter,
      projectionContractRegistry: runtime.registries.projectionContract,
      routingStrategyRegistry: runtime.registries.routingStrategy,
      behaviorContractRegistry: runtime.registries.behaviorContract,
    },
    credentials: {
      reserved,
      state: options.state,
      baseEnv: options.baseEnv,
      ...(options.resolveSealedKey === undefined ? {} : { resolveSealedKey: options.resolveSealedKey }),
      ...(options.isSealedKeyReady === undefined ? {} : { isSealedKeyReady: options.isSealedKeyReady }),
    },
    providerAuthentication: (authority) => operatorProviderAuthentication(authority, options.authority.input, options.authority.tenantId, authentication, workspaceIds, slots,
      { dedicated: endpointPools, pooledReferences, ...(candidate?.credential === undefined ? {} : { qualification: candidate.credential }) }),
    ...(slots === undefined ? {} : { providerSlots: (authority) => operatorProviderSlots(authority, options.authority.input, options.authority.tenantId, slots) }),
    ...(candidate === undefined ? { pooledCredentials: pooledReferences, pooledModels } : {}),
    ...(!keepOperatorLeases || options.continuationStore === undefined ? {} : { continuationStore: options.continuationStore }),
    egress: {
      policy: operator.policy,
      ...(operator.selfPorts === undefined ? {} : { selfPorts: operator.selfPorts }),
      ...(operator.limits === undefined ? {} : { limits: operator.limits }),
      ...(operator.resolve === undefined ? {} : { resolve: operator.resolve }),
      ...(options.fetchImpl === undefined ? {} : { reviewedFetch: options.fetchImpl }),
    },
    ...(options.health === undefined ? {} : { health: options.health }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  report(serving.disabled);
  return {
    // Only the compiled, admitted serving authority owns price identities. A
    // pending/stale declaration (or a failed native profile) contributes none.
    deploymentPrices: new Map([...(serving.authority?.deployments ?? [])].flatMap(([deploymentId, { model }]) => {
      const { price } = model.declaration;
      return price === undefined ? [] : [[deploymentId, {
        input: 'free' in price ? { input: '0', output: '0' } : { ...price },
        version: operatorDeclarationRevision(model.declaration),
      }] as const];
    })),
    ...(serving.withoutLimit === undefined ? {} : { withoutLimit: serving.withoutLimit }),
    ...(serving.engine === undefined ? {} : { engine: serving.engine }),
    ...(serving.authority === undefined ? {} : { authority: serving.authority }),
    providerOrders: new Map(Object.entries(options.state.adminConfiguration?.aliases?.sourceEdits ?? {}).flatMap(([id, edit]) =>
      !isOperatorPublicRouteId(id) || edit.routing === undefined ? [] : [[id, edit.routing.providerOrder] as const])),
    models: declared.map((declaration, index) => {
      const problem = disabled.find((candidate) => candidate.index === index);
      const publicModelId = storedOperatorModelId(declaration) ?? `invalid entry ${index + 1}`;
      const parsed = narrowOperatorDeclaration(declaration);
      const provider = typeof parsed === 'string' ? undefined : parsed.provider;
      const status = problem === undefined
        ? serving.models.find((candidate) => candidate.publicModelId === publicModelId && candidate.provider === provider)!
        : { publicModelId, ...(provider === undefined ? {} : { provider }), status: 'disabled' as const, problem: { code: problem.code, message: problem.message } };
      return { ...status, ...(typeof parsed === 'string' || parsed.qualification === undefined ? {} : { qualification: {
        status: parsed.qualification.status,
        ...(parsed.qualification.failure === undefined ? {} : { failure: parsed.qualification.failure }),
        ...(parsed.qualification.failedCheck === undefined ? {} : { failedCheck: parsed.qualification.failedCheck }),
      } }) };
    }),
    close: serving.close,
  };
}

// The credential names an admitted compiled authority binds. Anything that is
// not an authority's deployment list binds nothing.
function withOperator(serving: ReturnType<typeof operatorServing>): Pick<CompiledGatewayDeps, 'operator' | 'deploymentPrices'> {
  if (serving === undefined) return {};
  const { deploymentPrices, ...operator } = serving;
  return { operator, deploymentPrices };
}

function boundCredentialNames(input: unknown): ReadonlySet<string> {
  const deployments = typeof input === 'object' && input !== null ? (input as { readonly deployments?: unknown }).deployments : undefined;
  if (!Array.isArray(deployments)) return new Set();
  return new Set(deployments.flatMap((deployment: unknown) => {
    const reference = (deployment as { readonly credentialResolverRef?: { readonly reference?: unknown } } | null)?.credentialResolverRef?.reference;
    return typeof reference === 'string' ? [reference] : [];
  }));
}

/**
 * Build the existing gateway HTTP inputs from local mutable state.
 *
 * The credential getter is intentionally lazy. Compiled Engine admission sees
 * only the sealed environment-reference name; a secret value is not read until
 * an admitted provider execution asks for it.
 */
function withInstalledCeiling(ceiling: number | undefined): { readonly installedOutputCeiling?: number } {
  return ceiling === undefined ? {} : { installedOutputCeiling: ceiling };
}

export function createCompiledGatewayDepsFromStore(options: CompiledGatewayFromStoreOptions): CompiledGatewayDeps {
  return compiledGatewayDepsFromStore(options);
}

/**
 * Unpublished control-service candidate, never installed in the live controller.
 * It retains normal inference authentication, workspace limits and accounting;
 * only one already persisted testing claim may enter its operator authority.
 */
export async function createCompiledQualificationDepsFromStore(options: CompiledGatewayFromStoreOptions, claim: QualificationCandidate): Promise<CompiledGatewayDeps> {
  if (options.userManagement === undefined || options.operatorModels === undefined) throw new GatewayError('Configuration', 'qualification requires normal workspace authentication and limits');
  const deps = compiledGatewayDepsFromStore(options, claim);
  if (deps.operator?.engine === undefined || deps.operator.models.length !== 1 || deps.operator.models[0]?.status !== 'serving') {
    await deps.operator?.close?.();
    throw new GatewayError('BadRequest', 'the qualification candidate could not be admitted');
  }
  // Private synthetic requests retain the ordinary spend meter, not raw
  // request/error logging or capture from the public data-plane composition.
  const { observability: _observability, ...privateDeps } = deps;
  return { ...privateDeps, observabilityEnabled: false, traceByDefault: false, logger: () => undefined, upstreamErrorMessages: false,
    ...(claim.onFailure === undefined ? {} : { onQualificationFailure: claim.onFailure }) };
}

function compiledGatewayDepsFromStore(options: CompiledGatewayFromStoreOptions, candidate?: QualificationCandidate): CompiledGatewayDeps {
  const reviewed = reviewedGatewayDepsFromStore(options);
  const reviewedAddresses = adminClaimedAddresses(
    servedPublicModelIds({
      deploymentGroups: admittedList<{ readonly publicModelId: string; readonly addressable?: false }>(options.authority.input, 'deploymentGroups'),
      modelGroups: admittedList<{ readonly publicModelId: string }>(options.authority.input, 'modelGroups'),
    }),
    options.state.adminConfiguration?.aliases,
  );
  // Only router dialects the sealed authority compiled can take custom members.
  const compiledRouters = new Set(admittedList<{ readonly modelGroupId: string; readonly clientDialects?: readonly { readonly clientDialectId: string }[] }>(options.authority.input, 'modelGroups')
    .flatMap((row) => (row.clientDialects ?? []).map(({ clientDialectId }) => `${row.modelGroupId}\0${clientDialectId}`)));
  const routers = candidate === undefined ? routerCustomMembers(options.state.adminConfiguration?.aliases)
    .filter((router) => compiledRouters.has(`${router.modelGroupId}\0${router.clientDialectId}`)) : [];
  const operatorRouted = operatorRoutedGroups(options.state.catalogueAuthoring, options.state.adminConfiguration?.aliases);
  return { ...reviewed, claimedModelIds: reviewedAddresses, ...withOperator(operatorServing(options, reviewedAddresses, reviewed.compiled.ports.authentication, reviewed.compiled.ports.slotResolver, candidate)),
    editedAddresses: new Set(adminClaimedAddresses([], options.state.adminConfiguration?.aliases)),
    ...(routers.length === 0 ? {} : { routerCustomMembers: routers }),
    ...(operatorRouted.length === 0 ? {} : { operatorRouted }) };
}

/** The same reviewed ownership used by serving, without composing an operator engine or opening credentials. */
export function createReviewedAuthenticationFromStore(options: CompiledGatewayFromStoreOptions): CompiledAuthenticationResolver {
  return reviewedGatewayDepsFromStore(options).compiled.ports.authentication;
}

export function createReviewedProviderSlotsFromStore(options: CompiledGatewayFromStoreOptions): CompiledSlotResolver | undefined {
  return reviewedGatewayDepsFromStore(options).compiled.ports.slotResolver;
}

function reviewedGatewayDepsFromStore(options: CompiledGatewayFromStoreOptions): CompiledGatewayDeps {
  const { state, baseEnv, authority } = options;
  const fireworksAccountId = baseEnv.TOKEDEX_FIREWORKS_BATCH_ACCOUNT_ID;
  const xiaomiBatchOrigin = baseEnv.TOKEDEX_XIAOMI_BATCH_ORIGIN;
  // Reviewed serving reads only the names its admitted authority binds, and
  // never a gateway-reserved name, whatever a deployment record says.
  const reviewedNames = boundCredentialNames(authority.input);
  const readable = (reference: string) => reviewedNames.has(reference) && !reference.startsWith('TOKEDEX_');
  const slotNames = new Set(admittedList<{ readonly slotResolverRefs?: Record<string, { readonly reference: string }> }>(authority.input, 'deployments')
    .flatMap((deployment) => Object.values(deployment.slotResolverRefs ?? {}).map((ref) => ref.reference)));
  const reserved = reviewedCredentialNamesOf(authority);
  const authorizers = createRequestAuthorizerRegistry({ kinds: ['static-header', 'oauth2-jwt-bearer', 'aws-sigv4', 'snowflake-keypair-jwt'], fetch: options.fetchImpl ?? fetch, now: options.now ?? Date.now,
    ...(options.workloadIdentity === undefined ? {} : { workloadIdentity: options.workloadIdentity }) });
  // A companion is read as its credential is, sealed before ambient, and only by a name a reviewed profile declares.
  const companionValue = (name: string): string | undefined => {
    if (name.startsWith('TOKEDEX_')) return undefined;
    const sealed = sealedSpelling(state, [name]);
    if (sealed !== undefined) {
      if (options.resolveSealedKey === undefined) throw new GatewayError('Configuration', `compiled credential binding "${sealed}" is sealed but no custody resolver is installed`);
      const value = options.resolveSealedKey(state, sealed);
      return value === '' ? undefined : value;
    }
    return environmentSpelling(baseEnv, [name]) === undefined ? undefined : baseEnv[name];
  };
  const companionReady = (name: string): boolean => {
    return !name.startsWith('TOKEDEX_') && credentialReady(state, baseEnv, [name], options.isSealedKeyReady);
  };
  const hasSealedCompanion = ({ required, optional }: ReturnType<typeof companionReferences>) =>
    sealedSpelling(state, [...required, ...optional]) !== undefined;
  // Installed is decided before any credential is looked up.
  const installed = (operation: Parameters<typeof resolveAuthProfile>[0]) => {
    try { return authorizers.supports(resolveAuthProfile(operation)); } catch { return false; }
  };
  // Authorizable with what is set: the credential and its required companions, a profile's Bedrock API key,
  // or a first-party principal alone where this gateway mints.
  const authorizable = (operation: Parameters<typeof resolveAuthProfile>[0], credentialSet: boolean, deployment?: Parameters<typeof workloadIdentityOf>[0]) => {
    const identity = deployment === undefined ? undefined : workloadIdentityOf(deployment);
    try {
      return authorizationReady(resolveAuthProfile(operation), credentialSet, companionReady,
        identity === undefined ? undefined : { principalSet: principalStored(identity.reference), admits: () => principalAdmitted(identity) });
    } catch { return false; }
  };
  // The principal parses and names a source the deployer bound, read as execution reads it.
  const principalAdmitted = (identity: NonNullable<ReturnType<typeof workloadIdentityOf>>) => {
    try {
      if (identity.exchange === 'aws-web-identity' && !publicAwsRegion(companionValue('AWS_BEDROCK_REGION') ?? '')) return false;
      const principal = companionValue(identity.reference);
      return principal !== undefined && authorizers.admitsWorkloadIdentity(identity, principal);
    } catch { return false; }
  };
  // Set even while custody cannot read it: that principal still wins, and its Provider is not ready.
  const principalStored = (name: string) => !name.startsWith('TOKEDEX_') && principalSet(state, baseEnv, name);
  // A principal set for a pooled slot's deployment wins: the pool is ignored, as a key beside it is.
  const principalOrigin = (deployment: Parameters<typeof workloadIdentityOf>[0]) => {
    const identity = workloadIdentityOf(deployment);
    if (identity === undefined || !workloadIdentityUse(principalStored(identity.reference)).principal) return undefined;
    return sealedSpelling(state, [identity.reference]) === undefined ? 'environment' : 'global';
  };
  // A signing profile never reads an ambient AWS name (the host's own identity, as KMS custody reads it), under any spelling.
  const ambientSigning = (deployment: { readonly providerId: string; readonly credentialResolverRef: { readonly reference: string }; readonly operations: readonly Parameters<typeof resolveAuthProfile>[0][] }) =>
    credentialSpellings(deployment.providerId, deployment.credentialResolverRef.reference).some((name) => AMBIENT_AWS_CREDENTIAL_NAMES.includes(name))
    && deployment.operations.some((operation) => {
      try { return resolveAuthProfile(operation).type === 'aws-sigv4'; } catch { return false; }
    });
  // Pool selection must pass the same binding checks as readiness before looking up any principal.
  const bindingAllowed = (deployment: CompiledDeployment): boolean => {
    if (!deployment.operations.every((operation) => installed(operation)) || ambientSigning(deployment)) return false;
    const reference = deployment.credentialResolverRef;
    if (reference.kind !== 'environment' || !readable(reference.reference)) return false;
    try {
      for (const operation of deployment.operations) assertCloudCredentialBinding(deployment, resolveAuthProfile(operation), reference.reference);
    } catch { return false; }
    return true;
  };
  const slotResolver: CompiledSlotResolver = {
    resolve: ({ deployment }, reference) => {
      if (reference.kind !== 'environment' || !slotNames.has(reference.reference)
        || !Object.values(deployment.slotResolverRefs ?? {}).some((ref) => ref.reference === reference.reference)
        || reference.reference.startsWith('TOKEDEX_') || reserved.has(reference.reference)) return undefined;
      // Sealed before ambient, so the first-run wizard can supply a slot; the environment is read once.
      const sealed = sealedSpelling(state, [reference.reference]);
      if (sealed === undefined) return baseEnv[reference.reference];
      if (options.resolveSealedKey === undefined) throw new GatewayError('Configuration', `compiled slot binding "${sealed}" is sealed but no custody resolver is installed`);
      const value = options.resolveSealedKey(state, sealed);
      return value === '' ? undefined : value;
    },
  };
  const deps: CompiledGatewayDeps = {
    tenantId: authority.tenantId,
    compiled: {
      input: authority.input,
      composition: authority.composition,
      ports: {
        slotResolver,
        ...(fireworksAccountId === undefined && xiaomiBatchOrigin === undefined ? {} : {
          nativeBatch: {
            ...(fireworksAccountId === undefined ? {} : { fireworksAccountId }),
            ...(xiaomiBatchOrigin === undefined ? {} : { xiaomiBatchOrigin }),
          },
        }),
        authentication: {
          resolve: ({ tenantId, deployment }, operation, onCredentialSigned) => {
            const reference = deployment.credentialResolverRef;
            if (reference.kind !== 'environment') {
              throw new GatewayError('Configuration', 'compiled credential binding must be an environment reference');
            }
            if (!readable(reference.reference)) {
              throw new GatewayError('Configuration', `compiled credential binding "${reference.reference}" is not a reviewed credential`);
            }
            const names = credentialSpellings(deployment.providerId, reference.reference);
            const scope = { tenantId, providerTenantId: deployment.providerTenantId, reference: reference.reference };
            const profile = resolveAuthProfile(operation);
            if (profile.type === 'aws-sigv4' && names.some((name) => AMBIENT_AWS_CREDENTIAL_NAMES.includes(name))) {
              throw new GatewayError('Configuration', `compiled credential binding "${reference.reference}" is an ambient AWS name, which a signing profile never reads`);
            }
            assertCloudCredentialBinding(deployment, profile, reference.reference);
            const identity = workloadIdentityOf(deployment);
            const signed = companionReferences(profile);
            const companions = identity === undefined ? signed : { required: signed.required, optional: [...signed.optional, identity.reference] };
            const { required, optional } = companions;
            const sealed = sealedSpelling(state, names);
            // Undefined only when neither stored nor in the environment; a stored key that will not resolve is a custody fault.
            const readIfSet = (): string | undefined => {
              if (sealed !== undefined) {
                if (options.resolveSealedKey === undefined) {
                  throw new GatewayError('Configuration', `compiled credential binding "${sealed}" is sealed but no custody resolver is installed`);
                }
                const value = options.resolveSealedKey(state, sealed);
                if (value === undefined || value === '') {
                  throw new GatewayError('Configuration', `compiled credential binding "${sealed}" resolved to an empty stored credential`);
                }
                return value;
              }
              const name = environmentSpelling(baseEnv, names);
              return name === undefined ? undefined : baseEnv[name]!;
            };
            const authorize = authorizers.authorizer(profile, scope, { candidateId: reference.reference, readCompanion: (name) => {
              if (!required.includes(name) && !optional.includes(name)) {
                throw new GatewayError('Configuration', `compiled credential binding "${name}" is not a companion of "${reference.reference}"`);
              }
              const value = companionValue(name);
              if (name === identity?.reference && value === undefined && sealedSpelling(state, [name]) !== undefined) {
                throw new GatewayError('Configuration', 'Stored workload identity is unavailable');
              }
              return value;
            }, read: () => {
              const value = readIfSet();
              if (value === undefined) {
                throw new GatewayError('Configuration', `compiled credential binding "${reference.reference}" is unavailable${names.length > 1 ? ` (nor ${names.slice(1).join(', ')})` : ''}`);
              }
              return value;
            }, readIfSet }, identity);
            if (onCredentialSigned === undefined) return authorize;
            return async (request, signing) => {
              const headers = await authorize(request, signing);
              const origin = principalOrigin(deployment) ?? (sealed !== undefined || hasSealedCompanion(companions) ? 'global'
                : environmentSpelling(baseEnv, names) !== undefined ? 'environment' : undefined);
              if (origin !== undefined) {
                try { onCredentialSigned(origin); } catch { /* observation cannot change execution */ }
              }
              return headers;
            };
          },
          isReady: ({ deployment }) => {
            if (!bindingAllowed(deployment)) return false;
            const reference = deployment.credentialResolverRef;
            // Resolved exactly as execution resolves it, so a Group is never
            // discoverable under a spelling the call would not find.
            const names = credentialSpellings(deployment.providerId, reference.reference);
            // A sealed binding takes precedence over the ambient environment.
            // An unprimed or stale seal must never make discovery fall back.
            const credentialSet = principalOrigin(deployment) === undefined && credentialReady(state, baseEnv, names, options.isSealedKeyReady);
            return deployment.operations.length === 0 ? credentialSet : deployment.operations.every((operation) => authorizable(operation, credentialSet, deployment));
          },
        },
        continuationStore: options.continuationStore ?? createInMemoryContinuationLeaseStore(
          options.now === undefined ? {} : { now: options.now },
        ),
        // Storage owns this ceiling. A reviewed replay contract may narrow it,
        // but a gateway configuration can never extend that contract's lifetime.
        continuationStorageTtlMs: options.continuationTtlMs ?? DEFAULT_CONTINUATION_TTL_MS,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.health === undefined ? {} : { health: options.health }),
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        ...(options.documentFetch === undefined ? {} : { documentFetch: options.documentFetch }),
      },
    },
    bindings: authority.bindings,
    ...(authority.modelMetadata === undefined ? {} : { modelMetadata: authority.modelMetadata }),
    ...(authority.modelAddedAt === undefined ? {} : { modelAddedAt: authority.modelAddedAt }),
    ...(authority.providerNames === undefined ? {} : { providerNames: authority.providerNames }),
    ...withInstalledCeiling(options.installed === undefined ? undefined : largestDeclaredOutputCeiling(options.installed.input)),
    // The compiled app snapshots only the server and virtual-key verifier
    // state. Passing this narrow shape makes legacy routing configuration
    // unavailable to compiled HTTP admission by construction.
    auth: {
      server: state.config.server,
      ...(state.config.virtualKeys === undefined ? {} : { virtualKeys: state.config.virtualKeys }),
    },
    authEnv: baseEnv,
    release: releaseIdentity(baseEnv),
    ...publicOriginOf(baseEnv),
    ...(options.readiness === undefined ? {} : { readiness: options.readiness }),
    ...(options.responseContinuationStore === undefined ? {} : { responseContinuationStore: options.responseContinuationStore }),
    ...(options.providerFileStore === undefined ? {} : { providerFileStore: options.providerFileStore }),
    ...(options.continuationTtlMs === undefined ? {} : { continuationTtlMs: options.continuationTtlMs }),
    ...(options.maxRequestBytes === undefined ? {} : { maxRequestBytes: options.maxRequestBytes }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.observability === undefined ? {} : { observability: options.observability }),
    ...(options.observabilityEnabled === undefined ? {} : { observabilityEnabled: options.observabilityEnabled }),
    ...(options.traceByDefault === undefined ? {} : { traceByDefault: options.traceByDefault }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.userManagement === undefined ? {} : { userManagement: options.userManagement }),
    ...(state.config.upstreamErrorMessages === undefined ? {} : { upstreamErrorMessages: state.config.upstreamErrorMessages }),
  };
  if (options.providerKeyPools === undefined) return deps;
  const manifest = narrowProviderKeyPools(options.providerKeyPools);
  const deployments = admittedList<CompiledDeployment>(authority.input, 'deployments');
  // A pool entry is one secret; a profile with companions (an AWS access key id) needs a whole key per entry, which pools do not model.
  for (const pool of manifest.slots) {
    const signed = deployments.some((deployment) => deployment.credentialResolverRef.reference === pool.slot && deployment.operations.some((operation) => {
      try { return companionReferences(resolveAuthProfile(operation)).required.length > 0; } catch { return false; }
    }));
    if (signed) throw new GatewayError('Configuration', `providerKeyPools: ${pool.slot} is read with companion credentials, which a key pool cannot hold`);
  }
  // A signing key's halves (its secret and companions) and a key exchanged for a token are never a pool entry, so none is ever sent as a bearer key.
  const signingNames = new Set<string>([
    ...companionNamesOf(authority.input),
    ...deployments.filter((deployment) => deployment.operations.some((operation) => {
      try { return companionReferences(resolveAuthProfile(operation)).required.length > 0; } catch { return false; }
    })).map((deployment) => deployment.credentialResolverRef.reference),
    ...signingBindingCredentials(),
    ...exchangeBindingCredentials(),
  ]);
  for (const pool of manifest.slots) for (const entry of pool.entries) {
    if (signingNames.has(entry.secret.environment)) {
      throw new GatewayError('Configuration', `providerKeyPools: ${entry.secret.environment} belongs to a signing or token-exchange credential and cannot be a pool entry`);
    }
  }
  const select = createProviderKeyPoolResolver(manifest, deployments);
  const poolCredentials = new Map<string, ReturnType<typeof bindPoolEnvironmentKey>>();
  for (const pool of manifest.slots) for (const entry of pool.entries) {
    const name = entry.secret.environment;
    const value = baseEnv[name];
    if (!value) throw new GatewayError('Configuration', `providerKeyPools: ${name} is not set`);
    poolCredentials.set(name, bindPoolEnvironmentKey(baseEnv, name, value, `provider-key-pool-entry\0${name}`));
  }
  const legacy = deps.compiled.ports.authentication;
  const pooledSlots = new Map(manifest.slots.map((pool) => [pool.slot, pool]));
  const poolOf = (deployment: { readonly credentialResolverRef: { readonly reference: string } }) => pooledSlots.get(deployment.credentialResolverRef.reference);
  // Keep credential versions and signing values in the same gateway snapshot.
  const ambientCredentials = new Map(deployments.filter((deployment) => pooledSlots.has(deployment.credentialResolverRef.reference)).flatMap((deployment) => {
    const name = environmentSpelling(baseEnv, credentialSpellings(deployment.providerId, deployment.credentialResolverRef.reference));
    if (name === undefined) return [];
    return [[deployment.deploymentId, bindPoolEnvironmentKey(baseEnv, name, baseEnv[name]!, `provider-key-pool\0${deployment.deploymentId}`)] as const];
  }));
  return {
    ...deps,
    compiled: { ...deps.compiled, ports: { ...deps.compiled.ports, authentication: {
      resolve: (identity, operation, onCredentialSigned) => {
        if (poolOf(identity.deployment) !== undefined) throw new GatewayError('Configuration', 'provider key pools require authenticated workspace selection');
        return legacy.resolve(identity, operation, onCredentialSigned);
      },
      isReady: (identity) => {
        const pool = poolOf(identity.deployment);
        if (pool === undefined) return legacy.isReady(identity);
        if (!bindingAllowed(identity.deployment)) return false;
        // The pool serves some workspace. Beside a principal, the principal must be ready too: it is used there in the pool's place.
        const serves = pool.entries.some((entry) => entry.enabled) || (!pool.entries.some((entry) => entry.availability === 'global')
          && ambientCredentials.has(identity.deployment.deploymentId));
        return serves && (principalOrigin(identity.deployment) !== undefined ? legacy.isReady(identity)
          : identity.deployment.operations.every((operation) => installed(operation) && authorizable(operation, true)));
      },
      candidates: (identity, workspaceId) => {
        const { deployment, tenantId } = identity;
        const reference = deployment.credentialResolverRef.reference;
        // Whether a principal is used is decided once, here. A principal that is set or removed before
        // the candidate signs refuses the request: a candidate never signs by a method it was not chosen for.
        if (!bindingAllowed(deployment)) return { strategy: 'fill-first', pooled: false, candidates: [] };
        const chosen = principalOrigin(deployment);
        const unchanged = () => {
          if (principalOrigin(deployment) !== chosen) throw new GatewayError('Configuration', 'Request authorization is unavailable');
        };
        const bound = <Operation>(authorize: (operation: Operation) => RequestAuthorizer) => (operation: Operation): RequestAuthorizer => {
          unchanged();
          const inner = authorize(operation);
          return async (request, context) => {
            unchanged();
            return inner(request, context);
          };
        };
        // The deployment's one credential: its key, or the principal that takes precedence over it.
        const single = (): CompiledCredentialCandidates => ({
          strategy: 'fill-first', pooled: false,
          candidates: legacy.isReady(identity) ? [{ candidateId: reference, healthGeneration: 0,
            origin: chosen ?? (sealedSpelling(state, credentialSpellings(deployment.providerId, reference)) !== undefined
              || deployment.operations.some((operation) => hasSealedCompanion(companionReferences(resolveAuthProfile(operation)))) ? 'global' : 'environment'), enabled: true,
            authorizer: bound((operation: Parameters<typeof legacy.resolve>[1]) => legacy.resolve(identity, operation)) }] : [],
        });
        if (poolOf(deployment) === undefined) return single();
        if (!manifest.workspaces.some((workspace) => workspace.id === workspaceId)) throw new GatewayError('Forbidden', 'provider key pools require an admitted declared workspace');
        const authorizer = (read: () => string, candidateId: string) => bound((operation: Parameters<typeof resolveAuthProfile>[0]) =>
          authorizers.authorizer(resolveAuthProfile(operation), { tenantId, providerTenantId: deployment.providerTenantId, reference }, {
            candidateId,
            read,
          }));
        const ambient = ambientCredentials.get(deployment.deploymentId);
        const pooled = select({ slot: reference, workspaceId,
          authorizer: (name, id) => authorizer(poolCredentials.get(name)!.read, id), credentialVersion: (name) => poolCredentials.get(name)!.version,
          ...(ambient === undefined ? {} : { environmentCandidate: {
            candidateId: `${reference}:environment`, healthGeneration: 0, origin: 'environment' as const, enabled: true as const,
            credentialVersion: ambient.version,
            authorizer: authorizer(ambient.read, `${reference}:environment`),
          } }),
        });
        // A principal takes the pool's place only in the workspaces the pool serves: it never gives the Provider to another workspace.
        if (chosen === undefined) return pooled;
        return pooled.candidates.some((candidate) => candidate.enabled) ? single() : { strategy: 'fill-first', pooled: false, candidates: [] };
      },
    } } },
  };
}
