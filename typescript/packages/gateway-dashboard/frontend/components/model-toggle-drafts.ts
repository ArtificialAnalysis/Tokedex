import * as client from '../../src/client.js';
import type { ManagementInventory } from './management-inventory.js';

export type ModelToggleKind = client.CompiledToggleChange['kind'];
export type ModelToggleField = 'enabled' | 'listed';

export interface ModelToggleTarget {
  readonly kind: ModelToggleKind;
  readonly id: string;
  readonly enabled: boolean;
  readonly listed: boolean;
  /** Reviewed rows list when enabled; operator rows keep the body's preference. */
  readonly listedOnEnable: boolean;
}

export interface ModelToggleDraft {
  readonly target: ModelToggleTarget;
  readonly enabled: boolean;
  readonly listed: boolean;
  /** Keep an explicit listing choice while Enabled is temporarily unchecked. */
  readonly listedOverride?: boolean;
}

export type ModelToggleDrafts = ReadonlyMap<string, ModelToggleDraft>;

export function modelToggleKey(kind: ModelToggleKind, id: string): string {
  return `${kind}:${id}`;
}

/** Snapshot the saved flags and the existing enable/list dependency for every checkbox row. */
export function modelToggleTargets(inventory: ManagementInventory): ReadonlyMap<string, ModelToggleTarget> {
  const view = inventory.addresses;
  const groups = view === null ? inventory.groups : client.effectiveCompiledSources(view);
  const targets: ModelToggleTarget[] = groups.map((group) => ({
    kind: 'group', id: group.groupId, enabled: group.enabled, listed: group.listed, listedOnEnable: true,
  }));
  for (const group of view?.modelGroups ?? []) {
    targets.push({
      kind: 'modelGroup', id: group.modelGroupId, enabled: group.enabled, listed: group.listed,
      listedOnEnable: view?.modelGroupBodies[group.modelGroupId]?.listed ?? true,
    });
  }
  return new Map(targets.map((target) => [modelToggleKey(target.kind, target.id), target]));
}

/** Undoing back to the saved pair removes the draft, including temporary dependent changes. */
export function stageModelToggle(
  drafts: ModelToggleDrafts,
  target: ModelToggleTarget,
  field: ModelToggleField,
  value: boolean,
): ModelToggleDrafts {
  const key = modelToggleKey(target.kind, target.id);
  const previous = drafts.get(key);
  const enabled = field === 'enabled' ? value : previous?.enabled ?? target.enabled;
  if (field === 'listed' && !enabled) return drafts;
  const defaultListed = enabled !== target.enabled ? target.listedOnEnable : target.listed;
  const listedOverride = field === 'listed' ? value === defaultListed ? undefined : value : previous?.listedOverride;
  const listed = enabled && (listedOverride ?? defaultListed);
  const next = new Map(drafts);
  if (enabled === target.enabled && listed === target.listed) next.delete(key);
  else next.set(key, { target, enabled, listed, ...(listedOverride === undefined ? {} : { listedOverride }) });
  return next;
}

/** Send only changed settings, with an explicit Listed override when enabling needs it. */
export function modelToggleChanges(drafts: ModelToggleDrafts): readonly client.CompiledToggleChange[] {
  return [...drafts.values()].map(({ target, enabled, listed }) => {
    const enabledChanged = enabled !== target.enabled;
    const listedByDefault = enabledChanged ? enabled && target.listedOnEnable : target.listed;
    return {
      kind: target.kind,
      id: target.id,
      ...(enabledChanged ? { enabled } : {}),
      ...(listed !== listedByDefault ? { listed } : {}),
      expected: { enabled: target.enabled, listed: target.listed },
    };
  });
}

/** Name the affected public IDs and API formats without predicting runtime health. */
export function modelToggleSummary(
  drafts: ModelToggleDrafts,
  inventory: Pick<ManagementInventory, 'addresses' | 'groups' | 'modelGroupInventory'>,
): readonly string[] {
  const view = inventory.addresses;
  const setting = (name: string, before: boolean, after: boolean) => `${name}: ${before ? 'on' : 'off'} → ${after ? 'on' : 'off'}`;
  const unique = (values: readonly string[]) => [...new Set(values)];
  return [...drafts.values()].map(({ target, enabled, listed }) => {
    const changes = [
      ...(target.enabled === enabled ? [] : [setting('Accept requests', target.enabled, enabled)]),
      ...(target.listed === listed ? [] : [setting('Show in model list', target.listed, listed)]),
    ].join('; ');
    if (target.kind === 'modelGroup') {
      const group = view?.modelGroups.find((entry) => entry.modelGroupId === target.id);
      const addresses = unique((group?.addresses ?? []).map((entry) => `${entry.address} (${entry.clientDialectId})`));
      return `Router ${target.id} — ${changes}. ${addresses.length ? `Model IDs: ${addresses.join(', ')}.` : 'No public model ID is connected.'}`;
    }
    const source = view?.sources.find((entry) => entry.groupId === target.id)
      ?? inventory.groups.find((entry) => entry.groupId === target.id);
    const identity = source === undefined ? target.id : `${source.publicModelId} (${source.clientDialectId})`;
    const addresses = unique(view === null
      ? inventory.groups.filter((entry) => entry.groupId === target.id && entry.addressable).map((entry) => entry.publicModelId)
      : view.addresses.filter((entry) => entry.sourceGroupId === target.id).map((entry) => entry.address));
    const usedBy = unique([
      ...(view?.serving.memberOnly.find((entry) => entry.groupId === target.id)?.usedBy ?? []),
      ...Object.entries(view?.modelGroupBodies ?? {})
        .filter(([, body]) => body.members.some((member) => !client.isCustomModelGroupMember(member) && Object.values(member.sourceGroupIds).includes(target.id)))
        .map(([id]) => id),
      ...inventory.modelGroupInventory.filter((group) => group.clientDialects.some((dialect) =>
        dialect.candidates.some((candidate) => candidate.groupId === target.id)))
        .map((group) => group.publicModelId),
    ]);
    return `${identity} — ${changes}. ${addresses.length ? `Model IDs: ${addresses.join(', ')}.` : 'No direct public model ID.'}${usedBy.length ? ` Used by routing: ${usedBy.join(', ')}.` : ''}`;
  });
}
