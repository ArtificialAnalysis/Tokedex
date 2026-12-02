// The Add to Slack routes under `/control/v1/alert-slack/installs`: start a
// round trip through the connected Slack app, complete it with the code Slack
// sent the browser back with, or cancel it.
//
// Slack sends the browser back to a static dashboard page that writes nothing
// on the server (`/alerts/slack/`); every write happens here, on the control
// plane, behind the gate's Host, Origin and CSRF checks, for the alert
// administrator in a session (`SPEND_ALERT_ROUTE_ROWS`). Start and complete
// need a recent sign-in, and more of its window left than the gate asks:
// start, enough to outlast a trip to Slack; complete, enough to outlast the
// exchange and the commit, judged before the round trip is read, so a
// confirmation reruns it with the same code, and judged again once the
// Client Secret is open, so a key slow to open it uses the round trip up
// rather than have Slack make a webhook the commit then refuses. Cancel needs
// none: it only burns the caller's own round trip.
//
// Start writes nothing durable and journals nothing. It records the round
// trip (`slack-install-transaction.ts`) and answers with Slack's authorize
// URL, the state, and the completion key that only the starting tab keeps.
// To reconnect a channel it opens the channel's sealed URL, outside any
// change, only to refuse one on another Slack than commercial Slack's, the
// one Add to Slack runs on; the URL goes no further.
//
// Complete answers anything but the caller's own live round trip, presented
// with its key, as an expired one, the same answer for each, and uses the
// round trip up before anything else. Nothing ties Slack's code to the round
// trip that asked for it (`slack-manifest.ts`): the key stops a round trip
// finishing anywhere but in the tab that started it, not that tab finishing
// with a code another tab was sent back with. Complete checks that the app,
// the public URL and what the webhook is for are as start left them before
// it opens the app's Client Secret and redeems the code, so those refusals
// leave nothing in Slack. The exchange takes no signal from the request:
// once the code is sent, the channel is written even if the browser has
// gone. From the moment Slack returns a webhook, any refusal or fault says
// one is left in Slack and where to remove it, since the gateway cannot. The
// channel is written as a pasted one is (`channel-writer.ts`,
// `alert_channel.create` or `.update`), with what Slack named of where it
// posts and the Redirect URL the code was redeemed with.
//
// Cancel answers the same whatever it finds, and uses up only the caller's
// own round trip presented with its key.

