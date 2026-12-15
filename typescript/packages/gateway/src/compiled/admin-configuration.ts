import {
  CatalogueArtifactSchema,
  ModelGroupError,
  ModelGroupStrategyReferenceSchema,
  ProviderIdSchema,
  RegistryIdSchema,
  TenantConfigurationSchema,
  canonicalJson,
  contentDigest,
  contentDigestOfCanonicalJson,
  retargetAddressRoutes,
  sealArtifact,
  parseStrategyTreeValue,
  type CompiledModelGroup,
  type CompiledProviderConfiguration,
  type DeploymentGroup,
  type JsonValue,
  type ModelGroup,
  type StrategyTree,
} from '@tokedex/provider-configuration';
import { GatewayError, modelGroupProviderLayers, providerAllowed } from '@tokedex/engine';
import { deepFreeze, installedRouterDefinitions } from '@tokedex/provider-runtime-assets/trusted-composition';
import { isObject } from '../config/parse.js';
import type { VirtualKey } from '../config/types.js';
import { parsePublicModelId } from './public-model-id.js';
import {
  assertStoredAuthoringIntegrity,
  compileStoredAuthoring,
  narrowCompiledGatewayAuthoring,
  type CompiledGatewayAuthoring,
  type InstalledMemberRoots,
} from './authoring.js';
import { publicModelIdKey, RESERVED_ADDRESS_PREFIX } from './operator/declarations.js';
import {
  AdminAddressReferenceError,
  AdminIntentError,
  AdminModelGroupError,
  AdminReservedAddressError,
  AdminSourceReferenceError,
  quote,
} from './admin-intent-errors.js';
import { resolveAdminReferences } from './admin-references.js';
import { MODEL_GROUP_FAILURE_CLASSES, deriveModelGroups, modelGroupSources, operatorModelGroupContext, type ModelGroupLabels } from './admin-model-groups.js';

export const ADMIN_CONFIGURATION_SCHEMA_VERSION = 'admin-configuration.v2';

export interface AdminSourceEdit {
  readonly enabled?: boolean;
  readonly listed?: boolean;
  /**
   * The operator's order for the Group's providers. Its members follow
   * `providerOrder`; providers it leaves out keep their authored order after
   * those it names. Absent, the Group keeps the catalogue's routing.
   */
  readonly routing?: AdminSourceRouting;
}

/** The operator's provider order for one Group. */
export interface AdminSourceRouting {
  readonly providerOrder: readonly string[];
}

/**
 * Whether an operator's provider order applies to a Group: one whose members
 * are all on one provider (a single member, or several deployments of one
 * provider) has no provider order to set, so it keeps the catalogue's routing.
 */
export function takesProviderOrder(group: Pick<DeploymentGroup, 'deploymentIds'>, providerOf: (deploymentId: string) => string | undefined): boolean {
  return groupProviders(group, providerOf).length > 1;
}

/** What an address serves: a reviewed source Group on its dialect, or an operator ModelGroup. */
export type AdminAddressTarget = { readonly sourceGroupId: string } | { readonly modelGroupId: string };

/**
 * One public model id on one dialect. `replaces` is the reviewed Group that held
 * the address when the entry was written, or null when none did, so a catalogue
 * update that moves or adds a reviewed holder stops the derivation instead of
 * silently changing what the address serves. A null target releases the address.
 */
export interface AdminAddressEntry {
  readonly target: AdminAddressTarget | null;
  readonly replaces: string | null;
  /** Overrides the target Group's own `listed` at this address only. */
  readonly listed?: boolean;
}

export interface AdminCatalogueMember {
  readonly providers?: readonly string[];
  /** The reviewed source Group this member serves on each dialect. */
  readonly sourceGroupIds: Readonly<Record<string, string>>;
  /** The benchmarked variant a quality strategy ranks this member by. */
  readonly rankingVariantId?: string;
}

/** A declared custom model, served through the operator tier on its own protocol only. */
export interface AdminCustomMember {
  readonly customModel: string;
}

export type AdminModelGroupMember = AdminCatalogueMember | AdminCustomMember;

export function isCustomMember(member: AdminModelGroupMember): member is AdminCustomMember {
  return 'customModel' in member;
}

/** An operator-authored ModelGroup: a ranked, fallible choice over reviewed Groups and declared custom models. */
export interface AdminModelGroup {
  /** Absent means all providers; a selected list only narrows member authority. */
  readonly providers?: readonly string[];
  readonly strategy: { readonly reviewed: { readonly modelGroupStrategyId: string; readonly modelGroupStrategyVersion: string } } | { readonly operator: string };
  /** Authored order is the ordered strategy's order and every tie-break. */
  readonly members: readonly AdminModelGroupMember[];
  readonly maxRequestNativeAttempts: number;
  /** An empty list routes by the strategy without ever moving to another member. */
  readonly fallbackEligibleFailureClasses: readonly string[];
  readonly enabled: boolean;
  readonly listed: boolean;
}

export interface AdminModelGroupEdit {
  readonly enabled?: boolean;
  readonly listed?: boolean;
}

/** Sparse operator intent over the installed reviewed catalogue. */
export interface AdminIntent {
  readonly sourceEdits: Readonly<Record<string, AdminSourceEdit>>;
  /** Keyed by dialect, then by public model id. */
  readonly addresses: Readonly<Record<string, Readonly<Record<string, AdminAddressEntry>>>>;
  /** Absent rather than empty, so intent without ModelGroups keeps its digests. */
  readonly modelGroups?: Readonly<Record<string, AdminModelGroup>>;
  readonly modelGroupStrategies?: Readonly<Record<string, StrategyTree>>;
  /** Enable or list the reviewed ModelGroups; nothing else about them is editable. */
  readonly modelGroupEdits?: Readonly<Record<string, AdminModelGroupEdit>>;
}

export {
  AdminAddressReferenceError,
  AdminIntentError,
  AdminModelGroupAddressError,
  AdminModelGroupError,
  AdminReferencedGroupError,
  AdminReservedAddressError,
  AdminSourceReferenceError,
} from './admin-intent-errors.js';
/** Gateway-only sparse operator intent and integrity data for its generated snapshot. */
export interface AdminConfiguration {
  readonly schemaVersion: typeof ADMIN_CONFIGURATION_SCHEMA_VERSION;
  readonly aliases: AdminIntent;
  /**
   * Operator-declared (unreviewed) models. They never enter the generated
   * reviewed authoring; the publication binding covers them so the saved
   * intent cannot change unnoticed.
   */
  readonly customModels?: readonly unknown[];
  readonly publication: {
    readonly baselineDigest: string;
    readonly inputsDigest: string;
    readonly outputDigest: string;
    readonly bindingDigest: string;
  };
}

export interface CreatedAdminConfiguration {
  readonly adminConfiguration: AdminConfiguration;
  readonly compiledAuthoring: CompiledGatewayAuthoring;
  readonly compiled: CompiledProviderConfiguration;
}

export interface AdminExposure {
  readonly groupId: string;
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  readonly semanticDigest: string;
  readonly stableSemanticDigest: string;
}
export interface AdminTransition {
  readonly compatible: boolean;
  readonly added: readonly AdminExposure[];
  readonly removed: readonly AdminExposure[];
  readonly changed: readonly { readonly before: AdminExposure; readonly after: AdminExposure }[];
  /** A sealed dependency outside the exposure rows changed; review rather than infer safety. */
  readonly unknownSemanticChange: boolean;
}
export interface AdminKeyAccessDelta {
  readonly keyId: string | undefined;
  readonly active: boolean;
  readonly unrestricted: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
}
/** Virtual keys whose allowedModels name an address the transition removes or points elsewhere. */
export interface AdminAddressKeys {
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly keyIds: readonly string[];
}
export interface AdminTransitionPreview extends AdminTransition {
  readonly access: readonly AdminKeyAccessDelta[];
  readonly addressKeys: readonly AdminAddressKeys[];
  readonly reviewDigest: string;
}

/** Safe initializer for a reviewed installed closure; this does not admit or persist it. */
export function createAdminConfiguration(
  installed: unknown,
  intent: AdminIntent = emptyAdminIntent(),
  customModels: readonly unknown[] = [],
  memberRoots?: InstalledMemberRoots,
): CreatedAdminConfiguration {
  const roots = ownRoots(memberRoots);
  // Derived from private copies whose texts the memo keeps. A value canonical JSON refuses is refused, as verification refuses it.
  narrowCompiledGatewayAuthoring(installed);
  const { value: ownedBaseline, text: baselineText } = ownBaseline(installed);
  const baseline = narrowCompiledGatewayAuthoring(ownedBaseline);
  assertStoredAuthoringIntegrity(baseline);
  const [aliases, ownCustomModels] = ownedCopy([normalizeAdminIntent(intent), customModels] as const);
  const { authoring, compiled } = deriveAdminAuthoring(baseline, aliases, roots);
  const outputText = canonicalText(authoring);
  const baselineDigest = authoringDigestOf(baseline, baselineText);
  const inputsDigest = inputsDigestOf(baselineDigest, aliases);
  const outputDigest = authoringDigestOf(authoring, outputText);
  const publication = {
    baselineDigest,
    inputsDigest,
    outputDigest,
    bindingDigest: publicationBindingDigest({ baselineDigest, inputsDigest, outputDigest, aliases, ...withCustomModels(ownCustomModels) }),
  };
  const adminConfiguration: AdminConfiguration = { schemaVersion: ADMIN_CONFIGURATION_SCHEMA_VERSION, aliases, ...withCustomModels(ownCustomModels), publication };
  // Verifying this publication against the same baseline would derive it again: it holds by construction.
  rememberVerifiedPublication({ admin: canonicalText(adminConfiguration), saved: outputText, against: { installed: baselineText, roots: rootsText(roots) } });
  return { adminConfiguration, compiledAuthoring: authoring, compiled };
}

