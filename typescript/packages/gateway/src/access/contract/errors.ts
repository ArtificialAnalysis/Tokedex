// Control-plane error codes for access, identity, limits and workspaces routes.
//
// One registry, so a code always means one status: the status is looked up
// from the code rather than passed beside it, which is how a 409 and a 403 end
// up sharing a code by accident. The wire shape is the control plane's existing
// `{ error: { message, type, code } }`, with optional `param`/`permission`.
// `/v1` state denials are not here: they are the inference contract in
// `auth/access-types.ts`, and they use 403 where the control API uses 409.

import type { AccessJson } from '@tokedex/ports';

interface ErrorCodeSpec {
  readonly status: number;
  readonly description: string;
}

export const CONTROL_ERROR_CODES = {
  validation_failed: { status: 400, description: 'The request body, path or query failed validation.' },
  unknown_model: { status: 400, description: 'A model id is not in this gateway catalogue.' },
  unknown_upstream_provider: { status: 400, description: 'A provider id is not an upstream provider this gateway routes to.' },
  invalid_cursor: { status: 400, description: 'A list cursor is malformed or belongs to a different filter.' },
  invalid_capability: { status: 400, description: 'A grant names a session-only permission for a key, or scopes an unscopable one.' },
  weak_password: { status: 400, description: 'A password fails the install password policy.' },
  current_password_incorrect: { status: 400, description: 'A signed-in person changing their password gave the wrong current one. Not a 401: the session that sent it is still good.' },
  exceeds_policy: { status: 400, description: 'A key or a per-key default budget asks for more than its workspace\'s policy allows.' },
  unknown_workspace: { status: 400, description: 'A key names a workspace that does not exist or is archived, or a role assignment names one that does not exist.' },
  unknown_template: { status: 400, description: 'A key\'s extension names no template.' },
  provenance_is_stamped: { status: 400, description: 'A key\'s extension names more than its template, or changes what was stamped at mint.' },
  admin_key_scope: { status: 400, description: 'An admin key a workspace owns is scoped wider than that workspace.' },
  default_workspace_protected: { status: 400, description: 'The Default workspace is never archived.' },
  policy_widens_parent: { status: 400, description: 'A policy layer would allow more than the layer above it.' },
  policy_file_invalid: { status: 400, description: 'A policy file is malformed or invalid; carries the line, column and path.' },
  batch_too_large: { status: 400, description: 'A staged change names more workspaces or makes more binding edits than one approval may read; carries the counts.' },

  invalid_credentials: { status: 401, description: 'Sign-in failed. Deliberately uniform: never says which part was wrong.' },

  permission_denied: { status: 403, description: 'The principal lacks the permission this route requires.' },
  grant_not_permitted: { status: 403, description: 'Requested grants, roles or invite targets exceed the actor\'s own.' },
  budget_ceiling_exceeded: { status: 403, description: 'A budget write exceeds the ceiling the actor may set.' },
  csrf_failed: { status: 403, description: 'A cookie-authenticated unsafe request failed the Origin or X-TOKEDEX-CSRF check.' },
  audit_disabled: { status: 403, description: 'Auditing is off, so the versioned control API is read-only.' },
  session_required: { status: 403, description: 'The route is session-only and was called with a bearer credential.' },
  reauthentication_required: { status: 403, description: 'The action needs a sign-in within the step-up window.' },
  reauth_auth_time_missing: { status: 403, description: 'Re-authentication came back without the auth_time that would prove the sign-in recent, or with one more than 120 s ahead of the gateway\'s clock.' },
  reauth_auth_time_stale: { status: 403, description: 'Re-authentication came back with an auth_time older than a fresh sign-in allows.' },
  reauth_identity_mismatch: { status: 403, description: 'Re-authentication used an identity not linked to the signed-in user.' },
  personal_token_requires_own_session: { status: 403, description: 'A personal access token can only be minted from its owner\'s own session.' },
  personal_token_not_accepted: { status: 403, description: 'Personal access tokens cannot be exchanged for a dashboard session.' },
  sso_required: { status: 403, description: 'Single sign-on is required for this principal.' },
  insecure_transport: { status: 403, description: 'Password and single sign-on are refused over plain http to a remote address unless the operator opted in.' },
  holder_cannot_hold_keys: { status: 403, description: 'The key\'s holder has no role that lets them use keys in its workspace.' },

  not_found: { status: 404, description: 'No such resource, or it is outside the principal\'s scope.' },
  invalid_link: { status: 404, description: 'An invite or reset link is unknown. Checked before any state is returned.' },
  unknown_provider: { status: 404, description: 'No such identity provider.' },

  invalid_transition: { status: 409, description: 'The key\'s lifecycle state does not allow this change.' },
  key_revoked: { status: 409, description: 'The key is revoked: it changes no further and takes no new budget; only a purge (or another revoke, which changes nothing) goes through.' },
  key_expired: { status: 409, description: 'The key is expired; it can be renamed, disabled or revoked, not revived.' },
  key_awaiting_pickup: { status: 409, description: 'The key has no secret yet; only its holder\'s pickup can issue one.' },
  secret_already_issued: { status: 409, description: 'The first secret of this key was already issued.' },
  rotation_in_progress: { status: 409, description: 'A previous secret is still in grace; end it explicitly to rotate again.' },
  unique_conflict: { status: 409, description: 'Another live record already holds this unique value.' },
  write_conflict: { status: 409, description: 'A concurrent write won; re-read and retry.' },
  plan_stale: { status: 409, description: 'The reviewed plan no longer matches current state.' },
  no_change: { status: 409, description: 'An edit of a staged change changes nothing: it removes a binding the workspace does not hold, adds one it holds, or replaces its list with the same list.' },
  staged_change_stale: { status: 409, description: 'A workspace a staged change edits moved after staging; stage the change again.' },
  last_admin: { status: 409, description: 'The change would leave no active holder of the super role.' },
  role_managed_by_idp: { status: 409, description: 'The assignment is synchronised from the identity provider.' },
  managed_by_scim: { status: 409, description: 'An identity provider provisions this person over SCIM; change it there.' },
  accounts_exist: { status: 409, description: 'The first account already exists.' },
  first_account_required: { status: 409, description: 'Invitations require a non-deprovisioned holder of a live install-scoped super role; create the first account first.' },
  email_taken: { status: 409, description: 'Another user holds this email address.' },
  last_sign_in_method: { status: 409, description: 'Removing it would leave the user with no way to sign in.' },
  identity_link_locked: { status: 409, description: 'The identity comes from an authoritative provider; only an install-scope administrator can unlink it.' },
  sso_identity_in_use: { status: 409, description: 'The identity is linked to another user.' },
  workspace_paused: { status: 409, description: 'The workspace is paused: no key is created, rotated, transferred or picked up there.' },
  workspace_archived: { status: 409, description: 'The workspace is archived: it neither changes, mints keys nor gains roles until restored.' },
  workspace_not_empty: { status: 409, description: 'The workspace still holds live keys; revoke them before archiving it.' },
  workspace_move_deferred: { status: 409, description: 'Moving a key between workspaces is not offered.' },
  slug_taken: { status: 409, description: 'Another workspace uses or once used this slug; slugs are never reused.' },
  managed_by_workspace_policy: { status: 409, description: 'Org and workspace budgets and per-key defaults are set through the policy routes.' },
  review_required: { status: 409, description: 'The change reduces access, or is a pause, archive, group binding or policy file, and was not acknowledged; carries the review.' },
  review_stale: { status: 409, description: 'Something the acknowledged review depended on moved; carries the fresh review.' },
  email_not_configured: { status: 409, description: 'An email alert channel needs this replica\'s SMTP server, and none is configured (TOKEDEX_SMTP_*).' },
  budget_window_ended: { status: 409, description: 'An adjustment names a budget window that has ended; nothing was adjusted.' },
  slack_install_unavailable: { status: 409, description: 'Add to Slack needs an https TOKEDEX_PUBLIC_URL and a dashboard served from it; carries the reason.' },
  slack_app_not_connected: { status: 409, description: 'No Slack app is connected, so Add to Slack cannot start.' },
  slack_app_already_connected: { status: 409, description: 'A Slack app is already connected, so another is not connected in its place; disconnect it first, or replace its credentials.' },
  slack_app_changed: { status: 409, description: 'The Slack app or this gateway\'s public URL changed while Add to Slack was in Slack; nothing was added.' },

  invite_revoked: { status: 410, description: 'The invite was revoked or used, its inviter lost the authority to issue it, or its workspace was archived.' },
  link_expired: { status: 410, description: 'The invite or reset link expired.' },
  slack_install_expired: { status: 410, description: 'The Add to Slack round trip is unknown, was already used, or expired.' },

  payload_too_large: { status: 413, description: 'The request body is larger than this route accepts.' },

  misdirected_request: { status: 421, description: 'The Host is not this gateway\'s public URL or a loopback host.' },
  too_many_attempts: { status: 429, description: 'Sign-in attempts are being delayed.' },
  test_send_throttled: { status: 429, description: 'This alert channel was sent a test moments ago; try again shortly.' },
  rate_limited: { status: 429, description: 'This person staged as many changes as an hour allows.' },
  too_many_staged_changes: { status: 429, description: 'This person has as many staged changes waiting as they may; approve, deny or cancel one first.' },

  slack_install_failed: { status: 502, description: 'Slack refused the Add to Slack code exchange, or answered with something unusable; carries the reason.' },

  access_store_unavailable: { status: 503, description: 'The access store could not be read or written.' },
  ledger_unavailable: { status: 503, description: 'The spend ledger could not be written, so the change it records was not made.' },
  busy: { status: 503, description: 'Password hashing capacity is saturated; retry shortly.' },
  pepper_mismatch: { status: 503, description: 'The access store binds this replica\'s password pepper version to another key, so it neither checks nor sets passwords until it is given the pepper the other replicas use.' },
  sso_unavailable: { status: 503, description: 'The identity provider could not be reached.' },
  secret_storage_unavailable: { status: 503, description: 'The key that seals alert secrets is unavailable, so nothing was saved.' },
  alert_store_unavailable: { status: 503, description: 'The spend-alert store could not be read or written.' },
} as const satisfies Readonly<Record<string, ErrorCodeSpec>>;

