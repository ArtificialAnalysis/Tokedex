// Admin editing of operator-declared (unreviewed) models. An edit checks only
// the entry it adds, and goes through the same admin publication as alias
// edits. Stored entries are inspected independently at load and remain
// removable even when their declaration no longer passes admission.

import { GatewayError, type EnvSource } from '@tokedex/engine';
import { OPERATOR_CLIENT_DIALECTS } from '@tokedex/custom-models';
import { CatalogueArtifactSchema } from '@tokedex/provider-configuration';
import { createReviewedAuthenticationFromStore, createReviewedProviderSlotsFromStore, type CompiledGatewayFromStoreOptions } from './from-store.js';
import { assertOperatorProviderEligible, customModelProviderChoices, resolveOperatorProviderCredential, type CustomModelProviderChoice } from './operator/provider-credentials.js';
import { compilePriceCard, nanoFromPicoCeil, priceUsage } from '@tokedex/provider-configuration/pricing';
import { qualificationInputBounds } from './operator/qualification-suite.js';
import type { StoreState } from '../config/store-state.js';
import { storeRevisionIdentity } from '../config/store-state.js';
import { isObject } from '../config/parse.js';
import { adminClaimedAddresses, authoringDigest, publicationBindingDigest, servedPublicModelIds } from './admin-configuration.js';
import { assertCustomMembersDeclared, createAdmittedAdminConfiguration, resolveAdminState, routersNamingCustomModel, type AdminInstalledAuthority } from './admin-lifecycle.js';
import { narrowTenantConfiguration } from './group-authoring.js';
import { finishOperatorQualification, operatorCredentialBinding, operatorDeclarationRevision, startOperatorQualification, type OperatorQualification } from './operator/qualification-state.js';
import { operatorPublicRouteId } from './operator/route-id.js';
import { OperatorCredentialError } from './operator/credentials.js';
import { createEndpointKeyPools, NO_ENABLED_POOL_KEY, qualificationPoolKeyIdentity, type CustomModelPoolChoice, type QualificationPoolCredential } from './operator/endpoint-key-pools.js';
import {
  OperatorDeclarationError,
  admitOperatorAddresses,
  narrowOperatorDeclarations,
  narrowOperatorDeclaration,
  operatorDeclarationConflict,
  operatorDeclarationProvider,
  operatorQualificationProtocol,
  publicModelIdKey,
  storedOperatorDeclaration,
  storedOperatorModelId,
  type AdmittedOperatorModel,
  type OperatorDeclarationContext,
  type OperatorDeclaredPrice,
  type OperatorModelDeclaration,
  type OperatorModelProblem,
} from './operator/declarations.js';

export interface AdminCustomModelView {
  readonly publicModelId: string;
  readonly provider?: string;
  readonly entryIndex: number;
  readonly entryRevision: string;
  readonly baseUrl?: string;
  /**
   * A server model that reads a catalogue provider's key must name that
   * provider's exact API address, a public catalogue fact; an edit re-enters it.
   */
  readonly providerApiOrigin?: string;
  readonly upstreamModelId?: string;
  readonly protocol?: string;
  readonly implicitProtocol?: boolean;
  readonly messages?: { readonly apiVersion: string; readonly maxOutputTokens: number };
  readonly headers?: OperatorModelDeclaration['headers'];
  readonly sessionHeader?: string;
  readonly price?: OperatorDeclaredPrice;
  /** Conservative fixed-suite cost at the declaration's rates, not a vendor invoice. */
  readonly qualificationEstimateUsd?: string;
  readonly revision?: string;
  readonly qualification?: Pick<OperatorQualification, 'status' | 'runId' | 'completedAt' | 'checks' | 'failure' | 'failedCheck'>;
  readonly credential?: OperatorModelDeclaration['credential'];
  readonly listed?: boolean;
  readonly problem?: {
    readonly code: 'invalid_declaration';
    readonly message: string;
    /** Static shape-check diagnostic, never a message or field copied from the stored entry. */
    readonly declarationReason: string;
  };
}

