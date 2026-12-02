// What a validated SSO round trip does, by the intent it was started for.
//
//   login      the identity's link says who this is. Unlinked, a pending
//              invite for the proven address may be taken up, and otherwise,
//              only with JIT on, an account is made inside the provider's
//              domain rules. An address never links an identity by itself: a
//              proven address an account already holds is refused
//              (`sso_account_exists`), and that person links it themselves.
//   invite     accept the invite the round trip carried, as this identity.
//   bootstrap  the first account, from the master key's own session.
//   link       attach this identity to the signed-in person (step-up).
//   reauth     prove it is still the signed-in person: the identity must be
//              one of theirs, and only their session's sign-in time moves.
//              Both are refused where a sign-in through the identity would be.
//   test       show what the mapping would do; nothing is created.
//
// `link`, `reauth` and `test` never mint or replace a session: a stolen
// cookie completing them with the thief's own IdP account gains nothing.
//
// Synchronisation at `login` replaces this provider's own assignments with
// what the mapping says now and leaves every other assignment alone, and
// writes only when something changed. A provider that now says "no role" has
// that removal committed before the sign-in is refused, so access it withdrew
// is gone either way. A token with no groups says nothing about whether the
// person still belongs, and the person can often make it say nothing, so where
// groups decide roles that sign-in is refused, and their roles left as they are.
// Nobody is left without the super role by a sync: that removal is skipped
// and recorded (`last_admin_kept`). A sync that does take someone's super
// role away also ends their break-glass, which is only for its holders.
// Deprovisioning leaves a tombstone on the identity, so JIT cannot quietly
// bring the person back.
//
// What `login` will do is decided by one pure function over the model, which
// the Test sign-in inspector asks too, so the answer an administrator sees is
// the one a real sign-in gets.

import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import {
  AccessApiError,
  describeError,
  firstAccountExists,
  newEntityId,
  principalAllows,
  type ClaimMappingResult,
  type NormalizedClaims,
  type RoleAssignmentIntent,
  type SignInErrorCode,
  type UserId,
  type UserRecord,
} from '../../contract/index.js';
import type { FoundationAccessTx } from '../../service.js';
import type { AccessModel } from '../../snapshot-builder.js';
import type { CoordinatorActor } from '../../../control-plane/mutation-coordinator.js';
import { coordinatorActorFor } from '../../coordinator-actor.js';
import { SUPER_ROLE, mapIdentityClaims, providerMapsGroups } from '../../workspaces/index.js';
import { inviteRef, credentialRef, type IdentityContext } from '../context.js';
import { isLastingSuperAssignment } from '../identity-tx.js';
import { assertInviteUsable, inviteWorkspacesOpen, inviterMayStillIssue } from '../invites.js';
import { identityLinkUniqueKey, linkFromEntity, normalizeDisplayName, sameScope, type StoredIdentityLink, type StoredInvite } from '../records.js';
import { completeSignIn } from '../sign-in.js';
import { emailDomainAllowed, type ClaimsView } from './claims.js';
import type { OidcProvider } from './config.js';
import { stepUpConfirmedTarget } from './hop-page.js';
import type { OidcTransaction } from './transaction.js';

export type ProvisionOutcome =
  | { readonly kind: 'signed_in'; readonly setCookie: string; readonly target: string }
  | { readonly kind: 'hop'; readonly target: string }
  /** `actor`: whose session the round trip ran in, once that is known; `detail`: why, for the operator log. */
  | { readonly kind: 'refused'; readonly code: SignInErrorCode; readonly actor?: CoordinatorActor; readonly detail?: string };

export const OIDC_TEST_KIND = 'oidc_test';
export const OIDC_TEST_TTL_MS = 5 * 60_000;
/** How long before a re-authentication began its `auth_time` may be, for clock skew between the gateway and the provider. */
const REAUTH_AUTH_TIME_SKEW_MS = 120_000;

function refused(code: SignInErrorCode): ProvisionOutcome {
  return { kind: 'refused', code };
}

// The providers each context has warned about a sign-in refused for its groups.
const warnedUngrouped = new WeakMap<IdentityContext, Set<string>>();

