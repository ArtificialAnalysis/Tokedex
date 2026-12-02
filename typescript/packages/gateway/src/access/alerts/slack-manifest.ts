// The Slack app spend alerts post through, as the manifest Slack fills its
// Create New App form from, and the two links that open that form.
//
// An administrator makes the app in their own Slack workspace: no app is
// shared between installs. It turns incoming webhooks on and nothing else,
// and turns token rotation, org-wide deployment and socket mode off. PKCE
// stays off: turning it on cannot be undone in Slack, and makes the app one
// that redeems codes without its Client Secret. Without it Slack binds a code
// only to the app and the Redirect URL, never to the round trip that asked
// for it. The gateway binds the round trip to the browser tab that started
// it, so a code cannot finish in anyone else's; but an alert administrator
// who reads another's code before that tab redeems it, in a proxy's access
// log say, can redeem it through a round trip of their own.
//
// Slack installs an app that lists a scope as it creates it (Create and
// Install), and asks for a Slack channel there when that scope is
// `incoming-webhook`. Add to Slack cannot install an app without a bot user,
// and Slack refuses a bot user without a bot scope. So the OAuth variant,
// which lists the Redirect URL Add to Slack returns to and is made only when
// the public URL is https, lists only `team:read`: creating it asks for no
// Slack channel, and Add to Slack asks for `incoming-webhook` itself, which
// Slack adds, so the Slack channel is picked there, once. `team:read` (the
// workspace's name, email domain and icon) is also what fills Slack's
// "Review app permissions" box, which `incoming-webhook` alone, shown as the
// Slack channel picker instead, leaves empty. The gateway never reads the bot
// token Slack issues with the webhook.
//
// The webhook-only variant lists no Redirect URL, so an app made from it
// gives webhook URLs to paste wherever the gateway runs, whatever Redirect
// URLs Slack accepts. It lists both scopes, so Create and Install is where
// the Slack channel is picked and its webhook made.

import { SLACK_CREATE_APP_PREFIX, SLACK_INSTALL_REDIRECT_PATH } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import type { PublicUrl } from '../identity/http-guards.js';

/** The app's name in Slack, which allows at most 35 characters. */
export const SLACK_APP_NAME = 'Tokedex spend alerts';
/** The bot scopes Add to Slack asks Slack to grant, and the webhook-only variant lists. */
export const SLACK_BOT_SCOPES = ['incoming-webhook', 'team:read'] as const;
/** The one scope the OAuth variant lists, so creating it asks for no Slack channel. */
const OAUTH_APP_SCOPES = ['team:read'] as const;
/** The bot user Slack requires beside a bot scope: lowercase letters, digits, `-`, `_` and `.`, at most 80. */
export const SLACK_BOT_DISPLAY_NAME = 'tokedex-spend-alerts';
/** Slack allows a description of at most 140 characters. */
const DESCRIPTION_MAX = 140;

export interface SlackAppManifest {
  readonly display_information: { readonly name: string; readonly description: string };
  readonly features: { readonly bot_user: { readonly display_name: string; readonly always_online: false } };
  readonly oauth_config: {
    /** The OAuth variant's only. */
    readonly redirect_urls?: readonly string[];
    readonly scopes: { readonly bot: readonly string[] };
  };
  readonly settings: {
    readonly incoming_webhooks: { readonly incoming_webhooks_enabled: true };
    readonly org_deploy_enabled: false;
    readonly socket_mode_enabled: false;
    readonly token_rotation_enabled: false;
  };
}

/** The Redirect URL Add to Slack returns to: on the public URL, and only when that is https. */
export function slackRedirectUrl(publicUrl: PublicUrl | undefined): string | null {
  return publicUrl?.https === true ? `${publicUrl.origin}${SLACK_INSTALL_REDIRECT_PATH}` : null;
}

/** `redirectUrl` null makes the webhook-only variant; `publicHost` names the gateway in the app's description. */
export function slackAppManifest(input: { readonly redirectUrl: string | null; readonly publicHost: string | null }): SlackAppManifest {
  const named = input.publicHost === null ? null : `Spend alerts from ${input.publicHost}`;
  return {
    display_information: { name: SLACK_APP_NAME, description: named !== null && named.length <= DESCRIPTION_MAX ? named : 'Spend alerts from a Tokedex gateway' },
    features: { bot_user: { display_name: SLACK_BOT_DISPLAY_NAME, always_online: false } },
    oauth_config:
      input.redirectUrl === null ? { scopes: { bot: [...SLACK_BOT_SCOPES] } } : { redirect_urls: [input.redirectUrl], scopes: { bot: [...OAUTH_APP_SCOPES] } },
    settings: { incoming_webhooks: { incoming_webhooks_enabled: true }, org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false },
  };
}

export function slackCreateAppUrl(manifest: SlackAppManifest): string {
  return `${SLACK_CREATE_APP_PREFIX}${encodeURIComponent(JSON.stringify(manifest))}`;
}

export interface SlackCreateAppLinks {
  readonly redirectUrl: string | null;
  /** The OAuth variant: only with a Redirect URL. */
  readonly createAppUrl: string | null;
  /** The webhook-only variant: always. */
  readonly createWebhookAppUrl: string;
}

/** The Redirect URL and both links, for a replica's public URL. */
export function slackCreateAppLinks(publicUrl: PublicUrl | undefined): SlackCreateAppLinks {
  const publicHost = publicUrl?.host ?? null;
  const redirectUrl = slackRedirectUrl(publicUrl);
  return {
    redirectUrl,
    createAppUrl: redirectUrl === null ? null : slackCreateAppUrl(slackAppManifest({ redirectUrl, publicHost })),
    createWebhookAppUrl: slackCreateAppUrl(slackAppManifest({ redirectUrl: null, publicHost })),
  };
}