import type { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { EnvelopeAadMismatchError, type KeyWrapper } from '@tokedex/credential-envelope';
import { SLACK_INSTALL_CODE_PATTERN, SLACK_INSTALL_TOKEN_PATTERN, type SlackInstallUnavailableReason } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import type { AlertSlackInstallView as DashboardAlertSlackInstallView } from '@tokedex/gateway-dashboard/user-management';
import {
  AccessApiError,
  invalid,
  isEntityId,
  isRecord,
  jsonBody,
  onlyFields,
  send,
  stepUpDecision,
  type ActorRef,
  type ControlPrincipal,
} from '../contract/index.js';
import { gateDecision } from '../control-gate.js';
import { accessErrorReply } from '../http-errors.js';
import type { PublicUrl } from '../identity/http-guards.js';
import { actorRef, type AccessService } from '../service.js';
import { MAX_ALERT_CHANNELS, alertChannelCapReached, parseAlertChannelSecrets } from '../../limits/alert-channels.js';
import { parseAlertSlackAppSecrets } from '../../limits/alert-slack-app.js';
import {
  ALERT_CHANNEL_KIND,
  ALERT_CHANNEL_SECRET_KIND,
  ALERT_SLACK_APP_ID,
  ALERT_SLACK_APP_KIND,
  ALERT_SLACK_APP_SECRET_KIND,
  LIMITS_NAMESPACE,
  parseAlertChannelBody,
  parseAlertSlackAppBody,
  type AlertSlackApp,
  type SlackAlertChannel,
} from '../../limits/entities.js';
import { DEFAULT_FILTER, filterWorkspacesProblem, parseEnabled, parseFilter, parseName } from './channel-fields.js';
import { keyFaultName, openAlertField, openSlackUrl, slackAppSecretBinding } from './channel-secrets.js';
import { createAlertChannelWriter } from './channel-writer.js';
import {
  SLACK_WEBHOOK_HOST,
  SlackExchangeError,
  slackAuthorizeUrl,
  slackChannelAlertName,
  slackManageUrl,
  slackWebhookMeta,
  type SlackApiClient,
  type SlackInstallResult,
} from './slack-api.js';
import {
  SLACK_INSTALL_COMPLETE_MARGIN_MS,
  SLACK_INSTALL_EXCHANGE_MARGIN_MS,
  SLACK_INSTALL_STEP_UP_MARGIN_MS,
  createSlackInstallStore,
  type SlackInstallTarget,
  type SlackInstallTransaction,
} from './slack-install-transaction.js';
import { slackRedirectUrl } from './slack-manifest.js';

export interface AlertSlackInstallView extends DashboardAlertSlackInstallView {
  readonly object: 'alert_slack_install';
}

export interface SlackInstallRoutesOptions {
  readonly service: AccessService;
  /** `TOKEDEX_PUBLIC_URL`; undefined when unset. */
  readonly publicUrl: PublicUrl | undefined;
  /** The key-encryption key the Client Secret and channel URLs are sealed with. */
  readonly keyWrapper: () => KeyWrapper;
  readonly slackApi: SlackApiClient;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

/** A new channel's fields, which a reconnect keeps as they are. */
const DRAFT_FIELDS = ['name', 'enabled', 'filter'] as const;

const UNAVAILABLE: Readonly<Record<SlackInstallUnavailableReason, string>> = {
  public_url_unset: 'Add to Slack needs TOKEDEX_PUBLIC_URL, the https URL browsers use to reach this gateway, and it is unset',
  public_url_not_https: 'Add to Slack needs TOKEDEX_PUBLIC_URL to be an https URL',
  not_public_address: 'Add to Slack runs only from the dashboard at TOKEDEX_PUBLIC_URL, where Slack sends the browser back',
};

function unavailable(reason: SlackInstallUnavailableReason): AccessApiError {
  return new AccessApiError('slack_install_unavailable', UNAVAILABLE[reason], { extra: { reason } });
}

function expired(): AccessApiError {
  return new AccessApiError('slack_install_expired', 'that Add to Slack round trip is unknown, was already used, or expired; choose Add to Slack again');
}

function appChanged(): AccessApiError {
  return new AccessApiError('slack_app_changed', 'the Slack app or this gateway\'s public URL changed while you were in Slack, so nothing was added; choose Add to Slack again');
}

function sameActor(left: ActorRef, right: ActorRef): boolean {
  return left.kind === right.kind && left.id === right.id;
}

/** A state or completion key, as start made it; refused by its field, never repeated. */
function token(body: Record<string, unknown>, field: 'state' | 'completionKey'): string {
  const value = body[field];
  if (typeof value !== 'string' || !SLACK_INSTALL_TOKEN_PATTERN.test(value)) throw invalid(field, `${field} is the one Add to Slack started with`);
  return value;
}

function slackCode(body: Record<string, unknown>): string {
  const value = body['code'];
  if (typeof value !== 'string' || !SLACK_INSTALL_CODE_PATTERN.test(value)) throw invalid('code', 'code is the one Slack sent the browser back with');
  return value;
}

function stepUpLasts(principal: ControlPrincipal, until: number): boolean {
  return stepUpDecision(principal, { rule: 'always', adminGradeTarget: false }, until) === 'ok';
}

/** Refused as the gate refuses a stale sign-in, so the dashboard asks for a confirmation and reruns the request. */
function assertStepUpLasts(principal: ControlPrincipal, until: number): void {
  if (!stepUpLasts(principal, until)) throw new AccessApiError('reauthentication_required', 'confirm it is you: sign in again to continue');
}

/** Slack refused the exchange, or answered with something the client could not use: a webhook it named but could not take is left in Slack. */
function exchangeFailed(error: SlackExchangeError): AccessApiError {
  const left = error.manageUrl === null ? {} : { slackWebhookLeft: true, manageUrl: error.manageUrl };
  return new AccessApiError('slack_install_failed', `Slack did not give a webhook this gateway could keep (${error.reason}), so nothing was added`, { extra: { reason: error.reason, ...left } });
}

export function registerSlackInstallRoutes(app: Hono, options: SlackInstallRoutesOptions): void {
  const { service, publicUrl, keyWrapper, slackApi, warn } = options;
  const clock = options.now;
  const installs = createSlackInstallStore(service.store.ephemeral);
  const writer = createAlertChannelWriter({ service, keyWrapper, now: clock, warn });

  /** The Redirect URL Add to Slack runs with on this replica, or why it cannot run. */
  function redirectUri(): string {
    if (publicUrl === undefined) throw unavailable('public_url_unset');
    const uri = slackRedirectUrl(publicUrl);
    if (uri === null) throw unavailable('public_url_not_https');
    return uri;
  }

  /** Refused before Slack makes a webhook: the channels stored, unreadable ones included, already take every slot. */
  function assertSlotFree(): void {
    let stored = 0;
    for (const entity of service.model().entities.values()) {
      if (entity.namespace === LIMITS_NAMESPACE && entity.kind === ALERT_CHANNEL_KIND) stored += 1;
    }
    if (stored >= MAX_ALERT_CHANNELS) throw alertChannelCapReached();
  }

  function slackChannel(channelId: string): SlackAlertChannel {
    const channel = service.model().limitsRecords.alertChannels.find((entry) => entry.channelId === channelId);
    if (channel === undefined) throw new AccessApiError('not_found', 'not found');
    if (channel.kind !== 'slack') throw invalid('reconnect.channelId', 'reconnect.channelId names an email channel, which has no Slack channel to choose again');
    return channel;
  }

  /** Whether the channel the model read is gone from the store, or its URL was replaced since. */
  async function channelMoved(channel: SlackAlertChannel): Promise<boolean> {
    const entity = await service.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_KIND, channel.channelId);
    if (entity === undefined || entity.deletedAt !== null) return true;
    try {
      const now = parseAlertChannelBody(entity.id, entity.body);
      return now.kind !== 'slack' || now.destinationVersion !== channel.destinationVersion;
    } catch {
      return true;
    }
  }

  /**
   * The host a Slack channel's sealed URL names, read from the store as a
   * delivery reads it, outside any change: start journals nothing. A record
   * missing, or sealed for another version, on a channel that moved on since
   * the model was read is that move; anything else is the record's or the
   * key's fault, and the operator is told.
   */
  async function sealedHost(channel: SlackAlertChannel): Promise<string> {
    const entity = await service.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_SECRET_KIND, channel.channelId);
    const missing = entity === undefined || entity.deletedAt !== null;
    let url: string;
    try {
      if (missing) throw new Error('it has no sealed record');
      url = await openSlackUrl(keyWrapper, channel, parseAlertChannelSecrets(entity.body));
    } catch (error) {
      if ((missing || error instanceof EnvelopeAadMismatchError) && (await channelMoved(channel))) {
        throw new AccessApiError('write_conflict', 'the channel changed while Add to Slack was starting; re-read it and retry');
      }
      warn(`[tokedex] spend alerts: channel ${channel.channelId}'s URL could not be opened, so it cannot be reconnected through Add to Slack (${keyFaultName(error)})`);
      throw new AccessApiError('secret_storage_unavailable', 'this channel\'s URL could not be opened, so Add to Slack cannot tell where it posts; nothing was started');
    }
    return new URL(url).hostname;
  }

  function createTarget(body: Record<string, unknown>): SlackInstallTarget {
    const name = body['name'] === undefined ? null : parseName(body['name']);
    const enabled = body['enabled'] === undefined ? true : parseEnabled(body['enabled']);
    const filter = parseFilter(body['filter'], DEFAULT_FILTER);
    const problem = filterWorkspacesProblem(service.snapshot(), filter);
    if (problem !== undefined) throw problem;
    assertSlotFree();
    return { kind: 'create', name, enabled, filter };
  }

  async function reconnectTarget(raw: unknown): Promise<SlackInstallTarget> {
    if (!isRecord(raw)) throw invalid('reconnect', 'reconnect names the channel to choose a Slack channel for again: { channelId }');
    onlyFields(raw, ['channelId'], 'reconnect');
    const channelId = raw['channelId'];
    if (typeof channelId !== 'string' || !isEntityId('ach', channelId)) throw invalid('reconnect.channelId', 'reconnect.channelId is a channel\'s id (ach_…)');
    const channel = slackChannel(channelId);
    if ((await sealedHost(channel)) !== SLACK_WEBHOOK_HOST) {
      throw invalid('reconnect', 'this channel posts to Slack for government, and Add to Slack here runs on commercial Slack; paste a new webhook URL instead');
    }
    return { kind: 'reconnect', channelId, destinationVersion: channel.destinationVersion };
  }

  /**
   * The caller's own live round trip, presented with its key, used up; every
   * other case is the same expired answer and uses up nothing, so nobody can
   * burn another's. Another person's round trip, or the wrong key, is told to
   * the operator, without values.
   */
  async function claim(principal: ControlPrincipal, state: string, completionKey: string): Promise<SlackInstallTransaction> {
    const found = await installs.read(state, clock());
    if (found === undefined) throw expired();
    const { transaction, version } = found;
    if (!sameActor(transaction.actor, actorRef(principal))) {
      warn('[tokedex] spend alerts: an Add to Slack completion named another person\'s round trip, so it was refused');
      throw expired();
    }
    if (!installs.keyMatches(transaction, completionKey)) {
      warn('[tokedex] spend alerts: an Add to Slack completion presented the wrong completion key, so it was refused');
      throw expired();
    }
    // Used up before Slack is asked, as an SSO callback uses up its round trip: a replay finds nothing.
    if (!(await installs.consume(state, version))) throw expired();
    return transaction;
  }

  /** The app and Redirect URL the round trip started with, as they still are, or the refusal. */
  function unchangedApp(transaction: SlackInstallTransaction): AlertSlackApp {
    const uri = redirectUri();
    const current = service.model().limitsRecords.alertSlackApp;
    // A disconnect and a new connect start the version at 1 again, on another connection.
    if (current === null || current.connectionId !== transaction.app.connectionId || current.version !== transaction.app.version || uri !== transaction.redirectUri) {
      throw appChanged();
    }
    return current;
  }

  /** What the webhook is for can still take it, so a refusal costs no exchange; the commit holds it to the same. */
  function assertTargetReady(target: SlackInstallTarget): void {
    if (target.kind === 'create') {
      assertSlotFree();
      return;
    }
    const channel = service.model().limitsRecords.alertChannels.find((entry) => entry.channelId === target.channelId);
    if (channel?.kind !== 'slack') throw new AccessApiError('not_found', 'not found');
    if (channel.destinationVersion !== target.destinationVersion) {
      throw new AccessApiError('write_conflict', 'the channel changed while you were in Slack, so nothing was added; re-read it and choose Reconnect again');
    }
  }

  /** Whether the app the model read is gone from the store, or its credentials were set again since. */
  async function appMoved(current: AlertSlackApp): Promise<boolean> {
    const entity = await service.store.getEntity(LIMITS_NAMESPACE, ALERT_SLACK_APP_KIND, ALERT_SLACK_APP_ID);
    if (entity === undefined || entity.deletedAt !== null) return true;
    try {
      const now = parseAlertSlackAppBody(entity.id, entity.body);
      return now.connectionId !== current.connectionId || now.version !== current.version;
    } catch {
      return true;
    }
  }

  /**
   * The app's Client Secret, opened for one exchange from its sealed record,
   * read from the store as a delivery reads a channel's. A record missing, or
   * sealed for another connection or version, on an app that changed since
   * the model was read is that change; anything else is the record's or the
   * key's fault, and the operator is told.
   */
  async function openClientSecret(current: AlertSlackApp): Promise<string> {
    const entity = await service.store.getEntity(LIMITS_NAMESPACE, ALERT_SLACK_APP_SECRET_KIND, ALERT_SLACK_APP_ID);
    const missing = entity === undefined || entity.deletedAt !== null;
    try {
      if (missing) throw new Error('it has no sealed record');
      return await openAlertField(keyWrapper, slackAppSecretBinding(current), parseAlertSlackAppSecrets(entity.body).clientSecret);
    } catch (error) {
      if ((missing || error instanceof EnvelopeAadMismatchError) && (await appMoved(current))) throw appChanged();
      warn(`[tokedex] spend alerts: the Slack app's Client Secret could not be opened, so an Add to Slack round trip was refused (${keyFaultName(error)})`);
      throw new AccessApiError('secret_storage_unavailable', 'the key that opens the Slack app\'s Client Secret is unavailable, so nothing was added');
    }
  }

  app.post('/alert-slack/installs', async (c) => {
    const principal = gateDecision(c).principal;
    const body = await jsonBody(c);
    onlyFields(body, [...DRAFT_FIELDS, 'reconnect']);
    const reconnect = body['reconnect'];
    if (reconnect !== undefined && DRAFT_FIELDS.some((field) => body[field] !== undefined)) {
      throw invalid('reconnect', 'reconnect keeps the channel\'s name, enabled and filter, so it is sent alone');
    }
    const uri = redirectUri();
    // A loopback name reaches this gateway too, but Slack sends the browser back to the public URL, where that page's session is not.
    if (new URL(c.req.url).host.toLowerCase() !== publicUrl!.host) throw unavailable('not_public_address');
    const connected = service.model().limitsRecords.alertSlackApp;
    if (connected === null) throw new AccessApiError('slack_app_not_connected', 'no Slack app is connected; connect one under Slack app, then choose Add to Slack again');
    const now = clock();
    assertStepUpLasts(principal, now + SLACK_INSTALL_STEP_UP_MARGIN_MS);
    const target = reconnect === undefined ? createTarget(body) : await reconnectTarget(reconnect);
    const { state, completionKey } = await installs.begin({
      actor: actorRef(principal),
      app: { connectionId: connected.connectionId, version: connected.version },
      redirectUri: uri,
      target,
    }, now);
    const view: AlertSlackInstallView = { object: 'alert_slack_install', authorizeUrl: slackAuthorizeUrl({ clientId: connected.clientId, redirectUri: uri, state }), state, completionKey };
    return send(c, view);
  });

  app.post('/alert-slack/installs/complete', async (c) => {
    const principal = gateDecision(c).principal;
    const body = await jsonBody(c);
    onlyFields(body, ['state', 'code', 'completionKey']);
    const state = token(body, 'state');
    const code = slackCode(body);
    const completionKey = token(body, 'completionKey');
    // Before the round trip is read, so a confirmation reruns this with the same code.
    assertStepUpLasts(principal, clock() + SLACK_INSTALL_COMPLETE_MARGIN_MS);
    const transaction = await claim(principal, state, completionKey);
    const current = unchangedApp(transaction);
    const { target } = transaction;
    assertTargetReady(target);
    const clientSecret = await openClientSecret(current);
    // The round trip is used up, so a confirmation could not rerun it; but no webhook is made yet.
    if (!stepUpLasts(principal, clock() + SLACK_INSTALL_EXCHANGE_MARGIN_MS)) {
      warn('[tokedex] spend alerts: opening the Slack app\'s Client Secret took so long that the sign-in would not outlast the exchange, so an Add to Slack round trip was used up without asking Slack');
      throw new AccessApiError('slack_install_expired', 'the sign-in would not outlast the exchange with Slack, so that Add to Slack round trip was used up and nothing was added; choose Add to Slack again');
    }
    const exchange = { clientId: current.clientId, clientSecret, code, redirectUri: transaction.redirectUri };
    let result: SlackInstallResult;
    try {
      result = await slackApi.exchange(exchange);
    } catch (error) {
      if (error instanceof SlackExchangeError) throw exchangeFailed(error);
      throw error;
    }
    const manageUrl = slackManageUrl(result.appId);
    const url = result.webhook.url;
    const slack = slackWebhookMeta(result, exchange);
    try {
      if (target.kind === 'create') {
        const name = target.name ?? slackChannelAlertName(result.webhook.channel, result.webhook.channelId);
        return send(c, writer.view(await writer.createSlack(principal, { name, enabled: target.enabled, filter: target.filter, url, slack })), 201);
      }
      return send(c, writer.view(await writer.replaceSlackDestination(principal, { channelId: target.channelId, expectVersion: target.destinationVersion, url, slack })));
    } catch (error) {
      // Answered and logged as any refusal or fault is, adding that the
      // webhook Slack made is left there, since the gateway cannot remove it.
      const reply = accessErrorReply(error, warn, clock);
      return send(c, { error: { ...reply.body.error, slackWebhookLeft: true, manageUrl } }, reply.status as ContentfulStatusCode);
    }
  });

  app.post('/alert-slack/installs/cancel', async (c) => {
    const principal = gateDecision(c).principal;
    const body = await jsonBody(c);
    onlyFields(body, ['state', 'completionKey']);
    const state = token(body, 'state');
    const completionKey = token(body, 'completionKey');
    const found = await installs.read(state, clock());
    if (found !== undefined && sameActor(found.transaction.actor, actorRef(principal)) && installs.keyMatches(found.transaction, completionKey)) {
      await installs.consume(state, found.version);
    }
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  });
}
