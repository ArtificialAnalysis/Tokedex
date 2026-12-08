// The identity namespace's records as the access store holds them: users,
// identity-provider links, role assignments, invites, password credentials
// and the install's identity settings.
//
// Each is a generic entity (`identity/<kind>/<id>`) whose body is the
// contract record without its id, with epoch-ms times, so the snapshot
// builder reads users and role assignments exactly as they are written here.
// The parsers are strict: a record some other writer mangled is refused at
// the plan that would build on it, never half-read.
//
// Unique keys are how the store, not this replica, enforces "one of":
//   - a user's verified email while the user is not deprovisioned, so an
//     identity provider's proof of an address is never shared (an unverified
//     address typed at an invite is checked by the service instead, and never
//     blocks the provider-proven owner of that address);
//   - an identity link's `(issuer, subject)`, kept by a deprovision tombstone
//     so the identity cannot be linked to anyone else, or re-provisioned, until
//     an administrator clears it;
//   - a role assignment's `(user, role, scope)`.

import { createHash } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { entityRecordId, type AccessJson, type StoredEntity } from '@tokedex/ports';
import {
  invalid,
  isEntityId,
  isRecord,
  type ActorRef,
  type AuthzResource,
  type EntityId,
  type IdentityLink,
  type RoleAssignment,
  type RoleAssignmentIntent,
  type RoleAssignmentSource,
  type RoleScope,
  type UserCredentialRecord,
  type UserId,
  type UserRecord,
  type UserStatus,
} from '../contract/index.js';

export const IDENTITY_NAMESPACE = 'identity';

export const IDENTITY_KINDS = {
  user: 'user',
  link: 'oidc_identity',
  assignment: 'role_assignment',
  invite: 'invite',
  credential: 'credential',
  settings: 'settings',
} as const;

/**
 * The kinds the snapshot holds. Invites and credentials bear secrets (token
 * verifiers, password hashes), so they stay in the store and are read when a
 * mutation or a sign-in needs one.
 */
export const IDENTITY_SNAPSHOT_KINDS: ReadonlySet<string> = new Set([IDENTITY_KINDS.user, IDENTITY_KINDS.link, IDENTITY_KINDS.assignment, IDENTITY_KINDS.settings]);

export const SETTINGS_ID = 'set_default';

export type IdentityKind = (typeof IDENTITY_KINDS)[keyof typeof IDENTITY_KINDS];

export function identityRecordId(kind: IdentityKind, id: string): string {
  return entityRecordId({ namespace: IDENTITY_NAMESPACE, kind, id });
}

function isMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function corrupt(kind: string, id: string, why: string): Error {
  return new Error(`identity ${kind} ${id} is malformed: ${why}`);
}

// ── Emails and names ─────────────────────────────────────────────────────────

const EMAIL_MAX = 254;

/**
 * NFKC, trimmed and lower-cased, with the domain in its ASCII (IDNA) form, so
 * two spellings of one mailbox are one user and a lookalike Unicode domain is
 * not silently equal to its ASCII twin. Throws `validation_failed`.
 */
export function normalizeEmail(raw: unknown, param = 'email'): string {
  if (typeof raw !== 'string') throw invalid(param, `${param} must be a string`);
  const text = raw.normalize('NFKC').trim().toLowerCase();
  const at = text.lastIndexOf('@');
  if (at <= 0 || at === text.length - 1) throw invalid(param, `${param} is not an email address`);
  const local = text.slice(0, at);
  const domain = domainToASCII(text.slice(at + 1));
  // A local part is printable and space-free; a domain has a dot and no empty label.
  if (!/^[^\s@\p{Cc}]+$/u.test(local) || domain === '' || !domain.includes('.') || domain.split('.').some((label) => label === '')) {
    throw invalid(param, `${param} is not an email address`);
  }
  const email = `${local}@${domain}`;
  if (email.length > EMAIL_MAX) throw invalid(param, `${param} is at most ${EMAIL_MAX} characters`);
  return email;
}

