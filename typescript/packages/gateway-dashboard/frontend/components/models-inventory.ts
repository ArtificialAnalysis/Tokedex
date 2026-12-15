import * as client from '../../src/client.js';
import { ROUTER_PREFIX } from '../../src/model-choice.js';
import { ratesInWords, scopedHref } from '../../src/user-management/shared.js';
import { modelPriceLine, type ModelAvailabilityStatus, type ModelPriceView } from '../../src/user-management/workspaces.js';
import { modelToggleKey, type ModelToggleDraft, type ModelToggleDrafts } from './model-toggle-drafts.js';
import { playgroundModelHref } from './models-playground.js';

export type ModelInventoryStatus = 'available' | 'needs-attention' | 'disabled' | 'unknown';

interface InventoryStatus {
  readonly status: ModelInventoryStatus;
  readonly statusLabel: string;
  readonly statusDetail: string;
}

export interface ModelInventoryRoute extends InventoryStatus {
  readonly clientDialectId: string;
  readonly kind: 'group' | 'model-group' | 'custom' | 'unconfigured';
  readonly targetLabel: string;
  readonly enabled: boolean | null;
  readonly listed: boolean | null;
  readonly pending: boolean;
  readonly address?: client.CompiledAddressRow;
  readonly source?: client.EffectiveCompiledSource;
  readonly group?: client.CompiledGroupView;
  readonly modelGroup?: client.CompiledModelGroupView;
  readonly modelGroupInventory?: client.CompiledModelGroupInventory;
  readonly modelGroupDialect?: client.CompiledModelGroupInventory['clientDialects'][number];
  readonly customModel?: client.CustomModelRow;
  readonly customRoute?: client.CompiledCustomRouteView;
}

export interface ModelInventoryRow extends InventoryStatus {
  readonly publicModelId: string;
  readonly routes: readonly ModelInventoryRoute[];
  readonly typeLabel: string;
  readonly targets: readonly string[];
  /**
   * The providers serving it, as the gateway reports them: its Groups' own and
   * any the selected workspace's availability names (`providersOf`); never
   * inferred from an ID.
   */
  readonly providers: readonly string[];
  readonly customProviders?: readonly client.CustomModelRow[];
  /** At least one API route is known to be enabled, including staged settings. */
  readonly enabled: boolean;
  readonly pending: boolean;
  readonly listed: 'listed' | 'unlisted' | 'mixed' | 'unknown';
  /**
   * The UTC day (`YYYY-MM-DD`) the catalogue added this model, on a catalogue model only: one whose every
   * route is a reviewed Group answering under its own id. Routers, aliases, custom endpoints and
   * API-specific routing have none.
   */
  readonly addedAt?: string;
  /** Present only if every route is the catalogue model's own and names the same release. */
  readonly releaseSlug?: string;
}

export interface ModelsInventoryInput {
  readonly groups: readonly client.CompiledGroupView[];
  readonly modelGroupInventory: readonly client.CompiledModelGroupInventory[];
  readonly view: client.CompiledAddressesView | null;
  readonly customModels: readonly client.CustomModelRow[] | null;
  readonly customRoutes?: readonly client.CompiledCustomRouteView[] | undefined;
  readonly drafts?: ModelToggleDrafts;
  /** The providers the gateway reports serving a public model id (a workspace's availability); none without it. */
  readonly providersOf?: ((publicModelId: string) => readonly string[]) | undefined;
  /**
   * The custom models a workspace's availability names, for a reader who may
   * not read their declarations (`customModels` null): listed by id alone,
   * without the server or credential each calls.
   */
  readonly customModelIds?: readonly string[] | undefined;
  /** Catalogue provider names by id, which a model from a provider is labelled with; its id without them. */
  readonly providerNames?: ReadonlyMap<string, string> | undefined;
}

/** API names are client protocols, not model or provider catalogue facts. */
export function apiFormatLabel(clientDialectId: string): string {
  switch (clientDialectId) {
    case 'openai.chat-completions': return 'Chat Completions';
    case 'openai.responses': return 'Responses';
    case 'anthropic.messages': return 'Messages';
    case 'google.generate-content': return 'Generate Content';
    default: return clientDialectId;
  }
}

