import { upstreamCapabilityFailure } from '@tokedex/provider-configuration';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ConfigDocumentPair, ConfigDocumentPairStore, LockedAccessKeyScope } from '@tokedex/ports';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { contentDigest, TenantConfigurationSchema, type JsonValue } from '@tokedex/provider-configuration';
import { assertArtifactDigest } from '@tokedex/provider-configuration/artifact-digests';
import { adminClaimedAddresses, isCustomMember, servedPublicModelIds, createAdminConfiguration, narrowAdminAliases, verifyAdminPublication, authoringDigest, previewAdminTransition, adminDependencyChanges, type AdminDependencyChange, type AdminTransitionPreview, type AdminConfiguration } from '../compiled/admin-configuration.js';
import { comparableRetiredAuthoring, type RetiredBehaviour } from './retired-catalogue-shapes.js';
import { classifyCatalogueUpgrade, type ScopedAccessLoss } from './catalogue-upgrade-verdict.js';
import { catalogueKeyScopesOf, type CatalogueKeyScope, type CatalogueKeyScopes } from './catalogue-key-scopes.js';
import { type CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { installedAdminConfiguration, preparedAdminConfiguration, type AdminInstalledAuthority } from '../compiled/admin-lifecycle.js';
import { createStoreDocumentCodec, assertNoCredentialVersionRegression, assertQualificationClaimsPreserved, assertStoreGenerationSuccessor, StoreGenerationConflictError } from './store-document.js';
import { initialStoreState, isStorePublicationId, nextStoreState, storeRevisionIdentity, type CatalogueRecovery, type StoreState } from './store-state.js';
import { disabledAdminEntries } from '../compiled/admin-lifecycle.js';
import { resolveAdminReferences, type DisabledAdminEntry } from '../compiled/admin-references.js';
import type { ConfigStore, StoreWriteOptions } from './store.js';
import { catalogueRouterChanges, catalogueUpgradeReport } from '../compiled/catalogue-report.js';
import { parseCatalogueReports, type CatalogueUpgradeReport } from '@tokedex/gateway-dashboard/client';
import { publicModelIdKey, RESERVED_ADDRESS_PREFIX, storedOperatorModelId } from '../compiled/operator/declarations.js';
import { customModelsLosingProviderAccess } from '../compiled/operator/provider-credentials.js';
import { installedProviderHostedTemplate, providerHostedTemplate } from '@tokedex/custom-models';
import type { CompiledDeployment, CompiledModelGroup } from '@tokedex/provider-configuration';
import { gatewayAdminLauncher, quoteLauncherArgument } from '../admin-cli/launcher.js';

const OPERATOR_SCHEMA = 'gateway-operator-config.v1';
const CATALOGUE_SCHEMA = 'gateway-catalogue.v1';
interface Publication { readonly storeGeneration: number; readonly storePublicationId: string }
/** An operator save's approval of the plan its settings produce, bound to one catalogue publication. */
interface PlanApproval { readonly cataloguePublicationId: string; readonly planDigest: string }
interface CatalogueDocument extends Publication {
  readonly schemaVersion: typeof CATALOGUE_SCHEMA;
  readonly authoring: CompiledGatewayAuthoring;
  readonly digest: string;
  readonly detachedPlanDigest?: string;
  readonly recovery?: CatalogueRecovery;
  readonly reports?: StoreState['catalogueReports'];
}
export interface CatalogueReplacement {
  readonly beforeState: StoreState;
  readonly candidate: StoreState;
  readonly review: {
    readonly kind: 'catalogue-replacement.v1';
    readonly previousCatalogueRevision: string | null;
    readonly candidateDigest: string;
    readonly expectedStoreRevision: string;
    readonly targetStoreRevision: string;
    readonly detachedPlan?: { readonly previousDigest: string | null; readonly candidateDigest: string; readonly effective: object };
    readonly disabled: readonly DisabledAdminEntry[];
    readonly added: AdminTransitionPreview['added'] | null;
    readonly removed: AdminTransitionPreview['removed'] | null;
    readonly changed: AdminTransitionPreview['changed'] | null;
    readonly addressKeys: AdminTransitionPreview['addressKeys'] | null;
    readonly unknownSemanticChange: boolean | null;
    /** Sealed dependencies outside the exposure rows that changed; null when no comparison was computed. */
    readonly dependencyChanges: readonly AdminDependencyChange[] | null;
    /** Behaviours of the stored catalogue that this build retired, read through the retired-shape table. */
    readonly retiredBehaviour?: readonly RetiredBehaviour[];
    /** Active keys whose explicit scope names a model they would lose; null when no comparison was computed. */
    readonly scopedAccessLost: readonly ScopedAccessLoss[] | null;
    /** Every key scope compared, sorted; null when the access store could not be read. Binds the approval to these scopes. */
    readonly keyScopes: readonly CatalogueKeyScope[] | null;
    /** Removed addresses no key's explicit scope names: listed, not a reason to stop. */
    readonly removedUnscoped: readonly string[] | null;
    /** Custom models the new catalogue would disable by serving their id; null when no comparison was computed. */
    readonly customModelsShadowed: readonly string[] | null;
    readonly scopedProviderAccessLost: readonly ScopedAccessLoss[] | null;
    /** Keys naming a built-in router whose stored resolution this build cannot compute: each stops the upgrade. */
    readonly scopedRoutersUncompared?: readonly string[];
    readonly customModelsUnavailable: readonly { readonly publicModelId: string; readonly reason: string }[] | null;
    readonly customRouterMembersLost: readonly { readonly modelGroupId: string; readonly customModel: string }[];
    /** Whether startup may adopt this upgrade without a person, and why not. */
    readonly verdict: 'automatic' | 'review';
    readonly reasons: readonly string[];
    readonly reviewDigest: string;
  };
}
export interface SplitConfigStore extends ConfigStore {
  readonly catalogueLocation: string;
  /** `keyScopes` reads the access store's key scopes for an upgrade review; without it every upgrade stops for review. */
  readAtStartup(adopt?: (upgrade: PreparedCatalogueUpgrade) => Promise<StoreState>, keyScopes?: () => Promise<CatalogueKeyScopes>): Promise<StoreState | undefined>;
  encodePair(state: StoreState): ConfigDocumentPair;
  /** `keyScopes` are the access store's scoped API keys, which the operator document never holds. */
  /** `readAccessScopes` re-reads the scopes when the candidate is published, which refuses if they changed. */
  prepareCatalogueReplacement(keyScopes: CatalogueKeyScopes, authoring?: CompiledGatewayAuthoring, approval?: string, readAccessScopes?: () => Promise<CatalogueKeyScopes>): Promise<CatalogueReplacement>;
}
/** What `catalogue rebuild` wrote: the recovery record that names the backup. */
export interface CatalogueRebuild { readonly recovery: CatalogueRecovery }
/** A known predecessor can be published only by an audited boot owner. */
export interface PreparedCatalogueUpgrade {
  /** Absent when rebuilding an unreadable catalogue, which has no trusted predecessor revision. */
  readonly beforeRevision?: string;
  readonly candidateRevision: string;
  /** The installed reviewed router plan the publication adopts, when routers are detached. */
  readonly planDigest?: string;
  persist(): Promise<StoreState>;
}
export interface CatalogueStartupInspection {
  readonly kind: 'equal' | 'known-predecessor' | 'refused';
  readonly refusal?: CatalogueOutOfSync;
}
/** A read-only plan whose exact publication can be journaled before any backup or write. */
export interface PreparedCatalogueRebuild {
  readonly candidateRevision: string;
  readonly disabled: readonly DisabledAdminEntry[];
  /** The installed reviewed router plan this rebuild adopts, and its router IDs. */
  readonly detachedPlan?: { readonly digest: string; readonly routers: readonly string[] };
  persist(): Promise<CatalogueRebuild>;
}

export interface PreparedCatalogueRestore {
  /** Where the current catalogue is kept, so the restore can be undone. */
  readonly kept: string;
  /** The restored catalogue's authoring digest, when it names one. */
  readonly restoredDigest: string | null;
  /** Whether this build would serve the restored catalogue; usually not, since it was written by an earlier release. */
  readonly servedByThisBuild: boolean;
  persist(): Promise<void>;
}

export function createSplitConfigStore(
  documents: ConfigDocumentPairStore,
  env: EnvSource,
  installed: AdminInstalledAuthority,
  warn: (message: string) => void = (message) => console.warn(message),
): SplitConfigStore {
  const operatorCodec = createStoreDocumentCodec();
  let parsedCatalogue: { text: string; catalogue: CatalogueDocument } | undefined;
  let derivedAuthority: { catalogueText: string; intent: string; generated: Pick<ReturnType<typeof createAdminConfiguration>, 'compiledAuthoring' | 'adminConfiguration'>; planDigest?: string } | undefined;
  type Approval = { readonly candidateRevision: string; readonly planDigest: string | undefined; readonly authoringDigest: string };
  type Replacement = { readonly comparisonUnavailable: boolean; readonly approval?: Approval };
  const snapshots = new Map<string, { state: StoreState; catalogueReplacement?: Replacement }>();
  function remember(pair: ConfigDocumentPair, state: StoreState, catalogueReplacement?: Replacement): StoreState {
    if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(pairRevision(pair), { state: structuredClone(state), ...(catalogueReplacement === undefined ? {} : { catalogueReplacement }) });
    return state;
  }
  function operatorState(text: string): { state: StoreState; aliases: AdminConfiguration['aliases']; customModels: readonly unknown[]; approval?: PlanApproval } {
    const raw = objectJson(text, documents.location);
    if (raw['schemaVersion'] !== OPERATOR_SCHEMA) {
      throw configuration(`operator configuration must use ${OPERATOR_SCHEMA}`);
    }
    expectKeys(raw, ['schemaVersion', 'config', 'keys', 'sealedKeys', 'credentialVersions', 'storeGeneration', 'storePublicationId', 'adminConfiguration', 'qualificationClaims', 'detachedPlanApproval']);
    const approval = raw['detachedPlanApproval'] === undefined ? undefined : planApproval(raw['detachedPlanApproval']);
    const intent = record(raw['adminConfiguration'], 'operator intent');
    expectKeys(intent, ['schemaVersion', 'aliases', 'customModels']);
    if (intent['schemaVersion'] !== 'admin-configuration.v2') throw configuration('operator intent must use admin-configuration.v2');
    const custom = intent['customModels'] ?? [];
    if (!Array.isArray(custom)) throw configuration('custom models must be a list');
    const customModels: readonly unknown[] = structuredClone(custom);
    const { schemaVersion: _schema, adminConfiguration: _intent, detachedPlanApproval: _approval, ...gatewaySettings } = raw;
    const aliases = narrowAdminAliases(intent['aliases']);
    const conflicts: string[] = [];
    for (const { modelGroupId, publicModelId } of installed.detachedRouters ?? []) {
      const settings: string[] = [];
      const edit = aliases.modelGroupEdits?.[modelGroupId];
      if (edit !== undefined) settings.push(...Object.keys(edit).map((key) => `modelGroupEdits.${key}`));
      if (aliases.modelGroups?.[modelGroupId] !== undefined) settings.push('modelGroups declaration');
      for (const [dialect, entries] of Object.entries(aliases.addresses)) {
        for (const [address, entry] of Object.entries(entries)) {
          const atBuiltin = publicModelIdKey(address) === publicModelIdKey(publicModelId);
          const targetsBuiltin = entry.target !== null && 'modelGroupId' in entry.target && entry.target.modelGroupId === modelGroupId;
          if (!atBuiltin && !targetsBuiltin && entry.replaces !== modelGroupId) continue;
          const path = `addresses.${dialect}.${address}`;
          if (entry.target === null) settings.push(`${path} release`);
          else if (!atBuiltin || !targetsBuiltin) settings.push(`${path} repoint`);
          if (entry.listed !== undefined) settings.push(`${path}.listed`);
          if (atBuiltin && targetsBuiltin && entry.listed === undefined) settings.push(`${path} override`);
        }
      }
      if (customModels.some((entry) => { const id = storedOperatorModelId(entry); return id !== undefined && publicModelIdKey(id) === publicModelIdKey(publicModelId); })) settings.push('customModels declaration');
      if (settings.length > 0) conflicts.push(`${modelGroupId} (${publicModelId}): ${settings.join(', ')}`);
    }
    if (conflicts.length > 0) throw configuration(`Built-in routers can no longer be overridden. Remove these saved operator entries before upgrading: ${conflicts.join('; ')}. Nothing was changed.`);
    return { state: operatorCodec.parse(JSON.stringify(gatewaySettings), documents.location).state, aliases, customModels, ...(approval === undefined ? {} : { approval }) };
  }
  // An operator approval counts only for the exact catalogue publication it was
  // saved against: any later catalogue publication, even of the same authoring,
  // retires it.
  function boundApproval(operatorText: string | undefined, catalogue: Pick<CatalogueDocument, 'storePublicationId'>): PlanApproval | undefined {
    const approval = operatorText === undefined ? undefined : operatorState(operatorText).approval;
    return approval?.cataloguePublicationId === catalogue.storePublicationId ? approval : undefined;
  }
  function authorityIntent(aliases: AdminConfiguration['aliases'], customModels: readonly unknown[]): string {
    return json({ aliases, customModels });
  }
  let lastReview: ReturnType<typeof routerReview>;
  function routerReview(authority: ReturnType<AdminInstalledAuthority['admit']>) {
    const effective = authority.composition.admittedPlan?.detachedRouterReview;
    return effective === undefined ? undefined : { effective, digest: detachedRouterPlanDigest(effective) };
  }
  function derive(text: string, catalogue: CatalogueDocument, operator = operatorState(text), catalogueText = json(catalogue)): StoreState {
    const intent = authorityIntent(operator.aliases, operator.customModels);
    let derived = derivedAuthority?.catalogueText === catalogueText && derivedAuthority.intent === intent ? derivedAuthority : undefined;
    if (derived === undefined) {
      const prepared = createAdminConfiguration(catalogue.authoring, operator.aliases, operator.customModels, installed.memberRoots);
      const review = routerReview(installed.admit(prepared.compiled, catalogue.authoring));
      derived = derivedAuthority = { catalogueText, intent, generated: prepared, ...(review === undefined ? {} : { planDigest: review.digest }) };
    }
    const operatorApproved = derived.planDigest !== undefined && operator.approval?.planDigest === derived.planDigest &&
      operator.approval.cataloguePublicationId === catalogue.storePublicationId;
    if (catalogue.detachedPlanDigest !== derived.planDigest && !operatorApproved) throw catalogueOutOfSync(catalogueText, catalogue.digest,
      configuration('effective detached router plan was not approved for this publication'), 'review');
    const { generated } = derived;
    const publication = latestPublication(operator.state, catalogue);
    return { ...operator.state, ...publication, catalogueAuthoring: structuredClone(catalogue.authoring),
      ...(catalogue.recovery === undefined ? {} : { catalogueRecovery: structuredClone(catalogue.recovery) }),
      ...(catalogue.reports === undefined ? {} : { catalogueReports: structuredClone(catalogue.reports) }),
      ...structuredClone({ compiledAuthoring: generated.compiledAuthoring, adminConfiguration: generated.adminConfiguration }) };
  }
  function makeCatalogue(state: StoreState) {
    const authoring = state.catalogueAuthoring ?? installed.authoring;
    const prepared = preparedAdminConfiguration(state, installed);
    let generated;
    let authority;
    if (prepared === undefined) {
      const initial = installedAdminConfiguration(installed, authoring, state.adminConfiguration?.aliases, state.adminConfiguration?.customModels);
      const derived = initial ?? createAdminConfiguration(authoring, state.adminConfiguration?.aliases, state.adminConfiguration?.customModels, installed.memberRoots);
      authority = initial !== undefined && installed.detachedRouters === undefined ? undefined : installed.admit(derived.compiled, authoring);
      generated = derived;
    } else {
      authority = prepared.authority;
      generated = prepared;
    }
    const review = authority === undefined ? undefined : routerReview(authority);
    lastReview = review;
    if (state.adminConfiguration !== undefined) verifyAdminPublication(state.adminConfiguration, state.compiledAuthoring, authoring, installed.memberRoots);
    const catalogue: CatalogueDocument = { schemaVersion: CATALOGUE_SCHEMA, authoring, digest: authoringDigest(authoring), ...publicationOf(state),
      ...(review === undefined ? {} : { detachedPlanDigest: review.digest }),
      ...(state.catalogueReports === undefined ? {} : { reports: state.catalogueReports }),
      ...(state.catalogueRecovery === undefined ? {} : { recovery: state.catalogueRecovery }) };
    return { catalogue, generated };
  }
  function catalogueOutOfSync(text: string | undefined, storedRevision = 'unknown', error?: unknown,
    recovery: 'rebuild' | 'review' | 'approval-required' = 'rebuild', reasons: readonly string[] = []): CatalogueOutOfSync {
    return new CatalogueOutOfSync({ location: documents.catalogueLocation, storedRevision, reasons,
      installedRevision: authoringDigest(installed.authoring), ownership: recovery !== 'rebuild' && error instanceof Error ? error : upstreamCapabilityFailure(error),
      ...(recovery === 'review' ? { recovery } : { recovery, digest: hash(text ?? '') }) });
  }
  function parseCatalogue(text: string, admit = true): CatalogueDocument {
    if (parsedCatalogue?.text === text) return parsedCatalogue.catalogue;
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new UnreadableCatalogue('unparseable'); }
    let raw: Record<string, unknown>;
    try {
      raw = record(value, 'catalogue');
      // A later build records an exposure summary at publication; this build ignores it.
      expectKeys(raw, ['schemaVersion', 'authoring', 'digest', 'storeGeneration', 'storePublicationId', 'recovery', 'reports', 'detachedPlanDigest', 'exposureSummary']);
      if (raw['detachedPlanDigest'] !== undefined && (typeof raw['detachedPlanDigest'] !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(raw['detachedPlanDigest']))) throw configuration('invalid detached plan digest');
      if (raw['schemaVersion'] !== CATALOGUE_SCHEMA) throw configuration('obsolete catalogue envelope');
      publicationOf(raw as unknown as CatalogueDocument);
      if (record(raw['authoring'], 'authoring')['schemaVersion'] !== 'compiled-gateway-authoring.v1') throw configuration('obsolete authoring envelope');
      if (raw['recovery'] !== undefined) validateRecovery(raw['recovery']);
      if (raw['reports'] !== undefined) parseCatalogueReports(raw['reports']);
    } catch (error) {
      throw catalogueOutOfSync(text, 'unknown', error);
    }
    const candidate = raw as unknown as CatalogueDocument;
    let storedRevision: string;
    try { storedRevision = authoringDigest(candidate.authoring); }
    catch { throw new UnreadableCatalogue('seal mismatch'); }
    if (storedRevision !== candidate.digest) throw new UnreadableCatalogue('seal mismatch');
    try { assertCatalogueSeals(candidate.authoring); }
    catch (error) {
      if (error instanceof UnreadableCatalogue && error.reason === 'schema') throw catalogueOutOfSync(text, 'unknown', error);
      throw error;
    }
    if (!admit) return candidate;
    try {
      const initial = installedAdminConfiguration(installed, candidate.authoring);
      const generated = initial ?? createAdminConfiguration(candidate.authoring, undefined, undefined, installed.memberRoots);
      const review = initial !== undefined && installed.detachedRouters === undefined ? undefined : routerReview(installed.admit(generated.compiled, candidate.authoring));
      verifyAdminPublication(generated.adminConfiguration, generated.compiledAuthoring, candidate.authoring, installed.memberRoots);
      derivedAuthority = { catalogueText: text, intent: authorityIntent(generated.adminConfiguration.aliases, []), generated, ...(review === undefined ? {} : { planDigest: review.digest }) };
    } catch (error) {
      throw catalogueOutOfSync(text, storedRevision, error);
    }
    parsedCatalogue = { text, catalogue: candidate };
    return candidate;
  }
  function inspectCatalogue(text: string, catalogue = parseCatalogue(text, false)): CatalogueStartupInspection {
    const target = authoringDigest(installed.authoring);
    if (catalogue.digest === target) return { kind: 'equal' };
    // Whether a known predecessor is adopted is the upgrade review's verdict, which startup computes.
    if (isKnownPredecessor(catalogue.digest, target)) return { kind: 'known-predecessor' };
    // A newer release adopted its catalogue over this build's own: say so before trying to load it.
    const adoption = catalogue.reports?.findLast((report) => report.source === target && report.target === catalogue.digest);
    if (adoption !== undefined) {
      return { kind: 'refused', refusal: new CatalogueOutOfSync({ location: documents.catalogueLocation, storedRevision: catalogue.digest, installedRevision: target,
        ownership: undefined, recovery: 'review', upgradedBy: { backup: adoption.backup, storedCatalogueHash: hash(text) } }) };
    }
    try { parseCatalogue(text); }
    catch (error) {
      if (!(error instanceof CatalogueOutOfSync)) throw error;
      return { kind: 'refused', refusal: error };
    }
    return { kind: 'refused', refusal: catalogueOutOfSync(text, catalogue.digest, undefined, 'review') };
  }
  function isKnownPredecessor(digest: string, target: string): boolean {
    const lineage = installed.cataloguePredecessors;
    return lineage?.target === target && lineage.predecessors.some((entry) => entry.digest === digest);
  }
  function operatorDocument(state: StoreState): Record<string, unknown> {
    const { compiledAuthoring: _compiled, catalogueAuthoring: _catalogue, catalogueRecovery: _recovery, catalogueReports: _reports, adminConfiguration, ...gatewaySettings } = state;
    const raw = JSON.parse(operatorCodec.serialize(gatewaySettings)) as Record<string, unknown>;
    const admin = adminConfiguration ?? createAdminConfiguration(installed.authoring).adminConfiguration;
    return { schemaVersion: OPERATOR_SCHEMA, ...raw, adminConfiguration: { schemaVersion: admin.schemaVersion, aliases: admin.aliases,
      ...(admin.customModels === undefined ? {} : { customModels: admin.customModels }) } };
  }
  // Equal operator state can have different stored bytes, such as the empty
  // `keys` map earlier builds wrote, so compare what each document reads as.
  function canonicalOperator(text: string): Record<string, unknown> {
    const { state, aliases, customModels } = operatorState(text);
    return { ...JSON.parse(operatorCodec.serialize(state)) as Record<string, unknown>, aliases, ...(customModels.length === 0 ? {} : { customModels }) };
  }
  function create(state: StoreState): { pair: { operator: string; catalogue: string }; state: StoreState } {
    if (state.storePublicationId === undefined && state.storeGeneration === undefined) state = initialStoreState(state);
    const { catalogue } = makeCatalogue(state);
    const operator = json(operatorDocument({ ...state, ...publicationOf(state) }));
    const catalogueText = json(catalogue);
    const created = derive(operator, parseCatalogue(catalogueText), undefined, catalogueText);
    return { pair: { operator, catalogue: catalogueText }, state: created };
  }
  function assertBaseline(current: ConfigDocumentPair, baseline: ConfigDocumentPair, state: StoreState): void {
    if (current.operator !== baseline.operator || current.catalogue !== baseline.catalogue) {
      throw new StoreGenerationConflictError(undefined, state.storeGeneration ?? 0);
    }
  }
  // Every catalogue replacement saves the document it replaces under this name, so an image rollback has it to restore.
  function catalogueBackup(text: string | undefined, kind: 'unreadable' | 'replaced') {
    const digest = hash(text ?? '');
    const id = `${kind}-${digest.slice(0, 16)}`;
    return { digest, id, location: text === undefined ? null : documents.catalogueBackupLocation(id) };
  }
  function prepareRebuild(pair: ConfigDocumentPair, operator: ReturnType<typeof operatorState>, reason: CatalogueRecovery['reason'], publication = nextPublication(operator.state)) {
    const { digest, id } = catalogueBackup(pair.catalogue, 'unreadable');
    const recovery: CatalogueRecovery = { hash: digest, backup: pair.catalogue === undefined ? null : documents.catalogueBackupLocation(id), timestamp: new Date().toISOString(), reason };
    const generated = createAdminConfiguration(installed.authoring, operator.aliases, operator.customModels, installed.memberRoots);
    const { catalogue } = makeCatalogue({ ...operator.state, ...publication, catalogueRecovery: recovery,
      adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring, catalogueAuthoring: installed.authoring });
    const review = lastReview;
    const plan = review === undefined ? undefined : { digest: review.digest,
      routers: (review.effective as { readonly routers: readonly { readonly id: string }[] }).routers.map(({ id }) => id) };
    const text = json(catalogue);
    const state = derive(pair.operator!, catalogue, operator);
    return { state, plan, async persist(): Promise<StoreState | undefined> {
      const published = await documents.transaction((current) => {
        if (current.operator !== pair.operator || current.catalogue !== pair.catalogue) return { result: false };
        return { catalogue: text,
          ...(pair.catalogue === undefined ? {} : { catalogueBackup: { id, document: pair.catalogue } }), result: true };
      });
      if (!published) return undefined;
      remember({ ...pair, catalogue: text }, state);
      warn(JSON.stringify({ event: 'catalogue_rebuilt', ...recovery, ...(plan === undefined ? {} : { detachedPlan: plan }) }));
      return state;
    } };
  }
  /**
   * The one review `catalogue preview`, `catalogue apply` and startup use. `approval` is the review digest an
   * operator accepted, or STARTUP_ADOPTION, which only startup passes for an automatic verdict; either binds the
   * write to this review.
   */
  function reviewReplacement(pair: ConfigDocumentPair, accessScopes: CatalogueKeyScopes, authoring: CompiledGatewayAuthoring, approval?: string | typeof STARTUP_ADOPTION) {
    if (pair.operator === undefined) throw configuration('no saved operator configuration');
    const operator = operatorState(pair.operator);
    if (pair.catalogue === undefined) throw catalogueOutOfSync(pair.catalogue);
    let previous: CatalogueDocument;
    let knownPredecessor: boolean;
    try {
      previous = parseCatalogue(pair.catalogue, false);
      // Reviewed predecessors can be compiled for comparison even when this
      // build's runtime no longer admits their registries for serving.
      knownPredecessor = isKnownPredecessor(previous.digest, authoringDigest(installed.authoring));
      if (!knownPredecessor) previous = parseCatalogue(pair.catalogue);
    }
    catch (error) {
      if (error instanceof CatalogueOutOfSync || !(error instanceof UnreadableCatalogue)) throw error;
      throw catalogueOutOfSync(pair.catalogue, 'unknown', error);
    }
    const roots = installed.memberRoots;
    const generated = createAdminConfiguration(authoring, operator.aliases, operator.customModels, roots);
    const admitted = installed.admit(generated.compiled, authoring);
    const plan = routerReview(admitted);
    const publication = latestPublication(operator.state, previous);
    const beforeState = { ...operator.state, ...publication,
      ...(previous.reports === undefined ? {} : { catalogueReports: previous.reports }),
      ...(previous.recovery === undefined ? {} : { catalogueRecovery: previous.recovery }),
      adminConfiguration: generated.adminConfiguration, compiledAuthoring: generated.compiledAuthoring, catalogueAuthoring: authoring };
    const expectedStoreRevision = storeRevisionIdentity(beforeState);
    // Repeated previews of the same exact proposal must name the same target.
    // Derive its opaque ID from the preceding random publication ID and proposal.
    const seed = hash(JSON.stringify([publication.storePublicationId, expectedStoreRevision, authoringDigest(authoring), plan?.digest]));
    const proposed = nextStoreState(beforeState, beforeState, `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4${seed.slice(13, 16)}-8${seed.slice(17, 20)}-${seed.slice(20, 32)}`);

    // Reviewed predecessors can contain shapes this build retired. Their seals
    // still identify the exact stored source. A retired shape the table names
    // exactly is rewritten in memory for the comparison only; any other
    // leaves the comparison uncomputed.
    let baseline: ReturnType<typeof createAdminConfiguration> | undefined;
    let retiredBehaviour: readonly RetiredBehaviour[] | undefined;
    let comparable = previous.authoring;
    try { baseline = createAdminConfiguration(previous.authoring, operator.aliases, operator.customModels, roots); }
    catch (error) {
      if (!knownPredecessor || !(error instanceof Error)) throw error;
      const retired = comparableRetiredAuthoring(previous.authoring, installed.authoring);
      if (retired !== undefined) {
        try { baseline = createAdminConfiguration(retired.authoring, operator.aliases, operator.customModels, roots); retiredBehaviour = retired.retiredBehaviour; comparable = retired.authoring; }
        catch (retry) { if (!(retry instanceof Error)) throw retry; }
      }
    }
    const dependencyChanges = baseline === undefined ? null : adminDependencyChanges(baseline.compiledAuthoring, generated.compiledAuthoring);
    // The split store's operator document never holds API keys (its codec drops `virtualKeys`): they live in the
    // access store, and the caller reads their scopes from there.
    const keyScopes = accessScopes === 'unavailable' ? null : accessScopes;
    // Built-in routers are attached at admission, not held inline: each side's rows as the admitted plan serves
    // them, with the member-only Group ids the compiled groups use. The stored side counts only when this build
    // derives the plan the store serves (its digest, or the operator's approval bound to it); otherwise, or if it
    // cannot be computed, its routers are uncompared.
    const routerIds = new Set((installed.detachedRouters ?? []).map(({ modelGroupId }) => modelGroupId));
    const servedRouters = (admittedAuthority: typeof admitted) => (admittedAuthority.composition.admittedPlan?.modelGroups ?? [])
      .filter(({ modelGroupId }) => routerIds.has(modelGroupId));
    // The plan the store served: the operator's approval bound to this publication when there is one, else the
    // catalogue document's digest. None means the store served no built-in routers.
    const boundApproval = operator.approval?.cataloguePublicationId === previous.storePublicationId ? operator.approval.planDigest : undefined;
    const servedPlanDigest = boundApproval ?? previous.detachedPlanDigest;
    let routersBefore: readonly CompiledModelGroup[] | undefined = [];
    if (baseline !== undefined && servedPlanDigest !== undefined) {
      try {
        const admittedBefore = installed.detachedRouters === undefined ? undefined : installed.admit(baseline.compiled, comparable);
        routersBefore = admittedBefore !== undefined && routerReview(admittedBefore)?.digest === servedPlanDigest ? servedRouters(admittedBefore) : undefined;
      } catch (error) { if (!(error instanceof Error)) throw error; routersBefore = undefined; }
    }
    // Unverified, the stored routers may include ones this build retired, so every reserved address counts.
    const builtInRouterIds = new Set((installed.detachedRouters ?? []).map(({ publicModelId }) => publicModelId));
    const scopedRoutersUncompared = routersBefore !== undefined ? [] : (keyScopes ?? [])
      .filter((key) => key.allowedModels?.some((model) => builtInRouterIds.has(model) || publicModelIdKey(model).startsWith(RESERVED_ADDRESS_PREFIX)) === true).map((key) => key.keyId);
    const { added, removed, changed, addressKeys, unknownSemanticChange, access, scopedAccess } = baseline === undefined
      ? { added: null, removed: null, changed: null, addressKeys: null, unknownSemanticChange: true, access: null, scopedAccess: null }
      : previewAdminTransition({
        baseline: baseline.compiledAuthoring, candidate: generated.compiledAuthoring,
        virtualKeys: operator.state.config.virtualKeys ?? [], storeRevision: storeRevisionIdentity(beforeState),
        includeAdditiveChanges: true, scopedKeys: keyScopes ?? [],
        detachedRouters: { before: routersBefore ?? [], after: servedRouters(admitted) },
        ...(roots === undefined ? {} : { roots }),
      });
    const address = ({ publicModelId, clientDialectId }: { readonly publicModelId: string; readonly clientDialectId: string }) => `${publicModelId} on ${clientDialectId}`;
    const losses = (modelScoped: boolean) => access === null || scopedAccess === null || keyScopes === null ? null : scopedAccess
      .filter((delta) => delta.removed.length > 0 && delta.unrestricted !== modelScoped)
      .map((delta) => ({ keyId: delta.keyId ?? null, addresses: delta.removed.map((entry) => entry.replace('\0', ' on ')).sort() }));
    // A key scoped to models stops the upgrade when it loses one; a key confined only to providers is listed.
    const scopedAccessLost = losses(true);
    const scopedProviderAccessLost = losses(false);
    const removedUnscoped = removed === null ? null : removed
      .filter((exposure) => !(keyScopes ?? []).some((key) => key.allowedModels?.includes(exposure.publicModelId) === true)).map(address).sort();
    // Reviewed serving wins over a custom model with the same id. Built-in router ids were never available to custom models.
    const claimed = (plan: Parameters<typeof servedPublicModelIds>[0]) => adminClaimedAddresses(servedPublicModelIds(plan), operator.aliases).map(publicModelIdKey);
    const customModelsShadowed = baseline === undefined ? null : (() => {
      const before = new Set([...claimed(baseline.compiled), ...(installed.detachedRouters ?? []).map(({ publicModelId }) => publicModelIdKey(publicModelId))]);
      const after = new Set(claimed(admitted.input as Parameters<typeof servedPublicModelIds>[0]));
      return operator.customModels.flatMap((model) => { const id = storedOperatorModelId(model); return id === undefined ? [] : [id]; })
        .filter((id) => after.has(publicModelIdKey(id)) && !before.has(publicModelIdKey(id))).sort();
    })();
    // A custom model on a catalogue provider's API and key, through the runtime's own check: listed when the
    // stored catalogue admits it, as the build that installed that catalogue would, and the new one does not.
    const storedDeployments = (baseline?.compiled as { readonly deployments?: readonly CompiledDeployment[] } | undefined)?.deployments ?? [];
    const customModelsUnavailable = baseline === undefined ? null : customModelsLosingProviderAccess(operator.customModels,
      { input: baseline.compiled, installed: (provider, protocol) => providerHostedTemplate(storedDeployments, provider, protocol) },
      { input: admitted.input, installed: installedProviderHostedTemplate });
    // A custom router keeps serving without a custom member it names, so losing one is listed with the router.
    const lostCustomModels = new Set([...customModelsShadowed ?? [], ...(customModelsUnavailable ?? []).map((model) => model.publicModelId)].map(publicModelIdKey));
    const customRouterMembersLost = Object.entries(operator.aliases.modelGroups ?? {}).flatMap(([modelGroupId, group]) => group.members.flatMap((member) =>
      isCustomMember(member) && lostCustomModels.has(publicModelIdKey(member.customModel)) ? [{ modelGroupId, customModel: member.customModel }] : []));
    // Only what the upgrade newly disables: an entry the stored catalogue already left disabled is no change.
    const disabledBefore = baseline === undefined ? new Set<string>()
      : new Set(resolveAdminReferences(comparable, operator.aliases).disabled.map((entry) => `${entry.kind}\0${entry.id}`));
    const disabled = disabledAdminEntries(proposed, { authoring, admit: installed.admit, ...(roots === undefined ? {} : { memberRoots: roots }) }, admitted)
      .filter((entry) => !disabledBefore.has(`${entry.kind}\0${entry.id}`));
    const reviewed = { added, removed, changed, customModelsShadowed, customModelsUnavailable, customRouterMembersLost, addressKeys, unknownSemanticChange, dependencyChanges,
      ...(retiredBehaviour === undefined ? {} : { retiredBehaviour }), kind: 'catalogue-replacement.v1' as const,
      expectedStoreRevision, targetStoreRevision: storeRevisionIdentity(proposed),
      previousCatalogueRevision: hash(pair.catalogue),
      ...(plan === undefined ? {} : { detachedPlan: { previousDigest: previous.detachedPlanDigest ?? null, candidateDigest: plan.digest, effective: plan.effective } }),
      candidateDigest: authoringDigest(authoring), scopedAccessLost, scopedProviderAccessLost, keyScopes,
      ...(scopedRoutersUncompared.length === 0 ? {} : { scopedRoutersUncompared }), ...(accessScopes === 'unavailable' ? { keyScopesUnavailable: true as const } : {}), removedUnscoped, disabled };
    const review = { ...reviewed, ...classifyCatalogueUpgrade(reviewed, installed.detachedRouters) };
    const reviewDigest = contentDigest('gateway-catalogue/review.v1', review as unknown as JsonValue);
    if (typeof approval === 'string' && approval !== reviewDigest) {
      throw configuration('catalogue approval does not match the current store revision and candidate plan; run catalogue preview again');
    }

    // The report names the backup the replacing write saves. Reports are not part of the store revision or the review.
    // It reads the stored catalogue through the same retired-shape rewrite; one this build still cannot read gets a minimal report.
    const facts = { id: proposed.storePublicationId!, backup: catalogueBackup(pair.catalogue, 'replaced').location!, timestamp: new Date().toISOString() };
    let routerChanges: CatalogueUpgradeReport['routerChanges'];
    if (baseline !== undefined) {
      try { routerChanges = catalogueRouterChanges(routerReview(installed.admit(baseline.compiled, comparable))?.effective, plan?.effective); }
      catch (error) { if (!(error instanceof Error)) throw error; }
    }
    const listed = { verdict: review.verdict, reasons: review.reasons, ...(routerChanges === undefined ? {} : { routerChanges }),
      ...(retiredBehaviour === undefined ? {} : { retiredBehaviour }), ...(dependencyChanges === null ? {} : { dependencyChanges }),
      ...(removedUnscoped === null ? {} : { removedUnscoped }) };
    let report: CatalogueUpgradeReport;
    try { report = { ...catalogueUpgradeReport(comparable, authoring, proposed, facts, installed), source: previous.digest, ...listed }; }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      report = { ...facts, source: previous.digest, target: authoringDigest(authoring), acknowledgedAt: null, modelsAdded: [], modelsRemoved: [], priceChanges: [],
        disabled: disabledAdminEntries(proposed, { authoring, admit: installed.admit, ...(roots === undefined ? {} : { memberRoots: roots }),
          ...(installed.detachedRouters === undefined ? {} : { detachedRouters: installed.detachedRouters }) }, admitted).map(({ kind, id, message }) => ({ kind, id, reason: message })),
        comparisonUnavailable: true, ...listed };
    }
    const candidate: StoreState = { ...proposed, catalogueReports: [...(previous.reports ?? []), report] };
    // Startup approves its own review only when the verdict is automatic; any other verdict records no approval.
    const approved = approval === STARTUP_ADOPTION ? (review.verdict === 'automatic' ? reviewDigest : undefined) : approval;
    remember(pair, beforeState, { comparisonUnavailable: baseline === undefined, ...(approved === undefined ? {} : { approval: {
      candidateRevision: review.targetStoreRevision, planDigest: plan?.digest, authoringDigest: review.candidateDigest,
    } }) });
    return { beforeState, candidate, previous, review: { ...review, reviewDigest } };
  }
  /** The refusal for a known predecessor whose upgrade review is not automatic, or the review startup adopts. */
  // The key scopes the last review compared, and how to read them again. A catalogue publication of exactly that
  // review's candidate re-reads them while key writes are held off, and refuses if they changed.
  let accessCheck: { readonly candidateRevision: string; readonly expected: readonly CatalogueKeyScope[] | null; readonly read: () => Promise<CatalogueKeyScopes> } | undefined;
  function reviewKnownPredecessor(pair: ConfigDocumentPair, digest: string, keyScopes: CatalogueKeyScopes, approval?: typeof STARTUP_ADOPTION) {
    const mode = catalogueUpgradeMode(env);
    let reviewed: ReturnType<typeof reviewReplacement>;
    try { reviewed = reviewReplacement(pair, keyScopes, installed.authoring, approval); }
    catch (error) {
      return { refusal: catalogueOutOfSync(pair.catalogue, digest, error, 'approval-required',
        ['This gateway cannot compare the stored catalogue with its own, so it cannot describe the change.']) };
    }
    if (reviewed.review.verdict !== 'automatic') return { refusal: catalogueOutOfSync(pair.catalogue, digest, undefined, 'approval-required', reviewed.review.reasons) };
    if (mode === 'review') {
      return { refusal: catalogueOutOfSync(pair.catalogue, digest, undefined, 'approval-required',
        [`${CATALOGUE_UPGRADE_ENV} is review, so this gateway adopts a catalogue upgrade only through catalogue apply, even one its review allows.`]) };
    }
    return { reviewed };
  }
  const store: SplitConfigStore = {
    location: documents.location,
    catalogueLocation: documents.catalogueLocation,
    encodePair: (state) => create(state).pair,
    async readStartupPort() {
      const pair = await documents.read();
      if (pair.operator === undefined) throw configuration('no saved operator configuration');
      return operatorState(pair.operator).state.config.server.port;
    },
    async read() {
      const pair = await documents.read();
      if (pair.operator === undefined) return undefined;
      const operator = operatorState(pair.operator);
      if (pair.catalogue === undefined) throw new UnreadableCatalogue('unparseable');
      return remember(pair, derive(pair.operator, parseCatalogue(pair.catalogue), operator, pair.catalogue));
    },
    async inspectCatalogueStartup(keyScopes) {
      const pair = await documents.read();
      if (pair.catalogue === undefined) return undefined;
      try {
        const inspection = inspectCatalogue(pair.catalogue);
        if (inspection.kind !== 'known-predecessor' || keyScopes === undefined || pair.operator === undefined) return inspection;
        const { refusal } = reviewKnownPredecessor(pair, parseCatalogue(pair.catalogue, false).digest, keyScopes);
        return refusal === undefined ? inspection : { kind: 'refused', refusal };
      }
      catch (error) {
        if (!(error instanceof CatalogueOutOfSync)) throw error;
        return { kind: 'refused', refusal: error };
      }
    },
    async readAtStartup(adopt, keyScopes = async () => 'unavailable') {
      const mode = catalogueUpgradeMode(env);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const pair = await documents.read();
        if (pair.operator === undefined) return undefined;
        const operator = operatorState(pair.operator);
        let catalogue: CatalogueDocument | undefined;
        let reason: CatalogueRecovery['reason'] = 'unparseable';
        if (pair.catalogue !== undefined) {
          try { catalogue = parseCatalogue(pair.catalogue, false); }
          catch (error) {
            if (!(error instanceof UnreadableCatalogue) || error.reason === 'schema') throw error;
            reason = error.reason;
          }
        }
        if (catalogue !== undefined) {
          const inspection = inspectCatalogue(pair.catalogue!, catalogue);
          if (inspection.kind === 'equal') return remember(pair, derive(pair.operator, parseCatalogue(pair.catalogue!), operator, pair.catalogue));
          if (inspection.kind === 'refused') throw inspection.refusal!;
          // A known predecessor gets the review `catalogue preview` prints. An automatic verdict adopts exactly the
          // candidate `catalogue apply` would write, through the same write, which saves the replaced document.
          const { refusal, reviewed } = reviewKnownPredecessor(pair, catalogue.digest, await keyScopes(), STARTUP_ADOPTION);
          if (refusal !== undefined) throw refusal;
          const { review, candidate } = reviewed!;
          accessCheck = { candidateRevision: review.targetStoreRevision, expected: review.keyScopes, read: keyScopes };
          if (adopt === undefined) throw configuration('known catalogue predecessor requires the audited gateway startup owner; nothing was changed');
          try {
            return await adopt({ beforeRevision: review.expectedStoreRevision, candidateRevision: review.targetStoreRevision,
              ...(review.detachedPlan === undefined ? {} : { planDigest: review.detachedPlan.candidateDigest }), async persist() {
              await store.write(candidate);
              const adopted = await store.read();
              if (adopted === undefined) throw new StoreGenerationConflictError(undefined, candidate.storeGeneration ?? 0);
              const report = candidate.catalogueReports!.at(-1)!;
              warn(JSON.stringify({ event: 'catalogue_adopted', verdict: review.verdict, report: report.id, source: report.source, target: report.target, backup: report.backup }));
              return adopted;
            } });
          } catch (error) { if (!(error instanceof StoreGenerationConflictError)) throw error; }
          continue;
        }
        // In review mode a person decides: a rebuild drops the stored catalogue's overrides, so an unreadable one waits
        // for catalogue rebuild. A missing one has nothing to lose and is created.
        if (mode === 'review' && pair.catalogue !== undefined) throw catalogueOutOfSync(pair.catalogue, 'unknown', new UnreadableCatalogue(reason));
        // An unreadable catalogue approved no plan; rebuilding adopts only this build's shipped reviewed plan.
        const rebuild = prepareRebuild(pair, operator, reason);
        if (adopt === undefined) {
          const rebuilt = await rebuild.persist();
          if (rebuilt !== undefined) return rebuilt;
          continue;
        }
        try {
          return await adopt({ candidateRevision: storeRevisionIdentity(rebuild.state),
            ...(rebuild.plan === undefined ? {} : { planDigest: rebuild.plan.digest }), async persist() {
            const rebuilt = await rebuild.persist();
            if (rebuilt === undefined) throw new StoreGenerationConflictError(undefined, rebuild.state.storeGeneration ?? 0);
            return rebuilt;
          } });
        } catch (error) { if (!(error instanceof StoreGenerationConflictError)) throw error; }
      }
      throw new StoreGenerationConflictError(undefined, 0);
    },
    async prepareCatalogueRebuild(acknowledgment) {
      const pair = await documents.read();
      if (pair.operator === undefined) throw configuration('no saved configuration; nothing to rebuild');
      if (acknowledgment !== hash(pair.catalogue ?? '')) throw configuration('catalogue rebuild requires --acknowledge with the stored catalogue digest from the startup error; nothing was changed');
      const operator = operatorState(pair.operator);
      let reason: CatalogueRecovery['reason'] = 'unparseable';
      // Rebuild repairs only a catalogue this build cannot load. A readable one, recognized or not, is
      // replaced only through the review: catalogue preview, then apply with its exact digest.
      if (pair.catalogue !== undefined) {
        let readable = true;
        // Readable as the review reads it: a known predecessor needs only to decode and verify, since preview
        // compares one this build no longer admits for serving; anything else must also be admitted.
        try {
          const stored = parseCatalogue(pair.catalogue, false);
          if (!isKnownPredecessor(stored.digest, authoringDigest(installed.authoring))) parseCatalogue(pair.catalogue);
        } catch (error) {
          if (!(error instanceof UnreadableCatalogue)) throw error;
          reason = error.reason;
          readable = false;
        }
        if (readable) throw configuration('the stored catalogue is readable; use catalogue preview and catalogue apply --acknowledge <reviewDigest> with the exact digest from preview; nothing was changed');
      }
      const raw = pair.catalogue === undefined ? undefined : optionalObjectJson(pair.catalogue);
      const publication = latestPublication(operator.state, raw === undefined ? undefined : opaquePublication(raw));
      const prepared = prepareRebuild(pair, operator, reason, nextPublication({ ...operator.state, ...publication }));
      return { candidateRevision: storeRevisionIdentity(prepared.state), disabled: disabledAdminEntries(prepared.state, installed),
        ...(prepared.plan === undefined ? {} : { detachedPlan: prepared.plan }), async persist() {
        const state = await prepared.persist();
        if (state === undefined) throw new StoreGenerationConflictError(undefined, publication.storeGeneration);
        return { recovery: state.catalogueRecovery! };
      } };
    },
    async storedCatalogueHash() {
      const { catalogue } = await documents.read();
      return catalogue === undefined ? undefined : hash(catalogue);
    },
    async prepareCatalogueRestore(backup, acknowledgment) {
      const pair = await documents.read();
      if (pair.operator === undefined || pair.catalogue === undefined) throw configuration('no saved catalogue; nothing to restore');
      if (acknowledgment !== hash(pair.catalogue)) throw configuration('catalogue restore requires --acknowledge with the current stored catalogue digest; nothing was changed');
      // Only a backup of this store, named exactly as catalogue status prints it: never an arbitrary path or document.
      const id = /(?:unreadable|replaced)-[0-9a-f]{16,64}$/u.exec(backup)?.[0];
      let location: string | undefined;
      try { location = id === undefined ? undefined : documents.catalogueBackupLocation(id); } catch { location = undefined; }
      if (location !== backup) throw configuration(`${JSON.stringify(backup)} is not a catalogue backup of this store; copy the exact backup value from catalogue status; nothing was changed`);
      const text = await documents.readCatalogueBackup(id!);
      if (text === undefined) throw configuration(`there is no catalogue backup at ${backup}; nothing was changed`);
      // A backup is named by its content digest: that checks its bytes against its name, not who wrote them.
      if (!hash(text).startsWith(id!.slice(id!.indexOf('-') + 1))) throw configuration(`the catalogue backup at ${backup} does not match its name; nothing was changed`);
      if (text === pair.catalogue) throw configuration('that backup is already the stored catalogue; nothing was changed');
      // An unreadable- backup is one a build could not read and rebuilt over. Only a build that decodes it and verifies
      // its seal (the newer release rolling forward) may put it back.
      if (id!.startsWith('unreadable-')) {
        try { parseCatalogue(text, false); }
        catch (error) {
          if (!(error instanceof Error)) throw error;
          throw configuration(`this release cannot read the catalogue backup at ${backup} (${error.message}); restore it with the release that wrote it; nothing was changed`);
        }
      }
      const raw = optionalObjectJson(text);
      const restoredDigest = typeof raw?.['digest'] === 'string' ? raw['digest'] : null;
      // What this release's startup would do with it: it serves only its own catalogue as stored, and adopts over a predecessor.
      let servedByThisBuild: boolean;
      try { servedByThisBuild = inspectCatalogue(text).kind === 'equal'; }
      catch (error) { if (!(error instanceof Error)) throw error; servedByThisBuild = false; }
      const kept = catalogueBackup(pair.catalogue, 'replaced');
      return { kept: kept.location!, restoredDigest, servedByThisBuild, async persist() {
        const published = await documents.transaction((current) => current.operator !== pair.operator || current.catalogue !== pair.catalogue
          ? { result: false }
          : { catalogue: text, catalogueBackup: { id: kept.id, document: pair.catalogue! }, result: true });
        if (!published) throw new StoreGenerationConflictError(undefined, operatorState(pair.operator!).state.storeGeneration ?? 0);
        warn(JSON.stringify({ event: 'catalogue_restored', backup, kept: kept.location, restoredDigest }));
      } };
    },
    async write(state, options?: StoreWriteOptions) {
      const pair = await documents.read();
      if (pair.operator === undefined) {
        const created = create(state);
        await documents.transaction((current) => {
          assertBaseline(current, pair, state);
          options?.guard?.(undefined);
          assertStoreGenerationSuccessor(undefined, state);
          return { ...created.pair, result: undefined };
        });
        remember(created.pair, created.state);
        return;
      }
      const snapshot = snapshots.get(pairRevision(pair));
      if (snapshot === undefined) throw new StoreGenerationConflictError(undefined, state.storeGeneration ?? 0);
      const before = snapshot.state;
      if (state.adminConfiguration === undefined) throw configuration('refusing to remove admin configuration from an initialized store');
      const operator = operatorDocument(state);
      const sameAuthority = !snapshot.catalogueReplacement && pair.catalogue !== undefined &&
        isDeepStrictEqual(state.catalogueAuthoring, before.catalogueAuthoring) &&
        isDeepStrictEqual(state.catalogueRecovery, before.catalogueRecovery) &&
        isDeepStrictEqual(state.catalogueReports, before.catalogueReports) &&
        isDeepStrictEqual(state.adminConfiguration, before.adminConfiguration) &&
        isDeepStrictEqual(state.compiledAuthoring, before.compiledAuthoring);
      const cachedCatalogue = parsedCatalogue !== undefined && parsedCatalogue.text === pair.catalogue ? parsedCatalogue.catalogue : undefined;
      if (sameAuthority && cachedCatalogue !== undefined) {
        publicationOf(state);
        const carried = boundApproval(pair.operator, cachedCatalogue);
        const operatorText = json(carried === undefined ? operator : { ...operator, detachedPlanApproval: carried });
        const currentOperator = operatorState(operatorText);
        const effective: StoreState = { ...currentOperator.state, ...latestPublication(currentOperator.state, cachedCatalogue),
          ...structuredClone({ catalogueAuthoring: before.catalogueAuthoring!,
            ...(before.catalogueRecovery === undefined ? {} : { catalogueRecovery: before.catalogueRecovery }),
            ...(before.catalogueReports === undefined ? {} : { catalogueReports: before.catalogueReports }),
            compiledAuthoring: before.compiledAuthoring!, adminConfiguration: before.adminConfiguration! }) };
        await documents.transaction((current) => {
          assertBaseline(current, pair, state);
          options?.guard?.(before);
          assertStoreGenerationSuccessor(before, state);
          assertNoCredentialVersionRegression(before, state);
          assertQualificationClaimsPreserved(before, state);
          return { operator: operatorText, result: undefined };
        });
        // Routing is unchanged, so a cached derivation of exactly these inputs
        // stays valid; any other cache is dropped rather than given the
        // catalogue's reviewed digest, which an operator approval may differ from.
        const intent = authorityIntent(currentOperator.aliases, currentOperator.customModels);
        if (derivedAuthority?.catalogueText !== pair.catalogue || derivedAuthority.intent !== intent) derivedAuthority = undefined;
        remember({ ...pair, operator: operatorText }, effective);
        return;
      }
      const operatorChanged = !isDeepStrictEqual(withoutPublication(canonicalOperator(json(operator))), withoutPublication(canonicalOperator(pair.operator)));
      const { catalogue, generated } = makeCatalogue(state);
      const rawCatalogue = pair.catalogue === undefined ? undefined : optionalObjectJson(pair.catalogue);
      const cachedIntent = authorityIntent(generated.adminConfiguration.aliases, generated.adminConfiguration.customModels ?? []);
      const cachedGenerated = structuredClone({ compiledAuthoring: generated.compiledAuthoring, adminConfiguration: generated.adminConfiguration });
      const planDigest = catalogue.detachedPlanDigest === undefined ? {} : { planDigest: catalogue.detachedPlanDigest };
      // A settings-only save leaves the catalogue bytes alone. A plan it changes
      // is approved in the operator document itself, so the settings and their
      // approval publish in one durable replacement.
      if (!snapshot.catalogueReplacement && rawCatalogue !== undefined &&
        isDeepStrictEqual(state.catalogueAuthoring, before.catalogueAuthoring) &&
        isDeepStrictEqual(state.catalogueRecovery, before.catalogueRecovery) &&
        isDeepStrictEqual(state.catalogueReports, before.catalogueReports) &&
        isDeepStrictEqual(withoutPlan(withoutPublication(catalogue)), withoutPlan(withoutPublication(rawCatalogue)))) {
        const stored = parseCatalogue(pair.catalogue!);
        const candidate = catalogue.detachedPlanDigest;
        const bound = boundApproval(pair.operator, stored);
        const approval: PlanApproval | undefined | null = candidate === undefined || candidate === stored.detachedPlanDigest ? undefined
          : bound?.planDigest === candidate ? bound
            : options?.approvedDetachedPlan === candidate ? { cataloguePublicationId: stored.storePublicationId, planDigest: candidate }
              : null;
        const operatorText = json(approval === undefined || approval === null ? operator : { ...operator, detachedPlanApproval: approval });
        let effective: StoreState | undefined;
        if (approval !== null) {
          derivedAuthority = { catalogueText: pair.catalogue!, intent: cachedIntent, ...planDigest, generated: cachedGenerated };
          effective = derive(operatorText, stored, undefined, pair.catalogue!);
        }
        await documents.transaction((current) => {
          assertBaseline(current, pair, state);
          if (approval === null) throw configuration('effective detached router plan changed without approval; run catalogue preview and apply with its exact review digest');
          options?.guard?.(before);
          assertStoreGenerationSuccessor(before, state);
          assertNoCredentialVersionRegression(before, state);
          assertQualificationClaimsPreserved(before, state);
          return { operator: operatorText, result: undefined };
        });
        remember({ ...pair, operator: operatorText }, effective!);
        return;
      }
      // Recording a plan in a newly published catalogue needs exact catalogue
      // review, even when the operator approved it for the stored publication.
      const planChanged = catalogue.detachedPlanDigest !== rawCatalogue?.['detachedPlanDigest'];
      const catalogueChanged = snapshot.catalogueReplacement || rawCatalogue === undefined || !isDeepStrictEqual(withoutPublication(catalogue), withoutPublication(rawCatalogue));
      const publishOperator = operatorChanged || !catalogueChanged;
      const operatorText = publishOperator ? json(operator) : pair.operator;
      const catalogueText = json(catalogue);
      // makeCatalogue has already compiled, admitted and verified this candidate.
      // Reuse that owned result only for its exact inputs. An operator-only
      // publication keeps the existing catalogue bytes, including its revision.
      const effectiveCatalogueText = catalogueChanged ? catalogueText : pair.catalogue!;
      derivedAuthority = { catalogueText: effectiveCatalogueText, intent: cachedIntent, ...planDigest, generated: cachedGenerated };
      const effective = derive(operatorText, catalogue, undefined, effectiveCatalogueText);
      const check = snapshot.catalogueReplacement && !publishOperator && accessCheck?.candidateRevision === storeRevisionIdentity(state) ? accessCheck : undefined;
      const underAccessLock = check === undefined ? undefined : async (lockedKeys: (() => Promise<readonly LockedAccessKeyScope[]>) | undefined) => {
        // Read through the publication's own transaction where the store offers it: a second connection could
        // wait forever on a pool the publication already holds.
        const now = lockedKeys === undefined ? await check.read() : catalogueKeyScopesOf(await lockedKeys());
        if (!isDeepStrictEqual(now === 'unavailable' ? null : now, check.expected)) throw new CatalogueKeyScopesChanged(state.storeGeneration ?? 0);
      };
      await documents.transaction((current) => {
        assertBaseline(current, pair, state);
        const comparisonUnavailable = snapshot.catalogueReplacement?.comparisonUnavailable ?? false;
        const approval = snapshot.catalogueReplacement?.approval;
        if ((planChanged || comparisonUnavailable) &&
          (approval === undefined || approval.planDigest !== catalogue.detachedPlanDigest ||
            approval.authoringDigest !== catalogue.digest || approval.candidateRevision !== storeRevisionIdentity(state))) {
          const reason = comparisonUnavailable
            ? 'replacing a catalogue whose detailed diff is unavailable requires approval'
            : 'effective detached router plan changed without approval';
          throw configuration(`${reason}; run catalogue preview and apply with its exact review digest`);
        }
        options?.guard?.(before);
        assertStoreGenerationSuccessor(before, state);
        assertNoCredentialVersionRegression(before, state);
        assertQualificationClaimsPreserved(before, state);
        if (operatorChanged && catalogueChanged) throw configuration('catalogue replacement cannot change operator configuration; repair operator intent separately');
        if (publishOperator) return { operator: operatorText, result: undefined };
        const backup = catalogueBackup(pair.catalogue, 'replaced');
        return { catalogue: catalogueText, ...(snapshot.catalogueReplacement && pair.catalogue !== undefined ? { catalogueBackup: { id: backup.id, document: pair.catalogue } } : {}), result: undefined };
      }, underAccessLock === undefined ? undefined : { underAccessLock });
      remember(publishOperator ? { ...pair, operator: operatorText } : { ...pair, catalogue: catalogueText }, effective);
    },
    async createIfAbsent(state) {
      assertStoreGenerationSuccessor(undefined, state);
      const created = create(state);
      const published = await documents.transaction((pair) => pair.operator === undefined
        ? { ...created.pair, result: true } : { result: false });
      if (published) remember(created.pair, created.state);
      return published;
    },
    async revision() {
      const pair = await documents.read();
      return pair.operator === undefined ? undefined : pairRevision(pair);
    },
    async prepareCatalogueReplacement(accessScopes, authoring = installed.authoring, approval, readAccessScopes) {
      // An operator approval is only ever the review digest preview printed.
      if (approval !== undefined && !/^sha256:[0-9a-f]{64}$/u.test(approval)) {
        throw configuration('catalogue approval must be the reviewDigest from catalogue preview (sha256:<64 hex digits>); nothing was changed');
      }
      const { beforeState, candidate, review } = reviewReplacement(await documents.read(), accessScopes, authoring, approval);
      accessCheck = readAccessScopes === undefined ? undefined : { candidateRevision: review.targetStoreRevision, expected: review.keyScopes, read: readAccessScopes };
      return { beforeState, candidate, review };
    },
  };
  return store;
}

