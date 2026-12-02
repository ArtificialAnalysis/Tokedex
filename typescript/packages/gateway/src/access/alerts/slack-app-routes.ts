// The Slack app routes under `/control/v1/alert-slack/`: connecting the Slack
// app an administrator made in their Slack workspace, which Slack channels
// are added through, replacing its credentials, and disconnecting it.
//
// Both rows are the alert administrator's, session-only and stepped up
// (`SPEND_ALERT_ROUTE_ROWS`). The Client Secret is write-only: sealed before
// the mutation runs, at the version the app will hold it at and under its
// connection, then written with the app in one commit, journaled as
// `alert_slack_app.set` naming the fields it changed. No reply shows any of
// it, and every refusal names the field without repeating its value. Nothing
// here calls Slack, so a wrong secret shows only once Slack is asked to
// redeem a code with it.
//
// Setting credentials with `If-None-Match: *` connects only where no app
// is stored, one this build cannot read included, so a connect never
// replaces an app another administrator just connected; replacing
// credentials sends none, and connects over an app this build cannot read.
//
// Disconnecting removes the app and its sealed secret in one commit
// (`alert_slack_app.delete`). Channels already added keep posting through
// their own webhooks, and an Add to Slack round trip still in Slack finds the
// app changed. The next connect is a new connection, so a secret sealed for
// this one never opens again.
//
// A Redirect URL is added to the app in Slack, never here, so new
// credentials for the same app keep the one it was connected with. The
// delivery settings' Slack part says whether this replica can run Add to
// Slack, whether the app in Slack lists this replica's Redirect URL, and
// names the app by what Slack called it for the channel added through it that
// changed last (`seenAs`). The last two are read from the channels added
// through the app rather than written here: Slack redeemed each one's code
// only because the app listed the Redirect URL it was redeemed with.

