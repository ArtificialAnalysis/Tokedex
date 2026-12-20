// Human identity: users, identity-provider links, role assignments, invites,
// offboarding and progressive disclosure.
//
// Roles are stored ONLY as foundation role assignments (`rol_…`), one row per
// scope; the workspaces model gives them meaning through `grantsFor` and
// never keeps a role of its own. That is what makes a demotion, an IdP sync
// or an expiry narrow every session and token at once.

import type { AccessJson } from '@tokedex/ports';
import type { IdentityTier, UserStatus } from '@tokedex/gateway-dashboard/user-management';
import type { KeyOwner } from '../../auth/access-types.js';
import { isContainerId, type EntityId } from './ids.js';
import type { ActorRef, RotationGrace } from './keys.js';
import type { AuthzResource } from './permissions.js';

// The wire vocabularies the dashboard parses are defined once, beside its
// reply types, and re-exported here for the foundation and the workspaces
// model.
export type { IdentityTier, UserStatus };

export type UserId = EntityId<'usr'>;

export interface UserRecord {
  readonly id: UserId;
  /** NFKC, trimmed, lower-cased; unique among users that are not deprovisioned. */
  readonly email: string;
  /** Set only by an identity provider's verified claim, never by holding a link. */
  readonly emailVerified: boolean;
  readonly displayName: string;
  /** `deprovisioned` is terminal. */
  readonly status: UserStatus;
  readonly statusChangedAt: number | null;
  readonly statusChangedBy: ActorRef | null;
  /** Holds the super role and a password; exempt from SSO-required. */
  readonly breakGlass: boolean;
  /** Incremented to end every session and the outstanding reset link. */
  readonly authEpoch: number;
  /** `scim`: an identity provider pushed them over SCIM before they first signed in. */
  readonly via: 'bootstrap' | 'invite' | 'jit' | 'scim';
  readonly createdAt: number;
  readonly createdBy: ActorRef;
}

/**
 * Password material, kept in its own kind so it is never in the snapshot, the
 * change log or a user view. The pepper version names which
 * `password-pepper.key` generation the hash was made under.
 */
export interface UserCredentialRecord {
  readonly userId: UserId;
  readonly password: { readonly phc: string; readonly pepperVersion: number; readonly setAt: number } | null;
  readonly reset: { readonly verifier: string; readonly expiresAt: number; readonly createdAt: number; readonly createdBy: ActorRef } | null;
}

/**
 * What a user view shows beyond the record. Identities list the provider and
 * issuer host, never the subject; sign-in activity comes from the ephemeral
 * store, so signing in never writes an audited revision. Sessions and
 * identities are shown only to install-scope `users.read`.
 */
export interface UserView extends UserRecord {
  readonly identities: readonly { readonly providerId: string; readonly issuerHost: string }[];
  readonly assignments: readonly RoleAssignment[];
  readonly lastSignInAt: number | null;
  readonly lastSignInMethod: string | null;
  readonly lastSeenAt: number | null;
}

/** One user per `(issuer, subject)`; emails never link identities. */
export interface IdentityLink {
  readonly id: EntityId<'idn'>;
  readonly userId: UserId;
  readonly providerId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly linkedAt: number;
}

// ── Roles ────────────────────────────────────────────────────────────────────

/** An org role applies install-wide; a workspace role to one workspace. */
export type RoleScopeKind = 'install' | 'workspace';

/**
 * A role in the workspaces catalogue. Whether it is admin-grade is never
 * declared: it is derived from the grants it confers
 * (`assignmentsAreAdminGrade`), so the registry's permission flags are the one
 * source of truth for step-up, email-bound invites and their 24 h bound.
 */
export interface RoleSpec {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  /** Where an assignment of this role may apply; `install` means unscoped. */
  readonly scopeKinds: readonly RoleScopeKind[];
  /** Higher outranks lower within a scope kind; IdP mapping keeps the highest match. */
  readonly rank: number;
}

/** A workspace's id (`ws_…`), or nothing for install scope. */
export interface RoleScope {
  readonly workspaceId?: string;
}

export type RoleAssignmentSource = 'manual' | 'idp' | 'invite' | 'bootstrap';