/** API key scopes changed between the review and its publication: startup reviews again; apply needs a new preview. */
export class CatalogueKeyScopesChanged extends StoreGenerationConflictError {
  constructor(generation: number) {
    super(undefined, generation);
    this.message = 'refusing the catalogue publication: API key scopes changed after the review. Nothing was changed; run tokedex-gateway catalogue preview again and apply its new review digest.';
  }
}

export const CATALOGUE_UPGRADE_ENV = 'TOKEDEX_CATALOGUE_UPGRADE';

/** `auto` adopts an upgrade whose review is automatic at startup; `review` leaves every upgrade to catalogue apply. */
function catalogueUpgradeMode(env: EnvSource): 'auto' | 'review' {
  const raw = env[CATALOGUE_UPGRADE_ENV]?.trim();
  if (raw === undefined || raw === '' || raw === 'auto') return 'auto';
  if (raw === 'review') return raw;
  const shown = raw.length > 40 ? `${raw.slice(0, 40)}...` : raw;
  throw configuration(`${CATALOGUE_UPGRADE_ENV} must be auto or review (got "${shown}")`);
}

/** The digest a catalogue document records to approve an admitted effective detached router plan. */
export function detachedRouterPlanDigest(effective: object): string {
  return contentDigest('gateway-catalogue/detached-plan.v1', effective as JsonValue);
}

