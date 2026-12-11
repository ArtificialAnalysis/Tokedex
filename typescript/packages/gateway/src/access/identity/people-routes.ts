// `/control/v1` for people: the user directory and its administration,
// invites, the account's own profile, sign-in settings and the identity
// providers (read-only).
//
// Every route sits behind the single gate, which resolved the principal,
// picked the body case, applied session-only and step-up, and authorized the
// row's resource with the extractors below. What the gate cannot know is
// checked here, in the transaction, by the foundation's identity rules:
//
//   - the subset rule on every act: nobody assigns, removes, invites into or
//     acts on authority they do not hold (an admin cannot disable, reset or
//     demote an owner);
//   - resolve-then-authorize: a user or invite outside a scoped principal's
//     reach is the 404 an unknown one is;
//   - scoped administration reaches role assignments inside its scope and
//     nothing else; every terminal or credential-issuing act (reset links,
//     unlinking, deprovisioning, signing someone out everywhere) is
//     install-scope, session-only and stepped-up by its row;
//   - sessions and identities of other people are shown only to an
//     install-scope reader of the directory.

import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { EphemeralRecord } from '@tokedex/ports';
import { computeVerifier } from '../../auth/credential-verifier.js';
import {
  ADMIN_GRADE_INVITE_MAX_TTL_MS,
  AccessApiError,
  PENDING_PRINCIPAL_ID,
  SSO_FRESHNESS_MS,
  STEP_UP_WINDOW_MS,
  firstAccountExists,
  identityTier,
  identityUnlinkDecision,
  invalid,
  isAdminGrade,
  isEntityId,
  isGrantSubset,
  isInteractiveSession,
  isPersonalAccessToken,
  isRecord,
  iso,
  isoOrNull,
  jsonBody,
  keyResource,
  liveSecrets,
  newEntityId,
  onlyFields,
  principalAllows,
  principalUserId,
  scopeFilterAdmits,
  send,
  tierActiveUsers,
  type AccessKeyRecord,
  type AdminGradeClassifier,
  type AuthzResource,
  type ControlPrincipal,
  type GrantScope,
  type IdentityTier,
  type KeyOwner,
  type ParsedInviteTarget,
  type RoleAssignment,
  type RoleAssignmentIntent,
  type RoleScope,
  type RouteGuard,
  type ScopeFilterResult,
  type UserId,
  type UserRecord,
} from '../contract/index.js';
import { gateDecision, type AdminGradeResolver, type GateResourceResolver, type GateResourceResolvers } from '../control-gate.js';
import { userGrants } from '../principal-grants.js';
import { actorRef, type FoundationAccessTx } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { userReachWitness } from '../user-reach.js';
import {
  SUPER_ROLE,
  assignmentsAreAdminGrade,
  grantsForIntents,
  inviteTargets,
  parseInviteTarget,
  roleScopeResource,
  secretHolderStanding,
  syntheticActiveUser,
  userInScope,
  worksInWorkspace,
} from '../workspaces/index.js';
import type { UserActivity } from './activity.js';
import { credentialRef, inviteRef, type IdentityContext } from './context.js';
import {
  INVITE_DEFAULT_TTL_HOURS,
  INVITE_MAX_TTL_HOURS,
  RESET_DEFAULT_TTL_MINUTES,
  RESET_MAX_TTL_MINUTES,
  RESET_MIN_TTL_MINUTES,
  inviteState,
  inviteUrl,
  inviterRefOf,
  mintInviteToken,
  mintResetToken,
  resetUrl,
} from './invites.js';
import { OIDC_TEST_KIND } from './oidc/provision.js';
import { keysOf, offboardingPlanFor, parseDecisions, planRows, type KeyHoldings } from './offboarding.js';
import { assertPasswordAcceptable } from './password-policy.js';
import {
  SETTINGS_BOUNDS,
  identityLinkUniqueKey,
  inviteFromEntity,
  normalizeDisplayName,
  normalizeEmail,
  parseRoleIntent,
  parseRoleScope,
  linkFromEntity,
  sameScope,
  type IdentitySettings,
  type StoredInvite,
} from './records.js';
import { boundAuthEpoch } from './sessions.js';
import { effectiveActive, type ScimUserRecord } from '../scim/records.js';
import { holdsAddress } from '../scim/ownership.js';
import { assertNotScimManaged, scimManagement, scimRecordsIn } from '../scim/scim-tx.js';
import { completeSignIn } from './sign-in.js';

export const SHOWN_ONCE_LINK = 'This link is shown once and works once. Send it over a channel you trust.';

const V1 = '/control/v1';
const LIST_DEFAULT = 50;
const LIST_MAX = 200;

function requirementNames(guard: RouteGuard['permission']): readonly string[] {
  if (typeof guard === 'string') return [guard];
  return ('anyOf' in guard ? guard.anyOf : guard.allOf).flatMap(requirementNames);
}

/** What a role-assignment write that changes one end in its place would also remove there (`rolesAlsoRemoved`). */
interface RolesAlsoRemoved {
  readonly hidden: boolean;
  readonly refused: ReadonlySet<string>;
}

/** What `assignmentChangeable` asks of the person in view, each answered at most once per view. */
interface ChangeContext {
  /** Whether the person holds administrative authority. */
  readonly adminGrade: () => boolean;
  readonly alsoRemoved: (scope: RoleScope) => RolesAlsoRemoved;
}

export interface PeopleRoutes {
  readonly resources: GateResourceResolvers<'user' | 'invite' | 'invite_body'>;
  /** Answers the gate's step-up question for the people rows that depend on their target, by the classifier each row names. */
  readonly adminGrade: Readonly<Record<AdminGradeClassifier, AdminGradeResolver>>;
  /** For the gate: an IdP-linked person's tokens need a recent authoritative sign-in. */
  personalTokenFresh(userId: string, model: AccessModel): Promise<boolean>;
}

/** The identity tier `/control/v1/features` reports. */
export async function identityTierOf(ctx: IdentityContext): Promise<IdentityTier> {
  const facts = { activeUsers: tierActiveUsers(ctx.service.model().identity.users.values()), pendingInvites: 0, ssoProviders: ctx.clients.size };
  // The invites are a store read, and can only lift a tier that would otherwise be solo.
  const decided = identityTier(facts);
  if (decided !== 'solo') return decided;
  const vs = ctx.service.model().snapshot.workspaces;
  const pending = (await ctx.liveInvites()).filter((invite) => inviteState(invite, vs, ctx.now()) === 'pending').length;
  return identityTier({ ...facts, pendingInvites: pending });
}

/** `places` of a role-assignment write: where it replaces the caller's roles, the organisation (`{}`) or a workspace. */
function parsePlaces(raw: unknown): readonly RoleScope[] {
  if (!Array.isArray(raw) || raw.length > 64) throw invalid('places', 'places is a list of at most 64 { workspaceId? }');
  return raw.map((place, index) => parseRoleScope(place, `places[${index}]`));
}

/** `expected` of a role-assignment write: the roles it replaces as its caller read them, by id and end. */
function parseExpected(raw: unknown): ReadonlyMap<string, number | null> {
  if (!Array.isArray(raw) || raw.length > 256) throw invalid('expected', 'expected is a list of at most 256 { id, expiresAt }');
  const roles = new Map<string, number | null>();
  for (const [index, entry] of raw.entries()) {
    const param = `expected[${index}]`;
    if (!isRecord(entry)) throw invalid(param, `${param} must be an object`);
    onlyFields(entry, ['id', 'expiresAt'], param);
    if (typeof entry['id'] !== 'string') throw invalid(`${param}.id`, `${param}.id must be a string`);
    const ends = entry['expiresAt'] ?? null;
    const at = ends === null ? null : typeof ends === 'string' ? Date.parse(ends) : Number.NaN;
    if (at !== null && !Number.isFinite(at)) throw invalid(`${param}.expiresAt`, `${param}.expiresAt must be an ISO-8601 time or null`);
    roles.set(entry['id'], at);
  }
  return roles;
}

/** Whether these are the roles `expected` names, each with the end it names. */
function sameRoles(assignments: readonly RoleAssignment[], expected: ReadonlyMap<string, number | null>): boolean {
  return assignments.length === expected.size && assignments.every((assignment) => expected.has(assignment.id) && expected.get(assignment.id) === assignment.expiresAt);
}

