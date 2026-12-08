// SCIM Groups: what a provider's groups are and who is in them, and what that
// gives each person. A group's members are kept on its users
// (`ScimUserRecord.groupIds`), each checked to be a live user of the same
// provider inside the transaction, so a push naming another provider's user, or
// one already deleted, is refused whole.
//
// With `scim.groups` configured, a person a record binds takes this provider's
// roles from their pushed groups, matched by the configured key (names or ids)
// against `orgRoles` and the workspaces' bindings, as a token's groups are at
// sign-in. They are applied in the commit that changes them: a membership, a
// group's name or existence, and a binding (`syncProvisionedPeople`). A
// binding's `budget` is each member's default budget in that workspace: the
// most generous of their groups' applies, and a budget an administrator set
// for them there wins.

import type { StoredEntity } from '@tokedex/ports';
import { isEntityId, newEntityId, type EntityId, type UserId } from '../contract/index.js';
import type { FoundationAccessTx } from '../service.js';
import { allowedIntents, grantAssignments, withdrawAssignments } from '../identity/oidc/role-sync.js';
import { mapIdentityClaims, type BindingWorkspaces } from '../workspaces/identity.js';
import type { WorkspacesState } from '../workspaces/state.js';
import { SUPER_ROLE } from '../workspaces/roles.js';
import { defaultAlertRecipients, type BudgetDefinition, type BudgetWindow } from '../contract/budgets.js';
import { applyGroupPatch, badRequest, ScimError, SCHEMA_GROUP, type ScimGroupInput, type ScimPatchOperation } from './protocol.js';
import { SCIM_KINDS, SCIM_NAMESPACE, scimGroupFromEntity, type ScimGroupBudget, type ScimGroupRecord, type ScimUserRecord } from './records.js';
import { assertNoConflict, type ScimProvider } from './users.js';

/** The most groups one provider pushes. */
export const SCIM_MAX_GROUPS = 1_000;

/** The workspaces whose bindings a commit's recompute reads, as this attempt's snapshot has them. */
export function bindingWorkspaces(tx: FoundationAccessTx): BindingWorkspaces {
  return (tx.snapshot().workspaces as WorkspacesState).workspaces;
}

export function newScimGroupId(now: number): EntityId<'scg'> {
  return newEntityId('scg', now);
}

/** The values a provider's groups are bound by: their names, or their ids, as `scim.groups.key` says. */
export function groupKeys(provider: ScimProvider, groups: readonly ScimGroupRecord[]): readonly string[] {
  if (provider.scim.groups === null) return [];
  const key = provider.scim.groups.key;
  return groups.flatMap((group) => {
    const value = key === 'displayName' ? group.displayName : group.externalId;
    return value === null ? [] : [value];
  });
}

/**
 * The record whose pushed groups decide its person's roles at this provider:
 * live, bound to someone, made under the provider's current issuer, and in
 * conflict with nobody. Pushes, binding changes and sign-in all ask this, so
 * a disputed account, a person no record binds yet and an old issuer's
 * records take nothing from groups.
 */
export function governingRecord(provider: ScimProvider, record: ScimUserRecord | undefined): (ScimUserRecord & { readonly userId: UserId }) | undefined {
  if (provider.scim.groups === null || record === undefined) return undefined;
  if (record.state !== 'live' || record.userId === null || record.providerId !== provider.id || record.issuer !== provider.issuer || record.conflictUserId !== null) return undefined;
  return record as ScimUserRecord & { readonly userId: UserId };
}

/** Whether this group is one the provider, under its current issuer, pushed. */
function ownGroup(provider: ScimProvider, group: ScimGroupRecord | undefined): group is ScimGroupRecord {
  return group !== undefined && group.providerId === provider.id && group.issuer === provider.issuer;
}

function liveGroup(tx: FoundationAccessTx, provider: ScimProvider, id: string): ScimGroupRecord {
  const group = tx.scim.group(id);
  if (!ownGroup(provider, group)) throw new ScimError(404, null, 'no such group');
  return group;
}

