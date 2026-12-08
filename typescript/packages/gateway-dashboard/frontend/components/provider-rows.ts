// The Providers page's rows: the administrator's one table of credential
// bindings, each with the providers it feeds and, beside each provider, its
// workspace access; and the providers a reader of one workspace sees, which
// name no credential.

import * as client from '../../src/client.js';
import { scopedHref } from '../../src/user-management/shared.js';
import type { ProviderAvailabilityView } from '../../src/user-management/workspaces.js';

/** Connected first, then by name: the providers a reader can use before those they cannot. */
function byConnectedThenName<T>(rows: readonly T[], connected: (row: T) => boolean, name: (row: T) => string): readonly T[] {
  return [...rows].sort((left, right) => Number(connected(right)) - Number(connected(left)) || name(left).localeCompare(name(right)));
}

/** One provider a row of the administrator's table feeds. */
export interface ProviderTableEntry {
  readonly id: string;
  readonly name: string;
  /**
   * Whether this row shows its workspace access and Manage access: only the
   * first row naming it does, so two bindings feeding one provider offer it
   * once. A provider no key connects yet offers it too, so it can be limited
   * to some workspaces before its key goes in.
   */
  readonly access: boolean;
}

/** One row of the administrator's Providers table. */
export interface ProviderTableRow {
  /** Unique among the rows: the binding's name, or the provider's id for a row with no binding. */
  readonly key: string;
  /**
   * Null for a provider no binding names: one turned off in some workspace
   * that none names any more, whose row is how it is turned back on, or
   * Custom endpoints, whose custom models name their own credentials.
   */
  readonly binding: client.KeyView | null;
  /** The providers it feeds by name, `Unmapped` for a key no provider claims. */
  readonly name: string;
  readonly configured: boolean;
  readonly providers: readonly ProviderTableEntry[];
}

/**
 * Every credential binding, and every provider no binding names that is
 * turned off in some workspace (`restricted`) or that the selected
 * workspace's availability names (`unbound`, such as Custom endpoints), in
 * the order the Providers page lists them: configured first, a key no
 * provider claims after those one does, then by the providers they feed and
 * by name. `displayName` names a provider that only a restriction names,
 * when the gateway says what it is called.
 */
export function providerTableRows(
  keys: readonly client.KeyView[],
  restricted: readonly string[],
  displayName: (providerId: string) => string | undefined = () => undefined,
  unbound: readonly ProviderAvailabilityView[] = [],
): readonly ProviderTableRow[] {
  const named = new Set(keys.flatMap((key) => key.providers));
  const reported = new Map(unbound.filter((provider) => !named.has(provider.id)).map((provider) => [provider.id, provider]));
  // An unset companion, Bedrock API key or setting is set through its provider's key form, not a row of its own.
  const listed = keys.filter((binding) => binding.fieldOnly !== true || binding.source !== 'unset');
  const unsorted = [
    ...listed.map((binding) => ({
      key: binding.name,
      binding,
      name: client.credentialProviderNames(binding) ?? 'Unmapped',
      configured: client.credentialStatus(binding).configured,
      providers: binding.providerInfo.map((provider) => ({ id: provider.id, name: provider.displayName })),
    })),
    ...[...new Set([...restricted, ...reported.keys()])].filter((id) => !named.has(id)).map((id) => {
      const name = displayName(id) ?? id;
      // Not configured, or turned off where it is read: its credentials are not the table's to say.
      return { key: `provider:${id}`, binding: null, name, configured: reported.get(id)?.status === 'connected', providers: [{ id, name }] };
    }),
  ];
  const unclaimed = (row: (typeof unsorted)[number]) => Number(row.providers.length === 0);
  const sorted = unsorted.sort((left, right) =>
    Number(right.configured) - Number(left.configured)
    || unclaimed(left) - unclaimed(right)
    || left.name.localeCompare(right.name)
    || (left.binding?.name ?? '').localeCompare(right.binding?.name ?? ''));
  const shown = new Set<string>();
  return sorted.map((row) => ({
    ...row,
    providers: row.providers.map((provider) => {
      const first = !shown.has(provider.id);
      shown.add(provider.id);
      return { ...provider, access: first };
    }),
  }));
}

/** One provider as a reader of a workspace sees it: whether its keys can reach it, and the models it serves there. */
export interface ProviderOverviewRow {
  readonly id: string;
  readonly name: string;
  readonly status: { readonly text: string; readonly tone: 'ok' | 'muted' | 'warn' };
  /** The models it serves, callable in the workspace or not: what its link lists. */
  readonly models: number;
  /** How many of them the workspace's keys can call through it now. */
  readonly callable: number;
  /** The Models page in the workspace, filtered to it; null when it serves none of the workspace's models. */
  readonly modelsHref: string | null;
}

/** One provider of a workspace's availability: connected, not configured, or turned off there, with how many of its models name it. */
export function providerOverviewRow(provider: ProviderAvailabilityView, place: string, workspaceId: string): ProviderOverviewRow {
  return {
    id: provider.id,
    name: provider.displayName,
    status: provider.status === 'connected' ? { text: 'Connected', tone: 'ok' }
      : provider.status === 'off' ? { text: `Turned off in ${place}`, tone: 'warn' }
        : { text: 'Not configured', tone: 'muted' },
    models: provider.models,
    callable: provider.callableModels,
    modelsHref: provider.models === 0 ? null : scopedHref(`/models/?${new URLSearchParams({ provider: provider.id }).toString()}`, workspaceId),
  };
}

/**
 * Whether a provider that is not ready reads "Not used" in a workspace: its
 * credential carries a notice, of either tone, that says what to do, so the row
 * does not also say to add a key.
 */
export function notUsed(status: ProviderOverviewRow['status'] | undefined, binding: client.KeyView | null): boolean {
  return status?.tone === 'muted' && binding !== null && client.credentialNotice(binding) !== null;
}

/**
 * A workspace's providers (`GET /workspaces/:id/availability`) as its
 * readers see them, connected first, then by name.
 */
export function providerOverviewRows(providers: readonly ProviderAvailabilityView[], place: string, workspaceId: string): readonly ProviderOverviewRow[] {
  return byConnectedThenName(providers.map((provider) => providerOverviewRow(provider, place, workspaceId)), (row) => row.status.tone === 'ok', (row) => row.name);
}
