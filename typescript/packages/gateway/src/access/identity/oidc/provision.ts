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
// At a provider that pushes its people over SCIM, a signed token joins a
// SCIM record to a person only through the provider's link claim (`sub`, or
// Entra's `oid`) equal to the record's `externalId`, never through an
// address. An unlinked identity whose claim names a record already bound to
// someone with no link at this provider is linked to them, before the address
// is looked at; a linked person whose claim names a record still waiting for
// its person binds it, in the same commit as their sign-in's sync.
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
import { allowedIntents, syncAssignments } from './role-sync.js';
import { assertInviteUsable, inviteWorkspacesOpen, inviterMayStillIssue } from '../invites.js';
import { identityLinkUniqueKey, linkFromEntity, normalizeDisplayName, type StoredIdentityLink, type StoredInvite } from '../records.js';
import { completeSignIn } from '../sign-in.js';
import { SCIM_KINDS, SCIM_NAMESPACE, effectiveActive, scimGroupFromEntity, type ScimUserRecord } from '../../scim/records.js';
import { scimManagement, scimRecordByExternalId, scimRecordById } from '../../scim/scim-tx.js';
import { bindingWorkspaces, governingRecord, pushedGroupKeys, syncProvisionedPeople } from '../../scim/groups.js';
import {
  assertProvisionedAddressFree,
  assertScimOwnership,
  holdsAddress,
  linkedOwnership,
  ownershipRefusalOf,
  scimOwnershipRefusal,
  scimRecordFor,
  soleOwner,
  throwOwnershipRefusal,
  type LinkedOwnership,
  type OwnerLookup,
  type ScimConflict,
  type ScimRecordLookup,
} from '../../scim/ownership.js';
import { bindable, bindRecord, followRecord, type ScimProvider } from '../../scim/users.js';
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
/**
 * Clock skew allowed between the gateway and the provider: how long before a
 * re-authentication began its `auth_time` may be, and how far ahead of the
 * gateway's clock any `auth_time` may be. A sign-in whose `auth_time` is further
 * ahead counts as having none; a re-authentication with one is refused.
 */
const AUTH_TIME_SKEW_MS = 120_000;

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
  if (mapIdentityClaims(view.claims, provider.roleMapping.orgRoles, model.snapshot.workspaces.workspaces).outcome !== 'deny') return undefined;
  // Provider data alone never locks the last active Owner out.
  return soleOwner(modelOwners(model), userId) ? undefined : 'sso_no_role';
}


function linkFor(claims: NormalizedClaims, userId: UserId, now: number): StoredIdentityLink {
  return {
    id: newEntityId('idn', now),
    userId,
    providerId: claims.providerId,
    issuer: claims.issuer,
    subject: claims.subject,
    linkedAt: now,
    status: 'linked',
    ...(claims.directoryId === undefined ? {} : { directoryId: claims.directoryId }),
  };
}

function modelLookup(model: AccessModel): ScimRecordLookup {
  return (providerId, externalId) => scimRecordByExternalId(model.entities, providerId, externalId);
}

function txLookup(tx: FoundationAccessTx): ScimRecordLookup {
  return (providerId, externalId) => tx.scim.byExternalId(providerId, externalId);
}

/**
 * A provisioned person's address, proven: once a verified ID token carries the
 * address the provider pushed, it counts as verified, so nobody else can take it
 * proven. Left unproven when someone else already holds it proven.
 */
function proveProvisionedEmail(tx: FoundationAccessTx, userId: string, view: ClaimsView): void {
  const email = view.claims.email;
  if (!view.emailVerified || email === null || tx.scim.boundTo(userId) === undefined) return;
  const user = tx.users.user(userId);
  if (user === undefined || user.emailVerified || user.email !== email) return;
  if (tx.users.users().some((other) => other.id !== userId && other.status !== 'deprovisioned' && other.email === email && other.emailVerified)) return;
  tx.users.updateUser(userId, (current) => ({ ...current, emailVerified: true }));
}