function assertGroupFree(tx: FoundationAccessTx, provider: ScimProvider, displayName: string, externalId: string | null, exceptId: string | null): void {
  if (tx.scim.groupNameTaken(provider.id, provider.issuer, displayName, exceptId)) throw new ScimError(409, 'uniqueness', 'a group with this displayName exists');
  // Bound by id, two groups with one id would be one group to every binding.
  if (externalId !== null && tx.scim.groupsOf(provider.id, provider.issuer).some((group) => group.id !== exceptId && group.externalId === externalId)) {
    throw new ScimError(409, 'uniqueness', 'a group with this externalId exists');
  }
}

/**
 * The members a push names: each a user this provider provisioned, or the
 * whole push is refused. One it provisioned and has since removed (deleted,
 * or offboarded here) is left out rather than refusing the rest: the
 * provider may still list its old id.
 */
function memberRecords(tx: FoundationAccessTx, provider: ScimProvider, ids: Iterable<string>): readonly ScimUserRecord[] {
  return [...ids].flatMap((id) => {
    const record = isEntityId('scu', id) ? tx.scim.user(id) : undefined;
    if (record === undefined || record.providerId !== provider.id || record.issuer !== provider.issuer) {
      throw badRequest('invalidValue', `members names ${isEntityId('scu', id) ? id : 'a value'} that is not a user this provider provisioned`);
    }
    return record.state === 'live' ? [record] : [];
  });
}

/** Make `members` the group's members; returns every user whose groups changed. */
function setMembers(tx: FoundationAccessTx, groupId: EntityId<'scg'>, members: readonly ScimUserRecord[]): readonly string[] {
  const wanted = new Set(members.map((record) => record.id));
  const changed: string[] = [];
  for (const record of tx.scim.membersOf(groupId)) {
    if (wanted.has(record.id)) continue;
    tx.scim.put({ ...record, groupIds: record.groupIds.filter((id) => id !== groupId) });
    changed.push(record.id);
  }
  for (const record of members) {
    if (record.groupIds.includes(groupId)) continue;
    tx.scim.put({ ...record, groupIds: [...record.groupIds, groupId].sort() });
    changed.push(record.id);
  }
  return changed;
}

/** A group push's result, and the people it kept as the last Owner, to report once it commits. */
export interface GroupPush {
  readonly group: ScimGroupRecord;
  readonly kept: readonly UserId[];
  /** The operator warning for a rename that left bindings or `orgRoles` naming a key no pushed group has now. */
  readonly unbound?: string;
}

/** `POST /Groups`. */
export function planGroupCreate(tx: FoundationAccessTx, provider: ScimProvider, input: ScimGroupInput, id: EntityId<'scg'>, workspaces: BindingWorkspaces): GroupPush {
  if (tx.scim.groupsOf(provider.id, provider.issuer).length >= SCIM_MAX_GROUPS) throw new ScimError(409, 'tooMany', `a provider pushes at most ${SCIM_MAX_GROUPS} groups`);
  assertGroupFree(tx, provider, input.displayName, input.externalId, null);
  const group: ScimGroupRecord = { id, providerId: provider.id, issuer: provider.issuer, displayName: input.displayName, externalId: input.externalId };
  tx.scim.putGroup(group);
  return { group, kept: syncChanged(tx, provider, setMembers(tx, id, memberRecords(tx, provider, input.members ?? [])), workspaces) };
}

/**
 * `PUT /Groups/{id}`: name and members replaced; `externalId` may be set once.
 * A replacement names its members, `[]` for none: one that leaves them out is
 * refused rather than read as either keeping or removing everyone's access.
 * PATCH changes the name alone.
 */
export function planGroupReplace(tx: FoundationAccessTx, provider: ScimProvider, id: string, input: ScimGroupInput, workspaces: BindingWorkspaces): GroupPush {
  const before = liveGroup(tx, provider, id);
  if (input.members === undefined) throw badRequest('invalidValue', 'a PUT replaces the group: send members, [] for none, or PATCH to change its name alone');
  if (before.externalId !== null && input.externalId !== null && input.externalId !== before.externalId) throw badRequest('mutability', 'externalId cannot change once it is set');
  return commitGroup(tx, provider, before, { displayName: input.displayName, externalId: input.externalId ?? before.externalId, members: new Set(input.members) }, workspaces);
}

