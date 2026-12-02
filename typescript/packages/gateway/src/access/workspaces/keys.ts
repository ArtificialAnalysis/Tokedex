// Keys inside workspaces: where each key lives, what its workspace lets it be
// at issue time, and what the request path holds it to.
//
// Issue time (`validateKeyWrite`): a key lands in a workspace (the Default one
// when none is named), is clamped to what the policy there allows (models,
// lifetime, rate, and a contractor's access end) with every clamp reported as
// an adjustment, and is stamped with what authorized it: the policy revisions
// it was minted under, the template, and the role it was minted by. An
// inference key minted from a template with a budget carries that budget as
// its own, committed with the key. Changes above the policy are refused
// rather than clamped. A person's new key counts against the per-person caps,
// so a key preview that runs this refuses what the mint would. An admin key
// never outlives its holder's hold on what it can do.
//
// Request time (`requestPolicy`): the org, guardrail and rules model layers,
// the policy's rate ceiling, suspension while the workspace is paused or while
// the holder has no role that lets them use keys there, and the holder's
// access end in that workspace. A management key stops while whoever holds
// its secret no longer holds every grant it holds (`secretHolderStanding`).
// Nothing here writes a key: pausing, offboarding or a contractor's last day
// change what the snapshot projects.

import {
  AccessApiError,
  NO_DENIED_MODELS,
  NO_DENIED_PROVIDERS,
  PLAYGROUND_MAX_TTL_SECONDS,
  PRINCIPAL_CAPS,
  WORKSPACES_NAMESPACE,
  assertProviderScope,
  invalid,
  isGrantSubset,
  isPersonalAccessToken,
  isPlaygroundKey,
  isRecord,
  iso,
  isoOrNull,
  liveAssignments,
  liveAssignmentsOf,
  type AccessJson,
  type AccessKeyRecord,
  type ControlPrincipal,
  type HolderFacts,
  type KeyAdjustment,
  type KeyWriteRequest,
  type KeyWriteValidation,
  type NewKeyBudget,
  type RequestPolicy,
  type RoleAssignment,
  type UserRecord,
} from '../contract/index.js';
import { DEFAULT_WORKSPACE_ID, findTemplate, type WorkspaceRecord } from './model.js';
import { canSelfServeKey, grantsFor } from './roles.js';
import { deniedModelsIn, deniedProvidersIn, keyAccess, openWorkspace, orgRoleOf, policyOf, type WorkspacesState } from './state.js';

const DAY_MS = 86_400_000;

/** An admin key a workspace owns defaults to 90 days and never outlives a year. */
export const ADMIN_KEY_DEFAULT_DAYS = 90;
export const ADMIN_KEY_MAX_DAYS = 365;

/** What authorized a key: the template, the policy revisions in force and the role it was minted under. */
export const KEY_EXTENSION_FIELDS = ['templateId', 'rulesRevision', 'authority'] as const;

/**
 * The sign-in user who holds a key: a personal key's user, or null. The only
 * way anything answers "whose key is this" for suspension, `self`,
 * offboarding and personal access tokens.
 */
export function personalKeyHolder(key: AccessKeyRecord): `usr_${string}` | null {
  return key.owner.kind === 'personal' && key.owner.userId?.startsWith('usr_') === true ? (key.owner.userId as `usr_${string}`) : null;
}

/**
 * Whether the person who holds a management key's current secret (its
 * `heldBy` stamp) can still use it, and until when. They must be active and
 * hold every grant the key holds: the subset rule its mint was held to
 * (`isGrantSubset`, `self` bound to the key's owner and to them), judged
 * against what their roles give them now. So a role that ends (a
 * contractor's last day), is removed or is narrowed takes the key's
 * authority with it, as disabling them does, and gives it back with the
 * role. The snapshot is not rebuilt when a role ends, so the first role end
 * past which the grants would no longer be covered is the key's access end.
 * A personal access token is held to its owner's grants at use instead
 * (`managementKeyAuthority`), and is never judged here.
 */