function pendingStatus(draft: ModelToggleDraft): InventoryStatus {
  return {
    status: 'unknown', statusLabel: 'Pending change',
    statusDetail: `Will ${draft.enabled ? 'accept requests' : 'stop accepting requests'} and ${draft.listed ? 'appear in' : 'be hidden from'} the model list after saving.`,
  };
}

function groupStatus(enabled: boolean, group?: client.CompiledGroupView): InventoryStatus {
  if (!enabled || group?.gatewayStatus === 'disabled') return {
    status: 'disabled', statusLabel: 'Disabled', statusDetail: 'Requests are turned off for this route.',
  };
  if (group?.gatewayStatus === 'unsupported_by_gateway') return {
    status: 'needs-attention', statusLabel: 'Unsupported API', statusDetail: 'This gateway does not support this model on this API format.',
  };
  if (group?.available === false) return {
    status: 'needs-attention', statusLabel: 'Needs setup', statusDetail: 'Check this route’s endpoint configuration and provider credentials.',
  };
  if (group?.available === true) return {
    status: 'available', statusLabel: 'Available', statusDetail: 'Endpoint configuration and local credentials are available; provider health and entitlement have not been checked.',
  };
  return { status: 'unknown', statusLabel: 'Enabled', statusDetail: 'Provider readiness is not reported for this route.' };
}

function modelGroupStatus(
  modelGroup: client.CompiledModelGroupView | undefined,
  inventory: client.CompiledModelGroupInventory | undefined,
  dialect: client.CompiledModelGroupInventory['clientDialects'][number] | undefined,
): InventoryStatus {
  if (modelGroup?.stale !== undefined) return {
    status: 'needs-attention', statusLabel: 'Needs attention', statusDetail: modelGroup.stale,
  };
  if (modelGroup?.enabled === false || inventory?.enabled === false || dialect?.gatewayStatus === 'disabled') return groupStatus(false);
  if (dialect === undefined) return {
    status: 'unknown', statusLabel: 'Availability unknown', statusDetail: 'No availability information was reported for this API route.',
  };
  if (dialect.gatewayStatus === 'unsupported_by_gateway') return {
    status: 'needs-attention', statusLabel: 'Unsupported API',
    statusDetail: 'This gateway does not support every member of this router on this API format.',
  };
  if (dialect.available) return {
    status: 'available', statusLabel: 'Available', statusDetail: 'The gateway reports this API route as available; this is not a live provider check.',
  };
  return {
    status: 'needs-attention', statusLabel: 'Not available',
    statusDetail: dialect.unavailableReason ?? 'The gateway reports this API route as unavailable.',
  };
}

/**
 * A model from a provider's price as its details say it: its own, else the
 * price override the workspace shown is charged by, else none; and whether
 * Set price is offered, which it is only with neither.
 */
export function providerModelPrice(own: client.CustomModelDeclaredPrice | undefined, charged: ModelPriceView | undefined): { readonly text: string; readonly settable: boolean } {
  if (own !== undefined) return { text: 'free' in own ? 'Free' : ratesInWords(own), settable: false };
  if (charged !== undefined && (charged.free || charged.price !== null)) return { text: `${modelPriceLine(charged)}, from a price override for its provider model ID`, settable: false };
  return { text: 'None of its own. Unless a price override covers its provider model ID, its calls are recorded unpriced, and budgets that refuse unpriced calls refuse them', settable: true };
}

const CUSTOM_ENDPOINT = 'Custom endpoint';
const PROVIDER_MODEL = 'From a provider';