/** `PATCH /Groups/{id}`: every operation applies, or none does. */
export function planGroupPatch(tx: FoundationAccessTx, provider: ScimProvider, id: string, operations: readonly ScimPatchOperation[], workspaces: BindingWorkspaces): GroupPush {
  const before = liveGroup(tx, provider, id);
  const state = applyGroupPatch({ displayName: before.displayName, externalId: before.externalId, members: new Set(tx.scim.membersOf(before.id).map((record) => record.id)) }, operations, before.id);
  return commitGroup(tx, provider, before, state, workspaces);
}

function commitGroup(tx: FoundationAccessTx, provider: ScimProvider, before: ScimGroupRecord, state: { readonly displayName: string; readonly externalId: string | null; readonly members: ReadonlySet<string> }, workspaces: BindingWorkspaces): GroupPush {
  assertGroupFree(tx, provider, state.displayName, state.externalId, before.id);
  const after: ScimGroupRecord = { ...before, displayName: state.displayName, externalId: state.externalId };
  tx.scim.putGroup(after);
  const changed = new Set(setMembers(tx, before.id, memberRecords(tx, provider, state.members)));
  // A new name or id moves what the group is bound by, for everyone in it.
  const [from] = groupKeys(provider, [before]);
  const [to] = groupKeys(provider, [after]);
  if (from !== to) for (const record of tx.scim.membersOf(before.id)) changed.add(record.id);
  const unbound = from === undefined || from === to ? undefined : unboundWarning(provider, after, from, workspaces);
  return { group: after, kept: syncChanged(tx, provider, [...changed], workspaces), ...(unbound === undefined ? {} : { unbound }) };
}

/**
 * A group's key moved (a rename, with `key: displayName`), and bindings in
 * live workspaces or `orgRoles` still name the old one: what they gave its
 * members is gone, and nothing else would say so.
 */
function unboundWarning(provider: ScimProvider, group: ScimGroupRecord, from: string, workspaces: BindingWorkspaces): string | undefined {
  const bound = [...workspaces.values()].filter((workspace) => workspace.status !== 'archived' && workspace.idpBindings.some((binding) => binding.providerId === provider.id && binding.group === from)).length;
  const mapped = Object.values(provider.roleMapping.orgRoles).some((groups) => groups?.includes(from) === true);
  if (bound === 0 && !mapped) return undefined;
  const naming = [...(bound === 0 ? [] : [`bindings in ${bound} workspace${bound === 1 ? '' : 's'}`]), ...(mapped ? ['roleMapping.orgRoles'] : [])].join(' and ');
  return `[tokedex] ${provider.id} renamed pushed group ${group.id} from ${JSON.stringify(from)}, but ${naming} still name that, so they no longer give its members anything; rename them to match`;
}

/** `DELETE /Groups/{id}`: its members leave it, and lose what it gave them. */
export function planGroupDelete(tx: FoundationAccessTx, provider: ScimProvider, id: string, workspaces: BindingWorkspaces): GroupPush {
  const group = liveGroup(tx, provider, id);
  const changed = setMembers(tx, group.id, []);
  tx.scim.removeGroup(group.id);
  return { group, kept: syncChanged(tx, provider, changed, workspaces) };
}

/**
 * A push's recompute for the records whose groups it changed. One in conflict
 * refuses the whole push (409), as a status change to it does: its person is
 * disputed, so no group gives or takes anything there until an administrator
 * reconciles them.
 */
function syncChanged(tx: FoundationAccessTx, provider: ScimProvider, recordIds: readonly string[], workspaces: BindingWorkspaces): readonly UserId[] {
  for (const id of recordIds) {
    const record = tx.scim.user(id);
    if (record !== undefined) assertNoConflict(record, 'its groups');
  }
  return syncProvisionedPeople(tx, provider, recordIds, workspaces);
}