/** The first character and the domain: enough to recognise an address, too little to harvest one. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return `${email.slice(0, 1)}•••@${email.slice(at + 1)}`;
}

const DISPLAY_NAME_MAX = 80;

export function normalizeDisplayName(raw: unknown, param = 'displayName'): string {
  if (typeof raw !== 'string') throw invalid(param, `${param} must be a string`);
  const text = raw.normalize('NFKC').trim();
  if (text === '' || [...text].length > DISPLAY_NAME_MAX || /\p{Cc}|\p{Cf}/u.test(text)) {
    throw invalid(param, `${param} is 1 to ${DISPLAY_NAME_MAX} visible characters`);
  }
  return text;
}

// ── Users ────────────────────────────────────────────────────────────────────

const USER_STATUSES: readonly UserStatus[] = ['active', 'disabled', 'deprovisioned'];
const VIAS: readonly UserRecord['via'][] = ['bootstrap', 'invite', 'jit', 'scim'];

function actorRefFrom(raw: unknown): ActorRef | undefined {
  if (!isRecord(raw) || typeof raw['kind'] !== 'string' || !(raw['id'] === null || typeof raw['id'] === 'string')) return undefined;
  return { kind: raw['kind'] as ActorRef['kind'], id: raw['id'] };
}

export function userFromEntity(entity: StoredEntity): UserRecord {
  const body = entity.body;
  const fail = (why: string): never => {
    throw corrupt('user', entity.id, why);
  };
  if (!isEntityId('usr', entity.id)) fail('its id is not a usr_ id');
  if (typeof body['email'] !== 'string' || typeof body['displayName'] !== 'string') fail('email and displayName are strings');
  if (!USER_STATUSES.includes(body['status'] as UserStatus)) fail('status');
  if (typeof body['emailVerified'] !== 'boolean' || typeof body['breakGlass'] !== 'boolean') fail('emailVerified and breakGlass are booleans');
  if (!isMs(body['authEpoch']) || !isMs(body['createdAt'])) fail('authEpoch and createdAt');
  if (!VIAS.includes(body['via'] as UserRecord['via'])) fail('via');
  const createdBy = actorRefFrom(body['createdBy']);
  if (createdBy === undefined) fail('createdBy');
  const statusChangedBy = body['statusChangedBy'] === null ? null : actorRefFrom(body['statusChangedBy']);
  if (statusChangedBy === undefined) fail('statusChangedBy');
  if (!(body['statusChangedAt'] === null || isMs(body['statusChangedAt']))) fail('statusChangedAt');
  return {
    id: entity.id as UserId,
    email: body['email'] as string,
    emailVerified: body['emailVerified'] as boolean,
    displayName: body['displayName'] as string,
    status: body['status'] as UserStatus,
    statusChangedAt: body['statusChangedAt'] as number | null,
    statusChangedBy: statusChangedBy as ActorRef | null,
    breakGlass: body['breakGlass'] as boolean,
    authEpoch: body['authEpoch'] as number,
    via: body['via'] as UserRecord['via'],
    createdAt: body['createdAt'] as number,
    createdBy: createdBy as ActorRef,
  };
}

export function userBody(user: UserRecord): StoredEntity['body'] {
  const { id: _id, ...rest } = user;
  return rest as unknown as StoredEntity['body'];
}

/**
 * Only a provider-proven address is unique in the store; a deprovisioned
 * user's address is released so a re-invite makes a new user.
 */
export function userUniqueKey(user: UserRecord): string | null {
  return user.emailVerified && user.status !== 'deprovisioned' ? `email:${user.email}` : null;
}

// ── Identity links ───────────────────────────────────────────────────────────

/** A link is `linked`, or a deprovision tombstone that blocks the identity until an administrator clears it. */
export type IdentityLinkStatus = 'linked' | 'deprovisioned';