function customStatus(model: client.CustomModelRow, providerName: string): InventoryStatus {
  if (model.shadowed === true) return {
    status: 'needs-attention', statusLabel: 'Replaced by the catalogue',
    statusDetail: `The catalogue now serves ${model.publicModelId}: requests reach the catalogue model, and this custom model is off. Delete it, or declare it under another ID.`,
  };
  switch (model.status) {
    case 'pending': return {
      status: 'disabled', statusLabel: 'Pending qualification', statusDetail: 'Saved only. Not discoverable or callable until all four native checks pass and an administrator enables this exact revision.',
    };
    case 'testing': return {
      status: 'disabled', statusLabel: 'Testing', statusDetail: 'A bounded qualification is running. Normal inference keys cannot discover or call this candidate.',
    };
    case 'requalification': return {
      status: 'needs-attention', statusLabel: 'Requalification required', statusDetail: 'The declaration, credential or installed qualification profile changed. Test and enable this revision again.',
    };
    case 'served': return {
      status: 'available', statusLabel: 'Available', statusDetail: model.provider === undefined
        ? 'The gateway reports this custom endpoint as available; this is not a live provider check.'
        : `Served by ${providerName} through its own API${model.price === undefined ? ', with no price of its own' : ''}. This is not a live provider check.`,
    };
    case 'disabled': return model.reason === undefined ? { ...groupStatus(false), statusDetail: 'The custom endpoint is disabled.' }
      : { status: 'needs-attention', statusLabel: 'Needs attention', statusDetail: model.reason };
    case 'failed': return {
      status: 'needs-attention', statusLabel: 'Needs attention', statusDetail: model.reason ?? 'The custom endpoint could not be configured.',
    };
    case 'unknown': return {
      status: 'unknown', statusLabel: 'Availability unknown', statusDetail: model.reason ?? 'No availability information was reported for this custom endpoint.',
    };
  }
}

function rowStatus(routes: readonly ModelInventoryRoute[]): InventoryStatus {
  if (routes.some((route) => route.pending)) return {
    status: 'unknown', statusLabel: 'Pending changes', statusDetail: 'Save or discard the staged settings to update this model.',
  };
  // A custom model the catalogue now serves instead is named on the row, not folded into a route count.
  const shadowed = routes.find((route) => route.customModel?.shadowed === true);
  if (routes.length === 1 || shadowed !== undefined) {
    const { status, statusLabel, statusDetail } = shadowed ?? routes[0]!;
    return { status, statusLabel, statusDetail };
  }
  if (routes.every((route) => route.status === 'disabled')) return {
    status: 'disabled', statusLabel: 'Disabled', statusDetail: 'Requests are turned off on every API route.',
  };
  const available = routes.filter((route) => route.status === 'available').length;
  const attention = routes.some((route) => route.status === 'needs-attention');
  const disabled = routes.some((route) => route.status === 'disabled');
  if (attention || (disabled && routes.some((route) => route.enabled === true))) return {
    status: 'needs-attention',
    statusLabel: available > 0 ? 'Partially available' : 'Needs attention',
    statusDetail: routes.length === 1 ? routes[0]!.statusDetail : `${available} of ${routes.length} API routes reported available. Open details for the affected routes.`,
  };
  if (available === routes.length) return {
    status: 'available', statusLabel: 'Available', statusDetail: `${available} of ${routes.length} API routes reported available.`,
  };
  return {
    status: 'unknown', statusLabel: routes.every((route) => route.enabled === true) ? 'Enabled' : 'Availability unknown',
    statusDetail: 'Availability is not reported for every API route; enabled settings are not a live provider check.',
  };
}

function listing(routes: readonly ModelInventoryRoute[]): ModelInventoryRow['listed'] {
  if (routes.some((route) => route.listed === null)) return 'unknown';
  if (routes.every((route) => route.listed)) return 'listed';
  if (routes.every((route) => !route.listed)) return 'unlisted';
  return 'mixed';
}

const CATALOGUE_MODEL = 'Catalogue model';

/**
 * An ID that routes each request across several models (a ModelGroup, built in or custom), or a reviewed
 * Group under the gateway's reserved router prefix: one reviewed model per provider. The catalogue
 * re-points the latter, and its Groups report the day of the model it points at now, which is not the day
 * the router was added, so it is never dated. No custom model or added alias carries the prefix.
 */
const ROUTER = 'Router';

/**
 * A catalogue model's added day: the earliest its routes' Groups report, since the ID has answered
 * since then. Unknown unless every route reports one.
 */
function catalogueAddedAt(routes: readonly ModelInventoryRoute[]): string | undefined {
  const days = routes.map((route) => route.group?.addedAt);
  if (days.length === 0 || days.some((day) => day === undefined)) return undefined;
  return (days as string[]).sort()[0];
}

/** How long, in UTC days, a newly added catalogue model is marked new on the Models page. */
export const NEW_MODEL_DAYS = 14;

const DAY_MS = 86_400_000;

