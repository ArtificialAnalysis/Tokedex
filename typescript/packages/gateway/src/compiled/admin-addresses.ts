// Operator edits of the sparse admin intent: reviewed Group toggles, the
// per-dialect address table, and ModelGroups. Every edit republishes through
// `prepareAdminAliasEdit`, so it derives and admits against the installed
// authority exactly as boot does.

import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { createAdminStrategyManager, type CompiledStrategyManager } from './admin-strategies.js';
import { GatewayError } from '@tokedex/engine';
import { providerHostedClientDialects } from '@tokedex/custom-models';
import { getInstalledRouterPlan, installedRouterDefinitions, installedRouterStrategies } from '@tokedex/provider-runtime-assets/trusted-composition';
import { addressedGroupRoutes, memberOnlyGroupId, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { StoreState } from '../config/store-state.js';
import { detachedRouterPlanDigest } from '../config/split-store.js';
import {
  addressRouteGroupId,
  adminAddressTable,
  createAdminConfiguration,
  narrowAdminAddress,
  narrowAdminAddressEntry,
  narrowAdminModelGroup,
  narrowAdminModelGroupEdit,
  narrowAdminModelGroupId,
  narrowAdminClientDialectId,
  isCustomMember,
  deploymentProviders,
  groupProviders,
  takesProviderOrder,
  type AdminAddressEntry,
  type AdminSourceRouting,
  type AdminCatalogueMember,
  type AdminAddressRow,
  type AdminIntent,
  type AdminModelGroupEdit,
  type AdminSourceEdit,
} from './admin-configuration.js';
import {
  disabledAdminEntries,
  assertAdminStateInitialized,
  customModelApis,
  installedAdminConfiguration,
  prepareAdminAliasEdit,
  type AdminInstalledAuthority,
} from './admin-lifecycle.js';
import { checkOperatorModelGroup, operatorModelGroupContext, previewOperatorModelGroup, previewReviewedModelGroup, type ModelGroupPreview } from './admin-model-groups.js';
import { narrowTenantConfiguration } from './group-authoring.js';
import { resolveAdminReferences } from './admin-references.js';
import { narrowOperatorDeclaration } from './operator/declarations.js';
import { isOperatorPublicRouteId, operatorPublicRouteId } from './operator/route-id.js';
import { applyReviewedToggle, assertExpectedToggle, type ModelToggleChange } from './toggle-changes.js';

/** A reviewed Group as the installed catalogue supplies it, before any edit. */
export interface AdminAddressSource {
  readonly groupId: string;
  /** The Group's own address on its dialect. */
  readonly publicModelId: string;
  readonly clientDialectId: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  /** The native attempts one request may make in this Group, so a ModelGroup editor can show its capacity. */
  readonly totalNativeAttemptCeiling?: number;
}

/** A reviewed or operator ModelGroup, and every id it answers to. */
export interface AdminModelGroupView {
  readonly modelGroupId: string;
  readonly origin: 'reviewed' | 'operator';
  readonly readOnly?: true;
  readonly enabled: boolean;
  readonly listed: boolean;
  /** Empty when no address targets it: it is kept, but nothing can call it. */
  readonly addresses: readonly { readonly clientDialectId: string; readonly address: string }[];
  /** Why the installed catalogue no longer supports this operator ModelGroup; an address cannot target it until it is fixed. */
  readonly stale?: string;
}

export interface AdminAddressesView {
  readonly sources: readonly AdminAddressSource[];
  readonly intent: AdminIntent;
  /** Every effective address, per client dialect; a released reviewed address has no source. */
  readonly addresses: readonly AdminAddressRow[];
  readonly modelGroups: readonly AdminModelGroupView[];
  /** Saved entries disabled by missing or incompatible catalogue references. */
  readonly problems: readonly string[];
  /** `groupReach` of the saved publication. */
  readonly serving: AdminGroupReach;
}

export interface AdminSourceEditPatch {
  readonly enabled?: boolean;
  readonly listed?: boolean;
  /** The operator's provider routing; null restores the catalogue's. */
  readonly routing?: AdminSourceRouting | null;
}

/** One address edit; a null entry removes the saved entry, restoring the reviewed default. */
export interface AdminAddressChange {
  readonly clientDialectId: string;
  readonly address: string;
  readonly entry: AdminAddressEntry | null;
}

/**
 * How the reviewed Groups are reached in one publication, from `groupReach`.
 * A Group in neither list is served at an id of its own.
 */
export interface AdminGroupReach {
  /** Reviewed Groups with no id of their own that still serve, and what reaches them. */
  readonly memberOnly: readonly { readonly groupId: string; readonly clientDialectId: string; readonly usedBy: readonly string[] }[];
  /** Reviewed Groups nothing reaches: no id of their own, and no enabled ModelGroup or fallback serving them. */
  readonly unaddressed: readonly string[];
}

export interface AdminAddressAudit {
  readonly action: 'create' | 'update' | 'delete';
  /** Whether a reviewed public model id now serves something else. */
  readonly reviewedAddressChanged: boolean;
}

export interface CompiledAddressManager extends CompiledStrategyManager {
  view(state: StoreState): AdminAddressesView;
  /** The admitted ModelGroups plus unavailable installed routers, by ID; undefined when the admitted plan has no installed routers. */
  modelGroupStatus(state: StoreState): readonly { readonly modelGroupId: string; readonly publicModelId: string }[] | undefined;
  editSource(state: StoreState, groupId: string, patch: AdminSourceEditPatch): StoreState;
  editToggles(state: StoreState, changes: readonly ModelToggleChange[]): StoreState;
  /** Remove a saved edit only after its reviewed target leaves the catalogue. */
  removeStaleSourceEdit(state: StoreState, groupId: string): StoreState;
  editAddresses(state: StoreState, changes: readonly AdminAddressChange[]): StoreState;
  /** `groupReach` of the edit's candidate publication: derived like `editAddresses`, never saved. */
  previewAddresses(state: StoreState, changes: readonly AdminAddressChange[]): AdminGroupReach;
  audit(state: StoreState, changes: readonly AdminAddressChange[]): AdminAddressAudit;
  hasModelGroup(state: StoreState, modelGroupId: string): boolean;
  putModelGroup(state: StoreState, modelGroupId: string, body: unknown): StoreState;
  /** A dry run plus its inspectable candidate publication, absent for an unsavable draft. Neither is saved. */
  previewModelGroup(state: StoreState, body: unknown): { readonly preview: ModelGroupPreview; readonly state?: StoreState };
  /** Refused while an address still targets it, naming those addresses. */
  deleteModelGroup(state: StoreState, modelGroupId: string): StoreState;
  /** Enabled and listed only: a reviewed ModelGroup is otherwise the catalogue's. */
  editReviewedModelGroup(state: StoreState, modelGroupId: string, patch: AdminModelGroupEdit): StoreState;
  removeStaleReviewedModelGroupEdit(state: StoreState, modelGroupId: string): StoreState;
  /** The publication's effective detached router plan digest and each installed router's members, when routers are detached. */
  detachedPlan(state: StoreState): DetachedRouterPlan | undefined;
}

export interface DetachedRouterPlan {
  readonly digest: string;
  readonly members: Readonly<Record<string, readonly string[]>>;
}

const MAX_CHANGES = 64;

const attemptCeilings = new WeakMap<object, ReadonlyMap<string, number>>();

function reviewedSources(installed: AdminInstalledAuthority): readonly AdminAddressSource[] {
  let ceilings = attemptCeilings.get(installed.authoring);
  if (ceilings === undefined) {
    // With no edits every reviewed Group holds its own address, so each is compiled under its own id.
    try {
      const initial = installedAdminConfiguration(installed, installed.authoring) ?? createAdminConfiguration(installed.authoring, undefined, undefined, installed.memberRoots);
      ceilings = new Map(initial.compiled.deploymentGroups
        .map((group) => [group.groupId, group.totalNativeAttemptCeiling]));
    } catch (error) {
      // An installed catalogue always compiles, so this is a bug; the ceilings are only a hint, so the view still loads.
      console.warn(JSON.stringify({
        event: 'admin_attempt_ceilings_unavailable',
        message: (error instanceof Error ? error.message : String(error)).slice(0, 256),
      }));
      ceilings = new Map();
    }
    attemptCeilings.set(installed.authoring, ceilings);
  }
  return narrowTenantConfiguration(installed.authoring.tenantConfiguration).deploymentGroups.map((group) => {
    const totalNativeAttemptCeiling = ceilings!.get(group.groupId);
    return {
      groupId: group.groupId,
      publicModelId: group.publicModelId,
      clientDialectId: group.clientDialectId,
      enabled: group.enabled,
      listed: group.discovery.listed,
      ...(totalNativeAttemptCeiling === undefined ? {} : { totalNativeAttemptCeiling }),
    };
  });
}

function reviewedModelGroups(installed: AdminInstalledAuthority): readonly { readonly modelGroupId: string; readonly enabled: boolean; readonly listed: boolean }[] {
  return (narrowTenantConfiguration(installed.authoring.tenantConfiguration).modelGroups ?? []).map((modelGroup) => ({
    modelGroupId: modelGroup.modelGroupId,
    enabled: modelGroup.enabled,
    listed: modelGroup.discovery.listed,
  }));
}

function ownValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function savedIntent(state: StoreState): AdminIntent {
  assertAdminStateInitialized(state);
  return state.adminConfiguration!.aliases;
}

/** Apply a partial edit to one reviewed Group and republish the sparse intent. */
export function editAdminSource(
  state: StoreState,
  installed: AdminInstalledAuthority,
  groupId: string,
  patch: AdminSourceEditPatch,
): StoreState {
  const source = reviewedSources(installed).find((candidate) => candidate.groupId === groupId);
  if (source === undefined && isOperatorPublicRouteId(groupId)) return editCustomProviderOrder(state, installed, groupId, patch);
  if (source === undefined) throw new GatewayError('NotFound', `no reviewed source Group ${JSON.stringify(groupId.slice(0, 128))}`);
  if (patch.routing !== undefined && patch.routing !== null) {
    const group = narrowTenantConfiguration(installed.authoring.tenantConfiguration).deploymentGroups.find((candidate) => candidate.groupId === groupId)!;
    const providerOf = deploymentProviders(installed.authoring.catalogue);
    if (!takesProviderOrder(group, providerOf)) {
      throw new GatewayError('BadRequest', `reviewed source Group ${JSON.stringify(groupId.slice(0, 128))} has one provider, so it has no provider order to set`);
    }
    // Only a new order is checked: one saved before the catalogue moved a provider off the Group stays valid.
    const served = groupProviders(group, providerOf);
    const stranger = patch.routing.providerOrder.find((provider) => !served.includes(provider));
    if (stranger !== undefined) {
      throw new GatewayError('BadRequest', `provider ${JSON.stringify(stranger)} does not serve reviewed source Group ${JSON.stringify(groupId.slice(0, 128))}; it serves ${served.join(', ')}`);
    }
  }
  const intent = savedIntent(state);
  const stored = Object.hasOwn(intent.sourceEdits, groupId) ? intent.sourceEdits[groupId]! : {};
  const edit = sparseSourceEdit(source, stored, patch);
  const { [groupId]: _previous, ...others } = intent.sourceEdits;
  return prepareAdminAliasEdit(state, installed, {
    ...intent,
    sourceEdits: edit === undefined ? others : { ...others, [groupId]: edit },
  });
}

function editCustomProviderOrder(state: StoreState, installed: AdminInstalledAuthority, groupId: string, patch: AdminSourceEditPatch): StoreState {
  if (patch.enabled !== undefined || patch.listed !== undefined || patch.routing === undefined) {
    throw new GatewayError('BadRequest', 'custom route edits only change provider order');
  }
  const providers = new Set((state.adminConfiguration?.customModels ?? []).flatMap((entry) => {
    const declaration = narrowOperatorDeclaration(entry);
    if (typeof declaration === 'string' || declaration.provider === undefined) return [];
    return providerHostedClientDialects(declaration.protocol).some((dialect) => operatorPublicRouteId(declaration.publicModelId, dialect) === groupId)
      ? [declaration.provider] : [];
  }));
  const intent = savedIntent(state);
  const { [groupId]: previous, ...others } = intent.sourceEdits;
  if (patch.routing === null) {
    if (previous === undefined && providers.size === 0) throw new GatewayError('NotFound', 'no custom route for this client API');
    return prepareAdminAliasEdit(state, installed, { ...intent, sourceEdits: others });
  }
  if (providers.size === 0) throw new GatewayError('NotFound', 'no custom route for this client API');
  if (providers.size < 2) throw new GatewayError('BadRequest', 'custom route has one provider, so it has no provider order to set');
  if (patch.routing.providerOrder.some((provider) => !providers.has(provider))) {
    throw new GatewayError('BadRequest', `custom route is served by ${[...providers].join(', ')}`);
  }
  return prepareAdminAliasEdit(state, installed, { ...intent, sourceEdits: { ...others, [groupId]: { routing: patch.routing } } });
}

/** Combine every checkbox edit before deriving and admitting a single candidate. */
export function editAdminToggles(state: StoreState, installed: AdminInstalledAuthority, changes: readonly ModelToggleChange[]): StoreState {
  const intent = savedIntent(state);
  const tenant = narrowTenantConfiguration(installed.authoring.tenantConfiguration);
  const groups = new Map(tenant.deploymentGroups.map((group) => [group.groupId, group]));
  const reviewed = new Map((tenant.modelGroups ?? []).map((group) => [group.modelGroupId, group]));
  const stale = changes.some((change) => change.kind === 'modelGroup' && Object.hasOwn(intent.modelGroups ?? {}, change.id))
    ? new Set(resolveAdminReferences(installed.authoring, intent).disabled.filter((entry) => entry.kind === 'model-group').map((entry) => entry.id))
    : new Set<string>();
  let sourceEdits = intent.sourceEdits;
  let modelGroupEdits = intent.modelGroupEdits;
  let modelGroups = intent.modelGroups;
  for (const change of changes) {
    const source = change.kind === 'group' ? groups.get(change.id) : reviewed.get(change.id);
    if (source !== undefined) {
      const defaults = { enabled: source.enabled, listed: source.discovery.listed };
      const edits = change.kind === 'group' ? sourceEdits : modelGroupEdits ?? {};
      const stored = ownValue(edits, change.id) ?? {};
      const enabled = stored.enabled ?? defaults.enabled;
      assertExpectedToggle(change, { enabled, listed: enabled && (stored.listed ?? defaults.listed) });
      const patch = sparseSourceEdit(defaults, stored, change);
      const others = Object.fromEntries(Object.entries(edits).filter(([id]) => id !== change.id));
      const next = patch === undefined ? others : { ...others, [change.id]: patch };
      if (change.kind === 'group') sourceEdits = next;
      else modelGroupEdits = next;
      continue;
    }
    const operator = change.kind === 'modelGroup' ? ownValue(modelGroups ?? {}, change.id) : undefined;
    if (operator === undefined) throw new GatewayError('NotFound', `no ${change.kind} ${JSON.stringify(change.id.slice(0, 128))}`);
    const available = !stale.has(change.id);
    assertExpectedToggle(change, { enabled: available && operator.enabled, listed: available && operator.enabled && operator.listed });
    const enabled = change.enabled ?? operator.enabled;
    modelGroups = { ...modelGroups, [change.id]: { ...operator, enabled, listed: enabled && (change.listed ?? operator.listed) } };
  }
  const candidate = { ...intent, sourceEdits,
    ...(modelGroupEdits === undefined ? {} : { modelGroupEdits }), ...(modelGroups === undefined ? {} : { modelGroups }) };
  const operatorChanges = changes.filter((change) => change.kind === 'modelGroup' && Object.hasOwn(modelGroups ?? {}, change.id));
  if (operatorChanges.length > 0) {
    const context = operatorModelGroupContext(installed.authoring, undefined, candidate.modelGroupStrategies);
    for (const change of operatorChanges) narrowRequest(() => checkOperatorModelGroup(context, change.id, modelGroups![change.id]!));
    const enabled = new Set(operatorChanges.filter((change) => change.enabled === true || change.listed === true).map((change) => change.id));
    const unavailable = resolveAdminReferences(installed.authoring, candidate).disabled.find((entry) => entry.kind === 'model-group' && enabled.has(entry.id));
    if (unavailable !== undefined) throw new GatewayError('BadRequest', unavailable.message);
  }
  return prepareAdminAliasEdit(state, installed, candidate);
}

/** A PATCH body: `{ changes: [{ clientDialectId, address, entry }] }`, applied together. */
export function narrowAdminAddressChanges(body: unknown): readonly AdminAddressChange[] {
  return narrowRequest(() => {
    const record = requestObject(body, 'body');
    if (Object.keys(record).some((key) => key !== 'changes') || !Array.isArray(record['changes']))
      throw new GatewayError('BadRequest', 'body must be { "changes": [ { "clientDialectId", "address", "entry" } ] }');
    const raw = record['changes'];
    if (raw.length === 0 || raw.length > MAX_CHANGES)
      throw new GatewayError('BadRequest', `changes must hold 1 to ${MAX_CHANGES} address edits`);
    const seen = new Set<string>();
    return raw.map((value: unknown) => {
      const change = requestObject(value, 'change');
      if (Object.keys(change).some((key) => !['clientDialectId', 'address', 'entry'].includes(key)) || !Object.hasOwn(change, 'entry'))
        throw new GatewayError('BadRequest', 'each change is { "clientDialectId", "address", "entry" }, with entry null to remove it');
      const clientDialectId = narrowAdminClientDialectId(change['clientDialectId']);
      const address = narrowAdminAddress(change['address']);
      const key = `${clientDialectId}\0${address}`;
      if (seen.has(key)) throw new GatewayError('BadRequest', `address ${JSON.stringify(address.slice(0, 128))} on ${clientDialectId} is changed twice`);
      seen.add(key);
      return { clientDialectId, address, entry: change['entry'] === null ? null : narrowAdminAddressEntry(change['entry']) };
    });
  });
}

export function createAdminAddressManager(installed: AdminInstalledAuthority): CompiledAddressManager {
  const viewInputs = (state: StoreState) => ({
    authoring: installed.authoring,
    compiledAuthoring: state.compiledAuthoring,
    adminConfiguration: state.adminConfiguration,
    virtualKeys: (state.config.virtualKeys ?? []).map(({ keyId, allowedModels }) => ({ keyId, allowedModels })),
  });
  // Capabilities and addresses read the same publication. Keep only its latest
  // view, comparing owned snapshots because callers can supply mutable inputs.
  // Credential contents do not affect this view and never enter this cache.
  let lastView: { readonly inputs: ReturnType<typeof viewInputs>; readonly value: AdminAddressesView } | undefined;
  const savedEntry = (intent: AdminIntent, change: AdminAddressChange) => {
    const dialect = Object.hasOwn(intent.addresses, change.clientDialectId) ? intent.addresses[change.clientDialectId]! : {};
    return Object.hasOwn(dialect, change.address) ? dialect[change.address] : undefined;
  };
  const manager: CompiledAddressManager = {
    ...createAdminStrategyManager(installed),
    view(state) {
      const intent = savedIntent(state);
      const inputs = viewInputs(state);
      if (lastView !== undefined && isDeepStrictEqual(lastView.inputs, inputs)) return structuredClone(lastView.value);
      const table = adminAddressTable(installed.authoring, intent);
      const answering = (modelGroupId: string) => table.rows
        .filter((row) => row.modelGroupId === modelGroupId)
        .map((row) => ({ clientDialectId: row.clientDialectId, address: row.address }));
      const reviewed = reviewedModelGroups(installed).map((modelGroup) => {
        const edit = ownValue(intent.modelGroupEdits ?? {}, modelGroup.modelGroupId);
        const enabled = edit?.enabled ?? modelGroup.enabled;
        return {
          modelGroupId: modelGroup.modelGroupId,
          origin: 'reviewed' as const,
          enabled,
          listed: enabled && (edit?.listed ?? modelGroup.listed),
          addresses: answering(modelGroup.modelGroupId),
        };
      });
      // Standalone supplies its content-keyed, verified resolver. The mutation
      // already admitted this publication before activation and response reads.
      const authority = installed.resolve?.(state);
      const admitted = authority?.input as CompiledProviderConfiguration | undefined;
      const plan = authority?.composition.admittedPlan;
      const detached = plan?.installedRouters.map((definition) => {
        const row = plan.modelGroups.find(({ modelGroupId }) => modelGroupId === definition.modelGroupId);
        return {
          modelGroupId: definition.modelGroupId, origin: 'reviewed' as const, readOnly: true,
          enabled: row?.enabled ?? false, listed: row?.discovery.listed ?? false,
          addresses: definition.clientDialectIds.map((clientDialectId) => ({ clientDialectId, address: definition.publicModelId })),
          ...(definition.unavailableReason === undefined ? {} : { stale: `This installed router is unavailable (${definition.unavailableReason}).` }),
        };
      }) ?? [];
      const disabled = disabledAdminEntries(state, installed, authority);
      const stale = new Map(disabled.filter((entry) => entry.kind === 'model-group').map((entry) => [entry.id, entry.message]));
      const operator = Object.entries(intent.modelGroups ?? {}).map(([modelGroupId, modelGroup]) => ({
        modelGroupId,
        origin: 'operator' as const,
        enabled: !stale.has(modelGroupId) && modelGroup.enabled,
        listed: !stale.has(modelGroupId) && modelGroup.enabled && modelGroup.listed,
        addresses: answering(modelGroupId),
        ...(stale.has(modelGroupId) ? { stale: stale.get(modelGroupId)! } : {}),
      }));
      const sources = reviewedSources(installed);
      const value: AdminAddressesView = {
        sources,
        intent,
        addresses: table.rows,
        modelGroups: [...reviewed, ...detached, ...operator],
        problems: [...new Set([...disabled.map((entry) => entry.message), ...table.problems.map((problem) => problem.message)])],
        serving: groupReach(installed, state, table.rows, sources, authority),
      };
      lastView = structuredClone({ inputs, value });
      return structuredClone(value);
    },
    modelGroupStatus(state) {
      // The trusted resolver's plan says whether routers are installed; standalone passes no detachedRouters here.
      const plan = installed.resolve?.(state).composition.admittedPlan;
      if (plan === undefined || plan.installedRouters.length === 0) return undefined;
      const rows = new Map<string, { modelGroupId: string; publicModelId: string }>();
      for (const { modelGroupId, publicModelId } of [...plan.modelGroups, ...plan.installedRouters]) {
        if (!rows.has(modelGroupId)) rows.set(modelGroupId, { modelGroupId, publicModelId });
      }
      return [...rows.values()];
    },
    editSource(state, groupId, patch) {
      return editAdminSource(state, installed, groupId, patch);
    },
    editToggles(state, changes) {
      return editAdminToggles(state, installed, changes);
    },
    removeStaleSourceEdit(state, groupId) {
      if (reviewedSources(installed).some((source) => source.groupId === groupId)) {
        throw new GatewayError('BadRequest', `reviewed source Group ${JSON.stringify(groupId.slice(0, 128))} still exists; edit its toggles instead`);
      }
      const intent = savedIntent(state);
      if (!Object.hasOwn(intent.sourceEdits, groupId)) {
        throw new GatewayError('NotFound', `no saved source edit ${JSON.stringify(groupId.slice(0, 128))}`);
      }
      const sourceEdits = Object.fromEntries(Object.entries(intent.sourceEdits).filter(([id]) => id !== groupId));
      return prepareAdminAliasEdit(state, installed, { ...intent, sourceEdits });
    },
    editAddresses(state, changes) {
      const intent = savedIntent(state);
      let addresses = intent.addresses;
      for (const change of changes) {
        const dialect = Object.hasOwn(addresses, change.clientDialectId) ? addresses[change.clientDialectId]! : {};
        if (change.entry === null && !Object.hasOwn(dialect, change.address)) {
          throw new GatewayError('NotFound', `no saved entry for address ${JSON.stringify(change.address.slice(0, 128))} on ${change.clientDialectId}`);
        }
        const next = change.entry === null
          ? Object.fromEntries(Object.entries(dialect).filter(([address]) => address !== change.address))
          : { ...dialect, [change.address]: change.entry };
        addresses = { ...addresses, [change.clientDialectId]: next };
      }
      return prepareAdminAliasEdit(state, installed, { ...intent, addresses });
    },
    hasModelGroup(state, modelGroupId) {
      return Object.hasOwn(savedIntent(state).modelGroups ?? {}, modelGroupId);
    },
    putModelGroup(state, modelGroupId, body) {
      narrowRequest(() => narrowAdminModelGroupId(modelGroupId));
      const modelGroup = narrowRequest(() => narrowAdminModelGroup(body));
      const intent = savedIntent(state);
      narrowRequest(() => checkOperatorModelGroup(operatorModelGroupContext(installed.authoring, undefined, intent.modelGroupStrategies), modelGroupId, modelGroup));
      return prepareAdminAliasEdit(state, installed, { ...intent, modelGroups: { ...intent.modelGroups, [modelGroupId]: modelGroup } });
    },
    previewModelGroup(state, body) {
      const intent = savedIntent(state);
      const context = operatorModelGroupContext(installed.authoring, undefined, intent.modelGroupStrategies);
      const effective = (preview: ModelGroupPreview, candidate: StoreState | undefined) => {
        const publication = candidate ?? state;
        const effectiveIds = new Set(narrowTenantConfiguration(publication.compiledAuthoring!.tenantConfiguration).deploymentGroups.map((group) => group.groupId));
        const addresses = adminAddressTable(installed.authoring, savedIntent(publication)).rows;
        return { ...(candidate === undefined ? {} : { state: candidate }), preview: {
          ...preview, members: preview.members.map((member) => ({ ...member,
            publicModelIds: Object.fromEntries(Object.entries(member.sourceGroupIds).flatMap(([format, id]) => {
              const address = addresses.find((row) => row.clientDialectId === format && row.sourceGroupId === id && effectiveIds.has(row.groupId));
              return address === undefined ? [] : [[format, address.address]];
            })),
            sourceGroupIds: Object.fromEntries(Object.entries(member.sourceGroupIds).map(([format, id]) => [format,
              effectiveIds.has(memberOnlyGroupId(id)) ? memberOnlyGroupId(id)
                : addresses.find((row) => row.clientDialectId === format && row.sourceGroupId === id)?.groupId
                  ?? (context.sources.get(id)?.addressable === false && effectiveIds.has(id) ? id : `unavailable-source:${id}`)])),
          })),
        } };
      };
      if (body !== null && typeof body === 'object' && 'modelGroupId' in body && Object.keys(body).length === 1) {
        const id = narrowRequest(() => narrowAdminModelGroupId(body.modelGroupId));
        const operator = intent.modelGroups?.[id];
        if (operator !== undefined) return narrowRequest(() => effective(previewOperatorModelGroup(context, operator), state));
        const reviewed = narrowTenantConfiguration(installed.authoring.tenantConfiguration).modelGroups?.find((group) => group.modelGroupId === id);
        if (reviewed !== undefined) return narrowRequest(() => effective(previewReviewedModelGroup(context, reviewed), state));
        const plan = installed.resolve?.(state).composition.admittedPlan;
        const row = plan?.modelGroups.find((group) => group.modelGroupId === id);
        const installedRow = installedRouterDefinitions().some((definition) => definition.modelGroupId === id)
          ? getInstalledRouterPlan().modelGroups.find((group) => group.modelGroupId === id) : undefined;
        if (row === undefined || installedRow === undefined) throw new GatewayError('NotFound', 'No saved router with that id');
        const members = new Set(row.models.map(({ modelId }) => modelId));
        const { modelGroupStrategy, ...rest } = installedRow;
        const { modelGroupStrategyId, modelGroupStrategyVersion } = modelGroupStrategy;
        const previewContext = { ...context, strategies: [...context.strategies, ...installedRouterStrategies()] };
        return narrowRequest(() => effective(previewReviewedModelGroup(previewContext, { ...rest,
          strategyRef: { modelGroupStrategyId, modelGroupStrategyVersion }, models: rest.models.filter(({ modelId }) => members.has(modelId)),
        }), state));
      }
      const modelGroup = narrowRequest(() => narrowAdminModelGroup(body));
      const preview = narrowRequest(() => previewOperatorModelGroup(context, modelGroup));
      const catalogueMembers = modelGroup.members.filter((member): member is AdminCatalogueMember => !isCustomMember(member));
      // The draft is inspected only on the APIs every custom member serves: a server-URL one its own, a provider-hosted one any.
      const customApis = modelGroup.members.flatMap((member) => isCustomMember(member) ? [customModelApis(state, member.customModel) ?? []] : []);
      const formats = Object.keys(catalogueMembers[0]?.sourceGroupIds ?? {})
        .filter((format) => catalogueMembers.every((member) => member.sourceGroupIds[format] !== undefined))
        .filter((format) => customApis.every((apis) => apis.includes(format)));
      let candidate: StoreState | undefined;
      if (formats.length > 0 && preview.explanation.members.some((member) => member.outcome === 'ranked')) {
        // A temporary address makes the ordinary publication derivation retain
        // sources the draft will reference, even if none is reached today.
        const id = `preview-${randomUUID()}`;
        const addresses = { ...intent.addresses };
        for (const format of formats) addresses[format] = { ...addresses[format], [id]: { target: { modelGroupId: id }, replaces: null } };
        try {
          candidate = prepareAdminAliasEdit(state, installed, { ...intent, addresses, modelGroups: { ...intent.modelGroups, [id]: modelGroup } });
        } catch (error) {
          // Editors can still explain incomplete drafts alongside the reason
          // the ordinary publication refused the address.
          if (!(error instanceof GatewayError) || error.kind !== 'BadRequest') throw error;
          const address = JSON.stringify(id);
          const prefix = `ModelGroup ${address}: at ${address}: `;
          const addressProblem = error.message.startsWith(prefix) ? error.message.slice(prefix.length)
            : error.message.replaceAll(address, 'this router');
          return effective({ ...preview, addressProblem }, undefined);
        }
      }
      return effective(preview, candidate);
    },
    deleteModelGroup(state, modelGroupId) {
      narrowRequest(() => narrowAdminModelGroupId(modelGroupId));
      const intent = savedIntent(state);
      if (!Object.hasOwn(intent.modelGroups ?? {}, modelGroupId)) {
        throw new GatewayError('NotFound', `no operator ModelGroup ${JSON.stringify(modelGroupId.slice(0, 128))}`);
      }
      const targeting = Object.entries(intent.addresses).flatMap(([clientDialectId, entries]) => Object.entries(entries)
        .filter(([, entry]) => entry.target !== null && 'modelGroupId' in entry.target && entry.target.modelGroupId === modelGroupId)
        .map(([address]) => `${JSON.stringify(address.slice(0, 128))} on ${clientDialectId}`));
      if (targeting.length > 0) {
        throw new GatewayError('BadRequest', `ModelGroup ${JSON.stringify(modelGroupId.slice(0, 128))} is still the target of ${targeting.join(', ')}; point those addresses elsewhere first`);
      }
      const modelGroups = Object.fromEntries(Object.entries(intent.modelGroups ?? {}).filter(([id]) => id !== modelGroupId));
      return prepareAdminAliasEdit(state, installed, { ...intent, modelGroups });
    },
    editReviewedModelGroup(state, modelGroupId, patch) {
      const reviewed = reviewedModelGroups(installed).find((modelGroup) => modelGroup.modelGroupId === modelGroupId);
      if (reviewed === undefined) throw new GatewayError('NotFound', `no reviewed ModelGroup ${JSON.stringify(modelGroupId.slice(0, 128))}`);
      const checked = narrowRequest(() => narrowAdminModelGroupEdit(patch));
      const intent = savedIntent(state);
      const edits = intent.modelGroupEdits ?? {};
      const edit = sparseSourceEdit(reviewed, ownValue(edits, modelGroupId) ?? {}, checked);
      const others = Object.fromEntries(Object.entries(edits).filter(([id]) => id !== modelGroupId));
      return prepareAdminAliasEdit(state, installed, { ...intent, modelGroupEdits: edit === undefined ? others : { ...others, [modelGroupId]: edit } });
    },
    removeStaleReviewedModelGroupEdit(state, modelGroupId) {
      if (reviewedModelGroups(installed).some((group) => group.modelGroupId === modelGroupId)) {
        throw new GatewayError('BadRequest', `reviewed ModelGroup ${JSON.stringify(modelGroupId.slice(0, 128))} still exists; edit its toggles instead`);
      }
      const intent = savedIntent(state);
      if (!Object.hasOwn(intent.modelGroupEdits ?? {}, modelGroupId)) {
        throw new GatewayError('NotFound', `no saved reviewed ModelGroup edit ${JSON.stringify(modelGroupId.slice(0, 128))}`);
      }
      const modelGroupEdits = Object.fromEntries(Object.entries(intent.modelGroupEdits ?? {}).filter(([id]) => id !== modelGroupId));
      return prepareAdminAliasEdit(state, installed, { ...intent, modelGroupEdits });
    },
    audit(state, changes) {
      const intent = savedIntent(state);
      const kinds = new Set(changes.map((change) =>
        change.entry === null ? 'delete' : savedEntry(intent, change) === undefined ? 'create' : 'update'));
      const holders = new Set(reviewedSources(installed).map((source) => `${source.clientDialectId}\0${source.publicModelId}`));
      return {
        action: kinds.size === 1 ? [...kinds][0]! as AdminAddressAudit['action'] : 'update',
        reviewedAddressChanged: changes.some((change) => holders.has(`${change.clientDialectId}\0${change.address}`)),
      };
    },
    previewAddresses(state, changes) {
      return groupReach(installed, manager.editAddresses(state, changes));
    },
    detachedPlan(state) {
      const plan = installed.resolve?.(state).composition.admittedPlan;
      const effective = plan?.detachedRouterReview;
      if (plan === undefined || effective === undefined) return undefined;
      return {
        digest: detachedRouterPlanDigest(effective),
        members: Object.fromEntries(plan.installedRouters.map(({ modelGroupId }) => [modelGroupId,
          plan.modelGroups.find((row) => row.modelGroupId === modelGroupId)?.models.map(({ modelId }) => modelId) ?? []])),
      };
    },
  };
  return manager;
}

/**
 * The one place that decides how each reviewed Group is reached; the view's
 * `serving`, the address-edit preview route, and every "member only" and "not
 * callable" the dashboard shows all come from here. Read from the publication's
 * derived tenant, so it matches what the gateway serves:
 * - served at an id: an address row names the Group (in neither list, even
 *   when a fallback or ModelGroup also reaches it);
 * - member only: no id of its own, but reached from an enabled id, as a member
 *   of an enabled ModelGroup (in the plan only where addressed) or a fallback
 *   target of a reached Group;
 * - unaddressed: neither. Derivation keeps a member-only instance for a disabled
 *   ModelGroup's members, and nothing reaches it, so its Group lands here.
 */
function groupReach(
  installed: AdminInstalledAuthority,
  state: StoreState,
  rows = adminAddressTable(installed.authoring, savedIntent(state)).rows,
  sources = reviewedSources(installed),
  authority = installed.resolve?.(state),
): AdminGroupReach {
  const tenant = narrowTenantConfiguration(state.compiledAuthoring!.tenantConfiguration);
  // The admitted inventory also holds installed routers and the member-only
  // copies of their released members, which the saved rows do not.
  const compiled = authority?.input as CompiledProviderConfiguration | undefined;
  const deploymentGroups = compiled?.deploymentGroups ?? tenant.deploymentGroups;
  const modelGroups = authority?.composition.admittedPlan?.modelGroups ?? compiled?.modelGroups ?? tenant.modelGroups ?? [];
  const reviewedRoutes = new Map(narrowTenantConfiguration(installed.authoring.tenantConfiguration).deploymentGroups
    .map((group) => [group.groupId, addressedGroupRoutes(group.routing)]));
  const reviewedIdOf = new Map([
    ...sources.map((source) => [memberOnlyGroupId(source.groupId), source.groupId] as const),
    // A route target copied for another address is still its reviewed Group.
    ...rows.flatMap((row) => row.sourceGroupId === null ? [] : (reviewedRoutes.get(row.sourceGroupId) ?? [])
      .map((route) => [addressRouteGroupId(row.groupId, route.groupId), route.groupId] as const)),
  ]);
  const operatorIdOf = new Map(rows.flatMap((row) => (row.modelGroupId === undefined ? [] : [[row.groupId, row.modelGroupId] as const])));
  const groups = new Map(deploymentGroups.map((group) => [group.groupId, group]));
  const usedBy = new Map<string, Set<string>>();
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (groupId: string, referrer?: string) => {
    if (referrer !== undefined) usedBy.set(groupId, (usedBy.get(groupId) ?? new Set()).add(referrer));
    if (reached.has(groupId)) return;
    reached.add(groupId);
    queue.push(groupId);
  };
  for (const group of deploymentGroups) if (group.enabled && group.addressable !== false) reach(group.groupId);
  for (const modelGroup of modelGroups) {
    if (!modelGroup.enabled) continue;
    const name = `ModelGroup ${JSON.stringify(operatorIdOf.get(modelGroup.modelGroupId) ?? modelGroup.modelGroupId)}`;
    for (const member of modelGroup.models) for (const entry of member.deploymentGroups) reach(entry.groupId, name);
  }
  while (queue.length > 0) {
    // Derivation refuses a disabled Group that anything reaches, so every reached Group is enabled.
    const group = groups.get(queue.shift()!);
    if (group === undefined) continue;
    const name = group.addressable === false
      ? `the fallback of Group ${JSON.stringify(reviewedIdOf.get(group.groupId) ?? group.groupId)}`
      : `the fallback of ${JSON.stringify(group.publicModelId)} on ${group.clientDialectId}`;
    for (const target of group.routing.fallbackRules.flatMap((rule) => rule.fallbackGroupIds)) reach(target, name);
    // Only an addressed Group routes a capability.
    for (const route of addressedGroupRoutes(group.routing)) {
      reach(route.groupId, `the ${route.reason} route of ${JSON.stringify(group.publicModelId)} on ${group.clientDialectId}`);
    }
  }
  // Served at an id wins: derivation also keeps a member-only instance for a Group re-pointed onto an added id.
  const addressed = new Set(rows.flatMap((row) => (row.sourceGroupId === null ? [] : [row.sourceGroupId])));
  // One entry per reviewed Group, however many instances of it derivation serves.
  const instances = new Map<string, { clientDialectId: string; usedBy: Set<string> }>();
  for (const group of deploymentGroups) {
    if (group.addressable !== false || !reached.has(group.groupId)) continue;
    const groupId = reviewedIdOf.get(group.groupId) ?? group.groupId;
    const entry = instances.get(groupId) ?? { clientDialectId: group.clientDialectId, usedBy: new Set<string>() };
    for (const referrer of usedBy.get(group.groupId) ?? []) entry.usedBy.add(referrer);
    instances.set(groupId, entry);
  }
  const memberOnly = [...instances]
    .filter(([groupId]) => !addressed.has(groupId))
    .map(([groupId, entry]) => ({ groupId, clientDialectId: entry.clientDialectId, usedBy: [...entry.usedBy].sort() }))
    .sort((left, right) => left.groupId.localeCompare(right.groupId));
  const serving = new Set([...addressed, ...memberOnly.map((entry) => entry.groupId)]);
  return { memberOnly, unaddressed: sources.map((source) => source.groupId).filter((groupId) => !serving.has(groupId)).sort() };
}

/**
 * The edit reduced to what differs from the reviewed Group, so returning a
 * field to its reviewed value removes it and an edit with nothing left is gone.
 */
function sparseSourceEdit(
  source: Pick<AdminAddressSource, 'enabled' | 'listed'>,
  stored: AdminSourceEdit,
  patch: AdminSourceEditPatch,
): AdminSourceEdit | undefined {
  const { enabled, listed } = applyReviewedToggle({ enabled: stored.enabled ?? source.enabled, listed: stored.listed ?? source.listed }, patch);
  const routing = patch.routing === undefined ? stored.routing : patch.routing ?? undefined;
  const edit: AdminSourceEdit = {
    ...(enabled === source.enabled ? {} : { enabled }),
    ...(listed === source.listed ? {} : { listed }),
    ...(routing === undefined ? {} : { routing }),
  };
  return Object.keys(edit).length === 0 ? undefined : edit;
}

function requestObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new GatewayError('BadRequest', `${field} must be an object`);
  return value as Record<string, unknown>;
}

function narrowRequest<T>(narrow: () => T): T {
  try {
    return narrow();
  } catch (error) {
    throw error instanceof GatewayError ? new GatewayError('BadRequest', error.message) : error;
  }
}
