// The audit vocabulary User Management adds to the control-event journal.
//
// The values live in gateway-dashboard's control-event validator, beside the
// DTO unions and the JSON schema built from them: that package is what the
// dashboard, the journal validator and the conformance exporter already read,
// and it cannot import the gateway. This module names them for the contract.

import { USER_MANAGEMENT_VOCABULARY } from '@tokedex/gateway-dashboard/control-events';
import { SIGN_IN_ERROR_CODES } from './identity.js';

export interface AuditVocabulary {
  readonly resourceTypes: readonly string[];
  /** `<resource_type>.<verb>`, where the resource type is one of `resourceTypes`. */
  readonly actions: readonly string[];
  readonly changedFields: readonly string[];
}

export const USER_MANAGEMENT_AUDIT: AuditVocabulary = {
  resourceTypes: USER_MANAGEMENT_VOCABULARY.resourceTypes,
  actions: USER_MANAGEMENT_VOCABULARY.actions,
  changedFields: USER_MANAGEMENT_VOCABULARY.changedFields,
};

// ── Actors and security events ───────────────────────────────────────────────

/**
 * Every sign-in failure (including `reauth_identity_mismatch`,
 * `sso_deprovisioned` and `sso_groups_overage`)
 * plus every refusal the gate itself makes, so a coalesced denial always
 * records its real reason.
 */
export const AUTH_DENIED_REASON_CODES = [
  ...SIGN_IN_ERROR_CODES,
  'csrf_failed',
  'permission_denied',
  'session_required',
  'reauthentication_required',
  'personal_token_not_accepted',
  'personal_token_requires_own_session',
  'misdirected_request',
] as const;

export type AuthDeniedReasonCode = (typeof AUTH_DENIED_REASON_CODES)[number];

/**
 * Reason codes on change events that are not a direct operator request.
 * `leak_reported`: a key revoked by the system actor because someone presented
 * one of its live secrets at `POST /v1/keys/report-compromised`. `scim_sync`:
 * what an identity provider pushed over SCIM.
 */
export const CHANGE_REASON_CODES = [
  'idp_sync',
  'last_admin_kept',
  'rehash',
  'distributed_failures',
  'owner_offboarded',
  'leak_reported',
  'scim_sync',
] as const;

export type ChangeReasonCode = (typeof CHANGE_REASON_CODES)[number];

/**
 * Denials are coalesced globally per (route template, reason) and window, with
 * counts, so varying an unauthenticated input cannot flood the journal and
 * evict real history.
 */
export const DENIAL_COALESCE_WINDOW_MS = 60_000;