/**
 * The person's view with the groups the provider pushed over SCIM in place of
 * the token's, when the record that binds them takes its roles from those
 * groups (`governingRecord`). Chosen by the person, once the sign-in knows who
 * it is, never by the token's claim: a person no record binds yet keeps their
 * token's groups, and a bound person's token without the claim never switches
 * back to them. Sign-in, a link, re-authentication and the inspector all read
 * groups through here.
 */
function withPushedGroups(provider: OidcProvider, view: ClaimsView, model: AccessModel, userId: string): ClaimsView {
  if (provider.scim === null) return view;
  const scim = provider as ScimProvider;
  const record = governingRecord(scim, scimManagement(model.entities, userId));
  if (record === undefined) return view;
  const groups = pushedGroupKeys(scim, record, (id) => {
    const entity = model.entities.get(`${SCIM_NAMESPACE}/${SCIM_KINDS.group}/${id}`);
    return entity === undefined ? undefined : scimGroupFromEntity(entity);
  });
  return { ...view, claims: { ...view.claims, groups: [...groups] }, groupsOverage: false };
}

/**
 * A commit's sync for a person whose pushed groups govern them, as it reads
 * them (so a record this commit bound counts): their roles and budgets, and
 * whether those groups now map them to no role. Undefined for anyone else.
 */
function syncPushedGroups(tx: FoundationAccessTx, provider: OidcProvider, userId: string): { readonly kept: boolean; readonly denies: boolean } | undefined {
  if (provider.scim === null) return undefined;
  const scim = provider as ScimProvider;
  const record = governingRecord(scim, tx.scim.boundTo(userId));
  if (record === undefined) return undefined;
  const workspaces = bindingWorkspaces(tx);
  const denies = mapIdentityClaims({ providerId: provider.id, groups: pushedGroupKeys(scim, record, (id) => tx.scim.group(id)) }, provider.roleMapping.orgRoles, workspaces).outcome === 'deny';
  return { kept: syncProvisionedPeople(tx, scim, [record.id], workspaces).length > 0, denies };
}

function modelOwners(model: AccessModel): OwnerLookup {
  return { users: () => model.identity.users.values(), assignments: (id) => model.identity.assignments.get(id) ?? [] };
}

function txOwners(tx: FoundationAccessTx): OwnerLookup {
  return { users: () => tx.users.users(), assignments: (id) => tx.users.assignments(id) };
}

/**
 * The SCIM record this unlinked identity proves to be its person's: a live
 * record keyed by its claim, bound to someone who has no link, live or a
 * tombstone, at this provider. Anyone who does is joined to an identity only
 * as today, so a record can never move a person to another identity.
 */
function scimLinkTarget(provider: OidcProvider, claims: NormalizedClaims, model: AccessModel): { readonly user: UserRecord; readonly record: ScimUserRecord } | undefined {
  const record = scimRecordFor(provider, claims, modelLookup(model));
  if (record === undefined || record.state !== 'live' || record.userId === null) return undefined;
  const user = model.identity.users.get(record.userId);
  if (user === undefined || user.status === 'deprovisioned') return undefined;
  const links = model.identityLinks.get(user.id) ?? [];
  if (links.some((entity) => linkFromEntity(entity).providerId === provider.id)) return undefined;
  return { user, record };
}

/** A record of this provider still waiting for its person, which this linked person's token proves is theirs. */
function scimWaitingRecord(provider: OidcProvider, claims: NormalizedClaims, model: AccessModel): ScimUserRecord | undefined {
  const record = scimRecordFor(provider, claims, modelLookup(model));
  return record !== undefined && record.state === 'live' && record.userId === null ? record : undefined;
}