export type ControlErrorCode = keyof typeof CONTROL_ERROR_CODES;

export function isControlErrorCode(code: string): code is ControlErrorCode {
  return Object.hasOwn(CONTROL_ERROR_CODES, code);
}

export function controlErrorStatus(code: ControlErrorCode): number {
  return CONTROL_ERROR_CODES[code].status;
}

export interface AccessErrorDetails {
  readonly param?: string;
  readonly permission?: string;
  /** Additional machine-readable fields, e.g. `currentRevision` or a review. */
  readonly extra?: Readonly<Record<string, AccessJson>>;
}

export interface AccessErrorBody {
  readonly error: {
    readonly message: string;
    readonly type: string;
    readonly code: string;
    readonly param?: string;
    readonly permission?: string;
    readonly [extra: string]: AccessJson | undefined;
  };
}

// The same `type` vocabulary `GatewayError` uses, so SDK error classification
// treats an access error like any other control-plane error.
function errorType(status: number): string {
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return status === 500 ? 'server_error' : 'api_error';
  return 'invalid_request_error';
}

const RESERVED_BODY_FIELDS = new Set(['message', 'type', 'code', 'param', 'permission']);

export class AccessApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: AccessErrorDetails;

  constructor(code: ControlErrorCode, message: string, details: AccessErrorDetails = {}) {
    super(message);
    this.name = 'AccessApiError';
    if (!isControlErrorCode(code)) throw new Error(`unregistered control error code "${code}"`);
    this.status = controlErrorStatus(code);
    this.code = code;
    this.details = details;
  }

  toBody(): AccessErrorBody {
    const extra: Record<string, AccessJson> = {};
    for (const [key, value] of Object.entries(this.details.extra ?? {})) {
      if (!RESERVED_BODY_FIELDS.has(key)) extra[key] = value;
    }
    return {
      error: {
        ...extra,
        message: this.message,
        type: errorType(this.status),
        code: this.code,
        ...(this.details.param === undefined ? {} : { param: this.details.param }),
        ...(this.details.permission === undefined ? {} : { permission: this.details.permission }),
      },
    };
  }
}
