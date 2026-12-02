// Add to Slack's one call to Slack: redeeming the code Slack sends the
// browser back with for the incoming webhook it made (`oauth.v2.access`),
// and the link that sends the browser to Slack for one.
//
// Every exchange is a POST to `https://slack.com/api/oauth.v2.access`, a
// fixed host no input reaches, so there is no address to guard. It goes
// through a connection pool of the client's own, passed explicitly so no
// environment proxy is used, within the Slack sender's limits. The app's
// Client ID and Client Secret go only in the Authorization header, each
// form-urlencoded, then joined for Basic (RFC 6749 §2.3.1); the body carries
// the code and the Redirect URL, exactly as the browser was sent to Slack
// with. A code is single-use, so nothing is retried, and nothing ends an
// exchange but its own time limit and `close()`: never the browser that
// asked going away, since Slack may have made the webhook by then and the
// caller finishes with it.
//
// The reply is untrusted, and holds more than a webhook: a bot token, and
// the Slack workspace's id and a configuration URL, which carry parts of the
// webhook's URL. Only the webhook's URL, its Slack channel's name and id, the
// app's id and the Slack workspace's name are read from it. Everything else,
// the bot token first, is never read, and goes with the parsed reply; the
// token is never stored, logged or revoked, since revoking it would remove
// every webhook the app made. The URL must pass `parseSlackWebhookUrl` on
// commercial Slack's webhook host, which is the Slack this client asks.
//
// A failure is a `SlackExchangeError` with a reason from the list the
// dashboard has words for, and one line to the operator naming what went
// wrong by its kind or Slack's error code, never by a value: no body, URL,
// code, credential or header, and no JSON parse error's message, which
// quotes its input. When the reply carried a webhook this client could not
// take, the error says where to remove it in Slack.

import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { SLACK_APPS_URL, SLACK_AUTHORIZE_URL, type SlackInstallFailureReason } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import { isRecord } from '../contract/index.js';
import { readBoundedBody } from '../../bounded-body.js';
import {
  ALERT_CHANNEL_NAME_MAX,
  SLACK_APP_ID_PATTERN,
  SLACK_CHANNEL_ID_PATTERN,
  SLACK_TEAM_NAME_MAX,
  isAlertChannelName,
  isVisibleText,
  type SlackWebhookMeta,
} from '../../limits/entities.js';
import { DEFAULT_SLACK_TIMEOUTS, SLACK_USER_AGENT, errorCode, parseSlackWebhookUrl, slackErrorResult, type SlackTimeouts } from './slack.js';
import { SLACK_BOT_SCOPES } from './slack-manifest.js';
import { abortedResult } from './transport.js';

/** Slack's Web API host: commercial Slack's, the only Slack Add to Slack runs on; a GovSlack channel is pasted. */
export const SLACK_API_HOST = 'slack.com';
/** The incoming-webhook host of the Slack that `SLACK_API_HOST` serves. */
export const SLACK_WEBHOOK_HOST = 'hooks.slack.com';
const EXCHANGE_URL = `https://${SLACK_API_HOST}/api/oauth.v2.access`;

/** Connections to slack.com: one exchange per Add to Slack, so few at once. */
const CONNECTIONS = 2;
/** Slack's reply is a few hundred bytes of JSON. */
const MAX_REPLY_BYTES = 64 * 1024;
const SLACK_ERROR_PATTERN = /^[a-z0-9_]{1,64}$/u;
const EXCHANGE = 'an Add to Slack code exchange';
const TOO_LARGE = `larger than ${MAX_REPLY_BYTES} bytes`;

/** Slack's error codes that say which part of the exchange it refused; any other is `refused`. */
const SLACK_ERROR_REASONS: ReadonlyMap<string, SlackInstallFailureReason> = new Map<string, SlackInstallFailureReason>([
  ['invalid_code', 'code_rejected'],
  ['code_already_used', 'code_rejected'],
  ['code_expired', 'code_rejected'],
  ['bad_redirect_uri', 'redirect_mismatch'],
  ['oauth_authorization_url_mismatch', 'redirect_mismatch'],
  ['invalid_client_id', 'credentials_rejected'],
  ['bad_client_secret', 'credentials_rejected'],
  ['invalid_client', 'credentials_rejected'],
  ['invalid_team_for_non_distributed_app', 'wrong_workspace'],
]);