function displayNameOf(claims: NormalizedClaims): string {
  const fallback = claims.email?.slice(0, claims.email.indexOf('@')) ?? 'New user';
  try {
    return normalizeDisplayName(claims.name ?? fallback);
  } catch {
    return normalizeDisplayName(fallback.slice(0, 80) || 'New user');
  }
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

/**
 * When the person last proved who they are, as a session's step-up counts it
 * (`authenticatedAt`). A sign-in asks for no new login, so the provider may
 * answer from a session it already holds: only its `auth_time` says when the
 * person really signed in. Without one the session starts with no step-up (0),
 * and a re-authentication, which asks for a new login, gives it one.
 */
function provenAt(view: ClaimsView, now: number): number {
  const authTime = authTimeOf(view, now);
  return authTime === undefined ? 0 : Math.max(0, Math.min(authTime, now));
}

/**
 * The ID token's `auth_time`, absent when it is more than the skew ahead of
 * the gateway's clock. A login the provider dates later than that proves no
 * sign-in yet, and with no bound one login would stay fresh for as long as
 * the provider's clock runs ahead: long enough to outlive its claim.
 */
function authTimeOf(view: ClaimsView, now: number): number | undefined {
  const authTime = view.claims.authTime;
  return authTime === undefined || authTime > now + AUTH_TIME_SKEW_MS ? undefined : Math.floor(authTime);
}

/** The provider login behind `view`, by its own `auth_time`: the cap at now in `provenAt` must not make it two. */
function loginOf(provider: Pick<OidcProvider, 'id'>, view: ClaimsView, now: number): { readonly login?: string } {
  const authTime = authTimeOf(view, now);
  return authTime === undefined ? {} : { login: `${provider.id}.${authTime}` };
}

/** Sign `user` in, as the commit that made them, or synchronised their roles, left them. */
async function signIn(input: ProvisionInput, user: Pick<UserRecord, 'id' | 'authEpoch'>, method: 'oidc' | 'bootstrap'): Promise<ProvisionOutcome> {
  const { ctx, c, provider, transaction } = input;
  const done = await completeSignIn(ctx, c, user, method, { providerId: provider.id, authoritativeSso: provider.authoritative, identity: identityOf(input.view), authenticatedAt: provenAt(input.view, ctx.now()), ...loginOf(provider, input.view, ctx.now()) });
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
  if (restricted) {
    const refusal = addressRefusal(provider, view);
    if (refusal !== undefined) return refusal;
  }
  if (view.groupsOverage) return 'sso_groups_overage';
  return undefined;
}

/**
 * Why an address does not admit an identity: none was sent or proven
 * (`sso_email_unverified`), or the domain rules refuse it, which they do for
 * every address when the provider has none.
 */
function addressRefusal(provider: OidcProvider, view: ClaimsView): SignInErrorCode | undefined {
  if (view.claims.email === null || !view.emailVerified) return 'sso_email_unverified';
  return emailDomainAllowed(provider, view) ? undefined : 'sso_domain_not_allowed';
}

/** Accept an invite as this identity: a new user, the invite's roles, and the link, in one commit. */
async function acceptInvite(input: ProvisionInput, inviteId: string): Promise<ProvisionOutcome> {
  const { ctx, provider, view } = input;
  const claims = view.claims;
  if (!view.emailVerified || claims.email === null) return refused('sso_email_unverified');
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
        assertScimOwnership(provider, claims, txLookup(tx), userId);
        assertProvisionedAddressFree(tx, claims.email!);
        const user = tx.users.createUser({ id: userId, email: claims.email!, emailVerified: true, displayName: displayNameOf(claims), via: 'invite' });
        for (const intent of invite.assignments) tx.users.putAssignment(user.id, intent, { source: 'invite' });
        tx.users.putLink(linkFor(claims, user.id, tx.now));
        tx.users.putInvite({ ...invite, status: 'accepted', consumedAt: tx.now, consumedBy: user.id });
        return user;
      },
    }, { auditActor: { kind: 'user', publicId: userId, authMethod: 'none' } });
  } catch (error) {
    const owned = ownershipRefusalOf(error);
    if (owned !== undefined) return refused(owned);
    if (error instanceof AccessApiError) {
      if (error.code === 'email_taken') return refused('sso_account_exists');
      if (error.code === 'invalid_link' || error.code === 'invite_revoked' || error.code === 'link_expired' || error.code === 'first_account_required') return refused('invalid_link');
    }
    throw error;
  }
  return signIn(input, accepted, 'oidc');
}

