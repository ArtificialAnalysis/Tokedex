import { isDeepStrictEqual } from 'node:util';
import { GatewayError, isGatewayError } from '@tokedex/engine';
import { providerHostedClientDialects } from '@tokedex/custom-models';
import { contentDigest, privateCopy, type CompiledProviderConfiguration, type JsonValue } from '@tokedex/provider-configuration';
import type { StoreState } from '../config/store-state.js';
import { storeRevisionIdentity } from '../config/store-state.js';
import {
  AdminIntentError,
  createAdminConfiguration,
  narrowAdminAliases,
  verifyAdminPublication,
  previewAdminTransition,
  authoringDigest,
  emptyAdminIntent,
  type AdminConfiguration,
} from './admin-configuration.js';
import { isCustomMember } from './admin-intent.js';
import { compileStoredAuthoring, type CompiledGatewayAuthoring } from './authoring.js';
import { narrowOperatorDeclaration, publicModelIdKey, storedOperatorModelId } from './operator/declarations.js';
import { checkAdminStrategyChanges } from './admin-model-groups.js';
import { disabledKeyScopes, resolveAdminReferences } from './admin-references.js';
import type { InstalledCompiledGatewayAuthority } from './installed-authority.js';

export type AdminInstalledAuthority = Pick<InstalledCompiledGatewayAuthority, 'authoring' | 'admit'> &
  Partial<Pick<InstalledCompiledGatewayAuthority, 'resolve' | 'initialAdminConfiguration' | 'cataloguePredecessors' | 'detachedRouters' | 'memberRoots'>>;

type PreparedAdminConfiguration = Pick<ReturnType<typeof createAdminConfiguration>, 'adminConfiguration' | 'compiledAuthoring'> & {
  readonly authority: ReturnType<AdminInstalledAuthority['admit']>;
};

// Only this lifecycle can register a compilation it derived and admitted. The
// identity survives whole-state publication spreads, but is never serialized.
// Private snapshots detect mutation; a copy or another installed owner takes
// the ordinary verification/compilation/admission path instead.
const preparedConfigurations = new WeakMap<AdminConfiguration, {
  readonly admit: AdminInstalledAuthority['admit'];
  readonly baseline: CompiledGatewayAuthoring;
  readonly prepared: PreparedAdminConfiguration;
}>();

function preparedEntry(installed: AdminInstalledAuthority, generated: ReturnType<typeof createAdminConfiguration>,
  authority: PreparedAdminConfiguration['authority'], baseline: CompiledGatewayAuthoring = installed.authoring) {
  return {
    admit: installed.admit,
    ...privateCopy({ baseline }),
    prepared: { authority, ...privateCopy({ adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring }) },
  };
}

function admitAdminConfiguration(installed: AdminInstalledAuthority, generated: ReturnType<typeof createAdminConfiguration>): void {
  const authority = installed.admit(generated.compiled, installed.authoring);
  preparedConfigurations.set(generated.adminConfiguration, preparedEntry(installed, generated, authority));
}

/**
 * Derive and admit the publication of operator intent over a stored catalogue.
 * `copy` hands out a private copy of the derivation that resolves as this
 * owned preparation, so a store adopting it does not compile and admit the
 * same closure again.
 */
export function deriveAdmittedAdminConfiguration(
  installed: AdminInstalledAuthority,
  catalogue: CompiledGatewayAuthoring,
  aliases: AdminConfiguration['aliases'],
  customModels: readonly unknown[],
) {
  const generated = createAdminConfiguration(catalogue, aliases, customModels, installed.memberRoots);
  const authority = installed.admit(generated.compiled, catalogue);
  // Snapshot what was admitted now: `generated` is handed out below, and a copy is made from the snapshot.
  const entry = preparedEntry(installed, generated, authority, catalogue);
  return {
    generated,
    authority,
    copy(): Pick<StoreState, 'adminConfiguration' | 'compiledAuthoring'> {
      const copied = privateCopy({ adminConfiguration: entry.prepared.adminConfiguration, compiledAuthoring: entry.prepared.compiledAuthoring });
      preparedConfigurations.set(copied.adminConfiguration, entry);
      return copied;
    },
  };
}