function nextPublication(state: StoreState): Publication { return { storeGeneration: (state.storeGeneration ?? 0) + 1, storePublicationId: randomUUID() }; }

class UnreadableCatalogue extends Error {
  constructor(readonly reason: CatalogueRecovery['reason'], ownership?: Error, message = `unreadable catalogue: ${reason}${ownership === undefined ? '' : ': ' + ownership.message}`) {
    super(message, ownership === undefined ? undefined : { cause: ownership });
  }
}

type CatalogueRefusal =
  | { readonly recovery: 'review' }
  | { readonly recovery: 'approval-required' | 'rebuild'; readonly digest: string };

/** Startup's own approval of an automatic review. Module-private, so no operator input can name it. */
const STARTUP_ADOPTION = Symbol('startup adoption of an automatic catalogue review');

export const CATALOGUE_PREDECESSOR_APPROVAL = 'The stored catalogue is a recognized predecessor. This upgrade needs review before the gateway adopts it.';
export const CATALOGUE_REBUILD_EFFECT = 'Rebuild keeps operator settings, keys and users. It saves the old catalogue and its reports in a backup. The installed catalogue replaces the old routing, including its detached plan and any catalogue overrides. Saved operator overrides stay in the operator store.';
export const CATALOGUE_REBUILD_FAILURE = 'If rebuild fails, stop. Keep the status JSON and the masked error for support. Remove credentials before sharing diagnostics.';

