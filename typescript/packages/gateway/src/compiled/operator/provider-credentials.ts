import { contentDigest, type CompiledDeployment, type CompiledOperationContract } from '@tokedex/provider-configuration';
import { resolveCompiledEndpoint, type CompiledAuthenticationResolver, type CompiledBindingIdentity, type CompiledCredentialCandidates, type CompiledSlotResolver } from '@tokedex/engine';
import { defaultHostedProtocol, installedProviderHostedTemplate, OPERATOR_TENANT_ID, ProviderHostedError, providerHostedProtocols, providerHostedTemplate, providerHostedTemplateIdentity, providerHostedUnavailableReason, type OperatorAuthority, type ProviderHostedProtocol } from '@tokedex/custom-models';
import { resolveAuthProfile } from '@tokedex/provider-runtime-assets/trusted-composition';
import { OperatorCredentialError } from './credentials.js';
import { narrowOperatorDeclaration, operatorDeclarationProvider } from './declarations.js';
import type { AdmittedOperatorModel, OperatorModelDeclaration } from './declarations.js';
import { qualificationPoolKeyIdentity, type EndpointKeyPools, type QualificationPoolCredential } from './endpoint-key-pools.js';

/** A catalogue provider as a choice for a provider-hosted custom model; metadata only, never a key. */
export interface CustomModelProviderChoice {
  readonly providerId: string;
  readonly label: string;
  /**
   * The APIs a custom model can use on this provider now, in the installed order: those whose key is
   * ready, or, when none is, every API it could use once one is. Empty when it can host none.
   */
  readonly protocols: readonly ProviderHostedProtocol[];
  /** The gateway's default when several ready APIs are offered and the caller omits the protocol. */
  readonly defaultProtocol?: ProviderHostedProtocol;
  readonly workspaceDependent: boolean;
  /** Why no model can be added on this provider now: it can host none, or its key is not ready. */
  readonly unavailableReason?: string;
}

function deploymentsOf(input: unknown): readonly CompiledDeployment[] {
  const deployments = (input as { readonly deployments?: unknown } | null)?.deployments;
  return Array.isArray(deployments) ? deployments as CompiledDeployment[] : [];
}

function compatible(operation: CompiledOperationContract): boolean {
  try {
    const auth = resolveAuthProfile(operation);
    return operation.providerDialectId === 'anthropic.messages'
      ? auth.type === 'api-key' && auth.header === 'x-api-key'
      : (operation.providerDialectId === 'openai.chat-completions' || operation.providerDialectId === 'openai.responses')
        && auth.type === 'bearer' && auth.header === 'authorization';
  } catch { return false; }
}

type ProviderDeclaration = Pick<OperatorModelDeclaration, 'provider' | 'credential' | 'baseUrl' | 'protocol'>;

/**
 * An installed template may use its reviewed credential. Server URLs may borrow only a matching static key.
 * `installed` is this build's template; a catalogue review passes the stored catalogue's own to judge it as
 * the build that installed it would.
 */
export function resolveOperatorProviderCredential(input: unknown, declaration: ProviderDeclaration,
  installed: typeof installedProviderHostedTemplate = installedProviderHostedTemplate) {
  const reference = declaration.credential;
  const refuse = (): never => { throw new OperatorCredentialError('provider credential requires an exact admitted API origin, compatible native auth and one unambiguous credential slot without account bindings'); };
  if (reference === undefined || !('provider' in reference)) return refuse();
  const deployments = deploymentsOf(input);
  if (declaration.provider !== undefined) {
    try {
      const template = providerHostedTemplate(deployments, declaration.provider, declaration.protocol);
      const binding = providerHostedTemplateIdentity(template);
      if (reference.provider === declaration.provider && declaration.baseUrl === template.deployment.providerApiOrigin
        && binding === providerHostedTemplateIdentity(installed(declaration.provider, declaration.protocol))) {
        return { ...template, binding: `provider:${contentDigest('operator-provider-credential.v1', binding)}` };
      }
    } catch { /* The active and installed authorities must agree. */ }
    throw new OperatorCredentialError('provider credential requires a matching installed and active provider API');
  }
  // Requiring the base itself to be the reviewed API origin also excludes
  // attacker-selected paths on shared frontends. Custom transports append the native route.
  const matches = deployments.filter((deployment) => deployment.enabled && deployment.providerId === reference.provider
    && deployment.providerApiOrigin === declaration.baseUrl
    && deployment.operations.some((operation) => operation.providerDialectId === declaration.protocol));
  if (matches.length === 0) return refuse();
  const identities = new Set<string>();
  for (const deployment of matches) {
    if (deployment.credentialResolverRef.kind !== 'environment' || deployment.credentialResolverRef.reference.startsWith('TOKEDEX_')
      || deployment.credentialResolverRef.reference.startsWith('AA_ROUTER_') || deployment.nativeTransport !== undefined
      || Object.keys(deployment.slots ?? {}).length > 0 || Object.keys(deployment.slotResolverRefs ?? {}).length > 0
      || deployment.operations.filter((operation) => operation.providerDialectId === declaration.protocol).some((operation) => !compatible(operation))) return refuse();
    identities.add(JSON.stringify([deployment.providerTenantId, deployment.credentialResolverRef]));
  }
  if (identities.size !== 1) return refuse();
  const deployment = matches[0]!;
  const operation = deployment.operations.find((operation) => operation.providerDialectId === declaration.protocol)!;
  const binding = contentDigest('operator-provider-credential.v1', {
    provider: reference.provider, origin: declaration.baseUrl, protocol: declaration.protocol,
    providerTenantId: deployment.providerTenantId, credential: deployment.credentialResolverRef,
  });
  return { deployment, operation, binding: `provider:${binding}` };
}