export interface RoleAssignment {
  readonly id: EntityId<'rol'>;
  readonly userId: UserId;
  readonly role: string;
  readonly scope: RoleScope;
  readonly source: RoleAssignmentSource;
  /** The provider that manages it when `source` is `idp`. */
  readonly providerId: string | null;
  /** Access end: past it the assignment grants nothing and dependent keys are suspended. */
  readonly expiresAt: number | null;
  readonly createdAt: number;
  readonly createdBy: ActorRef;
}

export interface RoleAssignmentIntent {
  readonly role: string;
  readonly scope: RoleScope;
  readonly expiresAt?: number | null;
}

export function roleScopeKind(scope: RoleScope): RoleScopeKind {
  return scope.workspaceId === undefined ? 'install' : 'workspace';
}

/** Why a role scope is not valid for a role, or undefined when it is. */
export function roleScopeProblem(role: Pick<RoleSpec, 'id' | 'scopeKinds'>, scope: RoleScope): string | undefined {
  const kind = roleScopeKind(scope);
  if (!role.scopeKinds.includes(kind)) return `role ${role.id} cannot be assigned at ${kind} scope`;
  if (scope.workspaceId !== undefined && !isContainerId(scope.workspaceId)) return 'workspace scope names a workspace id (ws_…)';
  return undefined;
}

/** The identity half of an access model: who exists, and every role they were assigned. */
export interface IdentitySnapshotView {
  readonly users: ReadonlyMap<string, UserRecord>;
  /** Every assignment by user id, expired ones included; `grantsFor` filters. */
  readonly assignments: ReadonlyMap<string, readonly RoleAssignment[]>;
}

/** Assignments that still grant at `now`. */
export function liveAssignments(assignments: readonly RoleAssignment[], now: number): readonly RoleAssignment[] {
  return assignments.filter((assignment) => assignment.expiresAt === null || now < assignment.expiresAt);
}

/**
 * One user's assignments that still grant at `now`, from an assignments-by-user
 * view: the snapshot's identity view, or the workspaces state that keeps it.
 */
export function liveAssignmentsOf(identity: { readonly assignments: ReadonlyMap<string, readonly RoleAssignment[]> }, userId: string, now: number): readonly RoleAssignment[] {
  return liveAssignments(identity.assignments.get(userId) ?? [], now);
}

/**
 * Whether the first account exists: someone not deprovisioned holds the
 * super role at install scope, live at `now`. The profile's read and the
 * in-commit re-checks of both bootstraps ask this one question, so once the
 * last Owner role has ended the master key is offered Create your account and
 * the create goes through, rather than being offered and then refused.
 */
export function firstAccountExists(users: Iterable<Pick<UserRecord, 'id' | 'status'>>, assignmentsOf: (userId: string) => readonly RoleAssignment[], superRole: string, now: number): boolean {
  for (const user of users) {
    if (user.status === 'deprovisioned') continue;
    if (liveAssignments(assignmentsOf(user.id), now).some((assignment) => assignment.role === superRole && Object.keys(assignment.scope).length === 0)) return true;
  }
  return false;
}

/**
 * When the holder stops holding any role: the latest expiry among their live
 * assignments, or null while any is open-ended (or none is live, which the
 * `no_role` suspension already covers). This is a personal key's
 * `HolderFacts.accessEndsAtMs`.
 */
export function noRoleBoundary(assignments: readonly RoleAssignment[], now: number): number | null {
  const live = liveAssignments(assignments, now);
  if (live.length === 0 || live.some((assignment) => assignment.expiresAt === null)) return null;
  return Math.max(...live.map((assignment) => assignment.expiresAt as number));
}

// ── Identity-provider claims ─────────────────────────────────────────────────

export interface NormalizedClaims {
  readonly providerId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly name: string | null;
  /**
   * `null` when the token carried no groups claim: "unknown, no change", so an
   * Entra group overage or a trimmed token never reads as "removed from every
   * group". Only claims the provider declares trusted are carried.
   */
  readonly groups: readonly string[] | null;
  readonly authTime?: number;
  /** Entra's `oid`, read only where the provider's SCIM `externalId` is it (`scim.linkClaim: oid`). */
  readonly directoryId?: string;
}