function preparedFor(state: Pick<StoreState, 'adminConfiguration' | 'compiledAuthoring' | 'catalogueAuthoring'>, installed: Pick<AdminInstalledAuthority, 'authoring' | 'admit'>) {
  const entry = state.adminConfiguration === undefined ? undefined : preparedConfigurations.get(state.adminConfiguration);
  if (entry === undefined || entry.admit !== installed.admit ||
    !isDeepStrictEqual(entry.baseline, installed.authoring) ||
    !isDeepStrictEqual(entry.baseline, state.catalogueAuthoring ?? installed.authoring) ||
    !isDeepStrictEqual(entry.prepared.adminConfiguration, state.adminConfiguration) ||
    !isDeepStrictEqual(entry.prepared.compiledAuthoring, state.compiledAuthoring)) return undefined;
  return entry.prepared;
}

/** An owned preparation for these exact inputs, never a caller's asserted proof. */
export function preparedAdminConfiguration(state: Pick<StoreState, 'adminConfiguration' | 'compiledAuthoring' | 'catalogueAuthoring'>, installed: AdminInstalledAuthority): PreparedAdminConfiguration | undefined {
  const prepared = preparedFor(state, installed);
  if (prepared === undefined) return undefined;
  const { authority, adminConfiguration, compiledAuthoring } = prepared;
  return { authority, ...privateCopy({ adminConfiguration, compiledAuthoring }) };
}

/** The admitted authority of an owned preparation for these exact inputs, without copying the preparation. */
export function preparedAdminAuthority(state: Pick<StoreState, 'adminConfiguration' | 'compiledAuthoring' | 'catalogueAuthoring'>, installed: Pick<AdminInstalledAuthority, 'authoring' | 'admit'>): PreparedAdminConfiguration['authority'] | undefined {
  return preparedFor(state, installed)?.authority;
}

/** Derive and admit a new publication; no caller-supplied compiled result is trusted. */
export function createAdmittedAdminConfiguration(
  installed: AdminInstalledAuthority,
  aliases: AdminConfiguration['aliases'],
  customModels: readonly unknown[],
): ReturnType<typeof createAdminConfiguration> {
  const generated = createAdminConfiguration(installed.authoring, aliases, customModels, installed.memberRoots);
  admitAdminConfiguration(installed, generated);
  return generated;
}

export function installedAdminConfiguration(
  installed: AdminInstalledAuthority,
  authoring: CompiledGatewayAuthoring,
  aliases: AdminConfiguration['aliases'] = { sourceEdits: {}, addresses: {} },
  customModels: readonly unknown[] = [],
): ReturnType<typeof createAdminConfiguration> | undefined {
  if (customModels.length !== 0 || !isDeepStrictEqual(aliases, { sourceEdits: {}, addresses: {} })) return undefined;
  const digest = authoringDigest(authoring);
  if (digest !== authoringDigest(installed.authoring)) return undefined;
  const initial = installed.initialAdminConfiguration;
  return initial !== undefined && digest === initial.adminConfiguration.publication.baselineDigest ? initial : undefined;
}

/** Fresh setup has already chosen the supplied catalogue; credentials remain gateway-owned. */
export function initializeAdminState(
  state: StoreState,
  installed: AdminInstalledAuthority,
  aliases?: AdminConfiguration['aliases'],
  customModels?: AdminConfiguration['customModels'],
  allowUnavailable = false,
): StoreState {
  if (aliases !== undefined && !allowUnavailable) checkAdminStrategyChanges(installed.authoring, emptyAdminIntent(), aliases);
  if (allowUnavailable) {
    for (const group of Object.values(aliases?.modelGroups ?? {})) {
      if ('operator' in group.strategy && !Object.hasOwn(aliases?.modelGroupStrategies ?? {}, group.strategy.operator)) throw new GatewayError('Configuration', `references unknown operator strategy ${group.strategy.operator}`);
    }
  }
  const initial = installedAdminConfiguration(installed, installed.authoring, aliases, customModels);
  const generated = initial ?? createAdminConfiguration(installed.authoring, aliases, customModels, installed.memberRoots);
  if (initial === undefined) installed.admit(generated.compiled);
  return {
    ...state,
    adminConfiguration: generated.adminConfiguration,
    compiledAuthoring: generated.compiledAuthoring,
    catalogueAuthoring: installed.authoring,
  };
}

