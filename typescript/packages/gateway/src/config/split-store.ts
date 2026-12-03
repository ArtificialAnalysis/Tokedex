import { upstreamCapabilityFailure } from '@tokedex/provider-configuration';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ConfigDocumentPair, ConfigDocumentPairStore } from '@tokedex/ports';
import { GatewayError, type EnvSource } from '@tokedex/engine';
import { contentDigest, TenantConfigurationSchema, type JsonValue } from '@tokedex/provider-configuration';
import { assertArtifactDigest } from '@tokedex/provider-configuration/artifact-digests';
import { createAdminConfiguration, narrowAdminAliases, verifyAdminPublication, authoringDigest, previewAdminTransition, type AdminTransitionPreview, type AdminConfiguration } from '../compiled/admin-configuration.js';
import { type CompiledGatewayAuthoring } from '../compiled/authoring.js';
import { installedAdminConfiguration, preparedAdminConfiguration, type AdminInstalledAuthority } from '../compiled/admin-lifecycle.js';
import { createStoreDocumentCodec, assertNoCredentialVersionRegression, assertQualificationClaimsPreserved, assertStoreGenerationSuccessor, StoreGenerationConflictError } from './store-document.js';
import { initialStoreState, isStorePublicationId, nextStoreState, storeRevisionIdentity, type CatalogueRecovery, type StoreState } from './store-state.js';
import { disabledAdminEntries } from '../compiled/admin-lifecycle.js';
import type { DisabledAdminEntry } from '../compiled/admin-references.js';
import type { ConfigStore, StoreWriteOptions } from './store.js';
import { catalogueUpgradeReport } from '../compiled/catalogue-report.js';
import { parseCatalogueReports } from '@tokedex/gateway-dashboard/client';
import { publicModelIdKey, storedOperatorModelId } from '../compiled/operator/declarations.js';
import { gatewayAdminLauncher } from '../admin-cli/launcher.js';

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
    readonly reviewDigest: string;
  };
}
export interface SplitConfigStore extends ConfigStore {
  readonly catalogueLocation: string;
  readAtStartup(adopt?: (upgrade: PreparedCatalogueUpgrade) => Promise<StoreState>): Promise<StoreState | undefined>;
  encodePair(state: StoreState): ConfigDocumentPair;
  prepareCatalogueReplacement(authoring?: CompiledGatewayAuthoring, approval?: string): Promise<CatalogueReplacement>;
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
    recovery: 'rebuild' | 'review' | 'approval-required' = 'rebuild'): CatalogueOutOfSync {
    return new CatalogueOutOfSync({ location: documents.catalogueLocation, storedRevision,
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
      expectKeys(raw, ['schemaVersion', 'authoring', 'digest', 'storeGeneration', 'storePublicationId', 'recovery', 'reports', 'detachedPlanDigest']);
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
    if (isKnownPredecessor(catalogue.digest, target)) {
      if (installed.detachedRouters !== undefined) {
        const tenant = TenantConfigurationSchema.safeParse(catalogue.authoring.tenantConfiguration);
        if (catalogue.detachedPlanDigest !== undefined || !tenant.success ||
          !installed.detachedRouters.every(({ modelGroupId }) => tenant.data.modelGroups?.some((row) => row.modelGroupId === modelGroupId))) {
          return { kind: 'refused', refusal: catalogueOutOfSync(text, catalogue.digest,
            configuration('detached router plan changes require catalogue preview and apply'), 'approval-required') };
        }
      }
      return { kind: 'known-predecessor' };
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
  function prepareRebuild(pair: ConfigDocumentPair, operator: ReturnType<typeof operatorState>, reason: CatalogueRecovery['reason'], publication = nextPublication(operator.state), previous?: CatalogueDocument) {
    const digest = hash(pair.catalogue ?? '');
    const id = `unreadable-${digest.slice(0, 16)}`;
    const recovery: CatalogueRecovery = { hash: digest, backup: pair.catalogue === undefined ? null : documents.catalogueBackupLocation(id), timestamp: new Date().toISOString(), reason };
    const generated = createAdminConfiguration(installed.authoring, operator.aliases, operator.customModels, installed.memberRoots);
    const report = previous === undefined ? undefined : catalogueUpgradeReport(previous.authoring, installed.authoring,
      { ...operator.state, ...generated }, { id: publication.storePublicationId, backup: recovery.backup!, timestamp: recovery.timestamp }, installed);
    const { catalogue } = makeCatalogue({ ...operator.state, ...publication, catalogueRecovery: recovery,
      ...(previous === undefined ? {} : { catalogueReports: [...(previous.reports ?? []), report!] }),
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
    async inspectCatalogueStartup() {
      const pair = await documents.read();
      if (pair.catalogue === undefined) return undefined;
      try { return inspectCatalogue(pair.catalogue); }
      catch (error) {
        if (!(error instanceof CatalogueOutOfSync)) throw error;
        return { kind: 'refused', refusal: error };
      }
    },
    async readAtStartup(adopt) {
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
          let prepared: ReturnType<typeof prepareRebuild>;
          try { prepared = prepareRebuild(pair, operator, 'installed upgrade', nextPublication({ ...operator.state, ...latestPublication(operator.state, catalogue) }), catalogue); }
          catch (error) { throw catalogueOutOfSync(pair.catalogue, catalogue.digest, error); }
          if (adopt === undefined) throw configuration('known catalogue predecessor requires the audited gateway startup owner; nothing was changed');
          try {
            return await adopt({ beforeRevision: storeRevisionIdentity({ ...operator.state, ...latestPublication(operator.state, catalogue) }),
              candidateRevision: storeRevisionIdentity(prepared.state),
              ...(prepared.plan === undefined ? {} : { planDigest: prepared.plan.digest }), async persist() {
              const upgraded = await prepared.persist();
              if (upgraded === undefined) throw new StoreGenerationConflictError(undefined, prepared.state.storeGeneration ?? 0);
              return upgraded;
            } });
          } catch (error) { if (!(error instanceof StoreGenerationConflictError)) throw error; }
          continue;
        }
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
      if (pair.catalogue !== undefined) {
        try {
          const inspection = inspectCatalogue(pair.catalogue, parseCatalogue(pair.catalogue));
          if (inspection.refusal?.recovery !== 'approval-required') {
            throw configuration('the stored catalogue is readable; use catalogue preview and catalogue apply --acknowledge <reviewDigest> with the exact digest from preview; nothing was changed');
          }
          reason = 'installed upgrade';
        } catch (error) {
          if (!(error instanceof UnreadableCatalogue)) throw error;
          reason = error.reason;
        }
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
        return publishOperator ? { operator: operatorText, result: undefined } : { catalogue: catalogueText, result: undefined };
      });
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
    async prepareCatalogueReplacement(authoring = installed.authoring, approval) {
      const pair = await documents.read();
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
      const candidate = nextStoreState(beforeState, beforeState, `${seed.slice(0, 8)}-${seed.slice(8, 12)}-4${seed.slice(13, 16)}-8${seed.slice(17, 20)}-${seed.slice(20, 32)}`);
      // Reviewed predecessors can contain retired schema fields. Their seals
      // still identify the exact stored source, but the new compiler cannot
      // reliably compare its old behaviour with the proposed publication.
      let baseline: ReturnType<typeof createAdminConfiguration> | undefined;
      try { baseline = createAdminConfiguration(previous.authoring, operator.aliases, operator.customModels, roots); }
      catch (error) { if (!knownPredecessor || !(error instanceof Error)) throw error; }
      const { added, removed, changed, addressKeys, unknownSemanticChange } = baseline === undefined
        ? { added: null, removed: null, changed: null, addressKeys: null, unknownSemanticChange: true }
        : previewAdminTransition({
          baseline: baseline.compiledAuthoring, candidate: generated.compiledAuthoring,
          virtualKeys: operator.state.config.virtualKeys ?? [], storeRevision: storeRevisionIdentity(beforeState),
          includeAdditiveChanges: true,
          ...(roots === undefined ? {} : { roots }),
        });
      const review = { added, removed, changed, addressKeys, unknownSemanticChange, kind: 'catalogue-replacement.v1' as const,
        expectedStoreRevision, targetStoreRevision: storeRevisionIdentity(candidate),
        previousCatalogueRevision: hash(pair.catalogue),
        ...(plan === undefined ? {} : { detachedPlan: { previousDigest: previous.detachedPlanDigest ?? null, candidateDigest: plan.digest, effective: plan.effective } }),
        candidateDigest: authoringDigest(authoring), disabled: disabledAdminEntries(candidate, { authoring, admit: installed.admit, ...(roots === undefined ? {} : { memberRoots: roots }) }, admitted) };
      const reviewDigest = contentDigest('gateway-catalogue/review.v1', review as unknown as JsonValue);
      if (approval !== undefined && approval !== reviewDigest) throw configuration('catalogue approval does not match the current store revision and candidate plan; run catalogue preview again');
      remember(pair, beforeState, { comparisonUnavailable: baseline === undefined, ...(approval === undefined ? {} : { approval: {
        candidateRevision: review.targetStoreRevision, planDigest: plan?.digest, authoringDigest: review.candidateDigest,
      } }) });
      return { beforeState, candidate, review: { ...review, reviewDigest } };
    },
  };
  return store;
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

export const CATALOGUE_PREDECESSOR_APPROVAL = 'The stored catalogue is a recognized predecessor. The detached router transition requires approval.';
export const CATALOGUE_REBUILD_EFFECT = 'Rebuild keeps operator settings, keys and users. It saves the old catalogue and its reports in a backup. The installed catalogue replaces the old routing, including its detached plan and any catalogue overrides. Saved operator overrides stay in the operator store.';
export const CATALOGUE_REBUILD_FAILURE = 'If rebuild fails, stop. Keep the status JSON and the masked error for support. Remove credentials before sharing diagnostics.';

/** A stored catalogue this gateway cannot adopt automatically. */
export class CatalogueOutOfSync extends UnreadableCatalogue {
  readonly recovery: CatalogueRefusal['recovery'];

  constructor(facts: { location: string; storedRevision: string; installedRevision: string; ownership: Error | undefined } & CatalogueRefusal) {
    const { label, command: launcher, stop, access, envNote } = gatewayAdminLauncher(process.env);
    const command = `${launcher} catalogue`;
    const detail = facts.ownership === undefined ? '' : ` (${facts.ownership.message})`;
    super('schema', facts.ownership, [
      facts.recovery === 'approval-required'
        ? CATALOGUE_PREDECESSOR_APPROVAL
        : `The stored catalogue and this gateway's catalogue are out of sync: the stored authority is unrecognized or incompatible, so this gateway cannot safely adopt it${detail}.`,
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
        `${facts.recovery === 'approval-required' ? '3a' : '3'}. Apply if preview succeeds and you accept the change (writes catalogue state).`,
        '   Review the proposed catalogue, router plan, and disabled entries.',
        `   ${stop}`,
        `   ${command} apply --acknowledge '<reviewDigest>'`,
        '   Replace <reviewDigest> with the exact value from the preview. Restart after applying.',
        '',
      ]),
      ...(facts.recovery === 'review' ? [] : [
        facts.recovery === 'approval-required'
          ? '3b. Rebuild if preview fails or you decline the reviewed change (writes catalogue state).'
          : '2. If you upgraded this gateway, rebuild from the installed catalogue (writes catalogue state).',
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
      ...(facts.recovery === 'review' ? [] : [`  File digest for rebuild: ${facts.digest}`]),
      '  Keys, users and settings are safe; nothing was changed.',
      '  If a newer gateway stored this catalogue, upgrade this gateway or restore a backup instead.',
    ].join('\n'));
    this.recovery = facts.recovery;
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