export interface StoredIdentityLink extends IdentityLink {
  readonly status: IdentityLinkStatus;
  /**
   * The provider's directory id for the person (Entra's `oid`), recorded only
   * where its SCIM `externalId` is that id: how a SCIM record finds the person
   * already linked through it.
   */
  readonly directoryId?: string;
}

export function identityLinkUniqueKey(issuer: string, subject: string): string {
  return `oidc:${createHash('sha256').update(`${issuer}\n${subject}`, 'utf8').digest('base64url')}`;
}

export function linkFromEntity(entity: StoredEntity): StoredIdentityLink {
  const body = entity.body;
  if (!isEntityId('idn', entity.id)) throw corrupt('identity link', entity.id, 'its id is not an idn_ id');
  for (const field of ['userId', 'providerId', 'issuer', 'subject'] as const) {
    if (typeof body[field] !== 'string') throw corrupt('identity link', entity.id, `${field} is a string`);
  }
  if (!isMs(body['linkedAt'])) throw corrupt('identity link', entity.id, 'linkedAt');
  if (body['directoryId'] !== undefined && typeof body['directoryId'] !== 'string') throw corrupt('identity link', entity.id, 'directoryId is a string');
  const status = entity.status === 'deprovisioned' ? 'deprovisioned' : 'linked';
  return {
    id: entity.id as EntityId<'idn'>,
    userId: body['userId'] as UserId,
    providerId: body['providerId'] as string,
    issuer: body['issuer'] as string,
    subject: body['subject'] as string,
    linkedAt: body['linkedAt'] as number,
    status,
    ...(typeof body['directoryId'] === 'string' ? { directoryId: body['directoryId'] } : {}),
  };
}

export function linkBody(link: StoredIdentityLink): StoredEntity['body'] {
  return {
    userId: link.userId,
    providerId: link.providerId,
    issuer: link.issuer,
    subject: link.subject,
    linkedAt: link.linkedAt,
    ...(link.directoryId === undefined ? {} : { directoryId: link.directoryId }),
  };
}

// ── Role assignments ─────────────────────────────────────────────────────────

const SOURCES: readonly RoleAssignmentSource[] = ['manual', 'idp', 'invite', 'bootstrap'];

export function assignmentFromEntity(entity: StoredEntity): RoleAssignment {
  const body = entity.body;
  const fail = (why: string): never => {
    throw corrupt('role assignment', entity.id, why);
  };
  if (!isEntityId('rol', entity.id)) fail('its id is not a rol_ id');
  if (typeof body['userId'] !== 'string' || typeof body['role'] !== 'string' || !isRecord(body['scope'])) fail('userId, role and scope');
  if (!SOURCES.includes(body['source'] as RoleAssignmentSource)) fail('source');
  if (!(body['providerId'] === null || typeof body['providerId'] === 'string')) fail('providerId');
  if (!(body['expiresAt'] === null || isMs(body['expiresAt'])) || !isMs(body['createdAt'])) fail('expiresAt and createdAt');
  const createdBy = actorRefFrom(body['createdBy']);
  if (createdBy === undefined) fail('createdBy');
  return {
    id: entity.id as EntityId<'rol'>,
    userId: body['userId'] as UserId,
    role: body['role'] as string,
    scope: body['scope'] as RoleScope,
    source: body['source'] as RoleAssignmentSource,
    providerId: body['providerId'] as string | null,
    expiresAt: body['expiresAt'] as number | null,
    createdAt: body['createdAt'] as number,
    createdBy: createdBy as ActorRef,
  };
}

export function assignmentBody(assignment: RoleAssignment): StoredEntity['body'] {
  const { id: _id, ...rest } = assignment;
  return rest as unknown as StoredEntity['body'];
}

/**
 * The same role at the same scope is one assignment per user and source: one
 * the install made, and one per identity provider. A provider's assignment
 * is its own record, so its sync can never rewrite or remove what another
 * provider, or an administrator, granted.
 */
