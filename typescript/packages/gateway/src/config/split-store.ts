import { upstreamCapabilityFailure } from '@tokedex/provider-configuration';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ConfigDocumentPair, ConfigDocumentPairStore, LockedAccessKeyScope } from '@tokedex/ports';
import { GatewayError, providerAllowed, type EnvSource } from '@tokedex/engine';
import { contentDigest, privateCopy, type JsonValue } from '@tokedex/provider-configuration';
import { assertArtifactDigest } from '@tokedex/provider-configuration/artifact-digests';
import { adminClaimedAddresses, servedPublicModelIds, createAdminConfiguration, narrowAdminAliases, verifyAdminPublication, authoringDigest, previewAdminTransition, adminDependencyChanges, routerDialectProviders, type AdminDependencyChange, type AdminTransitionPreview, type AdminConfiguration } from '../compiled/admin-configuration.js';
import { isCustomMember } from '../compiled/admin-intent.js';
import { comparableRetiredAuthoring, type RetiredBehaviour } from './retired-catalogue-shapes.js';
import { classifyCatalogueUpgrade, type ScopedAccessLoss } from './catalogue-upgrade-verdict.js';
import { catalogueKeyScopesOf, type CatalogueKeyScope, type CatalogueKeyScopes } from './catalogue-key-scopes.js';
import { freezeAuthoring, type CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { deriveAdmittedAdminConfiguration, installedAdminConfiguration, preparedAdminConfiguration, type AdminInstalledAuthority } from '../compiled/admin-lifecycle.js';
import { createStoreDocumentCodec, assertNoCredentialVersionRegression, assertQualificationClaimsPreserved, assertStoreGenerationSuccessor, StoreGenerationConflictError } from './store-document.js';
import { initialStoreState, isStorePublicationId, nextStoreState, storeRevisionIdentity, type CatalogueRecovery, type StoreState } from './store-state.js';
import { disabledAdminEntries } from '../compiled/admin-lifecycle.js';
import { resolveAdminReferences, type DisabledAdminEntry } from '../compiled/admin-references.js';
import type { ConfigStore, StoreWriteOptions } from './store.js';
import { catalogueRouterChanges, catalogueUpgradeReport } from '../compiled/catalogue-report.js';
import { catalogueChangeCounts, catalogueChangeLine, foldCatalogueChanges, parseCatalogueReports, type CatalogueModelChange, type CatalogueUpgradeReport } from '@tokedex/gateway-dashboard/client';
import { ModelMetadataArtifactSchema } from '@tokedex/provider-configuration/model-metadata';
import { catalogueServingSide, describeCatalogueChange } from '../compiled/catalogue-change.js';
import { publicModelIdKey, RESERVED_ADDRESS_PREFIX, storedOperatorModelId } from '../compiled/operator/declarations.js';
import { customModelsLosingProviderAccess } from '../compiled/operator/provider-credentials.js';
import { installedProviderHostedTemplate, isProviderHostedProtocol, providerHostedTemplate } from '@tokedex/custom-models';
import type { CompiledDeployment, CompiledModelGroup, CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import { gatewayAdminLauncher, quoteLauncherArgument } from '../admin-cli/launcher.js';

const OPERATOR_SCHEMA = 'gateway-operator-config.v1';
const CATALOGUE_SCHEMA = 'gateway-catalogue.v1';
interface Publication { readonly storeGeneration: number; readonly storePublicationId: string }
/** An operator save's approval of the plan its settings produce, bound to one catalogue publication. */
/** An operator's approval of another router plan for one catalogue publication, with what that plan serves. */
interface PlanApproval { readonly cataloguePublicationId: string; readonly planDigest: string; readonly exposureSummary?: unknown }
const EXPOSURE_SUMMARY_SCHEMA = 'gateway-exposure-summary.v1';
/** Each built-in router address the published plan served: per client dialect, the providers that served it. */
interface ExposureSummary { readonly schemaVersion: typeof EXPOSURE_SUMMARY_SCHEMA; readonly routers: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> }
interface CatalogueDocument extends Publication {
  readonly schemaVersion: typeof CATALOGUE_SCHEMA;
  readonly authoring: CompiledGatewayAuthoring;
  readonly digest: string;
  readonly detachedPlanDigest?: string;
  /** What the store served at publication, readable by a later build that cannot re-derive it; another version is ignored. */
  readonly exposureSummary?: unknown;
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
  /** What the review changes for each public model, in words; outside the review, so its digest never depends on them. Absent without a comparison. */
  readonly modelChanges?: readonly CatalogueModelChange[];
  /** Why the description could not be built; the review is unaffected. */
  readonly modelChangesError?: string;
}
export interface SplitConfigStore extends ConfigStore {
  readonly catalogueLocation: string;
  /** `keyScopes` reads the access store's key scopes for an upgrade review; without it every upgrade stops for review. */
  readAtStartup(adopt?: (upgrade: PreparedCatalogueUpgrade) => Promise<StoreState>, keyScopes?: () => Promise<CatalogueKeyScopes>): Promise<StoreState | undefined>;
  /** What `readAtStartup` would do, decided the same way, writing nothing. */
  decideCatalogueStartup(keyScopes: () => Promise<CatalogueKeyScopes>): Promise<CatalogueStartupDecision>;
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
/** What startup does with the stored documents; `catalogue check` reports it. */
export type CatalogueStartupDecision =
  | { readonly kind: 'empty' }
  /** `recordsSummary`: startup adds the exposure summary of the plan it serves to the catalogue document. */
  | { readonly kind: 'serve'; readonly recordsSummary?: true }
  /** `changes`: what the upgrade changes, the lines a stop message lists, so the check says it before startup adopts it. */
  | { readonly kind: 'adopt'; readonly reviewDigest: string; readonly impact: ReturnType<typeof upgradeCounts>; readonly changes: readonly string[]; readonly acknowledged: boolean; readonly staleAcknowledgment?: string }
  /** The stored catalogue is unreadable, or missing (`created`), and startup writes this build's. */
  | { readonly kind: 'rebuild'; readonly reason: CatalogueRecovery['reason']; readonly created: boolean }
  | { readonly kind: 'refuse'; readonly refusal: CatalogueOutOfSync };
type StartupDecision = Exclude<CatalogueStartupDecision, { kind: 'serve' | 'adopt' | 'rebuild' }>
  | { readonly kind: 'rebuild'; readonly reason: CatalogueRecovery['reason']; readonly created: boolean; readonly prepared: PreparedStartupRebuild }
  | { readonly kind: 'serve'; readonly state: StoreState; readonly summary?: string }
  | { readonly kind: 'adopt'; readonly reviewed: { readonly review: CatalogueReplacement['review']; readonly candidate: StoreState; readonly modelChanges?: readonly CatalogueModelChange[]; readonly modelChangesError?: string }; readonly acknowledged: boolean; readonly staleAcknowledgment?: string };

interface PreparedStartupRebuild {
  readonly state: StoreState;
  readonly plan: { readonly digest: string; readonly routers: readonly string[] } | undefined;
  persist(): Promise<StoreState | undefined>;
}

export interface CatalogueStartupInspection {
  readonly kind: 'equal' | 'known-predecessor' | 'refused';
  readonly refusal?: CatalogueOutOfSync;
  /** The backup of this build's catalogue, when a release replaced it before the stored predecessor was published. */
  readonly replacedBy?: string;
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
  let decodedCatalogue: { text: string; catalogue: CatalogueDocument } | undefined;
  let derivedAuthority: { catalogueText: string; intent: string; generated: Pick<ReturnType<typeof createAdminConfiguration>, 'compiledAuthoring' | 'adminConfiguration'>;
    copy?: () => Pick<StoreState, 'adminConfiguration' | 'compiledAuthoring'>; planDigest?: string } | undefined;
  type Approval = { readonly candidateRevision: string; readonly planDigest: string | undefined; readonly authoringDigest: string };
  type Replacement = { readonly comparisonUnavailable: boolean; readonly approval?: Approval };
  const snapshots = new Map<string, { state: StoreState; catalogueReplacement?: Replacement }>();
  function remember(pair: ConfigDocumentPair, state: StoreState, catalogueReplacement?: Replacement): StoreState {
    if (snapshots.size >= 8) snapshots.delete(snapshots.keys().next().value!);
    snapshots.set(pairRevision(pair), { state: privateCopy(state), ...(catalogueReplacement === undefined ? {} : { catalogueReplacement }) });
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
      const admitted = deriveAdmittedAdminConfiguration(installed, catalogue.authoring, operator.aliases, operator.customModels);
      const review = routerReview(admitted.authority);
      derived = derivedAuthority = { catalogueText, intent, generated: admitted.generated, copy: admitted.copy, ...(review === undefined ? {} : { planDigest: review.digest }) };
    }
    const operatorApproved = derived.planDigest !== undefined && operator.approval?.planDigest === derived.planDigest &&
      operator.approval.cataloguePublicationId === catalogue.storePublicationId;
    if (catalogue.detachedPlanDigest !== derived.planDigest && !operatorApproved) throw catalogueOutOfSync(catalogueText, catalogue.digest,
      configuration('effective detached router plan was not approved for this publication'), 'review');
    const { generated } = derived;
    const publication = latestPublication(operator.state, catalogue);
    return { ...operator.state, ...publication, ...privateCopy({ catalogueAuthoring: catalogue.authoring }),
      ...(catalogue.recovery === undefined ? {} : { catalogueRecovery: structuredClone(catalogue.recovery) }),
      ...(catalogue.reports === undefined ? {} : { catalogueReports: structuredClone(catalogue.reports) }),
      ...(derived.copy?.() ?? privateCopy({ compiledAuthoring: generated.compiledAuthoring, adminConfiguration: generated.adminConfiguration })) };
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
      ...(authority === undefined || review === undefined ? {} : { detachedPlanDigest: review.digest, exposureSummary: exposureSummaryOf(authority, installed.detachedRouters ?? []) }),
      ...(state.catalogueReports === undefined ? {} : { reports: state.catalogueReports }),
      ...(state.catalogueRecovery === undefined ? {} : { recovery: state.catalogueRecovery }) };
    return { catalogue, generated };
  }
  function catalogueOutOfSync(text: string | undefined, storedRevision = 'unknown', error?: unknown,
    recovery: 'rebuild' | 'review' | 'approval-required' = 'rebuild', reasons: readonly string[] = [], pending?: PendingCatalogueReview): CatalogueOutOfSync {
    return new CatalogueOutOfSync({ location: documents.catalogueLocation, storedRevision, reasons, ...(pending === undefined ? {} : { pending }),
      installedRevision: authoringDigest(installed.authoring), ownership: recovery !== 'rebuild' && error instanceof Error ? error : upstreamCapabilityFailure(error),
      ...(recovery === 'review' ? { recovery } : { recovery, digest: hash(text ?? '') }) });
  }
  /** The stored document, decoded and checked against its own digest and seals. Its authoring is immutable. */
  function decodeCatalogue(text: string): CatalogueDocument {
    if (decodedCatalogue?.text === text) return decodedCatalogue.catalogue;
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new UnreadableCatalogue('unparseable'); }
    let raw: Record<string, unknown>;
    try {
      raw = record(value, 'catalogue');
      expectKeys(raw, ['schemaVersion', 'authoring', 'digest', 'storeGeneration', 'storePublicationId', 'recovery', 'reports', 'detachedPlanDigest', 'exposureSummary']);
      if (raw['detachedPlanDigest'] !== undefined && (typeof raw['detachedPlanDigest'] !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(raw['detachedPlanDigest']))) throw configuration('invalid detached plan digest');
      if (raw['schemaVersion'] !== CATALOGUE_SCHEMA) throw configuration('obsolete catalogue envelope');
      publicationOf(raw);
      if (record(raw['authoring'], 'authoring')['schemaVersion'] !== 'compiled-gateway-authoring.v1') throw configuration('obsolete authoring envelope');
      if (raw['recovery'] !== undefined) validateRecovery(raw['recovery']);
      if (raw['reports'] !== undefined) parseCatalogueReports(raw['reports']);
    } catch (error) {
      throw catalogueOutOfSync(text, 'unknown', error);
    }
    const candidate = raw as unknown as CatalogueDocument;
    let storedRevision: string;
    try { storedRevision = authoringDigest(freezeAuthoring(candidate.authoring)); }
    catch { throw new UnreadableCatalogue('seal mismatch'); }
    if (storedRevision !== candidate.digest) throw new UnreadableCatalogue('seal mismatch');
    try { assertCatalogueSeals(candidate.authoring); }
    catch (error) {
      if (error instanceof UnreadableCatalogue && error.reason === 'schema') throw catalogueOutOfSync(text, 'unknown', error);
      throw error;
    }
    decodedCatalogue = { text, catalogue: candidate };
    return candidate;
  }
  /** decodeCatalogue, then this build's admission of what it holds, unless the caller only reads it. */
  function parseCatalogue(text: string, admit = true): CatalogueDocument {
    if (parsedCatalogue?.text === text) return parsedCatalogue.catalogue;
    const candidate = decodeCatalogue(text);
    if (!admit) return candidate;
    try {
      const initial = installedAdminConfiguration(installed, candidate.authoring);
      const generated = initial ?? createAdminConfiguration(candidate.authoring, undefined, undefined, installed.memberRoots);
      const review = initial !== undefined && installed.detachedRouters === undefined ? undefined : routerReview(installed.admit(generated.compiled, candidate.authoring));
      verifyAdminPublication(generated.adminConfiguration, generated.compiledAuthoring, candidate.authoring, installed.memberRoots);
      derivedAuthority = { catalogueText: text, intent: authorityIntent(generated.adminConfiguration.aliases, []), generated, ...(review === undefined ? {} : { planDigest: review.digest }) };
    } catch (error) {
      throw catalogueOutOfSync(text, candidate.digest, error);
    }
    parsedCatalogue = { text, catalogue: candidate };
    decodedCatalogue = undefined;
    return candidate;
  }
  function inspectCatalogue(text: string, catalogue = parseCatalogue(text, false)): CatalogueStartupInspection {
    const target = authoringDigest(installed.authoring);
    if (catalogue.digest === target) return { kind: 'equal' };
    // A newer release replaced this build's own catalogue, maybe followed by later ones: say so before anything else,
    // even when a later release republished a catalogue this build lists as a predecessor.
    const adoption = catalogue.reports?.findLast((report) => report.source === target && report.target !== target);
    // A catalogue this build lists as a predecessor may have been published over its own by a newer release, or by an
    // earlier one that a later release of this catalogue now replaces again. The digests cannot tell which, so a person
    // decides: the review is offered, never adopted on its own.
    if (adoption !== undefined && isKnownPredecessor(catalogue.digest, target)) return { kind: 'known-predecessor', replacedBy: adoption.backup };
    if (adoption !== undefined) {
      return { kind: 'refused', refusal: new CatalogueOutOfSync({ location: documents.catalogueLocation, storedRevision: catalogue.digest, installedRevision: target,
        ownership: undefined, recovery: 'review', upgradedBy: { backup: adoption.backup, storedCatalogueHash: hash(text) } }) };
    }
    // Whether a known predecessor is adopted is the upgrade review's verdict, which startup computes.
    if (isKnownPredecessor(catalogue.digest, target)) return { kind: 'known-predecessor' };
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
  function prepareRebuild(pair: ConfigDocumentPair, operator: ReturnType<typeof operatorState>, reason: CatalogueRecovery['reason'], publication = nextPublication(operator.state)): PreparedStartupRebuild {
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
    // cannot be computed, router-scoped keys are judged on the new plan alone (below).
    const routerIds = new Set((installed.detachedRouters ?? []).map(({ modelGroupId }) => modelGroupId));
    const servedRouters = (admittedAuthority: typeof admitted) => (admittedAuthority.composition.admittedPlan?.modelGroups ?? [])
      .filter(({ modelGroupId }) => routerIds.has(modelGroupId));
    // The plan the store served: the operator's approval bound to this publication when there is one, else the
    // catalogue document's digest. None means the store served no built-in routers.
    const bound = operator.approval?.cataloguePublicationId === previous.storePublicationId ? operator.approval : undefined;
    const boundApproval = bound?.planDigest;
    const servedPlanDigest = boundApproval ?? previous.detachedPlanDigest;
    let routersBefore: readonly CompiledModelGroup[] | undefined = [];
    if (baseline !== undefined && servedPlanDigest !== undefined) {
      try {
        const admittedBefore = installed.detachedRouters === undefined ? undefined : installed.admit(baseline.compiled, comparable);
        routersBefore = admittedBefore !== undefined && routerReview(admittedBefore)?.digest === servedPlanDigest ? servedRouters(admittedBefore) : undefined;
      } catch (error) { if (!(error instanceof Error)) throw error; routersBefore = undefined; }
    }
    // Unverified (a stored plan from another build never matches this build's), the stored side of a key scoped to a
    // built-in router, or to any reserved address, is the exposure summary the store recorded at publication. A store
    // published without one cannot be compared for such a key.
    const routersByAddress = new Map((installed.detachedRouters ?? []).map((router) => [publicModelIdKey(router.publicModelId), router]));
    const routerScoped = (model: string) => routersByAddress.has(publicModelIdKey(model)) || publicModelIdKey(model).startsWith(RESERVED_ADDRESS_PREFIX);
    // The document's summary describes the plan its own digest names; a bound approval of another plan carries its own.
    const summary = readExposureSummary(boundApproval !== undefined && boundApproval !== previous.detachedPlanDigest ? bound!.exposureSummary : previous.exposureSummary);
    const servedBefore = summary === undefined ? undefined
      : new Map(Object.entries(summary.routers).map(([publicModelId, dialects]) => [publicModelIdKey(publicModelId), { publicModelId, dialects }]));
    const scopedRoutersUncompared = routersBefore !== undefined || servedBefore !== undefined ? [] : (keyScopes ?? [])
      .filter((key) => key.allowedModels?.some(routerScoped) === true).map((key) => key.keyId);
    const { added, removed, changed, unchanged, addressKeys, unknownSemanticChange, access, scopedAccess } = baseline === undefined
      ? { added: null, removed: null, changed: null, unchanged: undefined, addressKeys: null, unknownSemanticChange: true, access: null, scopedAccess: null }
      : previewAdminTransition({
        baseline: baseline.compiledAuthoring, candidate: generated.compiledAuthoring,
        virtualKeys: operator.state.config.virtualKeys ?? [], storeRevision: storeRevisionIdentity(beforeState),
        includeAdditiveChanges: true, includeUnchanged: true, scopedKeys: keyScopes ?? [],
        detachedRouters: { before: routersBefore ?? [], after: servedRouters(admitted) },
        ...(roots === undefined ? {} : { roots }),
      });
    const address = ({ publicModelId, clientDialectId }: { readonly publicModelId: string; readonly clientDialectId: string }) => `${publicModelId} on ${clientDialectId}`;
    // Hosts, prices, limits and capabilities per changed model: for people, so never part of the digested review.
    let modelChanges: readonly CatalogueModelChange[] | undefined;
    let modelChangesError: string | undefined;
    if (baseline !== undefined && added !== null && removed !== null && changed !== null) {
      const metadata = (side: CompiledGatewayAuthoring) => side.modelMetadata === undefined ? undefined : ModelMetadataArtifactSchema.parse(side.modelMetadata);
      try { modelChanges = describeCatalogueChange(catalogueServingSide(baseline.compiled, metadata(comparable)), catalogueServingSide(generated.compiled, metadata(authoring)), { added, removed, changed, ...(unchanged === undefined ? {} : { unchanged }) }); }
      catch (error) { if (!(error instanceof Error)) throw error; modelChangesError = error.message; }
    }
    const losses = (modelScoped: boolean) => access === null || scopedAccess === null || keyScopes === null ? null : scopedAccess
      .filter((delta) => delta.removed.length > 0 && delta.unrestricted !== modelScoped)
      .map((delta) => ({ keyId: delta.keyId ?? null, addresses: delta.removed.map((entry) => entry.replace('\0', ' on ')).sort() }));
    // The transition saw no stored routers, so every router address a key reaches in the new plan is in its `added`:
    // the key loses each address it reached before, through a provider the summary records within its own provider
    // limits, that it does not reach now.
    const summaryRouterLosses = routersBefore !== undefined || servedBefore === undefined || scopedAccess === null ? [] : (keyScopes ?? []).flatMap((key) => {
      const reached = new Set(scopedAccess.find((delta) => delta.keyId === key.keyId)?.added.map((entry) => entry.replace('\0', ' on ')) ?? []);
      const addresses = (key.allowedModels ?? []).filter(routerScoped).flatMap((model) => {
        const served = servedBefore.get(publicModelIdKey(model));
        const layers = key.providers === null ? undefined : [{ source: 'key', providers: key.providers }];
        return served === undefined ? [] : Object.entries(served.dialects)
          .filter(([, providers]) => layers === undefined || providers.some((provider) => providerAllowed(layers, provider)))
          .map(([dialect]) => `${served.publicModelId} on ${dialect}`);
      }).filter((address) => !reached.has(address));
      return addresses.length === 0 ? [] : [{ keyId: key.keyId, addresses: [...new Set(addresses)].sort() }];
    });
    // A key scoped to models stops the upgrade when it loses one; a key confined only to providers is listed.
    const scopedAccessLost = mergeAccessLosses(losses(true), summaryRouterLosses);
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
      throw new CatalogueApprovalMismatch();
    }

    // The report names the backup the replacing write saves. Reports are not part of the store revision or the review.
    // It reads the stored catalogue through the same retired-shape rewrite; one this build still cannot read gets a minimal report.
    // The public model ids served before and after: one served on only one side is added or removed, as the change description says.
    const served = (rows: readonly { readonly publicModelId: string }[]) => new Set(rows.map(({ publicModelId }) => publicModelId));
    const [publicBefore, publicAfter] = added === null || removed === null || changed === null ? [new Set<string>(), new Set<string>()]
      : [served([...removed, ...changed.map((pair) => pair.before), ...(unchanged ?? []).map((pair) => pair.before)]),
        served([...added, ...changed.map((pair) => pair.after), ...(unchanged ?? []).map((pair) => pair.after)])];
    const facts = { id: proposed.storePublicationId!, backup: catalogueBackup(pair.catalogue, 'replaced').location!, timestamp: new Date().toISOString(),
      modelsAdded: [...publicAfter].filter((id) => !publicBefore.has(id)).sort(), modelsRemoved: [...publicBefore].filter((id) => !publicAfter.has(id)).sort() };
    let routerChanges: CatalogueUpgradeReport['routerChanges'];
    if (baseline !== undefined) {
      try { routerChanges = catalogueRouterChanges(routerReview(installed.admit(baseline.compiled, comparable))?.effective, plan?.effective); }
      catch (error) { if (!(error instanceof Error)) throw error; }
    }
    const listed = { verdict: review.verdict, reasons: review.reasons, ...(routerChanges === undefined ? {} : { routerChanges }),
      ...(retiredBehaviour === undefined ? {} : { retiredBehaviour }), ...(dependencyChanges === null ? {} : { dependencyChanges }),
      ...(removedUnscoped === null ? {} : { removedUnscoped }), ...(modelChanges === undefined ? {} : { modelChanges }) };
    const minimal = (): CatalogueUpgradeReport => ({ ...facts, source: previous.digest, target: authoringDigest(authoring), acknowledgedAt: null, priceChanges: [],
      disabled: disabledAdminEntries(proposed, { authoring, admit: installed.admit, ...(roots === undefined ? {} : { memberRoots: roots }),
        ...(installed.detachedRouters === undefined ? {} : { detachedRouters: installed.detachedRouters }) }, admitted).map(({ kind, id, message }) => ({ kind, id, reason: message })),
      comparisonUnavailable: true, ...listed });
    let report: CatalogueUpgradeReport;
    if (baseline === undefined) report = minimal();
    else {
      try { report = { ...catalogueUpgradeReport(comparable, authoring, proposed, facts, installed), source: previous.digest, ...listed }; }
      catch (error) { if (!(error instanceof Error)) throw error; report = minimal(); }
    }
    const candidate: StoreState = { ...proposed, catalogueReports: [...(previous.reports ?? []), report] };
    // Startup approves its own review only when the verdict is automatic; any other verdict records no approval.
    const approved = approval === STARTUP_ADOPTION ? (review.verdict === 'automatic' ? reviewDigest : undefined) : approval;
    remember(pair, beforeState, { comparisonUnavailable: baseline === undefined, ...(approved === undefined ? {} : { approval: {
      candidateRevision: review.targetStoreRevision, planDigest: plan?.digest, authoringDigest: review.candidateDigest,
    } }) });
    return { beforeState, candidate, previous, review: { ...review, reviewDigest }, ...(modelChanges === undefined ? {} : { modelChanges }),
      ...(modelChangesError === undefined ? {} : { modelChangesError }) };
  }
  /**
   * A store published before exposure summaries, holding exactly this build's catalogue and serving the plan its
   * document names, records what that plan serves, so the next upgrade can compare router-scoped keys. Only the
   * derived summary is added; a store that changed meanwhile, or cannot be written, is left as it is.
   */
  /**
   * The catalogue document with the exposure summary this build records, or undefined when it records none: only for
   * a store holding exactly this build's catalogue with no summary at all (a newer build's summary is never replaced),
   * serving the plan its document names, and under TOKEDEX_CATALOGUE_UPGRADE=auto (review writes nothing on its own).
   */
  function exposureSummaryToRecord(pair: ConfigDocumentPair): string | undefined {
    const catalogue = parseCatalogue(pair.catalogue!);
    if (catalogueUpgradeMode(env) !== 'auto' || installed.detachedRouters === undefined || catalogue.detachedPlanDigest === undefined || catalogue.exposureSummary !== undefined) return undefined;
    const operator = operatorState(pair.operator!);
    const generated = createAdminConfiguration(catalogue.authoring, operator.aliases, operator.customModels, installed.memberRoots);
    const admitted = installed.admit(generated.compiled, catalogue.authoring);
    if (routerReview(admitted)?.digest !== catalogue.detachedPlanDigest) return undefined;
    return json({ ...catalogue, exposureSummary: exposureSummaryOf(admitted, installed.detachedRouters) });
  }
  /**
   * Record what this build's plan serves, so the next upgrade can compare router-scoped keys. Only the derived summary
   * is added, and the document it replaces is kept as a backup that `catalogue restore` puts back. A store that changed
   * meanwhile, or cannot be written, is left as it is.
   */
  async function recordExposureSummary(pair: ConfigDocumentPair, state: StoreState, text: string): Promise<void> {
    const kept = catalogueBackup(pair.catalogue, 'replaced');
    try {
      await documents.transaction((current) => {
        assertBaseline(current, pair, state);
        return { catalogue: text, catalogueBackup: { id: kept.id, document: pair.catalogue! }, result: undefined };
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      warn(JSON.stringify({ event: 'catalogue_exposure_summary_skipped', reason: error.message }));
      return;
    }
    const cached = derivedAuthority;
    if (cached !== undefined && cached.catalogueText === pair.catalogue) derivedAuthority = { ...cached, catalogueText: text };
    remember({ ...pair, catalogue: text }, state);
    warn(JSON.stringify({ event: 'catalogue_exposure_summary_recorded', catalogue: parseCatalogue(text).digest, backup: kept.location }));
  }

  /** The refusal for a known predecessor whose upgrade review is not automatic, or the review startup adopts. */
  // The key scopes the last review compared, and how to read them again. A catalogue publication of exactly that
  // review's candidate re-reads them while key writes are held off, and refuses if they changed.
  let accessCheck: { readonly candidateRevision: string; readonly expected: readonly CatalogueKeyScope[] | null; readonly read: () => Promise<CatalogueKeyScopes> } | undefined;
  function reviewKnownPredecessor(pair: ConfigDocumentPair, digest: string, keyScopes: CatalogueKeyScopes, approval?: typeof STARTUP_ADOPTION, replacedBy?: string) {
    const mode = catalogueUpgradeMode(env);
    const acknowledged = catalogueAcknowledgment(env);
    let reviewed: ReturnType<typeof reviewReplacement>;
    try { reviewed = reviewReplacement(pair, keyScopes, installed.authoring, approval); }
    catch (error) {
      return { refusal: catalogueOutOfSync(pair.catalogue, digest, error, 'approval-required',
        [...replacedByReason(replacedBy), CATALOGUE_REVIEW_UNAVAILABLE]) };
    }
    const { review } = reviewed;
    // An approval of another review never counts; an upgrade that needs none is adopted, and the stale value is reported.
    if (review.verdict === 'automatic' && mode === 'auto' && replacedBy === undefined) {
      return acknowledged === undefined || acknowledged === review.reviewDigest ? { reviewed } : { reviewed, staleAcknowledgment: acknowledged };
    }
    // The operator approved exactly this review in the deployment's settings: adopt it as catalogue apply would.
    // Any other digest approves nothing.
    if (acknowledged === review.reviewDigest) {
      return { reviewed: approval === STARTUP_ADOPTION ? reviewReplacement(pair, keyScopes, installed.authoring, acknowledged) : reviewed, acknowledged: true };
    }
    const reasons = [
      ...replacedByReason(replacedBy),
      ...(review.verdict !== 'automatic' ? review.reasons : replacedBy !== undefined ? []
        : [`${CATALOGUE_UPGRADE_ENV} is review, so this gateway adopts a catalogue upgrade only when it is approved, even one its review allows.`]),
    ];
    return { refusal: catalogueOutOfSync(pair.catalogue, digest, undefined, 'approval-required', reasons,
      { reviewDigest: review.reviewDigest, changes: catalogueReviewSummary(review, reviewed.modelChanges),
        impact: recoveryImpact(reviewed),
        ...(acknowledged === undefined ? {} : { staleAcknowledgment: acknowledged }) }) };
  }
  /**
   * What startup does with the stored documents, decided without writing: `readAtStartup` acts on it, and
   * `catalogue check` reports it. `approval` is startup's own adoption, which only startup passes.
   */
  async function decideStartup(pair: ConfigDocumentPair, keyScopes: () => Promise<CatalogueKeyScopes>, approval?: typeof STARTUP_ADOPTION): Promise<StartupDecision> {
    const mode = catalogueUpgradeMode(env);
    // A malformed approval refuses every path, before any catalogue is read, rebuilt or adopted.
    catalogueAcknowledgment(env);
    if (pair.operator === undefined) return { kind: 'empty' };
    let catalogue: CatalogueDocument | undefined;
    let reason: CatalogueRecovery['reason'] = 'unparseable';
    if (pair.catalogue !== undefined) {
      try { catalogue = parseCatalogue(pair.catalogue, false); }
      catch (error) {
        if (error instanceof CatalogueOutOfSync) return { kind: 'refuse', refusal: error };
        if (!(error instanceof UnreadableCatalogue)) throw error;
        reason = error.reason;
      }
    }
    if (catalogue !== undefined) {
      const inspection = inspectCatalogue(pair.catalogue!, catalogue);
      if (inspection.kind === 'equal') {
        // This build's catalogue still serves only a plan its document or a bound operator approval names.
        try {
          const state = remember(pair, derive(pair.operator, parseCatalogue(pair.catalogue!), operatorState(pair.operator), pair.catalogue));
          const summary = exposureSummaryToRecord(pair);
          return { kind: 'serve', state, ...(summary === undefined ? {} : { summary }) };
        }
        catch (error) { if (error instanceof CatalogueOutOfSync) return { kind: 'refuse', refusal: error }; throw error; }
      }
      if (inspection.kind === 'refused') return { kind: 'refuse', refusal: inspection.refusal! };
      // A known predecessor gets the review `catalogue preview` prints.
      const decided = reviewKnownPredecessor(pair, catalogue.digest, await keyScopes(), approval, inspection.replacedBy);
      if (decided.refusal !== undefined) return { kind: 'refuse', refusal: decided.refusal };
      return { kind: 'adopt', reviewed: decided.reviewed, acknowledged: decided.acknowledged === true,
        ...(decided.staleAcknowledgment === undefined ? {} : { staleAcknowledgment: decided.staleAcknowledgment }) };
    }
    // In review mode a person decides: a rebuild drops the stored catalogue's overrides, so an unreadable one waits
    // for catalogue rebuild. A missing one has nothing to lose and is created.
    if (mode === 'review' && pair.catalogue !== undefined) return { kind: 'refuse', refusal: catalogueOutOfSync(pair.catalogue, 'unknown', new UnreadableCatalogue(reason)) };
    // The candidate is derived here, so saved settings this build cannot serve refuse check as they refuse startup.
    return { kind: 'rebuild', reason, created: pair.catalogue === undefined, prepared: prepareRebuild(pair, operatorState(pair.operator), reason) };
  }
  const store: SplitConfigStore = {
    location: documents.location,
    catalogueLocation: documents.catalogueLocation,
    encodePair: (state) => create(state).pair,
    async readStartupServer() {
      const pair = await documents.read();
      if (pair.operator === undefined) throw configuration('no saved operator configuration');
      const { port, masterKeyVerifier } = operatorState(pair.operator).state.config.server;
      return { port, masterKeyVerifier };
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
        const { refusal } = reviewKnownPredecessor(pair, parseCatalogue(pair.catalogue, false).digest, keyScopes, undefined, inspection.replacedBy);
        return refusal === undefined ? inspection : { kind: 'refused', refusal };
      }
      catch (error) {
        if (!(error instanceof CatalogueOutOfSync)) throw error;
        return { kind: 'refused', refusal: error };
      }
    },
    async decideCatalogueStartup(keyScopes) {
      const decision = await decideStartup(await documents.read(), keyScopes);
      switch (decision.kind) {
        case 'adopt': return { kind: 'adopt', reviewDigest: decision.reviewed.review.reviewDigest, acknowledged: decision.acknowledged,
          changes: catalogueReviewSummary(decision.reviewed.review, decision.reviewed.modelChanges),
          impact: upgradeCounts(decision.reviewed),
          ...(decision.staleAcknowledgment === undefined ? {} : { staleAcknowledgment: decision.staleAcknowledgment }) };
        case 'serve': return { kind: 'serve', ...(decision.summary === undefined ? {} : { recordsSummary: true as const }) };
        case 'rebuild': return { kind: 'rebuild', reason: decision.reason, created: decision.created };
        default: return decision;
      }
    },
    async readAtStartup(adopt, keyScopes = async () => 'unavailable') {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const pair = await documents.read();
        const decision = await decideStartup(pair, keyScopes, STARTUP_ADOPTION);
        if (decision.kind === 'empty') return undefined;
        if (decision.kind === 'refuse') throw decision.refusal;
        if (decision.kind === 'serve') {
          if (decision.summary !== undefined) await recordExposureSummary(pair, decision.state, decision.summary);
          return decision.state;
        }
        if (decision.kind === 'adopt') {
          // An automatic verdict, or the operator's approval of exactly this review, adopts the candidate
          // `catalogue apply` would write, through the same write, which saves the replaced document.
          const { reviewed: { review, candidate, modelChangesError }, acknowledged, staleAcknowledgment } = decision;
          accessCheck = { candidateRevision: review.targetStoreRevision, expected: review.keyScopes, read: keyScopes };
          if (adopt === undefined) throw configuration('known catalogue predecessor requires the audited gateway startup owner; nothing was changed');
          try {
            return await adopt({ beforeRevision: review.expectedStoreRevision, candidateRevision: review.targetStoreRevision,
              ...(review.detachedPlan === undefined ? {} : { planDigest: review.detachedPlan.candidateDigest }), async persist() {
              await store.write(candidate);
              const adopted = await store.read();
              if (adopted === undefined) throw new StoreGenerationConflictError(undefined, candidate.storeGeneration ?? 0);
              const report = candidate.catalogueReports!.at(-1)!;
              warn(JSON.stringify({ event: 'catalogue_adopted', verdict: review.verdict, ...(acknowledged ? { approvedBy: CATALOGUE_ACKNOWLEDGE_ENV, reviewDigest: review.reviewDigest } : {}), report: report.id, source: report.source, target: report.target, backup: report.backup }));
              if (report.modelChanges !== undefined) {
                const { added, changed, removed } = catalogueChangeCounts(report.modelChanges);
                warn(`Catalogue updated: ${added} ${added === 1 ? 'model' : 'models'} added, ${changed} changed, ${removed} removed. The dashboard's catalogue banner and \`catalogue status --json\` show what changed for each model.`);
              } else if (modelChangesError !== undefined) {
                warn(`Catalogue updated; the change for each model could not be described (${modelChangesError}). The dashboard's catalogue banner shows the change by kind.`);
              }
              // Reported only once the adoption is published: a refused write adopted nothing.
              if (staleAcknowledgment !== undefined) {
                warn(JSON.stringify({ event: 'catalogue_acknowledgement_unused', configured: staleAcknowledgment, reviewDigest: review.reviewDigest,
                  reason: `${CATALOGUE_ACKNOWLEDGE_ENV} names another review; this upgrade needs no approval, so it was adopted and the value approved nothing` }));
              }
              return adopted;
            } });
          } catch (error) { if (!(error instanceof StoreGenerationConflictError)) throw error; }
          continue;
        }
        // An unreadable catalogue approved no plan; rebuilding adopts only this build's shipped reviewed plan.
        const rebuild = decision.prepared;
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
      // A router plan approval no longer binds once another catalogue is restored. Its exposure summary is dropped,
      // because releases before it was added refuse a settings document that holds one; the approval itself stays.
      const operatorRaw = objectJson(pair.operator, documents.location);
      const approvalRaw = operatorRaw['detachedPlanApproval'];
      const operator = approvalRaw !== null && typeof approvalRaw === 'object' && 'exposureSummary' in approvalRaw
        ? json({ ...operatorRaw, detachedPlanApproval: Object.fromEntries(Object.entries(approvalRaw).filter(([key]) => key !== 'exposureSummary')) })
        : undefined;
      return { kept: kept.location!, restoredDigest, servedByThisBuild, async persist() {
        const conflict = () => new StoreGenerationConflictError(undefined, operatorState(pair.operator!).state.storeGeneration ?? 0);
        // The summary goes first, in its own write, and the catalogue second: a file store renames one document at a
        // time, so a failure between them leaves a settings document every release reads and the same catalogue
        // digest, and the same restore runs again.
        if (operator !== undefined) {
          const cleaned = await documents.transaction((current) => current.operator !== pair.operator || current.catalogue !== pair.catalogue
            ? { result: false }
            : { operator, result: true });
          if (!cleaned) throw conflict();
        }
        const expected = operator ?? pair.operator;
        const published = await documents.transaction((current) => current.operator !== expected || current.catalogue !== pair.catalogue
          ? { result: false }
          : { catalogue: text, catalogueBackup: { id: kept.id, document: pair.catalogue! }, result: true });
        if (!published) throw conflict();
        warn(JSON.stringify({ event: 'catalogue_restored', backup, kept: kept.location, restoredDigest, ...(operator === undefined ? {} : { approvalSummaryDropped: true }) }));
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
          ...privateCopy({ catalogueAuthoring: before.catalogueAuthoring!,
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
      const cachedGenerated = privateCopy({ compiledAuthoring: generated.compiledAuthoring, adminConfiguration: generated.adminConfiguration });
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
            : options?.approvedDetachedPlan === candidate ? { cataloguePublicationId: stored.storePublicationId, planDigest: candidate,
              ...(catalogue.exposureSummary === undefined ? {} : { exposureSummary: catalogue.exposureSummary }) }
              : null;
        const operatorText = json(approval === undefined || approval === null ? operator : { ...operator, detachedPlanApproval: approval });
        let effective: StoreState | undefined;
        if (approval !== null) {
          derivedAuthority = { catalogueText: pair.catalogue!, intent: cachedIntent, ...planDigest, generated: cachedGenerated };
          effective = derive(operatorText, stored, undefined, pair.catalogue);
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
      const { beforeState, candidate, review, modelChanges } = reviewReplacement(await documents.read(), accessScopes, authoring, approval);
      accessCheck = readAccessScopes === undefined ? undefined : { candidateRevision: review.targetStoreRevision, expected: review.keyScopes, read: readAccessScopes };
      return { beforeState, candidate, review, ...(modelChanges === undefined ? {} : { modelChanges }) };
    },
  };
  return store;
}

/** An approval names a review the store no longer gives: its revision, the candidate plan or the key scopes moved. */
export class CatalogueApprovalMismatch extends GatewayError {
  constructor() { super('Configuration', 'catalogue approval does not match the current store revision and candidate plan; run catalogue preview again'); }
}

/** API key scopes changed between the review and its publication: startup reviews again; apply needs a new preview. */
export class CatalogueKeyScopesChanged extends StoreGenerationConflictError {
  constructor(generation: number) {
    super(undefined, generation);
    this.message = 'refusing the catalogue publication: API key scopes changed after the review. Nothing was changed; run tokedex-gateway catalogue preview again and apply its new review digest.';
  }
}

export const CATALOGUE_UPGRADE_ENV = 'TOKEDEX_CATALOGUE_UPGRADE';
export const CATALOGUE_ACKNOWLEDGE_ENV = 'TOKEDEX_CATALOGUE_ACKNOWLEDGE';

/** The review digest an operator approved in the deployment's settings; unset approves nothing. */
function catalogueAcknowledgment(env: EnvSource): string | undefined {
  const raw = env[CATALOGUE_ACKNOWLEDGE_ENV]?.trim();
  if (raw === undefined || raw === '') return undefined;
  if (!/^sha256:[0-9a-f]{64}$/u.test(raw)) throw configuration(`${CATALOGUE_ACKNOWLEDGE_ENV} must be the review digest the gateway printed (sha256:<64 hex digits>)`);
  return raw;
}

function replacedByReason(backup: string | undefined): readonly string[] {
  return backup === undefined ? [] : [`A release replaced this gateway's catalogue with the stored one, keeping this gateway's at ${backup}. If that release is newer than this one, run it instead; approve only if this release is the newer.`];
}

/** The catalogue startup settings, refused when malformed before any backend opens, so nothing is migrated or written. */
export function assertCatalogueStartupSettings(env: EnvSource): void {
  catalogueUpgradeMode(env);
  catalogueAcknowledgment(env);
  recoverySignInEnabled(env);
}

const CATALOGUE_RECOVERY_SIGNIN_ENV = 'TOKEDEX_CATALOGUE_RECOVERY_SIGNIN';

/** Whether the recovery listener offers an Owner sign-in to approve a pending review: on unless set to off. */
export function recoverySignInEnabled(env: EnvSource): boolean {
  const raw = env[CATALOGUE_RECOVERY_SIGNIN_ENV]?.trim();
  if (raw === undefined || raw === '' || raw === 'on') return true;
  if (raw === 'off') return false;
  throw configuration(`${CATALOGUE_RECOVERY_SIGNIN_ENV} must be on or off`);
}

/** `auto` adopts an upgrade whose review is automatic at startup; `review` leaves every upgrade to catalogue apply. */
export function catalogueUpgradeMode(env: EnvSource): 'auto' | 'review' {
  const raw = env[CATALOGUE_UPGRADE_ENV]?.trim();
  if (raw === undefined || raw === '' || raw === 'auto') return 'auto';
  if (raw === 'review') return raw;
  const shown = raw.length > 40 ? `${raw.slice(0, 40)}...` : raw;
  throw configuration(`${CATALOGUE_UPGRADE_ENV} must be auto or review (got "${shown}")`);
}

/** What a published plan serves on its built-in routers, for a later build that cannot re-derive the plan. */
export function exposureSummaryOf(admitted: ReturnType<AdminInstalledAuthority['admit']>, routers: readonly { readonly modelGroupId: string }[]): ExposureSummary {
  const ids = new Set(routers.map(({ modelGroupId }) => modelGroupId));
  const rows = (admitted.composition.admittedPlan?.modelGroups ?? []).filter(({ modelGroupId }) => ids.has(modelGroupId));
  return { schemaVersion: EXPOSURE_SUMMARY_SCHEMA, routers: routerDialectProviders(admitted.input as CompiledProviderConfiguration, rows) };
}

/** This build's summary, or undefined for none, another version or a malformed one: the routers are then uncompared. */
function readExposureSummary(value: unknown): ExposureSummary | undefined {
  if (typeof value !== 'object' || value === null || (value as { schemaVersion?: unknown }).schemaVersion !== EXPOSURE_SUMMARY_SCHEMA) return undefined;
  const routers = (value as { routers?: unknown }).routers;
  if (typeof routers !== 'object' || routers === null || Array.isArray(routers)) return undefined;
  const list = (entry: unknown) => Array.isArray(entry) && entry.every((item) => typeof item === 'string');
  return Object.values(routers).every((dialects) => typeof dialects === 'object' && dialects !== null && !Array.isArray(dialects) && Object.values(dialects).every(list))
    ? value as ExposureSummary : undefined;
}

function mergeAccessLosses(losses: readonly ScopedAccessLoss[] | null, more: readonly ScopedAccessLoss[]): readonly ScopedAccessLoss[] | null {
  if (losses === null || more.length === 0) return losses;
  const merged = new Map(losses.map((loss) => [loss.keyId, loss.addresses]));
  for (const { keyId, addresses } of more) merged.set(keyId, [...new Set([...merged.get(keyId) ?? [], ...addresses])].sort());
  return [...merged].map(([keyId, addresses]) => ({ keyId, addresses }));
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

/** The stop message's line on what is unavailable; `catalogue check` prints its own in its place, as nothing has stopped. */
export const CATALOGUE_STOPPED_FOR_APPROVAL = 'Inference and administration are unavailable until the change is approved, or the earlier release runs again.';
export const CATALOGUE_CHECKED_FOR_APPROVAL = 'If this image starts now, it stops, not ready, until the change is approved. The check changed nothing: a gateway already running is unchanged.';
export const CATALOGUE_REVIEW_UNAVAILABLE = 'The gateway recognised the stored catalogue but could not prepare a catalogue review. Nothing was applied.';
export const CATALOGUE_PREDECESSOR_APPROVAL = 'The stored catalogue is a recognized predecessor. This upgrade needs review before the gateway adopts it.';
export const CATALOGUE_REBUILD_EFFECT = 'Rebuild keeps operator settings, keys and users. It saves the old catalogue and its reports in a backup. The installed catalogue replaces the old routing, including its detached plan and any catalogue overrides. Saved operator overrides stay in the operator store.';
export const CATALOGUE_REBUILD_FAILURE = 'If rebuild fails, stop. Keep the status JSON and the masked error for support. Remove credentials before sharing diagnostics.';

/** An upgrade review a person can approve: its digest and what it changes. */
export interface PendingCatalogueReview {
  readonly reviewDigest: string;
  readonly changes: readonly string[];
  /** Owner-only display data, derived after the review digest is sealed. */
  readonly impact: ReturnType<typeof recoveryImpact>;
  /** The configured approval, when it names another review. */
  readonly staleAcknowledgment?: string;
}

function upgradeCounts({ review, modelChanges }: Pick<CatalogueReplacement, 'review' | 'modelChanges'>) {
  if (modelChanges === undefined) return null;
  const conflicts = new Set([...(review.customModelsShadowed ?? []),
    ...(review.customModelsUnavailable ?? []).map(({ publicModelId }) => publicModelId)].map(publicModelIdKey));
  return { ...catalogueChangeCounts(modelChanges), conflicts: conflicts.size };
}

// Keep the full review, key scopes, operator declarations and backup location out of the browser.
function recoveryImpact({ review, modelChanges: models, candidate }: Pick<CatalogueReplacement, 'review' | 'modelChanges' | 'candidate'>) {
  const conflicts = new Map<string, { id: string; shadowed: boolean }>();
  for (const { publicModelId: id } of review.customModelsUnavailable ?? []) {
    conflicts.set(publicModelIdKey(id), { id, shadowed: false });
  }
  for (const id of review.customModelsShadowed ?? []) {
    conflicts.set(publicModelIdKey(id), { id, shadowed: true });
  }
  // A saved entry can be malformed. Only a recognised protocol name may cross this boundary with its public ID.
  const savedProtocols = new Map<string, string>();
  for (const entry of candidate.adminConfiguration?.customModels ?? []) {
    const id = storedOperatorModelId(entry);
    if (id !== undefined && typeof entry === 'object' && entry !== null && 'protocol' in entry && isProviderHostedProtocol(entry.protocol)) {
      savedProtocols.set(publicModelIdKey(id), entry.protocol);
    }
  }
  return {
    counts: models === undefined ? null : catalogueChangeCounts(models),
    models: models?.map((model) => ({ change: model.change, line: catalogueChangeLine(model) })) ?? [],
    conflicts: [...conflicts].map(([key, conflict]) => ({
      ...conflict, protocol: savedProtocols.get(key) ?? null,
      incoming: (models ?? []).filter((model) => model.change !== 'removed' && publicModelIdKey(model.publicModelId) === key).map(catalogueChangeLine),
    })),
    modelLosses: review.scopedAccessLost,
    providerLosses: review.scopedProviderAccessLost,
    disabled: review.disabled.map(({ kind, id }) => ({ kind, id })),
    lostMembers: review.customRouterMembersLost,
    routers: candidate.catalogueReports?.at(-1)?.routerChanges ?? null,
  };
}

/** The model lines a stop message prints before pointing to `catalogue preview` for the rest. */
const SHOWN_MODEL_CHANGES = 20;

/**
 * The described model changes as the stop message prints them: each one a person acts on, up to a limit and then a
 * count by kind, and the models that changed only in request handling as one count.
 */
function modelChangeLines(modelChanges: readonly CatalogueModelChange[]): readonly string[] {
  const { listed, requestHandlingOnly } = foldCatalogueChanges(modelChanges);
  const shown = listed.slice(0, SHOWN_MODEL_CHANGES);
  const hidden = listed.slice(SHOWN_MODEL_CHANGES);
  // A model with a line shown is not one more model, though another of its lines is hidden.
  const shownModels = new Set(shown.map(({ publicModelId }) => publicModelId));
  const { added, changed, removed } = catalogueChangeCounts(hidden.filter(({ publicModelId }) => !shownModels.has(publicModelId)));
  const more = removed + added + changed;
  const total = catalogueChangeCounts(modelChanges);
  const models = (count: number) => `${count} ${count === 1 ? 'model' : 'models'}`;
  return [
    // The counts the adoption log and the dashboard banner give: distinct models, each counted once.
    ...(modelChanges.length === 0 ? [] : [`Models added: ${total.added}; changed: ${total.changed}; removed: ${total.removed}`]),
    ...shown.map(catalogueChangeLine),
    ...(hidden.length === 0 ? [] : [more > 0 ? `${models(more).replace(/ /u, ' more ')}: ${removed} removed, ${added} added, ${changed} changed; catalogue preview lists them all`
      : `${hidden.length} more ${hidden.length === 1 ? 'line' : 'lines'} for the models above; catalogue preview lists them all`]),
    ...(requestHandlingOnly.length === 0 ? [] : [`${models(requestHandlingOnly.length)} changed only in request handling, not in hosts, prices, limits or capabilities; catalogue preview lists them`]),
  ];
}

/** What a review changes, one line each, as the stop message lists it: each model's change in words when it was described. */
export function catalogueReviewSummary(review: CatalogueReplacement['review'], modelChanges?: readonly CatalogueModelChange[]): readonly string[] {
  const models = (rows: readonly { readonly publicModelId: string }[] | null) => [...new Set((rows ?? []).map(({ publicModelId }) => publicModelId))].sort();
  const list = (label: string, ids: readonly string[]) => ids.length === 0 ? []
    : [`${label}: ${ids.length} (${ids.slice(0, 8).join(', ')}${ids.length > 8 ? ', …' : ''})`];
  const lines = [
    ...(modelChanges !== undefined ? [
      ...modelChangeLines(modelChanges),
    ] : [
      ...list('Models added', models(review.added)),
      ...list('Models removed', models(review.removed)),
      ...list('Models changed', models((review.changed ?? []).map(({ after }) => after))),
    ]),
    ...list('Custom models the catalogue now serves instead', review.customModelsShadowed ?? []),
    ...list('Custom models losing their provider', (review.customModelsUnavailable ?? []).map(({ publicModelId }) => publicModelId)),
    ...list('Custom router members lost', review.customRouterMembersLost.map(({ modelGroupId, customModel }) => `${customModel} in ${modelGroupId}`)),
    ...list('Entries disabled', review.disabled.map(({ kind, id }) => `${kind} ${id}`)),
  ];
  // Without a comparison, nothing is known about the models: say so rather than report none.
  if (review.added === null || review.removed === null || review.changed === null) {
    return ['Model changes unknown: this gateway cannot compare the stored catalogue with its own.', ...lines];
  }
  return lines.length === 0 ? ['No public model changes; the catalogue\'s reviewed dependencies changed.'] : lines;
}

/** How to approve a pending review from the deployment's settings: the same lines in the log, check and the recovery listener. */
export function catalogueApprovalSteps(reviewDigest: string): readonly string[] {
  return [
    'To approve this change, start the gateway with its review digest:',
    `  Helm:   run the same helm upgrade again, adding: --set catalogue.acknowledge=${reviewDigest}`,
    `  Docker: set ${CATALOGUE_ACKNOWLEDGE_ENV}=${reviewDigest} and recreate the container (docker compose up -d, or docker run with -e); a restart keeps the old environment.`,
    'The gateway then adopts exactly this review and saves the replaced catalogue as a backup. A different change has another digest, so this value never approves it.',
  ];
}

/** A stored catalogue this gateway cannot adopt automatically. */
export class CatalogueOutOfSync extends UnreadableCatalogue {
  readonly recovery: CatalogueRefusal['recovery'];
  readonly replacedByNewerRelease: boolean;
  /** Why the upgrade review stopped, as `catalogue preview` lists them. */
  readonly reasons: readonly string[];
  /** The review a person can approve, when the gateway computed one. */
  readonly pending: PendingCatalogueReview | undefined;

  constructor(facts: { location: string; storedRevision: string; installedRevision: string; ownership: Error | undefined; reasons?: readonly string[]; pending?: PendingCatalogueReview;
    /** A newer release adopted its catalogue over this build's, keeping this build's as `backup`. */
    readonly upgradedBy?: { readonly backup: string; readonly storedCatalogueHash: string } } & CatalogueRefusal) {
    const { label, command: launcher, stop, access, envNote } = gatewayAdminLauncher(process.env);
    const command = `${launcher} catalogue`;
    const detail = facts.ownership === undefined ? '' : ` (${facts.ownership.message})`;
    const unavailable = facts.recovery === 'approval-required' && facts.pending === undefined;
    super('schema', facts.ownership, unavailable ? [
      CATALOGUE_REVIEW_UNAVAILABLE,
      'Inference and administration are unavailable. There is no review to approve.',
      'Retry the review if recovery sign-in is available. Otherwise stop this instance and check the saved settings with the last compatible release.',
      'If migrations ran, restore a complete pre-upgrade backup to a clean location before using the earlier release.',
    ].join('\n') : facts.upgradedBy !== undefined ? [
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
      ...(facts.pending === undefined ? [] : ['', 'What changes:', ...facts.pending.changes.map((line) => `  - ${line}`)]),
      ...((facts.reasons ?? []).length === 0 ? [] : ['', 'Why it needs review:', ...facts.reasons!.map((reason) => `  - ${reason}`), '']),
      ...(facts.pending === undefined ? [] : [
        ...((facts.reasons ?? []).length === 0 ? [''] : []),
        CATALOGUE_STOPPED_FOR_APPROVAL,
        '',
        `Review digest: ${facts.pending.reviewDigest}`,
        ...(facts.pending.staleAcknowledgment === undefined ? [] : [
          `${CATALOGUE_ACKNOWLEDGE_ENV} is ${facts.pending.staleAcknowledgment}, which approves another review, so nothing was applied.`]),
        '',
        ...catalogueApprovalSteps(facts.pending.reviewDigest),
        '',
        `Or approve it with the command line (${label}). status and preview are read-only; stop every gateway on this store before apply.`,
        ...(access === undefined ? [] : [`   ${access}`]),
        `   ${command} status --json`,
        `   ${command} preview`,
        `   ${command} apply --acknowledge ${facts.pending.reviewDigest}`,
        ...(envNote === undefined ? [] : [`   ${envNote}`]),
        '',
      ]),
      ...(facts.pending !== undefined ? [] : [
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
    this.replacedByNewerRelease = facts.upgradedBy !== undefined;
    this.reasons = facts.reasons ?? [];
    this.pending = facts.pending;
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
  expectKeys(approval, ['cataloguePublicationId', 'planDigest', 'exposureSummary']);
  const { cataloguePublicationId, planDigest, exposureSummary } = approval;
  if (!isStorePublicationId(cataloguePublicationId) || typeof planDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(planDigest)) {
    throw configuration('invalid detached plan approval');
  }
  return { cataloguePublicationId, planDigest, ...(exposureSummary === undefined ? {} : { exposureSummary }) };
}
// The plan digest and the exposure summary derive from the plan: a settings-only save that changes the plan is
// approved in the operator document and leaves both as published.
function withoutPlan(value: object): object { const { detachedPlanDigest: _plan, exposureSummary: _summary, ...rest } = value as Record<string, unknown>; return rest; }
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
