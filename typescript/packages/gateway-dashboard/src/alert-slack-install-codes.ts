// What Add to Slack's round trip names on both sides: the dashboard page
// Slack sends the browser back to, the Alerts tab that page returns to, how
// long a round trip lasts, where the starting tab keeps it, what the page
// found when Slack sent the browser back, why the gateway cannot run the
// round trip, and why Slack's code exchange failed. The gateway builds the
// Redirect URL a Slack app registers from the first, and refuses with the
// reasons; the dashboard serves the page and has words for every reason and
// outcome, so each is defined once, here. So are the shapes of what the
// round trip carries, which the page and the gateway both check; Slack's
// authorize page, the start of a link to Slack's Create New App form, and
// Slack's list of apps, which the gateway builds its links from and the
// dashboard checks a link against before following it; and the shapes of the
// Slack app's credentials, which both sides check.
//
// PURE AND SELF-CONTAINED, like `sign-in-error-codes.ts`: no imports. The
// gateway imports it through `@tokedex/gateway-dashboard/alert-slack-install-codes`,
// and the dashboard bundles it into the browser.

/** The dashboard page Slack sends the browser back to: the path of a Slack app's Redirect URL. */
export const SLACK_INSTALL_REDIRECT_PATH = '/alerts/slack/';

/** Where that page sends the browser on, carrying nothing Slack sent. */
export const SLACK_INSTALL_RETURN_PATH = '/alerts/?tab=delivery';

/**
 * How long one round trip lasts from its start, as long as the code Slack
 * sends back does: the gateway's record of it expires then, and the starting
 * tab drops its own.
 */
export const SLACK_INSTALL_TTL_MS = 10 * 60_000;

/**
 * Where the starting tab keeps its round trip in sessionStorage: its state,
 * its completion key, when it started, and what came back from Slack. Only
 * that tab holds the key, so only that tab can finish.
 */
export const SLACK_INSTALL_STORAGE_KEY = 'tokedex-slack-install';

/**
 * A round trip's state, and the completion key that goes with it: 32 random
 * bytes each, base64url. The state travels to Slack and back; the key never
 * enters a URL.
 */
export const SLACK_INSTALL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The code Slack sends the browser back with, as Slack issues one. */
export const SLACK_INSTALL_CODE_PATTERN = /^[A-Za-z0-9._-]{1,256}$/;

/**
 * What the page Slack sends the browser back to found. With this tab's own
 * state: a code (`returned`), a cancel in Slack (`cancelled`), or anything
 * else (`refused`). Without it, an answer that does not end this tab's round
 * trip: another round trip's state (`mismatch`), or no state or one of the
 * wrong shape (`malformed`).
 */
export const SLACK_INSTALL_LANDING_OUTCOMES = ['returned', 'cancelled', 'refused', 'malformed', 'mismatch'] as const;

export type SlackInstallLandingOutcome = (typeof SLACK_INSTALL_LANDING_OUTCOMES)[number];

/**
 * Why this gateway cannot run Add to Slack for the page asking: it has no
 * `TOKEDEX_PUBLIC_URL`, that URL is not https, or the page is not at it.
 */
export const SLACK_INSTALL_UNAVAILABLE_REASONS = ['public_url_unset', 'public_url_not_https', 'not_public_address'] as const;

export type SlackInstallUnavailableReason = (typeof SLACK_INSTALL_UNAVAILABLE_REASONS)[number];

/**
 * Why the delivery settings say Add to Slack cannot run: the public URL is
 * unset or not https, or no Slack app is connected. Whether the page asking
 * is at the public URL is for the page to judge.
 */
export const SLACK_INSTALL_SETTINGS_REASONS = ['public_url_unset', 'public_url_not_https', 'app_not_connected'] as const satisfies readonly (
  Exclude<SlackInstallUnavailableReason, 'not_public_address'> | 'app_not_connected'
)[];

export type SlackInstallSettingsReason = (typeof SLACK_INSTALL_SETTINGS_REASONS)[number];

/**
 * Why Slack's code exchange gave no webhook the gateway could keep: Slack
 * refused the code, the Redirect URL, the app's credentials or the Slack
 * workspace; it answered without a webhook; it refused for another reason;
 * it could not be reached; or its reply could not be used.
 */
export const SLACK_INSTALL_FAILURE_REASONS = [
  'code_rejected',
  'redirect_mismatch',
  'credentials_rejected',
  'wrong_workspace',
  'no_webhook',
  'refused',
  'unreachable',
  'malformed_reply',
] as const;

export type SlackInstallFailureReason = (typeof SLACK_INSTALL_FAILURE_REASONS)[number];

/** Slack's authorize page, on commercial Slack: where starting Add to Slack sends the browser, with the round trip's state. */
export const SLACK_AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize';

/** Slack's list of a person's apps; an app's own pages are under it. */
export const SLACK_APPS_URL = 'https://api.slack.com/apps';

/** Slack's Create New App form, filled in from the manifest that follows it. */
export const SLACK_CREATE_APP_PREFIX = `${SLACK_APPS_URL}?new_app=1&manifest_json=`;

/** A Slack app's Client ID: two runs of digits, as Slack issues them. */
export const SLACK_CLIENT_ID_PATTERN = /^[0-9]{1,20}\.[0-9]{1,20}$/;

/** A Slack app's Client Secret: letters and digits, as Slack issues one. */
export const SLACK_CLIENT_SECRET_PATTERN = /^[A-Za-z0-9]{16,128}$/;