export interface MappingTrace {
  readonly rule: string;
  readonly matched: boolean;
  readonly detail: string;
}

export type ClaimMappingResult =
  /** An empty `assignments` signs the user in with no role. */
  | { readonly outcome: 'assign'; readonly assignments: readonly RoleAssignmentIntent[]; readonly explain: readonly MappingTrace[] }
  | { readonly outcome: 'deny'; readonly reason: 'sso_no_role'; readonly explain: readonly MappingTrace[] };

// Reason codes a sign-in failure may carry in `#auth_error=`. The dashboard
// defines them, so its sign-in card has words for every one.
export { SIGN_IN_ERROR_CODES, type SignInErrorCode } from '@tokedex/gateway-dashboard/sign-in-error-codes';

// ── Self-service, invites, offboarding ───────────────────────────────────────

/**
 * What a person minting their own key is held to beyond the workspace's
 * policy. `validateKeyWrite` holds each such mint to both.
 */
export interface SelfServePolicy {
  /** The most inference keys of their own they may hold. */
  readonly maxKeys: number;
}

export type SelfServeDecision =
  | { readonly mode: 'direct'; readonly policy: SelfServePolicy }
  | { readonly mode: 'none'; readonly reason: string };

/** Exactly one target per invite, validated and parsed by `parseInviteTarget`. */
export type InviteTarget = AccessJson;

/**
 * What an invite lands the invitee in, as `parseInviteTarget` parsed it for
 * one actor.
 *
 * The gate authorizes `invites.create` against `resource` (a workspace for a
 * workspace invite, `{}` for an install role), then requires `grantsFor` of
 * an active user holding `assignments` — bound to `PENDING_PRINCIPAL_ID` — to
 * be a subset of the actor's grants. The same check runs again at accept with
 * the new user's id.
 */
export interface ParsedInviteTarget {
  readonly assignments: readonly RoleAssignmentIntent[];
  readonly resource: AuthzResource;
  readonly label: string;
}

export interface InviteTargetOption {
  readonly target: InviteTarget;
  readonly label: string;
  readonly description: string;
}

export const ADMIN_GRADE_INVITE_MAX_TTL_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A personal access token must expire, and within this bound. */
export const PERSONAL_TOKEN_MAX_LIFETIME_MS = 90 * DAY_MS;

/** A token held by an IdP-linked user works only while their last SSO sign-in is this recent. */
export const SSO_FRESHNESS_MS = 14 * DAY_MS;

/**
 * Hard ceilings on what one principal can create, whatever a workspace's
 * policy allows, so self-service cannot grow the snapshot or a queue without
 * bound.
 */
export const PRINCIPAL_CAPS = {
  inferenceKeysPerUser: 100,
  personalTokensPerUser: 10,
  sessionsPerUser: 20,
  playgroundKeysPerSession: 3,
} as const;

/**
 * Per key: personal keys may be revoked or transferred (rotate with grace);
 * personal access tokens are always revoked; automation keys the user created,
 * holds, or reached through a key of theirs may be rotated (the offboarding
 * admin receives the new secret), revoked, or kept when the user cannot hold
 * its secret; another person's key the user created or offered is kept or
 * revoked, never rotated, since its secret is that person's alone.
 */
export type OffboardingKeyAction = 'revoke' | 'transfer' | 'rotate' | 'keep';

export interface OffboardingKeyRow {
  readonly keyId: string;
  readonly name: string;
  readonly type: 'inference' | 'management';
  readonly lastUsedAt: number | null;
  readonly actions: readonly OffboardingKeyAction[];
  readonly defaultAction: OffboardingKeyAction;
  /**
   * How long the old secret may keep working after a rotate or transfer;
   * empty when the row offers neither. A management key offers only `now`:
   * its old secret could mint keys that outlive the offboarding.
   */
  readonly graces: readonly RotationGrace[];
  readonly defaultGrace: RotationGrace | null;
  /** Whether the person could hold the current secret: it was revealed to them, or through a key of theirs. */
  readonly holdsSecret: boolean;
  /** The key of theirs this one was minted or revealed through; null when they are named on it directly. */
  readonly via: string | null;
  /** Whose personal key this is, for another person's key in `othersKeys`; null otherwise. */
  readonly holder: UserId | null;
}