/**
 * A sign-in was refused because the token carried no groups where the provider
 * says they are. Said once per provider, since a misconfigured claim refuses
 * everyone through it, and an operator would otherwise see only the refusals.
 */
function warnUngrouped(ctx: IdentityContext, provider: OidcProvider, view: ClaimsView): void {
  const warned = warnedUngrouped.get(ctx) ?? new Set<string>();
  warnedUngrouped.set(ctx, warned);
  if (warned.has(provider.id)) return;
  warned.add(provider.id);
  const why = view.groupsOverage ? 'the token reports more groups than it carries' : `the token has no "${provider.claims.groups}" claim`;
  ctx.warn(`[tokedex] ${provider.id} sent a sign-in without their groups (${why}), so it was refused; check the provider sends groups at claims.groups (logged once per provider)`);
}

/**
 * Why this token cannot be taken at its word about someone: their groups decide
 * their roles at this provider, and it carries none. The browser carries the
 * authorization request, so someone removed from a group can often leave the
 * groups scope out of it, and at a provider that only sends the claim when asked
 * they would keep the role by doing so. Refused rather than removed, since a token
 * that says nothing is no evidence they left. `userId` also covers a role this
 * provider gave them that its mapping no longer names, which only a sync removes.
 */
function groupsRefusal(provider: OidcProvider, view: ClaimsView, model: AccessModel, userId: string): SignInErrorCode | undefined {
  if (view.claims.groups !== null) return undefined;
  if (provider.roleMapping.sync !== 'on_login' || !provider.trustedClaims.includes('groups')) return undefined;
  const holdsItsRole = (model.identity.assignments.get(userId) ?? []).some((held) => held.source === 'idp' && held.providerId === provider.id);
  if (!holdsItsRole && !providerMapsGroups(provider.id, provider.roleMapping.orgRoles, model.snapshot.workspaces)) return undefined;
  return view.groupsOverage ? 'sso_groups_overage' : 'sso_groups_missing';
}

/**
 * Why a link or a re-authentication through this identity is refused where a
 * sign-in through it would be. Neither synchronises roles, but both count as the
 * recent sign-in a person's personal access tokens need, so someone a provider no
 * longer vouches for could otherwise keep those tokens going from any live session.
 */
function standingRefusal(provider: OidcProvider, view: ClaimsView, model: AccessModel, userId: string): SignInErrorCode | undefined {
  const unread = groupsRefusal(provider, view, model, userId);
  if (unread !== undefined) return unread;
  if (view.claims.groups === null || provider.roleMapping.sync !== 'on_login') return undefined;
  return mapIdentityClaims(view.claims, provider.roleMapping.orgRoles, model.snapshot.workspaces).outcome === 'deny' ? 'sso_no_role' : undefined;
}

/** What a sign-in's mapping may assign: never the super role unless the provider allows it. */
function allowedIntents(provider: OidcProvider, intents: readonly RoleAssignmentIntent[]): readonly RoleAssignmentIntent[] {
  return provider.roleMapping.allowSuperRole ? intents : intents.filter((intent) => intent.role !== SUPER_ROLE);
}

function linkFor(claims: NormalizedClaims, userId: UserId, now: number): StoredIdentityLink {
  return { id: newEntityId('idn', now), userId, providerId: claims.providerId, issuer: claims.issuer, subject: claims.subject, linkedAt: now, status: 'linked' };
}

function displayNameOf(claims: NormalizedClaims): string {
  const fallback = claims.email?.slice(0, claims.email.indexOf('@')) ?? 'New user';
  try {
    return normalizeDisplayName(claims.name ?? fallback);
  } catch {
    return normalizeDisplayName(fallback.slice(0, 80) || 'New user');
  }
}

/**
 * Stage this provider's assignments to match `intents`: add what is new,
 * update what changed, remove what the provider no longer grants, and leave
 * every other source alone. A removal that would leave nobody holding the
 * super role is skipped. Returns whether one was skipped.
 */