/**
 * The "New" mark for a model the catalogue added on `addedAt` (`YYYY-MM-DD`, a UTC day), while it is at
 * most `NEW_MODEL_DAYS` UTC days old at `now`; null otherwise, and for a missing, invalid or future day.
 */
export function newModelLabel(addedAt: string | undefined, now: number): string | null {
  if (!client.isCalendarDay(addedAt) || !Number.isFinite(now)) return null;
  const today = Math.floor(now / DAY_MS);
  const days = today - Date.parse(`${addedAt}T00:00:00Z`) / DAY_MS;
  if (days < 0 || days > NEW_MODEL_DAYS) return null;
  return days === 0 ? 'New · added today' : `New · added ${days} ${days === 1 ? 'day' : 'days'} ago`;
}

/** Join public IDs to their per-API targets without inventing provider or readiness metadata. */
export function buildModelsInventory(input: ModelsInventoryInput): {
  readonly models: readonly ModelInventoryRow[];
} {
  const { groups, modelGroupInventory, view, customModels, customRoutes = [], drafts, providersOf, customModelIds, providerNames } = input;
  const groupById = new Map(groups.map((group) => [group.groupId, group]));
  const sourceRows: readonly client.EffectiveCompiledSource[] = view === null
    ? groups.map((group) => ({ ...group, addresses: group.addressable ? [group.publicModelId] : [] }))
    : client.effectiveCompiledSources(view);
  const sources = new Map(sourceRows.map((source) => [source.groupId, source]));
  const modelGroups = new Map(view?.modelGroups.map((group) => [group.modelGroupId, group]) ?? []);
  const inventories = new Map(modelGroupInventory.map((group) => [group.modelGroupId, group]));
  const byId = new Map<string, ModelInventoryRoute[]>();
  const append = (id: string, route: ModelInventoryRoute) => {
    const routes = byId.get(id) ?? [];
    routes.push(route);
    byId.set(id, routes);
  };
  const addGroupRoute = (publicModelId: string, source: client.EffectiveCompiledSource, address?: client.CompiledAddressRow) => {
    const draft = drafts?.get(modelToggleKey('group', source.groupId));
    const group = groupById.get(address?.groupId ?? source.groupId) ?? groupById.get(source.groupId);
    append(publicModelId, {
      kind: 'group', clientDialectId: source.clientDialectId, targetLabel: source.publicModelId,
      enabled: draft?.enabled ?? source.enabled,
      listed: (draft?.enabled ?? source.enabled) && (address?.listed ?? draft?.listed ?? source.listed),
      pending: draft !== undefined, source,
      ...(address === undefined ? {} : { address }), ...(group === undefined ? {} : { group }),
      ...(draft === undefined ? groupStatus(source.enabled, group) : pendingStatus(draft)),
    });
  };
  if (view === null) {
    for (const source of sourceRows) {
      if (source.addresses.length > 0) addGroupRoute(source.publicModelId, source);
    }
  } else {
    for (const address of view.addresses) {
      if (address.modelGroupId !== undefined) {
        const modelGroup = modelGroups.get(address.modelGroupId);
        // The address owns a compiled instance; the editable group has a different ID.
        const inventory = inventories.get(address.groupId);
        const dialect = inventory?.clientDialects.find((route) => route.clientDialectId === address.clientDialectId);
        const draft = drafts?.get(modelToggleKey('modelGroup', address.modelGroupId));
        const memberDraft = view.modelGroupBodies[address.modelGroupId]?.members.some((member) => {
          const sourceGroupId = client.isCustomModelGroupMember(member) ? undefined : member.sourceGroupIds[address.clientDialectId];
          return sourceGroupId !== undefined && drafts?.has(modelToggleKey('group', sourceGroupId));
        }) === true || dialect?.candidates.some((candidate) => drafts?.has(modelToggleKey('group', candidate.groupId))) === true;
        const enabled = draft?.enabled ?? modelGroup?.enabled ?? inventory?.enabled ?? null;
        append(address.address, {
          kind: 'model-group', clientDialectId: address.clientDialectId, targetLabel: address.modelGroupId,
          enabled, listed: enabled === false ? false : address.listed ?? draft?.listed ?? modelGroup?.listed ?? inventory?.listed ?? null,
          pending: draft !== undefined || memberDraft, address,
          ...(modelGroup === undefined ? {} : { modelGroup }),
          ...(inventory === undefined ? {} : { modelGroupInventory: inventory }),
          ...(dialect === undefined ? {} : { modelGroupDialect: dialect }),
          ...(draft !== undefined ? pendingStatus(draft) : memberDraft
            ? { status: 'unknown' as const, statusLabel: 'Pending change', statusDetail: 'Changes to a member route are pending. Save or discard them to update availability.' }
            : modelGroupStatus(modelGroup, inventory, dialect)),
        });
      } else {
        const source = address.sourceGroupId === null ? undefined : sources.get(address.sourceGroupId);
        if (source !== undefined) addGroupRoute(address.address, source, address);
        else append(address.address, {
          kind: 'unconfigured', clientDialectId: address.clientDialectId, targetLabel: 'No route configured',
          enabled: false, listed: false, pending: false, address,
          status: 'needs-attention', statusLabel: 'Not configured', statusDetail: 'Choose a routing target for this model ID on this API format.',
        });
      }
    }
  }
  const editableAddresses = new Set(view?.addresses.map(({ clientDialectId, address }) => `${clientDialectId}\0${address}`));
  for (const inventory of modelGroupInventory) {
    for (const dialect of inventory.clientDialects) {
      if (editableAddresses.has(`${dialect.clientDialectId}\0${inventory.publicModelId}`)) continue;
      append(inventory.publicModelId, {
        kind: 'model-group', clientDialectId: dialect.clientDialectId, targetLabel: inventory.modelGroupId,
        enabled: inventory.enabled, listed: inventory.enabled && inventory.listed, pending: false,
        modelGroupInventory: inventory, modelGroupDialect: dialect,
        ...modelGroupStatus(undefined, inventory, dialect),
      });
    }
  }
  const customRouteIds = new Set(customRoutes.map((route) => route.publicModelId));
  const customProvidersById = new Map<string, client.CustomModelRow[]>();
  for (const route of customRoutes) {
    const targetLabel = route.providerOrder.map((provider) => providerNames?.get(provider) ?? provider).join(', ');
    append(route.publicModelId, { kind: 'custom', clientDialectId: route.clientDialectId, targetLabel,
      enabled: route.available, listed: route.listed, pending: false, customRoute: route,
      status: route.available ? 'available' : 'needs-attention', statusLabel: route.available ? 'Available' : 'Unavailable',
      statusDetail: route.available ? 'Available through configured providers.' : 'No provider can serve this API here.' });
  }
  for (const model of customModels ?? []) {
    if (model.provider !== undefined) {
      const providers = customProvidersById.get(model.publicModelId) ?? [];
      providers.push(model);
      customProvidersById.set(model.publicModelId, providers);
      if (customRouteIds.has(model.publicModelId)) continue;
    }
    const providerName = model.provider === undefined ? model.origin : providerNames?.get(model.provider) ?? model.provider;
    append(model.publicModelId, {
      kind: 'custom', clientDialectId: model.protocol ?? '', targetLabel: providerName,
      enabled: model.status === 'unknown' ? null : model.status === 'served', listed: model.listed,
      pending: false, customModel: model, ...customStatus(model, providerName),
    });
  }
  if (customModels === null) {
    for (const publicModelId of customModelIds ?? []) if (!customRouteIds.has(publicModelId)) append(publicModelId, {
      kind: 'custom', clientDialectId: 'openai.chat-completions', targetLabel: CUSTOM_ENDPOINT,
      enabled: true, listed: true, pending: false,
      status: 'available', statusLabel: 'Available', statusDetail: 'A custom model on a server an administrator connects; it is not catalogue-reviewed.',
    });
  }
  const models = [...byId].sort(([left], [right]) => left.localeCompare(right)).map(([publicModelId, routes]): ModelInventoryRow => {
    const kinds = new Set(routes.map((route) => route.kind));
    const targets = [...new Set(routes.map((route) => route.targetLabel))];
    const customProviders = customProvidersById.get(publicModelId) ?? [];
    const hosted = customRouteIds.has(publicModelId) || customProviders.length > 0;
    const typeLabel = kinds.size === 1 && kinds.has('custom') && hosted ? PROVIDER_MODEL : kinds.size > 1 || targets.length > 1 ? 'API-specific routing'
      : kinds.has('custom') ? routes.some((route) => route.customModel?.provider !== undefined) ? PROVIDER_MODEL : CUSTOM_ENDPOINT : kinds.has('model-group') ? ROUTER
        : kinds.has('unconfigured') ? 'Unconfigured'
          : routes.some((route) => route.source?.publicModelId !== publicModelId) ? 'Model alias'
            : publicModelId.startsWith(ROUTER_PREFIX) ? ROUTER : CATALOGUE_MODEL;
    const addedAt = typeLabel === CATALOGUE_MODEL ? catalogueAddedAt(routes) : undefined;
    const releaseSlug = typeLabel === CATALOGUE_MODEL ? routes[0]?.group?.releaseSlug : undefined;
    return {
      publicModelId, routes: routes.sort((left, right) => left.clientDialectId.localeCompare(right.clientDialectId)),
      typeLabel, targets,
      providers: [...new Set([...(providersOf?.(publicModelId) ?? []), ...routes.flatMap((route) => route.group?.providerIds ?? route.customRoute?.providerOrder ?? []),
        ...customProviders.flatMap((model) => model.provider ?? [])])],
      ...(customProviders.length === 0 ? {} : { customProviders }),
      enabled: routes.some((route) => route.enabled === true), pending: routes.some((route) => route.pending),
      listed: listing(routes), ...rowStatus(routes),
      ...(addedAt === undefined ? {} : { addedAt }),
      ...(releaseSlug !== undefined && routes.every((route) => route.group?.releaseSlug === releaseSlug) ? { releaseSlug } : {}),
    };
  });
  return { models };
}