export function secretHolderStanding(
  key: Pick<AccessKeyRecord, 'grants' | 'owner'>,
  holder: UserRecord | undefined,
  assignments: readonly RoleAssignment[],
  vs: WorkspacesState,
  now: number,
): HolderFacts {
  if (holder === undefined || holder.status !== 'active') return { suspended: 'holder_inactive', accessEndsAtMs: null };
  const binding = { targetUserId: key.owner.userId, actorUserId: holder.id };
  const covered = (at: number) => isGrantSubset(key.grants ?? [], grantsFor(holder, assignments, vs, at), binding);
  if (!covered(now)) return { suspended: 'holder_no_authority', accessEndsAtMs: null };
  const ends = [...new Set(liveAssignments(assignments, now).flatMap((assignment) => (assignment.expiresAt === null ? [] : [assignment.expiresAt])))];
  return { suspended: null, accessEndsAtMs: ends.sort((left, right) => left - right).find((at) => !covered(at)) ?? null };
}

/**
 * An admin key minted for a holder whose hold on what it can do ends at a set
 * time (`secretHolderStanding`) expires then, and says so: it would stop
 * there anyway, and its expiry should say when.
 */
function clampToHolder(record: AccessKeyRecord, vs: WorkspacesState, now: number, adjustments: KeyAdjustment[]): AccessKeyRecord {
  const holder = record.heldBy?.userId ?? null;
  if (holder === null) return record;
  const endsAt = secretHolderStanding(record, vs.users.get(holder), vs.assignments.get(holder) ?? [], vs, now).accessEndsAtMs;
  if (endsAt === null || (record.expiresAt !== null && record.expiresAt <= endsAt)) return record;
  adjustments.push({ field: 'expiresAt', from: isoOrNull(record.expiresAt), to: iso(endsAt), reason: `its holder's access to everything this key can do ends ${iso(endsAt)}; the key can't outlive it` });
  return { ...record, expiresAt: endsAt };
}

/** Where a key's policy comes from: its workspace, or none for an org-level admin key or a token. A playground key is made in the workspace the Playground is in. */
export function keyWorkspace(key: Pick<AccessKeyRecord, 'type' | 'owner' | 'tags'>): string | null {
  if (isPersonalAccessToken(key)) return null;
  if (key.type === 'management' || isPlaygroundKey(key)) return key.owner.workspaceId;
  return key.owner.workspaceId ?? DEFAULT_WORKSPACE_ID;
}

/**
 * Whether an API key outlives the longest life its workspace's policy
 * allows: it expires later than that, or never. The Overview's "Outside the
 * policy" count and the key list's `outsideLimits` filter both ask this, so
 * the figure and the list it opens cannot disagree.
 */
export function keyOutsideLimits(key: Pick<AccessKeyRecord, 'type' | 'status' | 'owner' | 'tags' | 'expiresAt'>, vs: WorkspacesState, now: number): boolean {
  if (key.type !== 'inference' || key.status === 'revoked') return false;
  const workspaceId = keyWorkspace(key);
  if (workspaceId === null) return false;
  const max = policyOf(vs, workspaceId).maxKeyLifetimeDays.value;
  return max !== null && (key.expiresAt === null || key.expiresAt > now + max * DAY_MS);
}

/** Who minted a key, as the rule it was minted under. */
function authorityOf(actor: ControlPrincipal, vs: WorkspacesState, workspaceId: string | null, now: number): string {
  if (actor.kind === 'master') return 'master';
  if (actor.kind === 'management_key') return 'automation';
  const orgRole = orgRoleOf(liveAssignmentsOf(vs, actor.userId, now));
  if (orgRole === 'owner' || orgRole === 'admin') return orgRole;
  if (workspaceId !== null) {
    const via = keyAccess(vs, actor.userId, workspaceId, now).via;
    if (via !== null) return via;
  }
  return orgRole ?? 'none';
}

/**
 * The provenance a key is stamped with at mint: the template it came
 * from, the org and workspace policy revisions in force, and the role it was
 * minted under. A caller may name the template; the rest is the server's.
 */