function syncAssignments(tx: FoundationAccessTx, provider: OidcProvider, userId: UserId, intents: readonly RoleAssignmentIntent[]): boolean {
  const current = tx.users.assignments(userId).filter((assignment) => assignment.source === 'idp' && assignment.providerId === provider.id);
  for (const intent of intents) {
    const same = current.find((assignment) => assignment.role === intent.role && sameScope(assignment.scope, intent.scope));
    if (same !== undefined && (same.expiresAt ?? null) === (intent.expiresAt ?? null)) continue;
    tx.users.putAssignment(userId, intent, { source: 'idp', providerId: provider.id });
  }
  const superRole = SUPER_ROLE;
  let kept = false;
  for (const assignment of current) {
    if (intents.some((intent) => intent.role === assignment.role && sameScope(intent.scope, assignment.scope))) continue;
    // Counted as the last-admin rule counts, so a removal is never staged
    // that the rule would then refuse, failing the whole sign-in.
    if (isLastingSuperAssignment(assignment, superRole)) {
      const others = tx.users.users().some((user) => user.status === 'active' && tx.users.assignments(user.id).some((held) => held.id !== assignment.id && isLastingSuperAssignment(held, superRole)));
      if (!others) {
        kept = true;
        continue;
      }
    }
    tx.users.removeAssignment(assignment.id);
  }
  // Break-glass is only for holders of the super role: when the provider
  // takes that away, break-glass goes with it rather than blocking the
  // withdrawal the provider made.
  const user = tx.users.user(userId);
  if (user?.breakGlass === true && !tx.users.assignments(userId).some((held) => isLastingSuperAssignment(held, superRole))) {
    tx.users.updateUser(userId, (record) => ({ ...record, breakGlass: false }));
  }
  return kept;
}

async function pendingInviteFor(ctx: IdentityContext, provider: OidcProvider, view: ClaimsView, model: AccessModel): Promise<StoredInvite | undefined> {
  // An invite is taken up by SSO without its link only when the provider's
  // domain rules admit the identity, and the invite names its exact proven
  // address, lets this provider accept it, hands out nothing admin-grade, and
  // is still usable.
  const email = view.claims.email;
  if (email === null || !emailDomainAllowed(provider, view)) return undefined;
  const vs = model.snapshot.workspaces;
  return (await ctx.liveInvites())
    .find((invite) => invite.email === email && invite.methods.providers.includes(provider.id) && !invite.adminGrade && inviteWorkspacesOpen(invite, vs));
}

interface ProvisionInput {
  readonly ctx: IdentityContext;
  readonly c: Context;
  readonly provider: OidcProvider;
  readonly view: ClaimsView;
  readonly transaction: OidcTransaction;
}

/** The identity a round trip proved, as the activity record notes its sign-ins (`personalTokenFresh`). */
function identityOf(view: ClaimsView): string {
  return identityLinkUniqueKey(view.claims.issuer, view.claims.subject);
}

/**
 * Note a link's or a re-authentication's sign-in through the provider, as
 * `completeSignIn` notes a sign-in's. Neither is refused when the note cannot
 * be written, since the identity is proved either way; but at an authoritative
 * provider the note is the recent sign-in the person's personal access tokens
 * need (`personalTokenFresh`), so losing it would stop their tokens with
 * nothing in the log to say why.
 */
async function noteSsoSignIn(ctx: IdentityContext, userId: UserId, provider: OidcProvider, view: ClaimsView, intent: 'link' | 'reauth'): Promise<void> {
  try {
    await ctx.activity.signedIn(userId, 'oidc', { authoritativeSso: provider.authoritative, identity: identityOf(view) });
  } catch (error) {
    const tokens = provider.authoritative ? ', so their personal access tokens may be refused until they next sign in through it' : '';
    ctx.warn(`[tokedex] ${userId}'s ${intent === 'link' ? 'link of' : 're-authentication through'} ${provider.id} could not be noted in their activity record${tokens}: ${describeError(error)}`);
  }
}

/** Sign `user` in, as the commit that made them, or synchronised their roles, left them. */
async function signIn(input: ProvisionInput, user: Pick<UserRecord, 'id' | 'authEpoch'>, method: 'oidc' | 'bootstrap'): Promise<ProvisionOutcome> {
  const { ctx, c, provider, transaction } = input;
  const done = await completeSignIn(ctx, c, user, method, { providerId: provider.id, authoritativeSso: provider.authoritative, identity: identityOf(input.view) });
  return { kind: 'signed_in', setCookie: done.issued.setCookie, target: transaction.returnTo };
}

