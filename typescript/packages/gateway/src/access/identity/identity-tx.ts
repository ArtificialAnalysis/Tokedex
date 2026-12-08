// The identity half of an access transaction: every write to a user, a role
// assignment, an identity link, a credential, an invite or the identity
// settings is staged here, against the model the transaction was planned on,
// and held to the foundation's rules before anything is persisted:
//
//   - the subset rule (`isGrantSubset`) for any principal but the master key:
//     nobody assigns, removes or acts on authority they do not hold, so an
//     admin can neither disable nor demote an owner;
//   - role validity: a role from the workspaces catalogue, at a scope its
//     `scopeKinds` allow, a workspace scope naming a workspace the
//     transaction leaves open. A role in an archived workspace grants
//     nothing, so the subset rule and the admin-grade gate would pass over it
//     vacuously, and a restore would then bring it to life unreviewed; a new
//     invite is held to the same rule for the roles it carries;
//   - the IdP lock: an assignment an identity provider synchronises on every
//     sign-in is that provider's, and no one else writes it, until its
//     workspace is archived;
//   - record invariants: `authEpoch` only grows, `deprovisioned` is terminal,
//     break-glass holds the super role and a password;
//   - last admin, across the whole transaction: once someone holds the super
//     role with no end date, a change that leaves nobody active holding it so
//     is refused, except for the master key, which is how an install is
//     recovered. An assignment that ends counts for nothing here: otherwise
//     the last holder could set an end a minute out and leave nobody.
//
// The workspaces routes reach the same writes through `AccessTx.identity`,
// so a plan is held to exactly the rules an HTTP caller is.

import { entityRecordId, type StoredEntity } from '@tokedex/ports';
import {
  AccessApiError,
  WORKSPACES_NAMESPACE,
  firstAccountExists,
  isGrantSubset,
  iso,
  newEntityId,
  principalUserId,
  roleScopeProblem,
  type AccessTx,
  type ActorRef,
  type ControlPrincipal,
  type EntityId,
  type GrantStatement,
  type RoleAssignment,
  type RoleAssignmentIntent,
  type RoleAssignmentSource,
  type SystemActor,
  type UserId,
  type UserRecord,
  type UserStatus,
} from '../contract/index.js';
import type { AccessModel } from '../snapshot-builder.js';
import { SUPER_ROLE, WORKSPACE_KIND, WORKSPACE_ROLES, grantsFor, grantsForIntents } from '../workspaces/index.js';
import {
  IDENTITY_KINDS,
  IDENTITY_NAMESPACE,
  SETTINGS_ID,
  assignmentBody,
  assignmentFromEntity,
  assignmentUniqueKey,
  credentialBody,
  credentialFromEntity,
  identityLinkUniqueKey,
  identityRecordId,
  inviteBody,
  inviteFromEntity,
  linkBody,
  linkFromEntity,
  sameAssignmentSlot,
  settingsBody,
  settingsFromBody,
  userBody,
  userFromEntity,
  userUniqueKey,
  type IdentityKind,
  type IdentitySettings,
  type StoredCredential,
  type StoredIdentityLink,
  type StoredInvite,
} from './records.js';

/** How each configured identity provider synchronises assignments, for the IdP lock. */
export type ProviderSyncLookup = (providerId: string) => 'on_login' | 'initial' | undefined;

export interface IdentityTxOptions {
  readonly base: AccessModel;
  /** The transaction's staged entities, shared with the service's own staging. */
  readonly staged: Map<string, StoredEntity | null>;
  /** Out-of-snapshot records (invites, credentials) the mutation asked for, as the store had them. */
  readonly prefetched: ReadonlyMap<string, StoredEntity>;
  readonly actor: ControlPrincipal | SystemActor;
  readonly actorRef: ActorRef;
  readonly now: number;
  readonly providerSync: ProviderSyncLookup;
}

