// The providers that serve a model, as the Models page lists them, and how
// each of its API formats picks among them: in the catalogue's default order
// (providers nearing retirement last, then price, first-party and A–Z), or in an operator's
// order. Every fact comes from the gateway's inventory or the selected
// workspace's availability; nothing is inferred from an id.

import * as client from '../../src/client.js';
import type { ModelInventoryRow } from './models-inventory.js';

/** Whether a provider can serve where the page shows: it has a key, has none yet, or a workspace turned it off. */
export type ModelProviderStatus = 'connected' | 'not_configured' | 'off';

export interface ModelProviderEntry {
  readonly id: string;
  readonly name: string;
  readonly status: ModelProviderStatus;
  /** The provider's own ids for this model, one per deployment. */
  readonly upstreamModelIds: readonly string[];
  /** Its price: what the selected workspace pays where it says, else the catalogue's, where it has one. */
  readonly price?: client.CompiledDeploymentPrice;
  /** The selected workspace calls it for free. */
  readonly free?: boolean;
}

export interface ModelProviderContext {
  readonly deployments: readonly client.CompiledDeploymentView[];
  /** A provider's status where the page shows it, when the selected workspace's availability says. */
  readonly statusOf?: ((providerId: string) => ModelProviderStatus | undefined) | undefined;
  /** A provider's name, when the selected workspace's availability says. */
  readonly nameOf?: ((providerId: string) => string | undefined) | undefined;
  /** What the selected workspace pays for a model on a provider, when its availability says. */
  readonly priceOf?: ((providerId: string) => { readonly price?: client.CompiledDeploymentPrice; readonly free: boolean } | undefined) | undefined;
}

const STATUS_RANK: Readonly<Record<ModelProviderStatus, number>> = { connected: 0, off: 1, not_configured: 2 };

/** The reviewed Groups a model's routes are served by. */
export function modelGroups(row: ModelInventoryRow): readonly client.CompiledGroupView[] {
  const groups = new Map<string, client.CompiledGroupView>();
  for (const route of row.routes) if (route.kind === 'group' && route.group !== undefined) groups.set(route.group.groupId, route.group);
  return [...groups.values()];
}

/**
 * The providers that serve a model on any of its APIs: connected first, then
 * turned off, then those with no key yet, each by name. A router, a custom
 * endpoint and an unconfigured id have none of their own.
 */