export function assignmentUniqueKey(userId: string, role: string, scope: RoleScope, providerId: string | null = null): string {
  const base = `${userId}|${role}|${scope.workspaceId ?? ''}`;
  return providerId === null ? base : `${base}|idp:${providerId}`;
}

/** Whether an assignment is the one a write from this source (and provider) would rewrite. */
export function sameAssignmentSlot(assignment: Pick<RoleAssignment, 'role' | 'scope' | 'source' | 'providerId'>, role: string, scope: RoleScope, providerId: string | null): boolean {
  if (assignment.role !== role || !sameScope(assignment.scope, scope)) return false;
  return providerId === null ? assignment.source !== 'idp' : assignment.source === 'idp' && assignment.providerId === providerId;
}

export function sameScope(left: RoleScope, right: RoleScope): boolean {
  return (left.workspaceId ?? null) === (right.workspaceId ?? null);
}

/** Where a role is held, from a request body: `{}` for the organisation, or `{ workspaceId }`. */
export function parseRoleScope(raw: unknown, param: string): RoleScope {
  if (!isRecord(raw)) throw invalid(param, `${param} must be an object`);
  const scope: { workspaceId?: string } = {};
  for (const [field, value] of Object.entries(raw)) {
    if (field !== 'workspaceId') throw invalid(`${param}.${field}`, `unknown scope field "${field}"`);
    if (typeof value !== 'string') throw invalid(`${param}.${field}`, `${param}.${field} must be a string`);
    scope[field] = value;
  }
  return scope;
}

/** A strict role intent from a request body: `{ role, scope?, expiresAt? }`. */
export function parseRoleIntent(raw: unknown, param: string, now: number): RoleAssignmentIntent {
  if (!isRecord(raw)) throw invalid(param, `${param} must be an object`);
  for (const field of Object.keys(raw)) {
    if (field !== 'role' && field !== 'scope' && field !== 'expiresAt') throw invalid(`${param}.${field}`, `unknown field "${field}"`);
  }
  if (typeof raw['role'] !== 'string') throw invalid(`${param}.role`, `${param}.role must be a string`);
  const scope = parseRoleScope(raw['scope'] ?? {}, `${param}.scope`);
  let expiresAt: number | null = null;
  if (raw['expiresAt'] !== undefined && raw['expiresAt'] !== null) {
    const ms = typeof raw['expiresAt'] === 'string' ? Date.parse(raw['expiresAt']) : Number.NaN;
    if (!Number.isFinite(ms)) throw invalid(`${param}.expiresAt`, `${param}.expiresAt must be an ISO-8601 time or null`);
    if (ms <= now) throw invalid(`${param}.expiresAt`, `${param}.expiresAt must be in the future`);
    expiresAt = ms;
  }
  return { role: raw['role'], scope, expiresAt };
}

// ── Credentials ──────────────────────────────────────────────────────────────

/**
 * A reset link's stored half: the verifier of its `tokedex_rs_` token and the
 * `authEpoch` it was issued under, so any sign-out-everywhere ends it too.
 */
export interface StoredReset {
  readonly verifier: string;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly createdBy: ActorRef;
  readonly authEpoch: number;
}

export interface StoredCredential extends Omit<UserCredentialRecord, 'reset'> {
  readonly reset: StoredReset | null;
}