export interface ModelInventoryFilter {
  readonly query?: string;
  readonly status?: 'all' | 'enabled' | ModelInventoryStatus;
  readonly clientDialectId?: string;
  readonly provider?: string;
}

export function filterModelInventory(rows: readonly ModelInventoryRow[], filter: ModelInventoryFilter): readonly ModelInventoryRow[] {
  const query = filter.query?.trim().toLocaleLowerCase() ?? '';
  return rows.filter((row) => {
    if (filter.status !== undefined && filter.status !== 'all'
      && (filter.status === 'enabled' ? !row.enabled : row.status !== filter.status)) return false;
    if (filter.clientDialectId && !row.routes.some((route) => route.clientDialectId === filter.clientDialectId)) return false;
    if (filter.provider && !row.providers.includes(filter.provider)) return false;
    const text = [row.publicModelId, row.typeLabel, ...row.targets, ...row.providers,
      ...row.routes.flatMap((route) => [route.clientDialectId, apiFormatLabel(route.clientDialectId),
        route.source?.groupId ?? '', route.customModel?.upstreamModelId ?? ''])].join(' ').toLocaleLowerCase();
    return text.includes(query);
  });
}

/** The providers the rows name, for the Provider filter: each once, by its name (`nameOf`), then its id. */
export function providerOptions(rows: readonly ModelInventoryRow[], nameOf: (providerId: string) => string): readonly { readonly id: string; readonly label: string }[] {
  return [...new Set(rows.flatMap((row) => row.providers))]
    .map((id) => ({ id, label: nameOf(id) }))
    .sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
}