/** Derive a complete sealed closure. The lifecycle performs installed-authority admission. */
export function deriveAdminAuthoring(
  installed: unknown,
  intent: AdminIntent,
  roots?: InstalledMemberRoots,
): { readonly authoring: CompiledGatewayAuthoring; readonly compiled: CompiledProviderConfiguration } {
  const { authoring, labels } = deriveAdminClosure(installed, intent, roots);
  try {
    return { authoring, compiled: compileStoredAuthoring(authoring, roots) };
  } catch (error) {
    throw namedModelGroupError(error, labels) ?? error;
  }
}

/** An entry that re-affirms a reviewed holder's own address says nothing, so it is not kept. */
export function normalizeAdminIntent(intent: AdminIntent): AdminIntent {
  const restates = (entry: AdminAddressEntry) =>
    entry.target !== null && targetId(entry.target) === entry.replaces && entry.listed === undefined;
  const addresses = Object.fromEntries(
    Object.entries(intent.addresses).flatMap(([clientDialectId, entries]) => {
      const kept = Object.entries(entries).filter(([, entry]) => !restates(entry));
      return kept.length === 0 ? [] : [[clientDialectId, Object.fromEntries(kept)]];
    }),
  );
  return {
    sourceEdits: intent.sourceEdits,
    addresses,
    ...(intent.modelGroups === undefined || Object.keys(intent.modelGroups).length === 0 ? {} : { modelGroups: intent.modelGroups }),
    ...(intent.modelGroupStrategies === undefined || Object.keys(intent.modelGroupStrategies).length === 0 ? {} : { modelGroupStrategies: intent.modelGroupStrategies }),
    ...(intent.modelGroupEdits === undefined || Object.keys(intent.modelGroupEdits).length === 0 ? {} : { modelGroupEdits: intent.modelGroupEdits }),
  };
}

export function targetId(target: AdminAddressTarget): string {
  return 'sourceGroupId' in target ? target.sourceGroupId : target.modelGroupId;
}

export type AdminAddressOrigin = 'reviewed' | 'repointed' | 'released' | 'added';

/** One effective public address, as the derivation serves it. */
export interface AdminAddressRow {
  readonly clientDialectId: string;
  readonly address: string;
  /** The compiled Group or ModelGroup id. It belongs to the address, so a re-point keeps it. */
  readonly groupId: string;
  /** The reviewed Group or ModelGroup whose own address this is, if any. */
  readonly reviewedHolder: string | null;
  /** The reviewed Group serving the address; null when it is released or serves a ModelGroup. */
  readonly sourceGroupId: string | null;
  /** The ModelGroup serving the address, reviewed or operator-authored. */
  readonly modelGroupId?: string;
  readonly origin: AdminAddressOrigin;
  readonly listed?: boolean;
}

export interface AdminAddressTable {
  readonly rows: readonly AdminAddressRow[];
  /** Entries and edits the installed catalogue cannot honour; the derivation refuses on the first. */
  readonly problems: readonly AdminIntentError[];
}

/**
 * The effective address table: every reviewed Group's and reviewed Model
 * Group's own address, overlaid with the operator's entries. Addresses are per
 * dialect, so one public model id may serve different Groups on different dialects.
 */
export function adminAddressTable(installed: unknown, intent: AdminIntent): AdminAddressTable {
  const baseline = narrowCompiledGatewayAuthoring(installed);
  const tenant = TenantConfigurationSchema.parse(baseline.tenantConfiguration);
  const resolved = resolveAdminReferences(baseline, intent);
  const table = addressTable(tenant.deploymentGroups, tenant.modelGroups ?? [], resolved.intent);
  return { rows: table.rows, problems: [...resolved.disabled.map((entry) => new AdminIntentError(entry.message)), ...table.problems] };
}

function addressTable(groups: readonly DeploymentGroup[], reviewedModelGroups: readonly ModelGroup[], intent: AdminIntent): AdminAddressTable {
  const sources = new Map(groups.map((group) => [group.groupId, group]));
  const reviewedMgs = new Map(reviewedModelGroups.map((modelGroup) => [modelGroup.modelGroupId, modelGroup]));
  const reservedIds = new Set(installedRouterDefinitions().map(({ modelGroupId }) => modelGroupId));
  // A Group without an address, such as a capability route's target, holds
  // none: it is served as a member-only instance of whatever names it.
  const holders = new Map<string, { readonly id: string; readonly kind: 'group' | 'modelGroup' }>([
    ...groups.filter((group) => group.addressable !== false)
      .map((group) => [addressKey(group.clientDialectId, group.publicModelId), { id: group.groupId, kind: 'group' as const }] as const),
    ...reviewedModelGroups.flatMap((modelGroup) => modelGroupDialects(modelGroup).map((clientDialectId) =>
      [addressKey(clientDialectId, modelGroup.publicModelId), { id: modelGroup.modelGroupId, kind: 'modelGroup' as const }] as const)),
  ]);
  const problems: AdminIntentError[] = [];
  for (const groupId of Object.keys(intent.sourceEdits))
    if (!sources.has(groupId)) problems.push(new AdminSourceReferenceError(groupId));
  for (const modelGroupId of Object.keys(intent.modelGroupEdits ?? {}))
    if (!reviewedMgs.has(modelGroupId)) problems.push(new AdminModelGroupError(modelGroupId, 'is not a reviewed ModelGroup, so it has no edits to apply'));
  for (const modelGroupId of Object.keys(intent.modelGroups ?? {}))
    if (reservedIds.has(modelGroupId) || reviewedMgs.has(modelGroupId) || sources.has(modelGroupId))
      problems.push(new AdminModelGroupError(modelGroupId, 'uses a reviewed id; choose another id for an operator ModelGroup'));
  const entries = new Map<string, AdminAddressEntry>();
  for (const [clientDialectId, dialectEntries] of Object.entries(intent.addresses))
    for (const [address, entry] of Object.entries(dialectEntries)) {
      const holder = holders.get(addressKey(clientDialectId, address))?.id ?? null;
      const problem = assertAddressTarget(clientDialectId, address, holder, entry, sources, intent.modelGroups ?? {});
      if (problem === undefined) entries.set(addressKey(clientDialectId, address), entry);
      else problems.push(problem);
    }
  const row = (clientDialectId: string, address: string): AdminAddressRow => {
    const holder = holders.get(addressKey(clientDialectId, address));
    const reviewedHolder = holder?.id ?? null;
    const entry = entries.get(addressKey(clientDialectId, address));
    const target: AdminAddressTarget | null = entry === undefined
      ? holder === undefined ? null : holder.kind === 'group' ? { sourceGroupId: holder.id } : { modelGroupId: holder.id }
      : entry.target;
    const served = target === null ? null : targetId(target);
    const origin: AdminAddressOrigin =
      reviewedHolder === null ? 'added' : served === null ? 'released' : served === reviewedHolder ? 'reviewed' : 'repointed';
    const modelGroupId = target !== null && 'modelGroupId' in target ? target.modelGroupId : undefined;
    const groupId = modelGroupId !== undefined
      ? reviewedMgs.has(modelGroupId) ? modelGroupId : operatorModelGroupId(modelGroupId, address)
      : holder?.kind === 'group' ? holder.id : addressGroupId(clientDialectId, address);
    return {
      clientDialectId,
      address,
      groupId,
      reviewedHolder,
      sourceGroupId: target !== null && 'sourceGroupId' in target ? target.sourceGroupId : null,
      ...(modelGroupId === undefined ? {} : { modelGroupId }),
      origin,
      ...(entry?.listed === undefined ? {} : { listed: entry.listed }),
    };
  };
  const reviewedRows = [...holders.keys()].map((key) => {
    const [clientDialectId, address] = key.split('\0') as [string, string];
    return row(clientDialectId, address);
  });
  const addedRows = [...entries.keys()]
    .filter((key) => !holders.has(key))
    .sort()
    .map((key) => {
      const [clientDialectId, address] = key.split('\0') as [string, string];
      return row(clientDialectId, address);
    });
  return { rows: [...reviewedRows, ...addedRows], problems };
}

/**
 * The one place an entry's target is checked against the installed catalogue
 * and the operator's ModelGroups, at write time and at every derivation.
 */