export function registerPeopleRoutes(app: Hono, ctx: IdentityContext): PeopleRoutes {
  const { service } = ctx;
  const principalOf = (c: Context): ControlPrincipal => gateDecision(c).principal;
  const mutateOptions = () => ({ requestId: randomUUID() });

  // ── Scope ────────────────────────────────────────────────────────────────

  /**
   * Whether a statement of the principal holding one of `permissions` reaches
   * this user, and a resource that statement covers (the gate re-checks the
   * requirement against it). `userInScope` decides who a scope reaches.
   */
  function userWitness(principal: ControlPrincipal, user: UserRecord, permissions: readonly string[], model: AccessModel): AuthzResource | undefined {
    return userReachWitness(principal, user, permissions, model.snapshot.workspaces, ctx.now());
  }

  function userVisibleIn(filter: ScopeFilterResult, user: UserRecord, model: AccessModel): boolean {
    if (filter.kind === 'all') return true;
    if (filter.kind === 'none') return false;
    const now = ctx.now();
    return filter.filters.some((scope) => userInScope(user, scope as GrantScope, model.snapshot.workspaces, now));
  }

  /** Install-scope `users.read`: the only reader shown other people's sessions and identities. */
  function readsEveryone(principal: ControlPrincipal): boolean {
    return principalAllows(principal, 'users.read', {});
  }

  /** The assignments a reader may see: those whose scope its `users.read` reaches. */
  function visibleAssignments(principal: ControlPrincipal, assignments: readonly RoleAssignment[]): readonly RoleAssignment[] {
    if (readsEveryone(principal)) return assignments;
    return assignments.filter((assignment) => principalAllows(principal, 'users.read', roleScopeResource(assignment.scope)));
  }

  /**
   * What a reader is shown of a person's roles: all of their own, otherwise
   * the visible ones. The directory's role filter matches only these, so it
   * cannot answer for a role the view hides.
   */
  function assignmentsShown(principal: ControlPrincipal, user: UserRecord, model: AccessModel, self: boolean): readonly RoleAssignment[] {
    const all = ctx.assignments(user.id, model);
    return self ? all : visibleAssignments(principal, all);
  }

  function manages(principal: ControlPrincipal, assignment: Pick<RoleAssignment, 'scope'>): boolean {
    return principalAllows(principal, 'users.manage', roleScopeResource(assignment.scope));
  }

  /**
   * The admin keys a change to someone's roles stops, among those the caller
   * may read: keys whose secret the person holds that now stop sooner than
   * they did (`secretHolderStanding`), at once or when a role the change
   * leaves them ends. The caller is the transaction's actor, not the
   * principal the gate resolved: when a commit lands while the write waits,
   * the plan runs as the caller judged again, who may read less.
   */
  function adminKeysStopping(tx: FoundationAccessTx, userId: string): readonly Record<string, unknown>[] {
    const reader = tx.actor;
    if (reader.kind === 'system') return [];
    const vs = tx.snapshot().workspaces;
    const stopsAt = (record: AccessKeyRecord, user: UserRecord | undefined, assignments: readonly RoleAssignment[]): number => {
      const standing = secretHolderStanding(record, user, assignments, vs, tx.now);
      return standing.suspended !== null ? tx.now : Math.min(standing.accessEndsAtMs ?? Infinity, record.expiresAt ?? Infinity);
    };
    const stopping: Record<string, unknown>[] = [];
    for (const record of tx.keys.list({ type: 'management', heldByUserId: userId })) {
      if (isPersonalAccessToken(record) || record.status !== 'active' || (record.expiresAt !== null && record.expiresAt <= tx.now)) continue;
      if (!principalAllows(reader, 'management_keys.read', keyResource(record.owner))) continue;
      const before = stopsAt(record, vs.users.get(userId), vs.assignments.get(userId) ?? []);
      const after = stopsAt(record, tx.users.user(userId), tx.users.assignments(userId));
      if (after < before) stopping.push({ keyId: record.keyId, name: record.name, workspaceId: record.owner.workspaceId, stopsAt: iso(after) });
    }
    return stopping.sort((left, right) => (String(left['keyId']) < String(right['keyId']) ? -1 : 1));
  }

  /**
   * The provider that provisions this person over SCIM: `idpActive` is what it
   * says, `localHold` an administrator's Disable it does not undo, and
   * `removed` that it deleted them; null when no provider pushes them.
   */
  function managedByView(userId: string, model: AccessModel): Record<string, unknown> | null {
    const record = scimManagement(model.entities, userId);
    return record === undefined ? null : { providerId: record.providerId, recordId: record.id, idpActive: record.idpActive, localHold: record.localHold, removed: record.state === 'tombstoned' };
  }

  /** `activity`, when given, is the person's sign-in activity read already, so the view reads nothing more. */
  async function userView(principal: ControlPrincipal, user: UserRecord, options: { readonly self: boolean; readonly activity?: UserActivity }): Promise<Record<string, unknown>> {
    const model = service.model();
    const everything = options.self || readsEveryone(principal);
    const activity = everything ? options.activity ?? await ctx.activity.read(user.id) : undefined;
    const shown = assignmentsShown(principal, user, model, options.self);
    let adminGrade: boolean | undefined;
    const alsoRemoved = new Map<string, RolesAlsoRemoved>();
    const person: ChangeContext = {
      adminGrade: () => (adminGrade ??= userAdminGrade(user.id)),
      alsoRemoved: (scope) => {
        const place = scope.workspaceId ?? '';
        const known = alsoRemoved.get(place) ?? rolesAlsoRemoved(principal, user, shown, model, scope);
        alsoRemoved.set(place, known);
        return known;
      },
    };
    return {
      object: 'user',
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      displayName: user.displayName,
      status: user.status,
      statusChangedAt: isoOrNull(user.statusChangedAt),
      breakGlass: user.breakGlass,
      via: user.via,
      createdAt: isoOrNull(user.createdAt),
      createdBy: user.createdBy,
      managedBy: managedByView(user.id, model),
      ...administration(principal, user),
      assignments: shown.map((assignment) => ({
        id: assignment.id,
        role: assignment.role,
        scope: assignment.scope,
        source: assignment.source,
        providerId: assignment.providerId,
        expiresAt: isoOrNull(assignment.expiresAt),
        createdAt: isoOrNull(assignment.createdAt),
        changeable: assignmentChangeable(principal, user, assignment, model, person),
      })),
      // Identities name the provider and its host, never the subject.
      ...(everything
        ? {
            identities: ctx.links(user.id, model).map((link) => ({ id: link.id, providerId: link.providerId, issuerHost: new URL(link.issuer).host, linkedAt: isoOrNull(link.linkedAt), status: link.status })),
            lastSignInAt: isoOrNull(activity?.lastSignInAt ?? null),
            lastSignInMethod: activity?.lastSignInMethod ?? null,
          }
        : {}),
    };
  }

  function existingUser(userId: string): UserRecord {
    const user = service.model().identity.users.get(userId);
    if (user === undefined) throw new AccessApiError('not_found', 'not found');
    return user;
  }

  /** Rule 5: acting on someone needs everything they hold, as if they were active. */
  function actsOn(principal: ControlPrincipal, user: UserRecord): boolean {
    if (principal.kind === 'master') return true;
    const held = userGrants({ ...user, status: 'active' }, service.model(), ctx.now());
    return isGrantSubset(held, principal.grants, { targetUserId: user.id, actorUserId: principalUserId(principal) });
  }

  /** Rule 5, outside a transaction. */
  function assertActsOn(principal: ControlPrincipal, user: UserRecord): void {
    if (!actsOn(principal, user)) throw new AccessApiError('grant_not_permitted', 'acting on this user needs every grant they hold');
  }

  /**
   * What this principal may do to this person, as the routes that act on
   * them decide. Every one is install-scope and held to rule 5, so a
   * workspace admin acts on nobody here, and an org Admin on no Owner.
   * `manageable`: rename, disable and enable them, which on someone holding
   * administrative authority only a session may do. `signInManageable`:
   * besides, create a reset link, end their sessions, unlink their
   * identities and offboard them, which only a session may do at all, never
   * a key, one signed in to the dashboard included.
   */
  function administration(principal: ControlPrincipal, user: UserRecord): { readonly manageable: boolean; readonly signInManageable: boolean } {
    if (!principalAllows(principal, 'users.manage', {}) || !actsOn(principal, user)) return { manageable: false, signInManageable: false };
    const session = isInteractiveSession(principal);
    return { manageable: session || !userAdminGrade(user.id), signInManageable: session };
  }

  /** A role its identity provider keeps in sync at every sign-in: the provider's to change, which a manual replacement leaves alone. */
  function providerSynced(assignment: RoleAssignment): boolean {
    return assignment.source === 'idp' && ctx.providers.find((provider) => provider.id === assignment.providerId)?.roleMapping.sync === 'on_login';
  }

  /** The subset rule on one role: assigning or removing it needs every grant it confers on the person. */
  function coversRole(principal: ControlPrincipal, user: UserRecord, assignment: Pick<RoleAssignment, 'role' | 'scope'>, model: AccessModel): boolean {
    if (principal.kind === 'master') return true;
    const conferred = grantsForIntents({ ...user, status: 'active' }, [{ role: assignment.role, scope: assignment.scope }], model.snapshot.workspaces, ctx.now());
    return isGrantSubset(conferred, principal.grants, { targetUserId: user.id, actorUserId: principalUserId(principal) });
  }

  /**
   * What a `PUT …/role-assignments` that changes one end, naming that role's
   * place (`places`) and keeping the rest there as this principal is shown
   * them, does to the person's other roles there. The route replaces every
   * role the principal manages in that place, so it also removes each one
   * there the principal is not shown (`hidden`: the body could not keep it),
   * and each there that has ended, since it takes no past end back; `refused`
   * are the ended ones the subset rule would not let it remove.
   */
  function rolesAlsoRemoved(principal: ControlPrincipal, user: UserRecord, shown: readonly RoleAssignment[], model: AccessModel, scope: RoleScope): RolesAlsoRemoved {
    const now = ctx.now();
    const shownIds = new Set(shown.map((assignment) => assignment.id));
    const replaced = ctx.assignments(user.id, model).filter((assignment) => sameScope(assignment.scope, scope) && manages(principal, assignment) && !providerSynced(assignment));
    return {
      hidden: replaced.some((assignment) => !shownIds.has(assignment.id)),
      refused: new Set(replaced.filter((assignment) => assignment.expiresAt !== null && assignment.expiresAt <= now && !coversRole(principal, user, assignment, model)).map((assignment) => assignment.id)),
    };
  }

  /**
   * Whether this principal may change when this assignment ends through
   * `PUT /users/:id/role-assignments` naming its place, keeping the person's
   * other roles there as it is shown them, as that route decides: its
   * `users.manage` reaches the person and covers the assignment's scope, it
   * holds every grant the role confers there, the write removes no role
   * there it is not shown and no ended role there it could not remove
   * (`rolesAlsoRemoved`), and on someone holding administrative authority,
   * or for a role that confers it, it is a signed-in session. An identity
   * provider's role is the provider's to change (a manual write beside it
   * adds a second assignment rather than changing it). Nor is a manual role
   * beside a provider's grant of the same role at the same place offered: the
   * route finds a role by what it is and where, so a new end that matches the
   * provider's leaves this one as it was. `person` answers what the view asks
   * of the person once.
   */
  function assignmentChangeable(principal: ControlPrincipal, user: UserRecord, assignment: RoleAssignment, model: AccessModel, person: ChangeContext): boolean {
    if (assignment.source === 'idp') return false;
    if (ctx.assignments(user.id, model).some((other) => other.id !== assignment.id && other.role === assignment.role && sameScope(other.scope, assignment.scope))) return false;
    if (!manages(principal, assignment) || userWitness(principal, user, ['users.manage'], model) === undefined) return false;
    if (!coversRole(principal, user, assignment, model)) return false;
    const rest = person.alsoRemoved(assignment.scope);
    if (rest.hidden || [...rest.refused].some((id) => id !== assignment.id)) return false;
    return isInteractiveSession(principal) || !(person.adminGrade() || intentsAdminGrade([{ role: assignment.role, scope: assignment.scope }]));
  }

  // ── Gate extractors ──────────────────────────────────────────────────────

  const userResource: GateResourceResolver = ({ params, principal, row, model }) => {
    const user = model.identity.users.get(params['userId'] ?? '');
    if (user === undefined) return undefined;
    const guard = row.guard !== undefined && !('byBody' in row.guard) ? row.guard : undefined;
    const wanted = guard === undefined ? ['users.read'] : requirementNames(guard.permission).filter((name) => name.startsWith('users.'));
    return userWitness(principal, user, wanted, model) ?? { userId: user.id };
  };

  const inviteResource: GateResourceResolver = async ({ params }) => (await ctx.readInvite(params['inviteId'] ?? ''))?.resource;

  function parseTarget(raw: unknown, principal: ControlPrincipal): ParsedInviteTarget {
    if (raw === undefined) throw invalid('target', 'target is required');
    return parseInviteTarget(raw as never, principal, service.model().snapshot.workspaces, ctx.now());
  }

  const inviteBodyResource: GateResourceResolver = ({ body, principal }) => parseTarget(isRecord(body) ? body['target'] : undefined, principal).resource;

  function intentsAdminGrade(intents: readonly RoleAssignmentIntent[]): boolean {
    return assignmentsAreAdminGrade(intents, service.model().snapshot.workspaces, ctx.now());
  }

  function userAdminGrade(userId: string): boolean {
    const user = service.model().identity.users.get(userId);
    if (user === undefined) return false;
    const model = service.model();
    return isAdminGrade(userGrants({ ...user, status: 'active' }, model, ctx.now()));
  }

  // ── Directory ────────────────────────────────────────────────────────────

  app.get('/users', async (c) => {
    const decision = gateDecision(c);
    const query = new URL(c.req.url).searchParams;
    const model = service.model();
    const rawLimit = query.get('limit');
    const requestedLimit = rawLimit === null || rawLimit === '' ? LIST_DEFAULT : Number(rawLimit);
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) throw invalid('limit', 'limit must be a positive integer');
    const limit = Math.min(LIST_MAX, requestedLimit);
    const status = query.get('status');
    const q = query.get('q')?.toLowerCase();
    const role = query.get('role');
    const after = query.get('after');
    const workspaceId = query.get('workspaceId');
    const filter = decision.listFilter ?? { kind: 'none' as const };
    const now = ctx.now();
    const rows = [...model.identity.users.values()]
      .filter((user) => userVisibleIn(filter, user, model))
      .filter((user) => status === null || user.status === status)
      .filter((user) => workspaceId === null || worksInWorkspace(user, workspaceId, model.snapshot.workspaces, now))
      .filter((user) => q === undefined || user.email.includes(q) || user.displayName.toLowerCase().includes(q))
      .filter((user) => role === null || assignmentsShown(decision.principal, user, model, principalUserId(decision.principal) === user.id).some((assignment) => assignment.role === role))
      .filter((user) => after === null || user.id > after)
      .sort((left, right) => (left.id < right.id ? -1 : 1));
    const page = rows.slice(0, limit);
    const data = await Promise.all(page.map((user) => userView(decision.principal, user, { self: principalUserId(decision.principal) === user.id })));
    const next = rows.length > limit ? page.at(-1)?.id ?? null : null;
    return send(c, { object: 'list', data, page: { next, hasMore: next !== null, limit } });
  });

  app.get('/users/:userId', async (c) => {
    const principal = principalOf(c);
    const user = existingUser(c.req.param('userId'));
    return send(c, await userView(principal, user, { self: principalUserId(principal) === user.id }));
  });

  app.patch('/users/:userId', async (c) => {
    const decision = gateDecision(c);
    const principal = decision.principal;
    const userId = c.req.param('userId');
    existingUser(userId);
    const body = await jsonBody(c);
    if (decision.caseName === 'break_glass') {
      onlyFields(body, ['breakGlass']);
      if (typeof body['breakGlass'] !== 'boolean') throw invalid('breakGlass', 'breakGlass must be a boolean');
      const breakGlass = body['breakGlass'];
      await service.mutate(principal, {
        action: 'user.update',
        resource: { type: 'user', id: userId },
        changedFields: ['breakGlass'],
        prefetch: [credentialRef(userId)],
        plan: (tx) => {
          tx.users.assertMayActOn(userId);
          // Break-glass is the sign-in that works when the provider does not; it is never one the provider manages.
          if (breakGlass) assertNotScimManaged(tx, userId, 'break-glass');
          tx.users.updateUser(userId, (user) => ({ ...user, breakGlass }));
        },
      }, mutateOptions());
      return send(c, await userView(principal, existingUser(userId), { self: false }));
    }
    onlyFields(body, ['displayName']);
    const displayName = body['displayName'] === undefined ? undefined : normalizeDisplayName(body['displayName']);
    await service.mutate(principal, {
      action: 'user.update',
      resource: { type: 'user', id: userId },
      changedFields: displayName === undefined ? [] : ['displayName'],
      plan: (tx) => {
        tx.users.assertMayActOn(userId);
        const user = tx.users.user(userId);
        if (user?.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'a deprovisioned user is terminal');
        if (displayName !== undefined && user?.displayName !== displayName) {
          assertNotScimManaged(tx, userId, 'their name');
          tx.users.updateUser(userId, (current) => ({ ...current, displayName }));
        }
      },
    }, { ...mutateOptions(), skipIfUnchanged: true });
    return send(c, await userView(principal, existingUser(userId), { self: false }));
  });

  app.put('/users/:userId/role-assignments', async (c) => {
    const principal = principalOf(c);
    const userId = c.req.param('userId');
    const target = existingUser(userId);
    if (target.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'a deprovisioned user holds no roles');
    const body = await jsonBody(c);
    onlyFields(body, ['assignments', 'places', 'expected']);
    if (!Array.isArray(body['assignments']) || body['assignments'].length > 64) throw invalid('assignments', 'assignments is a list of at most 64 { role, scope?, expiresAt? }');
    const now = ctx.now();
    const desired = body['assignments'].map((raw, index) => parseRoleIntent(raw, `assignments[${index}]`, now));
    const places = body['places'] === undefined ? undefined : parsePlaces(body['places']);
    const expected = body['expected'] === undefined ? undefined : parseExpected(body['expected']);
    // A scoped administrator replaces only the assignments its scope covers, and `places` only those in the places it names.
    for (const [index, place] of (places ?? []).entries()) {
      if (!manages(principal, { scope: place })) throw new AccessApiError('permission_denied', `places[${index}] is outside what this principal administers`, { permission: 'users.manage' });
    }
    for (const [index, intent] of desired.entries()) {
      if (!manages(principal, intent)) throw new AccessApiError('permission_denied', `assignments[${index}] is outside what this principal administers`, { permission: 'users.manage' });
      if (places !== undefined && !places.some((place) => sameScope(place, intent.scope))) throw invalid(`assignments[${index}]`, `assignments[${index}] is outside places`);
    }
    const replaced = (assignment: RoleAssignment) => manages(principal, assignment) && (places === undefined || places.some((place) => sameScope(place, assignment.scope)));
    const stopping = await service.mutate(principal, {
      action: 'user.roles_set',
      resource: { type: 'user', id: userId },
      changedFields: ['roleAssignments'],
      plan: (tx) => {
        const current = tx.users.assignments(userId);
        // Read in the write itself, so a change committed since the caller read the person is refused, on a retry too.
        if (expected !== undefined && !sameRoles(current.filter(replaced), expected)) {
          throw new AccessApiError('write_conflict', 'their roles there changed since they were read; read them again and retry');
        }
        for (const assignment of current) {
          if (!replaced(assignment)) continue;
          const wanted = desired.find((intent) => intent.role === assignment.role && sameScope(intent.scope, assignment.scope));
          if (wanted === undefined) {
            // The provider's own assignments are not in a manual replacement.
            if (providerSynced(assignment)) continue;
            tx.users.removeAssignment(assignment.id);
          }
        }
        for (const intent of desired) {
          const existing = current.filter((assignment) => assignment.role === intent.role && sameScope(assignment.scope, intent.scope));
          if (existing.some((assignment) => (assignment.expiresAt ?? null) === (intent.expiresAt ?? null))) continue;
          // A role an identity provider keeps in sync is the provider's to change.
          const synced = existing.find(providerSynced);
          if (synced !== undefined && !existing.some((assignment) => assignment.source !== 'idp')) {
            throw new AccessApiError('role_managed_by_idp', `${intent.role} is synchronised from ${synced.providerId}; change it there`);
          }
          tx.users.putAssignment(userId, intent, { source: 'manual' });
        }
        return adminKeysStopping(tx, userId);
      },
    }, { ...mutateOptions(), skipIfUnchanged: true });
    const view = await userView(principal, existingUser(userId), { self: false });
    return send(c, stopping.length === 0 ? view : { ...view, adminKeysStopping: stopping });
  });

  for (const [verb, status] of [['disable', 'disabled'], ['enable', 'active']] as const) {
    app.post(`/users/:userId/${verb}`, async (c) => {
      const principal = principalOf(c);
      const userId = c.req.param('userId');
      const user = existingUser(userId);
      if (user.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'a deprovisioned user is terminal');
      // A person a provider provisions is held: Disable sets the hold even on
      // someone already disabled, so the provider's later "active" leaves them
      // disabled, and Enable lifts it, enabling them only if the provider
      // says they are active.
      await service.mutate(principal, {
        action: `user.${verb}`,
        resource: { type: 'user', id: userId },
        changedFields: ['status', 'authEpoch'],
        plan: (tx) => {
          const record = tx.scim.boundTo(userId);
          if (record === undefined) {
            tx.users.setStatus(userId, status);
            return;
          }
          tx.users.assertMayActOn(userId);
          const held = { ...record, localHold: verb === 'disable' };
          if (held.localHold !== record.localHold) tx.scim.put(held);
          tx.users.setStatus(userId, effectiveActive(held) ? 'active' : 'disabled');
        },
      }, { ...mutateOptions(), skipIfUnchanged: true });
      return send(c, await userView(principal, existingUser(userId), { self: false }));
    });
  }

  /**
   * Set a person's password: the policy, one hash, then one commit that also
   * ends every session and reset link made under the old one; the epoch that
   * commit wrote.
   */
  async function setPasswordOf(principal: ControlPrincipal, user: UserRecord, raw: unknown, param: string): Promise<number> {
    const settings = ctx.settings();
    const password = assertPasswordAcceptable(raw, { minLength: settings.minPasswordLength, email: user.email, displayName: user.displayName }, param);
    const hashed = await ctx.hasher.hash(password);
    return service.mutate(principal, {
      action: 'user.password_set',
      resource: { type: 'user', id: user.id },
      changedFields: ['password', 'authEpoch'],
      prefetch: [credentialRef(user.id)],
      plan: (tx) => {
        const current = tx.users.credential(user.id) ?? { userId: user.id, password: null, reset: null };
        tx.users.setCredential({ ...current, password: { phc: hashed.phc, pepperVersion: hashed.pepperVersion, setAt: tx.now }, reset: null });
        return tx.users.bumpAuthEpoch(user.id);
      },
    }, mutateOptions());
  }

  // ── Offboarding ──────────────────────────────────────────────────────────

  function modelHoldings(): KeyHoldings {
    const model = service.model();
    return { records: [...model.records.values()], vs: model.snapshot.workspaces };
  }

  async function planFacts(user: UserRecord): Promise<{ readonly sessions: number; readonly pendingInviteIds: readonly string[]; readonly lastUsed: ReadonlyMap<string, number | null> }> {
    const sessions = (await ctx.sessions.list(user.id)).length;
    const issued = (await ctx.liveInvites()).filter((invite) => invite.inviter.kind === 'user' && invite.inviter.userId === user.id).map((invite) => invite.id);
    const held = keysOf(modelHoldings(), user);
    const keyIds = [...held.personalKeys, ...held.personalTokens, ...held.automationKeys, ...held.othersKeys].map((record) => record.keyId);
    const usage: ReadonlyMap<string, readonly { readonly lastUsedAt: string }[]> = keyIds.length === 0 ? new Map() : await service.store.usage.read(keyIds);
    const lastUsed = new Map<string, number | null>();
    for (const keyId of keyIds) {
      const entries = usage.get(keyId) ?? [];
      lastUsed.set(keyId, entries.length === 0 ? null : Math.max(...entries.map((entry) => Date.parse(entry.lastUsedAt))));
    }
    return { sessions, pendingInviteIds: issued, lastUsed };
  }

  app.get('/users/:userId/offboarding', async (c) => {
    const user = existingUser(c.req.param('userId'));
    if (user.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'this user has already been deprovisioned');
    const plan = offboardingPlanFor(modelHoldings(), user, await planFacts(user));
    return send(c, {
      object: 'offboarding_plan',
      ...plan,
      personalKeys: plan.personalKeys.map((row) => ({ ...row, lastUsedAt: isoOrNull(row.lastUsedAt) })),
      personalTokens: plan.personalTokens.map((row) => ({ ...row, lastUsedAt: isoOrNull(row.lastUsedAt) })),
      automationKeys: plan.automationKeys.map((row) => ({ ...row, lastUsedAt: isoOrNull(row.lastUsedAt) })),
      othersKeys: plan.othersKeys.map((row) => ({ ...row, lastUsedAt: isoOrNull(row.lastUsedAt) })),
    });
  });

  app.post('/users/:userId/deprovision', async (c) => {
    const principal = principalOf(c);
    const userId = c.req.param('userId') as UserId;
    const user = existingUser(userId);
    if (user.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'this user has already been deprovisioned');
    const facts = await planFacts(user);
    // Read before the commit, not after: a failed read once it has landed
    // would lose the only copy of every token it reveals.
    const activity = readsEveryone(principal) ? await ctx.activity.read(userId) : undefined;
    const plan = offboardingPlanFor(modelHoldings(), user, facts);
    const decisions = parseDecisions(await jsonBody(c), plan, service.model().snapshot.workspaces);
    // Keys that are not the leaver's own: revoking one is the actor's act.
    const notTheirs = new Set([...plan.automationKeys, ...plan.othersKeys].map((row) => row.keyId));
    const heldByLeaver = new Set(planRows(plan).filter((row) => row.holdsSecret).map((row) => row.keyId));
    const revealed = await service.mutate(principal, {
      action: 'user.deprovision',
      resource: { type: 'user', id: userId },
      changedFields: ['status', 'roleAssignments', 'identities', 'password', 'authEpoch', ...(user.breakGlass ? ['breakGlass'] : [])],
      correlationId: plan.planDigest,
      prefetch: [credentialRef(userId), ...facts.pendingInviteIds.map(inviteRef)],
      plan: (tx) => {
        // The reviewed plan must still be what this transaction sees: a key
        // minted for or by the person since the review (or since a conflict
        // retry refreshed the model) would otherwise outlive them unreviewed.
        const live = tx.users.user(userId);
        if (live === undefined || live.status === 'deprovisioned') throw new AccessApiError('invalid_transition', 'this user has already been deprovisioned');
        const seen = offboardingPlanFor({ records: tx.keys.list({ includeRevoked: true }), vs: tx.snapshot().workspaces }, live, facts);
        if (seen.planDigest !== plan.planDigest) {
          throw new AccessApiError('plan_stale', 'what this person holds changed since the plan was reviewed; review it again', { extra: { planDigest: seen.planDigest } });
        }
        // Rule 5 first, against everything the person holds now. This also
        // ends break-glass, in the one write a deprovisioned record allows.
        tx.users.setStatus(userId, 'deprovisioned');
        const tokens: { keyId: string; name: string; token: string; previousSecretValidUntil: string | null }[] = [];
        for (const decision of decisions) {
          const record = tx.keys.get(decision.keyId);
          if (record === undefined) continue;
          if (decision.action === 'revoke') {
            // The person's own keys and tokens die with them whoever offboards
            // them, as the system: rule 5 above already held the actor to
            // everything the person holds. An automation key, or another
            // person's key, is not theirs; it outlives them unless the actor,
            // with their own authority over that key, revokes it.
            if (notTheirs.has(decision.keyId)) tx.keys.revoke(decision.keyId, 'operator');
            else tx.keys.revokeForOffboarding(decision.keyId);
          }
          if (decision.action === 'transfer' || decision.action === 'rotate') {
            // An earlier secret still in grace may be one the leaver held, and
            // a key keeps at most two live secrets: it ends before the new one.
            for (const secret of liveSecrets(record)) if (secret.notAfter !== null) tx.keys.retireSecret(decision.keyId, secret.generation);
            const { token } = decision.action === 'transfer'
              ? tx.keys.transfer(decision.keyId, decision.to as KeyOwner, { grace: decision.grace })
              : tx.keys.rotate(decision.keyId, { grace: decision.grace });
            const graceEnd = decision.grace === 'now' ? null : tx.now + (decision.grace === '1h' ? 3_600_000 : 86_400_000);
            tokens.push({ keyId: decision.keyId, name: record.name, token, previousSecretValidUntil: isoOrNull(graceEnd) });
          }
        }
        tx.users.clearForDeprovision(userId);
        // As an identity link becomes a tombstone, so does the person's SCIM
        // record: the provider cannot push them back, even before a first sign-in.
        const record = tx.scim.boundTo(userId);
        if (record !== undefined) tx.scim.put({ ...record, idpActive: false, state: 'tombstoned' });
        const credential = tx.users.credential(userId);
        if (credential !== undefined) tx.users.setCredential({ ...credential, password: null, reset: null });
        for (const inviteId of facts.pendingInviteIds) {
          const invite = tx.users.invite(inviteId);
          if (invite?.status === 'pending') tx.users.putInvite({ ...invite, status: 'revoked' });
        }
        return tokens;
      },
    }, mutateOptions());
    return send(c, {
      ...(await userView(principal, existingUser(userId), { self: false, ...(activity === undefined ? {} : { activity }) })),
      revealed: revealed.map((entry) => ({
        ...entry,
        warning: entry.previousSecretValidUntil === null
          ? null
          : heldByLeaver.has(entry.keyId)
            ? `The old secret of ${entry.name}, which ${user.displayName} could hold, works until ${entry.previousSecretValidUntil}`
            : `${entry.name} can use the old secret until ${entry.previousSecretValidUntil}`,
      })),
      ...(revealed.length === 0 ? {} : { shownOnce: 'These tokens are shown once and cannot be retrieved again. Store them now.' }),
    });
  });

  // ── Credentials and sessions of another person ───────────────────────────

  app.post('/users/:userId/password-reset', async (c) => {
    const principal = principalOf(c);
    const userId = c.req.param('userId') as UserId;
    const user = existingUser(userId);
    if (user.status !== 'active') throw new AccessApiError('invalid_transition', 'only an active user can be given a reset link; enable them first');
    assertActsOn(principal, user);
    const settings = ctx.settings();
    if (settings.ssoRequired && !user.breakGlass) throw new AccessApiError('sso_required', 'single sign-on is required; this user signs in through the identity provider');
    if (!ctx.mayHoldPassword(user)) throw new AccessApiError('sso_required', 'this user signs in through an identity provider and holds no local password');
    const body = await jsonBody(c);
    onlyFields(body, ['expiresInMinutes', 'password']);
    if (body['password'] !== undefined) {
      ctx.assertSecureTransport(c);
      // The solo install: the master key's own session sets the one account's
      // password directly, since there is nobody else to send a link to.
      const people = [...service.model().identity.users.values()].filter((candidate) => candidate.status !== 'deprovisioned');
      if (principal.kind !== 'master' || !isInteractiveSession(principal) || people.length !== 1) {
        throw new AccessApiError('permission_denied', 'a password is set directly only from the master key\'s session on an install with one account; send a reset link instead');
      }
      await setPasswordOf(principal, user, body['password'], 'password');
      return send(c, { object: 'password_set', userId });
    }
    const minutes = body['expiresInMinutes'] ?? RESET_DEFAULT_TTL_MINUTES;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < RESET_MIN_TTL_MINUTES || minutes > RESET_MAX_TTL_MINUTES) {
      throw invalid('expiresInMinutes', `expiresInMinutes is an integer from ${RESET_MIN_TTL_MINUTES} to ${RESET_MAX_TTL_MINUTES}`);
    }
    const token = mintResetToken(userId);
    const verifier = computeVerifier(token, ctx.env);
    const expiresAt = await service.mutate(principal, {
      action: 'user.password_reset_link',
      resource: { type: 'user', id: userId },
      changedFields: ['password'],
      prefetch: [credentialRef(userId)],
      plan: (tx) => {
        tx.users.assertMayActOn(userId);
        const live = tx.users.user(userId);
        if (live === undefined) throw new AccessApiError('not_found', 'not found');
        const current = tx.users.credential(userId) ?? { userId, password: null, reset: null };
        const at = tx.now + minutes * 60_000;
        // One outstanding link: a new one replaces the last.
        tx.users.setCredential({ ...current, reset: { verifier, expiresAt: at, createdAt: tx.now, createdBy: { kind: principal.kind === 'master' ? 'master_key' : principal.kind, id: principal.kind === 'user' ? principal.userId : principal.kind === 'management_key' ? principal.keyId : null }, authEpoch: live.authEpoch } });
        return at;
      },
    }, mutateOptions());
    return send(c, { object: 'password_reset_link', userId, url: resetUrl(ctx.origin(c), token), expiresAt: isoOrNull(expiresAt), shownOnce: SHOWN_ONCE_LINK }, 201);
  });

  app.get('/users/:userId/sessions', async (c) => {
    const user = existingUser(c.req.param('userId'));
    return send(c, { object: 'list', data: await ctx.sessions.list(user.id) });
  });

  app.delete('/users/:userId/sessions', async (c) => {
    const principal = principalOf(c);
    const userId = c.req.param('userId');
    existingUser(userId);
    // The epoch ends every session, and the commit deletes their records.
    await service.mutate(principal, {
      action: 'user.sign_out_all',
      resource: { type: 'user', id: userId },
      changedFields: ['authEpoch'],
      plan: (tx) => {
        tx.users.assertMayActOn(userId);
        tx.users.bumpAuthEpoch(userId);
      },
    }, mutateOptions());
    return send(c, { object: 'session_revocation', userId });
  });

  app.delete('/users/:userId/sessions/:sessionId', async (c) => {
    const principal = principalOf(c);
    const userId = c.req.param('userId');
    const sessionId = c.req.param('sessionId');
    assertActsOn(principal, existingUser(userId));
    if (!isEntityId('ses', sessionId) || !(await ctx.sessions.revoke(userId, sessionId))) throw new AccessApiError('not_found', 'no such session');
    await ctx.sessionRevoked(principal, sessionId, 'admin');
    return send(c, { object: 'session', id: sessionId, deleted: true });
  });

  app.delete('/users/:userId/identities/:identityId', async (c) => {
    const principal = principalOf(c);
    const userId = c.req.param('userId');
    const identityId = c.req.param('identityId');
    const user = existingUser(userId);
    const link = ctx.links(userId).find((candidate) => candidate.id === identityId);
    if (link === undefined) throw new AccessApiError('not_found', 'no such identity');
    const bySelf = principalUserId(principal) === userId;
    const install = principalAllows(principal, 'users.manage', {});
    if (!bySelf) assertActsOn(principal, user);
    if (link.status === 'linked') {
      const provider = ctx.providers.find((candidate) => candidate.id === link.providerId);
      const credential = await ctx.readCredential(userId);
      const remaining = ctx.links(userId).filter((candidate) => candidate.id !== identityId && candidate.status === 'linked').length + (credential?.password != null ? 1 : 0);
      const verdict = identityUnlinkDecision({ bySelf: bySelf && !install, providerAuthoritative: provider?.authoritative ?? true, remainingMethods: remaining });
      if (verdict !== 'ok') throw new AccessApiError(verdict, verdict === 'last_sign_in_method' ? 'this is the last way this user signs in' : 'this identity comes from an authoritative provider; an administrator must unlink it');
    } else if (!install) {
      // A deprovision tombstone is cleared only by an administrator.
      throw new AccessApiError('not_found', 'no such identity');
    }
    await service.mutate(principal, {
      action: 'user.identity_unlink',
      resource: { type: 'user', id: userId },
      changedFields: ['identities'],
      plan: (tx) => tx.users.removeLink(identityId),
    }, mutateOptions());
    return send(c, { object: 'identity', id: identityId, deleted: true });
  });

  // ── Invites ──────────────────────────────────────────────────────────────

  function inviteView(invite: StoredInvite): Record<string, unknown> {
    return {
      object: 'invite',
      id: invite.id,
      email: invite.email,
      targetLabel: invite.targetLabel,
      target: invite.target,
      adminGrade: invite.adminGrade,
      methods: invite.methods,
      status: inviteState(invite, service.model().snapshot.workspaces, ctx.now()),
      createdAt: isoOrNull(invite.createdAt),
      createdBy: invite.createdBy,
      expiresAt: isoOrNull(invite.expiresAt),
      consumedAt: isoOrNull(invite.consumedAt),
      consumedBy: invite.consumedBy,
    };
  }

  app.get('/invites', async (c) => {
    const decision = gateDecision(c);
    const query = new URL(c.req.url).searchParams;
    const status = query.get('status');
    const workspaceId = query.get('workspaceId');
    const filter = decision.listFilter ?? { kind: 'none' as const };
    // The store's status narrows the read only where it decides the state:
    // an expired invite is still pending there, and so is one into a
    // workspace no longer open, which is revoked (`inviteState`).
    const all = (await service.store.listEntities('identity', 'invite', { ...(status === null || status === 'expired' || status === 'revoked' ? {} : { status }), limit: 1000 })).map(inviteFromEntity);
    const vs = service.model().snapshot.workspaces;
    const now = ctx.now();
    const data = all
      .filter((invite) => scopeFilterAdmits(filter, invite.resource))
      // An invite to an org role is to no workspace, so a workspace filter leaves it out.
      .filter((invite) => workspaceId === null || invite.resource.workspaceId === workspaceId)
      // `accepted`, the store's word for a used invite, still matches it.
      .filter((invite) => status === null || inviteState(invite, vs, now) === status || (status === 'accepted' && invite.status === 'accepted'))
      .sort((left, right) => right.createdAt - left.createdAt)
      .map(inviteView);
    return send(c, { object: 'list', data });
  });

  /** Whether this principal could issue an invite for this parsed target now. */
  function mayIssue(principal: ControlPrincipal, parsed: ParsedInviteTarget): boolean {
    if (principal.kind === 'master') return true;
    if (!principalAllows(principal, 'invites.create', parsed.resource)) return false;
    const model = service.model();
    const conferred = grantsForIntents(syntheticActiveUser(ctx.now()), parsed.assignments, model.snapshot.workspaces, ctx.now());
    return isGrantSubset(conferred, principal.grants, { targetUserId: PENDING_PRINCIPAL_ID, actorUserId: principalUserId(principal) });
  }

  app.get('/invites/targets', (c) => {
    const principal = principalOf(c);
    const model = service.model();
    const data = inviteTargets(principal, model.snapshot.workspaces).flatMap((option) => {
      let parsed: ParsedInviteTarget;
      try {
        parsed = parseTarget(option.target, principal);
      } catch {
        return [];
      }
      return mayIssue(principal, parsed) ? [{ ...option, adminGrade: intentsAdminGrade(parsed.assignments) }] : [];
    });
    return send(c, { object: 'list', data });
  });

  interface InviteDraft {
    readonly email: string | null;
    readonly expiresInHours: number;
    readonly methods: { readonly password: boolean; readonly providers: readonly string[] };
  }

  function parseInviteDraft(body: Record<string, unknown>, adminGrade: boolean): InviteDraft {
    const email = body['email'] === undefined || body['email'] === null ? null : normalizeEmail(body['email']);
    const hours = body['expiresInHours'] ?? (adminGrade ? 24 : INVITE_DEFAULT_TTL_HOURS);
    if (typeof hours !== 'number' || !Number.isInteger(hours) || hours < 1 || hours > INVITE_MAX_TTL_HOURS) throw invalid('expiresInHours', `expiresInHours is an integer from 1 to ${INVITE_MAX_TTL_HOURS}`);
    // Admin-grade invites are bound to one address and short-lived.
    if (adminGrade && email === null) throw invalid('email', 'an invite that grants administrative authority names the address it is for');
    if (adminGrade && hours * 3_600_000 > ADMIN_GRADE_INVITE_MAX_TTL_MS) throw invalid('expiresInHours', 'an invite that grants administrative authority expires within 24 hours');
    const settings = ctx.settings();
    const rawMethods = body['methods'];
    let password = settings.passwordLogin && !settings.ssoRequired;
    let providers: string[] = [...ctx.clients.keys()];
    if (rawMethods !== undefined) {
      if (!isRecord(rawMethods)) throw invalid('methods', 'methods is { password?, providers? }');
      onlyFields(rawMethods, ['password', 'providers']);
      if (rawMethods['password'] !== undefined) {
        if (typeof rawMethods['password'] !== 'boolean') throw invalid('methods.password', 'methods.password must be a boolean');
        password = rawMethods['password'];
      }
      if (rawMethods['providers'] !== undefined) {
        const list = rawMethods['providers'];
        if (!Array.isArray(list) || list.some((id) => typeof id !== 'string' || !ctx.providers.some((provider) => provider.id === id))) throw invalid('methods.providers', 'methods.providers lists configured identity providers');
        providers = [...new Set(list as string[])];
      }
    }
    if (password && (settings.ssoRequired || !settings.passwordLogin)) throw new AccessApiError('sso_required', 'password invites are off while single sign-on is required');
    if (!password && providers.length === 0) throw invalid('methods', 'an invite needs a way to accept it: a password, or an identity provider');
    return { email, expiresInHours: hours, methods: { password, providers } };
  }

  /**
   * An invite bound to an address an account already holds would be refused
   * when it is accepted (`email_taken`): said now, to the inviter, rather than
   * later to the invitee with a link in hand. Accepting through an identity
   * provider proves the address, and is refused only by an account whose
   * address was proved too, so an invite that allows a provider is refused
   * here only then, as accepting it would be. Only an inviter who reads
   * everyone is told: to a workspace admin this would say whether an address
   * has an account anywhere on the install, which nothing else shows them.
   */
  function assertNoAccountAt(principal: ControlPrincipal, draft: InviteDraft): void {
    if (draft.email === null || !readsEveryone(principal)) return;
    const { email, methods: { providers } } = draft;
    for (const user of service.model().identity.users.values()) {
      if (user.status === 'deprovisioned' || user.email !== email) continue;
      if (providers.length === 0 || holdsAddress(user, scimManagement(service.model().entities, user.id) !== undefined)) throw new AccessApiError('email_taken', 'someone already has an account with this address: change their access instead of inviting them', { param: 'email', extra: { userId: user.id } });
    }
  }

  function stageInvite(principal: ControlPrincipal, parsed: ParsedInviteTarget, target: unknown, draft: InviteDraft, now: number): { readonly invite: StoredInvite; readonly token: string } {
    const { inviteId, token } = mintInviteToken(now);
    // The link dies no later than the first role it hands out ends: past
    // that end it could only show a live invite whose accept is refused.
    const roleEnds = parsed.assignments.flatMap((intent) => (intent.expiresAt === undefined || intent.expiresAt === null ? [] : [intent.expiresAt]));
    const invite: StoredInvite = {
      id: inviteId,
      verifier: computeVerifier(token, ctx.env),
      email: draft.email,
      target: target as never,
      targetLabel: parsed.label,
      assignments: parsed.assignments.map((intent) => ({ role: intent.role, scope: { ...intent.scope }, expiresAt: intent.expiresAt ?? null })),
      resource: parsed.resource,
      adminGrade: intentsAdminGrade(parsed.assignments),
      methods: draft.methods,
      status: 'pending',
      inviter: inviterRefOf(principal),
      createdAt: now,
      createdBy: { kind: principal.kind === 'master' ? 'master_key' : principal.kind, id: principal.kind === 'user' ? principal.userId : principal.kind === 'management_key' ? principal.keyId : null },
      expiresAt: Math.min(now + draft.expiresInHours * 3_600_000, ...roleEnds),
      consumedAt: null,
      consumedBy: null,
    };
    return { invite, token };
  }

  app.post('/invites', async (c) => {
    const principal = principalOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['email', 'target', 'expiresInHours', 'methods']);
    const parsed = parseTarget(body['target'], principal);
    if (!mayIssue(principal, parsed)) throw new AccessApiError('grant_not_permitted', 'this invite would hand out authority this principal does not hold');
    const draft = parseInviteDraft(body, intentsAdminGrade(parsed.assignments));
    assertNoAccountAt(principal, draft);
    const now = ctx.now();
    const staged = stageInvite(principal, parsed, body['target'], draft, now);
    await service.mutate(principal, {
      action: 'invite.create',
      resource: { type: 'invite', id: staged.invite.id },
      changedFields: ['inviteTarget'],
      plan: (tx) => tx.users.putInvite(staged.invite),
    }, mutateOptions());
    return send(c, { ...inviteView(staged.invite), url: inviteUrl(ctx.origin(c), staged.token), shownOnce: SHOWN_ONCE_LINK }, 201);
  });

  // Regenerating is revoking and creating again as whoever regenerates: the
  // target is re-parsed and re-checked for them, and the new invite is theirs.
  app.post('/invites/:inviteId/regenerate', async (c) => {
    const principal = principalOf(c);
    const inviteId = c.req.param('inviteId');
    const old = await ctx.readInvite(inviteId);
    if (old === undefined) throw new AccessApiError('not_found', 'not found');
    if (inviteState(old, service.model().snapshot.workspaces, ctx.now()) === 'used' || old.status === 'revoked') throw new AccessApiError('invalid_transition', 'only a pending or expired invite can be regenerated');
    const parsed = parseTarget(old.target, principal);
    if (!mayIssue(principal, parsed)) throw new AccessApiError('grant_not_permitted', 'this invite would hand out authority this principal does not hold');
    const body = await jsonBody(c);
    onlyFields(body, ['expiresInHours']);
    const adminGrade = intentsAdminGrade(parsed.assignments);
    const draft = parseInviteDraft({ email: old.email, methods: old.methods, ...(body['expiresInHours'] === undefined ? {} : { expiresInHours: body['expiresInHours'] }) }, adminGrade);
    assertNoAccountAt(principal, draft);
    const now = ctx.now();
    const staged = stageInvite(principal, parsed, old.target, draft, now);
    await service.mutate(principal, {
      action: 'invite.create',
      resource: { type: 'invite', id: staged.invite.id },
      changedFields: ['inviteTarget', 'status'],
      correlationId: old.id,
      prefetch: [inviteRef(old.id)],
      plan: (tx) => {
        const current = tx.users.invite(old.id);
        if (current === undefined || current.status !== 'pending') throw new AccessApiError('invalid_transition', 'this invite was used or revoked meanwhile');
        tx.users.putInvite({ ...current, status: 'revoked' });
        tx.users.putInvite(staged.invite);
      },
    }, mutateOptions());
    return send(c, { ...inviteView(staged.invite), replaces: old.id, url: inviteUrl(ctx.origin(c), staged.token), shownOnce: SHOWN_ONCE_LINK }, 201);
  });

  app.delete('/invites/:inviteId', async (c) => {
    const principal = principalOf(c);
    const inviteId = c.req.param('inviteId');
    const invite = await ctx.readInvite(inviteId);
    if (invite === undefined) throw new AccessApiError('not_found', 'not found');
    if (invite.status === 'pending') {
      await service.mutate(principal, {
        action: 'invite.revoke',
        resource: { type: 'invite', id: inviteId },
        changedFields: ['status'],
        prefetch: [inviteRef(inviteId)],
        plan: (tx) => {
          const current = tx.users.invite(inviteId);
          if (current?.status === 'pending') tx.users.putInvite({ ...current, status: 'revoked' });
        },
      }, { ...mutateOptions(), skipIfUnchanged: true });
    }
    return send(c, inviteView((await ctx.readInvite(inviteId)) ?? invite));
  });

  // ── Identity providers (read-only) ───────────────────────────────────────

  function providerView(providerId: string): Record<string, unknown> {
    const provider = ctx.providers.find((candidate) => candidate.id === providerId);
    if (provider === undefined) throw new AccessApiError('unknown_provider', 'no such identity provider');
    const client = ctx.clients.get(providerId);
    return {
      object: 'sso_provider',
      id: provider.id,
      displayName: provider.displayName,
      source: 'file',
      issuerHost: new URL(provider.issuer).host,
      redirectUri: client?.redirectUri ?? null,
      enabled: client !== undefined,
      jit: provider.jit,
      authoritative: provider.authoritative,
      allowedEmailDomains: provider.allowedEmailDomains,
      sync: provider.roleMapping.sync,
      trustedClaims: provider.trustedClaims,
      discovery: client?.status() ?? { state: 'disabled', reason: 'TOKEDEX_PUBLIC_URL is unset' },
      // Where the provider pushes over SCIM; how many of its records wait for a person to sign in or
      // are in conflict; and the deleted ones joined to nobody, which no person's drawer can clear.
      scim: provider.scim === null ? null : scimSummary(provider.id),
    };
  }

  function scimSummary(providerId: string) {
    const records = scimRecordsIn(service.model().entities, providerId);
    return {
      path: `/scim/v2/${providerId}`,
      waiting: records.filter((record) => record.state === 'live' && record.userId === null).length,
      conflicts: records.filter((record) => record.state === 'live' && record.conflictUserId !== null).length,
      removedUnjoined: records.filter((record) => record.state === 'tombstoned' && record.userId === null).map((record) => ({ id: record.id, userName: record.userName })),
    };
  }

  app.get('/sso-providers/:providerId/scim', (c) => {
    const provider = ctx.providers.find((candidate) => candidate.id === c.req.param('providerId'));
    if (provider?.scim == null) throw new AccessApiError('unknown_provider', 'no such SCIM provider');
    const model = service.model();
    const records = scimRecordsIn(model.entities, provider.id);
    const managed = new Set(records.filter((record) => record.state === 'live' && record.userId !== null).map((record) => record.userId));
    const personOf = (userId: string | null) => {
      const user = userId === null ? undefined : model.identity.users.get(userId);
      return user === undefined ? null : { id: user.id, displayName: user.displayName, email: user.email, status: user.status };
    };
    const record = (entry: ScimUserRecord) => ({ id: entry.id, userName: entry.userName, externalId: entry.externalId, person: personOf(entry.userId) });
    const linked = [...model.identityLinks.values()].flat().map(linkFromEntity).filter((link) => link.status === 'linked' && link.providerId === provider.id);
    return send(c, {
      object: 'scim_inventory',
      providerId: provider.id,
      // Pushed, and bound to nobody yet: the person's next sign-in through the provider binds them.
      waiting: records.filter((entry) => entry.state === 'live' && entry.userId === null).map(record),
      // Deleted at the provider, or offboarded: each refuses its externalId until cleared.
      removed: records.filter((entry) => entry.state === 'tombstoned').map(record),
      // Signed in through the provider, and provisioned by no record: the provider's deactivation does not reach them.
      unmanaged: linked.filter((link) => !managed.has(link.userId)).map((link) => personOf(link.userId)).filter((person) => person !== null && person.status !== 'deprovisioned'),
      // Joined to one person while another proved, by signing in, that the identity is theirs: their status changes are refused until reconciled.
      conflicts: records.filter((entry) => entry.state === 'live' && entry.conflictUserId !== null).map((entry) => ({ ...record(entry), signsInAs: personOf(entry.conflictUserId) })),
      // At an oid provider, links whose object id no sign-in has recorded yet: a push cannot find these people until they sign in once.
      linksWithoutDirectoryId: provider.scim.linkClaim === 'oid' ? linked.filter((link) => link.directoryId === undefined).length : 0,
    });
  });

  app.delete('/sso-providers/:providerId/scim-users/:recordId', async (c) => {
    const principal = principalOf(c);
    const providerId = c.req.param('providerId');
    const recordId = c.req.param('recordId');
    if (!isEntityId('scu', recordId)) throw new AccessApiError('not_found', 'no such provisioned user');
    await service.mutate(principal, {
      action: 'scim_user.delete',
      resource: { type: 'scim_user', id: recordId },
      changedFields: ['provisioning'],
      plan: (tx) => {
        // Read and checked as this commit reads them: a tombstone of this provider, and a person this administrator may act on.
        const record = tx.scim.user(recordId);
        if (record === undefined || record.providerId !== providerId || record.state !== 'tombstoned') throw new AccessApiError('not_found', 'no removed provisioned user to clear');
        const held = record.userId === null ? undefined : tx.users.user(record.userId);
        if (held !== undefined) tx.users.assertMayActOn(held.id);
        // A hold outlives its record: the disable is recorded as this administrator's, which the provider's next push reads as a hold (`bindRecord`).
        if (held !== undefined && record.localHold && held.status === 'disabled' && held.statusChangedBy?.kind === 'system') tx.users.updateUser(held.id, (user) => ({ ...user, statusChangedBy: actorRef(principal) }));
        tx.scim.remove(recordId);
      },
    }, mutateOptions());
    return send(c, { object: 'scim_user', id: recordId, deleted: true });
  });

  app.get('/sso-providers', (c) => send(c, { object: 'list', data: ctx.providers.map((provider) => providerView(provider.id)) }));

  app.post('/sso-providers/:providerId/check', async (c) => {
    const providerId = c.req.param('providerId');
    providerView(providerId);
    await ctx.clients.get(providerId)?.check();
    return send(c, providerView(providerId));
  });

  app.get('/sso-providers/test-results/:resultId', async (c) => {
    const principal = principalOf(c);
    const resultId = c.req.param('resultId');
    const record: EphemeralRecord | undefined = principal.via.method === 'session' && resultId.length <= 64
      ? await service.store.ephemeral.get('identity', OIDC_TEST_KIND, resultId, new Date(ctx.now()).toISOString())
      : undefined;
    // A result belongs to the session that ran the test.
    if (record === undefined || principal.via.method !== 'session' || record.parentId !== principal.via.sessionId) throw new AccessApiError('not_found', 'not found');
    return send(c, { object: 'sso_test_result', id: resultId, ...record.body, note: 'Nothing was created.' });
  });

  // ── Identity settings ────────────────────────────────────────────────────

  function settingsView(settings: IdentitySettings): Record<string, unknown> {
    const breakGlassUsers = [...service.model().identity.users.values()].filter((user) => user.status === 'active' && user.breakGlass).length;
    return {
      object: 'identity_settings',
      ...settings,
      providers: ctx.providers.length,
      warnings: settings.ssoRequired && breakGlassUsers === 0 ? ['Only the master key will be able to sign in if your identity provider is down.'] : [],
    };
  }

  app.get('/identity-settings', (c) => send(c, settingsView(ctx.settings())));

  app.put('/identity-settings', async (c) => {
    const principal = principalOf(c);
    const body = await jsonBody(c);
    onlyFields(body, ['passwordLogin', 'ssoRequired', 'minPasswordLength', 'sessionIdleMinutes', 'sessionAbsoluteHours', 'allowLocalPasswordForSsoUsers']);
    const current = ctx.settings();
    const next: { -readonly [K in keyof IdentitySettings]: IdentitySettings[K] } = { ...current };
    for (const field of ['passwordLogin', 'ssoRequired', 'allowLocalPasswordForSsoUsers'] as const) {
      if (body[field] === undefined) continue;
      if (typeof body[field] !== 'boolean') throw invalid(field, `${field} must be a boolean`);
      next[field] = body[field];
    }
    for (const field of ['minPasswordLength', 'sessionIdleMinutes', 'sessionAbsoluteHours'] as const) {
      if (body[field] === undefined) continue;
      const [min, max] = SETTINGS_BOUNDS[field];
      const value = body[field];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw invalid(field, `${field} is an integer from ${min} to ${max}`);
      next[field] = value;
    }
    // A configured provider is not enough: until TOKEDEX_PUBLIC_URL is set
    // SSO cannot run, and requiring it would leave only break-glass holders
    // and the master key able to sign in.
    if (next.ssoRequired && !current.ssoRequired && ctx.clients.size === 0) throw invalid('ssoRequired', 'single sign-on can be required only once an identity provider is configured and TOKEDEX_PUBLIC_URL is set');
    if (JSON.stringify(next) !== JSON.stringify(current)) {
      await service.mutate(principal, {
        action: 'identity_settings.update',
        resource: { type: 'identity_settings', id: 'set_default' },
        changedFields: ['identitySettings'],
        plan: (tx) => tx.users.putSettings({ ...next, sessionEpoch: tx.users.settings().sessionEpoch }),
      }, mutateOptions());
    }
    return send(c, settingsView(ctx.settings()));
  });

  app.post('/identity-settings/sign-out-everyone', async (c) => {
    const principal = principalOf(c);
    // Read before the epoch moves, which ends this session too.
    const own = principal.via.method === 'session' ? await ctx.sessions.resolve(c) : undefined;
    await service.mutate(principal, {
      action: 'identity_settings.sign_out_everyone',
      resource: { type: 'identity_settings', id: 'set_default' },
      changedFields: ['sessionEpoch'],
      plan: (tx) => {
        const settings = tx.users.settings();
        tx.users.putSettings({ ...settings, sessionEpoch: settings.sessionEpoch + 1 });
      },
    }, mutateOptions());
    // Everyone means everyone else: whoever asked is signed in again under
    // the new epoch, as they had signed in and no more recently, so this
    // never stretches their step-up window. A person's is bound to the epoch
    // their asking session was, so a reset or a sign-out everywhere that ends
    // that session after the commit refuses the new one rather than letting
    // it outlive the old (one that ends it before, the commit refuses).
    if (principal.via.method === 'session' && own !== undefined) {
      const subject = principal.kind === 'user' ? { kind: 'user' as const, userId: principal.userId, authEpoch: boundAuthEpoch(principal) } : { kind: 'master' as const };
      const issued = await ctx.sessions.issue(c, subject, own.view.method, { authenticatedAt: principal.via.authenticatedAt, ...(principal.via.login === undefined ? {} : { login: principal.via.login }) });
      c.header('Set-Cookie', issued.setCookie);
      return send(c, { object: 'session_revocation', everyone: true, csrfToken: issued.csrfToken });
    }
    return send(c, { object: 'session_revocation', everyone: true });
  });

  // ── The account's own profile ────────────────────────────────────────────

  app.get('/profile', async (c) => {
    const principal = principalOf(c);
    if (principal.kind === 'master') {
      return send(c, { object: 'profile', kind: 'master', accountsExist: ctx.accountsExist(), breakGlass: principal.breakGlass });
    }
    if (principal.kind === 'management_key') return send(c, { object: 'profile', kind: 'management_key', id: principal.keyId });
    const user = existingUser(principal.userId);
    const credential = await ctx.readCredential(user.id);
    const activity = await ctx.activity.read(user.id);
    return send(c, {
      object: 'profile',
      kind: 'user',
      user: await userView(principal, user, { self: true }),
      hasPassword: credential?.password != null,
      mayHoldPassword: ctx.mayHoldPassword(user),
      stepUpByPassword: ctx.passwordStepUp(user, credential),
      lastSsoSignInAt: isoOrNull(activity.lastSsoSignInAt),
      stepUpUntil: principal.via.method === 'session' ? isoOrNull(principal.via.authenticatedAt + STEP_UP_WINDOW_MS) : null,
    });
  });

  // First run: the master key's own session creates the account that holds
  // the super role, as break-glass, and becomes that person's session.
  app.post('/profile', async (c) => {
    const principal = principalOf(c);
    if (ctx.accountsExist()) throw new AccessApiError('accounts_exist', 'the first account already exists; sign in with it, or use Users to add people');
    ctx.assertSecureTransport(c);
    const body = await jsonBody(c);
    onlyFields(body, ['displayName', 'email', 'password']);
    const displayName = normalizeDisplayName(body['displayName']);
    const email = normalizeEmail(body['email']);
    const settings = ctx.settings();
    const password = assertPasswordAcceptable(body['password'], { minLength: settings.minPasswordLength, email, displayName });
    const hashed = await ctx.hasher.hash(password);
    const userId = newEntityId('usr', ctx.now());
    const created = await service.mutate(principal, {
      action: 'user.create',
      resource: { type: 'user', id: userId },
      changedFields: ['status', 'roleAssignments', 'password', 'breakGlass'],
      plan: (tx) => {
        if (firstAccountExists(tx.users.users(), tx.users.assignments, SUPER_ROLE, tx.now)) throw new AccessApiError('accounts_exist', 'the first account already exists');
        const user = tx.users.createUser({ id: userId, email, emailVerified: false, displayName, via: 'bootstrap', breakGlass: true });
        tx.users.setCredential({ userId: user.id, password: { phc: hashed.phc, pepperVersion: hashed.pepperVersion, setAt: tx.now }, reset: null });
        tx.users.putAssignment(user.id, { role: SUPER_ROLE, scope: {} }, { source: 'bootstrap' });
        return user;
      },
    }, mutateOptions());
    const { issued } = await completeSignIn(ctx, c, created, 'bootstrap');
    c.header('Set-Cookie', issued.setCookie);
    return send(c, { object: 'session', user: await userView(issued.principal, existingUser(created.id), { self: true }), session: issued.view, csrfToken: issued.csrfToken }, 201);
  });

  app.patch('/profile', async (c) => {
    const principal = principalOf(c);
    if (principal.kind !== 'user') throw new AccessApiError('permission_denied', 'only a person has a profile to change');
    const body = await jsonBody(c);
    onlyFields(body, ['displayName']);
    const displayName = normalizeDisplayName(body['displayName']);
    if (existingUser(principal.userId).displayName !== displayName) {
      await service.mutate(principal, {
        action: 'user.update',
        resource: { type: 'user', id: principal.userId },
        changedFields: ['displayName'],
        plan: (tx) => {
          assertNotScimManaged(tx, principal.userId, 'your name');
          tx.users.updateUser(principal.userId, (user) => ({ ...user, displayName }));
        },
      }, mutateOptions());
    }
    return send(c, await userView(principal, existingUser(principal.userId), { self: true }));
  });

  app.post('/profile/password', async (c) => {
    const principal = principalOf(c);
    if (principal.kind !== 'user' || principal.via.method !== 'session') throw new AccessApiError('session_required', 'change your password from your own session');
    ctx.assertSecureTransport(c);
    const userId = principal.userId;
    const user = existingUser(userId);
    const body = await jsonBody(c);
    onlyFields(body, ['currentPassword', 'newPassword']);
    const settings = ctx.settings();
    const credential = await ctx.readCredential(userId);
    if (credential?.password != null) {
      if (typeof body['currentPassword'] !== 'string') throw invalid('currentPassword', 'currentPassword is required');
      await ctx.pepper.assertBound();
      const admission = await ctx.throttle.admit(c, userId, `${V1}/profile/password`, { known: true });
      if (!(await ctx.hasher.verify(body['currentPassword'], credential.password.phc, { lane: admission.lane }))) {
        await ctx.throttle.failed(c, userId, admission);
        throw new AccessApiError('current_password_incorrect', 'that is not your current password', { param: 'currentPassword' });
      }
      await ctx.throttle.succeeded(c, userId, admission);
    } else {
      // A first password on an account that signs in through a provider is
      // allowed only to break-glass holders or by setting, so it cannot
      // outlive single sign-on, and only with a fresh sign-in.
      if (!ctx.mayHoldPassword(user)) throw new AccessApiError('sso_required', 'this account signs in through its identity provider and cannot hold a local password');
      if (ctx.now() - principal.via.authenticatedAt > STEP_UP_WINDOW_MS) throw new AccessApiError('reauthentication_required', 'confirm it is you: sign in again to continue');
    }
    if (!settings.passwordLogin || (settings.ssoRequired && !user.breakGlass)) throw new AccessApiError('sso_required', 'password sign-in is off for this account');
    if (!ctx.mayHoldPassword(user)) throw new AccessApiError('sso_required', 'this account signs in through its identity provider and cannot hold a local password');
    // A reset, a sign-out everywhere or a disable that commits once the gate
    // has let this in moves the model, so the commit judges this session
    // again and refuses it: neither a proof of the replaced password nor an
    // ended session (a first password's only proof) sets one.
    const authEpoch = await setPasswordOf(principal, user, body['newPassword'], 'newPassword');
    const issued = await ctx.sessions.issue(c, { kind: 'user', userId, authEpoch }, 'password');
    c.header('Set-Cookie', issued.setCookie);
    return send(c, { object: 'session', session: issued.view, csrfToken: issued.csrfToken });
  });

  app.get('/profile/identities', (c) => {
    const principal = principalOf(c);
    if (principal.kind !== 'user') throw new AccessApiError('permission_denied', 'only a person has identities');
    return send(c, {
      object: 'list',
      data: ctx.links(principal.userId).filter((link) => link.status === 'linked').map((link) => {
        const provider = ctx.providers.find((candidate) => candidate.id === link.providerId);
        return { id: link.id, providerId: link.providerId, displayName: provider?.displayName ?? link.providerId, issuerHost: new URL(link.issuer).host, linkedAt: isoOrNull(link.linkedAt), authoritative: provider?.authoritative ?? true };
      }),
    });
  });

  // ── What the gate and the rest of the plane ask ──────────────────────────

  const adminGrade: Readonly<Record<AdminGradeClassifier, AdminGradeResolver>> = {
    target_user: ({ params }) => {
      const userId = params['userId'];
      return userId === undefined ? undefined : userAdminGrade(userId);
    },
    role_assignments: ({ params, body }) => {
      const userId = params['userId'];
      if (userId === undefined) return undefined;
      const raw = isRecord(body) && Array.isArray(body['assignments']) ? body['assignments'] : [];
      let intents: RoleAssignmentIntent[];
      try {
        intents = raw.map((entry, index) => parseRoleIntent(entry, `assignments[${index}]`, ctx.now()));
      } catch {
        return true;
      }
      return userAdminGrade(userId) || intentsAdminGrade(intents);
    },
    invite_target: ({ body, principal }) => intentsAdminGrade(parseTarget(isRecord(body) ? body['target'] : undefined, principal).assignments),
    invite: async ({ params, principal }) => {
      const invite = await ctx.readInvite(params['inviteId'] ?? '');
      if (invite === undefined) return undefined;
      return invite.adminGrade || intentsAdminGrade(parseTarget(invite.target, principal).assignments);
    },
  };

  return {
    resources: { user: userResource, invite: inviteResource, invite_body: inviteBodyResource },
    adminGrade,
    async personalTokenFresh(userId, model) {
      const authoritative = ctx.links(userId, model).filter((link) => link.status === 'linked' && (ctx.providers.find((provider) => provider.id === link.providerId)?.authoritative ?? true));
      if (authoritative.length === 0) return true;
      const activity = await ctx.activity.read(userId);
      // Every authoritative identity must have signed in recently, not just
      // one: another identity the person linked and keeps using must not keep
      // their tokens alive once the corporate one is removed at its provider.
      // Fails closed: no record of a recent sign-in through one, no token.
      return authoritative.every((link) => {
        const at = activity.ssoIdentities[identityLinkUniqueKey(link.issuer, link.subject)];
        return at !== undefined && ctx.now() - at <= SSO_FRESHNESS_MS;
      });
    },
  };
}