function stamp(raw: AccessJson | undefined, actor: ControlPrincipal, vs: WorkspacesState, workspace: WorkspaceRecord | undefined, workspaceId: string | null, now: number): AccessJson {
  let templateId: string | undefined;
  if (raw !== undefined) {
    if (!isRecord(raw) || Object.keys(raw).some((field) => field !== 'templateId')) throw new AccessApiError('provenance_is_stamped', 'a key\'s extension names only its templateId; the rest is stamped by the server', { param: 'extension' });
    if (raw['templateId'] !== undefined) {
      const template = typeof raw['templateId'] === 'string' ? findTemplate(raw['templateId']) : undefined;
      if (template === undefined) throw new AccessApiError('unknown_template', 'extension.templateId names no template', { param: 'extension.templateId' });
      templateId = template.id;
    }
  }
  return {
    ...(templateId === undefined ? {} : { templateId }),
    rulesRevision: { org: vs.org.policyRevision, ...(workspace === undefined ? {} : { workspace: workspace.policyRevision }) },
    authority: authorityOf(actor, vs, workspaceId, now),
  };
}

/**
 * A management key a workspace owns is scoped to that workspace alone, at its
 * mint and at every write after it. Widened later, it would hold authority
 * outside the workspace while still listed as the workspace's own, and the
 * workspace's admins, who do not hold every grant it holds, could no longer
 * disable, rotate or revoke it.
 */
function assertScopedToWorkspace(key: AccessKeyRecord, workspaceId: string, vs: WorkspacesState): void {
  const scoped = (key.grants ?? []).every((statement) => statement.scope.workspaceIds !== undefined && statement.scope.workspaceIds.length === 1 && statement.scope.workspaceIds[0] === workspaceId);
  if (scoped) return;
  const name = vs.workspaces.get(workspaceId)?.name ?? workspaceId;
  throw new AccessApiError('admin_key_scope', `an admin key ${name} owns is scoped to { workspaceIds: ["${workspaceId}"] } and nothing wider`, { param: 'scope' });
}

/**
 * A playground key calls models in one workspace, held to its policy and
 * charged there: it needs an open, running workspace, and a holder who may use
 * keys in it. Its life and models are the Playground's own (`isOwnPlaygroundKey`).
 */
function assertPlaygroundWorkspace(key: AccessKeyRecord, vs: WorkspacesState, now: number): void {
  // Whoever writes it, the reserved tag is only ever on a key shaped as the route mints it.
  if (key.expiresAt === null || key.expiresAt - now > PLAYGROUND_MAX_TTL_SECONDS * 1000) throw invalid('expiresAt', 'a playground key ends within the hour');
  if (key.allowedModels === null) throw invalid('allowedModels', 'a playground key names the models it may call');
  const workspaceId = key.owner.workspaceId;
  if (workspaceId === null) throw invalid('workspaceId', 'a playground key is made in a workspace');
  const workspace = openWorkspace(vs, workspaceId);
  if (workspace === undefined) throw new AccessApiError('unknown_workspace', `no open workspace ${workspaceId}`, { param: 'workspaceId' });
  if (workspace.status === 'paused') throw new AccessApiError('workspace_paused', `${workspace.name} is paused: no key is created or rotated there until it is resumed`);
  const holder = personalKeyHolder(key);
  if (holder !== null && !keyAccess(vs, holder, workspaceId, now).allowed) {
    throw new AccessApiError('holder_cannot_hold_keys', `you hold no role that lets you use keys in ${workspace.name}`, { param: 'workspaceId' });
  }
}