function assertAddressTarget(
  clientDialectId: string,
  address: string,
  reviewedHolder: string | null,
  entry: AdminAddressEntry,
  sources: ReadonlyMap<string, DeploymentGroup>,
  modelGroups: Readonly<Record<string, AdminModelGroup>>,
): AdminIntentError | undefined {
  if (entry.replaces !== reviewedHolder) return new AdminAddressReferenceError(clientDialectId, address, entry.replaces, reviewedHolder);
  if (entry.target === null) return undefined;
  if (reviewedHolder === null && publicModelIdKey(address).startsWith(RESERVED_ADDRESS_PREFIX)) return new AdminReservedAddressError(address);
  if ('modelGroupId' in entry.target) {
    const modelGroupId = entry.target.modelGroupId;
    if (modelGroupId === reviewedHolder) return undefined;
    const modelGroup = ownEntry(modelGroups, modelGroupId);
    if (modelGroup === undefined) return new AdminModelGroupError(modelGroupId, `is not an operator ModelGroup, so address ${quote(address)} on ${clientDialectId} cannot target it`);
    if (entry.listed !== undefined) return new AdminModelGroupError(modelGroupId, `address ${quote(address)} takes its listing from the ModelGroup, not from the address`);
    const missing = modelGroup.members.findIndex((member) => !isCustomMember(member) && ownEntry(member.sourceGroupIds, clientDialectId) === undefined);
    if (missing >= 0) return new AdminModelGroupError(modelGroupId, `member ${missing + 1} names no Group on ${clientDialectId}, which address ${quote(address)} targets`);
    return undefined;
  }
  const source = sources.get(entry.target.sourceGroupId);
  if (source === undefined || source.clientDialectId !== clientDialectId)
    return new AdminSourceReferenceError(entry.target.sourceGroupId, clientDialectId, address);
  return undefined;
}

/**
 * Every public model id the address table claims, on any dialect: the ids it
 * serves (Groups and ModelGroups alike) and the reviewed ids it released. A
 * custom model may take none of them, so releasing a reviewed id never hands it
 * to the operator tier.
 */
export function adminClaimedAddresses(served: Iterable<string>, intent: AdminIntent | undefined): readonly string[] {
  const released = Object.values(intent?.addresses ?? {}).flatMap((entries) =>
    Object.keys(entries));
  return [...new Set([...served, ...released])];
}

/** The ids a compiled plan serves: addressable Groups and every ModelGroup. Member-only instances answer no id. */
export function servedPublicModelIds(plan: {
  readonly deploymentGroups: readonly { readonly publicModelId: string; readonly addressable?: false | undefined }[];
  readonly modelGroups?: readonly { readonly publicModelId: string }[] | undefined;
}): readonly string[] {
  return [
    ...plan.deploymentGroups.filter((group) => group.addressable !== false).map((group) => group.publicModelId),
    ...(plan.modelGroups ?? []).map((modelGroup) => modelGroup.publicModelId),
  ];
}

/** Source-only derivation for integrity checks; serving still requires compilation and admission. */
function deriveAdminClosure(installed: unknown, intent: AdminIntent, roots?: InstalledMemberRoots): { readonly authoring: CompiledGatewayAuthoring; readonly labels: ModelGroupLabels } {
  const baseline = narrowCompiledGatewayAuthoring(installed);
  // Keep explicit disables for the compiler's referenced-Group refusal.
  intent = resolveAdminReferences(baseline, intent, { retainOperatorDisabledMembers: true }).intent;
  const tenant = TenantConfigurationSchema.parse(baseline.tenantConfiguration);
  const { rows, problems } = addressTable(tenant.deploymentGroups, tenant.modelGroups ?? [], intent);
  if (problems[0] !== undefined) throw problems[0];
  const sources = new Map(tenant.deploymentGroups.map((group) => [group.groupId, group]));
  const providerOf = deploymentProviders(baseline.catalogue);
  const edited = (groupId: string) => applySourceEdit(sources.get(groupId)!, ownEntry(intent.sourceEdits, groupId), providerOf);
  // One compiled Group per served address; a Group left with no address is not emitted.
  // A capability route's target serves the routing Group's own address, so an
  // address other than the target's gets a copy of it under that address.
  const served = rows.flatMap((row) => {
    if (row.sourceGroupId === null) return [];
    const source = edited(row.sourceGroupId);
    const listed = source.enabled && (row.listed ?? source.discovery.listed);
    // One copy per target, however many capabilities route to it.
    const targets = new Map<string, DeploymentGroup>();
    const routing = retargetAddressRoutes(source.routing, (id) => {
      const target = edited(id);
      if (target.publicModelId === row.address) return id;
      const groupId = addressRouteGroupId(row.groupId, id);
      targets.set(groupId, { ...target, groupId, publicModelId: row.address });
      return groupId;
    });
    return [{ ...source, groupId: row.groupId, publicModelId: row.address, discovery: { ...source.discovery, listed }, routing }, ...targets.values()];
  });
  const detachedMembers = roots !== undefined && tenant.contentDigest === roots.tenantDigest
    && CatalogueArtifactSchema.parse(baseline.catalogue).contentDigest === roots.catalogueDigest ? roots.members : [];
  const derived = deriveModelGroups({ tenant, context: operatorModelGroupContext(baseline, tenant, intent.modelGroupStrategies), rows, intent, served, edited, detachedMembers });
  const { revision: _revision, contentDigest: _contentDigest, modelGroups: _reviewedModelGroups, ...tenantBody } = tenant;
  const tenantConfiguration = TenantConfigurationSchema.parse(sealArtifact('tenant-configuration.v1', {
    ...tenantBody,
    deploymentGroups: derived.deploymentGroups,
    ...(intent.modelGroupStrategies === undefined ? {} : { modelGroupStrategies: intent.modelGroupStrategies }),
    ...(derived.modelGroups.length === 0 ? {} : { modelGroups: derived.modelGroups }),
  }));
  return {
    authoring: { ...baseline, tenantConfiguration, ...(derived.modelGroups.length === 0 ? {} : modelGroupSources(baseline)) },
    labels: derived.labels,
  };
}

/** A compiler refusal about a ModelGroup, retold under the id the operator wrote. */
function namedModelGroupError(error: unknown, labels: ModelGroupLabels): AdminIntentError | undefined {
  if (!(error instanceof ModelGroupError)) return undefined;
  const label = labels.get(error.modelGroupId);
  if (label === undefined) return undefined;
  return new AdminModelGroupError(label.modelGroupId, `${label.address === undefined ? '' : `at ${quote(label.address)}: `}${error.detail}`);
}

/** Verify a saved envelope without reconstructing old defaults from its generated output. */
export function verifyAdminPublication(
  givenAdmin: AdminConfiguration,
  givenSaved: unknown,
  givenInstalled?: unknown,
  memberRoots?: InstalledMemberRoots,
): void {
  const roots = ownRoots(memberRoots);
  const texts = publicationTexts(givenAdmin, givenSaved, givenInstalled, roots);
  if (wasVerified(texts)) return;
  verifications += 1;
  // A publication the memo can keep is proved on private copies of exactly the texts it keeps.
  const kept = complete(texts);
  const admin = kept ? parsed<AdminConfiguration>(texts.admin)! : givenAdmin;
  const savedAuthoring = kept ? parsed(texts.saved) : givenSaved;
  const installed = kept && texts.against !== undefined ? parsed(texts.against.installed) : givenInstalled;
  const saved = narrowCompiledGatewayAuthoring(savedAuthoring);
  assertStoredAuthoringIntegrity(saved);
  const expectedBinding = publicationBindingDigest({
    baselineDigest: admin.publication.baselineDigest,
    inputsDigest: admin.publication.inputsDigest,
    outputDigest: admin.publication.outputDigest,
    aliases: admin.aliases,
    ...withCustomModels(admin.customModels ?? []),
  });
  if (admin.publication.bindingDigest !== expectedBinding)
    throw invalid('publication binding digest does not match saved intent');
  if (authoringDigestOf(saved, kept ? texts.saved : undefined) !== admin.publication.outputDigest)
    throw invalid('publication output digest does not match saved generated output');
  if (installed === undefined) {
    rememberVerifiedPublication(texts);
    return;
  }
  const baseline = narrowCompiledGatewayAuthoring(installed);
  assertStoredAuthoringIntegrity(baseline);
  const baselineDigest = authoringDigestOf(baseline, kept ? texts.against?.installed : undefined);
  if (baselineDigest !== admin.publication.baselineDigest)
    throw invalid('installed catalogue does not match publication baseline');
  const expected = deriveAdminClosure(baseline, admin.aliases, roots).authoring;
  if (
    inputsDigestOf(baselineDigest, admin.aliases) !== admin.publication.inputsDigest ||
    authoringDigest(expected) !== admin.publication.outputDigest
  )
    throw invalid('same reviewed inputs produced a different generated output');
  rememberVerifiedPublication(texts);
}

/**
 * Publications this process verified or derived, as the canonical JSON text
 * full verification digests. Verifying is a pure function of that text and of
 * the member roots' values, so a publication with equal text needs no second
 * check. A value canonical JSON refuses has no text, and is verified in full.
 */
