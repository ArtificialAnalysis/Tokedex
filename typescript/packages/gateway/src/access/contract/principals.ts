// Who is calling the control plane, and how that becomes an audit actor.
//
// A principal is resolved once per request by the single gate: a bearer
// `Authorization` header always wins, and a session cookie is consulted only
// when there is none. `/v1` never sees any of these — it accepts inference keys
// only.

import type { ControlActorKind, ControlAuthMethod } from '@tokedex/gateway-dashboard/control-events';
import { keyUsable, type GrantStatement, type KeyOwner, type SnapshotKey } from '../../auth/access-types.js';
import type { EntityId } from './ids.js';

export type ControlPrincipalKind = 'master' | 'management_key' | 'user';

/**
 * What a session is bound to. Rotating or retiring the originating credential
 * ends every session derived from it: the master verifier's digest plus the
 * boot epoch, a management key's generation, or a user's `authEpoch`.
 *
 * A management-key session is valid only while its generation is the key's
 * NEWEST live generation: rotating with grace keeps the superseded secret
 * working as a bearer for the grace window, but every session exchanged
 * through it ends at the rotation (`managementKeySessionLive`).
 */
export type SessionCredentialBinding =
  | { readonly kind: 'master'; readonly verifierDigest: string; readonly bootEpoch: number }
  | { readonly kind: 'management_key'; readonly keyId: string; readonly generation: number }
  | { readonly kind: 'user'; readonly authEpoch: number };

export interface SessionVia {
  readonly method: 'session';
  readonly sessionId: EntityId<'ses'>;
  /** Held in dashboard memory only; compared in constant time on unsafe methods. */
  readonly csrfToken: string;
  /** Epoch ms of the last sign-in or step-up; drives the step-up window. */
  readonly authenticatedAt: number;
  /**
   * The provider login that last proved it, as `<provider>.<auth_time>`, when
   * one with an `auth_time` did. `authenticatedAt` is capped at now, so a
   * provider whose clock runs ahead gives one login many stamps; this names it.
   */
  readonly login?: string;
  readonly credentialBinding: SessionCredentialBinding;
}

export interface BearerVia {
  readonly method: 'bearer';
}

/** A management key owned by a user, acting as that user. */
export interface PersonalTokenVia {
  readonly method: 'pat';
  readonly keyId: string;
  readonly generation: number;
}

export interface MasterPrincipal {
  readonly kind: 'master';
  /** True once any user exists: break-glass timeouts and banner. False in solo mode. */
  readonly breakGlass: boolean;
  /**
   * The stored master verifier — a keyed one-way digest, never the key. It is
   * what the journal already fingerprints into the master key's actor id, so
   * every master-key event stays joinable, bearer or session.
   */
  readonly credentialFingerprint: string;
  readonly via: BearerVia | SessionVia;
}

/** A service or unowned admin key. A user-owned management key resolves to a `user` principal instead. */
export interface ManagementKeyPrincipal {
  readonly kind: 'management_key';
  readonly keyId: string;
  readonly generation: number;
  readonly owner: KeyOwner;
  readonly grants: readonly GrantStatement[];
  readonly via: BearerVia | SessionVia;
}

export interface UserPrincipal {
  readonly kind: 'user';
  readonly userId: EntityId<'usr'>;
  readonly displayName: string;
  /** Session: `grantsFor(user)`. Token: stored ∩ `grantsFor(user)`, minus session-only permissions. */
  readonly grants: readonly GrantStatement[];
  readonly via: SessionVia | PersonalTokenVia;
}

export type ControlPrincipal = MasterPrincipal | ManagementKeyPrincipal | UserPrincipal;

/** Control-side work no principal requested: sweeps, sign-in synchronisation, a leak report. */
export interface SystemActor {
  readonly kind: 'system';
  /**
   * Acting on `POST /v1/keys/report-compromised`, whose only authority is
   * possession of the reported key's live secret: it may revoke that key as
   * compromised and do nothing else.
   */
  readonly leakReport?: true;
}

/** A CLI verb run with possession of the store. */
export interface OperatorActor {
  readonly kind: 'operator';
  readonly principal: string;
}

/**
 * Who `self` means for this principal: a user's id, or a key's owner principal.
 * The master key has none, so `self` statements never apply to it (it holds
 * everything at install scope anyway).
 */
export function principalUserId(principal: ControlPrincipal): string | null {
  switch (principal.kind) {
    case 'master':
      return null;
    case 'management_key':
      return principal.owner.userId;
    case 'user':
      return principal.userId;
  }
}