/** All serving and mutation entry points verify the snapshot before credential access. */
export function resolveAdminState(state: StoreState, installed: AdminInstalledAuthority) {
  verifyAdminState(state, installed);
  // A resolver owns recompilation + installed admission and any gateway-specific
  // checks. Without one, perform those steps through the required admit hook.
  return resolveVerifiedAdminState(state, installed);
}

function resolveVerifiedAdminState(state: StoreState, installed: AdminInstalledAuthority) {
  return installed.resolve?.(state) ?? preparedAdminAuthority(state, installed) ??
    installed.admit(compileStoredAuthoring(state.compiledAuthoring, installed.memberRoots));
}

/**
 * An ordinary operator edit of the sparse intent: same catalogue, same
 * reviewed defaults. The saved snapshot must verify first; an edit the installed
 * authority cannot derive or admit is the caller's error, not the server's.
 */
export function prepareAdminAliasEdit(
  state: StoreState,
  installed: AdminInstalledAuthority,
  aliases: AdminConfiguration['aliases'],
): StoreState {
  verifyAdminState(state, installed);
  if (authoringDigest(installed.authoring) !== state.adminConfiguration!.publication.baselineDigest) {
    throw new GatewayError('BadRequest', 'stored catalogue differs from this build; run tokedex-gateway catalogue preview, then catalogue apply --acknowledge <reviewDigest> from its output, before editing operator intent');
  }
  resolveVerifiedAdminState(state, installed);
  let intent: AdminConfiguration['aliases'];
  try {
    intent = narrowAdminAliases(aliases);
  } catch (error) {
    throw isGatewayError(error) ? new GatewayError('BadRequest', error.message) : error;
  }
  assertNoCustomModelShadowed(intent, state.adminConfiguration!.customModels ?? []);
  assertCustomMembersDeclared(intent, state.adminConfiguration!.customModels ?? []);
  let generated: ReturnType<typeof createAdminConfiguration>;
  try {
    checkAdminStrategyChanges(installed.authoring, state.adminConfiguration!.aliases, intent);
    generated = createAdminConfiguration(installed.authoring, intent, state.adminConfiguration!.customModels, installed.memberRoots);
  } catch (error) {
    throw error instanceof AdminIntentError ? new GatewayError('BadRequest', error.message) : error;
  }
  const existing = new Set(resolveAdminReferences(installed.authoring, state.adminConfiguration!.aliases).disabled.map((entry) => JSON.stringify(entry)));
  const introduced = resolveAdminReferences(installed.authoring, intent).disabled.filter((entry) => !existing.has(JSON.stringify(entry)));
  if (introduced.length > 0) throw new GatewayError('BadRequest', introduced.map((entry) => entry.message).join('; '));
  admitAdminConfiguration(installed, generated);
  return {
    ...state,
    adminConfiguration: generated.adminConfiguration,
    compiledAuthoring: generated.compiledAuthoring,
  };
}

// Serving would otherwise disable the custom model for the collision; refuse
// the edit instead, as adding a custom model refuses a served address.
function assertNoCustomModelShadowed(intent: AdminConfiguration['aliases'], customModels: readonly unknown[]): void {
  const custom = new Map(customModels.flatMap((model) => {
    const id = storedOperatorModelId(model);
    return id === undefined ? [] : [[publicModelIdKey(id), id] as const];
  }));
  if (custom.size === 0) return;
  for (const [clientDialectId, entries] of Object.entries(intent.addresses)) {
    for (const [address, entry] of Object.entries(entries)) {
      const shadowed = entry.target === null ? undefined : custom.get(publicModelIdKey(address));
      if (shadowed !== undefined) {
        throw new GatewayError('BadRequest', `address ${JSON.stringify(address.slice(0, 128))} on ${clientDialectId} is custom model ${JSON.stringify(shadowed)}'s public model id, ignoring case; remove the custom model or choose another id`);
      }
    }
  }
}

/**
 * Each stored custom model by its public id key, with the protocol it declares
 * and the client APIs it serves when it still narrows: a server-URL model only
 * its own protocol, provider-hosted members the reviewed projections they share.
 */