interface PublicationTexts {
  readonly admin: string | undefined;
  readonly saved: string | undefined;
  /** The baseline and member roots it is checked against, when it is. */
  readonly against?: { readonly installed: string | undefined; readonly roots: string };
}

/** The active state, the one an edit derives, and a few spare. */
const VERIFIED_PUBLICATIONS = 4;

const verifiedPublications = new Map<string, PublicationTexts>();
let verifications = 0;

/** How many publication verifications ran in full rather than from a kept result; tests read the difference. */
export function publicationsVerifiedInFull(): number {
  return verifications;
}

/** The member roots' values, read once, so a check and the memo see the same roots. */
function ownRoots(roots: InstalledMemberRoots | undefined): InstalledMemberRoots | undefined {
  return roots === undefined ? undefined : Object.freeze({ catalogueDigest: roots.catalogueDigest, tenantDigest: roots.tenantDigest,
    members: Object.freeze([...roots.members]), copies: new Set(roots.copies) });
}

/** A private copy of `value`, refusing what canonical JSON refuses. */
function ownedCopy<Value>(value: Value): Value {
  canonicalJson(value as JsonValue);
  return structuredClone(value);
}

// Edits derive over one baseline, so one deep-frozen private copy of it is
// kept, and the closures derived from it share its unchanged sections.
let keptBaseline: { readonly value: unknown; readonly text: string } | undefined;

function ownBaseline(installed: unknown): { readonly value: unknown; readonly text: string } {
  const text = canonicalJson(installed as JsonValue);
  if (keptBaseline?.text === text) return keptBaseline;
  const value = deepFreeze(structuredClone(installed));
  return keptBaseline = { value, text: canonicalJson(value as JsonValue) };
}

/** A private copy of the value `text` encodes; undefined when there is no text. */
function parsed<Value = unknown>(text: string | undefined): Value | undefined {
  return text === undefined ? undefined : JSON.parse(text) as Value;
}

function canonicalText(value: unknown): string | undefined {
  try {
    return canonicalJson(value as JsonValue);
  } catch {
    return undefined;
  }
}

function publicationTexts(admin: unknown, saved: unknown, installed: unknown, roots: InstalledMemberRoots | undefined): PublicationTexts {
  return { admin: canonicalText(admin), saved: canonicalText(saved),
    ...(installed === undefined ? {} : { against: { installed: canonicalText(installed), roots: rootsText(roots) } }) };
}

function rootsText(roots: InstalledMemberRoots | undefined): string {
  return roots === undefined ? '' : JSON.stringify([roots.catalogueDigest, roots.tenantDigest, roots.members]);
}

function bindingDigestOf(texts: PublicationTexts): string | undefined {
  if (texts.admin === undefined) return undefined;
  const publication = (JSON.parse(texts.admin) as { readonly publication?: { readonly bindingDigest?: unknown } }).publication;
  return typeof publication?.bindingDigest === 'string' ? publication.bindingDigest : undefined;
}

function complete(texts: PublicationTexts): boolean {
  return texts.admin !== undefined && texts.saved !== undefined && (texts.against === undefined || texts.against.installed !== undefined);
}

function wasVerified(texts: PublicationTexts): boolean {
  const key = bindingDigestOf(texts);
  const entry = key === undefined ? undefined : verifiedPublications.get(key);
  if (key === undefined || entry === undefined || !complete(texts) || entry.admin !== texts.admin || entry.saved !== texts.saved) return false;
  const against = entry.against;
  if (texts.against !== undefined && (against === undefined || against.installed !== texts.against.installed || against.roots !== texts.against.roots)) return false;
  verifiedPublications.delete(key);
  verifiedPublications.set(key, entry);
  return true;
}

function rememberVerifiedPublication(texts: PublicationTexts): void {
  const key = bindingDigestOf(texts);
  if (key === undefined || !complete(texts)) return;
  const kept = verifiedPublications.get(key);
  // A check against a baseline also proves the check without one, never the reverse.
  if (texts.against === undefined && kept?.against !== undefined && kept.admin === texts.admin && kept.saved === texts.saved) return;
  // Edits share one baseline, so they keep one copy of its text.
  const installed = texts.against === undefined ? undefined
    : [...verifiedPublications.values()].find((entry) => entry.against?.installed === texts.against!.installed)?.against?.installed ?? texts.against.installed;
  verifiedPublications.delete(key);
  verifiedPublications.set(key, { admin: texts.admin, saved: texts.saved, ...(texts.against === undefined ? {} : { against: { installed, roots: texts.against.roots } }) });
  if (verifiedPublications.size > VERIFIED_PUBLICATIONS) verifiedPublications.delete(verifiedPublications.keys().next().value!);
}

export function previewAdminTransition(input: {
  readonly baseline: CompiledGatewayAuthoring;
  readonly candidate: CompiledGatewayAuthoring;
  readonly virtualKeys: readonly VirtualKey[];
  /** Opaque generation/publication identity; never a credential or verifier. */
  readonly storeRevision: string;
  readonly includeAdditiveChanges?: boolean;
  readonly roots?: InstalledMemberRoots;
  /** Keys held outside `virtualKeys`, such as in an access store, compared as active keys with these scopes. */
  readonly scopedKeys?: readonly { readonly keyId: string; readonly allowedModels: readonly string[] | null; readonly providers: readonly string[] | null }[];
  /** The built-in routers each side serves beside its inline rows, resolved as the runtime resolves them. */
  readonly detachedRouters?: { readonly before: readonly CompiledModelGroup[]; readonly after: readonly CompiledModelGroup[] };
  /** Also return the addresses both sides serve with the same semantics, to describe for people. */
  readonly includeUnchanged?: boolean;
}): AdminTransitionPreview & { readonly scopedAccess: readonly AdminKeyAccessDelta[]; readonly unchanged?: readonly { readonly before: AdminExposure; readonly after: AdminExposure }[] } {
  const beforeCompiled = compileStoredAuthoring(input.baseline, input.roots);
  const afterCompiled = compileStoredAuthoring(input.candidate, input.roots);
  const before = exposureMap(beforeCompiled);
  const after = exposureMap(afterCompiled);
  const added = [...after.entries()].filter(([address]) => !before.has(address)).map(([, value]) => value);
  const removed = [...before.entries()].filter(([address]) => !after.has(address)).map(([, value]) => value);
  const changed = [...before.entries()].flatMap(([address, value]) => {
    const next = after.get(address);
    return next !== undefined && value.semanticDigest !== next.semanticDigest && (input.includeAdditiveChanges === true || !isExposureAddition(value, next))
      ? [{ before: value, after: next }]
      : [];
  });
  const unchanged = input.includeUnchanged !== true ? undefined : [...before.entries()].flatMap(([address, value]) => {
    const next = after.get(address);
    return next !== undefined && value.semanticDigest === next.semanticDigest ? [{ before: value, after: next }] : [];
  });
  const access = input.virtualKeys.map((key) => accessDelta(key, before, after));
  const reach = (compiled: CompiledProviderConfiguration, exposures: ReadonlyMap<string, AdminExposure>, routers: readonly CompiledModelGroup[] = []) => ({
    exposures: new Map<string, Pick<AdminExposure, 'enabled' | 'publicModelId'>>([...exposures,
      ...routers.flatMap((group) => group.clientDialects.map(({ clientDialectId }) => [`${group.publicModelId}\0${clientDialectId}`, { enabled: group.enabled, publicModelId: group.publicModelId }] as const))]),
    providers: exposureProviders(compiled, routers) });
  const scopedAccess = (input.scopedKeys ?? []).map((key) => scopedAccessDelta(key,
    reach(beforeCompiled, before, input.detachedRouters?.before), reach(afterCompiled, after, input.detachedRouters?.after)));
  const unknownSemanticChange = !isAdditiveDependencyChange(input.baseline, input.candidate);
  const compatible = removed.length === 0 && changed.length === 0 && !unknownSemanticChange;
  const reviewDigest = contentDigest('admin-configuration.v1/review', {
    baselineDigest: authoringDigest(input.baseline),
    candidateDigest: authoringDigest(input.candidate),
    transition: { added, removed, changed, unknownSemanticChange },
    access,
    permissionProjection: input.virtualKeys.map((key) => ({
      keyId: key.keyId,
      allowedModels: key.allowedModels ?? null,
    })),
    storeRevision: input.storeRevision,
  } as unknown as JsonValue);
  const addressKeys = [...removed, ...changed.map((change) => change.before)].flatMap((exposure) => {
    const keyIds = input.virtualKeys
      .filter((key) => key.allowedModels?.includes(exposure.publicModelId) === true)
      .map((key) => key.keyId ?? 'unnamed legacy key');
    return keyIds.length === 0 ? [] : [{ publicModelId: exposure.publicModelId, clientDialectId: exposure.clientDialectId, keyIds }];
  });
  return {
    scopedAccess,
    compatible,
    added,
    removed,
    changed,
    unknownSemanticChange,
    access,
    addressKeys,
    reviewDigest,
    ...(unchanged === undefined ? {} : { unchanged }),
  };
}