/**
 * What an identity must meet to be joined to an account, whether JIT makes
 * the account or a signed-in person links it: a proven address the
 * provider's domain rules admit, when it has any, and a groups claim that
 * can be read. Linking is held to it as JIT is, or a person could link a
 * personal account at a multi-audience issuer and sign in with it after the
 * corporate one is gone.
 */
function admissionRefusal(provider: OidcProvider, view: ClaimsView): SignInErrorCode | undefined {
  const restricted = provider.allowedEmailDomains.length > 0 || provider.hostedDomain !== null;
  if (restricted && !emailDomainAllowed(provider, view)) return 'sso_domain_not_allowed';
  if (view.groupsOverage) return 'sso_groups_overage';
  return undefined;
}

/** Accept an invite as this identity: a new user, the invite's roles, and the link, in one commit. */
async function acceptInvite(input: ProvisionInput, inviteId: string): Promise<ProvisionOutcome> {
  const { ctx, provider, view } = input;
  const claims = view.claims;
  if (!view.emailVerified || claims.email === null) return refused('sso_domain_not_allowed');
  const userId = newEntityId('usr', ctx.now());
  let accepted: UserRecord;
  try {
    accepted = await ctx.service.mutate({ kind: 'system' }, {
      action: 'invite.accept',
      resource: { type: 'invite', id: inviteId },
      changedFields: ['status'],
      prefetch: [inviteRef(inviteId)],
      plan: (tx) => {
        const invite = tx.users.invite(inviteId);
        if (invite === undefined) throw new AccessApiError('invalid_link', 'this link is not valid');
        assertInviteUsable(invite, ctx.service.model().snapshot.workspaces, tx.now);
        if (!invite.methods.providers.includes(provider.id)) throw new AccessApiError('invalid_link', 'this invite is not accepted through this provider');
        if (invite.email !== null && invite.email !== claims.email) throw new AccessApiError('invalid_link', 'this invite is for another address');
        if (!inviterMayStillIssue(ctx.service.model(), invite, userId, tx.now)) throw new AccessApiError('invite_revoked', 'whoever sent this invite can no longer grant it');
        if (tx.users.linkBySubject(claims.issuer, claims.subject) !== undefined) throw new AccessApiError('sso_identity_in_use', 'this identity already signs in to an account');
        const user = tx.users.createUser({ id: userId, email: claims.email!, emailVerified: true, displayName: displayNameOf(claims), via: 'invite' });
        for (const intent of invite.assignments) tx.users.putAssignment(user.id, intent, { source: 'invite' });
        tx.users.putLink(linkFor(claims, user.id, tx.now));
        tx.users.putInvite({ ...invite, status: 'accepted', consumedAt: tx.now, consumedBy: user.id });
        return user;
      },
    }, { auditActor: { kind: 'user', publicId: userId, authMethod: 'none' } });
  } catch (error) {
    if (error instanceof AccessApiError) {
      if (error.code === 'sso_identity_in_use' || error.code === 'email_taken') return refused('sso_account_exists');
      if (error.code === 'invalid_link' || error.code === 'invite_revoked' || error.code === 'link_expired' || error.code === 'first_account_required') return refused('invalid_link');
    }
    throw error;
  }
  return signIn(input, accepted, 'oidc');
}

/** What a `login` round trip leads to, decided before anything is written. */
type LoginDecision =
  | { readonly kind: 'refused'; readonly code: SignInErrorCode }
  /** A linked person signs in, after this provider's assignments are synchronised. */
  | { readonly kind: 'linked'; readonly user: UserRecord; readonly mapped: ClaimMappingResult | undefined }
  /** The provider now maps a linked person to no role: that is committed, then the sign-in refused. */
  | { readonly kind: 'withdrawn'; readonly user: UserRecord }
  | { readonly kind: 'invite'; readonly invite: StoredInvite }
  | { readonly kind: 'jit'; readonly mapped: Extract<ClaimMappingResult, { readonly outcome: 'assign' }>; readonly intents: readonly RoleAssignmentIntent[] };