/** What an exchange gave: there is no token field, so none can leak by accident. */
export interface SlackInstallResult {
  /** The Slack app's id, for its Manage in Slack link; null when Slack gave none of the shape it issues. */
  readonly appId: string | null;
  /** The Slack workspace's name, for display; null when Slack gave no visible text for one. */
  readonly teamName: string | null;
  readonly webhook: {
    /** Passed `parseSlackWebhookUrl`, on `hooks.slack.com`: the credential, for the caller to seal and never show. */
    readonly url: string;
    /** The Slack channel's name as Slack gave it, a leading `#` and all. */
    readonly channel: string;
    /** C…, G… or D…. */
    readonly channelId: string;
  };
}

export class SlackExchangeError extends Error {
  readonly reason: SlackInstallFailureReason;
  /** Slack's own error code, when it refused with one of the shape it uses. */
  readonly slackError: string | null;
  /** Set only when Slack's reply carried a webhook this client could not take, so one is left in Slack: where to remove it. */
  readonly manageUrl: string | null;
  constructor(reason: SlackInstallFailureReason, message: string, details: { readonly slackError?: string; readonly manageUrl?: string } = {}) {
    super(message);
    this.name = 'SlackExchangeError';
    this.reason = reason;
    this.slackError = details.slackError ?? null;
    this.manageUrl = details.manageUrl ?? null;
  }
}

export interface SlackExchange {
  readonly clientId: string;
  /** Opened from its sealed record for this exchange; sent only in the Authorization header. */
  readonly clientSecret: string;
  readonly code: string;
  /** The Redirect URL byte for byte as the browser was sent to Slack with. */
  readonly redirectUri: string;
}

export interface SlackApiClientOptions {
  readonly timeouts?: Partial<SlackTimeouts>;
  /** Test seam: what an exchange goes through in place of the client's own pool (a `MockAgent`); the caller closes it. */
  readonly dispatcher?: Dispatcher;
  readonly warn: (message: string) => void;
}

export interface SlackApiClient {
  /**
   * Redeems a code for the webhook Slack made, or throws `SlackExchangeError`.
   * It takes no signal: only its own time limit and `close()` end it.
   */
  exchange(input: SlackExchange): Promise<SlackInstallResult>;
  /** Ends every exchange in flight; a later one fails `unreachable` without sending. */
  close(): Promise<void>;
}

/** Where a Slack app's incoming webhooks are listed and removed; Slack's list of apps when the app's id is unknown. */
export function slackManageUrl(appId: string | null): string {
  return appId === null ? SLACK_APPS_URL : `${SLACK_APPS_URL}/${appId}/incoming-webhooks`;
}

/** Slack's authorize page, asking for the app's bot scopes and nothing more: no user scope, no `team`, no PKCE challenge. */
export function slackAuthorizeUrl(input: { readonly clientId: string; readonly redirectUri: string; readonly state: string }): string {
  const query = new URLSearchParams({ client_id: input.clientId, scope: SLACK_BOT_SCOPES.join(','), redirect_uri: input.redirectUri, state: input.state });
  return `${SLACK_AUTHORIZE_URL}?${query.toString()}`;
}