/**
 * A master or user session: what `sessionOnly` routes and step-up accept.
 *
 * A management key exchanged for a session is still a bearer credential in a
 * cookie: whoever holds the leaked key can mint the session in one request, and
 * its `authenticatedAt` proves nothing about a person. So it never satisfies
 * `sessionOnly` or step-up, and a leaked admin key cannot reach reset,
 * deprovision, sign-out-all or admin-grade invites through the session exchange.
 */
export function isInteractiveSession(principal: ControlPrincipal): boolean {
  return principal.via.method === 'session' && principal.kind !== 'management_key';
}

/**
 * Whether a management-key session's binding still holds against the key's
 * current snapshot entry: the key must still authenticate as a control
 * credential, and the bound generation must be its newest live one.
 */
export function managementKeySessionLive(binding: Extract<SessionCredentialBinding, { readonly kind: 'management_key' }>, key: SnapshotKey | undefined, nowMs: number): boolean {
  if (key === undefined || key.keyId !== binding.keyId || key.type !== 'management' || !keyUsable(key, nowMs)) return false;
  // Snapshot secrets are live generations only, newest first.
  return key.secrets[0]?.generation === binding.generation;
}

// ── Audit actors ─────────────────────────────────────────────────────────────

export type AuditActorKind = ControlActorKind;

export type AuditAuthMethod = ControlAuthMethod;

/**
 * The shape the mutation coordinator records. `principal` is fingerprinted by
 * the journal and never stored raw; `publicId` is a public id recorded verbatim
 * so the journal stays joinable to names; `credentialId` names the session or
 * token the action came through.
 */
export interface AuditActorRef {
  readonly kind: AuditActorKind;
  readonly principal?: string;
  readonly publicId?: string;
  readonly credentialId?: string;
  readonly authMethod: AuditAuthMethod;
}

export function auditActorFor(actor: ControlPrincipal | SystemActor | OperatorActor): AuditActorRef {
  switch (actor.kind) {
    case 'system':
      return { kind: 'system', authMethod: 'none' };
    case 'operator':
      return { kind: 'operator', principal: actor.principal, authMethod: 'none' };
    case 'master':
      return actor.via.method === 'session'
        ? { kind: 'master_key', principal: actor.credentialFingerprint, credentialId: actor.via.sessionId, authMethod: 'session' }
        : { kind: 'master_key', principal: actor.credentialFingerprint, authMethod: 'bearer' };
    case 'management_key':
      return actor.via.method === 'session'
        ? { kind: 'management_key', publicId: actor.keyId, credentialId: actor.via.sessionId, authMethod: 'session' }
        : { kind: 'management_key', publicId: actor.keyId, authMethod: 'bearer' };
    case 'user':
      return actor.via.method === 'session'
        ? { kind: 'user', publicId: actor.userId, credentialId: actor.via.sessionId, authMethod: 'session' }
        : { kind: 'user', publicId: actor.userId, credentialId: actor.via.keyId, authMethod: 'bearer' };
  }
}

// ── Step-up ──────────────────────────────────────────────────────────────────

export const STEP_UP_WINDOW_MS = 10 * 60 * 1000;

/**
 * `always`: an interactive session must have signed in within the window;
 * bearer principals (management-key sessions included) have no person to
 * re-authenticate and are unaffected.
 * `admin_grade_target`: when the action grants or touches admin-grade authority,
 * only an interactive session inside the window may do it — a bearer credential
 * (or a management key exchanged for a session) is refused outright, so a
 * leaked key cannot mint lasting admin access.
 */
export type StepUpRule = 'always' | 'admin_grade_target';

export interface StepUpRequirement {
  readonly rule: StepUpRule;
  /** Whether the action's target is admin-grade; ignored by `always`. */
  readonly adminGradeTarget: boolean;
}

export type StepUpDecision = 'ok' | 'reauthentication_required' | 'session_required';

export function stepUpDecision(principal: ControlPrincipal, requirement: StepUpRequirement, nowMs: number): StepUpDecision {
  const applies = requirement.rule === 'always' || requirement.adminGradeTarget;
  if (!applies) return 'ok';
  if (!isInteractiveSession(principal) || principal.via.method !== 'session') {
    return requirement.rule === 'admin_grade_target' ? 'session_required' : 'ok';
  }
  return nowMs - principal.via.authenticatedAt <= STEP_UP_WINDOW_MS ? 'ok' : 'reauthentication_required';
}