function createKey(request: KeyWriteRequest, actor: ControlPrincipal, vs: WorkspacesState): KeyWriteValidation {
  const proposed = request.proposed;
  assertProviderScope(proposed.allowedProviders, 'allowedProviders');
  const adjustments: KeyAdjustment[] = [];
  if (isPersonalAccessToken(proposed)) return { record: proposed, adjustments };
  if (isPlaygroundKey(proposed)) {
    assertPlaygroundWorkspace(proposed, vs, request.now);
    return { record: proposed, adjustments };
  }

  if (proposed.type === 'management') {
    const workspaceId = proposed.owner.workspaceId;
    // An org-level admin key belongs to no workspace; the subset rule already holds its grants.
    if (workspaceId === null) {
      const record = clampToHolder(proposed, vs, request.now, adjustments);
      const extension = stamp(proposed.extensions[WORKSPACES_NAMESPACE], actor, vs, undefined, null, request.now);
      return { record: { ...record, extensions: { ...record.extensions, [WORKSPACES_NAMESPACE]: extension } }, adjustments };
    }
    const workspace = openWorkspace(vs, workspaceId);
    if (workspace === undefined) throw new AccessApiError('unknown_workspace', `no open workspace ${workspaceId}`, { param: 'owner.workspaceId' });
    if (workspace.status === 'paused') throw new AccessApiError('workspace_paused', `${workspace.name} is paused: no key is created or rotated there until it is resumed`);
    assertScopedToWorkspace(proposed, workspaceId, vs);
    let expiresAt = proposed.expiresAt;
    const longest = proposed.createdAt + ADMIN_KEY_MAX_DAYS * DAY_MS;
    if (expiresAt === null || expiresAt > longest) {
      const next = expiresAt === null ? proposed.createdAt + ADMIN_KEY_DEFAULT_DAYS * DAY_MS : longest;
      adjustments.push({ field: 'expiresAt', from: isoOrNull(expiresAt), to: iso(next), reason: expiresAt === null ? `an admin key expires; ${ADMIN_KEY_DEFAULT_DAYS} days unless you choose` : `an admin key lives at most ${ADMIN_KEY_MAX_DAYS} days` });
      expiresAt = next;
    }
    // An admin key minted by another never outlives the key that minted it.
    const minter = request.actorKey?.expiresAt ?? null;
    if (minter !== null && expiresAt > minter) {
      adjustments.push({ field: 'expiresAt', from: isoOrNull(expiresAt), to: iso(minter), reason: 'a key never outlives the key that minted it' });
      expiresAt = minter;
    }
    const record = clampToHolder({ ...proposed, expiresAt }, vs, request.now, adjustments);
    const extension = stamp(proposed.extensions[WORKSPACES_NAMESPACE], actor, vs, workspace, workspaceId, request.now);
    return { record: { ...record, extensions: { ...record.extensions, [WORKSPACES_NAMESPACE]: extension } }, adjustments };
  }

  // An inference key lands in the workspace it names, or the Default one.
  const workspaceId = proposed.owner.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const workspace = openWorkspace(vs, workspaceId);
  if (workspace === undefined) throw new AccessApiError('unknown_workspace', `no open workspace ${workspaceId}`, { param: 'owner.workspaceId' });
  if (workspace.status === 'paused') throw new AccessApiError('workspace_paused', `${workspace.name} is paused: no key is created or rotated there until it is resumed`);
  const policy = policyOf(vs, workspaceId);
  let record: AccessKeyRecord = proposed.owner.workspaceId === workspaceId ? proposed : { ...proposed, owner: { ...proposed.owner, workspaceId } };

  const holder = personalKeyHolder(record);
  if (holder !== null) {
    const access = keyAccess(vs, holder, workspaceId, request.now);
    // A viewer holds no keys.
    if (!access.allowed) throw new AccessApiError('holder_cannot_hold_keys', `this person holds no role that lets them use keys in ${workspace.name}`, { param: 'owner' });
    // A contractor's keys never outlive their access.
    if (access.endsAt !== null && (record.expiresAt === null || record.expiresAt > access.endsAt)) {
      adjustments.push({ field: 'expiresAt', from: isoOrNull(record.expiresAt), to: iso(access.endsAt), reason: `access to ${workspace.name} ends ${iso(access.endsAt)}; keys can't outlive it` });
      record = { ...record, expiresAt: access.endsAt };
    }
  }
  const maxDays = policy.maxKeyLifetimeDays.value;
  if (maxDays !== null) {
    const bound = record.createdAt + maxDays * DAY_MS;
    if (record.expiresAt === null || record.expiresAt > bound) {
      adjustments.push({ field: 'expiresAt', from: isoOrNull(record.expiresAt), to: iso(bound), reason: `keys in ${workspace.name} live at most ${maxDays} days (set by ${policy.maxKeyLifetimeDays.source})` });
      record = { ...record, expiresAt: bound };
    }
  }
  const ceiling = policy.models.value;
  if (ceiling !== 'all' && record.allowedModels !== null) {
    const kept = record.allowedModels.filter((model) => ceiling.includes(model));
    if (kept.length === 0) throw new AccessApiError('exceeds_policy', `none of these models is allowed in ${workspace.name}: ${ceiling.join(', ') || 'no model'}`, { param: 'allowedModels' });
    if (kept.length !== record.allowedModels.length) {
      adjustments.push({ field: 'allowedModels', from: [...record.allowedModels], to: kept, reason: `${workspace.name} allows only ${ceiling.join(', ')}` });
      record = { ...record, allowedModels: kept };
    }
  }
  const rpmMax = policy.keyRpmMax.value;
  if (rpmMax !== null && record.limits.rpm !== null && record.limits.rpm > rpmMax) {
    adjustments.push({ field: 'limits.rpm', from: record.limits.rpm, to: rpmMax, reason: `keys in ${workspace.name} make at most ${rpmMax} requests a minute` });
    record = { ...record, limits: { ...record.limits, rpm: rpmMax } };
  }
  const providers = policy.providers.value;
  if (providers !== 'all' && record.allowedProviders !== null) {
    const kept = record.allowedProviders.filter((provider) => providers.includes(provider));
    const blockers = policy.providerLayers.filter((layer) => record.allowedProviders!.some((provider) => !layer.providers.includes(provider))).map((layer) => layer.source);
    if (kept.length === 0) throw new AccessApiError('exceeds_policy', `none of these providers is allowed in ${workspace.name} (set by ${blockers.join(', ')})`, { param: 'allowedProviders' });
    if (kept.length !== record.allowedProviders.length) {
      adjustments.push({ field: 'allowedProviders', from: [...record.allowedProviders], to: kept, reason: `${workspace.name} allows only ${providers.join(', ')} (set by ${blockers.join(', ')})` });
      record = { ...record, allowedProviders: kept };
    }
  }
  const named = proposed.extensions[WORKSPACES_NAMESPACE];
  const extension = stamp(named, actor, vs, workspace, workspaceId, request.now);
  // `stamp` has resolved the template this names, if any.
  const budget = templateBudget(named);
  return {
    record: { ...record, extensions: { ...record.extensions, [WORKSPACES_NAMESPACE]: extension } },
    adjustments,
    ...(budget === null ? {} : { budget }),
  };
}