function declaredCustomModels(customModels: readonly unknown[]): ReadonlyMap<string, { readonly publicModelId: string; readonly protocol?: string; readonly apis?: readonly string[] }> {
  const models = new Map<string, { readonly publicModelId: string; readonly protocol?: string; readonly apis?: readonly string[] }>();
  for (const model of customModels) {
    const publicModelId = storedOperatorModelId(model);
    if (publicModelId === undefined) continue;
    const key = publicModelIdKey(publicModelId);
    const declaration = narrowOperatorDeclaration(model);
    if (typeof declaration === 'string') {
      if (!models.has(key)) models.set(key, { publicModelId });
      continue;
    }
    const apis = declaration.provider === undefined ? [declaration.protocol] : providerHostedClientDialects(declaration.protocol);
    const inherited = models.get(key)?.apis ?? [];
    models.set(key, { publicModelId, protocol: declaration.protocol, apis: [...new Set([...inherited, ...apis])] });
  }
  return models;
}

/** The client APIs a stored custom model serves on, or undefined when it is not declared or no longer narrows. */
export function customModelApis(state: Pick<StoreState, 'adminConfiguration'>, customModel: string): readonly string[] | undefined {
  return declaredCustomModels(state.adminConfiguration?.customModels ?? []).get(publicModelIdKey(customModel))?.apis;
}

/**
 * Every custom member names a declared custom model, and every address that
 * targets its router is on an API that model serves: a server-URL model's
 * own protocol, or a reviewed projection for a provider-hosted member.
 */
export function assertCustomMembersDeclared(intent: AdminConfiguration['aliases'], customModels: readonly unknown[]): void {
  const declared = declaredCustomModels(customModels);
  for (const [modelGroupId, group] of Object.entries(intent.modelGroups ?? {})) {
    group.members.forEach((member, index) => {
      if (!isCustomMember(member)) return;
      const model = declared.get(publicModelIdKey(member.customModel));
      const router = JSON.stringify(modelGroupId.slice(0, 128));
      const name = JSON.stringify(member.customModel.slice(0, 128));
      if (model === undefined) throw new GatewayError('BadRequest', `router ${router} member ${index + 1} names custom model ${name}, which is not declared; add the custom model first`);
      for (const [clientDialectId, entries] of Object.entries(intent.addresses)) {
        if (model.apis === undefined || model.apis.includes(clientDialectId)) continue;
        const address = Object.entries(entries).find(([, entry]) => entry.target !== null && 'modelGroupId' in entry.target && entry.target.modelGroupId === modelGroupId)?.[0];
        if (address !== undefined) {
          throw new GatewayError('BadRequest', `router ${router} has custom model ${name}, which serves only on ${model.apis.join(', ')}; address ${JSON.stringify(address.slice(0, 128))} on ${clientDialectId} cannot target it`);
        }
      }
    });
  }
}

/** The routers, by id, that name a custom model as a member. */
export function routersNamingCustomModel(intent: AdminConfiguration['aliases'] | undefined, publicModelId: string): readonly string[] {
  const key = publicModelIdKey(publicModelId);
  return Object.entries(intent?.modelGroups ?? {}).filter(([, group]) => group.members.some((member) => isCustomMember(member) && publicModelIdKey(member.customModel) === key)).map(([id]) => id);
}

/** Integrity-only preflight for commands that neither serve nor change catalogue authority. */
export function verifyAdminState(state: StoreState, installed: Pick<AdminInstalledAuthority, 'authoring' | 'memberRoots'>): void {
  assertAdminStateInitialized(state);
  const matchingBaseline = authoringDigest(installed.authoring) === state.adminConfiguration!.publication.baselineDigest;
  verifyAdminPublication(state.adminConfiguration!, state.compiledAuthoring!, matchingBaseline ? installed.authoring : undefined, matchingBaseline ? installed.memberRoots : undefined);
}

export function assertAdminStateInitialized(state: StoreState): void {
  if (state.adminConfiguration === undefined || state.compiledAuthoring === undefined) {
    throw new GatewayError(
      'Configuration',
      'the stored configuration has no admin configuration or compiled authoring',
    );
  }
}