/** The warning for someone a provider's groups no longer make an Owner, who kept the role as its last active holder. */
export function keptOwnerWarning(provider: ScimProvider, userId: UserId): string {
  return `[tokedex] ${provider.id}'s pushed groups no longer give ${userId} the ${SUPER_ROLE} role, but they are its last active holder, so it was kept (last_admin_kept)`;
}

/** A Group resource as the provider reads it back. */
export function groupResource(group: ScimGroupRecord, members: readonly ScimUserRecord[] | null, entity: StoredEntity | undefined, location: string): Record<string, unknown> {
  return {
    schemas: [SCHEMA_GROUP],
    id: group.id,
    ...(group.externalId === null ? {} : { externalId: group.externalId }),
    displayName: group.displayName,
    ...(members === null ? {} : { members: members.map((record) => ({ value: record.id, display: record.userName })) }),
    meta: {
      resourceType: 'Group',
      location,
      ...(entity === undefined ? {} : { created: entity.createdAt, lastModified: entity.updatedAt }),
    },
  };
}

/**
 * Apply each record's groups to its person, at a provider whose groups decide
 * roles: their roles from this provider and their group default budgets.
 * Returns the people kept as the last Owner when their groups no longer give
 * it (`last_admin_kept`).
 */
export function syncProvisionedPeople(tx: FoundationAccessTx, provider: ScimProvider, recordIds: Iterable<string>, workspaces: BindingWorkspaces): readonly UserId[] {
  if (provider.scim.groups === null) return [];
  const plans = [...recordIds].flatMap((id) => {
    const record = governingRecord(provider, tx.scim.user(id));
    if (record === undefined) return [];
    const person = tx.users.user(record.userId);
    if (person === undefined || person.status === 'deprovisioned') return [];
    const values = pushedGroupKeys(provider, record, (groupId) => tx.scim.group(groupId));
    const mapped = mapIdentityClaims({ providerId: provider.id, groups: values }, provider.roleMapping.orgRoles, workspaces);
    return [{ record, values, intents: mapped.outcome === 'assign' ? allowedIntents(provider, mapped.assignments) : [] }];
  });
  // Every grant before any withdrawal: an Owner handed over in one push is counted with its new holder.
  tx.users.asProvider(provider.id, () => {
    for (const plan of plans) grantAssignments(tx, provider, plan.record.userId, plan.intents);
  });
  const kept: UserId[] = [];
  for (const plan of plans) {
    if (tx.users.asProvider(provider.id, () => withdrawAssignments(tx, provider, plan.record.userId, plan.intents))) kept.push(plan.record.userId);
    syncGroupBudgets(tx, provider, plan.record, new Set(plan.values), workspaces);
  }
  return kept;
}

/** The keys of the groups a record is in, among the groups this provider pushed under its current issuer. */
export function pushedGroupKeys(provider: ScimProvider, record: ScimUserRecord, group: (id: string) => ScimGroupRecord | undefined): readonly string[] {
  return groupKeys(provider, record.groupIds.flatMap((id) => {
    const found = group(id);
    return ownGroup(provider, found) ? [found] : [];
  }));
}

/** The budget each workspace's bindings give someone in these groups: per window, the most generous. */
function wantedBudgets(provider: ScimProvider, values: ReadonlySet<string>, workspaces: BindingWorkspaces): Map<string, { readonly workspaceId: string; readonly window: BudgetWindow; readonly limitNanoUsd: number }> {
  const wanted = new Map<string, { readonly workspaceId: string; readonly window: BudgetWindow; readonly limitNanoUsd: number }>();
  for (const [workspaceId, workspace] of workspaces) {
    if (workspace.status === 'archived') continue;
    for (const binding of workspace.idpBindings) {
      if (binding.providerId !== provider.id || binding.budget === undefined || !values.has(binding.group)) continue;
      const slot = `${workspaceId}\u0000${binding.budget.window}`;
      const held = wanted.get(slot);
      if (held === undefined || binding.budget.limitNanoUsd > held.limitNanoUsd) wanted.set(slot, { workspaceId, window: binding.budget.window, limitNanoUsd: binding.budget.limitNanoUsd });
    }
  }
  return wanted;
}