export function publicationInputsDigest(installed: unknown, aliases: AdminConfiguration['aliases']): string {
  return inputsDigestOf(authoringDigest(narrowCompiledGatewayAuthoring(installed)), aliases);
}

function inputsDigestOf(baselineDigest: string, aliases: AdminConfiguration['aliases']): string {
  return contentDigest('admin-configuration.v2/inputs', { baselineDigest, aliases } as unknown as JsonValue);
}

export function publicationBindingDigest(value: {
  readonly baselineDigest: string;
  readonly inputsDigest: string;
  readonly outputDigest: string;
  readonly aliases: AdminConfiguration['aliases'];
  readonly customModels?: readonly unknown[];
}): string {
  return contentDigest('admin-configuration.v2/publication', value as unknown as JsonValue);
}

// An empty list is absent, so publications without custom models keep their digests.
function withCustomModels(customModels: readonly unknown[]): { readonly customModels?: readonly unknown[] } {
  return customModels.length === 0 ? {} : { customModels };
}

/** Member-only instances keep serving without acquiring their displaced public address. */
function exposureMap(compiled: CompiledProviderConfiguration): ReadonlyMap<string, AdminExposure> {
  const groupsById = new Map(compiled.deploymentGroups.map((group) => [group.groupId, group]));
  const deploymentsById = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const memberServing = (groupId: string) => {
    const { groupId: _groupId, publicModelId: _publicModelId, addressable: _addressable, discovery: _discovery, deploymentIds, ...serving } = groupsById.get(groupId)!;
    return { ...serving, deployments: deploymentIds.map((deploymentId) => deploymentsById.get(deploymentId)!) };
  };
  const rows = [
    ...compiled.deploymentGroups.filter((group) => group.addressable !== false).map((group) => ({ groupId: group.groupId, clientDialectId: group.clientDialectId, group })),
    ...(compiled.modelGroups ?? []).flatMap((group) => group.clientDialects.map(({ clientDialectId }) => ({ groupId: group.modelGroupId, clientDialectId, group }))),
  ];
  return new Map(rows.map(({ groupId, clientDialectId, group }) => {
    const semanticGroup = 'modelGroupId' in group ? {
      ...group,
      models: group.models.map((member) => ({
        ...member,
        deploymentGroups: member.deploymentGroups.map(({ groupId: memberGroupId, ...reference }) => ({ ...reference, serving: memberServing(memberGroupId) })),
      })),
      clientDialects: group.clientDialects.map((dialect) => ({
        ...dialect,
        candidates: dialect.candidates.map(({ groupId: memberGroupId, ...candidate }) => ({ ...candidate, serving: memberServing(memberGroupId) })),
      })),
    } : group;
    const { enabled: _enabled, discovery, ...stable } = semanticGroup;
    const exposure: AdminExposure = {
      groupId, publicModelId: group.publicModelId, clientDialectId,
      enabled: group.enabled, listed: group.discovery.listed,
      semanticDigest: contentDigest('admin-configuration.v1/exposure', semanticGroup as unknown as JsonValue),
      stableSemanticDigest: contentDigest('admin-configuration.v1/exposure-stable', {
        ...stable, discovery: { ...discovery, listed: false },
      } as unknown as JsonValue),
    };
    return [`${group.publicModelId}\0${clientDialectId}`, exposure] as const;
  }));
}

function accessDelta(
  key: VirtualKey,
  before: ReadonlyMap<string, AdminExposure>,
  after: ReadonlyMap<string, AdminExposure>,
  active = key.verifier !== undefined,
): AdminKeyAccessDelta {
  const unrestricted = key.allowedModels === undefined;
  const visible = (exposures: ReadonlyMap<string, AdminExposure>) =>
    [...exposures.values()]
      .filter(
        (exposure) =>
          active && exposure.enabled && (unrestricted || key.allowedModels!.includes(exposure.publicModelId)),
      )
      .map((exposure) => `${exposure.publicModelId}\0${exposure.clientDialectId}`)
      .sort();
  const beforeVisible = visible(before);
  const afterVisible = visible(after);
  return {
    keyId: key.keyId,
    active,
    unrestricted,
    added: afterVisible.filter((address) => !beforeVisible.includes(address)),
    removed: beforeVisible.filter((address) => !afterVisible.includes(address)),
  };
}

/**
 * The providers serving each address: a request confined to providers reaches it through any one of them. A
 * router's candidate counts only the providers its router limits allow, as serving applies them.
 */
function exposureProviders(compiled: CompiledProviderConfiguration, detached: readonly CompiledModelGroup[] = []): ReadonlyMap<string, readonly string[]> {
  const groupProviders = deploymentGroupProviders(compiled);
  return new Map([
    ...compiled.deploymentGroups.filter((group) => group.addressable !== false)
      .map((group) => [`${group.publicModelId}\0${group.clientDialectId}`, groupProviders.get(group.groupId)!] as const),
    ...[...compiled.modelGroups ?? [], ...detached].flatMap((group) => group.clientDialects.map(({ clientDialectId, candidates }) =>
      [`${group.publicModelId}\0${clientDialectId}`, candidateProviders(groupProviders, group, candidates)] as const)),
  ]);
}

function deploymentGroupProviders(compiled: CompiledProviderConfiguration): ReadonlyMap<string, readonly string[]> {
  const providerOf = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment.providerId]));
  return new Map(compiled.deploymentGroups.map((group) => [group.groupId, group.deploymentIds.map((id) => providerOf.get(id)!)]));
}

function candidateProviders(groupProviders: ReadonlyMap<string, readonly string[]>, group: CompiledModelGroup,
  candidates: CompiledModelGroup['clientDialects'][number]['candidates']): readonly string[] {
  return candidates.flatMap((candidate) => {
    const layers = modelGroupProviderLayers(group, group.models.find((member) => member.modelId === candidate.modelId));
    return (groupProviders.get(candidate.groupId) ?? []).filter((provider) => providerAllowed(layers, provider));
  });
}

/** The providers each enabled built-in router serves on each client dialect, as `exposureProviders` counts them; a dialect with none is left out. */
export function routerDialectProviders(compiled: CompiledProviderConfiguration, routers: readonly CompiledModelGroup[]): Record<string, Record<string, readonly string[]>> {
  const groupProviders = deploymentGroupProviders(compiled);
  const out: Record<string, Record<string, readonly string[]>> = {};
  for (const group of routers.filter(({ enabled }) => enabled)) {
    for (const { clientDialectId, candidates } of group.clientDialects) {
      const providers = [...new Set(candidateProviders(groupProviders, group, candidates))].sort();
      if (providers.length > 0) (out[group.publicModelId] ??= {})[clientDialectId] = providers;
    }
  }
  return out;
}

/** An access-store key's reach as the runtime limits it: its model scope, then its provider confinement. */
function scopedAccessDelta(
  key: { readonly keyId: string; readonly allowedModels: readonly string[] | null; readonly providers: readonly string[] | null },
  before: { readonly exposures: ReadonlyMap<string, Pick<AdminExposure, 'enabled' | 'publicModelId'>>; readonly providers: ReadonlyMap<string, readonly string[]> },
  after: typeof before,
): AdminKeyAccessDelta {
  const layers = key.providers === null ? undefined : [{ source: 'key', providers: key.providers }];
  const reachable = ({ exposures, providers }: typeof before) => [...exposures.entries()].filter(([address, exposure]) => exposure.enabled
    && (key.allowedModels === null || key.allowedModels.includes(exposure.publicModelId))
    && (layers === undefined || (providers.get(address) ?? []).some((provider) => providerAllowed(layers, provider)))).map(([address]) => address).sort();
  const beforeReach = reachable(before);
  const afterReach = reachable(after);
  return { keyId: key.keyId, active: true, unrestricted: key.allowedModels === null,
    added: afterReach.filter((address) => !beforeReach.includes(address)), removed: beforeReach.filter((address) => !afterReach.includes(address)) };
}

/** Enabling or listing an existing address only adds discovery/callability. */
function isExposureAddition(before: AdminExposure, after: AdminExposure): boolean {
  if (
    before.groupId !== after.groupId ||
    before.publicModelId !== after.publicModelId ||
    before.clientDialectId !== after.clientDialectId ||
    before.stableSemanticDigest !== after.stableSemanticDigest
  )
    return false;
  if ((before.enabled && !after.enabled) || (before.listed && !after.listed)) return false;
  return before.enabled !== after.enabled || before.listed !== after.listed;
}

/** A reviewed source Group with the operator's toggles applied, whatever addresses it holds. */
export function adminSourceGroup(installed: unknown, intent: AdminIntent, groupId: string): DeploymentGroup | undefined {
  const tenant = TenantConfigurationSchema.parse(narrowCompiledGatewayAuthoring(installed).tenantConfiguration);
  const group = tenant.deploymentGroups.find((candidate) => candidate.groupId === groupId);
  return group === undefined ? undefined : applySourceEdit(group, ownEntry(intent.sourceEdits, groupId), deploymentProviders(narrowCompiledGatewayAuthoring(installed).catalogue));
}

/**
 * Each deployment's provider, read from the authoring catalogue: a deployment
 * id extends its endpoint's id, and the endpoint names its provider API.
 */