/** A quick filter on what a workspace's keys can call, or, with every workspace selected, on where a model is restricted. */
export type AvailabilityFilter = 'all' | 'available' | 'restricted' | 'provider-off' | 'needs-key' | 'everywhere' | 'some';

/** What the availability filters read of a model: its status in the selected workspace (`place`), and whether it is restricted to some. */
export interface AvailabilityReader {
  readonly place: string | null;
  statusOf(modelId: string): ModelAvailabilityStatus | undefined;
  restricted(modelId: string): boolean;
}

/** The availability quick filters, in order, with their labels: in a workspace, or across every workspace (`place` null). */
export function availabilityFilters(place: string | null): readonly (readonly [AvailabilityFilter, string])[] {
  return place === null
    ? [['all', 'Any workspace'], ['everywhere', 'In every workspace'], ['some', 'In some workspaces'], ['needs-key', 'Needs a provider key']]
    : [['all', 'Any availability'], ['available', `Available in ${place}`], ['restricted', `Restricted in ${place}`], ['provider-off', 'Provider turned off'], ['needs-key', 'Needs a provider key']];
}

/** Whether a row passes an availability filter: in the selected workspace, or across every workspace. */
export function availabilityMatches(row: ModelInventoryRow, availability: AvailabilityReader, filter: AvailabilityFilter): boolean {
  const status = availability.statusOf(row.publicModelId);
  switch (filter) {
    case 'all':
      return true;
    case 'available':
      return status === 'available';
    case 'restricted':
      return status === 'restricted' || status === 'not_listed';
    case 'provider-off':
      return status === 'provider_off';
    case 'needs-key':
      return availability.place === null ? row.status === 'needs-attention' : status === 'needs_provider_key';
    case 'everywhere':
      return !availability.restricted(row.publicModelId);
    case 'some':
      return availability.restricted(row.publicModelId);
  }
}