/** A Slack channel's name without one leading `#`, cut to a channel name's length when longer; null when that is still no name. */
function bareChannelName(channel: string): string | null {
  const name = channel.trim().replace(/^#/u, '').trim();
  if (isAlertChannelName(name)) return name;
  const cut = [...name].slice(0, ALERT_CHANNEL_NAME_MAX).join('').trimEnd();
  return isAlertChannelName(cut) ? cut : null;
}

/**
 * The name a channel added through Add to Slack takes when it was given
 * none: its Slack channel's name without one leading `#`, cut to a channel
 * name's length when longer, and `Slack <channel id>` when that is still no
 * name, so a name never fails a channel whose webhook Slack already made.
 */
export function slackChannelAlertName(channel: string, channelId: string): string {
  return bareChannelName(channel) ?? `Slack ${channelId}`;
}

/**
 * What a channel keeps of an exchange: the app it went through and the
 * Redirect URL it redeemed the code with, which that app in Slack therefore
 * lists; and, for display, the Slack channel and Slack workspace Slack named,
 * the channel by its id when its name is no name. Each part was judged as the
 * reply was read, so nothing kept is of a shape the model would drop.
 */
export function slackWebhookMeta(result: SlackInstallResult, exchange: Pick<SlackExchange, 'clientId' | 'redirectUri'>): SlackWebhookMeta {
  const { channel, channelId } = result.webhook;
  return {
    via: 'add_to_slack',
    clientId: exchange.clientId,
    redirectUrl: exchange.redirectUri,
    appId: result.appId,
    channelId,
    channelName: bareChannelName(channel) ?? channelId,
    teamName: result.teamName,
  };
}

function unreachable(why: string): never {
  throw new SlackExchangeError('unreachable', `Slack could not be reached for ${EXCHANGE} (${why})`);
}

function unusable(why: string, manageUrl?: string): never {
  const left = manageUrl === undefined ? '' : '; the webhook Slack made is left in its app';
  throw new SlackExchangeError('malformed_reply', `Slack's reply to ${EXCHANGE} could not be used (${why})${left}`, manageUrl === undefined ? {} : { manageUrl });
}

function refused(reason: SlackInstallFailureReason, why: string, slackError?: string): never {
  throw new SlackExchangeError(reason, `Slack refused ${EXCHANGE} (${why})`, slackError === undefined ? {} : { slackError });
}

/** RFC 6749 §2.3.1: each credential form-urlencoded, then joined for Basic. */
function basicAuthorization(clientId: string, clientSecret: string): string {
  const encoded = (value: string): string => new URLSearchParams([['', value]]).toString().slice(1);
  return `Basic ${Buffer.from(`${encoded(clientId)}:${encoded(clientSecret)}`, 'utf8').toString('base64')}`;
}

/** What stopped an exchange that got no reply, or no whole one: by kind, never by message, which can name the address. */
function faultOf(error: unknown, signal: AbortSignal): string {
  const result = signal.aborted ? abortedResult(signal) : slackErrorResult(error);
  return result.kind === 'sent' ? 'connect' : result.error;
}

/** A reply or its read cut short: by the pool's own size cap, which stops a reply as this client's read would, or else unreachable. */
function cutShort(error: unknown, signal: AbortSignal): never {
  if (!signal.aborted && errorCode(error) === 'UND_ERR_RES_EXCEEDED_MAX_SIZE') return unusable(TOO_LARGE);
  return unreachable(faultOf(error, signal));
}

type ExchangeResponse = Awaited<ReturnType<typeof undiciFetch>>;

/** Lets go of a reply refused unread. Cleanup only: a cancel that never settles must not hold the refusal back. */
function discard(response: ExchangeResponse): void {
  void response.body?.cancel().catch(() => undefined);
}

/** The parts of Slack's reply that are kept, each judged; the rest is never read. */
function installResult(reply: unknown): SlackInstallResult {
  if (!isRecord(reply)) return unusable('not a JSON object');
  if (reply['ok'] !== true) {
    const code = reply['error'];
    if (typeof code !== 'string' || !SLACK_ERROR_PATTERN.test(code)) return refused('refused', 'no error code of Slack\'s shape');
    return refused(SLACK_ERROR_REASONS.get(code) ?? 'refused', `slack: ${code}`, code);
  }
  const hook = reply['incoming_webhook'];
  if (hook === undefined || hook === null) {
    throw new SlackExchangeError('no_webhook', `Slack's reply to ${EXCHANGE} carried no incoming webhook; Incoming Webhooks may be off for the app`);
  }
  if (!isRecord(hook)) return unusable('incoming_webhook is not an object');
  const rawUrl = hook['url'];
  if (typeof rawUrl !== 'string') return unusable('incoming_webhook.url is not text');
  const rawAppId = reply['app_id'];
  const appId = typeof rawAppId === 'string' && SLACK_APP_ID_PATTERN.test(rawAppId) ? rawAppId : null;
  // Slack named a webhook it made: from here a refusal says where to remove it.
  const manageUrl = slackManageUrl(appId);
  let url: string;
  try {
    url = parseSlackWebhookUrl(rawUrl);
  } catch {
    return unusable('incoming_webhook.url is not a Slack incoming webhook URL', manageUrl);
  }
  if (new URL(url).hostname !== SLACK_WEBHOOK_HOST) return unusable(`incoming_webhook.url is not on ${SLACK_WEBHOOK_HOST}`, manageUrl);
  const channel = hook['channel'];
  if (typeof channel !== 'string') return unusable('incoming_webhook.channel is not text', manageUrl);
  const channelId = hook['channel_id'];
  if (typeof channelId !== 'string' || !SLACK_CHANNEL_ID_PATTERN.test(channelId)) return unusable('incoming_webhook.channel_id is not a Slack channel id', manageUrl);
  const team = reply['team'];
  const teamName = isRecord(team) && typeof team['name'] === 'string' ? team['name'].trim() : null;
  return { appId, teamName: isVisibleText(teamName, SLACK_TEAM_NAME_MAX) ? teamName : null, webhook: { url, channel, channelId } };
}

export function createSlackApiClient(options: SlackApiClientOptions): SlackApiClient {
  const timeouts: SlackTimeouts = { ...DEFAULT_SLACK_TIMEOUTS, ...options.timeouts };
  const shutdown = new AbortController();
  /** Made on the first exchange, so a gateway that never runs Add to Slack opens no pool. */
  let pool: Agent | undefined;

  function dispatcher(): Dispatcher {
    if (options.dispatcher !== undefined) return options.dispatcher;
    pool ??= new Agent({
      connect: { timeout: timeouts.connectMs },
      headersTimeout: timeouts.headersMs,
      bodyTimeout: timeouts.bodyMs,
      maxResponseSize: MAX_REPLY_BYTES,
      connections: CONNECTIONS,
    });
    return pool;
  }

  async function exchange(input: SlackExchange): Promise<SlackInstallResult> {
    if (shutdown.signal.aborted) return unreachable('aborted');
    const signal = AbortSignal.any([AbortSignal.timeout(timeouts.totalMs), shutdown.signal]);
    let response: ExchangeResponse;
    try {
      response = await undiciFetch(EXCHANGE_URL, {
        method: 'POST',
        headers: {
          authorization: basicAuthorization(input.clientId, input.clientSecret),
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          'user-agent': SLACK_USER_AGENT,
        },
        body: new URLSearchParams({ code: input.code, redirect_uri: input.redirectUri }).toString(),
        redirect: 'manual',
        dispatcher: dispatcher(),
        signal,
      });
    } catch (error) {
      return cutShort(error, signal);
    }
    const { status } = response;
    const json = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';
    if (status < 200 || status >= 300 || !json) {
      discard(response);
      if (status >= 300 && status < 400) return unusable(`HTTP ${status}, a redirect, which is never followed`);
      if (status === 429 || status >= 500) return unreachable(`HTTP ${status}`);
      if (status >= 400) return refused('refused', `HTTP ${status}`);
      return unusable('not application/json');
    }
    let body: Uint8Array | undefined;
    try {
      body = await readBoundedBody(response, MAX_REPLY_BYTES);
    } catch (error) {
      return cutShort(error, signal);
    }
    if (body === undefined) {
      discard(response);
      return unusable(TOO_LARGE);
    }
    let reply: unknown;
    try {
      reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      // Never the parse error's message: it quotes the reply, which can hold the token.
      return unusable('not JSON');
    }
    return installResult(reply);
  }

  return {
    async exchange(input) {
      try {
        return await exchange(input);
      } catch (error) {
        if (error instanceof SlackExchangeError) options.warn(`[tokedex] spend alerts: ${error.message}`);
        throw error;
      }
    },
    async close() {
      shutdown.abort();
      const held = pool;
      pool = undefined;
      await held?.destroy().catch(() => undefined);
    },
  };
}
