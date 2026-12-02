// Offboarding: what leaving takes away, reviewed before it happens.
//
// Disable is reversible and writes no key: the person's sessions end, and
// their personal keys and tokens, and the management keys whose secret they
// hold, are suspended by the snapshot's projection, so enabling them restores
// exactly what was there.
//
// Deprovision is terminal, and runs from a reviewed plan. The plan lists
// every key the person could still act through (`personKeyLineage`): their
// personal inference keys (revoke, or transfer to a workspace key in the
// workspace they are in, rotating the secret and keeping the key id, so
// usage history and continuations carry on), their personal access tokens
// (always revoked), the automation keys they created or were shown the
// secret of, and every key minted or revealed through one of those,
// transitively (rotate, revoke, or keep one whose secret they cannot hold;
// left alone, those are how someone keeps access after leaving). Another
// person's key they created or offered is listed apart: kept by default, or
// revoked, and never rotated, because its secret is revealed to its holder
// alone, the offboarding administrator included.
//
// The old secret of a key the person could hold ends with the offboarding by
// default, and a management key's always does: kept for a grace window, it
// could mint a key that outlives the plan. The plan's digest covers
// everything a decision depends on, so a plan that changed since it was
// reviewed is refused (409 `plan_stale`) rather than applied to things nobody
// looked at. It is checked again inside the commit, against the keys the
// transaction sees, so a key minted for or by the person while the request
// was in flight (or before a conflict retry) is never left out of the review.
//
// In the one commit that applies it, the person's roles are removed, their
// identity links become tombstones that keep the identity from being linked
// or re-provisioned by JIT until an administrator clears them, their password
// and reset link are erased, their address is released for a new account,
// and the invites they issued are revoked.

import { createHash } from 'node:crypto';
import {
  AccessApiError,
  canonicalJson,
  isAwaitingPickup,
  isPersonalAccessToken,
  isRecord,
  onlyFields,
  type AccessKeyRecord,
  type KeyOwner,
  type OffboardingKeyAction,
  type OffboardingKeyRow,
  type OffboardingPlan,
  type RotationGrace,
  type UserRecord,
} from '../contract/index.js';
import { personKeyLineage, type PersonKeyLineage } from '../key-lineage.js';
import { offboardingPlan, personalKeyHolder, validateTransferTarget, type WorkspacesState } from '../workspaces/index.js';

export type PlanKeyKind = 'personalKeys' | 'personalTokens' | 'automationKeys' | 'othersKeys';

export interface ClassifiedKeys {
  readonly personalKeys: readonly AccessKeyRecord[];
  readonly personalTokens: readonly AccessKeyRecord[];
  readonly automationKeys: readonly AccessKeyRecord[];
  readonly othersKeys: readonly AccessKeyRecord[];
  readonly lineage: PersonKeyLineage;
}

/**
 * The keys a plan is drawn from, and the workspaces state it is judged under:
 * the live model's for the review, a transaction's for the commit. Revoked
 * records belong here too, so a chain through a key revoked since is followed.
 */
export interface KeyHoldings {
  readonly records: readonly AccessKeyRecord[];
  readonly vs: WorkspacesState;
}

/** Every live key the person holds, owns through a token, created, was shown, or reached through one of those. */
export function keysOf(holdings: KeyHoldings, user: UserRecord): ClassifiedKeys {
  const personalKeys: AccessKeyRecord[] = [];
  const personalTokens: AccessKeyRecord[] = [];
  const automationKeys: AccessKeyRecord[] = [];
  const othersKeys: AccessKeyRecord[] = [];
  const lineage = personKeyLineage(holdings.records, user.id);
  for (const record of holdings.records) {
    if (record.status === 'revoked' || !lineage.reach.has(record.keyId)) continue;
    if (isPersonalAccessToken(record)) {
      // Another person's token acts as them alone; it is never on this plan.
      if (record.owner.userId === user.id) personalTokens.push(record);
      continue;
    }
    const holder = personalKeyHolder(record);
    if (holder === user.id && record.type === 'inference') personalKeys.push(record);
    else if (holder !== null && holder !== user.id) othersKeys.push(record);
    else automationKeys.push(record);
  }
  const byId = (left: AccessKeyRecord, right: AccessKeyRecord) => (left.keyId < right.keyId ? -1 : 1);
  return {
    personalKeys: personalKeys.sort(byId),
    personalTokens: personalTokens.sort(byId),
    automationKeys: automationKeys.sort(byId),
    othersKeys: othersKeys.sort(byId),
    lineage,
  };
}