export interface AdminCustomModelManager {
  /** Startup configuration; the admin API can read it, never change it. */
  readonly policy: OperatorDeclarationContext['policy'];
  /** Where a declared credential may be read from; custody only where the gateway keeps it. */
  readonly credentialSources: readonly ('environment' | 'custody')[];
  providers(state: StoreState, workspaceId?: string): readonly CustomModelProviderChoice[];
  pools(workspaceId?: string): readonly CustomModelPoolChoice[];
  assertProviderCredential(state: StoreState, declaration: OperatorModelDeclaration, workspaceId?: string): void;
  credentialBinding(state: StoreState, declaration: OperatorModelDeclaration, env: EnvSource): string;
  qualificationCredential(state: StoreState, declaration: OperatorModelDeclaration, workspaceId: string, pin?: QualificationPoolCredential): QualificationPoolCredential | undefined;
  list(state: StoreState): readonly AdminCustomModelView[];
  add(state: StoreState, declaration: unknown): StoreState;
  replace(state: StoreState, publicModelId: string, revision: string, declaration: unknown, provider?: string): StoreState;
  setListed(state: StoreState, publicModelId: string, listed: boolean, expectedListed: boolean): StoreState;
  /** Control-service-only transitions. HTTP callers cannot submit qualification evidence. */
  startQualification(state: StoreState, publicModelId: string, input: Parameters<typeof startOperatorQualification>[1], provider?: string): StoreState;
  finishQualification(state: StoreState, publicModelId: string, input: Parameters<typeof finishOperatorQualification>[1], provider?: string): StoreState;
  /** Single-writer boot only: a previous process's in-flight suite is never resumable evidence. */
  interruptQualifications(state: StoreState, completedAt: number): StoreState;
  remove(state: StoreState, publicModelId: string, provider?: string, revision?: string): StoreState;
  removeEntry(state: StoreState, index: number, revision: string): StoreState;
}

export function customModelMemberIndex(entries: readonly unknown[], publicModelId: string, provider?: string): number {
  const matching = entries.flatMap((entry, index) => storedOperatorModelId(entry) === publicModelId
    && (provider === undefined || operatorDeclarationProvider(entry) === provider) ? [index] : []);
  if (matching.length > 1) throw new GatewayError('BadRequest', 'custom model has several declarations; choose its provider');
  return matching[0] ?? -1;
}