/**
 * A model's status in the selected workspace: what its availability reply
 * says; else, for a model the reply leaves out (one hidden from /v1/models,
 * say), restricted where its workspace access names other workspaces only;
 * else unknown. Null `workspaceId` is every workspace, where none applies.
 */
export function modelStatusIn(workspaceId: string | null, listed: ModelAvailabilityStatus | undefined, access: { readonly workspaces: readonly { readonly id: string }[] } | undefined): ModelAvailabilityStatus | undefined {
  if (listed !== undefined || workspaceId === null || access === undefined) return listed;
  return access.workspaces.some((workspace) => workspace.id === workspaceId) ? undefined : 'restricted';
}

/**
 * Where a model's details open it in the Playground: in the workspace the
 * page shows, never one remembered from elsewhere. None until the selector
 * has chosen that workspace (`scope.settled`): a link naming none would open
 * the Playground in the one remembered, whichever the address names. With a
 * workspace named (`place`), none while what it may call is not read now
 * (its read is pending or has failed), and none where its keys cannot call
 * the model (`blocked`). A model that read leaves out is offered only while
 * it is listed in /v1/models: the reply leaves out hidden models, whose
 * status there is not known (`unknown`). With no workspace named (every
 * workspace, or no user management: a null `scope`) it is offered; the
 * Playground asks which.
 */
export function playgroundLink(
  href: string | null,
  scope: { readonly settled: boolean; readonly id: string | null } | null,
  place: { readonly status: ModelAvailabilityStatus | undefined; readonly current: boolean; readonly listed: boolean | null } | null,
): { readonly href: string | null; readonly blocked: boolean; readonly unknown: boolean } {
  if (href === null || (scope !== null && !scope.settled)) return { href: null, blocked: false, unknown: false };
  const scopeId = scope?.id ?? null;
  if (place === null) return { href: scopedHref(href, scopeId), blocked: false, unknown: false };
  if (!place.current) return { href: null, blocked: false, unknown: false };
  if (place.status === undefined && place.listed !== true) return { href: null, blocked: false, unknown: true };
  if (place.status !== undefined && place.status !== 'available') return { href: null, blocked: true, unknown: false };
  return { href: scopedHref(href, scopeId), blocked: false, unknown: false };
}

/** The tabs the Models page offers: the models alone to a reader who changes nothing (`readOnly`), and routers where the gateway edits them. */
export function modelsTabs({ readOnly, routing }: { readonly readOnly: boolean; readonly routing: boolean }): readonly string[] {
  return !readOnly && routing ? ['Models', 'Routing'] : ['Models'];
}

/** What a model's details offer on one of its routes: the Playground to every reader, a change only to one who may make it. */
export interface ModelRouteActions {
  readonly playground: string | null;
  readonly routing: boolean;
  readonly rename: boolean;
  readonly editGroup: boolean;
}

export function modelRouteActions(publicModelId: string, route: ModelInventoryRoute, readOnly: boolean): ModelRouteActions {
  const playground = (route.customModel !== undefined && route.customModel.status !== 'served') || route.customRoute?.available === false
    ? null : playgroundModelHref(publicModelId, route.clientDialectId);
  if (readOnly) return { playground, routing: false, rename: false, editGroup: false };
  return {
    playground,
    routing: route.address !== undefined,
    rename: route.address?.sourceGroupId != null,
    editGroup: route.modelGroup?.origin === 'operator',
  };
}