const ALL_GRACES: readonly RotationGrace[] = ['now', '1h', '24h'];

interface RowFacts {
  readonly record: AccessKeyRecord;
  readonly actions: readonly OffboardingKeyAction[];
  readonly defaultAction: OffboardingKeyAction;
  readonly lineage: PersonKeyLineage;
  readonly lastUsedAt: number | null;
  readonly holder: OffboardingKeyRow['holder'];
}

function row(facts: RowFacts): OffboardingKeyRow {
  const { record, actions, lineage } = facts;
  const holdsSecret = lineage.seen.has(record.keyId);
  const rotates = actions.includes('rotate') || actions.includes('transfer');
  // A management key's old secret is control-plane authority: in a grace
  // window it could mint a key no plan lists. An inference key's old secret
  // only calls models, so its grace is the operator's choice, ending at once
  // by default when the person could hold it.
  const graces: readonly RotationGrace[] = !rotates ? [] : record.type === 'management' ? ['now'] : ALL_GRACES;
  const defaultGrace: RotationGrace | null = !rotates ? null : holdsSecret || record.type === 'management' ? 'now' : '24h';
  return {
    keyId: record.keyId,
    name: record.name,
    type: record.type,
    lastUsedAt: facts.lastUsedAt,
    actions,
    defaultAction: facts.defaultAction,
    graces,
    defaultGrace,
    holdsSecret,
    via: lineage.reach.get(record.keyId) ?? null,
    holder: facts.holder,
  };
}

/**
 * The review. `lastUsedAt` and the session count are shown but not digested:
 * traffic would otherwise make every plan stale before anyone could submit it.
 */
export function offboardingPlanFor(
  holdings: KeyHoldings,
  user: UserRecord,
  facts: { readonly sessions: number; readonly pendingInviteIds: readonly string[]; readonly lastUsed: ReadonlyMap<string, number | null> },
): OffboardingPlan {
  const keys = keysOf(holdings, user);
  const listed = [...keys.personalKeys, ...keys.personalTokens, ...keys.automationKeys, ...keys.othersKeys];
  const { transferTargets, roles, notes } = offboardingPlan(user, listed, holdings.vs, keys.lineage.seen);
  const transferable = transferTargets.length > 0;
  const facet = (record: AccessKeyRecord, actions: readonly OffboardingKeyAction[], defaultAction: OffboardingKeyAction, holder: OffboardingKeyRow['holder'] = null) =>
    row({ record, actions, defaultAction, holder, lineage: keys.lineage, lastUsedAt: facts.lastUsed.get(record.keyId) ?? null });
  const held = (record: AccessKeyRecord) => keys.lineage.seen.has(record.keyId);
  const personalKeys = keys.personalKeys.map((record) => facet(record, transferable && !isAwaitingPickup(record) ? ['revoke', 'transfer'] : ['revoke'], 'revoke'));
  const personalTokens = keys.personalTokens.map((record) => facet(record, ['revoke'], 'revoke'));
  const automationKeys = keys.automationKeys.map((record) => {
    // An offer nobody has picked up has no secret to rotate.
    if (isAwaitingPickup(record)) return facet(record, ['keep', 'revoke'], 'keep');
    // A management key whose secret they could hold is never simply kept: it
    // stands on whoever holds its secret, so it stops with them, and its old
    // secret is how they would keep control-plane access.
    return facet(record, held(record) && record.type === 'management' ? ['rotate', 'revoke'] : ['rotate', 'revoke', 'keep'], 'rotate');
  });
  // Another person's key: its secret is theirs, so it is kept for them, or
  // revoked (by default when the leaver could hold its secret too) and they
  // ask for a new one.
  const othersKeys = keys.othersKeys.map((record) =>
    facet(record, ['keep', 'revoke'], held(record) ? 'revoke' : 'keep', personalKeyHolder(record)));
  const rows = [...personalKeys, ...personalTokens, ...automationKeys, ...othersKeys];
  const digestible = {
    userId: user.id,
    status: user.status,
    authEpoch: user.authEpoch,
    keys: rows.map(({ lastUsedAt: _lastUsed, ...rest }) => rest),
    owners: listed.map((record) => ({ keyId: record.keyId, owner: record.owner, status: record.status, revision: record.recordRevision })),
    pendingInviteIds: [...facts.pendingInviteIds].sort(),
    transferTargets,
    roles,
    notes,
  };
  return {
    userId: user.id,
    planDigest: `sha256:${createHash('sha256').update(canonicalJson(digestible), 'utf8').digest('hex')}`,
    sessions: facts.sessions,
    personalKeys,
    personalTokens,
    automationKeys,
    othersKeys,
    pendingInvites: facts.pendingInviteIds.length,
    transferTargets,
    roles,
    notes,
  };
}