export function createAdminCustomModelManager(
  installed: AdminInstalledAuthority,
  options: Omit<OperatorDeclarationContext, 'custody' | 'providerCredential'> & { readonly custody?: boolean;
    readonly providerCredentials?: Omit<CompiledGatewayFromStoreOptions, 'state' | 'authority'> },
): AdminCustomModelManager {
  const manifest = options.providerCredentials?.providerKeyPools;
  const endpointPools = createEndpointKeyPools(manifest, options.providerCredentials?.baseEnv ?? {}, options.policy, options.reservedCredentialNames);
  const context: OperatorDeclarationContext = { ...options, custody: options.custody ?? true,
    reservedCredentialNames: new Set([...options.reservedCredentialNames, ...endpointPools.names]) };
  const connectionFor = (state: StoreState) => ({ baseEnv: {}, ...options.providerCredentials, state, authority: resolveAdminState(state, installed) });
  const assertProviderCredential = (state: StoreState, declaration: OperatorModelDeclaration, workspaceId?: string) => {
    const credential = declaration.credential;
    if (credential !== undefined && 'pool' in credential) {
      if (!endpointPools.eligible(endpointPools.lookup(declaration), workspaceId)) throw new OperatorCredentialError(NO_ENABLED_POOL_KEY);
      return;
    }
    if (credential === undefined || !('provider' in credential)) return;
    const connection = connectionFor(state);
    const { authority } = connection;
    assertOperatorProviderEligible(authority.input, declaration, authority.tenantId,
      createReviewedAuthenticationFromStore(connection),
      options.providerCredentials?.providerKeyPools?.workspaces.map((workspace) => workspace.id) ?? [], workspaceId,
      createReviewedProviderSlotsFromStore(connection));
  };
  const publish = (state: StoreState, kept: readonly unknown[], added?: { readonly declaration: unknown }): StoreState => {
    resolveAdminState(state, installed);
    const admin = state.adminConfiguration!;
    if (authoringDigest(installed.authoring) !== admin.publication.baselineDigest) {
      throw new GatewayError('BadRequest', 'stored catalogue differs from this build; run tokedex-gateway catalogue preview, then catalogue apply --acknowledge <reviewDigest> from its output, before editing operator intent');
    }
    const admitted = added === undefined ? undefined : admitAddedModel(added.declaration, kept, { ...context,
      providerCredential: (declaration) => { assertProviderCredential(state, declaration); },
    });
    const next = admitted === undefined ? kept : [...kept, storedOperatorDeclaration(admitted.declaration)];
    const remaining = new Set(next.flatMap((entry) => storedOperatorModelId(entry) ?? []).map(publicModelIdKey));
    const removedRoutes = new Set<string>();
    for (const publicModelId of new Set(current(state).flatMap((entry) => storedOperatorModelId(entry) ?? []))) {
      if (remaining.has(publicModelIdKey(publicModelId))) continue;
      const routers = routersNamingCustomModel(admin.aliases, publicModelId);
      if (routers.length > 0) {
        throw new GatewayError('BadRequest', `custom model ${JSON.stringify(publicModelId.slice(0, 128))} is a member of router ${routers.map((id) => JSON.stringify(id.slice(0, 128))).join(', ')}; remove it from the router first`);
      }
      for (const dialect of OPERATOR_CLIENT_DIALECTS) removedRoutes.add(operatorPublicRouteId(publicModelId, dialect));
    }
    const aliases = removedRoutes.size === 0 ? admin.aliases : { ...admin.aliases,
      sourceEdits: Object.fromEntries(Object.entries(admin.aliases.sourceEdits).filter(([routeId]) => !removedRoutes.has(routeId))) };
    assertCustomMembersDeclared(aliases, next);
    const generated = createAdmittedAdminConfiguration(installed, aliases, next);
    if (admitted !== undefined) {
      // Loading would disable a model the address table already claims; refuse it here instead.
      const served = servedPublicModelIds(narrowTenantConfiguration(generated.compiledAuthoring.tenantConfiguration));
      const { disabled } = admitOperatorAddresses([admitted], adminClaimedAddresses(served, aliases));
      if (disabled.length > 0) throw refusal(disabled, kept.length);
    }
    return {
      ...state,
      adminConfiguration: generated.adminConfiguration,
      compiledAuthoring: generated.compiledAuthoring,
    };
  };
  const current = (state: StoreState): readonly unknown[] => state.adminConfiguration?.customModels ?? [];
  const update = (state: StoreState, publicModelId: string, provider: string | undefined, transform: (declaration: OperatorModelDeclaration) => OperatorModelDeclaration): StoreState => {
    const entries = current(state);
    const index = customModelMemberIndex(entries, publicModelId, provider);
    if (index < 0) throw new GatewayError('NotFound', 'custom model does not exist');
    const declaration = narrowOperatorDeclaration(entries[index]);
    if (typeof declaration === 'string') throw new GatewayError('BadRequest', invalidStoredDeclaration(declaration));
    const next = storedOperatorDeclaration(transform(declaration));
    return publish(state, entries.map((entry, position) => position === index ? next : entry));
  };
  const providers = (state: StoreState, workspaceId?: string) => {
    if (options.providerCredentials === undefined) return [];
    const authority = resolveAdminState(state, installed);
    const labels = new Map(CatalogueArtifactSchema.parse(state.compiledAuthoring?.catalogue ?? installed.authoring.catalogue).providers.map((provider) => [provider.providerId, provider.displayName]));
    const connection = { ...options.providerCredentials, state, authority };
    return customModelProviderChoices(authority.input, authority.tenantId,
      createReviewedAuthenticationFromStore(connection), labels, workspaceId,
      options.providerCredentials.providerKeyPools?.workspaces.map((workspace) => workspace.id) ?? [], createReviewedProviderSlotsFromStore(connection));
  };
  const authored = (state: StoreState, declaration: unknown, peers: readonly unknown[], requiredPriceIndex?: number): unknown => {
    if (typeof declaration === 'object' && declaration !== null && Object.hasOwn(declaration, 'qualification')) throw new GatewayError('BadRequest', 'qualification evidence is server-owned');
    // The active gateway may only have credentials for a subset of the installed
    // APIs. Use the same ready choices advertised to the CLI and dashboard.
    if (isObject(declaration) && typeof declaration['provider'] === 'string' && declaration['protocol'] === undefined) {
      const provider = declaration['provider'];
      const choice = providers(state).find((entry) => entry.providerId === provider);
      // A sole ready API can differ from the installed default. With several,
      // keep Automatic unset so a later catalogue can offer a better API.
      if (choice?.protocols.length === 1 && choice.protocols[0] !== 'anthropic.messages') {
        declaration = { ...declaration, protocol: choice.protocols[0] };
      }
    }
    const narrowed = narrowOperatorDeclaration(declaration);
    // Preserve the common admission diagnostic for malformed declarations.
    if (typeof narrowed === 'string') return declaration;
    if (requiredPriceIndex !== undefined && narrowed.price === undefined) {
      const subject = narrowed.provider === undefined ? 'a new custom model' : 'this provider';
      throw new OperatorDeclarationError([{ index: requiredPriceIndex, publicModelId: narrowed.publicModelId, code: 'invalid_declaration',
        message: `price is required for ${subject}. Supply input and output rates or declare it explicitly free.` }]);
    }
    // A provider-hosted model serves without a test, so it carries no pending one.
    if (narrowed.provider === undefined) return { ...narrowed, qualification: { status: 'pending' } };
    if (!isObject(declaration) || declaration['listed'] !== undefined) return storedOperatorDeclaration(narrowed);
    const peer = peers.find((entry) => storedOperatorModelId(entry) === narrowed.publicModelId && operatorDeclarationProvider(entry) !== undefined);
    const existing = narrowOperatorDeclaration(peer);
    return storedOperatorDeclaration(typeof existing === 'string' ? narrowed : { ...narrowed, listed: existing.listed });
  };
  return {
    policy: context.policy,
    assertProviderCredential,
    credentialSources: context.custody ? ['environment', 'custody'] : ['environment'],
    pools: endpointPools.choices,
    providers,
    credentialBinding: (state, declaration, env) => operatorCredentialBinding(declaration, state, env,
      () => declaration.credential !== undefined && 'pool' in declaration.credential ? endpointPools.binding(declaration)
        : resolveOperatorProviderCredential(resolveAdminState(state, installed).input, declaration).binding),
    qualificationCredential: (state, declaration, workspaceId, pin) => {
      const credential = declaration.credential;
      if (credential === undefined || manifest === undefined) return undefined;
      const selected = (() => {
        if ('pool' in credential) return endpointPools.candidates(endpointPools.lookup(declaration), workspaceId);
        if (!('provider' in credential)) return undefined;
        const connection = connectionFor(state);
        const { authority } = connection;
        const { deployment } = resolveOperatorProviderCredential(authority.input, declaration);
        if (!manifest.slots.some(({ slot }) => slot === deployment.credentialResolverRef.reference)) return undefined;
        return createReviewedAuthenticationFromStore(connection).candidates!({ tenantId: authority.tenantId, deployment }, workspaceId);
      })();
      if (selected === undefined) return undefined;
      const enabled = selected.candidates.find((candidate) => candidate.enabled
        && (pin === undefined || (pin.workspaceId === workspaceId && pin.identity === qualificationPoolKeyIdentity(candidate))));
      if (enabled === undefined) throw new OperatorCredentialError(NO_ENABLED_POOL_KEY);
      return { workspaceId, identity: qualificationPoolKeyIdentity(enabled) };
    },
    list: (state) => current(state).map((entry, entryIndex) => {
      const declaration = narrowOperatorDeclaration(entry);
      if (typeof declaration === 'string') return {
        publicModelId: storedOperatorModelId(entry) ?? `invalid entry ${entryIndex + 1}`, entryIndex, entryRevision: storeRevisionIdentity(state),
        problem: { code: 'invalid_declaration' as const, message: invalidStoredDeclaration(declaration), declarationReason: declaration },
      };
      let origin = 'invalid URL';
      try { origin = new URL(declaration.baseUrl).origin; } catch { /* Invalid stored URLs remain removable. */ }
      // A model from a provider reads that provider's key, which `provider` already names.
      const { qualification, ...view } = declaration;
      const { credential: _credential, ...hosted } = view;
      const safe = declaration.provider === undefined ? view : hosted;
      const maximumOutputTokens = Math.min(128, declaration.messages?.maxOutputTokens ?? 128);
      const card = declaration.price === undefined ? undefined : compilePriceCard('free' in declaration.price ? { input: '0', output: '0' } : declaration.price);
      const estimateNano = card === undefined ? undefined : qualificationInputBounds({ ...declaration, protocol: operatorQualificationProtocol(declaration), maximumOutputTokens })
        .reduce((total, inputTokens) => total + nanoFromPicoCeil(priceUsage({ inputTokens, outputTokens: maximumOutputTokens }, card)), 0n);
      const borrowed = declaration.provider === undefined && declaration.credential !== undefined && 'provider' in declaration.credential;
      return { ...safe, baseUrl: origin, ...(borrowed ? { providerApiOrigin: declaration.baseUrl } : {}), entryIndex, entryRevision: storeRevisionIdentity(state), revision: operatorDeclarationRevision(declaration),
        ...(estimateNano === undefined ? {} : { qualificationEstimateUsd: `${estimateNano / 1_000_000_000n}.${(estimateNano % 1_000_000_000n).toString().padStart(9, '0')}` }),
        // A provider-hosted model serves without a test; it shows one only if someone ran it.
        ...(declaration.provider !== undefined && qualification === undefined ? {} : { qualification: qualification === undefined ? { status: 'pending' as const } : { status: qualification.status,
          ...(qualification.runId === undefined ? {} : { runId: qualification.runId }),
          ...(qualification.completedAt === undefined ? {} : { completedAt: qualification.completedAt }),
          ...(qualification.checks === undefined ? {} : { checks: qualification.checks }),
          ...(qualification.failedCheck === undefined ? {} : { failedCheck: qualification.failedCheck }),
          ...(qualification.failure === undefined ? {} : { failure: qualification.failure }) } }) };
    }),
    add: (state, declaration) => {
      const entries = current(state);
      return publish(state, entries, { declaration: authored(state, declaration, entries, entries.length) });
    },
    replace: (state, publicModelId, revision, declaration, provider) => {
      const entries = current(state);
      const index = customModelMemberIndex(entries, publicModelId, provider);
      if (index < 0) throw new GatewayError('NotFound', 'custom model does not exist');
      const previous = entries[index];
      const old = narrowOperatorDeclaration(previous);
      if (typeof old === 'string') throw new GatewayError('BadRequest', invalidStoredDeclaration(old));
      if (operatorDeclarationRevision(old) !== revision) throw new GatewayError('BadRequest', 'custom model declaration changed; reload before editing');
      if (storedOperatorModelId(declaration) !== publicModelId) throw new GatewayError('BadRequest', 'an edit keeps the existing public model ID');
      if (old.provider !== operatorDeclarationProvider(declaration)) throw new GatewayError('BadRequest', 'an edit keeps the existing provider; add another provider separately');
      if (old.provider !== undefined && isObject(declaration) && declaration['listed'] !== undefined && declaration['listed'] !== old.listed) {
        throw new GatewayError('BadRequest', 'change discovery visibility on the model');
      }
      const requiredPriceIndex = old.provider !== undefined && old.price !== undefined ? index : undefined;
      return publish(state, entries.filter((_, position) => position !== index), { declaration: authored(state, declaration, [previous], requiredPriceIndex) });
    },
    setListed: (state, publicModelId, listed, expectedListed) => {
      const entries = current(state);
      let found = false;
      const next = entries.map((entry) => {
        if (storedOperatorModelId(entry) !== publicModelId || operatorDeclarationProvider(entry) === undefined) return entry;
        const declaration = narrowOperatorDeclaration(entry);
        if (typeof declaration === 'string') throw new GatewayError('BadRequest', invalidStoredDeclaration(declaration));
        if (declaration.listed !== expectedListed) throw new GatewayError('BadRequest', 'custom model visibility changed; reload before editing');
        if (declaration.qualification?.status === 'testing') throw new GatewayError('BadRequest', 'custom model qualification is running; retry after it finishes');
        found = true;
        return storedOperatorDeclaration({ ...declaration, listed });
      });
      if (!found) throw new GatewayError('NotFound', 'provider-hosted custom model does not exist');
      return publish(state, next);
    },
    startQualification: (state, id, input, provider) => update(state, id, provider, (declaration) => startOperatorQualification(declaration, input)),
    finishQualification: (state, id, input, provider) => update(state, id, provider, (declaration) => finishOperatorQualification(declaration, input)),
    interruptQualifications: (state, completedAt) => {
      let changed = false;
      const entries = current(state).map((entry) => {
        const declaration = narrowOperatorDeclaration(entry);
        const evidence = typeof declaration === 'string' ? undefined : declaration.qualification;
        if (typeof declaration === 'string' || evidence?.status !== 'testing' || evidence.runId === undefined || evidence.credentialBinding === undefined) return entry;
        changed = true;
        return storedOperatorDeclaration(finishOperatorQualification(declaration, { runId: evidence.runId, credentialBinding: evidence.credentialBinding, completedAt, failure: 'interrupted' }));
      });
      if (!changed) return state;
      // Evidence-only recovery must not re-author against an installed catalogue
      // that startup rejected. Verify the saved authority, then bind only the
      // changed evidence to its existing admitted publication.
      resolveAdminState(state, installed);
      const admin = state.adminConfiguration!;
      const { bindingDigest: _bindingDigest, ...publication } = admin.publication;
      return { ...state, adminConfiguration: { ...admin, customModels: entries, publication: { ...publication,
        bindingDigest: publicationBindingDigest({ ...publication, aliases: admin.aliases, customModels: entries }),
      } } };
    },
    remove: (state, publicModelId, provider, revision) => {
      const existing = current(state);
      const index = customModelMemberIndex(existing, publicModelId, provider);
      if (index < 0) throw new GatewayError('NotFound', 'custom model does not exist');
      const declaration = narrowOperatorDeclaration(existing[index]);
      if (revision !== undefined && (typeof declaration === 'string' || operatorDeclarationRevision(declaration) !== revision)) {
        throw new GatewayError('BadRequest', 'custom model declaration changed; reload before removing');
      }
      const remaining = existing.filter((_, position) => position !== index);
      return publish(state, remaining);
    },
    removeEntry: (state, index, revision) => {
      if (revision !== storeRevisionIdentity(state)) throw new GatewayError('BadRequest', 'custom model entries changed; reload before removing an entry');
      const existing = current(state);
      if (!Number.isSafeInteger(index) || index < 0 || index >= existing.length) throw new GatewayError('NotFound', 'custom model entry does not exist');
      return publish(state, existing.filter((_, position) => position !== index));
    },
  };
}