/** What a `login` round trip leads to, decided before anything is written. */
type LoginDecision =
  /** `conflict`: a record bound to someone else names this linked person's identity, which the refusal records. */
  | { readonly kind: 'refused'; readonly code: SignInErrorCode; readonly conflict?: ScimConflict }
  /**
   * A linked person signs in, after this provider's assignments are
   * synchronised; `binds` is a SCIM record waiting for them, bound in the same commit.
   */
  /** `ownership`: what the provider's records refused, waived because `user` is the sole Owner (`kept`). */
  | { readonly kind: 'linked'; readonly user: UserRecord; readonly mapped: ClaimMappingResult | undefined; readonly binds?: ScimUserRecord; readonly ownership?: LinkedOwnership }
  /** An identity is linked to the person its provider provisioned over SCIM, then signs in as `linked` does. */
  | { readonly kind: 'scim_link'; readonly user: UserRecord; readonly record: ScimUserRecord; readonly mapped: ClaimMappingResult | undefined; readonly syncs: boolean }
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
    // The provider's records say whose identity this is: someone else's, or deleted, refuses it.
    const ownership = linkedOwnership(provider, claims, linked, user.id, modelLookup(model), modelOwners(model), true);
    if (ownership.refusal !== undefined && !ownership.kept) return { kind: 'refused', code: ownership.refusal, ...(ownership.conflict === undefined ? {} : { conflict: ownership.conflict }) };
    const grouped = withPushedGroups(provider, view, model, user.id);
    const unread = groupsRefusal(provider, grouped, model, user.id);
    if (unread !== undefined) return refuse(unread);
    // Groups the token did not carry are unknown, not empty.
    const mapped = grouped.claims.groups === null ? undefined : mapIdentityClaims(grouped.claims, provider.roleMapping.orgRoles, vs.workspaces);
    const binds = scimWaitingRecord(provider, claims, model);
    // A waiting record this identity proves may bind in the commit, whose pushed groups then govern: the commit decides.
    const governsOnBind = binds !== undefined && provider.scim !== null && provider.scim.groups !== null;
    // Provider data alone never locks the last active Owner out: they sign in, and the commit judges it again.
    if (mapped?.outcome === 'deny' && provider.roleMapping.sync === 'on_login' && !governsOnBind && !soleOwner(modelOwners(model), user.id)) return { kind: 'withdrawn', user };
    return { kind: 'linked', user, mapped, ...(binds === undefined ? {} : { binds }), ...(ownership.refusal === undefined ? {} : { ownership }) };
  }
  // Before the address: a person a provider provisioned is found by its claim, never by an address.
  const provisioned = scimLinkTarget(provider, claims, model);
  if (provisioned !== undefined) {
    const { user, record } = provisioned;
    if (user.status !== 'active' || !effectiveActive(record)) return refuse('user_disabled');
    // A first link, held to what any first link through this provider is; the groups are those that govern this person.
    const grouped = withPushedGroups(provider, view, model, user.id);
    const admission = admissionRefusal(provider, grouped);
    if (admission !== undefined) return refuse(admission);
    const unread = groupsRefusal(provider, grouped, model, user.id);
    if (unread !== undefined) return refuse(unread);
    if (provider.roleMapping.sync === 'initial') {
      // A person the provider made gets the initial mapping at this first sign-in, as JIT's
      // creation would have given it; a person who existed before keeps what they hold.
      if (user.via !== 'scim') return { kind: 'scim_link', user, record, mapped: undefined, syncs: false };
      const mapped = mapIdentityClaims(grouped.claims, provider.roleMapping.orgRoles, vs.workspaces);
      if (mapped.outcome === 'deny') return refuse('sso_no_role');
      return { kind: 'scim_link', user, record, mapped, syncs: true };
    }
    const mapped = grouped.claims.groups === null ? undefined : mapIdentityClaims(grouped.claims, provider.roleMapping.orgRoles, vs.workspaces);
    return { kind: 'scim_link', user, record, mapped, syncs: true };
  }
  // An identity the provider provisions for someone else, or deleted, is never joined to anyone else.
  const owned = scimOwnershipRefusal(provider, claims, modelLookup(model), null);
  if (owned !== undefined) return refuse(owned);
  if (claims.email !== null && view.emailVerified) {
    // A person a provider provisions holds their address before a sign-in proves it.
    const holder = [...model.identity.users.values()].find((user) => user.email === claims.email && holdsAddress(user, scimManagement(model.entities, user.id) !== undefined));
    if (holder !== undefined) return refuse('sso_account_exists');
    if (invite !== undefined) return { kind: 'invite', invite };
  }
  if (!provider.jit) return refuse('sso_no_account');
  // JIT admits only a proven address the domain rules admit, and nobody
  // through a provider that has none.
  const unadmitted = addressRefusal(provider, view);
  if (unadmitted !== undefined) return refuse(unadmitted);
  const refusal = admissionRefusal(provider, view);
  if (refusal !== undefined) return refuse(refusal);
  const mapped = mapIdentityClaims(claims, provider.roleMapping.orgRoles, vs.workspaces);
  if (mapped.outcome === 'deny') return refuse('sso_no_role');
  return { kind: 'jit', mapped, intents: allowedIntents(provider, mapped.assignments) };
}