export function deploymentProviders(catalogue: unknown): (deploymentId: string) => string | undefined {
  const document = isObject(catalogue) ? catalogue : {};
  const apis = new Map((Array.isArray(document['providerApis']) ? document['providerApis'] as unknown[] : []).flatMap((api) => (
    isObject(api) && typeof api['providerApiId'] === 'string' && typeof api['providerId'] === 'string' ? [[api['providerApiId'], api['providerId']] as const] : []
  )));
  const endpoints = (Array.isArray(document['endpoints']) ? document['endpoints'] as unknown[] : []).flatMap((endpoint) => (
    isObject(endpoint) && typeof endpoint['endpointId'] === 'string' && typeof endpoint['providerApiId'] === 'string'
      ? [{ endpointId: endpoint['endpointId'], provider: apis.get(endpoint['providerApiId']) }] : []
  )).sort((left, right) => right.endpointId.length - left.endpointId.length);
  return (deploymentId) => endpoints.find((endpoint) => deploymentId === endpoint.endpointId || deploymentId.startsWith(`${endpoint.endpointId}--`))?.provider;
}

function applySourceEdit(group: DeploymentGroup, edit: AdminSourceEdit | undefined, providerOf: (deploymentId: string) => string | undefined): DeploymentGroup {
  if (edit === undefined) return group;
  const enabled = edit.enabled ?? group.enabled;
  const listed = enabled ? (edit.listed ?? group.discovery.listed) : false;
  const toggled = { ...group, enabled, discovery: { ...group.discovery, listed } };
  // An order saved before the catalogue left the Group one provider sets nothing.
  if (edit.routing === undefined || !takesProviderOrder(group, providerOf)) return toggled;
  const order = edit.routing.providerOrder;
  const rank = (deploymentId: string): number => {
    const index = order.indexOf(providerOf(deploymentId) ?? '');
    return index === -1 ? order.length : index;
  };
  // A stable sort: providers the order leaves out keep the catalogue default order, after those it names. A Group
  // with several members already routes in order, so its routing is left as the catalogue sealed it.
  const deploymentIds = [...group.deploymentIds].sort((left, right) => rank(left) - rank(right));
  return { ...toggled, deploymentIds };
}
const AUTHORING_DIGEST_DOMAIN = 'admin-configuration.v1/authoring';
export function authoringDigest(authoring: CompiledGatewayAuthoring): string {
  return contentDigest(AUTHORING_DIGEST_DOMAIN, authoring as unknown as JsonValue);
}
/** authoringDigest, from the canonical text when the caller holds it. */
function authoringDigestOf(authoring: CompiledGatewayAuthoring, text: string | undefined): string {
  return text === undefined ? authoringDigest(authoring) : contentDigestOfCanonicalJson(AUTHORING_DIGEST_DOMAIN, text);
}
function authoringDependencyDocument(authoring: CompiledGatewayAuthoring): unknown {
  const tenant = TenantConfigurationSchema.parse(authoring.tenantConfiguration);
  const {
    revision: _revision,
    contentDigest: _contentDigest,
    deploymentGroups: _groups,
    ...tenantWithoutGroups
  } = tenant;
  return { ...authoring, tenantConfiguration: tenantWithoutGroups };
}
function isAdditiveDependencyChange(before: CompiledGatewayAuthoring, after: CompiledGatewayAuthoring): boolean {
  return semanticSubset(authoringDependencyDocument(before), authoringDependencyDocument(after));
}
/** One sealed dependency outside the exposure rows that is not a pure addition, with the records it changes or removes. */
export interface AdminDependencyChange {
  readonly path: string;
  readonly count: number;
  /** At most the first 50 record identities. */
  readonly ids: readonly string[];
}
/**
 * The dependency changes `previewAdminTransition` summarises as `unknownSemanticChange`,
 * listed by artifact path. Revision inputs change with every regeneration and are left out.
 */
export function adminDependencyChanges(before: CompiledGatewayAuthoring, after: CompiledGatewayAuthoring): readonly AdminDependencyChange[] {
  const left = authoringDependencyDocument(before) as Record<string, unknown>;
  const right = authoringDependencyDocument(after) as Record<string, unknown>;
  const changes: AdminDependencyChange[] = [];
  for (const artifact of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
    const from = left[artifact];
    const to = right[artifact];
    if (!isObject(from) || !isObject(to)) {
      if (!semanticSubset(from, to, [artifact])) changes.push({ path: artifact, count: 1, ids: [] });
      continue;
    }
    for (const key of [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()) {
      if (key === 'revision' || key === 'contentDigest' || key === 'revisionInputs') continue;
      const path = [artifact, key];
      if (semanticSubset(from[key], to[key], path)) continue;
      const records = from[key];
      const candidates = to[key];
      if (ADDITIVE_COLLECTIONS.has(path.join('.')) && Array.isArray(records) && Array.isArray(candidates)) {
        const changed = records.filter((record) => !candidates.some((candidate) => semanticSubset(record, candidate, [...path, 'record'])));
        changes.push({ path: path.join('.'), count: changed.length, ids: changed.slice(0, 50).map(recordIdentity) });
      } else if (isObject(records) && isObject(candidates)) {
        const keys = [...new Set([...Object.keys(records), ...Object.keys(candidates)])].sort()
          .filter((child) => !semanticSubset(records[child], candidates[child], [...path, child]));
        changes.push({ path: path.join('.'), count: keys.length, ids: keys.slice(0, 50) });
      } else changes.push({ path: path.join('.'), count: 1, ids: [] });
    }
  }
  return changes;
}
function recordIdentity(record: unknown): string {
  if (!isObject(record)) return JSON.stringify(record);
  if (typeof record['id'] === 'string') return record['id'];
  const ids = Object.keys(record).filter((key) => key.endsWith('Id') && typeof record[key] === 'string').sort().map((key) => record[key] as string);
  return ids.length === 0 ? contentDigest('admin-configuration.v1/dependency-record', record as JsonValue) : ids.join(':');
}
const ADDITIVE_COLLECTIONS = new Set([
  'catalogue.providers',
  'catalogue.providerApis',
  'catalogue.models',
  'catalogue.endpoints',
  'tenantConfiguration.providerTenants',
  'tenantConfiguration.fidelityPolicies',
  'tenantConfiguration.deployments',
  'adapterRegistry.adapters',
  'behaviorContractRegistry.behaviorContracts',
  'behaviorContractRegistry.parameterDomains',
  'projectionContractRegistry.contracts',
  'routingStrategyRegistry.strategies',
]);
const PRESENTATION_KEYS = new Set(['displayName', 'addedAt']);
function semanticSubset(before: unknown, after: unknown, path: readonly string[] = []): boolean {
  if (Array.isArray(before)) {
    if (!Array.isArray(after)) return false;
    if (!ADDITIVE_COLLECTIONS.has(path.join('.')))
      return (
        before.length === after.length &&
        before.every((value, index) => semanticSubset(value, after[index], [...path, String(index)]))
      );
    return (
      before.length <= after.length &&
      before.every((value) => after.some((candidate) => semanticSubset(value, candidate, [...path, 'record'])))
    );
  }
  if (isObject(before)) {
    if (!isObject(after) || Array.isArray(after)) return false;
    // A catalogue's display name and the day a model was added are presentation, not serving semantics.
    const keys = (value: Record<string, unknown>) =>
      Object.keys(value)
        .filter((key) => key !== 'revision' && key !== 'contentDigest' && !(PRESENTATION_KEYS.has(key) && path[0] === 'catalogue'))
        .sort();
    const beforeKeys = keys(before);
    const afterKeys = keys(after);
    return (
      beforeKeys.length === afterKeys.length &&
      beforeKeys.every(
        (key, index) => key === afterKeys[index] && semanticSubset(before[key], after[key], [...path, key]),
      )
    );
  }
  return Object.is(before, after);
}
/** Depends only on the address, so logs and observability follow an address across re-points. */
function addressGroupId(clientDialectId: string, address: string): string {
  return `admin-${contentDigest('admin-configuration.v2/address-group', { clientDialectId, address } as JsonValue).slice('sha256:'.length, 28)}`;
}
/** Depends only on the Group serving an address and the route's reviewed target. */
export function addressRouteGroupId(servedGroupId: string, targetGroupId: string): string {
  return `admin-route-${contentDigest('admin-configuration.v2/address-route-group', { servedGroupId, targetGroupId } as JsonValue).slice('sha256:'.length, 28)}`;
}
/** The custom members of one compiled operator router: the ModelGroup one address serves on one dialect. */
export interface RouterCustomMembers {
  /** The compiled ModelGroup id, as `operatorModelGroupId` derives it. */
  readonly modelGroupId: string;
  readonly clientDialectId: string;
  /** The authored budget, which counts each custom member's one attempt. */
  readonly maxRequestNativeAttempts: number;
  /** Zero-based places among all authored members. */
  readonly members: readonly { readonly position: number; readonly customModel: string }[];
}

/** A compiled Group whose provider order an operator set, with the order the catalogue gives it. */
export interface OperatorRoutedGroup {
  readonly groupId: string;
  /**
   * The reviewed source Group's providers in the catalogue's default order,
   * which the operator's order replaced; absent without the reviewed authoring.
   */
  readonly defaultProviderOrder?: readonly string[];
}

/**
 * The compiled Groups whose provider order an operator's source edit sets, so
 * a model's details can say the operator, not the catalogue, set its routing,
 * and an inventory can offer the catalogue's order back. An address serves its
 * source Group under the address's own Group id, so each edited source is read
 * through the address table over the reviewed `installed` authoring; without
 * it, the edited source ids alone.
 */
export function operatorRoutedGroups(installed: unknown, intent: AdminIntent | undefined): readonly OperatorRoutedGroup[] {
  const routed = new Set(Object.entries(intent?.sourceEdits ?? {}).flatMap(([groupId, edit]) => edit.routing === undefined ? [] : [groupId]));
  if (intent === undefined || routed.size === 0 || installed === undefined) return [...routed].map((groupId) => ({ groupId }));
  const authoring = narrowCompiledGatewayAuthoring(installed);
  // An order on a Group of one provider sets nothing, so the catalogue still set its routing.
  const sources = new Map(TenantConfigurationSchema.parse(authoring.tenantConfiguration).deploymentGroups.map((group) => [group.groupId, group]));
  const providerOf = deploymentProviders(authoring.catalogue);
  return adminAddressTable(installed, intent).rows.flatMap((row) => {
    const source = row.sourceGroupId === null ? undefined : sources.get(row.sourceGroupId);
    return source !== undefined && routed.has(source.groupId) && takesProviderOrder(source, providerOf)
      ? [{ groupId: row.groupId, defaultProviderOrder: groupProviders(source, providerOf) }] : [];
  });
}

/**
 * A Group's distinct providers in its member order: an edited Group's in the
 * operator's order, a reviewed one's in the catalogue's.
 */
export function groupProviders(group: Pick<DeploymentGroup, 'deploymentIds'>, providerOf: (deploymentId: string) => string | undefined): readonly string[] {
  return [...new Set(group.deploymentIds.flatMap((deploymentId) => {
    const provider = providerOf(deploymentId);
    return provider === undefined ? [] : [provider];
  }))];
}

/** A reviewed source Group's providers in the order it routes them, the operator's when one is saved. */
export function adminSourceProviderOrder(installed: unknown, intent: AdminIntent, groupId: string): readonly string[] | undefined {
  const group = adminSourceGroup(installed, intent, groupId);
  return group === undefined ? undefined : groupProviders(group, deploymentProviders(narrowCompiledGatewayAuthoring(installed).catalogue));
}

/** Every address-served operator router with custom members, for the serving host to offer them. */
export function routerCustomMembers(intent: AdminIntent | undefined): readonly RouterCustomMembers[] {
  return Object.entries(intent?.addresses ?? {}).flatMap(([clientDialectId, entries]) => Object.entries(entries).flatMap(([address, entry]) => {
    if (entry.target === null || !('modelGroupId' in entry.target)) return [];
    const modelGroupId = entry.target.modelGroupId;
    const group = ownEntry(intent?.modelGroups ?? {}, modelGroupId);
    const members = (group?.members ?? []).flatMap((member, position) => isCustomMember(member) ? [{ position, customModel: member.customModel }] : []);
    if (group === undefined || members.length === 0) return [];
    return [{ modelGroupId: operatorModelGroupId(modelGroupId, address), clientDialectId, maxRequestNativeAttempts: group.maxRequestNativeAttempts, members }];
  }));
}

/** Depends only on the ModelGroup and the address, as a Group's address id does. */
export function operatorModelGroupId(modelGroupId: string, address: string): string {
  return `admin-mg-${contentDigest('admin-configuration.v2/address-model-group', { modelGroupId, address } as JsonValue).slice('sha256:'.length, 28)}`;
}
function modelGroupDialects(modelGroup: ModelGroup): readonly string[] {
  return (modelGroup.models[0]?.deploymentGroups ?? []).map((entry) => entry.clientDialectId);
}
function addressKey(clientDialectId: string, address: string): string {
  return `${clientDialectId}\0${address}`;
}
function ownEntry<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
export function emptyAdminIntent(): AdminIntent {
  return { sourceEdits: {}, addresses: {} };
}

function parseCustomModels(value: unknown): readonly unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid('customModels must be a list');
  // Bind the exact stored intent, including invalid entries, to the publication.
  // Admission isolates them later; parsing must not take reviewed serving down.
  return structuredClone(value);
}