export function modelProviders(row: ModelInventoryRow, context: ModelProviderContext): readonly ModelProviderEntry[] {
  const customRoutes = row.routes.flatMap((route) => route.customRoute ?? []);
  if (customRoutes.length > 0) {
    const members = new Map(row.customProviders?.map((member) => [member.provider, member]));
    const ids = new Set(customRoutes.flatMap((route) => route.providerOrder));
    return [...ids].map((id): ModelProviderEntry => {
      const member = members.get(id);
      const ready = customRoutes.some((route) => route.readyProviderIds?.includes(id)) || member?.status === 'served';
      const paid = context.priceOf?.(id);
      const price = paid?.price ?? (member?.price !== undefined && 'input' in member.price ? member.price : undefined);
      const deployment = context.deployments.find((entry) => entry.providerId === id && member?.upstreamModelId === entry.upstreamModelId);
      return { id, name: context.nameOf?.(id) ?? deployment?.providerName ?? id,
        status: context.statusOf?.(id) ?? (ready ? 'connected' : 'not_configured'), upstreamModelIds: member === undefined ? [] : [member.upstreamModelId],
        ...(price === undefined ? {} : { price }), ...(paid?.free === true || (member?.price !== undefined && 'free' in member.price) ? { free: true } : {}) };
    }).sort((left, right) => STATUS_RANK[left.status] - STATUS_RANK[right.status] || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  }
  const groups = modelGroups(row);
  if (groups.length === 0 || groups.length !== row.routes.length) return [];
  const ids = [...new Set(groups.flatMap((group) => group.providerIds ?? []))];
  const ready = new Set(groups.flatMap((group) => group.readyProviderIds ?? []));
  const groupIds = new Set(groups.map((group) => group.groupId));
  const deployments = context.deployments.filter((deployment) => deployment.groupIds.some((id) => groupIds.has(id)));
  return ids.map((id): ModelProviderEntry => {
    const own = deployments.filter((deployment) => deployment.providerId === id);
    const paid = context.priceOf?.(id);
    const priced = paid?.price ?? own.find((deployment) => deployment.price !== undefined)?.price;
    return {
      id,
      name: context.nameOf?.(id) ?? own.find((deployment) => deployment.providerName !== undefined)?.providerName ?? id,
      status: context.statusOf?.(id) ?? (ready.has(id) ? 'connected' : 'not_configured'),
      upstreamModelIds: [...new Set(own.map((deployment) => deployment.upstreamModelId))],
      ...(priced === undefined ? {} : { price: priced }),
      ...(paid?.free === true ? { free: true } : {}),
    };
  }).sort((left, right) => STATUS_RANK[left.status] - STATUS_RANK[right.status] || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
}

/** Who set the order an API format of a model tries its providers in. */
export type ProviderOrderSetBy = 'catalogue' | 'operator';

/** One provider of an API format's order, with the catalogue list price the default order sorts by. */
export interface ProviderOrderEntry {
  readonly id: string;
  readonly name: string;
  readonly status: ModelProviderStatus;
  /** Its catalogue list price on this Group, never what a workspace pays: an override does not reorder providers. */
  readonly price?: client.CompiledDeploymentPrice;
}

/** The provider order of one API format of a model: a reviewed Group of more than one provider, tried in order. */
export interface ProviderOrderGroup {
  /** The reviewed Group whose saved edit sets this order. */
  readonly sourceGroupId: string;
  readonly clientDialectId: string;
  /** Custom models sort on their declared rates. */
  readonly declaredPrices?: true;
  readonly setBy: ProviderOrderSetBy;
  /** The providers in the order a request tries them. */
  readonly providers: readonly ProviderOrderEntry[];
  /** The catalogue's default order of these providers; absent where an operator's order is set and the gateway does not say it. */
  readonly defaultOrder?: readonly string[];
}

/**
 * How a model picks a provider: in order, one order per API format whose
 * Group has more than one provider; one provider per API format when no
 * Group has more than one; or by another catalogue strategy.
 */
export interface ModelProviderRouting {
  readonly strategy: 'ordered' | 'single' | 'other';
  readonly custom?: true;
  /** Each API format's provider order, in the order the model's routes list them; empty unless some Group is In order. */
  readonly orders: readonly ProviderOrderGroup[];
}

const ORDERED = 'routing.ordered.v1';

/** The default order's rule, as the details and the editor label it. */
export const DEFAULT_ORDER_LABEL = 'Default: cheapest, then first-party, then A–Z. Providers retiring within 14 days go last.';
/** An order an operator set, as the details and the editor label it. */
export const OPERATOR_ORDER_LABEL = 'Custom · set by an operator';
/** What happens on a follow-up turn of a conversation, which no order changes. */
export const FOLLOW_UP_NOTE = 'A follow-up turn retries the same provider before moving to the next.';
export const CUSTOM_FOLLOW_UP_NOTE = 'A continuation stays with the provider and credential that served the prior turn.';
/** The caller's order header, which wins over the order set here. */
export const CALLER_ORDER_NOTE = 'A request\'s x-tokedex-provider-order header puts its providers first and wins over this order.';

/** A Group a model is served by, and the reviewed Group whose saved edits set its routing. */
interface SourcedGroup {
  readonly group: client.CompiledGroupView;
  readonly sourceGroupId: string;
}

/**
 * The reviewed Groups whose saved edits set a model's routing, in the order
 * its routes list them. An address pointed at another Group keeps the id of
 * the Group that held it, while its members and the order saved for them are
 * the served Group's, so an order is saved under the served Group's id.
 */
function modelSourceGroups(row: ModelInventoryRow): readonly SourcedGroup[] {
  const sourced = new Map<string, SourcedGroup>();
  for (const route of row.routes) {
    if (route.kind !== 'group' || route.group === undefined) continue;
    const sourceGroupId = route.source?.groupId ?? route.group.groupId;
    if (!sourced.has(sourceGroupId)) sourced.set(sourceGroupId, { group: route.group, sourceGroupId });
  }
  return [...sourced.values()];
}

/**
 * A model's provider routing, read from its Groups. A Group of one provider
 * has nowhere else to send a request, so only the Groups of more than one
 * count: In order when there is one and every one of them walks its members
 * in order. Each such Group's order is its members' providers in member
 * order, each named and priced by its own deployments on that Group.
 */
export function modelProviderRouting(row: ModelInventoryRow, context: ModelProviderContext): ModelProviderRouting {
  const customRoutes = row.routes.flatMap((route) => route.customRoute ?? []);
  if (customRoutes.length > 0) {
    const members = new Map(modelProviders(row, context).map((provider) => [provider.id, provider]));
    const orders = customRoutes.flatMap((route): ProviderOrderGroup[] => {
      if (route.providerOrder.length < 2) return [];
      const providers = route.providerOrder.map((id): ProviderOrderEntry => {
        const provider = members.get(id)!;
        const status = context.statusOf?.(id) ?? (route.readyProviderIds === undefined ? provider.status : route.readyProviderIds.includes(id) ? 'connected' : 'not_configured');
        const price = provider.free ? { input: '0', output: '0' } : provider.price;
        return { id, name: provider.name, status, ...(price === undefined ? {} : { price }) };
      });
      return [{ sourceGroupId: route.groupId, clientDialectId: route.clientDialectId, declaredPrices: true,
        setBy: route.routingSetBy ?? 'catalogue', providers, defaultOrder: route.defaultProviderOrder }];
    });
    return { strategy: orders.length === 0 ? 'single' : 'ordered', orders, custom: true };
  }
  const byId = new Map(context.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const sourced = modelSourceGroups(row);
  const members = (group: client.CompiledGroupView) => (group.deploymentIds ?? []).flatMap((id) => byId.get(id) ?? []);
  const providersOf = (group: client.CompiledGroupView): readonly string[] => {
    const resolved = [...new Set(members(group).map((deployment) => deployment.providerId))];
    // A gateway that names no deployments still says how many providers a Group has.
    return resolved.length > 0 ? resolved : group.providerIds ?? [];
  };
  const routed = sourced.filter(({ group }) => providersOf(group).length > 1);
  if (sourced.length > 0 && routed.length === 0) return { strategy: 'single', orders: [] };
  const orders = routed.flatMap(({ group, sourceGroupId }): ProviderOrderGroup[] => {
    const own = members(group);
    const ids = [...new Set(own.map((deployment) => deployment.providerId))];
    if (group.routingStrategyId !== ORDERED || ids.length < 2) return [];
    const ready = new Set(group.readyProviderIds ?? []);
    const providers = ids.map((id): ProviderOrderEntry => {
      const deployments = own.filter((deployment) => deployment.providerId === id);
      const price = deployments.find((deployment) => deployment.price !== undefined)?.price;
      return {
        id,
        name: context.nameOf?.(id) ?? deployments.find((deployment) => deployment.providerName !== undefined)?.providerName ?? id,
        status: context.statusOf?.(id) ?? (ready.has(id) ? 'connected' : 'not_configured'),
        ...(price === undefined ? {} : { price }),
      };
    });
    const setBy = group.routingSetBy === 'operator' ? 'operator' : 'catalogue';
    // Without an operator's order the Group's member order is the catalogue's default.
    const defaultOrder = setBy === 'catalogue' ? ids : group.defaultProviderOrder;
    return [{ sourceGroupId, clientDialectId: group.clientDialectId, setBy, providers, ...(defaultOrder === undefined ? {} : { defaultOrder }) }];
  });
  const strategy = routed.length > 0 && routed.every(({ group }) => group.routingStrategyId === ORDERED) ? 'ordered' : 'other';
  return { strategy, orders };
}

const and = (names: readonly string[]): string => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`);
const or = (names: readonly string[]): string => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} or ${names.at(-1)!}`);

/** The words a model's details use for its provider routing, with a note on what it means for a conversation. */
export function providerRoutingText(providers: readonly ModelProviderEntry[], routing: ModelProviderRouting, place: string | null): { readonly text: string; readonly note: string | null } {
  const connected = providers.filter((provider) => provider.status === 'connected');
  const off = providers.filter((provider) => provider.status === 'off');
  if (providers.length === 1 && connected.length === 1) return { text: `One provider: every request goes to ${connected[0]!.name}.`, note: null };
  if (connected.length === 0 && off.length > 0) return {
    text: `${and(off.map((provider) => provider.name))} ${off.length === 1 ? 'is' : 'are'} turned off${place === null ? '' : ` in ${place}`}, so keys${place === null ? '' : ` in ${place}`} cannot reach this model.`, note: null,
  };
  if (connected.length === 0) return { text: `No provider for this model has a key on this gateway yet. Add a key for ${or(providers.map((provider) => provider.name))} on Providers.`, note: null };
  const followUps = `${routing.custom ? CUSTOM_FOLLOW_UP_NOTE : FOLLOW_UP_NOTE} ${CALLER_ORDER_NOTE}`;
  if (connected.length === 1) return { text: `Only ${connected[0]!.name} is connected, so every request goes there.`, note: routing.orders.length > 0 ? followUps : null };
  if (routing.orders.length > 0) {
    if (routing.custom) return { text: 'Fresh requests try providers in this order for their API. A retryable failure can move to another provider while attempts remain.', note: followUps };
    const skipped = routing.orders.some((order) => order.providers.some((provider) => provider.status !== 'connected'));
    const each = routing.orders.length > 1 ? ' for its API format' : '';
    return { text: `A request goes to the first provider in the order below${each}. The next provider takes it when one fails${skipped ? ', and a provider that cannot serve here is skipped' : ''}.`, note: followUps };
  }
  // No Group has two providers: each API format goes to its own.
  if (routing.strategy === 'single') return { text: 'Each API format of this model goes to a single provider, so no other provider takes a request when it fails.', note: null };
  return { text: `The catalogue's routing picks among ${and(connected.map((provider) => provider.name))}.`, note: FOLLOW_UP_NOTE };
}

/** Whether two provider orders list the same providers in the same order. */
export const sameProviderOrder = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index]);