export interface UserDraft {
  /** A route that names the user in its audit event before the plan runs mints the id first. */
  readonly id?: UserId;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly displayName: string;
  readonly via: UserRecord['via'];
  readonly breakGlass?: boolean;
}

export interface FoundationIdentityTx {
  user(userId: string): UserRecord | undefined;
  users(): readonly UserRecord[];
  /** Every assignment of the user, expired ones included, as staged. */
  assignments(userId: string): readonly RoleAssignment[];
  links(userId?: string): readonly StoredIdentityLink[];
  linkBySubject(issuer: string, subject: string): StoredIdentityLink | undefined;
  settings(): IdentitySettings;
  /** Undefined when the mutation did not prefetch it and nothing staged it. */
  credential(userId: string): StoredCredential | undefined;
  invite(inviteId: string): StoredInvite | undefined;
  /** What the user holds now, as if active: the authority an action on them touches. */
  grantsAsIfActive(userId: string): readonly GrantStatement[];

  createUser(draft: UserDraft): UserRecord;
  /** Rewrite a user through `change`, held to the record invariants. */
  updateUser(userId: string, change: (user: UserRecord) => UserRecord): UserRecord;
  /** Rule 5: acting on a person needs everything they hold, judged as if they were active. */
  assertMayActOn(userId: string): void;
  /**
   * Deprovisioning's cleanup, after `setStatus(…, 'deprovisioned')` has held
   * the actor to everything the person held: every assignment goes, the IdP's
   * included, and every identity link becomes a tombstone.
   */
  clearForDeprovision(userId: string): void;
  /** Disable, enable or deprovision (which also ends break-glass), with the subset rule; every change ends the user's sessions. */
  setStatus(userId: string, status: UserStatus): void;
  /** Ends every session and the outstanding reset link; the epoch it wrote, which a session opened after the commit is bound to. */
  bumpAuthEpoch(userId: string): number;
  putAssignment(userId: string, intent: RoleAssignmentIntent, options: { readonly source: RoleAssignmentSource; readonly providerId?: string | null }): EntityId<'rol'>;
  removeAssignment(assignmentId: string): void;
  /**
   * Runs a provider's own synchronisation of the assignments it gives, inside
   * a commit another actor makes (an administrator's binding change, which
   * moves what the provider's pushed groups give): its writes to that
   * provider's assignments are the provider's, as a sign-in's are, and are
   * not held to the actor's grants. The actor's authority is checked where
   * they change the binding; every other assignment keeps every check.
   */
  asProvider<R>(providerId: string, run: () => R): R;
  setCredential(credential: StoredCredential): void;
  putLink(link: StoredIdentityLink): void;
  removeLink(linkId: string): void;
  putInvite(invite: StoredInvite): void;
  putSettings(settings: IdentitySettings): void;
  /** Cross-record rules, run once the plan has staged everything. */
  finalize(): void;
}

function grantNotPermitted(message: string): AccessApiError {
  return new AccessApiError('grant_not_permitted', message);
}

/**
 * A super-role assignment that keeps an install administered: install-wide
 * and open-ended. The last-admin rule, break-glass and an identity provider's
 * sync all count holders by this one test, so a sync never stages a removal
 * the rule then refuses.
 */
export function isLastingSuperAssignment(assignment: Pick<RoleAssignment, 'role' | 'scope' | 'expiresAt'>, superRole: string): boolean {
  return assignment.role === superRole && Object.keys(assignment.scope).length === 0 && assignment.expiresAt === null;
}