export function narrowAdminConfiguration(value: unknown): AdminConfiguration {
  if (!isObject(value)) throw invalid('must be an object');
  expectKeys(value, ['schemaVersion', 'aliases', 'customModels', 'publication']);
  if (value['schemaVersion'] !== ADMIN_CONFIGURATION_SCHEMA_VERSION)
    throw invalid(`schemaVersion must be "${ADMIN_CONFIGURATION_SCHEMA_VERSION}"`);
  const aliases = narrowAdminAliases(value['aliases']);
  const publication = object(value['publication'], 'publication');
  expectKeys(publication, [
    'baselineDigest',
    'inputsDigest',
    'outputDigest',
    'bindingDigest',
  ]);
  const customModels = parseCustomModels(value['customModels']);
  return {
    schemaVersion: ADMIN_CONFIGURATION_SCHEMA_VERSION,
    aliases,
    ...withCustomModels(customModels),
    publication: {
      baselineDigest: digest(publication['baselineDigest'], 'publication.baselineDigest'),
      inputsDigest: digest(publication['inputsDigest'], 'publication.inputsDigest'),
      outputDigest: digest(publication['outputDigest'], 'publication.outputDigest'),
      bindingDigest: digest(publication['bindingDigest'], 'publication.bindingDigest'),
    },
  };
}
/** The sparse operator intent alone, as the store and a declarative file both carry it. */
export function narrowAdminAliases(value: unknown): AdminIntent {
  const aliases = object(value, 'aliases');
  expectKeys(aliases, ['sourceEdits', 'addresses', 'modelGroups', 'modelGroupEdits', 'modelGroupStrategies']);
  return {
    sourceEdits: parseSourceEdits(object(aliases['sourceEdits'], 'aliases.sourceEdits')),
    addresses: parseAddresses(object(aliases['addresses'], 'aliases.addresses')),
    ...(aliases['modelGroupStrategies'] === undefined ? {} : {
      modelGroupStrategies: Object.fromEntries(Object.entries(object(aliases['modelGroupStrategies'], 'aliases.modelGroupStrategies'))
        .map(([id, raw]) => [narrowAdminStrategyId(id), narrowAdminStrategyTree(raw)])),
    }),
    ...(aliases['modelGroups'] === undefined ? {} : {
      modelGroups: Object.fromEntries(Object.entries(object(aliases['modelGroups'], 'aliases.modelGroups'))
        .map(([modelGroupId, raw]) => [narrowAdminModelGroupId(modelGroupId), narrowAdminModelGroup(raw)])),
    }),
    ...(aliases['modelGroupEdits'] === undefined ? {} : {
      modelGroupEdits: Object.fromEntries(Object.entries(object(aliases['modelGroupEdits'], 'aliases.modelGroupEdits'))
        .map(([modelGroupId, raw]) => [narrowAdminModelGroupId(modelGroupId), narrowAdminModelGroupEdit(raw)])),
    }),
  };
}
export function narrowAdminModelGroupId(value: unknown): string {
  return slug(value, 'ModelGroup id');
}
export function narrowAdminStrategyId(value: unknown): string {
  const parsed = RegistryIdSchema.safeParse(value);
  if (!parsed.success) throw invalid('operator strategy id must match the registry id pattern and contain 1 to 256 characters');
  return parsed.data;
}
export function narrowAdminStrategyTree(value: unknown): StrategyTree {
  const parsed = parseStrategyTreeValue(value, {});
  if (!parsed.success) throw invalid(`invalid operator strategy: ${JSON.stringify(parsed.errors)}`);
  return parsed.value;
}
export function narrowAdminModelGroup(value: unknown): AdminModelGroup {
  const group = object(value, 'ModelGroup');
  expectKeys(group, ['strategy', 'members', 'providers', 'maxRequestNativeAttempts', 'fallbackEligibleFailureClasses', 'enabled', 'listed']);
  const providerSelection = (value: unknown): { readonly providers?: readonly string[] } => {
    if (value === undefined) return {};
    if (!Array.isArray(value) || value.length > 256 || !value.every((id) => ProviderIdSchema.safeParse(id).success) || new Set(value).size !== value.length) {
      throw invalid('ModelGroup providers must list distinct provider ids');
    }
    return { providers: [...value] as string[] };
  };
  const strategy = object(group['strategy'], 'ModelGroup strategy');
  expectKeys(strategy, ['reviewed', 'operator']);
  if (Object.keys(strategy).length !== 1) throw invalid('ModelGroup strategy must select reviewed or operator');
  let reference: AdminModelGroup['strategy'];
  if (Object.hasOwn(strategy, 'operator')) reference = { operator: narrowAdminStrategyId(strategy['operator']) };
  else {
    const reviewed = ModelGroupStrategyReferenceSchema.safeParse(strategy['reviewed']);
    if (!reviewed.success) throw invalid('ModelGroup reviewed strategy requires a registry id and version');
    reference = { reviewed: reviewed.data };
  }
  const members = group['members'];
  if (!Array.isArray(members) || members.length === 0 || members.length > 16) throw invalid('ModelGroup members must list 1 to 16 members');
  const attempts = group['maxRequestNativeAttempts'];
  if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 1 || attempts > 16) {
    throw invalid('ModelGroup maxRequestNativeAttempts must be an integer from 1 to 16');
  }
  const classes = group['fallbackEligibleFailureClasses'];
  if (!Array.isArray(classes) || !classes.every((entry) => typeof entry === 'string' && MODEL_GROUP_FAILURE_CLASSES.includes(entry)) || new Set(classes).size !== classes.length) {
    throw invalid(`ModelGroup fallbackEligibleFailureClasses must list distinct classes from ${MODEL_GROUP_FAILURE_CLASSES.join(', ')}`);
  }
  const enabled = group['enabled'];
  const listed = group['listed'];
  if (typeof enabled !== 'boolean' || typeof listed !== 'boolean') throw invalid('ModelGroup enabled and listed must be booleans');
  if (!enabled && listed) throw invalid('a disabled ModelGroup cannot be listed');
  const customModels = members.flatMap((raw: unknown) => typeof raw === 'object' && raw !== null && Object.hasOwn(raw, 'customModel') ? [(raw as Record<string, unknown>)['customModel']] : []);
  if (customModels.length === members.length) throw invalid('a ModelGroup must keep at least one catalogue member beside its custom models');
  if (new Set(customModels).size !== customModels.length) throw invalid('a ModelGroup lists the same custom model twice; list each custom model once');
  return {
    strategy: reference,
    ...providerSelection(group['providers']),
    members: members.map((raw: unknown): AdminModelGroupMember => {
      const member = object(raw, 'ModelGroup member');
      if (Object.hasOwn(member, 'customModel')) {
        expectKeys(member, ['customModel']);
        const customModel = member['customModel'];
        if (typeof customModel !== 'string' || customModel.length === 0 || customModel.length > 512) throw invalid('a custom ModelGroup member must name a custom model public id');
        return { customModel };
      }
      expectKeys(member, ['sourceGroupIds', 'rankingVariantId', 'providers']);
      const sourceGroupIds = Object.fromEntries(Object.entries(object(member['sourceGroupIds'], 'ModelGroup member sourceGroupIds'))
        .map(([clientDialectId, groupId]) => [narrowAdminClientDialectId(clientDialectId), slug(groupId, 'ModelGroup member source Group id')]));
      if (Object.keys(sourceGroupIds).length === 0) throw invalid('a ModelGroup member must name a source Group on at least one client dialect');
      return {
        sourceGroupIds,
        ...providerSelection(member['providers']),
        ...(member['rankingVariantId'] === undefined ? {} : { rankingVariantId: slug(member['rankingVariantId'], 'ModelGroup member rankingVariantId') }),
      };
    }),
    maxRequestNativeAttempts: attempts,
    fallbackEligibleFailureClasses: classes as string[],
    enabled,
    listed,
  };
}
export function narrowAdminModelGroupEdit(value: unknown): AdminModelGroupEdit {
  const edit = object(value, 'ModelGroup edit');
  expectKeys(edit, ['enabled', 'listed']);
  const enabled = optionalBoolean(edit['enabled'], 'ModelGroup edit enabled');
  const listed = optionalBoolean(edit['listed'], 'ModelGroup edit listed');
  if (enabled === undefined && listed === undefined) throw invalid('ModelGroup edit must change a field');
  if (enabled === false && listed === true) throw invalid('a disabled ModelGroup cannot be listed');
  return { ...(enabled === undefined ? {} : { enabled }), ...(listed === undefined ? {} : { listed }) };
}
export function narrowAdminClientDialectId(value: unknown): string {
  return slug(value, 'client dialect id');
}
export function narrowAdminAddress(value: unknown): string {
  return publicModelId(value, 'address');
}
export function narrowAdminAddressEntry(value: unknown): AdminAddressEntry {
  const entry = object(value, 'address entry');
  expectKeys(entry, ['target', 'replaces', 'listed']);
  if (!Object.hasOwn(entry, 'target') || !Object.hasOwn(entry, 'replaces'))
    throw invalid('address entry must set "target" and "replaces" (null for none)');
  let target: AdminAddressTarget | null = null;
  if (entry['target'] !== null) {
    const raw = object(entry['target'], 'address target');
    const keys = Object.keys(raw);
    if (keys.length !== 1 || (keys[0] !== 'sourceGroupId' && keys[0] !== 'modelGroupId'))
      throw invalid('address target must name exactly one of sourceGroupId or modelGroupId');
    target = keys[0] === 'sourceGroupId'
      ? { sourceGroupId: slug(raw['sourceGroupId'], 'address target sourceGroupId') }
      : { modelGroupId: narrowAdminModelGroupId(raw['modelGroupId']) };
  }
  const replaces = entry['replaces'] === null ? null : slug(entry['replaces'], 'address entry replaces');
  const listed = optionalBoolean(entry['listed'], 'address entry listed');
  if (target === null && replaces === null) throw invalid('address entry must set a target or release a reviewed address');
  if (target === null && listed !== undefined) throw invalid('a released address cannot set listed');
  return { target, replaces, ...(listed === undefined ? {} : { listed }) };
}

