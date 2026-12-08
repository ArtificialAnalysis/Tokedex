// Why a sign-in was refused: the closed vocabulary the gateway sends the
// dashboard in `#auth_error=<code>` when an identity provider's round trip
// ends without a session, and journals as the denial's reason. The gateway
// refuses with these codes and the sign-in card has words for every one, so
// the list is defined once, here.
//
// PURE AND SELF-CONTAINED, like `access-token-grammar.ts`: no imports. The
// gateway re-exports it from `access/contract/identity.ts`, and the dashboard
// bundles it into the browser.

/** Reason codes a sign-in failure may carry in `#auth_error=`; never free text. */
export const SIGN_IN_ERROR_CODES = [
  'invalid_credentials',
  'throttled',
  'sso_required',
  'user_disabled',
  'sso_email_unverified',
  'sso_domain_not_allowed',
  'sso_no_role',
  'sso_account_exists',
  'sso_no_account',
  'sso_deprovisioned',
  'sso_groups_overage',
  'sso_groups_missing',
  'sso_failed',
  'invalid_link',
  'reauth_identity_mismatch',
  'reauth_auth_time_missing',
  'reauth_auth_time_stale',
] as const;

export type SignInErrorCode = (typeof SIGN_IN_ERROR_CODES)[number];