export function credentialFromEntity(entity: StoredEntity): StoredCredential {
  const body = entity.body;
  const fail = (why: string): never => {
    throw corrupt('credential', entity.id, why);
  };
  const password = body['password'];
  const reset = body['reset'];
  if (!(password === null || (isRecord(password) && typeof password['phc'] === 'string' && isMs(password['pepperVersion']) && isMs(password['setAt'])))) fail('password');
  if (!(reset === null || (isRecord(reset) && typeof reset['verifier'] === 'string' && isMs(reset['expiresAt']) && isMs(reset['createdAt']) && isMs(reset['authEpoch']) && actorRefFrom(reset['createdBy']) !== undefined))) {
    fail('reset');
  }
  return {
    userId: entity.id as UserId,
    password: password === null ? null : { phc: (password as Record<string, unknown>)['phc'] as string, pepperVersion: (password as Record<string, unknown>)['pepperVersion'] as number, setAt: (password as Record<string, unknown>)['setAt'] as number },
    reset: reset === null ? null : {
      verifier: (reset as Record<string, unknown>)['verifier'] as string,
      expiresAt: (reset as Record<string, unknown>)['expiresAt'] as number,
      createdAt: (reset as Record<string, unknown>)['createdAt'] as number,
      createdBy: actorRefFrom((reset as Record<string, unknown>)['createdBy']) as ActorRef,
      authEpoch: (reset as Record<string, unknown>)['authEpoch'] as number,
    },
  };
}

export function credentialBody(credential: StoredCredential): StoredEntity['body'] {
  return { password: credential.password as AccessJson, reset: credential.reset as unknown as AccessJson };
}

// ── Invites ──────────────────────────────────────────────────────────────────

export type InviteStatus = 'pending' | 'accepted' | 'revoked';

/**
 * Who issued an invite, as accept re-checks them: the inviter must still be
 * able to issue it, with their grants as they are then.
 */
export type InviterRef =
  | { readonly kind: 'master' }
  | { readonly kind: 'user'; readonly userId: UserId }
  | { readonly kind: 'management_key'; readonly keyId: string };

export interface StoredInvite {
  readonly id: EntityId<'inv'>;
  readonly verifier: string;
  /** Normalised; an email-bound invite can only be accepted as that address. */
  readonly email: string | null;
  readonly target: AccessJson;
  readonly targetLabel: string;
  /** What `parseInviteTarget` parsed the target into, for the accept-time subset check. */
  readonly assignments: readonly RoleAssignmentIntent[];
  /** What `invites.create` was authorized against: scoped listings and revocation use it. */
  readonly resource: AuthzResource;
  readonly adminGrade: boolean;
  readonly methods: { readonly password: boolean; readonly providers: readonly string[] };
  readonly status: InviteStatus;
  readonly inviter: InviterRef;
  readonly createdAt: number;
  readonly createdBy: ActorRef;
  readonly expiresAt: number;
  readonly consumedAt: number | null;
  readonly consumedBy: UserId | null;
}

function parseInviter(raw: unknown): InviterRef | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['kind'] === 'master') return { kind: 'master' };
  if (raw['kind'] === 'user' && typeof raw['userId'] === 'string' && isEntityId('usr', raw['userId'])) return { kind: 'user', userId: raw['userId'] };
  if (raw['kind'] === 'management_key' && typeof raw['keyId'] === 'string') return { kind: 'management_key', keyId: raw['keyId'] };
  return undefined;
}