function parseSourceEdits(value: Record<string, unknown>): Readonly<Record<string, AdminSourceEdit>> {
  return Object.fromEntries(Object.entries(value).map(([groupId, raw]) => {
    slug(groupId, 'source Group id');
    const edit = object(raw, `aliases.sourceEdits[${JSON.stringify(groupId)}]`);
    expectKeys(edit, ['enabled', 'listed', 'routing']);
    const enabled = optionalBoolean(edit['enabled'], 'source edit enabled');
    const listed = optionalBoolean(edit['listed'], 'source edit listed');
    const routing = edit['routing'] === undefined ? undefined : narrowAdminSourceRouting(edit['routing']);
    if (enabled === undefined && listed === undefined && routing === undefined) throw invalid('source edit must change a field');
    if (enabled === false && listed === true) throw invalid('disabled source edit cannot be listed');
    return [groupId, {
      ...(enabled === undefined ? {} : { enabled }),
      ...(listed === undefined ? {} : { listed }),
      ...(routing === undefined ? {} : { routing }),
    }];
  }));
}
/** The operator's provider routing: the order of one to 256 distinct provider ids. */
export function narrowAdminSourceRouting(value: unknown): AdminSourceRouting {
  const routing = object(value, 'source edit routing');
  expectKeys(routing, ['providerOrder']);
  const order = routing['providerOrder'];
  if (!Array.isArray(order) || order.length === 0 || order.length > 256 || !order.every((id) => ProviderIdSchema.safeParse(id).success) || new Set(order).size !== order.length) {
    throw invalid('source edit routing providerOrder must list one to 256 distinct provider ids');
  }
  return { providerOrder: [...order] as string[] };
}
function parseAddresses(value: Record<string, unknown>): AdminIntent['addresses'] {
  return Object.fromEntries(Object.entries(value).map(([clientDialectId, raw]) => {
    narrowAdminClientDialectId(clientDialectId);
    const entries = object(raw, `aliases.addresses[${JSON.stringify(clientDialectId)}]`);
    return [clientDialectId, Object.fromEntries(Object.entries(entries).map(([address, entry]) => [
      narrowAdminAddress(address),
      narrowAdminAddressEntry(entry),
    ]))];
  }));
}
// Group, ModelGroup and dialect ids are registry ids in the compiled schema, so
// they are checked against that schema rather than a copy of its pattern.
function slug(value: unknown, field: string): string {
  const parsed = RegistryIdSchema.safeParse(value);
  if (!parsed.success) {
    throw invalid(
      `${field} must be a lowercase slug such as "team-default" or "openai.chat-completions": letters and digits, joined by single ".", "-" or "_"`,
    );
  }
  return parsed.data;
}
function publicModelId(value: unknown, field: string): string {
  const parsed = parsePublicModelId(value);
  if (!parsed.success) throw invalid(`${field} ${parsed.problem}`);
  return parsed.data;
}
function object(value: unknown, field: string): Record<string, unknown> {
  if (!isObject(value) || Array.isArray(value)) throw invalid(`${field} must be an object`);
  return value;
}
function expectKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid('has an unexpected field');
}
function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw invalid(`${field} must be a non-empty string`);
  return value;
}
function digest(value: unknown, field: string): string {
  const parsed = nonEmpty(value, field);
  if (!/^sha256:[0-9a-f]{64}$/u.test(parsed)) throw invalid(`${field} must be a sha256 digest`);
  return parsed;
}
function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw invalid(`${field} must be a boolean`);
  return value;
}
function invalid(detail: string): GatewayError {
  return new GatewayError('Configuration', `admin configuration ${detail}`);
}