/**
 * The budget an inference key minted with this extension is given as its
 * own: its template's, when the template carries one. What `validateKeyWrite`
 * stages with the key, so the mint's journal event can say it sets one.
 */
export function templateBudget(extension: AccessJson | undefined): NewKeyBudget | null {
  const budget = isRecord(extension) && typeof extension['templateId'] === 'string' ? findTemplate(extension['templateId'])?.budget ?? null : null;
  return budget === null ? null : { window: budget.window, limitNanoUsd: budget.limitNanoUsd };
}

/** A change above the workspace's policy is refused; the policy never loosens a key by clamping it later. */
function updateKey(request: KeyWriteRequest, vs: WorkspacesState): KeyWriteValidation {
  const before = request.before!;
  const proposed = request.proposed;
  if (JSON.stringify(before.extensions[WORKSPACES_NAMESPACE] ?? null) !== JSON.stringify(proposed.extensions[WORKSPACES_NAMESPACE] ?? null)) {
    throw new AccessApiError('provenance_is_stamped', 'a key\'s provenance is stamped at mint and never changes', { param: 'extension' });
  }
  const workspaceId = keyWorkspace(before);
  if (workspaceId === null) return { record: proposed, adjustments: [] };
  if (before.type === 'management') {
    assertScopedToWorkspace(proposed, workspaceId, vs);
    return { record: proposed, adjustments: [] };
  }
  const workspace = vs.workspaces.get(workspaceId);
  if (workspace?.status === 'archived') throw new AccessApiError('workspace_archived', `${workspace.name} is archived`);
  const policy = policyOf(vs, workspaceId);
  const ceiling = policy.models.value;
  if (ceiling !== 'all' && JSON.stringify(before.allowedModels) !== JSON.stringify(proposed.allowedModels)) {
    const outside = proposed.allowedModels === null ? ['every model'] : proposed.allowedModels.filter((model) => !ceiling.includes(model));
    if (outside.length > 0) throw new AccessApiError('exceeds_policy', `${outside.join(', ')} is not allowed in ${workspace?.name ?? workspaceId}`, { param: 'allowedModels' });
  }
  if (proposed.allowedProviders !== null && JSON.stringify(before.allowedProviders) !== JSON.stringify(proposed.allowedProviders)) {
    const blockers = policy.providerLayers.filter((layer) => proposed.allowedProviders!.some((provider) => !layer.providers.includes(provider)));
    if (blockers.length > 0) throw new AccessApiError('exceeds_policy', `providers are not allowed in ${workspace?.name ?? workspaceId} (set by ${blockers.map((layer) => layer.source).join(', ')})`, { param: 'allowedProviders' });
  }
  const rpmMax = policy.keyRpmMax.value;
  if (rpmMax !== null && proposed.limits.rpm !== before.limits.rpm && (proposed.limits.rpm === null || proposed.limits.rpm > rpmMax)) {
    // Unset is not above the ceiling at runtime (the policy's rate binds), but a raised number is.
    if (proposed.limits.rpm !== null) throw new AccessApiError('exceeds_policy', `keys in ${workspace?.name ?? workspaceId} make at most ${rpmMax} requests a minute`, { param: 'limits.rpm' });
  }
  return { record: proposed, adjustments: [] };
}