/**
 * Marks a record whose identity a sign-in proved is another person's, so the
 * provider's later status changes fail where it shows them, rather than act on
 * the wrong account (`assertNoConflict`), and the inventory lists it. Says
 * whether the mark is in the store: only then are those changes refused.
 */
async function recordConflict(ctx: IdentityContext, provider: OidcProvider, conflict: ScimConflict): Promise<boolean> {
  try {
    await ctx.service.mutate({ kind: 'system' }, {
      action: 'scim_user.update',
      resource: { type: 'scim_user', id: conflict.recordId },
      changedFields: ['provisioning'],
      reasonCode: 'idp_sync',
      plan: (tx) => {
        const record = tx.scim.user(conflict.recordId);
        if (record === undefined || record.state !== 'live' || record.userId === conflict.userId || record.conflictUserId !== null) return;
        tx.scim.put({ ...record, conflictUserId: conflict.userId });
      },
    }, { skipIfUnchanged: true });
  } catch {
    // Answered below from what the store holds.
  }
  const marked = scimRecordById(ctx.service.model().entities, conflict.recordId)?.conflictUserId != null;
  if (marked) ctx.warn(`[tokedex] ${provider.id} provisions an identity for one person that ${conflict.userId} signs in with; its status changes are refused until an administrator reconciles them (scim_conflict)`);
  else ctx.warn(`[tokedex] ${provider.id} provisions an identity for one person that ${conflict.userId} signs in with, but the conflict could not be recorded, so its status changes still act on that person; the next sign-in retries (scim_conflict_unrecorded)`);
  return marked;
}

/**
 * Acts on a `linkedOwnership` answer: records its conflict, notes a waived
 * refusal, and returns the refusal that stands, if any.
 */
async function settleOwnership(ctx: IdentityContext, provider: OidcProvider, ownership: LinkedOwnership, userId: string, what: string): Promise<SignInErrorCode | undefined> {
  if (ownership.conflict !== undefined) await recordConflict(ctx, provider, ownership.conflict);
  if (ownership.refusal === undefined) return undefined;
  if (!ownership.kept) return ownership.refusal;
  ctx.warn(`[tokedex] ${provider.id}'s records refuse ${userId}'s identity (${ownership.refusal}), but they are the last active ${SUPER_ROLE} holder, so the ${what} completes (last_admin_kept)`);
  return undefined;
}