/** Every row of a plan, in the order the plan lists them. */
export function planRows(plan: OffboardingPlan): readonly OffboardingKeyRow[] {
  return [...plan.personalKeys, ...plan.personalTokens, ...plan.automationKeys, ...plan.othersKeys];
}

export interface KeyDecision {
  readonly keyId: string;
  readonly action: OffboardingKeyAction;
  readonly to: KeyOwner | null;
  readonly grace: RotationGrace;
}

/**
 * The operator's decisions, held to the plan: exactly its keys, each with an
 * action and a grace the row offers, and a transfer only to a target
 * `validateTransferTarget` accepts. A key left out takes its row's defaults.
 */
export function parseDecisions(raw: unknown, plan: OffboardingPlan, vs: WorkspacesState): readonly KeyDecision[] {
  if (!isRecord(raw)) throw new AccessApiError('validation_failed', 'the request body is { planDigest, keys }', { param: 'body' });
  onlyFields(raw, ['planDigest', 'keys']);
  if (raw['planDigest'] !== plan.planDigest) throw new AccessApiError('plan_stale', 'what this person holds changed since the plan was reviewed; review it again', { extra: { planDigest: plan.planDigest } });
  const rows = planRows(plan);
  const given = raw['keys'] ?? {};
  if (!isRecord(given)) throw new AccessApiError('validation_failed', 'keys maps each planned key id to { action }', { param: 'keys' });
  const unknown = Object.keys(given).find((keyId) => !rows.some((entry) => entry.keyId === keyId));
  if (unknown !== undefined) throw new AccessApiError('validation_failed', `key ${unknown} is not in the plan`, { param: `keys.${unknown}` });
  return rows.map((entry): KeyDecision => {
    const param = `keys.${entry.keyId}`;
    const decision = given[entry.keyId];
    const defaultGrace = entry.defaultGrace ?? 'now';
    if (decision === undefined) return { keyId: entry.keyId, action: entry.defaultAction, to: null, grace: defaultGrace };
    if (!isRecord(decision)) throw new AccessApiError('validation_failed', `${param} must be { action, to?, grace? }`, { param });
    onlyFields(decision, ['action', 'to', 'grace'], param);
    const action = decision['action'];
    if (typeof action !== 'string' || !(entry.actions as readonly string[]).includes(action)) {
      throw new AccessApiError('validation_failed', `${param}.action is one of ${entry.actions.join(', ')}`, { param: `${param}.action` });
    }
    const rotates = action === 'rotate' || action === 'transfer';
    const grace = decision['grace'] ?? defaultGrace;
    if (rotates && (typeof grace !== 'string' || !(entry.graces as readonly string[]).includes(grace))) {
      const why = entry.type === 'management' ? '; a management key\'s old secret ends with the offboarding' : '';
      throw new AccessApiError('validation_failed', `${param}.grace is one of ${entry.graces.join(', ')}${why}`, { param: `${param}.grace` });
    }
    const to = action === 'transfer' ? validateTransferTarget(decision['to'], vs) : null;
    return { keyId: entry.keyId, action: action as OffboardingKeyAction, to, grace: rotates ? (grace as RotationGrace) : defaultGrace };
  });
}