/** Rotation, transfer and pickup issue a secret: a paused workspace issues none. */
function secretWrite(request: KeyWriteRequest, vs: WorkspacesState): KeyWriteValidation {
  const before = request.before!;
  const proposed = request.proposed;
  const workspaceId = keyWorkspace(before);
  if (workspaceId !== null) {
    const workspace = vs.workspaces.get(workspaceId);
    if (workspace === undefined || workspace.status === 'archived') throw new AccessApiError('workspace_archived', `the key's workspace is archived`);
    if (workspace.status === 'paused') throw new AccessApiError('workspace_paused', `${workspace.name} is paused: no key is created or rotated there until it is resumed`);
  }
  if (request.kind === 'transfer' && keyWorkspace(proposed) !== workspaceId) {
    throw new AccessApiError('workspace_move_deferred', 'a transferred key stays in its workspace', { param: 'to' });
  }
  if (request.kind === 'transfer' && workspaceId !== null && proposed.type === 'management') assertScopedToWorkspace(proposed, workspaceId, vs);
  if (request.kind === 'issue_first_secret' && workspaceId !== null) {
    const holder = personalKeyHolder(before);
    if (holder !== null && !keyAccess(vs, holder, workspaceId, request.now).allowed) {
      throw new AccessApiError('holder_cannot_hold_keys', 'this person holds no role that lets them use keys in this workspace', { param: 'owner' });
    }
  }
  return { record: proposed, adjustments: [] };
}

/**
 * Every personal key counts against the hard per-person caps, whoever mints
 * it, and a person minting their own inference key is held to what their
 * roles let them hold (`canSelfServeKey`) as well. `held` is the holder's
 * other usable keys of this type (`countHolderKeys`). A playground key is
 * held to its session's cap instead, at its route.
 */