/** One catalogue as the build that installed it would judge custom models against it. */
export interface ProviderCredentialSide {
  readonly input: unknown;
  readonly installed: typeof installedProviderHostedTemplate;
}

/**
 * The custom models on a catalogue provider's API and key that `stored` admits and `candidate` refuses, with the
 * candidate's reason, by the runtime's own check.
 */
export function customModelsLosingProviderAccess(customModels: readonly unknown[], stored: ProviderCredentialSide, candidate: ProviderCredentialSide) {
  return customModels.flatMap((entry) => {
    const provider = operatorDeclarationProvider(entry);
    let serverUrl: ProviderDeclaration | undefined;
    if (provider === undefined) {
      const declaration = narrowOperatorDeclaration(entry);
      if (typeof declaration === 'string' || declaration.credential === undefined || !('provider' in declaration.credential)) return [];
      serverUrl = declaration;
    }
    // A provider-hosted model takes its API origin and protocol from its provider's hosted template, as narrowing
    // does on the build that installed each catalogue; a side without the template refuses it.
    const refusal = (side: ProviderCredentialSide): string | undefined => {
      let declaration = serverUrl;
      if (declaration === undefined) {
        try {
          const template = side.installed(provider!, (entry as { readonly protocol?: ProviderHostedProtocol }).protocol);
          declaration = { provider: provider!, protocol: template.protocol, baseUrl: template.deployment.providerApiOrigin, credential: { provider: provider! } };
        } catch (error) { if (error instanceof ProviderHostedError) return error.message; throw error; }
      }
      try { resolveOperatorProviderCredential(side.input, declaration, side.installed); return undefined; }
      catch (error) { if (error instanceof OperatorCredentialError) return error.message; throw error; }
    };
    if (refusal(stored) !== undefined) return [];
    const reason = refusal(candidate);
    const publicModelId = (entry as { readonly publicModelId: string }).publicModelId;
    return reason === undefined ? [] : [{ publicModelId, reason }];
  }).sort((left, right) => left.publicModelId.localeCompare(right.publicModelId));
}

const NO_ENABLED_KEY = 'No enabled provider key is available in the selected workspace; disabled or foreign-workspace keys cannot authorize qualification.';
const INVALID_SETTINGS = 'The provider account settings are missing or invalid; configure them before adding a custom model.';

/** Read workspace readiness without opening a credential. */
export function operatorProviderEligibility(input: unknown, declaration: ProviderDeclaration,
  tenantId: string, authentication: CompiledAuthenticationResolver, workspaceIds: readonly string[] = [], workspaceId?: string, slots?: CompiledSlotResolver) {
  const resolved = resolveOperatorProviderCredential(input, declaration);
  const identity = { tenantId, deployment: resolved.deployment };
  let workspaceDependent = false;
  if (resolved.deployment.slots !== undefined) {
    try { resolveCompiledEndpoint(identity, slots); }
    catch { return { ...resolved, workspaceDependent, unavailable: 'settings' as const, unavailableReason: INVALID_SETTINGS }; }
  }
  let selected;
  if (authentication.candidates !== undefined) {
    try { selected = authentication.candidates(identity, undefined); } catch { workspaceDependent = true; }
    const scopes = workspaceId === undefined ? workspaceIds : [workspaceId];
    const selections = selected === undefined ? scopes.flatMap((scope) => {
      try { return [authentication.candidates!(identity, scope)]; } catch { return []; }
    }) : [selected];
    if (!selections.some((selection) => selection.candidates.some((candidate) => candidate.enabled))) {
      return { ...resolved, workspaceDependent, unavailable: 'no-enabled-key' as const, unavailableReason: NO_ENABLED_KEY };
    }
  }
  return { ...resolved, workspaceDependent, ...(!authentication.isReady(identity)
    ? { unavailable: 'not-ready' as const, unavailableReason: 'No ready provider credential is available for this binding.' } : {}) };
}