/**
 * Make a person's group default budgets match their groups. A budget in a slot
 * (workspace and window) is the group default's while it is exactly what was
 * last written there (`groupBudgets`: its id and limit, and every other field
 * as `groupBudgetDraft` writes it); a budget an administrator set or changed
 * in any field is theirs, and wins: it is never changed or removed here, and
 * the slot is no longer tracked. A slot the groups want that holds no budget,
 * because an administrator deleted it, gets the default again now, so every
 * recompute gives one answer.
 */
function syncGroupBudgets(tx: FoundationAccessTx, provider: ScimProvider, record: ScimUserRecord, values: ReadonlySet<string>, workspaces: BindingWorkspaces): void {
  const userId = record.userId!;
  const wanted = wantedBudgets(provider, values, workspaces);
  const target = (workspaceId: string) => ({ kind: 'user' as const, id: userId, within: { kind: 'workspace' as const, id: workspaceId } });
  const tracked: ScimGroupBudget[] = [];
  for (const slot of record.groupBudgets) {
    const key = `${slot.workspaceId}\u0000${slot.window}`;
    const held = tx.budgets.get(target(slot.workspaceId), slot.window);
    // Deleted: the slot is written again below if the groups still want it.
    if (held === undefined) continue;
    const ours = held.budgetId === slot.budgetId && asWritten(held, groupBudgetDraft(provider, target(slot.workspaceId), slot.window, slot.limitNanoUsd, slot.budgetId));
    const next = wanted.get(key);
    wanted.delete(key);
    if (!ours) continue;
    // The provider's own writes: the binder's authority was checked where they set the binding's budget.
    if (next === undefined) {
      tx.budgets.remove(slot.budgetId, { provider: true });
      continue;
    }
    if (next.limitNanoUsd !== slot.limitNanoUsd) tx.budgets.put(groupBudgetDraft(provider, target(slot.workspaceId), next.window, next.limitNanoUsd, slot.budgetId), { provider: true });
    tracked.push({ ...slot, limitNanoUsd: next.limitNanoUsd });
  }
  for (const next of wanted.values()) {
    // A budget already in the slot is an administrator's.
    if (tx.budgets.get(target(next.workspaceId), next.window) !== undefined) continue;
    const budgetId = tx.budgets.put(groupBudgetDraft(provider, target(next.workspaceId), next.window, next.limitNanoUsd, undefined), { provider: true });
    tracked.push({ workspaceId: next.workspaceId, window: next.window, budgetId, limitNanoUsd: next.limitNanoUsd });
  }
  tracked.sort((left, right) => (`${left.workspaceId}\u0000${left.window}` < `${right.workspaceId}\u0000${right.window}` ? -1 : 1));
  const current = tx.scim.user(record.id)!;
  if (JSON.stringify(current.groupBudgets) !== JSON.stringify(tracked)) tx.scim.put({ ...current, groupBudgets: tracked });
}

/** Whether a budget is still exactly the default the gateway wrote: any field an administrator changed makes it theirs. */
function asWritten(held: BudgetDefinition, draft: ReturnType<typeof groupBudgetDraft>): boolean {
  return held.limitNanoUsd === draft.limitNanoUsd
    && held.unknownPrice === draft.unknownPrice
    && held.onLimit === 'refuse'
    && held.note === draft.note
    && JSON.stringify(held.alertRecipients) === JSON.stringify(defaultAlertRecipients(draft.target))
    && JSON.stringify(held.alertThresholds) === JSON.stringify(draft.alertThresholds);
}

function groupBudgetDraft(provider: ScimProvider, target: { readonly kind: 'user'; readonly id: string; readonly within: { readonly kind: 'workspace'; readonly id: string } }, window: BudgetWindow, limitNanoUsd: number, budgetId: EntityId<'bud'> | undefined) {
  return {
    ...(budgetId === undefined ? {} : { budgetId }),
    target,
    window,
    limitNanoUsd,
    unknownPrice: 'block' as const,
    alertThresholds: [50, 75, 90, 100],
    note: `Default for ${provider.id} groups; set a budget here to replace it`,
  };
}