/**
 * The reviewed plan. `planDigest` covers everything shown, so a deprovision
 * submitted against a plan that no longer matches is refused as `plan_stale`.
 */
export interface OffboardingPlan {
  readonly userId: UserId;
  readonly planDigest: string;
  readonly sessions: number;
  readonly personalKeys: readonly OffboardingKeyRow[];
  readonly personalTokens: readonly OffboardingKeyRow[];
  /**
   * Automation keys the user created or holds, and the keys minted or
   * revealed through those, transitively: they survive offboarding unless
   * acted on, and are how someone keeps access after leaving.
   */
  readonly automationKeys: readonly OffboardingKeyRow[];
  /** Other people's personal keys the user created or offered: kept unless revoked. */
  readonly othersKeys: readonly OffboardingKeyRow[];
  readonly pendingInvites: number;
  /** Where personal keys may be transferred: a workspace key in the open workspace each one is in. */
  readonly transferTargets: readonly { readonly owner: KeyOwner; readonly label: string }[];
  /** The org and workspace roles the person holds, and where each came from. */
  readonly roles: readonly OffboardingRole[];
  readonly notes: readonly string[];
}

/** A role a person being offboarded holds: an org role (no workspace) or a workspace role. */
export interface OffboardingRole {
  readonly role: string;
  readonly workspaceId: string | null;
  readonly workspaceName: string | null;
  readonly source: RoleAssignmentSource;
  readonly providerId: string | null;
  readonly expiresAt: string | null;
}

/**
 * What the operator submits. The digest is recomputed over the plan AND these
 * decisions, so a stale plan or a decision edited after review is `plan_stale`.
 */
export interface DeprovisionRequest {
  readonly planDigest: string;
  readonly keys: Readonly<Record<string, { readonly action: OffboardingKeyAction; readonly to?: KeyOwner; readonly grace?: RotationGrace }>>;
}

// ── Identity links ───────────────────────────────────────────────────────────

/**
 * A provider as the providers file declares it. `authoritative` (default
 * true) marks the identity provider whose offboarding must end access: its
 * links cannot be self-unlinked, and SSO freshness (`SSO_FRESHNESS_MS`) counts
 * only sign-ins through an authoritative provider.
 */
export interface SsoProviderPolicy {
  readonly providerId: string;
  readonly authoritative: boolean;
  /** The claims beyond the standard ones the gateway reads; group mapping needs `groups`. */
  readonly trustedClaims: readonly string[];
}

export type IdentityUnlinkDecision = 'ok' | 'identity_link_locked' | 'last_sign_in_method';

/**
 * A user who links a second provider cannot then drop the corporate one
 * to escape IdP offboarding. Only an install-scope `users.manage` session may
 * unlink an identity from an authoritative provider, and nobody may remove a
 * user's last way to sign in.
 */
export function identityUnlinkDecision(facts: {
  readonly bySelf: boolean;
  readonly providerAuthoritative: boolean;
  /** Sign-in methods left after the unlink: other identities, and a password. */
  readonly remainingMethods: number;
}): IdentityUnlinkDecision {
  if (facts.remainingMethods === 0) return 'last_sign_in_method';
  if (facts.bySelf && facts.providerAuthoritative) return 'identity_link_locked';
  return 'ok';
}

// ── Progressive disclosure ───────────────────────────────────────────────────

/** Derived, never configured: a solo install is never shown team or enterprise vocabulary. */
export function identityTier(facts: { readonly activeUsers: number; readonly pendingInvites: number; readonly ssoProviders: number }): IdentityTier {
  if (facts.ssoProviders > 0) return 'enterprise';
  if (facts.activeUsers >= 2 || facts.pendingInvites > 0) return 'team';
  return 'solo';
}

/** The active users `identityTier` needs counted: past two, the count changes no tier. */
export function tierActiveUsers(users: Iterable<Pick<UserRecord, 'status'>>): number {
  let count = 0;
  for (const user of users) {
    if (user.status === 'active' && ++count === 2) break;
  }
  return count;
}