export function assertOperatorProviderEligible(input: unknown, declaration: ProviderDeclaration,
  tenantId: string, authentication: CompiledAuthenticationResolver, workspaceIds: readonly string[] = [], workspaceId?: string, slots?: CompiledSlotResolver) {
  const eligibility = operatorProviderEligibility(input, declaration, tenantId, authentication, workspaceIds, workspaceId, slots);
  if (eligibility.unavailableReason !== undefined) throw new OperatorCredentialError(eligibility.unavailableReason);
  return eligibility;
}

/**
 * Every catalogue provider, as a choice for a provider-hosted custom
 * model: the APIs whose key is ready to host one, and why none is when none
 * is. Key readiness is read from metadata (readiness and candidates), never by
 * opening a credential. A scope, when given, is final.
 */
export function customModelProviderChoices(input: unknown, tenantId: string, authentication: CompiledAuthenticationResolver,
  labels: ReadonlyMap<string, string>, workspaceId?: string, workspaceIds: readonly string[] = [], slots?: CompiledSlotResolver): readonly CustomModelProviderChoice[] {
  const deployments = deploymentsOf(input);
  // One row per catalogue provider, including one this gateway serves nothing from.
  const providers = [...new Set([...labels.keys(), ...deployments.map((deployment) => deployment.providerId)])];
  return providers.map((providerId): CustomModelProviderChoice => {
    const label = labels.get(providerId) ?? providerId;
    if (!deployments.some((deployment) => deployment.providerId === providerId && deployment.enabled)) {
      return { providerId, label, protocols: [], workspaceDependent: false, unavailableReason: `A custom model can't use ${label}: this gateway serves nothing from it.` };
    }
    const protocols = providerHostedProtocols(deployments, providerId);
    const cannot = providerHostedUnavailableReason(deployments, providerId);
    if (cannot !== undefined) return { providerId, label, protocols, workspaceDependent: false, unavailableReason: `A custom model can't use ${label} yet: ${cannot}.` };
    // Each API is checked on its own key: two APIs of one provider may hold different ones.
    const checked = protocols.map((protocol) => {
      const template = providerHostedTemplate(deployments, providerId, protocol);
      try {
        const { workspaceDependent, unavailable } = operatorProviderEligibility(input,
          { provider: providerId, credential: { provider: providerId }, baseUrl: template.deployment.providerApiOrigin, protocol }, tenantId, authentication, workspaceIds, workspaceId, slots);
        const reason = unavailable === undefined ? undefined : {
          'no-enabled-key': `No enabled ${label} key is available${workspaceId === undefined ? '' : ' in this workspace'}.`,
          'not-ready': `No ${label} key is connected; add one on Providers first.`,
          'settings': INVALID_SETTINGS,
        }[unavailable];
        return { protocol, workspaceDependent, reason };
      } catch (error) {
        if (!(error instanceof OperatorCredentialError)) throw error;
        return { protocol, workspaceDependent: false, reason: error.message };
      }
    });
    const ready = checked.filter((entry) => entry.reason === undefined).map((entry) => entry.protocol);
    const workspaceDependent = checked.some((entry) => entry.workspaceDependent);
    const defaultProtocol = ready.length > 1 ? defaultHostedProtocol(ready) : undefined;
    return ready.length > 0 ? { providerId, label, protocols: ready, ...(defaultProtocol === undefined ? {} : { defaultProtocol }), workspaceDependent }
      : { providerId, label, protocols, workspaceDependent, unavailableReason: checked[0]!.reason! };
  }).sort((left, right) => left.label.localeCompare(right.label));
}