/** A stored catalogue this gateway cannot adopt automatically. */
export class CatalogueOutOfSync extends UnreadableCatalogue {
  readonly recovery: CatalogueRefusal['recovery'];
  /** Why the upgrade review stopped, as `catalogue preview` lists them. */
  readonly reasons: readonly string[];

  constructor(facts: { location: string; storedRevision: string; installedRevision: string; ownership: Error | undefined; reasons?: readonly string[];
    /** A newer release adopted its catalogue over this build's, keeping this build's as `backup`. */
    readonly upgradedBy?: { readonly backup: string; readonly storedCatalogueHash: string } } & CatalogueRefusal) {
    const { label, command: launcher, stop, access, envNote } = gatewayAdminLauncher(process.env);
    const command = `${launcher} catalogue`;
    const detail = facts.ownership === undefined ? '' : ` (${facts.ownership.message})`;
    super('schema', facts.ownership, facts.upgradedBy !== undefined ? [
      'A newer release of the gateway upgraded this store: it replaced this gateway\'s catalogue with its own, so this older release does not start on it.',
      `This gateway's catalogue was kept as ${facts.upgradedBy.backup}.`,
      'Inference and administration are unavailable on this gateway.',
      '',
      'Either:',
      '1. Roll forward: run the newer release, which serves this store as it is.',
      '2. Or go back to this release: stop every gateway on this store (every replica on a shared Postgres store), put the kept catalogue back, then start this release.',
      `   ${command} restore --backup ${quoteLauncherArgument(facts.upgradedBy.backup)} --acknowledge ${facts.upgradedBy.storedCatalogueHash}`,
      '   If the newer release also applied a database migration, restore the pre-upgrade backup instead.',
      '',
      'Details',
      `  Stored catalogue: ${facts.location}`,
      `  Stored catalogue revision: ${facts.storedRevision}`,
      `  Installed catalogue revision: ${facts.installedRevision}`,
      '  Keys, users and settings are safe; nothing was changed.',
    ].join('\n') : [
      facts.recovery === 'approval-required'
        ? CATALOGUE_PREDECESSOR_APPROVAL
        : `The stored catalogue and this gateway's catalogue are out of sync: the stored authority is unrecognized or incompatible, so this gateway cannot safely adopt it${detail}.`,
      ...((facts.reasons ?? []).length === 0 ? [] : ['', 'Why it needs review:', ...facts.reasons!.map((reason) => `  - ${reason}`), '']),
      'Inference and administration are unavailable while catalogue recovery is required.',
      '',
      `1. Check catalogue status (read-only, ${label}).`,
      ...(access === undefined ? [] : [`   ${access}`]),
      `   ${command} status --json`,
      ...(envNote === undefined ? [] : [`   ${envNote}`]),
      '',
      ...(facts.recovery === 'rebuild' ? [] : [
        '2. Preview the change (read-only).',
        `   ${command} preview`,
        ...(facts.recovery === 'review' ? [
          '   If preview fails, use the gateway version that wrote this catalogue or restore a backup.',
        ] : []),
        '',
        '3. Apply if preview succeeds and you accept the change (writes catalogue state).',
        '   Review the proposed catalogue, router plan, and disabled entries.',
        `   ${stop}`,
        `   ${command} apply --acknowledge '<reviewDigest>'`,
        '   Replace <reviewDigest> with the exact value from the preview. Restart after applying.',
        '',
      ]),
      ...(facts.recovery === 'approval-required' ? [
        'To decline the change, run the earlier release instead; this gateway changes nothing until you apply.',
        '',
      ] : []),
      ...(facts.recovery !== 'rebuild' ? [] : [
        '2. If you upgraded this gateway, rebuild from the installed catalogue (writes catalogue state).',
        `   ${CATALOGUE_REBUILD_EFFECT}`,
        `   ${stop}`,
        `   ${command} rebuild --acknowledge ${facts.digest}`,
        '   The command already contains the SHA-256 of the stored catalogue bytes. Copy it from startup or status JSON.',
        '   Restart after rebuilding.',
        `   ${CATALOGUE_REBUILD_FAILURE}`,
        '',
      ]),
      'Details',
      `  Stored catalogue: ${facts.location}`,
      `  Stored catalogue revision: ${facts.storedRevision}`,
      `  Installed catalogue revision: ${facts.installedRevision}`,
      ...(facts.recovery !== 'rebuild' ? [] : [`  File digest for rebuild: ${facts.digest}`]),
      '  Keys, users and settings are safe; nothing was changed.',
      '  If a newer gateway stored this catalogue, upgrade this gateway or restore a backup instead.',
    ].join('\n'));
    this.recovery = facts.recovery;
    this.reasons = facts.reasons ?? [];
  }
}