export function createIdentityTx(options: IdentityTxOptions): FoundationIdentityTx {
  const { base, staged, prefetched, actor, now } = options;
  const vs = base.snapshot.workspaces;
  const roles = new Map(WORKSPACE_ROLES.map((role) => [role.id, role]));
  const touchedUsers = new Set<string>();
  let requiresFirstAccount = false;
  // Every assignment as staged, by user, parsed once and then moved with each
  // assignment write: the last-admin rule reads every user's, and a recompute
  // writes one person's roles and then reads the next person's, so a rebuild
  // per write would walk every assignment once for each person.
  let assignmentIndex: Map<string, RoleAssignment[]> | undefined;

  /** Moves one assignment's entry in the index, when there is one, from what it was to what it is now. */
  function reindexAssignment(before: StoredEntity | undefined, after: StoredEntity | null): void {
    if (assignmentIndex === undefined) return;
    if (before !== undefined) {
      const was = assignmentFromEntity(before);
      const held = assignmentIndex.get(was.userId);
      if (held !== undefined) assignmentIndex.set(was.userId, held.filter((assignment) => assignment.id !== was.id));
    }
    if (after !== null) {
      const now = assignmentFromEntity(after);
      assignmentIndex.set(now.userId, [...(assignmentIndex.get(now.userId) ?? []), now]);
    }
  }

  function current(kind: IdentityKind, id: string): StoredEntity | undefined {
    const key = identityRecordId(kind, id);
    if (staged.has(key)) return staged.get(key) ?? undefined;
    return base.entities.get(key) ?? prefetched.get(key);
  }

  function stage(kind: IdentityKind, id: string, body: StoredEntity['body'], meta: { readonly uniqueKey: string | null; readonly parentId: string | null; readonly status: string | null }): void {
    const before = current(kind, id);
    const key = identityRecordId(kind, id);
    const previous = base.entities.get(key) ?? prefetched.get(key);
    const entity: StoredEntity = {
      namespace: IDENTITY_NAMESPACE,
      kind,
      id,
      ...meta,
      body,
      createdAt: before?.createdAt ?? iso(now),
      updatedAt: iso(now),
      deletedAt: null,
      recordRevision: previous?.recordRevision ?? 0,
    };
    staged.set(key, entity);
    if (kind === IDENTITY_KINDS.assignment) reindexAssignment(before, entity);
  }

  function remove(kind: IdentityKind, id: string): void {
    const before = current(kind, id);
    if (before === undefined) throw new AccessApiError('not_found', `no ${kind} ${id}`);
    staged.set(identityRecordId(kind, id), null);
    if (kind === IDENTITY_KINDS.assignment) reindexAssignment(before, null);
  }

  /** Every live entity of a kind as this transaction began, before its own writes. */
  function atStart(kind: IdentityKind): Map<string, StoredEntity> {
    const out = new Map<string, StoredEntity>();
    for (const [key, entity] of base.entities) if (entity.namespace === IDENTITY_NAMESPACE && entity.kind === kind) out.set(key, entity);
    for (const [key, entity] of prefetched) if (entity.namespace === IDENTITY_NAMESPACE && entity.kind === kind && !out.has(key)) out.set(key, entity);
    return out;
  }

  /** Every live entity of a kind, as staged. */
  function all(kind: IdentityKind): StoredEntity[] {
    const out = atStart(kind);
    for (const [key, entity] of staged) {
      if (!key.startsWith(`${IDENTITY_NAMESPACE}/${kind}/`)) continue;
      if (entity === null) out.delete(key);
      else out.set(key, entity);
    }
    return [...out.values()];
  }

  function user(userId: string): UserRecord | undefined {
    const entity = current(IDENTITY_KINDS.user, userId);
    return entity === undefined ? undefined : userFromEntity(entity);
  }

  function existingUser(userId: string): UserRecord {
    const found = user(userId);
    if (found === undefined) throw new AccessApiError('not_found', `no user ${userId}`);
    return found;
  }

  function assignments(userId: string): readonly RoleAssignment[] {
    if (assignmentIndex === undefined) {
      const index = new Map<string, RoleAssignment[]>();
      for (const assignment of all(IDENTITY_KINDS.assignment).map(assignmentFromEntity)) {
        const held = index.get(assignment.userId);
        if (held === undefined) index.set(assignment.userId, [assignment]);
        else held.push(assignment);
      }
      assignmentIndex = index;
    }
    return assignmentIndex.get(userId) ?? [];
  }

  function actorGrants(): readonly GrantStatement[] | 'unrestricted' | 'system' {
    if (actor.kind === 'master') return 'unrestricted';
    if (actor.kind === 'system') return 'system';
    return actor.grants;
  }

  /** The subset rule for principals; the master key holds everything, and the system acts on authority checked where it began. */
  function assertActorCovers(requested: readonly GrantStatement[], targetUserId: string | null, what: string): void {
    const grants = actorGrants();
    if (grants === 'unrestricted' || grants === 'system') return;
    const principal = actor as ControlPrincipal;
    if (!isGrantSubset(requested, grants, { targetUserId, actorUserId: principalUserId(principal) })) throw grantNotPermitted(what);
  }

  function grantsAsIfActive(userId: string): readonly GrantStatement[] {
    const found = user(userId);
    if (found === undefined) return [];
    return grantsFor({ ...found, status: 'active' }, assignments(userId), vs, now);
  }

  function assertUserTransition(before: UserRecord | undefined, after: UserRecord): void {
    if (before !== undefined) {
      if (before.id !== after.id) throw new Error('a user write cannot change which user it names');
      if (after.authEpoch < before.authEpoch) throw new Error('authEpoch only grows');
      if (before.status === 'deprovisioned' && (after.status !== 'deprovisioned' || JSON.stringify(userBody(before)) !== JSON.stringify(userBody(after)))) {
        throw new AccessApiError('invalid_transition', 'a deprovisioned user is terminal');
      }
      if (before.createdAt !== after.createdAt || before.via !== after.via) throw new Error('createdAt and via are immutable');
    }
  }

  function writeUser(before: UserRecord | undefined, after: UserRecord): void {
    assertUserTransition(before, after);
    touchedUsers.add(after.id);
    stage(IDENTITY_KINDS.user, after.id, userBody(after), { uniqueKey: userUniqueKey(after), parentId: null, status: after.status });
  }

  /**
   * One live address is one account: the store enforces it for verified
   * addresses, and this check covers the rest, so an unverified address typed
   * at an invite can never shadow an account, while it never blocks the owner
   * a provider later proves.
   */
  function assertEmailFree(email: string, verified: boolean, except: string | null): void {
    const check = (other: UserRecord): void => {
      if (other.id === except || other.status === 'deprovisioned' || other.email !== email) return;
      if (!verified || other.emailVerified) throw new AccessApiError('email_taken', 'another account holds this email address', { param: 'email' });
    };
    // Staged and prefetched people as this plan has them; everyone else as the
    // model already parsed them, so a check does not parse every person again.
    const prefix = `${IDENTITY_NAMESPACE}/${IDENTITY_KINDS.user}/`;
    const seen = new Set<string>();
    for (const [key, entity] of staged) {
      if (!key.startsWith(prefix)) continue;
      seen.add(key);
      if (entity !== null) check(userFromEntity(entity));
    }
    for (const [key, entity] of prefetched) {
      if (!key.startsWith(prefix) || seen.has(key)) continue;
      seen.add(key);
      check(userFromEntity(entity));
    }
    for (const record of base.identity.users.values()) if (!seen.has(identityRecordId(IDENTITY_KINDS.user, record.id))) check(record);
  }

  function lastingSuperHolders(read: (userId: string) => UserRecord | undefined, assignmentsOf: (userId: string) => readonly RoleAssignment[], ids: Iterable<string>): number {
    let count = 0;
    for (const userId of ids) {
      const record = read(userId);
      if (record?.status !== 'active') continue;
      if (assignmentsOf(userId).some((assignment) => isLastingSuperAssignment(assignment, SUPER_ROLE))) count += 1;
    }
    return count;
  }

  function assertAssignmentRules(userId: string, intent: RoleAssignmentIntent, source: RoleAssignmentSource): void {
    const role = roles.get(intent.role);
    if (role === undefined) throw new AccessApiError('validation_failed', `${intent.role} is not a role of this install`, { param: 'role' });
    const problem = roleScopeProblem(role, intent.scope);
    if (problem !== undefined) throw new AccessApiError('validation_failed', problem, { param: 'scope' });
    if (intent.scope.workspaceId !== undefined) assertWorkspaceOpen(intent.scope.workspaceId, 'scope.workspaceId');
    if (intent.expiresAt !== undefined && intent.expiresAt !== null && intent.expiresAt <= now) {
      throw new AccessApiError('validation_failed', 'an assignment ends in the future', { param: 'expiresAt' });
    }
    if (source !== 'idp') {
      assertActorCovers(grantsForIntents({ ...existingUser(userId), status: 'active' }, [intent], vs, now), userId, `assigning ${intent.role} needs every grant it confers`);
      assertOwnRoleWithinStanding(userId, intent);
    }
  }

  /**
   * Nobody gives themselves a role for longer than they can vouch for it, or a
   * recorded last day would not bind anyone who may change roles. The roles they
   * held when the write began that last until the new end must already cover it,
   * so shortening a role, stepping down in one write and adding a role within
   * their end all pass, and a role that outlasts it does not. The subset rule has
   * no time in it, so giving a role to someone else is not limited this way: an
   * end bounds the holder's own access, not what they delegate.
   */
  function assertOwnRoleWithinStanding(userId: string, intent: RoleAssignmentIntent): void {
    if (actor.kind === 'system' || principalUserId(actor) !== userId) return;
    const ends = intent.expiresAt ?? null;
    const lasting = [...atStart(IDENTITY_KINDS.assignment).values()]
      .map(assignmentFromEntity)
      .filter((held) => held.userId === userId && (held.expiresAt === null || (ends !== null && held.expiresAt >= ends)));
    const person: UserRecord = { ...existingUser(userId), status: 'active' };
    if (!isGrantSubset(grantsForIntents(person, [intent], vs, now), grantsFor(person, lasting, vs, now), { targetUserId: userId, actorUserId: userId })) {
      throw grantNotPermitted(`you cannot give yourself ${intent.role} for longer than your own roles last; someone else must extend it`);
    }
  }

  /**
   * The workspace's status as this transaction leaves it, or undefined when
   * there is no such workspace. The Default workspace exists whether or not
   * anyone has written it, so past this transaction's own writes the state
   * answers, not the stored entities.
   */
  function workspaceStatus(workspaceId: string): string | undefined {
    const key = entityRecordId({ namespace: WORKSPACES_NAMESPACE, kind: WORKSPACE_KIND.kind, id: workspaceId });
    return staged.has(key) ? (staged.get(key)?.status ?? undefined) : vs.workspaces.get(workspaceId)?.status;
  }

  function assertWorkspaceOpen(workspaceId: string, param: string): void {
    const status = workspaceStatus(workspaceId);
    if (status === undefined) throw new AccessApiError('unknown_workspace', `no workspace ${workspaceId}`, { param });
    if (status === 'archived') throw new AccessApiError('workspace_archived', 'an archived workspace gains no roles; restore it first', { param });
  }

  /**
   * An assignment its provider synchronises at every sign-in is the
   * provider's to write, except in a workspace archived where the
   * transaction began or as it leaves it: no provider grants a role there
   * (archiving clears the workspace's bindings in the same commit, and a
   * sign-in maps no archived workspace), so archiving removes it with every
   * other role held there, and a restore clears any left behind.
   */
  let providerWriting: string | null = null;
  const providersOwn = (assignment: RoleAssignment) => providerWriting !== null && assignment.source === 'idp' && assignment.providerId === providerWriting;
  function assertNotIdpLocked(assignment: RoleAssignment): void {
    if (actor.kind === 'system' || providersOwn(assignment) || assignment.source !== 'idp' || assignment.providerId === null) return;
    const workspaceId = assignment.scope.workspaceId;
    if (workspaceId !== undefined && (vs.workspaces.get(workspaceId)?.status === 'archived' || workspaceStatus(workspaceId) === 'archived')) return;
    if (options.providerSync(assignment.providerId) === 'on_login') {
      throw new AccessApiError('role_managed_by_idp', `the ${assignment.role} assignment is synchronised from ${assignment.providerId}; change it there`);
    }
  }

  function assertFirstAccountExists(): void {
    if (!firstAccountExists(identity.users(), assignments, SUPER_ROLE, now)) {
      const recovery = actor.kind === 'master' ? 'create the first Owner account' : 'ask the master-key holder to create the first Owner account';
      throw new AccessApiError('first_account_required', `${recovery} before issuing or accepting invitations`);
    }
  }

  const identity: FoundationIdentityTx = {
    user,
    users: () => all(IDENTITY_KINDS.user).map(userFromEntity),
    assignments,
    links: (userId) => all(IDENTITY_KINDS.link).map(linkFromEntity).filter((link) => userId === undefined || link.userId === userId),
    linkBySubject(issuer, subject) {
      const key = identityLinkUniqueKey(issuer, subject);
      const entity = all(IDENTITY_KINDS.link).find((candidate) => candidate.uniqueKey === key);
      return entity === undefined ? undefined : linkFromEntity(entity);
    },
    settings: () => settingsFromBody(current(IDENTITY_KINDS.settings, SETTINGS_ID)?.body),
    credential(userId) {
      const entity = current(IDENTITY_KINDS.credential, userId);
      return entity === undefined ? undefined : credentialFromEntity(entity);
    },
    invite(inviteId) {
      const entity = current(IDENTITY_KINDS.invite, inviteId);
      return entity === undefined ? undefined : inviteFromEntity(entity);
    },
    grantsAsIfActive,

    createUser(draft) {
      if (draft.via === 'invite') {
        // Check before the invitee can supply their own prerequisite role.
        assertFirstAccountExists();
        requiresFirstAccount = true;
      }
      assertEmailFree(draft.email, draft.emailVerified, null);
      if (draft.id !== undefined && user(draft.id) !== undefined) throw new AccessApiError('unique_conflict', `user ${draft.id} already exists`);
      const record: UserRecord = {
        id: draft.id ?? newEntityId('usr', now),
        email: draft.email,
        emailVerified: draft.emailVerified,
        displayName: draft.displayName,
        status: 'active',
        statusChangedAt: null,
        statusChangedBy: null,
        breakGlass: draft.breakGlass ?? false,
        authEpoch: 0,
        via: draft.via,
        createdAt: now,
        createdBy: options.actorRef,
      };
      writeUser(undefined, record);
      return record;
    },

    updateUser(userId, change) {
      const before = existingUser(userId);
      const after = change(before);
      if (after.email !== before.email || (after.emailVerified && !before.emailVerified)) assertEmailFree(after.email, after.emailVerified, userId);
      writeUser(before, after);
      return after;
    },

    assertMayActOn(userId) {
      existingUser(userId);
      assertActorCovers(grantsAsIfActive(userId), userId, 'acting on this user needs every grant they hold');
    },

    clearForDeprovision(userId) {
      const target = existingUser(userId);
      if (target.status !== 'deprovisioned') throw new Error('deprovision the user before clearing what they held');
      for (const assignment of assignments(userId)) {
        touchedUsers.add(userId);
        remove(IDENTITY_KINDS.assignment, assignment.id);
      }
      for (const link of identity.links(userId)) {
        if (link.status !== 'deprovisioned') identity.putLink({ ...link, status: 'deprovisioned' });
      }
    },

    setStatus(userId, status) {
      const before = existingUser(userId);
      if (before.status === status) return;
      if (before.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'a deprovisioned user is terminal');
      // Rule 5: acting on someone needs everything they hold, judged as if
      // they were active, so a disabled admin is revived only by an equal.
      assertActorCovers(grantsAsIfActive(userId), userId, 'acting on this user needs every grant they hold');
      const after: UserRecord = {
        ...before,
        status,
        statusChangedAt: now,
        statusChangedBy: options.actorRef,
        // Any change of standing ends every session and the reset link.
        authEpoch: before.authEpoch + 1,
        // In the same write, since a deprovisioned record is terminal and no
        // later write in the transaction may change it: whoever leaves is no
        // longer anyone's way back in.
        ...(status === 'deprovisioned' ? { breakGlass: false } : {}),
      };
      writeUser(before, after);
    },

    bumpAuthEpoch(userId) {
      const before = existingUser(userId);
      const authEpoch = before.authEpoch + 1;
      writeUser(before, { ...before, authEpoch });
      return authEpoch;
    },

    putAssignment(userId, intent, assignOptions) {
      const target = existingUser(userId);
      if (target.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'a deprovisioned user holds no roles');
      assertAssignmentRules(userId, intent, assignOptions.source);
      const providerId = assignOptions.source === 'idp' ? (assignOptions.providerId ?? null) : null;
      if (assignOptions.source === 'idp' && providerId === null) throw new Error('an identity provider\'s assignment names its provider');
      const uniqueKey = assignmentUniqueKey(userId, intent.role, intent.scope, providerId);
      // The same role at the same scope, from the same source, is rewritten in place.
      const previous = assignments(userId).find((assignment) => sameAssignmentSlot(assignment, intent.role, intent.scope, providerId));
      if (previous !== undefined) assertNotIdpLocked(previous);
      const record: RoleAssignment = {
        id: previous?.id ?? newEntityId('rol', now),
        userId: userId as UserId,
        role: intent.role,
        scope: intent.scope,
        source: assignOptions.source,
        providerId,
        expiresAt: intent.expiresAt ?? null,
        createdAt: previous?.createdAt ?? now,
        createdBy: previous?.createdBy ?? options.actorRef,
      };
      touchedUsers.add(userId);
      stage(IDENTITY_KINDS.assignment, record.id, assignmentBody(record), { uniqueKey, parentId: userId, status: null });
      return record.id;
    },

    asProvider(providerId, run) {
      providerWriting = providerId;
      try {
        return run();
      } finally {
        providerWriting = null;
      }
    },
    removeAssignment(assignmentId) {
      const entity = current(IDENTITY_KINDS.assignment, assignmentId);
      if (entity === undefined) throw new AccessApiError('not_found', `no role assignment ${assignmentId}`);
      const assignment = assignmentFromEntity(entity);
      assertNotIdpLocked(assignment);
      // Removing is held to the same rule as granting: nobody demotes someone
      // out of authority they could not have handed out themselves.
      if ((assignment.source !== 'idp' || actor.kind !== 'system') && !providersOwn(assignment)) {
        const target = user(assignment.userId);
        if (target !== undefined) {
          assertActorCovers(grantsForIntents({ ...target, status: 'active' }, [{ role: assignment.role, scope: assignment.scope }], vs, now), assignment.userId, `removing ${assignment.role} needs every grant it confers`);
        }
      }
      touchedUsers.add(assignment.userId);
      remove(IDENTITY_KINDS.assignment, assignmentId);
    },

    setCredential(credential) {
      touchedUsers.add(credential.userId);
      stage(IDENTITY_KINDS.credential, credential.userId, credentialBody(credential), { uniqueKey: null, parentId: null, status: null });
    },

    putLink(link) {
      stage(IDENTITY_KINDS.link, link.id, linkBody(link), { uniqueKey: identityLinkUniqueKey(link.issuer, link.subject), parentId: link.userId, status: link.status });
    },

    removeLink(linkId) {
      remove(IDENTITY_KINDS.link, linkId);
    },

    putInvite(invite) {
      if (invite.status !== 'revoked') {
        assertFirstAccountExists();
        requiresFirstAccount = true;
      }
      if (invite.status === 'pending') {
        for (const intent of invite.assignments) if (intent.scope.workspaceId !== undefined) assertWorkspaceOpen(intent.scope.workspaceId, 'target.workspaceId');
      }
      stage(IDENTITY_KINDS.invite, invite.id, inviteBody(invite), { uniqueKey: null, parentId: null, status: invite.status });
    },

    putSettings(settings) {
      const before = settingsFromBody(current(IDENTITY_KINDS.settings, SETTINGS_ID)?.body);
      if (settings.sessionEpoch < before.sessionEpoch) throw new Error('sessionEpoch only grows');
      stage(IDENTITY_KINDS.settings, SETTINGS_ID, settingsBody(settings), { uniqueKey: null, parentId: null, status: null });
    },

    finalize() {
      // Later writes in this plan must not leave an issuance or acceptance
      // ownerless either. Revocation and bootstrap remain recovery paths.
      if (requiresFirstAccount) assertFirstAccountExists();
      if (touchedUsers.size === 0) return;
      for (const userId of touchedUsers) {
        const record = user(userId);
        if (record === undefined || !record.breakGlass || record.status === 'deprovisioned') continue;
        const holdsSuper = assignments(userId).some((assignment) => isLastingSuperAssignment(assignment, SUPER_ROLE));
        if (!holdsSuper) throw new AccessApiError('validation_failed', `emergency sign-in (breakGlass) is for holders of the ${SUPER_ROLE} role`, { param: 'breakGlass' });
        // A credential is out of the snapshot, so it is known only when the
        // mutation prefetched or staged it. Turning break-glass on must know
        // it (its routes prefetch it), and there an absent one is no password;
        // otherwise only a known credential without one is refused.
        const credential = identity.credential(userId);
        const turnedOn = base.identity.users.get(userId)?.breakGlass !== true;
        if (credential === undefined ? turnedOn : credential.password === null) {
          throw new AccessApiError('validation_failed', 'emergency sign-in (breakGlass) needs a password: it is the sign-in that works when the identity provider does not', { param: 'breakGlass' });
        }
      }
      if (actor.kind === 'master') return;
      const baseUsers = base.identity.users;
      // An active lasting holder this plan did not touch holds before and after
      // it alike, so nothing here can leave the install without one: found, the
      // count of everyone (which reads every person) is not needed.
      for (const [id, record] of baseUsers) {
        if (touchedUsers.has(id) || record.status !== 'active') continue;
        if ((base.identity.assignments.get(id) ?? []).some((assignment) => isLastingSuperAssignment(assignment, SUPER_ROLE))) return;
      }
      const before = lastingSuperHolders((id) => baseUsers.get(id), (id) => base.identity.assignments.get(id) ?? [], baseUsers.keys());
      if (before === 0) return;
      const after = lastingSuperHolders(user, assignments, identity.users().map((record) => record.id));
      if (after === 0) throw new AccessApiError('last_admin', `this would leave nobody active holding the ${SUPER_ROLE} role without an end date; the master key can still make this change`);
    },
  };
  return identity;
}

/** `AccessTx.identity`, the subset a workspaces plan sees, over the foundation's identity writes. */
export function identityTxView(identity: FoundationIdentityTx): AccessTx['identity'] {
  return {
    assignments: {
      // A copy, so nothing a plan does to the list reaches the transaction's index.
      list: (userId: UserId) => [...identity.assignments(userId)],
      remove: (assignmentId) => identity.removeAssignment(assignmentId),
    },
    invites: {
      revoke(inviteId) {
        const invite = identity.invite(inviteId);
        if (invite?.status === 'pending') identity.putInvite({ ...invite, status: 'revoked' });
      },
    },
  };
}