/**
 * The workspaces stage `GET /control/v1/features` reports for its reader, and
 * what the dashboard shows there (`features`).
 */
export type WorkspacesFeaturesDto = SoloWorkspacesFeatures | ScopedWorkspacesFeatures | MultiWorkspacesFeatures | TeamWorkspacesFeatures;

/** One person and only the Default workspace: no flag names a role, a policy or an organisation. */
export interface SoloWorkspacesFeatures {
  readonly stage: 'solo';
  /** The Default workspace's name: "Default" until renamed. */
  readonly defaultName: string;
}

/** A person who works only inside workspaces. */
export interface ScopedWorkspacesFeatures {
  readonly stage: 'scoped';
  readonly switcher: boolean;
  /** The one workspace they work in, or empty when they work in more than one. */
  readonly lockedWorkspaceId: string;
  readonly mintsOwnKeys: boolean;
}

/** A second workspace, still one person. */
export interface MultiWorkspacesFeatures {
  readonly stage: 'multi';
  readonly defaultName: string;
  readonly switcher: boolean;
  readonly pause: boolean;
  readonly workspaceCount: number;
}

/** A second person: people, invites, roles and the org policies. */
export interface TeamWorkspacesFeatures extends Omit<MultiWorkspacesFeatures, 'stage'> {
  readonly stage: 'team';
  readonly people: boolean;
  readonly invites: boolean;
  readonly roles: boolean;
  readonly policies: boolean;
  readonly delegated: boolean;
  readonly idpBindings: boolean;
  readonly lockIdpBindings: boolean;
}

export interface FeaturesDto {
  readonly object: 'features';
  readonly identityTier: IdentityTier;
  readonly tokenFormat: 'tokedex-v2';
  /** The install's store and its activity: for install-scope `status.read` only, never a scoped credential's. */
  readonly accessStore?: {
    readonly backend: 'sqlite' | 'postgres' | 'memory';
    readonly revision: number;
    readonly replicated: boolean;
    /** How long another replica may keep serving a key changed here: one poll, and 0 without replication. */
    readonly propagationBoundMs: number;
    readonly snapshotAgeMs: number;
  };
  readonly workspaces: WorkspacesFeaturesDto;
}

/** `GET /control/v1/release`: which Tokedex release and catalogue this replica runs, for any signed-in principal. */
export interface ReleaseDto {
  readonly object: 'release';
  /** Present only for an interactive Owner on a connected local Node launcher. */
  readonly launcher?: { readonly cliVersion: string; readonly previous?: 'upgraded' };
  /** `X.Y.Z` from the image build or an exact release tag of the checkout; `source` for any other build. */
  readonly version: string;
  /** As `/version` gives them. */
  readonly environment: string;
  readonly commit: string | null;
  /** Null when this gateway runs without an installed catalogue. */
  readonly catalogue: {
    /** The catalogue this replica serves: the digest its stored catalogue document carries. */
    readonly revision: string;
    /** This release's own catalogue: the `target` of its `supported-predecessors.v1.json`. */
    readonly releaseRevision: string;
    readonly isReleaseCatalogue: boolean;
  } | null;
  /** The daily check for a newer Tokedex release. */
  readonly update: UpdateDto;
  /** Only on a verification request. The readiness and degraded-service checks ran on this same replica. */
  readonly readiness?: 'ready' | 'degraded' | 'unavailable';
}

export type UpdateState = 'available' | 'current' | 'unknown' | 'off' | 'source';

export interface UpdateDto {
  /** `off` when `TOKEDEX_UPDATE_CHECK` turns it off; `source` for a build that is not a release; `unknown` until a check succeeds. */
  readonly state: UpdateState;
  /** The newest stable release, without the `v`; null until a check succeeds. */
  readonly latest: string | null;
  /** Its release notes. */
  readonly url: string | null;
  readonly checkedAt: number | null;
  /** While `available`: `known` when the new release upgrades the catalogue this gateway serves, else `check` (run `catalogue check` first). */
  readonly catalogue: 'known' | 'check' | null;
}