/**
 * What `login` would do now, and the model it was decided on. The replica
 * reads the store first, as the control gate does before a write: on a
 * snapshot that does not yet hold a workspace another replica just made, an
 * invite into it would look like one into a closed workspace, and JIT would
 * make the account instead. That account is linked to the identity, and a
 * linked sign-in never looks for an invite, so the invited role would never
 * be given. The provider has proved the identity by now, so a stranger cannot
 * make the replica read the store.
 */
async function decideLoginNow(ctx: IdentityContext, provider: OidcProvider, view: ClaimsView): Promise<{ readonly model: AccessModel; readonly decision: LoginDecision }> {
  await ctx.catchUp();
  const model = ctx.service.model();
  // The one fact `decideLogin` needs from outside the snapshot: a pending invite the proven address may take up.
  const invite = findLink(model, view.claims) === undefined ? await pendingInviteFor(ctx, provider, view, model) : undefined;
  return { model, decision: decideLogin(provider, view, model, invite) };
}

/**
 * What `login` does with this identity, as a function of the model alone, so
 * the Test sign-in inspector and a real sign-in cannot disagree. An address
 * only ever names an account, never joins an identity to one: a proven
 * address an account already holds is refused before any invite for it is
 * taken up (accepting it would fail on the address anyway).
 */
function decideLogin(provider: OidcProvider, view: ClaimsView, model: AccessModel, invite: StoredInvite | undefined): LoginDecision {
  const claims = view.claims;
  const vs = model.snapshot.workspaces;
  const refuse = (code: SignInErrorCode): LoginDecision => ({ kind: 'refused', code });
  const linked = findLink(model, claims);
  if (linked?.status === 'deprovisioned') return refuse('sso_deprovisioned');
  if (linked !== undefined) {
    const user = model.identity.users.get(linked.userId);
    if (user === undefined || user.status !== 'active') return refuse('user_disabled');
    const unread = groupsRefusal(provider, view, model, user.id);
    if (unread !== undefined) return refuse(unread);
    // Groups the token did not carry are unknown, not empty.
    const mapped = claims.groups === null ? undefined : mapIdentityClaims(claims, provider.roleMapping.orgRoles, vs);
    if (mapped?.outcome === 'deny' && provider.roleMapping.sync === 'on_login') return { kind: 'withdrawn', user };
    return { kind: 'linked', user, mapped };
  }
  if (claims.email !== null && view.emailVerified) {
    const holder = [...model.identity.users.values()].find((user) => user.status !== 'deprovisioned' && user.email === claims.email && user.emailVerified);
    if (holder !== undefined) return refuse('sso_account_exists');
    if (invite !== undefined) return { kind: 'invite', invite };
  }
  if (!provider.jit) return refuse('sso_no_account');
  // JIT admits only a proven address the domain rules admit, and nobody
  // through a provider that has none.
  if (!emailDomainAllowed(provider, view)) return refuse('sso_domain_not_allowed');
  const refusal = admissionRefusal(provider, view);
  if (refusal !== undefined) return refuse(refusal);
  const mapped = mapIdentityClaims(claims, provider.roleMapping.orgRoles, vs);
  if (mapped.outcome === 'deny') return refuse('sso_no_role');
  return { kind: 'jit', mapped, intents: allowedIntents(provider, mapped.assignments) };
}