/** Whether an order is the API format's default: none set, or one listing the default order exactly. */
export const isDefaultProviderOrder = (group: ProviderOrderGroup, order: readonly string[] | null): boolean =>
  order === null || (group.defaultOrder !== undefined && sameProviderOrder(order, group.defaultOrder));

/** Whether saving an order would change what the API format's Group holds. */
export function providerOrderChanged(group: ProviderOrderGroup, order: readonly string[] | null): boolean {
  if (isDefaultProviderOrder(group, order)) return group.setBy === 'operator';
  return group.setBy === 'catalogue' || !sameProviderOrder(order!, group.providers.map((provider) => provider.id));
}

/**
 * The source edit that sets one API format's provider order. An order equal
 * to the default saves as no order, so the API format stays on the default
 * and follows the catalogue when its prices or providers change.
 */
export function providerOrderEdit(group: ProviderOrderGroup, order: readonly string[] | null): client.RequestSpec {
  return client.editCompiledSourceRequest(group.sourceGroupId, { routing: isDefaultProviderOrder(group, order) ? null : { providerOrder: order! } });
}

/** An order with the provider at `from` moved to `to`, the others keeping their order; unchanged when the two are the same or either is out of range. */
export function moveProvider(order: readonly string[], from: number, to: number): readonly string[] {
  if (from === to || from < 0 || to < 0 || from >= order.length || to >= order.length) return order;
  const next = [...order];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** One API format's order to save: an order, or null for the default. */
export interface ProviderOrderChange {
  readonly group: ProviderOrderGroup;
  readonly order: readonly string[] | null;
}

/** What one save of a model's provider routing sends: the orders it sets, and the orders the editor does not list that it clears. */
export interface ProviderOrderSave {
  readonly changes?: readonly ProviderOrderChange[] | undefined;
  readonly resets?: readonly DormantProviderOrder[] | undefined;
}

/**
 * Saves provider orders, one source edit per API format in turn, as a
 * model's details and its editor both do: each order set, then each order
 * the editor does not list cleared. A failure stops the rest; when some were
 * already saved, `onPartial` runs before the failure is passed on, so the
 * page can read what was saved.
 */
export async function saveProviderOrders({ changes = [], resets = [] }: ProviderOrderSave, send: (spec: client.RequestSpec) => Promise<unknown>, onPartial: () => void): Promise<void> {
  const edits = [...changes.map(({ group, order }) => providerOrderEdit(group, order)), ...resets.map(providerOrderReset)];
  let sent = 0;
  try {
    for (const edit of edits) {
      await send(edit);
      sent++;
    }
  } catch (error) {
    if (sent > 0) onPartial();
    throw error;
  }
}

/**
 * An order dragged in a model's details: the saved order it was dragged
 * from, the order it set, and whether it has been saved since. It lapses
 * once the API format's saved order is no longer the one it was dragged from.
 */
export interface ProviderOrderDraft {
  readonly base: readonly string[];
  readonly order: readonly string[];
  readonly saved: boolean;
}

const savedOrder = (group: ProviderOrderGroup): readonly string[] => group.providers.map((provider) => provider.id);

/** The order an API format's list shows: its draft while the saved order is still the one it was dragged from, else the saved order. */
export function shownProviderOrder(group: ProviderOrderGroup, draft: ProviderOrderDraft | undefined): readonly string[] {
  const saved = savedOrder(group);
  return draft !== undefined && sameProviderOrder(draft.base, saved) ? draft.order : saved;
}

/** The drafts still dragged from their API format's saved order; the same object when none has lapsed. */
export function liveProviderOrderDrafts(orders: readonly ProviderOrderGroup[], drafts: Readonly<Record<string, ProviderOrderDraft>>): Readonly<Record<string, ProviderOrderDraft>> {
  const live = Object.entries(drafts).filter(([sourceGroupId, draft]) => {
    const group = orders.find((candidate) => candidate.sourceGroupId === sourceGroupId);
    return group !== undefined && sameProviderOrder(draft.base, savedOrder(group));
  });
  return live.length === Object.keys(drafts).length ? drafts : Object.fromEntries(live);
}

/** The dragged orders not yet saved that differ from what their API formats show as saved: what Save sends, one edit each, and Cancel discards. */
export function unsavedProviderOrders(orders: readonly ProviderOrderGroup[], drafts: Readonly<Record<string, ProviderOrderDraft>>): readonly ProviderOrderChange[] {
  return orders.flatMap((group): ProviderOrderChange[] => {
    const draft = Object.hasOwn(drafts, group.sourceGroupId) ? drafts[group.sourceGroupId] : undefined;
    if (draft === undefined || draft.saved) return [];
    const order = shownProviderOrder(group, draft);
    return sameProviderOrder(order, savedOrder(group)) ? [] : [{ group, order }];
  });
}

const savesRouting = (sourceEdits: Readonly<Record<string, client.CompiledSourceEdit>>, groupId: string): boolean =>
  Object.hasOwn(sourceEdits, groupId) && sourceEdits[groupId]!.routing !== undefined;

/**
 * A provider order this gateway keeps saved for an API format of a model that
 * the editor does not list: its Group has since gone down to one provider.
 * It sets nothing while the Group has one, but would apply again if the
 * Group regained a second.
 */
export interface DormantProviderOrder {
  /** The reviewed Group the order is saved on. */
  readonly sourceGroupId: string;
  readonly clientDialectId: string;
}

/**
 * The provider orders saved for a model that its editor does not list, in the
 * order its routes list them: each saved routing edit on a Group with no
 * order in `routing`.
 */
export function dormantProviderOrders(row: ModelInventoryRow, routing: ModelProviderRouting, sourceEdits: Readonly<Record<string, client.CompiledSourceEdit>>): readonly DormantProviderOrder[] {
  const edited = new Set(routing.orders.map((order) => order.sourceGroupId));
  return [
    ...modelSourceGroups(row).map(({ group, sourceGroupId }) => ({ sourceGroupId, clientDialectId: group.clientDialectId })),
    ...row.routes.flatMap(({ customRoute }) => customRoute === undefined ? [] : [{ sourceGroupId: customRoute.groupId, clientDialectId: customRoute.clientDialectId }]),
  ].filter(({ sourceGroupId }) => !edited.has(sourceGroupId) && savesRouting(sourceEdits, sourceGroupId));
}

/** The source edit that clears a provider order the editor does not list, so the API format keeps the default order. */
export function providerOrderReset(order: DormantProviderOrder): client.RequestSpec {
  return client.editCompiledSourceRequest(order.sourceGroupId, { routing: null });
}