/** Resolve a dedicated endpoint pool or delegate to the same reviewed binding as a catalogue request. */
export function operatorProviderAuthentication(authority: OperatorAuthority<AdmittedOperatorModel>, reviewed: unknown, tenantId: string,
  authentication: CompiledAuthenticationResolver, workspaceIds: readonly string[] = [], slots?: CompiledSlotResolver,
  { dedicated, qualification, pooledReferences }: {
    readonly dedicated?: EndpointKeyPools;
    readonly qualification?: QualificationPoolCredential;
    readonly pooledReferences?: ReadonlySet<string>;
  } = {}): CompiledAuthenticationResolver {
  const declarationFor = (identity: CompiledBindingIdentity) => {
    const entry = authority.deployments.get(identity.deployment.deploymentId);
    if (identity.tenantId !== OPERATOR_TENANT_ID || entry === undefined) throw new OperatorCredentialError('provider credential is outside this operator authority');
    return entry.model.declaration;
  };
  const eligibility = (declaration: OperatorModelDeclaration, workspaceId?: string) =>
    operatorProviderEligibility(reviewed, declaration, tenantId, authentication, workspaceIds, workspaceId, slots);
  const bound = (resolved: ReturnType<typeof eligibility>) => {
    if (resolved.unavailableReason !== undefined) throw new OperatorCredentialError(resolved.unavailableReason);
    return { ...resolved, identity: { tenantId, deployment: resolved.deployment } };
  };
  const binding = (identity: CompiledBindingIdentity) => bound(eligibility(declarationFor(identity)));
  const pool = (declaration: OperatorModelDeclaration) => declaration.credential !== undefined && 'pool' in declaration.credential
    ? dedicated?.lookup(declaration) : undefined;
  const withPin = (selected: CompiledCredentialCandidates, workspaceId: string | undefined): CompiledCredentialCandidates => {
    if (qualification === undefined) return selected;
    return { ...selected, candidates: workspaceId === qualification.workspaceId
      ? selected.candidates.filter((candidate) => candidate.enabled && qualificationPoolKeyIdentity(candidate) === qualification.identity) : [] };
  };
  return {
    credentialAffinity: (identity) => {
      const declaration = declarationFor(identity);
      const credential = declaration.credential;
      return credential !== undefined && ('pool' in credential || ('provider' in credential
        && pooledReferences?.has(resolveOperatorProviderCredential(reviewed, declaration).deployment.credentialResolverRef.reference) === true)) ? 'require-lease' : false;
    },
    resolve: (identity) => { const resolved = binding(identity); return authentication.resolve(resolved.identity, resolved.operation); },
    isReady: (identity) => { try {
      const declaration = declarationFor(identity);
      const endpointPool = pool(declaration);
      return endpointPool === undefined ? authentication.isReady(binding(identity).identity) : dedicated!.eligible(endpointPool, qualification?.workspaceId);
    } catch { return false; } },
    ...(authentication.candidates === undefined && (dedicated?.names.size ?? 0) === 0 ? {} : { candidates: (identity, workspaceId) => {
      const declaration = declarationFor(identity);
      const endpointPool = pool(declaration);
      if (endpointPool !== undefined) return withPin(dedicated!.candidates(endpointPool, workspaceId), workspaceId);
      const scoped = eligibility(declaration, workspaceId);
      // A declared workspace with no enabled key of its own has no candidates, like
      // any deployment without a usable key: discovery leaves the model out and
      // inference refuses it as unavailable. An undeclared workspace still fails closed.
      if (workspaceId !== undefined && workspaceIds.includes(workspaceId) && scoped.unavailableReason === NO_ENABLED_KEY) return { strategy: 'fill-first' as const, pooled: false, candidates: [] };
      const resolved = bound(scoped);
      const selected = authentication.candidates?.(resolved.identity, workspaceId) ?? {
        strategy: 'fill-first' as const, pooled: false, candidates: [{
          candidateId: resolved.deployment.credentialResolverRef.reference, origin: 'global' as const, healthGeneration: 0, enabled: true as const,
          authorizer: () => authentication.resolve(resolved.identity, resolved.operation),
        }],
      };
      return { ...selected, candidates: withPin(selected, workspaceId).candidates.map((candidate) => candidate.enabled
        ? { ...candidate, ...(declaration.provider === undefined && pooledReferences?.has(resolved.deployment.credentialResolverRef.reference) === true
          ? { credentialVersion: contentDigest('operator-borrowed-pool-key.v1', [resolved.binding, candidate.credentialVersion ?? null]) } : {}),
          authorizer: () => candidate.authorizer(resolved.operation) } : candidate) };
    } } satisfies Pick<CompiledAuthenticationResolver, 'candidates'>),
  };
}

/** Slot values stay in the reviewed resolver and are addressed by the original binding. */
export function operatorProviderSlots(authority: OperatorAuthority<AdmittedOperatorModel>, reviewed: unknown, tenantId: string, slots: CompiledSlotResolver): CompiledSlotResolver {
  const bindings = new Map([...authority.deployments].flatMap(([deploymentId, entry]) => entry.template === undefined || entry.template.deployment.slots === undefined ? []
    : [[deploymentId, resolveOperatorProviderCredential(reviewed, entry.model.declaration).deployment] as const]));
  return {
    resolve: (identity, reference) => {
      const deployment = identity.tenantId === OPERATOR_TENANT_ID ? bindings.get(identity.deployment.deploymentId) : undefined;
      return deployment === undefined ? undefined : slots.resolve({ tenantId, deployment }, reference);
    },
  };
}