async function login(input: ProvisionInput): Promise<ProvisionOutcome> {
  const { ctx, provider, view } = input;
  const claims = view.claims;
  const { decision } = await decideLoginNow(ctx, provider, view);
  switch (decision.kind) {
    case 'refused':
      return refused(decision.code);
    case 'invite':
      return acceptInvite(input, decision.invite.id);
    case 'withdrawn': {
      // The provider withdrew access: that is committed before the refusal.
      const user = decision.user;
      await ctx.service.mutate({ kind: 'system' }, {
        action: 'user.roles_set',
        resource: { type: 'user', id: user.id },
        changedFields: ['roleAssignments'],
        reasonCode: 'idp_sync',
        plan: (tx) => {
          syncAssignments(tx, provider, user.id, []);
        },
      }, { skipIfUnchanged: true });
      return refused('sso_no_role');
    }
    case 'linked': {
      const { user, mapped } = decision;
      let keptLastAdmin = false;
      // Signed in as this commit reads them, which can be newer than the
      // model the decision read: on a replica a poll behind, the commit
      // first reads what another replica committed. A sign-out everywhere
      // there still lets this fresh proof in; a person no longer active is
      // refused, as the decision would have refused them.
      const current = await ctx.service.mutate({ kind: 'system' }, {
        action: 'user.roles_set',
        resource: { type: 'user', id: user.id },
        changedFields: ['roleAssignments'],
        reasonCode: 'idp_sync',
        plan: (tx) => {
          const live = tx.users.user(user.id);
          if (live === undefined || live.status !== 'active') return undefined;
          if (mapped !== undefined && mapped.outcome === 'assign' && provider.roleMapping.sync === 'on_login') {
            keptLastAdmin = syncAssignments(tx, provider, user.id, allowedIntents(provider, mapped.assignments));
          }
          return tx.users.user(user.id);
        },
      }, { skipIfUnchanged: true });
      if (current === undefined) return refused('user_disabled');
      if (keptLastAdmin) ctx.warn(`[tokedex] ${provider.id} no longer maps ${user.id} to the ${SUPER_ROLE} role, but they are its last active holder, so it was kept (last_admin_kept)`);
      return signIn(input, current, 'oidc');
    }
    case 'jit': {
      const { mapped, intents } = decision;
      const userId = newEntityId('usr', ctx.now());
      let created: UserRecord;
      try {
        created = await ctx.service.mutate({ kind: 'system' }, {
          action: 'user.create',
          resource: { type: 'user', id: userId },
          changedFields: ['status', 'roleAssignments', 'identities'],
          reasonCode: 'idp_sync',
          plan: (tx) => {
            if (tx.users.linkBySubject(claims.issuer, claims.subject) !== undefined) throw new AccessApiError('sso_identity_in_use', 'this identity is linked elsewhere');
            const user = tx.users.createUser({ id: userId, email: claims.email!, emailVerified: true, displayName: displayNameOf(claims), via: 'jit' });
            for (const intent of intents) tx.users.putAssignment(user.id, intent, { source: 'idp', providerId: provider.id });
            tx.users.putLink(linkFor(claims, user.id, tx.now));
            return user;
          },
        });
      } catch (error) {
        if (error instanceof AccessApiError && (error.code === 'sso_identity_in_use' || error.code === 'email_taken' || error.code === 'unique_conflict')) return refused('sso_account_exists');
        throw error;
      }
      return signIn(input, created, 'oidc');
    }
  }
}

/** The identity's link, from the model's links (every live one, filed under its person) rather than every entity. */
function findLink(model: Pick<AccessModel, 'identityLinks'>, claims: NormalizedClaims): StoredIdentityLink | undefined {
  const key = identityLinkUniqueKey(claims.issuer, claims.subject);
  for (const links of model.identityLinks.values()) {
    const entity = links.find((candidate) => candidate.uniqueKey === key);
    if (entity !== undefined) return linkFromEntity(entity);
  }
  return undefined;
}

/** The session a session-bound round trip was started from, still live and still that person's. */
async function boundSession(ctx: IdentityContext, transaction: OidcTransaction, kind: 'user' | 'master') {
  if (transaction.sessionId === null) return undefined;
  const session = await ctx.sessions.inspect(transaction.sessionId);
  if (session === undefined || session.principal.kind !== kind) return undefined;
  if (kind === 'user' && (session.principal.kind !== 'user' || session.principal.userId !== transaction.userId)) return undefined;
  return session;
}