function invalidStoredDeclaration(declarationReason: string): string {
  return `stored declaration is invalid: ${declarationReason}; remove it, then declare it again with a protocol`;
}

/** A refusal of the entry being added, reported at the position it would take in the list. */
function refusal(problems: readonly OperatorModelProblem[], index: number): OperatorDeclarationError {
  return new OperatorDeclarationError(problems.map((problem) => ({ ...problem, index })));
}

/** Apply the declaration rules to the one entry being added, including its id against the stored ones. */
function admitAddedModel(added: unknown, stored: readonly unknown[], context: OperatorDeclarationContext): AdmittedOperatorModel {
  let model: AdmittedOperatorModel;
  try {
    model = narrowOperatorDeclarations([added], context)[0]!;
  } catch (error) {
    if (!(error instanceof OperatorDeclarationError)) throw error;
    throw refusal(error.problems, stored.length);
  }
  const { publicModelId } = model.declaration;
  for (const declaration of stored) {
    const id = storedOperatorModelId(declaration);
    if (id === undefined || publicModelIdKey(id) !== publicModelIdKey(publicModelId)) continue;
    const existing = narrowOperatorDeclaration(declaration);
    const conflict = typeof existing === 'string' ? `publicModelId ${publicModelId} already has an invalid declaration` : operatorDeclarationConflict(existing, model.declaration);
    if (conflict !== undefined) throw refusal([{ index: stored.length, publicModelId, code: 'duplicate_public_model_id', message: conflict }], stored.length);
  }
  return model;
}