export function inviteFromEntity(entity: StoredEntity): StoredInvite {
  const body = entity.body;
  const fail = (why: string): never => {
    throw corrupt('invite', entity.id, why);
  };
  if (!isEntityId('inv', entity.id)) fail('its id is not an inv_ id');
  if (typeof body['verifier'] !== 'string' || !(body['email'] === null || typeof body['email'] === 'string') || typeof body['targetLabel'] !== 'string') fail('verifier, email and targetLabel');
  if (!Array.isArray(body['assignments']) || !isRecord(body['resource']) || typeof body['adminGrade'] !== 'boolean') fail('assignments, resource and adminGrade');
  const methods = body['methods'];
  if (!isRecord(methods) || typeof methods['password'] !== 'boolean' || !Array.isArray(methods['providers']) || methods['providers'].some((id) => typeof id !== 'string')) fail('methods');
  if (!['pending', 'accepted', 'revoked'].includes(entity.status ?? '')) fail('status');
  const inviter = parseInviter(body['inviter']);
  const createdBy = actorRefFrom(body['createdBy']);
  if (inviter === undefined || createdBy === undefined) fail('inviter and createdBy');
  if (!isMs(body['createdAt']) || !isMs(body['expiresAt']) || !(body['consumedAt'] === null || isMs(body['consumedAt']))) fail('times');
  if (!(body['consumedBy'] === null || (typeof body['consumedBy'] === 'string' && isEntityId('usr', body['consumedBy'])))) fail('consumedBy');
  return {
    id: entity.id as EntityId<'inv'>,
    verifier: body['verifier'] as string,
    email: body['email'] as string | null,
    target: body['target'] ?? null,
    targetLabel: body['targetLabel'] as string,
    assignments: body['assignments'] as unknown as RoleAssignmentIntent[],
    resource: body['resource'] as AuthzResource,
    adminGrade: body['adminGrade'] as boolean,
    methods: { password: (methods as Record<string, unknown>)['password'] as boolean, providers: (methods as Record<string, unknown>)['providers'] as string[] },
    status: entity.status as InviteStatus,
    inviter: inviter as InviterRef,
    createdAt: body['createdAt'] as number,
    createdBy: createdBy as ActorRef,
    expiresAt: body['expiresAt'] as number,
    consumedAt: body['consumedAt'] as number | null,
    consumedBy: body['consumedBy'] as UserId | null,
  };
}

export function inviteBody(invite: StoredInvite): StoredEntity['body'] {
  const { id: _id, status: _status, ...rest } = invite;
  return rest as unknown as StoredEntity['body'];
}

// ── Identity settings ────────────────────────────────────────────────────────

export interface IdentitySettings {
  readonly passwordLogin: boolean;
  readonly ssoRequired: boolean;
  readonly minPasswordLength: number;
  readonly sessionIdleMinutes: number;
  readonly sessionAbsoluteHours: number;
  /** Advanced to sign everyone out. */
  readonly sessionEpoch: number;
  /** An IdP-linked user may hold a local password only with this on (or as break-glass). */
  readonly allowLocalPasswordForSsoUsers: boolean;
}

export const DEFAULT_IDENTITY_SETTINGS: IdentitySettings = {
  passwordLogin: true,
  ssoRequired: false,
  minPasswordLength: 8,
  sessionIdleMinutes: 480,
  sessionAbsoluteHours: 168,
  sessionEpoch: 0,
  allowLocalPasswordForSsoUsers: false,
};

export const SETTINGS_BOUNDS = {
  minPasswordLength: [8, 64],
  sessionIdleMinutes: [15, 1440],
  sessionAbsoluteHours: [1, 720],
} as const;

function boundedOr(value: unknown, [min, max]: readonly [number, number], fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** Tolerant on read: a missing or out-of-range field takes its default or its bound. */
export function settingsFromBody(body: Readonly<Record<string, AccessJson>> | undefined): IdentitySettings {
  const raw = body ?? {};
  const epoch = raw['sessionEpoch'];
  return {
    passwordLogin: raw['passwordLogin'] !== false,
    ssoRequired: raw['ssoRequired'] === true,
    minPasswordLength: boundedOr(raw['minPasswordLength'], SETTINGS_BOUNDS.minPasswordLength, DEFAULT_IDENTITY_SETTINGS.minPasswordLength),
    sessionIdleMinutes: boundedOr(raw['sessionIdleMinutes'], SETTINGS_BOUNDS.sessionIdleMinutes, DEFAULT_IDENTITY_SETTINGS.sessionIdleMinutes),
    sessionAbsoluteHours: boundedOr(raw['sessionAbsoluteHours'], SETTINGS_BOUNDS.sessionAbsoluteHours, DEFAULT_IDENTITY_SETTINGS.sessionAbsoluteHours),
    sessionEpoch: typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : 0,
    allowLocalPasswordForSsoUsers: raw['allowLocalPasswordForSsoUsers'] === true,
  };
}

export function settingsBody(settings: IdentitySettings): StoredEntity['body'] {
  return { ...settings };
}