async function bootstrap(input: ProvisionInput): Promise<ProvisionOutcome> {
  const { ctx, provider, view, transaction } = input;
  const claims = view.claims;
  const session = await boundSession(ctx, transaction, 'master');
  if (session === undefined) return refused('sso_failed');
  if (claims.email === null) return refused('sso_domain_not_allowed');
  const model = ctx.service.model();
  const linked = findLink(model, claims);
  if (linked?.status === 'deprovisioned') return refused('sso_deprovisioned');
  if (linked !== undefined) return refused('sso_account_exists');
  const userId = newEntityId('usr', ctx.now());
  let created: UserRecord;
  try {
    created = await ctx.service.mutate(session.principal, {
      action: 'user.create',
      resource: { type: 'user', id: userId },
      changedFields: ['status', 'roleAssignments', 'identities'],
      plan: (tx) => {
        if (firstAccountExists(tx.users.users(), tx.users.assignments, SUPER_ROLE, tx.now)) throw new AccessApiError('accounts_exist', 'the first account already exists');
        const user = tx.users.createUser({ id: userId, email: claims.email!, emailVerified: view.emailVerified, displayName: displayNameOf(claims), via: 'bootstrap' });
        const intents = [{ role: SUPER_ROLE, scope: {} }];
        for (const intent of intents) tx.users.putAssignment(user.id, intent, { source: 'bootstrap' });
        tx.users.putLink(linkFor(claims, user.id, tx.now));
        return user;
      },
    });
  } catch (error) {
    if (error instanceof AccessApiError && error.code === 'accounts_exist') return refused('sso_account_exists');
    if (error instanceof AccessApiError && (error.code === 'email_taken' || error.code === 'unique_conflict')) return refused('sso_account_exists');
    throw error;
  }
  // The master session becomes the person's: it is not left behind.
  await ctx.sessions.revoke(session.parentId, session.sessionId);
  return signIn(input, created, 'bootstrap');
}

async function link(input: ProvisionInput): Promise<ProvisionOutcome> {
  const { ctx, provider, view, transaction } = input;
  const claims = view.claims;
  const session = await boundSession(ctx, transaction, 'user');
  if (session === undefined || session.principal.kind !== 'user') return refused('sso_failed');
  const principal = session.principal;
  const model = ctx.service.model();
  const linked = findLink(model, claims);
  if (linked?.status === 'deprovisioned') return refused('sso_deprovisioned');
  if (linked !== undefined && linked.userId !== principal.userId) return refused('sso_account_exists');
  const refusal = (linked === undefined ? admissionRefusal(provider, view) : undefined) ?? standingRefusal(provider, view, model, principal.userId);
  if (refusal !== undefined) return refused(refusal);
  if (linked === undefined) {
    try {
      await ctx.service.mutate(principal, {
        action: 'user.identity_link',
        resource: { type: 'user', id: principal.userId },
        changedFields: ['identities'],
        prefetch: [credentialRef(principal.userId)],
        plan: (tx) => {
          tx.users.putLink(linkFor(claims, principal.userId, tx.now));
          // Once linked, a local password survives only as break-glass or by setting.
          const user = tx.users.user(principal.userId);
          const credential = tx.users.credential(principal.userId);
          const settings = tx.users.settings();
          if (user !== undefined && credential?.password != null && !user.breakGlass && !settings.allowLocalPasswordForSsoUsers) {
            tx.users.setCredential({ ...credential, password: null, reset: null });
          }
        },
      });
    } catch (error) {
      if (error instanceof AccessApiError && (error.code === 'unique_conflict' || error.code === 'sso_identity_in_use')) return refused('sso_account_exists');
      throw error;
    }
  }
  // The person just signed in through this provider: that is the recent
  // authoritative sign-in their personal access tokens need (as a reauth
  // is), or linking the corporate provider would stop every token they hold.
  await noteSsoSignIn(ctx, principal.userId, provider, view, 'link');
  return { kind: 'hop', target: transaction.returnTo };
}