/** Prepare only: callers own exact-baseline CAS, audit and gateway activation. */
export function prepareAdminUpdate(
  state: StoreState,
  installed: AdminInstalledAuthority,
  aliases = state.adminConfiguration?.aliases,
) {
  verifyAdminState(state, installed);
  const generated = createAdminConfiguration(installed.authoring, aliases, state.adminConfiguration?.customModels, installed.memberRoots);
  installed.admit(generated.compiled);
  const candidate = { ...state, adminConfiguration: generated.adminConfiguration,
    compiledAuthoring: generated.compiledAuthoring, catalogueAuthoring: installed.authoring };
  const disabled = disabledAdminEntries(candidate, installed);
  return { candidate, changed: state.adminConfiguration!.publication.inputsDigest !== generated.adminConfiguration.publication.inputsDigest,
    review: { ...reviewTransition(state, candidate, storeRevisionIdentity(state), installed.memberRoots), disabled } };
}

/** `admitted`, when supplied, must be the installed resolver's result for this exact state's authority inputs. */
export function disabledAdminEntries(
  state: StoreState,
  installed: Pick<AdminInstalledAuthority, 'authoring' | 'memberRoots' | 'admit' | 'detachedRouters'>,
  admitted?: ReturnType<AdminInstalledAuthority['admit']>,
) {
  return adminEntryReport(state, installed, admitted).disabled;
}

/**
 * The admin entries a state leaves disabled, and the custom models whose id a reviewed model, alias or built-in
 * router serves: the gateway serves that instead and turns the custom model off.
 */
export function adminEntryReport(
  state: StoreState,
  installed: Pick<AdminInstalledAuthority, 'authoring' | 'memberRoots' | 'admit' | 'detachedRouters'>,
  admitted?: ReturnType<AdminInstalledAuthority['admit']>,
) {
  const admin = state.adminConfiguration!;
  const resolved = resolveAdminReferences(installed.authoring, admin.aliases);
  const compiled = (admitted?.input as CompiledProviderConfiguration | undefined) ?? compileStoredAuthoring(state.compiledAuthoring, installed.memberRoots);
  // Installed routers are not inline rows; only the admitted plan says which resolved.
  const plan = (admitted ?? (installed.detachedRouters === undefined ? undefined
    : installed.admit(compiled, state.compiledAuthoring)))?.composition.admittedPlan;
  const routers = plan?.installedRouters ?? [];
  const served = [
    ...compiled.deploymentGroups.filter((group) => group.enabled && group.addressable !== false).map((group) => group.publicModelId),
    ...(compiled.modelGroups ?? []).filter((group) => group.enabled).map((group) => group.publicModelId),
    ...routers.filter((router) => router.unavailableReason === undefined
      && plan!.modelGroups.some((row) => row.modelGroupId === router.modelGroupId && row.enabled)).map((router) => router.publicModelId),
  ];
  const claimed = new Set([
    ...compiled.deploymentGroups.filter((group) => group.addressable !== false).map((group) => group.publicModelId),
    ...(compiled.modelGroups ?? []).map((group) => group.publicModelId),
    ...routers.map((router) => router.publicModelId),
    ...Object.values(admin.aliases.addresses).flatMap((entries) => Object.keys(entries)),
  ].map(publicModelIdKey));
  const ids = (admin.customModels ?? []).flatMap((model) => { const id = storedOperatorModelId(model); return id === undefined ? [] : [id]; });
  const custom = ids.filter((id) => !claimed.has(publicModelIdKey(id)));
  return { disabled: [...resolved.disabled, ...disabledKeyScopes(state.config.virtualKeys ?? [], [...served, ...custom])],
    customModelsShadowed: ids.filter((id) => claimed.has(publicModelIdKey(id))).sort() };
}

function reviewTransition(before: StoreState, after: StoreState, revision: string, roots: AdminInstalledAuthority['memberRoots']) {
  const preview = previewAdminTransition({
    baseline: before.compiledAuthoring!,
    candidate: after.compiledAuthoring!,
    virtualKeys: after.config.virtualKeys ?? [],
    storeRevision: revision,
    ...(roots === undefined ? {} : { roots }),
  });
  const reviewDigest = contentDigest('admin-configuration.v2/intent-review', {
    reviewDigest: preview.reviewDigest,
    baselineIntent: before.adminConfiguration!.aliases,
    candidateIntent: after.adminConfiguration!.aliases,
  } as unknown as JsonValue);
  return { ...preview, reviewDigest };
}