function assertHolderKeyCaps(record: AccessKeyRecord, held: number, actor: ControlPrincipal, vs: WorkspacesState, now: number): void {
  if (record.owner.kind !== 'personal' || record.owner.userId === null || isPlaygroundKey(record)) return;
  const personal = isPersonalAccessToken(record);
  const cap = personal ? PRINCIPAL_CAPS.personalTokensPerUser : PRINCIPAL_CAPS.inferenceKeysPerUser;
  if (held >= cap) {
    throw new AccessApiError('permission_denied', `a person holds at most ${cap} ${personal ? 'personal access tokens' : 'inference keys'}; revoke one first`);
  }
  if (personal || actor.kind !== 'user' || actor.userId !== record.owner.userId) return;
  const user = vs.users.get(actor.userId);
  if (user === undefined) throw new AccessApiError('permission_denied', 'no account backs this principal');
  const decision = canSelfServeKey(user, vs.assignments.get(user.id) ?? [], now);
  if (decision.mode === 'none') throw new AccessApiError('permission_denied', `this account may hold no keys of its own: ${decision.reason}`);
  if (held >= decision.policy.maxKeys) {
    throw new AccessApiError('permission_denied', `this account may hold at most ${decision.policy.maxKeys} keys of its own; revoke one first`);
  }
}

export function validateKeyWrite(request: KeyWriteRequest, actor: ControlPrincipal, vs: WorkspacesState): KeyWriteValidation {
  switch (request.kind) {
    case 'create': {
      const outcome = createKey(request, actor, vs);
      assertHolderKeyCaps(outcome.record, request.holderKeyCount, actor, vs, request.now);
      return outcome;
    }
    case 'update':
      return updateKey(request, vs);
    case 'rotate':
    case 'transfer':
    case 'issue_first_secret':
      return secretWrite(request, vs);
  }
}

/**
 * What the request path holds a key to, as projected at `now`. A key in a
 * paused or archived workspace is suspended; a personal key is suspended
 * while its holder has no role there that lets them use keys (a viewer, or
 * someone whose workspace role was removed), and ends when the role that lets
 * them does.
 */
export function requestPolicy(key: AccessKeyRecord, vs: WorkspacesState, now: number): RequestPolicy {
  const holder = personalKeyHolder(key);
  const workspaceId = keyWorkspace(key);
  const attribution = { userId: holder, workspaceId };
  if (workspaceId === null) {
    // A personal token: the org layer only, charged to its holder.
    return {
      suspended: null,
      modelLayers: key.type === 'inference' ? vs.orgEffective.modelLayers : [],
      providerConfinement: key.type === 'inference' ? vs.orgEffective.providerLayers : [],
      deniedModels: NO_DENIED_MODELS,
      deniedProviders: NO_DENIED_PROVIDERS,
      rateLimits: [],
      limitSubject: holder === null ? {} : { userId: holder },
      attribution,
      notAfterMs: null,
    };
  }
  const workspace = vs.workspaces.get(workspaceId);
  const policy = policyOf(vs, workspaceId);
  // Pausing stops a workspace's traffic. Its admin keys keep reading and
  // revoking, which is how a paused workspace is cleaned up; they mint nothing
  // there until it resumes (`validateKeyWrite`).
  const stopped = workspace === undefined || workspace.status === 'archived' || (workspace.status === 'paused' && key.type === 'inference');
  let suspended: RequestPolicy['suspended'] = stopped ? 'container_paused' : null;
  let notAfterMs: number | null = null;
  if (holder !== null && key.type === 'inference') {
    const access = keyAccess(vs, holder, workspaceId, now);
    if (!access.allowed) suspended ??= 'no_role';
    notAfterMs = access.endsAt;
  }
  const rpm = policy.keyRpmMax.value;
  return {
    suspended,
    modelLayers: key.type === 'inference' ? policy.modelLayers : [],
    providerConfinement: key.type === 'inference' ? policy.providerLayers : [],
    deniedModels: key.type === 'inference' ? deniedModelsIn(vs, workspaceId) : NO_DENIED_MODELS,
    deniedProviders: key.type === 'inference' ? deniedProvidersIn(vs, workspaceId) : NO_DENIED_PROVIDERS,
    rateLimits: rpm === null || key.type !== 'inference' ? [] : [{ scope: { kind: 'key', id: key.keyId }, perMinute: rpm }],
    limitSubject: { workspaceId, ...(holder === null ? {} : { userId: holder }) },
    attribution,
    notAfterMs,
  };
}