async function reauth(input: ProvisionInput): Promise<ProvisionOutcome> {
  const { ctx, provider, view, transaction } = input;
  const claims = view.claims;
  const session = await boundSession(ctx, transaction, 'user');
  if (session === undefined || session.principal.kind !== 'user') return refused('sso_failed');
  const userId = session.principal.userId;
  const refuse = (code: SignInErrorCode, detail?: string): ProvisionOutcome =>
    ({ kind: 'refused', code, actor: coordinatorActorFor(session.principal), ...(detail === undefined ? {} : { detail }) });
  // The identity that came back must be one of this person's.
  const linked = findLink(ctx.service.model(), claims);
  if (linked === undefined || linked.status !== 'linked' || linked.userId !== userId || linked.providerId !== provider.id) return refuse('reauth_identity_mismatch', 'the identity that came back is not one linked to the person confirming');
  if (provider.stepUp === 'require_auth_time') {
    if (claims.authTime === undefined) {
      return refuse('reauth_auth_time_missing', 'the ID token carried no auth_time, so the re-authentication cannot be shown to be recent; configure the provider to issue auth_time when the claims parameter asks for it; or, to accept a completed round trip as proof without knowing when the person signed in, set its stepUp to accept_fresh_login');
    }
    if (claims.authTime < transaction.startedAt - REAUTH_AUTH_TIME_SKEW_MS) {
      const age = Math.ceil((transaction.startedAt - claims.authTime) / 1000);
      return refuse('reauth_auth_time_stale', `the ID token's auth_time is ${age} s before the re-authentication began, and at most ${REAUTH_AUTH_TIME_SKEW_MS / 1000} s is accepted; the person must sign in at the provider again`);
    }
  }
  const refusal = standingRefusal(provider, view, ctx.service.model(), userId);
  if (refusal !== undefined) return refuse(refusal);
  if (!(await ctx.sessions.restamp(session.sessionId, ctx.now()))) return refuse('sso_failed');
  await noteSsoSignIn(ctx, userId, provider, view, 'reauth');
  return { kind: 'hop', target: stepUpConfirmedTarget(transaction.returnTo) };
}

/** The inspector's word for each decision `login` could reach. */
const PREDICTED: Readonly<Record<Exclude<LoginDecision['kind'], 'refused'>, string>> = {
  linked: 'signs_in_linked_user',
  withdrawn: 'sso_no_role',
  invite: 'accepts_invite',
  jit: 'creates_user',
};

async function test(input: ProvisionInput): Promise<ProvisionOutcome> {
  const { ctx, provider, view, transaction } = input;
  const claims = view.claims;
  const session = transaction.sessionId === null ? undefined : await ctx.sessions.inspect(transaction.sessionId);
  if (session === undefined || !principalAllows(session.principal, 'identity.read', {})) return refused('sso_failed');
  // Exactly what a sign-in as this identity would do now.
  const { model, decision } = await decideLoginNow(ctx, provider, view);
  const mapped = claims.groups === null && view.groupsOverage ? undefined : mapIdentityClaims(claims, provider.roleMapping.orgRoles, model.snapshot.workspaces);
  const outcome = decision.kind === 'refused' ? decision.code : PREDICTED[decision.kind];
  const resultId = randomBytes(16).toString('base64url');
  await ctx.service.store.ephemeral.put({
    namespace: 'identity',
    kind: OIDC_TEST_KIND,
    id: resultId,
    parentId: session.sessionId,
    body: {
      providerId: provider.id,
      claims: {
        subject: claims.subject,
        email: claims.email,
        emailVerified: view.emailVerified,
        hostedDomain: view.hostedDomain,
        groups: claims.groups === null ? null : [...claims.groups],
        groupsOverage: view.groupsOverage,
      },
      explain: (mapped?.explain ?? []).map((trace) => ({ ...trace })),
      assignments: mapped?.outcome === 'assign' ? allowedIntents(provider, mapped.assignments).map((intent) => ({ role: intent.role, scope: { ...intent.scope } })) : [],
      outcome,
      at: ctx.now(),
    },
    expiresAt: new Date(ctx.now() + OIDC_TEST_TTL_MS).toISOString(),
  });
  return { kind: 'hop', target: `${transaction.returnTo}#sso_test=${resultId}` };
}

export async function provision(input: ProvisionInput): Promise<ProvisionOutcome> {
  const outcome = await provisionFor(input);
  if (outcome.kind === 'refused' && (outcome.code === 'sso_groups_missing' || outcome.code === 'sso_groups_overage')) warnUngrouped(input.ctx, input.provider, input.view);
  return outcome;
}

async function provisionFor(input: ProvisionInput): Promise<ProvisionOutcome> {
  switch (input.transaction.intent) {
    case 'login':
      return login(input);
    case 'invite':
      return input.transaction.inviteId === null ? refused('invalid_link') : acceptInvite(input, input.transaction.inviteId);
    case 'bootstrap':
      return bootstrap(input);
    case 'link':
      return link(input);
    case 'reauth':
      return reauth(input);
    case 'test':
      return test(input);
  }
}