/** Whether a read failed because this build cannot load the stored catalogue: it is unparseable, fails its seals, or is one the installed authority does not admit. */
export function isUnreadableCatalogue(error: unknown): boolean {
  return error instanceof UnreadableCatalogue;
}

function validateRecovery(value: unknown): void {
  const recovery = record(value, 'catalogue recovery');
  expectKeys(recovery, ['hash', 'backup', 'timestamp', 'reason']);
  if (typeof recovery['hash'] !== 'string' || !/^[0-9a-f]{64}$/u.test(recovery['hash']) ||
    !(recovery['backup'] === null || typeof recovery['backup'] === 'string') ||
    typeof recovery['timestamp'] !== 'string' || !Number.isFinite(Date.parse(recovery['timestamp'])) ||
    !['unparseable', 'seal mismatch', 'schema', 'installed upgrade'].includes(String(recovery['reason']))) throw configuration('invalid catalogue recovery record');
}

function assertCatalogueSeals(authoring: CompiledGatewayAuthoring): void {
  const artifacts = [
    ['catalogue', 'catalogue.v1'], ['tenantConfiguration', 'tenant-configuration.v1'],
    ['adapterRegistry', 'adapter-registry-snapshot.v1'], ['behaviorContractRegistry', 'behavior-contract-registry-snapshot.v1'],
    ['projectionContractRegistry', 'projection-contract-registry-snapshot.v1'], ['routingStrategyRegistry', 'routing-strategy-registry-snapshot.v1'],
    ['modelGroupStrategyRegistry', 'model-group-strategy-registry-snapshot.v1'], ['modelMetadata', 'model-metadata.v3'],
  ] as const;
  for (const [key, domain] of artifacts) {
    const value = authoring[key];
    if (value === undefined && (key === 'modelGroupStrategyRegistry' || key === 'modelMetadata')) continue;
    let artifact: Parameters<typeof assertArtifactDigest>[1];
    try {
      const raw = record(value, key);
      if (typeof raw['revision'] !== 'string' || typeof raw['contentDigest'] !== 'string') throw configuration('invalid artifact seal');
      record(raw['revisionInputs'], 'revision inputs');
      artifact = raw as unknown as typeof artifact;
    } catch (error) {
      const ownership = upstreamCapabilityFailure(error);
      if (ownership !== undefined) throw new UnreadableCatalogue('schema', ownership);
      throw new UnreadableCatalogue('schema');
    }
    try { assertArtifactDigest(domain, artifact); } catch { throw new UnreadableCatalogue('seal mismatch'); }
  }
}
function publicationOf(state: Pick<StoreState, 'storeGeneration' | 'storePublicationId'>): Publication {
  const generation = state.storeGeneration ?? 0;
  if (!Number.isSafeInteger(generation) || generation < 0) throw configuration('invalid publication generation');
  if (!isStorePublicationId(state.storePublicationId)) throw configuration('invalid publication identity');
  return { storeGeneration: generation, storePublicationId: state.storePublicationId };
}
function opaquePublication(raw: Record<string, unknown>): Publication | undefined {
  return Number.isSafeInteger(raw['storeGeneration']) && Number(raw['storeGeneration']) >= 0 && isStorePublicationId(raw['storePublicationId'])
    ? { storeGeneration: Number(raw['storeGeneration']), storePublicationId: raw['storePublicationId'] } : undefined;
}
function latestPublication(operator: StoreState, catalogue?: Publication): Publication {
  const first = publicationOf(operator);
  return catalogue !== undefined && catalogue.storeGeneration >= first.storeGeneration ? publicationOf(catalogue) : first;
}
function planApproval(value: unknown): PlanApproval {
  const approval = record(value, 'detached plan approval');
  expectKeys(approval, ['cataloguePublicationId', 'planDigest']);
  const { cataloguePublicationId, planDigest } = approval;
  if (!isStorePublicationId(cataloguePublicationId) || typeof planDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(planDigest)) {
    throw configuration('invalid detached plan approval');
  }
  return { cataloguePublicationId, planDigest };
}
function withoutPlan(value: object): object { const { detachedPlanDigest: _plan, ...rest } = value as Record<string, unknown>; return rest; }
function withoutPublication(value: object): object { const { storeGeneration: _generation, storePublicationId: _identity, ...rest } = value as Record<string, unknown>; return rest; }
function hash(text: string): string { return createHash('sha256').update(text).digest('hex'); }
function pairRevision(pair: ConfigDocumentPair): string { return hash(JSON.stringify([pair.operator ?? null, pair.catalogue ?? null])); }
function json(value: unknown): string { return `${JSON.stringify(value, null, 2)}\n`; }
function configuration(message: string): GatewayError { return new GatewayError('Configuration', message); }
function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw configuration(`${label} must be an object`);
  return value as Record<string, unknown>;
}
function optionalObjectJson(text: string): Record<string, unknown> | undefined { try { return record(JSON.parse(text), 'catalogue'); } catch { return undefined; } }
function objectJson(text: string, location: string): Record<string, unknown> { try { return record(JSON.parse(text), 'document'); } catch { throw configuration(`invalid configuration document at ${location}`); } }
function expectKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw configuration('configuration document has an unexpected field');
}
