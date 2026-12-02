// The fields every spend-alert channel has, whatever its kind: its name,
// whether it is enabled, and the filter that picks the alerts it is sent.
// Read from a request here, refusing a bad one by the field it names and
// never repeating its value, and held to the workspaces the gateway has.

import { invalid, isRecord, onlyFields, type AccessApiError } from '../contract/index.js';
import type { FoundationAccessTx } from '../service.js';
import type { WorkspacesSnapshot } from '../workspaces/index.js';
import {
  ALERT_CHANNEL_NAME_MAX,
  LimitsEntityError,
  isAlertChannelName,
  parseAlertChannelFilter,
  type AlertChannel,
  type AlertChannelFilter,
} from '../../limits/entities.js';

/** What a channel created without a filter is sent: every alert. */
export const DEFAULT_FILTER: AlertChannelFilter = { minThreshold: 1, workspaceIds: null, perKeyDefaults: false };

/** The fields every kind of channel has. */
export interface AlertChannelCommon {
  readonly name: string;
  readonly enabled: boolean;
  readonly filter: AlertChannelFilter;
}

export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function parseName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : raw;
  if (!isAlertChannelName(name)) throw invalid('name', `name is 1 to ${ALERT_CHANNEL_NAME_MAX} characters of visible text`);
  return name;
}

export function parseEnabled(raw: unknown): boolean {
  if (typeof raw !== 'boolean') throw invalid('enabled', 'enabled is true or false');
  return raw;
}

/** Fields left out keep `base`'s values. */
export function parseFilter(raw: unknown, base: AlertChannelFilter): AlertChannelFilter {
  if (raw === undefined) return base;
  if (!isRecord(raw)) throw invalid('filter', 'filter is an object of minThreshold, workspaceIds and perKeyDefaults');
  onlyFields(raw, ['minThreshold', 'workspaceIds', 'perKeyDefaults'], 'filter');
  try {
    return parseAlertChannelFilter({ ...base, ...raw });
  } catch (error) {
    if (error instanceof LimitsEntityError) throw invalid(error.param, error.message);
    throw error;
  }
}

/** The first workspace a filter names that is not on this gateway, as its refusal; undefined when every one is. */
export function filterWorkspacesProblem(snapshot: WorkspacesSnapshot, filter: AlertChannelFilter): AccessApiError | undefined {
  const workspaces = snapshot.workspaces.workspaces;
  const index = filter.workspaceIds?.findIndex((id) => !workspaces.has(id)) ?? -1;
  return index === -1 ? undefined : invalid(`filter.workspaceIds[${index}]`, `filter.workspaceIds[${index}] is not a workspace on this gateway`);
}

/** Each workspace a filter names must exist; one archived later just matches nothing. */
export function assertFilterWorkspaces(tx: FoundationAccessTx, filter: AlertChannelFilter): void {
  const problem = filterWorkspacesProblem(tx.snapshot(), filter);
  if (problem !== undefined) throw problem;
}

/** The common fields `next` changes on `current`, as an event names them. */
export function changedCommonFields(current: AlertChannel, next: AlertChannelCommon): string[] {
  return [
    ...(next.name === current.name ? [] : ['alertChannelName']),
    ...(next.enabled === current.enabled ? [] : ['alertChannelEnabled']),
    ...(sameJson(next.filter, current.filter) ? [] : ['alertFilter']),
  ];
}