async function login(input: ProvisionInput): Promise<ProvisionOutcome> {
  const { ctx, provider, view } = input;
  const claims = view.claims;
  const { decision } = await decideLoginNow(ctx, provider, view);
  switch (decision.kind) {
    case 'refused':
      if (decision.conflict !== undefined) await recordConflict(ctx, provider, decision.conflict);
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
    case 'scim_link': {
      const { user, mapped, syncs } = decision;
      let keptLastAdmin = false;
      let denied = false;
      let current: UserRecord | undefined;
      try {
        current = await ctx.service.mutate({ kind: 'system' }, {
          action: 'user.identity_link',
          resource: { type: 'user', id: user.id },
          changedFields: ['identities', 'roleAssignments'],
          reasonCode: 'scim_sync',
          plan: (tx) => {
            // As the commit reads them: still this provider's live record, still bound to an active person with no link here.
            const record = tx.scim.byExternalId(provider.id, decision.record.externalId);
            const live = tx.users.user(user.id);
            if (record?.state !== 'live' || record.userId !== user.id || !effectiveActive(record) || live?.status !== 'active') return undefined;
            if (tx.users.links(user.id).some((held) => held.providerId === provider.id)) return undefined;
            assertScimOwnership(provider, claims, txLookup(tx), user.id);
            tx.users.putLink(linkFor(claims, user.id, tx.now));
            proveProvisionedEmail(tx, user.id, view);
            const pushed = syncPushedGroups(tx, provider, user.id);
            if (pushed !== undefined) {
              keptLastAdmin = pushed.kept;
              denied = pushed.denies && !soleOwner(txOwners(tx), user.id);
            } else if (mapped !== undefined && syncs) {
              denied = mapped.outcome === 'deny';
              keptLastAdmin = syncAssignments(tx, provider, user.id, mapped.outcome === 'assign' ? allowedIntents(provider, mapped.assignments) : []);
            }
            return tx.users.user(user.id);
          },
        });
      } catch (error) {
        const owned = ownershipRefusalOf(error);
        if (owned !== undefined) return refused(owned);
        if (error instanceof AccessApiError && error.code === 'unique_conflict') return refused('sso_account_exists');
        throw error;
      }
      if (current === undefined) return refused('user_disabled');
      if (keptLastAdmin) ctx.warn(`[tokedex] ${provider.id} no longer maps ${user.id} to the ${SUPER_ROLE} role, but they are its last active holder, so it was kept (last_admin_kept)`);
      if (denied) return refused('sso_no_role');
      return signIn(input, current, 'oidc');
    }
    case 'linked': {
      const { user, mapped, binds, ownership } = decision;
      let keptLastAdmin = false;
      let denied = false;
      let excepted = false;
      if (ownership !== undefined) await settleOwnership(ctx, provider, ownership, user.id, 'sign-in');
      // Signed in as this commit reads them, which can be newer than the
      // model the decision read: on a replica a poll behind, the commit
      // first reads what another replica committed. A sign-out everywhere
      // there still lets this fresh proof in; a person no longer active is
      // refused, as the decision would have refused them.
      let current: UserRecord | undefined;
      try {
      const commit = (bind: boolean) => ctx.service.mutate({ kind: 'system' }, {
        action: 'user.roles_set',
        resource: { type: 'user', id: user.id },
        changedFields: ['roleAssignments'],
        reasonCode: 'idp_sync',
        plan: (tx) => {
          const live = tx.users.user(user.id);
          if (live === undefined || live.status !== 'active') return undefined;
          if (provider.scim !== null) {
            const scim = provider as ScimProvider;
            // Judged again on what this commit reads, the last-Owner waiver included: an Owner handed over meanwhile ends it.
            const link = tx.users.linkBySubject(claims.issuer, claims.subject);
            const held = linkedOwnership(provider, claims, link ?? {}, user.id, txLookup(tx), txOwners(tx), true);
            if (!held.kept) throwOwnershipRefusal(held.refusal);
            // Entra's object id, recorded on a link that has none, is how a later SCIM push finds this person.
            if (link !== undefined && link.providerId === provider.id && link.directoryId === undefined && claims.directoryId !== undefined) tx.users.putLink({ ...link, directoryId: claims.directoryId });
            proveProvisionedEmail(tx, user.id, view);
            // A record waiting for its person: this signed token is the proof that it is them.
            const waiting = binds === undefined ? undefined : tx.scim.user(binds.id);
            if (bind && waiting !== undefined && waiting.state === 'live' && waiting.userId === null && bindable(tx, scim, waiting, live)) {
              const bound = bindRecord(waiting, live);
              tx.scim.put(bound);
              followRecord(tx, scim, bound);
              if (tx.users.user(user.id)?.status !== 'active') return undefined;
            }
          }
          // A person their pushed groups govern (bound in this commit included) takes their roles from them, never from the token.
          const pushed = syncPushedGroups(tx, provider, user.id);
          const denies = pushed !== undefined ? pushed.denies : mapped?.outcome === 'deny' && provider.roleMapping.sync === 'on_login';
          if (pushed !== undefined) keptLastAdmin = pushed.kept;
          else if (mapped !== undefined && provider.roleMapping.sync === 'on_login') keptLastAdmin = syncAssignments(tx, provider, user.id, mapped.outcome === 'assign' ? allowedIntents(provider, mapped.assignments) : []);
          // Mapped to no role, they sign in only as the last active Owner, judged on what this commit reads.
          excepted = denies && soleOwner(txOwners(tx), user.id);
          denied = denies && !excepted;
          return tx.users.user(user.id);
        },
      }, { skipIfUnchanged: true });
      try {
        current = await commit(true);
      } catch (error) {
        // A waiting record that says inactive would disable the last Owner: it keeps waiting, and the sign-in completes.
        if (!(error instanceof AccessApiError && error.code === 'last_admin') || binds === undefined) throw error;
        ctx.warn(`[tokedex] ${provider.id}'s record for ${user.id} says inactive, but they are the last active ${SUPER_ROLE} holder, so it was left waiting (last_admin_kept)`);
        current = await commit(false);
      }
      } catch (error) {
        const owned = ownershipRefusalOf(error);
        if (owned !== undefined) return refused(owned);
        throw error;
      }
      if (current === undefined) return refused('user_disabled');
      if (keptLastAdmin) ctx.warn(`[tokedex] ${provider.id} no longer maps ${user.id} to the ${SUPER_ROLE} role, but they are its last active holder, so it was kept (last_admin_kept)`);
      if (denied) return refused('sso_no_role');
      if (excepted && !keptLastAdmin) ctx.warn(`[tokedex] ${provider.id} maps ${user.id} to no role, but they are the last active ${SUPER_ROLE} holder, so the sign-in completes (last_admin_kept)`);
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
            assertScimOwnership(provider, claims, txLookup(tx), userId);
            assertProvisionedAddressFree(tx, claims.email!);
            const user = tx.users.createUser({ id: userId, email: claims.email!, emailVerified: true, displayName: displayNameOf(claims), via: 'jit' });
            for (const intent of intents) tx.users.putAssignment(user.id, intent, { source: 'idp', providerId: provider.id });
            tx.users.putLink(linkFor(claims, user.id, tx.now));
            return user;
          },
        });
      } catch (error) {
        const owned = ownershipRefusalOf(error);
        if (owned !== undefined) return refused(owned);
        if (error instanceof AccessApiError && (error.code === 'email_taken' || error.code === 'unique_conflict')) return refused('sso_account_exists');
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
  if (claims.email === null) return refused('sso_email_unverified');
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
        assertScimOwnership(provider, claims, txLookup(tx), userId);
        const user = tx.users.createUser({ id: userId, email: claims.email!, emailVerified: view.emailVerified, displayName: displayNameOf(claims), via: 'bootstrap' });
        const intents = [{ role: SUPER_ROLE, scope: {} }];
        for (const intent of intents) tx.users.putAssignment(user.id, intent, { source: 'bootstrap' });
        tx.users.putLink(linkFor(claims, user.id, tx.now));
        return user;
      },
    });
  } catch (error) {
    const owned = ownershipRefusalOf(error);
    if (owned !== undefined) return refused(owned);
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
  // Confirming a link they hold proves it as a sign-in does; a first link proves nothing yet, so it marks nothing.
  const owned = linked !== undefined
    ? await settleOwnership(ctx, provider, linkedOwnership(provider, claims, linked, principal.userId, modelLookup(model), modelOwners(model), false), principal.userId, 'link')
    : scimOwnershipRefusal(provider, claims, modelLookup(model), principal.userId);
  const grouped = withPushedGroups(provider, view, model, principal.userId);
  const refusal = owned ?? (linked === undefined ? admissionRefusal(provider, grouped) : undefined) ?? standingRefusal(provider, grouped, model, principal.userId);
  if (refusal !== undefined) return refused(refusal);
  if (linked === undefined) {
    try {
      await ctx.service.mutate(principal, {
        action: 'user.identity_link',
        resource: { type: 'user', id: principal.userId },
        changedFields: ['identities'],
        prefetch: [credentialRef(principal.userId)],
        plan: (tx) => {
          assertScimOwnership(provider, claims, txLookup(tx), principal.userId);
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
      const owned = ownershipRefusalOf(error);
      if (owned !== undefined) return refused(owned);
      if (error instanceof AccessApiError && error.code === 'unique_conflict') return refused('sso_account_exists');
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
  // An auth_time is held to the window under either setting; accept_fresh_login waives only a missing one, not one
  // too far ahead, which would count from now with no login and leave that login a second approval later.
  const now = ctx.now();
  const authTime = authTimeOf(view, now);
  if (authTime === undefined) {
    if (provider.stepUp === 'require_auth_time' || claims.authTime !== undefined) {
      return refuse('reauth_auth_time_missing', claims.authTime === undefined
        ? 'the ID token carried no auth_time, so the re-authentication cannot be shown to be recent; configure the provider to issue auth_time when the claims parameter asks for it; or, to accept a completed round trip as proof without knowing when the person signed in, set its stepUp to accept_fresh_login'
        : `the ID token's auth_time is ${Math.ceil((claims.authTime - now) / 1000)} s ahead of the gateway's clock, and at most ${AUTH_TIME_SKEW_MS / 1000} s ahead is accepted, so the confirmation is refused; set the provider's and the gateway's clocks right`);
    }
  } else if (authTime < transaction.startedAt - AUTH_TIME_SKEW_MS) {
    const age = Math.ceil((transaction.startedAt - authTime) / 1000);
    return refuse('reauth_auth_time_stale', `the ID token's auth_time is ${age} s before the re-authentication began, and at most ${AUTH_TIME_SKEW_MS / 1000} s is accepted; the person must sign in at the provider again`);
  }
  const model = ctx.service.model();
  // Held to what a sign-in is: the same check, its conflict recorded, its last-Owner waiver.
  const owned = await settleOwnership(ctx, provider, linkedOwnership(provider, claims, linked, userId, modelLookup(model), modelOwners(model), true), userId, 're-authentication');
  if (owned !== undefined) return refuse(owned);
  const refusal = standingRefusal(provider, withPushedGroups(provider, view, model, userId), model, userId);
  if (refusal !== undefined) return refuse(refusal);
  // Stamped as a sign-in through the same provider login is, from its auth_time: one login is one confirmation,
  // whichever way it reaches a session. A completed round trip without one (accept_fresh_login) counts from now.
  const authenticatedAt = authTime === undefined ? now : provenAt(view, now);
  if (!(await ctx.sessions.restamp(session.sessionId, authenticatedAt, loginOf(provider, view, now).login))) return refuse('sso_failed');
  await noteSsoSignIn(ctx, userId, provider, view, 'reauth');
  return { kind: 'hop', target: stepUpConfirmedTarget(transaction.returnTo) };
}

/** The inspector's word for each decision `login` could reach. */
const PREDICTED: Readonly<Record<Exclude<LoginDecision['kind'], 'refused'>, string>> = {
  linked: 'signs_in_linked_user',
  scim_link: 'links_provisioned_user',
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
  // The groups a sign-in would map: the pushed ones, where they decide.
  const person = decision.kind === 'linked' || decision.kind === 'scim_link' || decision.kind === 'withdrawn' ? decision.user.id : null;
  const shown = person === null ? view : withPushedGroups(provider, view, model, person);
  const mapped = shown.claims.groups === null && shown.groupsOverage ? undefined : mapIdentityClaims(shown.claims, provider.roleMapping.orgRoles, model.snapshot.workspaces.workspaces);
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
        groups: shown.claims.groups === null ? null : [...shown.claims.groups],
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