import { randomBytes, randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { KeyWrapper } from '@tokedex/credential-envelope';
import { SLACK_CLIENT_ID_PATTERN, SLACK_CLIENT_SECRET_PATTERN } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import type { AlertSlackAppView as DashboardAlertSlackAppView, AlertSlackInstallAvailability, AlertSlackSettingsView } from '@tokedex/gateway-dashboard/user-management';
import { entityRecordId } from '@tokedex/ports';
import { AccessApiError, invalid, iso, jsonBody, onlyFields, send } from '../contract/index.js';
import { gateDecision } from '../control-gate.js';
import type { PublicUrl } from '../identity/http-guards.js';
import { actorRef, type AccessService } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { alertSlackAppSecretRef } from '../../limits/alert-slack-app.js';
import { ALERT_SLACK_APP_ID, ALERT_SLACK_APP_KIND, LIMITS_NAMESPACE, type AlertSlackApp, type SlackWebhookMeta } from '../../limits/entities.js';
import { sealAlertField, slackAppSecretBinding } from './channel-secrets.js';
import { setByView } from './channel-writer.js';
import { slackCreateAppLinks, slackRedirectUrl } from './slack-manifest.js';

export interface AlertSlackAppView extends DashboardAlertSlackAppView {
  readonly object: 'alert_slack_app';
}

/**
 * The app's id and Slack workspace as Slack named them for the channel added
 * through it that changed last, so an administrator can tell which app in
 * Slack the Client ID is; null before a channel is added through it. Every
 * such channel names the same app, so only a Slack workspace renamed between
 * two of them can show its earlier name.
 */
function seenAs(app: AlertSlackApp, model: AccessModel): DashboardAlertSlackAppView['seenAs'] {
  let newest: SlackWebhookMeta | undefined;
  let newestAt = Number.NEGATIVE_INFINITY;
  for (const channel of model.limitsRecords.alertChannels) {
    if (channel.kind !== 'slack' || channel.slack?.clientId !== app.clientId || channel.updatedAt < newestAt) continue;
    newest = channel.slack;
    newestAt = channel.updatedAt;
  }
  return newest === undefined ? null : { appId: newest.appId, teamName: newest.teamName };
}

/**
 * The Redirect URL the app in Slack is known to list: the replica's own once
 * a channel was added or reconnected through the app with it, and otherwise
 * the one the app was connected with.
 */
function listedRedirectUrl(app: AlertSlackApp, current: string | null, model: AccessModel): string | null {
  if (current === null || app.redirectUrl === current) return app.redirectUrl;
  const redeemed = model.limitsRecords.alertChannels.some((channel) => channel.kind === 'slack' && channel.slack?.clientId === app.clientId && channel.slack.redirectUrl === current);
  return redeemed ? current : app.redirectUrl;
}

/** The connected app as a view shows it, judged against the Redirect URL of the replica that answers. */
function slackAppBlock(app: AlertSlackApp, publicUrl: PublicUrl | undefined, model: AccessModel, now: number): DashboardAlertSlackAppView {
  const current = slackRedirectUrl(publicUrl);
  const listed = listedRedirectUrl(app, current, model);
  return {
    clientId: app.clientId,
    redirectUrl: listed,
    redirectCurrent: listed === current,
    connectedBy: setByView(app.connectedBy, model, now),
    updatedAt: iso(app.updatedAt),
    seenAs: seenAs(app, model),
  };
}

/** Whether this replica can run Add to Slack: on an https public URL, through a connected app. */
function installAvailability(publicUrl: PublicUrl | undefined, app: AlertSlackApp | null): AlertSlackInstallAvailability {
  if (publicUrl === undefined) return { available: false, reason: 'public_url_unset' };
  if (!publicUrl.https) return { available: false, reason: 'public_url_not_https' };
  return app === null ? { available: false, reason: 'app_not_connected' } : { available: true };
}

/** Slack's part of the delivery settings: whether this replica runs Add to Slack, its Redirect URL and links, and the install's app. */
export function slackSettingsView(publicUrl: PublicUrl | undefined, model: AccessModel, now: number): AlertSlackSettingsView {
  const app = model.limitsRecords.alertSlackApp;
  return { install: installAvailability(publicUrl, app), ...slackCreateAppLinks(publicUrl), app: app === null ? null : slackAppBlock(app, publicUrl, model, now) };
}

export interface SlackAppRoutesOptions {
  readonly service: AccessService;
  /** `TOKEDEX_PUBLIC_URL`; undefined when unset. */
  readonly publicUrl: PublicUrl | undefined;
  /** The key-encryption key the Client Secret is sealed with. */
  readonly keyWrapper: () => KeyWrapper;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

const RESOURCE = { type: 'alert_slack_app', id: ALERT_SLACK_APP_ID } as const;
/** The app's record in the model, readable by this build or not. */
const APP_RECORD = entityRecordId({ namespace: LIMITS_NAMESPACE, kind: ALERT_SLACK_APP_KIND, id: ALERT_SLACK_APP_ID });

function alreadyConnected(): AccessApiError {
  return new AccessApiError('slack_app_already_connected', 'a Slack app is already connected; disconnect it before connecting another, or replace its credentials');
}

export function registerSlackAppRoutes(app: Hono, options: SlackAppRoutesOptions): void {
  const { service, publicUrl, keyWrapper, warn } = options;
  const clock = options.now;

  app.put('/alert-slack/app', async (c) => {
    const principal = gateDecision(c).principal;
    const body = await jsonBody(c);
    onlyFields(body, ['clientId', 'clientSecret']);
    const clientId = body['clientId'];
    if (typeof clientId !== 'string' || !SLACK_CLIENT_ID_PATTERN.test(clientId)) {
      throw invalid('clientId', 'clientId is the Client ID under Basic Information, App Credentials in Slack: digits, a dot, digits');
    }
    const clientSecret = body['clientSecret'];
    if (typeof clientSecret !== 'string' || !SLACK_CLIENT_SECRET_PATTERN.test(clientSecret)) {
      throw invalid('clientSecret', 'clientSecret is the Client Secret under Basic Information, App Credentials in Slack: 16 to 128 letters and digits');
    }
    // `If-None-Match: *` connects only where no app is stored, so it never replaces one another administrator just connected.
    const onlyNew = c.req.header('if-none-match')?.trim() === '*';
    const read = service.model();
    const before = read.limitsRecords.alertSlackApp;
    // An app this build cannot read reads as none, but is still one.
    const stored = read.entities.has(APP_RECORD);
    if (onlyNew && stored) throw alreadyConnected();
    const connectionId = before?.connectionId ?? randomBytes(16).toString('base64url');
    const version = (before?.version ?? 0) + 1;
    // Sealed for the connection and version after the ones this replica read; the plan refuses it over any other.
    const sealed = await sealAlertField(keyWrapper, slackAppSecretBinding({ connectionId, version }), clientSecret, warn);
    // Another app is taken to list this replica's Redirect URL, as one made from the card's link does; the same app lists what it did.
    const redirectUrl = before?.clientId === clientId ? before.redirectUrl : slackRedirectUrl(publicUrl);
    const draft = { connectionId, clientId, version, redirectUrl, connectedBy: actorRef(principal) };
    await service.mutate(principal, {
      action: 'alert_slack_app.set',
      resource: RESOURCE,
      scope: { workspaceId: null },
      // Judged against the app the plan reads: another app, or another Client ID, is a change of app.
      changedFields: (model) => (model.limitsRecords.alertSlackApp?.clientId === clientId ? ['alertSlackAppSecret'] : ['alertSlackApp', 'alertSlackAppSecret']),
      // Read so the sealed record is written over, not planned as a new one.
      prefetch: [alertSlackAppSecretRef()],
      plan: (tx) => {
        const current = tx.alertSlackApp.get();
        if (tx.alertSlackApp.exists() !== stored || current?.connectionId !== before?.connectionId || current?.version !== before?.version) {
          if (onlyNew) throw alreadyConnected();
          throw new AccessApiError('write_conflict', 'the Slack app changed while these credentials were being saved; re-read it and retry');
        }
        tx.alertSlackApp.put(draft, { clientSecret: sealed });
      },
    }, { requestId: randomUUID() });
    const model = service.model();
    const connected = model.limitsRecords.alertSlackApp;
    if (connected === null) throw new AccessApiError('not_found', 'no Slack app is connected');
    const view: AlertSlackAppView = { object: 'alert_slack_app', ...slackAppBlock(connected, publicUrl, model, clock()) };
    return send(c, view);
  });

  app.delete('/alert-slack/app', async (c) => {
    const principal = gateDecision(c).principal;
    // An app this build cannot read can still be disconnected.
    if (!service.model().entities.has(APP_RECORD)) {
      throw new AccessApiError('not_found', 'no Slack app is connected');
    }
    await service.mutate(principal, {
      action: 'alert_slack_app.delete',
      resource: RESOURCE,
      scope: { workspaceId: null },
      changedFields: ['alertSlackApp', 'alertSlackAppSecret'],
      // Read so the sealed record is purged in the same commit.
      prefetch: [alertSlackAppSecretRef()],
      plan: (tx) => tx.alertSlackApp.remove(),
    }, { requestId: randomUUID() });
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  });
}
