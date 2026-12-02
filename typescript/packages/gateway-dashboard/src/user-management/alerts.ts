// The Alerts page's pure logic: the request builders for the spend-alert
// routes (`/control/v1/alerts*`, `/alert-channels*`, `/alert-settings`,
// `/alert-slack/*`, Add to Slack's round trip among them), the parsers that
// narrow their replies, the calls Mark all read makes one after another (sent
// with the page's own request), and every rule the page, the sidebar badge,
// the channel form and the Slack app card render: who may administer
// delivery, who polls the unread count, the words an alert and a delivery
// read as, and the body a channel edit or the Slack app's credentials send.
// The components in
// `frontend/components/user-management/` hold the DOM and the fetches; every
// decision they show is made here.
//
// So is every decision of Add to Slack's round trip in the browser: how far
// the page is from offering it (`slackSetupState`: no https public URL, a
// page away from it, no Slack app connected yet, or ready), what the starting
// tab keeps of it in sessionStorage and how that entry is read, what the page
// Slack sends the browser back to makes of what Slack sent, whether start's
// link really is Slack's, when the page reads the channels again after
// complete's answer was lost, and the words for every way the round trip
// ends, the gateway's refusals and this page's own.
//
// The words are written for a solo install too, which never reads "scope",
// "queue", "policy" or "role": an alert is about a key, a workspace or the
// whole gateway, and a delivery that has not gone yet is waiting to send.
// What the API calls an alert channel the page calls a connection (an email
// connection, a Slack connection), so a Slack channel is only ever Slack's
// own. Slack's own workspace is always a Slack workspace, never a bare
// workspace beside the gateway's.
//
// PURE, like `shared.ts`: no DOM, no fetch, no Node modules, and runtime
// imports from `shared.ts`, `../client-kit.ts` and
// `../alert-slack-install-codes.ts` alone.

import {
  SLACK_APPS_URL,
  SLACK_AUTHORIZE_URL,
  SLACK_CLIENT_ID_PATTERN,
  SLACK_CLIENT_SECRET_PATTERN,
  SLACK_CREATE_APP_PREFIX,
  SLACK_INSTALL_CODE_PATTERN,
  SLACK_INSTALL_FAILURE_REASONS,
  SLACK_INSTALL_LANDING_OUTCOMES,
  SLACK_INSTALL_SETTINGS_REASONS,
  SLACK_INSTALL_STORAGE_KEY,
  SLACK_INSTALL_TOKEN_PATTERN,
  SLACK_INSTALL_TTL_MS,
  SLACK_INSTALL_UNAVAILABLE_REASONS,
  type SlackInstallFailureReason,
  type SlackInstallLandingOutcome,
  type SlackInstallUnavailableReason,
} from '../alert-slack-install-codes.js';
import type { RequestSpec } from '../client.js';
import { get, num, queryString, str, strOrNull, strings } from '../client-kit.js';
import {
  BUDGET_WINDOWS,
  V1,
  controlRequests,
  expectObject,
  formatUsd,
  isObject,
  list,
  meHolds,
  monthLabel,
  obj,
  oneOf,
  segment,
  send,
  sessionOnly,
  shortUtcDate,
  type ChipTone,
} from './shared.js';
import type {
  AlertBudgetTargetView,
  AlertChannelFilterView,
  AlertChannelPersonView,
  AlertChannelKind,
  AlertChannelSlackView,
  AlertChannelTestView,
  AlertChannelView,
  AlertDeliveryErrorCode,
  AlertDeliveryStatus,
  AlertDeliveryView,
  AlertReadView,
  AlertRecipientView,
  AlertSettingsView,
  AlertSlackAppView,
  AlertSlackInstallAvailability,
  AlertSlackInstallView,
  AlertSlackSettingsView,
  AlertTestResultView,
  AlertUnreadView,
  AlertView,
  MeView,
  MoneyView,
  SetByView,
  SmtpTlsMode,
  UnpricedModelView,
  UnpricedUsageView,
  UserStatus,
  UserView,
} from './shared-dto.js';

/** How often the badge reads the unread count while the page is visible. */
export const ALERT_POLL_INTERVAL_MS = 60_000;

/**
 * Where the inbox goes once a page has been read: a page past the first that
 * came back empty with no next page (its last alerts just marked read) steps
 * back to the one before, so the inbox never says there is nothing while
 * earlier pages hold alerts. The cursor stepped back from is a dead end
 * (`inboxOffersNext`). An empty page with a next page of its own (the
 * gateway looked through alerts this reader may not see and stopped before
 * one they may) stays, offering Next. Null when nothing moves.
 */
export function inboxStepBack(cursors: readonly (string | undefined)[], page: { readonly data: readonly unknown[]; readonly next: string | null } | null): { readonly cursors: readonly (string | undefined)[]; readonly deadEnd: string | undefined } | null {
  return page !== null && page.data.length === 0 && page.next === null && cursors.length > 1 ? { cursors: cursors.slice(0, -1), deadEnd: cursors.at(-1) } : null;
}

/** Whether the inbox offers Next: there is a next cursor, and it is not one that led to an empty page. */
export function inboxOffersNext(next: string | null | undefined, deadEnd: string | undefined): boolean {
  return next != null && next !== deadEnd;
}

export type AlertListFilter = 'unread' | 'all';

const ALERTS = `${V1}/alerts`;
const CHANNELS = `${V1}/alert-channels`;
const SLACK_APP = `${V1}/alert-slack/app`;
const SLACK_INSTALLS = `${V1}/alert-slack/installs`;

/** What starting Add to Slack sends: a new channel's fields, each optional, or the channel to choose a Slack channel for again. */
export type SlackInstallStartBody =
  | { readonly name?: string; readonly enabled?: boolean; readonly filter?: AlertChannelFilterView }
  | { readonly reconnect: { readonly channelId: string } };

/** What finishing Add to Slack sends: the round trip's state and the tab's completion key, with the code Slack sent back. */
export interface SlackInstallCompleteBody {
  readonly state: string;
  readonly code: string;
  readonly completionKey: string;
}

/** What letting go of a round trip sends: its state and the tab's completion key. */
export type SlackInstallCancelBody = Omit<SlackInstallCompleteBody, 'code'>;

export const alertsRequests = {
  /** `workspaceId`: only the alerts raised in that workspace, its budgets' and its keys'. */
  list: (query: { readonly filter: AlertListFilter; readonly workspaceId?: string | undefined; readonly cursor?: string | undefined; readonly limit?: number }): RequestSpec =>
    get(ALERTS + queryString({ filter: query.filter, workspaceId: query.workspaceId, limit: query.limit === undefined ? undefined : String(query.limit), cursor: query.cursor })),
  unreadCount: (workspaceId?: string): RequestSpec => get(`${ALERTS}/unread-count${queryString({ workspaceId })}`),
  markRead: (alertIds: readonly string[]): RequestSpec => send('POST', `${ALERTS}/read`, { alertIds: [...alertIds] }),
  /** Every unread alert, a batch a call: after `cursor`, a reply's `nextCursor`, when one is going on. */
  markAllRead: (cursor?: string, workspaceId?: string): RequestSpec => send('POST', `${ALERTS}/read`, { all: true, ...(cursor === undefined ? {} : { cursor }), ...(workspaceId === undefined ? {} : { workspaceId }) }),
  alertDeliveries: (alertId: string, cursor?: string): RequestSpec => get(`${ALERTS}/${segment(alertId)}/deliveries${queryString({ cursor })}`),

  settings: (): RequestSpec => get(`${V1}/alert-settings`),
  channels: (): RequestSpec => get(CHANNELS),
  channel: (channelId: string): RequestSpec => get(`${CHANNELS}/${segment(channelId)}`),
  createChannel: (body: Readonly<Record<string, unknown>>): RequestSpec => send('POST', CHANNELS, body),
  updateChannel: (channelId: string, patch: Readonly<Record<string, unknown>>): RequestSpec => send('PATCH', `${CHANNELS}/${segment(channelId)}`, patch),
  deleteChannel: (channelId: string): RequestSpec => send('DELETE', `${CHANNELS}/${segment(channelId)}`),
  testChannel: (channelId: string): RequestSpec => send('POST', `${CHANNELS}/${segment(channelId)}/test`, {}),
  channelDeliveries: (channelId: string, cursor?: string): RequestSpec => get(`${CHANNELS}/${segment(channelId)}/deliveries${queryString({ cursor })}`),
  // The Client Secret is never offered as a script: these routes take a signed-in session alone.
  setSlackApp: (body: SlackAppBody): RequestSpec => sessionOnly(send('PUT', SLACK_APP, body)),
  /** Credentials where no app is connected, refused as `slack_app_already_connected` once one is, so they never replace an app another administrator just connected. */
  connectSlackApp: (body: SlackAppBody): RequestSpec => {
    const spec = send('PUT', SLACK_APP, body);
    return sessionOnly({ ...spec, headers: { ...spec.headers, 'if-none-match': '*' } });
  },
  removeSlackApp: (): RequestSpec => sessionOnly(send('DELETE', SLACK_APP)),
  // Nor is Add to Slack: its round trip finishes only in the signed-in tab that started it.
  startSlackInstall: (body: SlackInstallStartBody): RequestSpec => sessionOnly(send('POST', SLACK_INSTALLS, body)),
  completeSlackInstall: (body: SlackInstallCompleteBody): RequestSpec => sessionOnly(send('POST', `${SLACK_INSTALLS}/complete`, body)),
  cancelSlackInstall: (body: SlackInstallCancelBody): RequestSpec => sessionOnly(send('POST', `${SLACK_INSTALLS}/cancel`, body)),
} as const;

// ── Parsers ──────────────────────────────────────────────────────────────────

const CHANNEL_KINDS: readonly AlertChannelKind[] = ['email', 'slack'];
const DELIVERY_STATUSES: readonly AlertDeliveryStatus[] = ['pending', 'sending', 'sent', 'failed', 'skipped', 'cancelled'];
const TLS_MODES: readonly SmtpTlsMode[] = ['implicit', 'starttls', 'none'];
const USER_STATUSES: readonly UserStatus[] = ['active', 'disabled', 'deprovisioned'];

function numbers(value: unknown): readonly number[] {
  return Array.isArray(value) ? value.filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry)) : [];
}

function money(value: unknown): MoneyView {
  return { amount: str(obj(value)['amount'], '0') };
}

/**
 * A path on this dashboard, or null. The gateway sends only its own relative
 * paths; anything else (another origin, a scheme-relative `//host`) is never
 * followed.
 */
export function dashboardPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  return /[\u0000-\u001f\u007f]/.test(value) ? null : value;
}

function parseTarget(value: unknown): AlertBudgetTargetView {
  const o = obj(value);
  const kind = o['kind'];
  if ((kind === 'key' || kind === 'workspace') && typeof o['id'] === 'string') return { kind, id: o['id'] };
  const within = obj(o['within']);
  const workspace = within['kind'] === 'workspace' && typeof within['id'] === 'string' ? { within: { kind: 'workspace' as const, id: within['id'] } } : {};
  if (kind === 'each') return { kind, member: 'key', ...workspace };
  if ((kind === 'user' || kind === 'model') && typeof o['id'] === 'string') return { kind, id: o['id'], ...workspace };
  return { kind: 'org' };
}

export function parseAlert(value: unknown): AlertView {
  const o = obj(value);
  const period = obj(o['period']);
  const budget = obj(o['budget']);
  const affected = obj(o['affected']);
  const links = obj(o['links']);
  const workspace = affected['workspace'];
  return {
    id: str(o['id']),
    createdAt: str(o['createdAt']),
    observedAt: str(o['observedAt'], str(o['createdAt'])),
    read: o['read'] === true,
    threshold: num(o['threshold']),
    crossed: numbers(o['crossed']),
    percent: num(o['percent']),
    exhausted: o['exhausted'] === true,
    spent: money(o['spent']),
    period: { start: strOrNull(period['start']), end: strOrNull(period['end']) },
    budget: {
      id: str(budget['id']),
      window: oneOf(budget['window'], BUDGET_WINDOWS, 'month'),
      target: parseTarget(budget['target']),
      appliesVia: budget['appliesVia'] === 'default' ? 'default' : 'explicit',
      limit: money(budget['limit']),
      thresholds: numbers(budget['thresholds']),
      exists: budget['exists'] !== false,
    },
    affected: {
      kind: oneOf(affected['kind'], ['org', 'workspace', 'key', 'person', 'model'] as const, 'org'),
      id: str(affected['id']),
      name: strOrNull(affected['name']),
      workspace: isObject(workspace) ? { id: str(workspace['id']), name: strOrNull(workspace['name']) } : null,
    },
    links: { spend: dashboardPath(links['spend']), fallback: dashboardPath(links['fallback']) },
  };
}

export interface AlertListView {
  readonly data: readonly AlertView[];
  readonly next: string | null;
}

export function parseAlertList(json: unknown): AlertListView {
  const o = expectObject(json, 'alert list');
  return { data: list(o['data']).map(parseAlert), next: strOrNull(o['nextCursor']) };
}

export function parseAlertUnread(json: unknown): AlertUnreadView {
  const o = expectObject(json, 'unread alert count');
  return { count: Math.max(0, Math.floor(num(o['count']))), capped: o['capped'] === true };
}

/** What a `POST /alerts/read` marked, and, for every unread alert, whether more may remain and where to go on. */
export function parseAlertsMarked(json: unknown): AlertReadView {
  const o = expectObject(json, 'alerts marked read');
  const next = o['nextCursor'];
  return { marked: Math.max(0, Math.floor(num(o['marked']))), more: o['more'] === true, ...(typeof next === 'string' ? { nextCursor: next } : {}) };
}

/** Who set something, as a view names them; a reply that does not say is taken as current, since the warning is for a name the gateway judged. */
function parseSetBy(value: unknown): SetByView {
  const o = obj(value);
  return { kind: str(o['kind']), id: strOrNull(o['id']), displayName: strOrNull(o['displayName']), current: o['current'] !== false };
}

/** A link to Slack's Create New App form, filled in from a manifest, or null: a link anywhere else is never followed. */
function slackCreateAppLink(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith(SLACK_CREATE_APP_PREFIX) ? value : null;
}

/** A link to one of Slack's own app pages; anything else reads as Slack's list of apps, so no link leads elsewhere. */
function slackAppsLink(value: unknown): string {
  return typeof value === 'string' && (value === SLACK_APPS_URL || value.startsWith(`${SLACK_APPS_URL}/`)) ? value : SLACK_APPS_URL;
}

function parseSlackApp(value: unknown): AlertSlackAppView {
  const o = obj(value);
  const seenAs = o['seenAs'];
  return {
    clientId: str(o['clientId']),
    redirectUrl: strOrNull(o['redirectUrl']),
    // Taken as current unless the gateway says otherwise, so no change is asked for that it did not find.
    redirectCurrent: o['redirectCurrent'] !== false,
    connectedBy: parseSetBy(o['connectedBy']),
    updatedAt: str(o['updatedAt']),
    seenAs: isObject(seenAs) ? { appId: strOrNull(seenAs['appId']), teamName: strOrNull(seenAs['teamName']) } : null,
  };
}

function parseSlackInstall(value: unknown): AlertSlackInstallAvailability {
  const o = obj(value);
  if (o['available'] === true) return { available: true };
  // A reason this build does not know reads as the one an administrator can act on from this page.
  return { available: false, reason: oneOf(o['reason'], SLACK_INSTALL_SETTINGS_REASONS, 'app_not_connected') };
}

function parseSlackSettings(value: unknown): AlertSlackSettingsView {
  const o = obj(value);
  return {
    install: parseSlackInstall(o['install']),
    redirectUrl: strOrNull(o['redirectUrl']),
    createAppUrl: slackCreateAppLink(o['createAppUrl']),
    createWebhookAppUrl: slackCreateAppLink(o['createWebhookAppUrl']) ?? SLACK_APPS_URL,
    app: isObject(o['app']) ? parseSlackApp(o['app']) : null,
  };
}

export function parseAlertSettings(json: unknown): AlertSettingsView {
  const o = expectObject(json, 'alert settings');
  const email = obj(o['email']);
  const from = obj(email['from']);
  const evaluation = obj(o['evaluation']);
  const delivery = obj(o['delivery']);
  const limits = obj(o['limits']);
  return {
    email: email['configured'] === true
      ? { configured: true, server: str(email['server']), tls: oneOf(email['tls'], TLS_MODES, 'starttls'), from: { name: strOrNull(from['name']), address: str(from['address']) } }
      : { configured: false },
    publicUrl: o['publicUrl'] === true,
    evaluation: { enabled: evaluation['enabled'] !== false, intervalMs: num(evaluation['intervalMs']) },
    delivery: { enabled: delivery['enabled'] !== false, intervalMs: num(delivery['intervalMs']) },
    limits: { channels: num(limits['channels'], 10), people: num(limits['people'], 50), addresses: num(limits['addresses'], 20), workspaces: num(limits['workspaces'], 50) },
    slack: parseSlackSettings(o['slack']),
  };
}

function parseChannelSlack(value: unknown): AlertChannelSlackView {
  const o = obj(value);
  return {
    channelName: str(o['channelName']),
    teamName: strOrNull(o['teamName']),
    manageUrl: slackAppsLink(o['manageUrl']),
    // Taken as the connected app's unless the gateway says otherwise, so no channel is flagged that it did not flag.
    currentApp: o['currentApp'] !== false,
  };
}

export function parseAlertChannel(value: unknown): AlertChannelView {
  const o = obj(value);
  const filter = obj(o['filter']);
  const email = o['email'];
  const slack = o['slack'];
  const workspaceIds = filter['workspaceIds'];
  return {
    id: str(o['id']),
    // A kind this build does not know reads as Slack's, which shows nothing of where it sends.
    kind: oneOf(o['kind'], CHANNEL_KINDS, 'slack'),
    name: str(o['name'], str(o['id'])),
    enabled: o['enabled'] !== false,
    filter: {
      minThreshold: num(filter['minThreshold'], 1),
      workspaceIds: Array.isArray(workspaceIds) ? strings(workspaceIds) : null,
      perKeyDefaults: filter['perKeyDefaults'] === true,
    },
    email: isObject(email)
      ? {
          people: list(email['people']).map(obj).map((person) => ({
            id: str(person['id']),
            displayName: strOrNull(person['displayName']),
            email: strOrNull(person['email']),
            emailVerified: person['emailVerified'] === true,
            status: typeof person['status'] === 'string' ? oneOf(person['status'], USER_STATUSES, 'active') : null,
          })),
          addresses: strings(email['addresses']),
        }
      : null,
    slack: isObject(slack) ? parseChannelSlack(slack) : null,
    destinationSetBy: parseSetBy(o['destinationSetBy']),
    createdAt: str(o['createdAt']),
    updatedAt: str(o['updatedAt']),
  };
}

export function parseAlertChannelList(json: unknown): readonly AlertChannelView[] {
  return list(expectObject(json, 'connection list')['data']).map(parseAlertChannel);
}

/** Start's reply: where to send the browser, and what the tab keeps for the round trip. */
export function parseSlackInstallStart(json: unknown): AlertSlackInstallView {
  const o = expectObject(json, 'Add to Slack start');
  return { authorizeUrl: str(o['authorizeUrl']), state: str(o['state']), completionKey: str(o['completionKey']) };
}

const ERROR_CODES: readonly AlertDeliveryErrorCode[] = [
  'unreachable', 'aborted', 'redirect_refused', 'http_rejected', 'http_gone', 'http_throttled', 'http_unavailable',
  'smtp_auth', 'smtp_rejected', 'smtp_unavailable', 'secret_unavailable',
  'not_visible', 'recipient_inactive', 'recipient_removed', 'recipient_invalid',
  'channel_disabled', 'channel_deleted', 'filter_changed', 'interrupted', 'expired',
];

/** A code a later gateway adds reads as no reason given: the delivery still shows, without words this build lacks. */
function errorCode(value: unknown): AlertDeliveryErrorCode | null {
  return typeof value === 'string' && ERROR_CODES.includes(value as AlertDeliveryErrorCode) ? (value as AlertDeliveryErrorCode) : null;
}

function parseRecipient(value: unknown): AlertRecipientView {
  const o = obj(value);
  if (o['kind'] === 'user') return { kind: 'user', id: str(o['id']), displayName: strOrNull(o['displayName']) };
  if (o['kind'] === 'address') return { kind: 'address', address: strOrNull(o['address']) };
  return { kind: 'endpoint' };
}

export function parseAlertDelivery(value: unknown): AlertDeliveryView {
  const o = obj(value);
  return {
    id: str(o['id']),
    alertId: str(o['alertId']),
    channelId: str(o['channelId']),
    channelKind: oneOf(o['channelKind'], CHANNEL_KINDS, 'slack'),
    recipient: parseRecipient(o['recipient']),
    status: oneOf(o['status'], DELIVERY_STATUSES, 'pending'),
    attempts: num(o['attempts']),
    maxAttempts: num(o['maxAttempts']),
    lastError: errorCode(o['lastError']),
    lastStatus: strOrNull(o['lastStatus']),
    createdAt: str(o['createdAt']),
    updatedAt: str(o['updatedAt']),
    nextAttemptAt: strOrNull(o['nextAttemptAt']),
    finishedAt: strOrNull(o['finishedAt']),
  };
}

export interface AlertDeliveryListView {
  readonly data: readonly AlertDeliveryView[];
  readonly next: string | null;
}

export function parseAlertDeliveryList(json: unknown): AlertDeliveryListView {
  const o = expectObject(json, 'alert delivery list');
  return { data: list(o['data']).map(parseAlertDelivery), next: strOrNull(o['nextCursor']) };
}

export function parseAlertChannelTest(json: unknown): AlertChannelTestView {
  const o = expectObject(json, 'test send');
  return {
    channelId: str(o['channelId']),
    channel: parseAlertChannel(o['channel']),
    results: list(o['results']).map(obj).map((result): AlertTestResultView => ({
      recipient: parseRecipient(result['recipient']),
      outcome: oneOf(result['outcome'], ['sent', 'failed', 'skipped'] as const, 'failed'),
      error: errorCode(result['error']),
      status: strOrNull(result['status']),
    })),
  };
}

// ── Mark all read ────────────────────────────────────────────────────────────

/** Most calls one Mark all read makes. The gateway marks up to 5,000 alerts a call, so about 100,000 in all. */
export const MARK_ALL_READ_CALLS = 20;

/**
 * What Mark all read did: how many alerts it marked, whether unread alerts
 * may remain that it did not reach, and, when it ran out of calls with
 * somewhere to go on from, where (`resume`). Choosing it again goes on from
 * there: begun again from the newest, it would look through every alert it
 * just marked first, and on the embedded store would stop short of the rest.
 * Once that older part is done, it starts again from the newest, for the
 * alerts that arrived since the first one began.
 */
export interface MarkAllReadOutcome {
  readonly marked: number;
  readonly remain: boolean;
  readonly resume?: string;
}

/**
 * Mark all read: every unread alert the reader may see, a batch a call, each
 * call going on after the cursor the one before answered with, from `from`
 * (where an earlier one ran out of calls) or else the newest, until the
 * gateway says none remain. Begun from `from`, it then goes through once
 * more from the newest, which holds whatever arrived since the earlier one
 * began, keeping its last call for that. A call that marked nothing goes on
 * too, since another session of the reader's may have marked its batch
 * first. It stops short, saying some may remain, at a reply with nowhere to
 * go on from, and after `MARK_ALL_READ_CALLS` calls. `reached` hears each
 * place it gets to (undefined: the newest) as it comes, so a call that fails,
 * which throws, still leaves where to go on from: the calls before it have
 * marked their alerts.
 */
export async function markAllAlertsRead(request: (spec: RequestSpec) => Promise<unknown>, from?: string, reached?: (cursor: string | undefined) => void, workspaceId?: string): Promise<MarkAllReadOutcome> {
  let marked = 0;
  let cursor = from;
  let fromNewest = from === undefined;
  for (let calls = 0; calls < MARK_ALL_READ_CALLS; calls += 1) {
    if (!fromNewest && calls === MARK_ALL_READ_CALLS - 1) break;
    const reply = parseAlertsMarked(await request(alertsRequests.markAllRead(cursor, workspaceId)));
    marked += reply.marked;
    if (!reply.more && fromNewest) return { marked, remain: false };
    if (!reply.more) {
      fromNewest = true;
      cursor = undefined;
    } else if (reply.nextCursor === undefined) {
      return { marked, remain: true };
    } else {
      cursor = reply.nextCursor;
    }
    reached?.(cursor);
  }
  return { marked, remain: true, ...(cursor === undefined ? {} : { resume: cursor }) };
}

/**
 * What the inbox says when Mark all read stopped short of every unread alert;
 * null when it reached them all. Choosing it again is offered only when that
 * goes on from where it stopped.
 */
export function markAllReadNotice(outcome: MarkAllReadOutcome): string | null {
  if (!outcome.remain) return null;
  const count = `${outcome.marked.toLocaleString('en-US')} ${outcome.marked === 1 ? 'alert' : 'alerts'}`;
  const remain = outcome.marked === 0 ? 'Unread alerts may remain' : `Marked ${count} read, but unread alerts may remain`;
  return outcome.resume === undefined ? `${remain} that Mark all read could not reach.` : `${remain}. Choose Mark all read again to go on.`;
}

// ── Who sees what ────────────────────────────────────────────────────────────

/**
 * Whether the signed-in principal administers delivery: the gateway serves
 * the channel and settings routes to a dashboard session only (never an
 * admin key's), holding settings, all spend and every budget install-wide.
 */
export function isAlertAdmin(me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null): boolean {
  if (me === null || me.kind === 'management_key') return false;
  return ['settings.manage', 'spend.read', 'budgets.read'].every((permission) => meHolds(me, permission, 'install'));
}

/** Whether the inbox has anything to show this principal: the badge polls only then. */
export function shouldPollAlerts(me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null): boolean {
  return meHolds(me, 'budgets.read');
}

/** The Alerts page's tabs: the inbox for every reader, delivery settings for administrators. */
export function alertTabs(me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null): readonly ('inbox' | 'delivery')[] {
  return isAlertAdmin(me) ? ['inbox', 'delivery'] : ['inbox'];
}

const NO_UNREAD: AlertUnreadView = { count: 0, capped: false };

/**
 * The badge after a failed read. A replica that does not have the route
 * yet (a rolling upgrade: 404) or a principal who lost the permission (403)
 * shows no badge; anything else keeps what the last read found, so a blip
 * never flickers it.
 */
export function unreadAfterFailure(previous: AlertUnreadView, status: number | null): AlertUnreadView {
  return status === 403 || status === 404 ? NO_UNREAD : previous;
}

/** The badge's text: nothing at zero, `99+` past it, and `12+` when the count is a floor. */
/** The badge: unread alerts, plus the models serving calls with no price (`needsPrice`), which stay until one has a price. */
export function badgeText(unread: AlertUnreadView, needsPrice = 0): string | null {
  const count = unread.count + needsPrice;
  if (count <= 0) return null;
  if (count > 99) return '99+';
  return unread.capped ? `${count}+` : String(count);
}

/** What a screen reader hears for the badge. */
export function badgeLabel(unread: AlertUnreadView, needsPrice = 0): string {
  const many = unread.count > 99;
  const count = many ? 99 : unread.count;
  const noun = count === 1 && !many && !unread.capped ? 'alert' : 'alerts';
  const alerts = `${many ? 'More than ' : unread.capped ? 'At least ' : ''}${count} unread ${noun}`;
  if (needsPrice <= 0) return alerts;
  const models = `${needsPrice} model${needsPrice === 1 ? '' : 's'} serving calls with no price`;
  return unread.count <= 0 && !unread.capped ? models : `${alerts}, ${models}`;
}

/** Whether this reader is shown the models serving calls with no price: one who can set a price. */
export function watchesUnpriced(me: Pick<MeView, 'kind' | 'permissions' | 'installPermissions'> | null): boolean {
  return meHolds(me, 'pricing.manage', 'install');
}

/** The models serving calls that no price covers yet, all of them or some: what a price would fix. */
export function needsPriceOf(usage: UnpricedUsageView | null): readonly UnpricedModelView[] {
  return usage?.data.filter((row) => row.uncoveredCalls > 0) ?? [];
}

// ── An alert in words ────────────────────────────────────────────────────────

const WINDOW_ADJECTIVES: Readonly<Record<string, string>> = { day: 'daily', week: 'weekly', month: 'monthly', total: 'lifetime' };

/** Who the alert is about: `The whole gateway`, `Workspace Support`, `Key ci-bot`, `Dana in Support`, `Model acme/lark-2 in Support`. */
export function alertSubject(alert: Pick<AlertView, 'affected'>): string {
  const { kind, name, workspace } = alert.affected;
  if (kind === 'org') return 'The whole gateway';
  if (kind === 'workspace') return name === null ? 'A workspace' : `Workspace ${name}`;
  if (kind === 'person') return `${name ?? 'A person'}${workspace === null ? '' : ` in ${workspace.name ?? 'a workspace'}`}`;
  if (kind === 'model') return `${name === null ? 'A model' : `Model ${name}`}${workspace === null ? '' : ` in ${workspace.name ?? 'a workspace'}`}`;
  return name === null ? 'A key' : `Key ${name}`;
}

/** `Key ci-bot has used 90% of its monthly budget`, or all of it; a person, of their own. */
export function alertHeadline(alert: Pick<AlertView, 'affected' | 'threshold' | 'exhausted' | 'budget'>): string {
  const window = WINDOW_ADJECTIVES[alert.budget.window] ?? alert.budget.window;
  const used = alert.exhausted || alert.threshold >= 100 ? 'all' : `${alert.threshold}%`;
  return `${alertSubject(alert)} has used ${used} of ${alert.affected.kind === 'person' ? 'their' : 'its'} ${window} budget`;
}

/** Whose budget it is: the subject's own, or the default every key gets. */
export function alertBudgetWords(alert: Pick<AlertView, 'affected' | 'budget'>): string {
  const window = WINDOW_ADJECTIVES[alert.budget.window] ?? alert.budget.window;
  const target = alert.budget.target;
  if (target.kind === 'each') {
    if (target.within === undefined) return `The ${window} budget every key gets`;
    const workspace = alert.affected.workspace?.id === target.within.id ? alert.affected.workspace.name : null;
    return `The ${window} budget every key in ${workspace ?? 'its workspace'} gets`;
  }
  if (target.kind === 'org') return `The whole gateway's ${window} budget`;
  if (target.kind === 'user') return target.within === undefined ? `Their ${window} budget across every workspace` : `Their ${window} budget in ${alert.affected.workspace?.name ?? 'this workspace'}`;
  if (target.kind === 'model') return target.within === undefined ? `The model's ${window} budget across every workspace` : `The model's ${window} budget in ${alert.affected.workspace?.name ?? 'this workspace'}`;
  return `${target.kind === 'key' ? "The key's" : "The workspace's"} own ${window} budget`;
}

/** `$9.10 of $10.00 (91%)`. */
export function alertSpendText(alert: Pick<AlertView, 'spent' | 'budget' | 'percent'>): string {
  return `${formatUsd(alert.spent.amount)} of ${formatUsd(alert.budget.limit.amount)} (${alert.percent}%)`;
}

/** The period the spend is in, in UTC as budgets are kept: a day, the week from a day, a month, or for good. */
export function alertPeriodText(alert: Pick<AlertView, 'period' | 'budget'>): string {
  const start = alert.period.start === null ? null : new Date(alert.period.start);
  if (alert.budget.window === 'total' || start === null || Number.isNaN(start.getTime())) return 'Lifetime';
  if (alert.budget.window === 'month') return monthLabel(start.toISOString().slice(0, 7));
  if (alert.budget.window === 'week') return `Week of ${shortUtcDate(start)}`;
  return shortUtcDate(start);
}

/** A threshold chip's tone: a warning until the budget is used up. */
export function thresholdTone(alert: Pick<AlertView, 'threshold' | 'exhausted'>): ChipTone {
  return alert.exhausted || alert.threshold >= 100 ? 'err' : 'warn';
}

/** Where "View spend" goes: the Spend tab, or, for a reader who may not open it, the key, the person's budget or the workspace. */
export function alertLink(alert: Pick<AlertView, 'links'>): { readonly href: string; readonly label: string } | null {
  if (alert.links.spend !== null) return { href: alert.links.spend, label: 'View spend' };
  const fallback = alert.links.fallback;
  if (fallback === null) return null;
  if (fallback.startsWith('/api-keys/')) return { href: fallback, label: 'Open key' };
  if (fallback.startsWith('/members/')) return { href: fallback, label: 'View budget' };
  return { href: fallback, label: fallback === '/workspaces/' ? 'Open workspaces' : 'Open workspace' };
}

// ── Deliveries in words ──────────────────────────────────────────────────────

const ERROR_WORDS: Readonly<Record<AlertDeliveryErrorCode, string>> = {
  unreachable: 'could not reach the receiver',
  aborted: 'stopped when the gateway shut down',
  // Only a Slack connection sends over HTTP, so every reply these name is Slack's.
  redirect_refused: 'Slack answered with a redirect, which is never followed',
  http_rejected: 'Slack refused it',
  http_gone: 'Slack no longer accepts this webhook: it was removed, or its Slack channel was archived or deleted',
  http_throttled: 'Slack asked for fewer messages',
  http_unavailable: 'Slack was unavailable',
  smtp_auth: "the mail server refused the gateway's credentials",
  smtp_rejected: 'the mail server refused it',
  smtp_unavailable: 'the mail server was unavailable',
  secret_unavailable: "the connection's stored Slack URL could not be opened",
  not_visible: 'the person may no longer see this alert',
  recipient_inactive: 'the person is not active',
  recipient_removed: 'the person was removed from the connection',
  recipient_invalid: 'not a plain email address',
  channel_disabled: 'the connection is turned off',
  channel_deleted: 'the connection was deleted',
  filter_changed: 'the connection no longer sends this alert',
  interrupted: 'cut off during its last try',
  expired: 'still not sent a day later',
};

/**
 * Why a delivery failed, in words, with the status it was answered with
 * beside them. A webhook Slack no longer accepts is mended by choosing its
 * Slack channel again, which a channel's card offers while Add to Slack runs
 * (`reconnect`, set only where the channel is still there to reconnect).
 */
export function deliveryErrorWords(code: AlertDeliveryErrorCode, reconnect = false, status: string | null = null): string {
  const words = withStatus(ERROR_WORDS[code] ?? code.replace(/_/g, ' '), status);
  return code === 'http_gone' && reconnect ? `${words}; choose Reconnect to pick its Slack channel again` : words;
}

function withStatus(words: string, status: string | null): string {
  return status === null ? words : `${words} (${status})`;
}

/**
 * Whether a delivery's row may say Reconnect mends it: while the page runs
 * Add to Slack, and only for a channel still listed (`channelNames`, null
 * when every row is the one open channel's), not one deleted since.
 */
export function deliveryOffersReconnect(delivery: Pick<AlertDeliveryView, 'channelId'>, addToSlack: boolean, channelNames: ReadonlyMap<string, string> | null): boolean {
  return addToSlack && (channelNames === null || channelNames.has(delivery.channelId));
}

/** A delivery's state: `Sent`, `Waiting to send`, `Retrying, 2 of 10 tries`, `Gave up: …`. */
export function deliveryWords(delivery: Pick<AlertDeliveryView, 'status' | 'attempts' | 'maxAttempts' | 'lastError' | 'lastStatus'>, reconnect = false): string {
  const reason = delivery.lastError === null ? null : deliveryErrorWords(delivery.lastError, reconnect, delivery.lastStatus);
  switch (delivery.status) {
    case 'sent':
      return 'Sent';
    case 'sending':
      return 'Sending';
    case 'pending':
      return delivery.attempts === 0 ? 'Waiting to send' : `Retrying, ${delivery.attempts} of ${delivery.maxAttempts} tries${reason === null ? '' : `: ${reason}`}`;
    case 'failed':
      return reason === null ? 'Gave up' : `Gave up: ${reason}`;
    case 'skipped':
      return reason === null ? 'Skipped' : `Skipped: ${reason}`;
    case 'cancelled':
      return reason === null ? 'Cancelled' : `Cancelled: ${reason}`;
  }
}

export function deliveryTone(status: AlertDeliveryStatus): ChipTone {
  if (status === 'sent') return 'ok';
  if (status === 'failed') return 'err';
  if (status === 'pending' || status === 'sending') return 'accent';
  return 'neutral';
}

/** How long after a delivery is due an open list of them is read again: the gateway's own sending interval. */
export const DELIVERY_RECHECK_MS = 5_000;

/**
 * How long until an open list of deliveries is read again: a little after the
 * soonest of those still on their way is due (a send under way ends within
 * seconds), so a row reading Sending or Waiting moves on without a reload;
 * null once every one shown has settled.
 */
export function deliveriesRecheckIn(deliveries: readonly Pick<AlertDeliveryView, 'status' | 'nextAttemptAt'>[], now: number): number | null {
  let due: number | null = null;
  for (const delivery of deliveries) {
    if (delivery.status !== 'pending' && delivery.status !== 'sending') continue;
    const next = delivery.status === 'pending' && delivery.nextAttemptAt !== null ? Date.parse(delivery.nextAttemptAt) : now;
    const at = Number.isFinite(next) ? next : now;
    due = due === null ? at : Math.min(due, at);
  }
  return due === null ? null : Math.max(due - now, 0) + DELIVERY_RECHECK_MS;
}

/** Who a delivery or a test went to. */
export function recipientWords(recipient: AlertRecipientView): string {
  if (recipient.kind === 'user') return recipient.displayName ?? 'A person no longer on this gateway';
  if (recipient.kind === 'address') return recipient.address ?? 'An address no longer on the connection';
  return 'The Slack channel';
}

export function testResultWords(result: AlertTestResultView, addToSlack = false): string {
  if (result.outcome === 'sent') return withStatus('Sent', result.status);
  const reason = result.error === null ? null : deliveryErrorWords(result.error, addToSlack, result.status);
  const verb = result.outcome === 'skipped' ? 'Skipped' : 'Not sent';
  return reason === null ? verb : `${verb}: ${reason}`;
}

export function testResultTone(result: AlertTestResultView): ChipTone {
  return result.outcome === 'sent' ? 'ok' : result.outcome === 'failed' ? 'err' : 'neutral';
}

/** Where an email channel's people are sent: each one's address and status, which change without a write to the channel. */
function peopleSentTo(channel: Pick<AlertChannelView, 'email'>): string {
  return JSON.stringify((channel.email?.people ?? []).map((person) => [person.id, person.email, person.status]));
}

/**
 * The test a channel's card shows: only while the channel, as the page last
 * read it, is the one the test went through (`channel` in the reply). Every
 * write to a channel moves its `updatedAt` (its URL or recipients replaced,
 * here, by Reconnect or by another administrator, or its name or filter
 * changed), and a test writes nothing; a person's address or status changes
 * without a write to the channel, so those are compared too. A change made
 * elsewhere hides the result once the page reads the channels again.
 */
export function channelTestShown(test: AlertChannelTestView | undefined, channel: Pick<AlertChannelView, 'id' | 'updatedAt' | 'email'>): AlertChannelTestView | undefined {
  if (test === undefined || test.channelId !== channel.id || test.channel.id !== channel.id) return undefined;
  if (test.channel.updatedAt !== channel.updatedAt || peopleSentTo(test.channel) !== peopleSentTo(channel)) return undefined;
  return test;
}

/**
 * The tests the Delivery tab keeps, the last of each channel, and how many
 * saves of each channel the page has seen end since it opened.
 */
export interface ChannelTests {
  readonly tests: Readonly<Record<string, AlertChannelTestView>>;
  readonly saves: Readonly<Record<string, number>>;
}

export const NO_CHANNEL_TESTS: ChannelTests = Object.freeze({ tests: Object.freeze({}), saves: Object.freeze({}) });

/** How many saves of a channel the page has seen end: read as a test is sent, for `channelTestLanded`. */
export function channelSavesSeen(current: ChannelTests, channelId: string): number {
  return current.saves[channelId] ?? 0;
}

/**
 * A save of a channel ended, whether it went through or failed (a failure
 * whose answer was lost may have been saved all the same): the channel's
 * result goes, and a test under way since before it lands as nothing, since
 * the list may not show the channel it went through.
 */
export function channelSaveEnded(current: ChannelTests, channelId: string): ChannelTests {
  const { [channelId]: _ended, ...tests } = current.tests;
  return { tests, saves: { ...current.saves, [channelId]: channelSavesSeen(current, channelId) + 1 } };
}

/** A test's reply, kept as its channel's result unless a save of the channel ended while it was under way (`savesWhenSent`, from `channelSavesSeen`). */
export function channelTestLanded(current: ChannelTests, test: AlertChannelTestView, savesWhenSent: number): ChannelTests {
  if (channelSavesSeen(current, test.channelId) !== savesWhenSent) return current;
  return { ...current, tests: { ...current.tests, [test.channelId]: test } };
}

// ── Delivery settings in words ───────────────────────────────────────────────

const TLS_WORDS: Readonly<Record<SmtpTlsMode, string>> = { implicit: 'TLS from the start', starttls: 'STARTTLS', none: 'Unencrypted' };

export function smtpTlsWords(mode: SmtpTlsMode): string {
  return TLS_WORDS[mode] ?? mode;
}

export function senderWords(from: { readonly name: string | null; readonly address: string }): string {
  return from.name === null ? from.address : `${from.name} <${from.address}>`;
}

/**
 * `2 people and 1 address`, or `Posts to #finance-alerts in Acme`. A Slack
 * channel's URL is never shown. One added through Add to Slack posts where
 * Slack said when it made the webhook; a pasted URL does not say which Slack
 * channel it posts to, so its name is all that tells one from another.
 */
export function channelDestinationWords(channel: Pick<AlertChannelView, 'kind' | 'email' | 'slack'>): string {
  if (channel.kind === 'slack') {
    if (channel.slack === null) return 'Posts to the Slack channel its incoming webhook was made for';
    return `Posts to #${channel.slack.channelName}${channel.slack.teamName === null ? '' : ` in ${channel.slack.teamName}`}`;
  }
  const people = channel.email?.people.length ?? 0;
  const addresses = channel.email?.addresses.length ?? 0;
  const parts = [
    ...(people > 0 ? [`${people} ${people === 1 ? 'person' : 'people'}`] : []),
    ...(addresses > 0 ? [`${addresses} ${addresses === 1 ? 'address' : 'addresses'}`] : []),
  ];
  return parts.length === 0 ? 'Nobody' : parts.join(' and ');
}

export function minThresholdWords(minThreshold: number): string {
  if (minThreshold <= 1) return 'Every threshold';
  if (minThreshold >= 100) return 'Only budgets used up';
  return `${minThreshold}% and above`;
}

/** The choices the form offers for the lowest threshold sent, with the channel's own if it is another. */
export function minThresholdChoices(current: number): readonly { readonly value: number; readonly label: string }[] {
  const values = [...new Set([1, 50, 75, 90, 100, current])].sort((a, b) => a - b);
  return values.map((value) => ({ value, label: minThresholdWords(value) }));
}

/** What a channel sends: `75% and above · Support, Platform · per-key defaults too`. */
export function channelFilterWords(filter: AlertChannelView['filter'], workspaceName: (workspaceId: string) => string): string {
  const where = filter.workspaceIds === null ? 'every workspace and the whole gateway' : `only ${filter.workspaceIds.map(workspaceName).join(', ') || 'no workspace'}`;
  return `${minThresholdWords(filter.minThreshold)} · ${where}${filter.perKeyDefaults ? ' · per-key defaults too' : ''}`;
}

/**
 * The warning a channel carries once whoever last set where it sends could
 * no longer set it: they left, were disabled, or no longer administer
 * alerts. Their recipients or Slack URL are still in force; the URL cannot
 * be checked, only replaced: by choosing its Slack channel again while Add
 * to Slack runs (`addToSlack`), or by pasting one.
 */
export function destinationSetByWarning(channel: Pick<AlertChannelView, 'kind' | 'destinationSetBy'>, addToSlack = false): string | null {
  const setBy = channel.destinationSetBy;
  if (setBy.current) return null;
  const who = setBy.displayName ?? 'Someone no longer on this gateway';
  const slack = addToSlack ? 'Reconnect it to pick its Slack channel again' : 'Replace its Slack URL with one you added in Slack';
  const check = channel.kind === 'slack' ? slack : 'Check its recipients';
  return `${who} last set where this connection sends, and can no longer change alert settings. ${check}, or delete it.`;
}

// ── The channel form ─────────────────────────────────────────────────────────

export interface AlertChannelDraft {
  readonly kind: AlertChannelKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly minThreshold: number;
  /** Null: every alert, the whole gateway's included. */
  readonly workspaceIds: readonly string[] | null;
  readonly perKeyDefaults: boolean;
  /** Email: people on this gateway, by id. */
  readonly people: readonly string[];
  /** Email: addresses outside it, as typed (one per line, or separated by commas). */
  readonly addresses: string;
  /** Slack: the incoming-webhook URL; empty on an edit keeps the one it has. */
  readonly url: string;
  /**
   * Slack: how a new channel gets its webhook: picked in Slack through Add
   * to Slack, which names it after its Slack channel unless it is named, or
   * pasted. An edit is always pasted.
   */
  readonly via: 'add_to_slack' | 'paste';
}

export function channelDraft(kind: AlertChannelKind, channel: AlertChannelView | null = null, via: AlertChannelDraft['via'] = 'paste'): AlertChannelDraft {
  return {
    via: channel === null && kind === 'slack' ? via : 'paste',
    kind: channel?.kind ?? kind,
    name: channel?.name ?? '',
    enabled: channel?.enabled ?? true,
    minThreshold: channel?.filter.minThreshold ?? 1,
    workspaceIds: channel === null ? null : channel.filter.workspaceIds,
    perKeyDefaults: channel?.filter.perKeyDefaults ?? false,
    people: channel?.email?.people.map((person) => person.id) ?? [],
    addresses: channel?.email?.addresses.join('\n') ?? '',
    url: '',
  };
}

/** Most people one listing of the form's picker holds: the gateway's own page limit. */
export const PEOPLE_PAGE = 200;

/** The people request the picker makes: the first page of active people, or those a search finds. */
export function peopleRequest(search: string): RequestSpec {
  const q = search.trim();
  return controlRequests.users({ status: 'active', limit: PEOPLE_PAGE, ...(q === '' ? {} : { q }) });
}

/** A person as the picker shows them. */
export function personChoice(user: Pick<UserView, 'id' | 'displayName' | 'email' | 'emailVerified' | 'status'>): AlertChannelPersonView {
  return { id: user.id, displayName: user.displayName, email: user.email, emailVerified: user.emailVerified, status: user.status };
}

/** Every person a listing showed, added to those seen before; the same map when it showed nobody new. */
export function rememberPeople(seen: ReadonlyMap<string, AlertChannelPersonView>, listed: readonly AlertChannelPersonView[]): ReadonlyMap<string, AlertChannelPersonView> {
  if (listed.every((person) => seen.get(person.id) === person)) return seen;
  const next = new Map(seen);
  for (const person of listed) next.set(person.id, person);
  return next;
}

/**
 * The people the form offers, each once: those the channel names, whatever
 * they are now; those this edit chose from any listing it showed, so a search
 * for someone else never hides them; then the listing shown now, the first
 * page of active people or what a search found. An install with more people
 * than one page lists finds the rest by searching.
 */
export function peopleChoices(input: {
  readonly named: readonly AlertChannelPersonView[];
  readonly chosen: readonly string[];
  readonly seen: ReadonlyMap<string, AlertChannelPersonView>;
  readonly listed: readonly AlertChannelPersonView[];
}): readonly AlertChannelPersonView[] {
  const offered = new Map<string, AlertChannelPersonView>();
  for (const person of input.named) offered.set(person.id, person);
  for (const id of input.chosen) {
    const person = input.seen.get(id);
    if (person !== undefined && !offered.has(id)) offered.set(id, person);
  }
  for (const person of input.listed) if (!offered.has(person.id)) offered.set(person.id, person);
  return [...offered.values()];
}

/** Addresses typed one per line or separated by commas, each once. The gateway checks each. */
export function parseAddressList(text: string): readonly string[] {
  const seen = new Set<string>();
  return text
    .split(/[\s,;]+/)
    .map((address) => address.trim())
    .filter((address) => {
      if (address === '' || seen.has(address.toLowerCase())) return false;
      seen.add(address.toLowerCase());
      return true;
    });
}

function filterBody(draft: AlertChannelDraft): AlertChannelFilterView {
  return { minThreshold: draft.minThreshold, workspaceIds: draft.workspaceIds === null ? null : [...draft.workspaceIds], perKeyDefaults: draft.perKeyDefaults };
}

/** What starting Add to Slack for a new channel sends: its name only when one was given, so Slack's channel names it otherwise. */
export function slackInstallStartBody(draft: AlertChannelDraft): SlackInstallStartBody {
  const name = draft.name.trim();
  return { ...(name === '' ? {} : { name }), enabled: draft.enabled, filter: filterBody(draft) };
}

/** What a new channel is created with. */
export function channelCreateBody(draft: AlertChannelDraft): Readonly<Record<string, unknown>> {
  const common = { kind: draft.kind, name: draft.name.trim(), enabled: draft.enabled, filter: filterBody(draft) };
  if (draft.kind === 'email') return { ...common, people: [...draft.people], addresses: [...parseAddressList(draft.addresses)] };
  return { ...common, url: draft.url.trim() };
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry) => right.includes(entry));
}

/**
 * The fields an edit changed, and nothing else: the gateway journals a
 * change by the fields it names, and a Slack URL pasted in is replaced even
 * when it is the same (it is sealed, so there is nothing to compare).
 * Empty when nothing changed.
 */
export function channelPatchBody(channel: AlertChannelView, draft: AlertChannelDraft): Readonly<Record<string, unknown>> {
  const patch: Record<string, unknown> = {};
  if (draft.name.trim() !== channel.name) patch['name'] = draft.name.trim();
  if (draft.enabled !== channel.enabled) patch['enabled'] = draft.enabled;
  const before = channel.filter;
  const sameWorkspaces = draft.workspaceIds === null || before.workspaceIds === null ? draft.workspaceIds === before.workspaceIds : sameSet(draft.workspaceIds, before.workspaceIds);
  if (draft.minThreshold !== before.minThreshold || draft.perKeyDefaults !== before.perKeyDefaults || !sameWorkspaces) patch['filter'] = filterBody(draft);
  if (channel.kind === 'email') {
    const email = channel.email ?? { people: [], addresses: [] };
    if (!sameSet(draft.people, email.people.map((person) => person.id))) patch['people'] = [...draft.people];
    const addresses = parseAddressList(draft.addresses);
    if (addresses.length !== email.addresses.length || addresses.some((address, index) => address !== email.addresses[index])) patch['addresses'] = [...addresses];
    return patch;
  }
  if (draft.url.trim() !== '') patch['url'] = draft.url.trim();
  return patch;
}

/**
 * Where a Slack incoming-webhook URL starts, on Slack and on Slack for
 * government. Only to say early that a URL pasted is not one: the gateway
 * checks the rest of it.
 */
const SLACK_WEBHOOK_PREFIXES = ['https://hooks.slack.com/services/', 'https://hooks.slack-gov.com/services/'] as const;

/**
 * What stops the form saving before the gateway is asked; the gateway checks
 * everything again. Through Add to Slack, Slack gives the webhook and its
 * Slack channel the name, so neither is asked for.
 */
export function channelDraftProblems(draft: AlertChannelDraft, editing: boolean): readonly string[] {
  const problems: string[] = [];
  const viaSlack = draft.kind === 'slack' && draft.via === 'add_to_slack';
  if (draft.name.trim() === '' && !viaSlack) problems.push('Give the connection a name.');
  if (draft.workspaceIds !== null && draft.workspaceIds.length === 0) problems.push('Pick at least one workspace, or send alerts about every workspace.');
  if (draft.kind === 'email' && draft.people.length === 0 && parseAddressList(draft.addresses).length === 0) problems.push('Add at least one person or address.');
  if (draft.kind === 'slack' && !viaSlack) {
    const url = draft.url.trim();
    if (url === '' && !editing) problems.push('Paste the webhook URL.');
    if (url !== '' && !SLACK_WEBHOOK_PREFIXES.some((prefix) => url.startsWith(prefix))) problems.push(`A Slack webhook URL starts with ${SLACK_WEBHOOK_PREFIXES.join(' or ')}`);
  }
  return problems;
}

// ── The Slack app ────────────────────────────────────────────────────────────

/** What connecting a Slack app, or replacing its credentials, sends: both, every time. */
export interface SlackAppBody {
  readonly clientId: string;
  readonly clientSecret: string;
}

export function slackAppBody(clientId: string, clientSecret: string): SlackAppBody {
  return { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
}

/** The Slack app's page in Slack, by the id Slack named it with. */
export function slackAppPageUrl(appId: string): string {
  return `${SLACK_APPS_URL}/${encodeURIComponent(appId)}`;
}

/**
 * The Slack app card's chip, the first that holds: no app; a public URL that
 * is not https, so nothing is picked through it; something to mend (a
 * Redirect URL Slack may not list, or whoever connected it gone); not used
 * yet, so Slack has not checked its credentials; or connected.
 */
export function slackAppStatus(slack: Pick<AlertSlackSettingsView, 'app' | 'redirectUrl'>, setup: SlackSetupState): { readonly label: string; readonly tone: 'ok' | 'warn' | 'neutral' } {
  const app = slack.app;
  if (app === null) return { label: 'Not connected', tone: 'neutral' };
  if (setup === 'no_https') return { label: 'Needs https', tone: 'neutral' };
  if ((!app.redirectCurrent && slack.redirectUrl !== null) || !app.connectedBy.current) return { label: 'Needs attention', tone: 'warn' };
  if (app.seenAs === null) return { label: 'Not used yet', tone: 'neutral' };
  return { label: 'Connected', tone: 'ok' };
}

/**
 * What connecting a Slack app says when another was connected first
 * (`slack_app_already_connected`): another administrator's, or this one's
 * after an answer that never reached the page. Connecting never replaces it.
 */
export const SLACK_APP_ALREADY_CONNECTED_WORDS = 'A Slack app is already connected, so this gateway uses it.';

/**
 * What connecting says when its answer never reached the page
 * (`slackInstallOutcomeUnknown`): the gateway may have connected the app all
 * the same, so the page reads the delivery settings again.
 */
export const SLACK_APP_CONNECT_UNKNOWN_WORDS =
  "The gateway's answer did not reach this page, so it cannot tell whether the Slack app was connected. This page reads the delivery settings again, which show the app if it was; if they do not, try again.";

/** What the Create Slack connection drawer says in their place once the settings it read again show a Slack app. */
export const SLACK_APP_CONNECT_FOUND_WORDS = 'A Slack app is connected now. Choose Continue in Slack to pick the Slack channel.';

/**
 * How far the Create Slack connection drawer is from picking in Slack: as the
 * page is (`slackSetupState`), but `ready` once a Slack app was connected in
 * it (`connectedHere`), here or by someone else meanwhile, whatever the
 * settings read before say: the gateway committed the app, while a read of
 * the settings may come from a replica that has not caught up. Start may
 * reach such a replica too, so the drawer asks it once more after its next
 * poll; only when start still says no Slack app is connected does the drawer
 * drop `connectedHere` and go by the settings again.
 */
export function drawerSlackSetup(setup: SlackSetupState, connectedHere: boolean): SlackSetupState {
  return setup === 'connect' && connectedHere ? 'ready' : setup;
}

/**
 * When the Delivery tab reads the delivery settings again after a Slack app
 * was, or may have been, connected, in ms, besides the read it makes at once,
 * until they show one: another replica may answer before its next poll of
 * the access store (every 2 s by default) has read the commit, and an answer
 * that never reached the page may have been lost before the gateway's own
 * write had finished.
 */
export const SLACK_APP_RECHECK_DELAYS_MS: readonly number[] = Object.freeze([2_000, 5_000, 15_000, 50_000]);

/**
 * Whether the Delivery tab shows the Slack app card: once an app is
 * connected, and, with none, only while Slack connections remain to
 * reconnect on a page that could connect one; otherwise the first Create
 * Slack connection through a Slack app connects it.
 */
export function slackAppCardShown(slack: Pick<AlertSlackSettingsView, 'app'>, setup: SlackSetupState, slackChannels: boolean): boolean {
  return slack.app !== null || (setup === 'connect' && slackChannels);
}

/** What the Delivery tab's Settings say they are: the mail server, and the Slack app only where its card shows. */
export function deliverySettingsWords(cardShown: boolean): string {
  return cardShown
    ? 'What connections send through: the mail server set on the gateway host, and the Slack app Slack connections pick their Slack channel through.'
    : 'What connections send through: the mail server set on the gateway host.';
}

/**
 * What the Delivery tab says, under Settings, once the Slack app card
 * connected an app (or found one another administrator connected meanwhile)
 * or disconnected the one there was. After a disconnect it is short while the
 * card stays, which says itself that Slack connections keep posting, and says
 * so only once the card is gone.
 */
export function slackAppChangeWords(change: 'connected' | 'meanwhile' | 'disconnected', cardShown: boolean): string {
  if (change === 'connected') return 'Slack app connected. Choose Reconnect on a Slack connection, or Create Slack connection, to use it.';
  if (change === 'meanwhile') return SLACK_APP_ALREADY_CONNECTED_WORDS;
  return cardShown ? 'Slack app disconnected.' : 'Slack app disconnected. Slack connections already created keep posting.';
}

/**
 * What stops the Slack app's credentials saving before the gateway is asked,
 * by the shapes Slack issues them in; the gateway checks them again, and only
 * Slack can say whether they work.
 */
export function slackAppProblems(body: SlackAppBody): readonly string[] {
  if (body.clientId === '' && body.clientSecret === '') return ['Paste the Client ID and Client Secret.'];
  const problems: string[] = [];
  if (body.clientId === '') problems.push('Paste the Client ID from Basic Information, App Credentials in Slack.');
  else if (!SLACK_CLIENT_ID_PATTERN.test(body.clientId)) problems.push('A Client ID is digits, a dot, then digits: 1234567890.1234567890.');
  if (body.clientSecret === '') problems.push('Paste the Client Secret from Basic Information, App Credentials in Slack.');
  else if (!SLACK_CLIENT_SECRET_PATTERN.test(body.clientSecret)) problems.push('A Client Secret is 16 to 128 letters and digits.');
  return problems;
}

/** Who set something, by name: a person, the master key, or someone no longer on this gateway. */
export function setByName(setBy: Pick<SetByView, 'kind' | 'displayName'>): string {
  if (setBy.displayName !== null) return setBy.displayName;
  return setBy.kind === 'master_key' ? 'The master key' : 'Someone no longer on this gateway';
}

/**
 * The warning the Slack app carries once whoever connected it could no
 * longer change alert settings: they chose the app, and so who in Slack can
 * see the webhooks of connections created through it.
 */
export function slackAppConnectedByWarning(app: Pick<AlertSlackAppView, 'connectedBy'>): string | null {
  if (app.connectedBy.current) return null;
  const who = setByName(app.connectedBy);
  return `${who} connected this Slack app, and can no longer change alert settings. Check its collaborators in Slack, replace its credentials, or disconnect it.`;
}

// ── Add to Slack ─────────────────────────────────────────────────────────────

/** The origin a URL is on, or null when it is no URL. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * How far this page is from picking Slack channels in Slack, the first that
 * holds: the replica that answered has no https public URL (`no_https`); the
 * page is not at that URL, where Slack sends the browser back and this tab's
 * session and round trip are not (`elsewhere`); no Slack app is connected,
 * so Create Slack connection connects one first (`connect`); or it can
 * (`ready`).
 */
export const SLACK_SETUP_STATES = ['no_https', 'elsewhere', 'connect', 'ready'] as const;

export type SlackSetupState = (typeof SLACK_SETUP_STATES)[number];

export function slackSetupState(slack: Pick<AlertSlackSettingsView, 'install' | 'redirectUrl' | 'app'>, pageOrigin: string | null): SlackSetupState {
  if (slack.redirectUrl === null || (!slack.install.available && slack.install.reason !== 'app_not_connected')) return 'no_https';
  if (pageOrigin === null || originOf(slack.redirectUrl) !== pageOrigin) return 'elsewhere';
  if (slack.app === null || !slack.install.available) return 'connect';
  return 'ready';
}

/** The public URL's origin, where Slack channels are picked in Slack; null without an https one. */
export function slackPublicOrigin(slack: Pick<AlertSlackSettingsView, 'redirectUrl'>): string | null {
  return slack.redirectUrl === null ? null : originOf(slack.redirectUrl);
}

/** Why the gateway, or this page, cannot pick a Slack channel in Slack, in words. */
export function slackInstallUnavailableWords(reason: SlackInstallUnavailableReason, redirectUrl: string | null): string {
  switch (reason) {
    case 'public_url_unset':
    case 'public_url_not_https':
      return 'Picking a Slack channel in Slack needs TOKEDEX_PUBLIC_URL to be an https URL that browsers use to reach this gateway. Until it is, create a Slack connection with a webhook URL.';
    case 'not_public_address':
      return `Slack channels are picked in Slack only from the dashboard at ${(redirectUrl === null ? null : originOf(redirectUrl)) ?? 'TOKEDEX_PUBLIC_URL'}. Open it there, or paste a webhook URL here.`;
  }
}

/**
 * What a round trip is for: a new connection, started with Create Slack
 * connection, or a Slack channel picked again for a connection, started with
 * Reconnect. The words a round trip ends with say which, and name the button
 * that starts it again.
 */
export const SLACK_INSTALL_PURPOSES = ['add', 'reconnect'] as const;

export type SlackInstallPurpose = (typeof SLACK_INSTALL_PURPOSES)[number];

export function slackInstallPurpose(body: SlackInstallStartBody): SlackInstallPurpose {
  return 'reconnect' in body ? 'reconnect' : 'add';
}

interface SlackInstallStarted {
  readonly state: string;
  readonly completionKey: string;
  /** When start answered, in the tab's own clock. */
  readonly startedAt: number;
  readonly purpose: SlackInstallPurpose;
}

/**
 * What the starting tab keeps of its round trip, under
 * `SLACK_INSTALL_STORAGE_KEY` in sessionStorage: start's state and completion
 * key, when start answered, what the round trip is for, and, once Slack sent
 * the browser back, what the page found there (`outcome`), with Slack's code
 * when it was for this round trip and only then.
 */
export type SlackInstallEntry =
  | (SlackInstallStarted & { readonly outcome?: undefined; readonly code?: undefined })
  | (SlackInstallStarted & { readonly outcome: 'returned'; readonly code: string })
  | (SlackInstallStarted & { readonly outcome: Exclude<SlackInstallLandingOutcome, 'returned'>; readonly code?: undefined });

const ENTRY_FIELDS: ReadonlySet<string> = new Set(['state', 'completionKey', 'startedAt', 'purpose', 'outcome', 'code']);

function isToken(value: unknown): value is string {
  return typeof value === 'string' && SLACK_INSTALL_TOKEN_PATTERN.test(value);
}

function isSlackCode(value: unknown): value is string {
  return typeof value === 'string' && SLACK_INSTALL_CODE_PATTERN.test(value);
}

function isLandingOutcome(value: unknown): value is SlackInstallLandingOutcome {
  return typeof value === 'string' && (SLACK_INSTALL_LANDING_OUTCOMES as readonly string[]).includes(value);
}

/**
 * The tab's entry as stored, or null for anything else: exactly its fields,
 * each of the shape start and Slack give, with a code beside `returned` and
 * nowhere else.
 */
export function parseSlackInstallEntry(raw: string | null): SlackInstallEntry | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(value) || Object.keys(value).some((field) => !ENTRY_FIELDS.has(field))) return null;
  const { state, completionKey, startedAt, purpose, outcome, code } = value;
  if (!isToken(state) || !isToken(completionKey) || typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) || startedAt < 0) return null;
  if (typeof purpose !== 'string' || !(SLACK_INSTALL_PURPOSES as readonly string[]).includes(purpose)) return null;
  const pending = { state, completionKey, startedAt, purpose: purpose as SlackInstallPurpose };
  if (outcome === undefined) return code === undefined ? pending : null;
  if (!isLandingOutcome(outcome)) return null;
  if (outcome === 'returned') return isSlackCode(code) ? { ...pending, outcome, code } : null;
  return code === undefined ? { ...pending, outcome } : null;
}

/** The part of the tab's sessionStorage a round trip uses; either call may throw where the browser keeps none for the page. */
export interface SlackInstallStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The tab's entry, or null when it keeps none (or none this build reads). */
export function readSlackInstallEntry(store: SlackInstallStore): SlackInstallEntry | null {
  return parseSlackInstallEntry(store.getItem(SLACK_INSTALL_STORAGE_KEY));
}

export function keepSlackInstallEntry(store: SlackInstallStore, entry: SlackInstallEntry): void {
  store.setItem(SLACK_INSTALL_STORAGE_KEY, JSON.stringify(entry));
}

/** Whether the round trip an entry keeps can still finish: the gateway's record of it, and Slack's code, last as long. */
export function slackInstallEntryLive(entry: Pick<SlackInstallEntry, 'startedAt'>, now: number): boolean {
  return now - entry.startedAt < SLACK_INSTALL_TTL_MS;
}

/**
 * What the page Slack sends the browser back to makes of what Slack sent
 * (`search`, the query): the tab's entry with what came back, or `missing`
 * when the tab keeps no round trip still waiting for Slack, so the page
 * writes nothing. An entry already noted with an answer that was not for it
 * is still waiting. Only an answer carrying this tab's own state, which Slack
 * sends back with a code, a cancel and a refusal alike, is this tab's: a
 * code of Slack's shape is `returned`, with the code, a cancel `cancelled`,
 * and anything else `refused`. Another round trip's state is `mismatch`, and
 * no state, or one of the wrong shape, `malformed`; neither is this tab's to
 * end. Each value counts once: one sent twice is the wrong shape.
 */
export function slackInstallEntryAfterReturn(entry: SlackInstallEntry | null, search: string, now: number): SlackInstallEntry | 'missing' {
  if (entry === null || (entry.outcome !== undefined && slackInstallOutcomeEnds(entry.outcome)) || !slackInstallEntryLive(entry, now)) return 'missing';
  const query = new URLSearchParams(search);
  const only = (name: string): string | null => {
    const values = query.getAll(name);
    return values.length === 1 ? values[0]! : null;
  };
  const pending = { state: entry.state, completionKey: entry.completionKey, startedAt: entry.startedAt, purpose: entry.purpose };
  const state = only('state');
  if (state !== entry.state) return { ...pending, outcome: isToken(state) ? 'mismatch' : 'malformed' };
  if (query.has('error')) return { ...pending, outcome: only('error') === 'access_denied' ? 'cancelled' : 'refused' };
  const code = only('code');
  return isSlackCode(code) ? { ...pending, outcome: 'returned', code } : { ...pending, outcome: 'refused' };
}

/** Whether what came back ends this tab's round trip: anything carrying its own state does; another's, or none, leaves it waiting. */
export function slackInstallOutcomeEnds(outcome: SlackInstallLandingOutcome): boolean {
  return outcome !== 'mismatch' && outcome !== 'malformed';
}

/** Whether start's reply can be followed: a state and completion key of the shape start makes, and its link Slack's authorize page for that state. */
export function slackInstallStartUsable(start: AlertSlackInstallView): boolean {
  return isToken(start.state) && isToken(start.completionKey) && isSlackAuthorizeUrl(start.authorizeUrl, start.state);
}

/** Whether start's link is Slack's authorize page for this round trip, carrying its state once, so the tab is never sent elsewhere. */
export function isSlackAuthorizeUrl(url: string, state: string): boolean {
  if (!url.startsWith(`${SLACK_AUTHORIZE_URL}?`)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const states = parsed.searchParams.getAll('state');
  return `${parsed.origin}${parsed.pathname}` === SLACK_AUTHORIZE_URL && states.length === 1 && states[0] === state;
}

/**
 * What Add to Slack tells the person once a round trip ends: that a channel
 * was added, or why not, and, only when Slack made a webhook this gateway did
 * not keep, where in Slack to remove it.
 */
export interface SlackInstallNotice {
  readonly tone: 'ok' | 'err';
  readonly words: string;
  readonly manageUrl: string | null;
  /** The gateway said no Slack app is connected (`slack_app_not_connected`), so a drawer that connected one asks for one again. */
  readonly slackAppGone?: true;
}

/**
 * The ways this page ends a round trip itself: Slack sent the browser back to
 * a tab that keeps no round trip, the browser keeps no sessionStorage for the
 * page, start's link was not Slack's, or the person did not confirm it was
 * them.
 */
export const SLACK_INSTALL_PAGE_REFUSALS = ['not_started', 'storage_unavailable', 'could_not_start', 'confirmation_declined'] as const;

export type SlackInstallPageRefusal = (typeof SLACK_INSTALL_PAGE_REFUSALS)[number];

/** How the words for a round trip of each purpose say to start it again, and what one that did not finish left as it was. */
const PURPOSE_WORDS: Readonly<Record<SlackInstallPurpose, { readonly again: string; readonly nothing: string }>> = {
  add: { again: 'choose Create Slack connection again', nothing: 'nothing was created' },
  reconnect: { again: 'choose Reconnect again', nothing: 'nothing changed' },
};

function capitalized(words: string): string {
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** Words ended as a sentence, so another can follow: capitalised, with a full stop when they end without one. */
function asSentence(words: string): string {
  const trimmed = words.trim();
  return capitalized(/[.!?]$/u.test(trimmed) ? trimmed : `${trimmed}.`);
}

/**
 * This page's own refusals, in words, for a round trip of `purpose`. A tab
 * that keeps no round trip it can read (`not_started`) cannot say what one
 * was for, so the page Slack sends the browser back to then says `add`.
 */
export function slackInstallPageWords(refusal: SlackInstallPageRefusal, purpose: SlackInstallPurpose): string {
  const { again, nothing } = PURPOSE_WORDS[purpose];
  switch (refusal) {
    case 'not_started':
      return `This Slack round trip did not start in this tab, or it expired, so ${nothing}. Open Alerts and ${again}.`;
    case 'storage_unavailable':
      return 'This browser does not let the page keep the round trip in this tab, so the Slack channel cannot be picked in Slack here. Use a webhook URL instead.';
    case 'could_not_start':
      return `Slack could not be opened from here. ${capitalized(nothing)}.`;
    case 'confirmation_declined':
      return `Confirm it's you, then ${again}. ${capitalized(nothing)}.`;
  }
}

/** What came back from Slack, when it was not a code for this tab's round trip. */
export function slackInstallLandingWords(outcome: Exclude<SlackInstallLandingOutcome, 'returned'>, purpose: SlackInstallPurpose): string {
  const { again, nothing } = PURPOSE_WORDS[purpose];
  switch (outcome) {
    case 'cancelled':
      return `You cancelled in Slack. ${capitalized(nothing)}.`;
    case 'refused':
      return `Slack did not finish adding the app. ${capitalized(nothing)}.`;
    case 'malformed':
    case 'mismatch':
      return `That answer from Slack was not for the round trip this tab started. ${capitalized(nothing)}; that one can still finish in Slack, or ${again}.`;
  }
}

/** A round trip that expired or was used before it could finish: the gateway's `slack_install_expired`, and an entry the tab kept too long. */
export function slackInstallExpiredWords(purpose: SlackInstallPurpose): string {
  return `That Slack round trip expired or was already used. ${capitalized(PURPOSE_WORDS[purpose].again)}.`;
}

function failureWords(reason: SlackInstallFailureReason, redirectUrl: string | null, purpose: SlackInstallPurpose): string {
  const { again, nothing } = PURPOSE_WORDS[purpose];
  switch (reason) {
    case 'code_rejected':
      return `Slack did not accept the code it sent back, which may have expired, so ${nothing}. ${capitalized(again)}.`;
    case 'redirect_mismatch':
      return `Slack refused this gateway's Redirect URL, so ${nothing}. Add ${redirectUrl ?? "this gateway's Redirect URL"} to the app's Redirect URLs in Slack, under OAuth & Permissions, then ${again}.`;
    case 'credentials_rejected':
      return `Slack refused the Slack app's credentials, so ${nothing}. Replace them on the Slack app card under Settings, then ${again}.`;
    case 'wrong_workspace':
      return `This Slack app can only be added to the Slack workspace it was made in, so ${nothing}; use a webhook URL for other Slack workspaces. If the Slack app was made in the wrong Slack workspace, disconnect it on the Slack app card under Settings, then connect one made in the right Slack workspace.`;
    case 'no_webhook':
      return `Slack gave no webhook, so ${nothing}. Turn on Incoming Webhooks for the app in Slack, then ${again}.`;
    case 'refused':
      return `Slack refused to add the app, so ${nothing}. ${capitalized(again)}.`;
    case 'unreachable':
      return `The gateway could not reach slack.com, so ${nothing}; it must reach Slack directly, without a proxy.`;
    case 'malformed_reply':
      return `Slack's answer could not be used, so ${nothing}.`;
  }
}

/**
 * The channel limit, as the gateway words it under `validation_failed` with
 * the number it holds to, for a create and for Add to Slack alike. Add to
 * Slack can meet it after Slack made a webhook, so its words say to delete a
 * connection, never to retry the round trip.
 */
const CHANNEL_LIMIT = /^an install has at most (\d+) alert channels; remove one first$/u;

/**
 * Sentences the gateway refuses Add to Slack with under a general code, and
 * the words that replace them, by code as `CONTROL_COPY` keeps them: a
 * channel on Slack for government, which Add to Slack does not run on, and a
 * channel that changed while the round trip was under way. A change at the
 * commit comes after Slack made a webhook, when the round trip is used up,
 * so its words never say to retry it.
 */
export const SLACK_INSTALL_COPY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  validation_failed: {
    'this channel posts to Slack for government, and Add to Slack here runs on commercial Slack; paste a new webhook URL instead':
      'This connection posts to Slack for government, and picking a Slack channel in Slack here uses commercial Slack, so paste a new webhook URL instead.',
  },
  write_conflict: {
    'the channel changed while Add to Slack was starting; re-read it and retry': 'The connection changed while Slack was being opened, so nothing was started. Reopen it, then choose Reconnect again.',
    'the channel changed while you were in Slack, so nothing was added; re-read it and choose Reconnect again': 'The connection changed while you were in Slack, so it was not reconnected. Reopen it, then choose Reconnect again.',
    'the channel changed while this edit was being saved; re-read it and retry': 'The connection changed while it was being reconnected, so it was not reconnected. Reopen it, then choose Reconnect again.',
  },
};

/** A refusal Add to Slack met at the gateway: its code, its words (`controlErrorText`'s) and its envelope's other fields. */
export interface SlackInstallRefusal {
  readonly code: string | null;
  readonly message: string;
  readonly extra: Readonly<Record<string, unknown>>;
}

/**
 * Words for a refusal of start, complete or a channel write after Slack made
 * a webhook: one for each of Add to Slack's codes and reasons, the channel
 * limit, those of its sentences under a general code that
 * `SLACK_INSTALL_COPY` rewords, and the gateway's own for the rest (a key
 * unavailable, a fault). A refusal saying Slack made a webhook
 * (`slackWebhookLeft`) links where to remove it; an exchange that could not
 * reach Slack, or could not read its answer, says one may have been made,
 * with no link, since no answer named the app. Either follows the refusal's
 * words ended as a sentence, since the gateway's own may not be.
 * `redirectUrl` is the Redirect URL the round trip ran with, for the words
 * that ask for it to be added in Slack, and `purpose` what it was for.
 */
export function slackInstallRefusalWords(refusal: SlackInstallRefusal, redirectUrl: string | null, purpose: SlackInstallPurpose): SlackInstallNotice {
  const reason = refusal.extra['reason'];
  const { again, nothing } = PURPOSE_WORDS[purpose];
  const words = ((): string => {
    switch (refusal.code) {
      case 'slack_install_unavailable':
        return typeof reason === 'string' && (SLACK_INSTALL_UNAVAILABLE_REASONS as readonly string[]).includes(reason)
          ? slackInstallUnavailableWords(reason as SlackInstallUnavailableReason, redirectUrl)
          : refusal.message;
      case 'slack_app_not_connected':
        return purpose === 'add'
          ? `No Slack app is connected any more, so ${nothing}. Connect one to continue.`
          : `No Slack app is connected any more, so ${nothing}. Connect one on the Slack app card under Settings, then ${again}.`;
      case 'slack_app_changed':
        return `The Slack app or this gateway's address changed while you were in Slack, so ${nothing}. ${capitalized(again)}.`;
      case 'slack_install_expired':
        return slackInstallExpiredWords(purpose);
      case 'slack_install_failed':
        return typeof reason === 'string' && (SLACK_INSTALL_FAILURE_REASONS as readonly string[]).includes(reason) ? failureWords(reason as SlackInstallFailureReason, redirectUrl, purpose) : refusal.message;
      case 'reauthentication_required':
        // After Slack made a webhook, the commit found the sign-in had run out: nobody declined anything.
        return refusal.extra['slackWebhookLeft'] === true ? `Your sign-in ran out before the connection was saved, so ${nothing}. Confirm it's you, then ${again}.` : slackInstallPageWords('confirmation_declined', purpose);
      default: {
        const limit = refusal.code === 'validation_failed' ? CHANNEL_LIMIT.exec(refusal.message) : null;
        if (limit !== null) return `This gateway already has ${limit[1]} connections, the most it keeps, so no connection was created. Delete one to create another.`;
        const copy = refusal.code === null ? undefined : SLACK_INSTALL_COPY[refusal.code];
        return copy !== undefined && Object.hasOwn(copy, refusal.message) ? copy[refusal.message]! : refusal.message;
      }
    }
  })();
  if (refusal.extra['slackWebhookLeft'] === true) {
    return { tone: 'err', words: `${asSentence(words)} Slack made a webhook this gateway did not keep; remove it on your app's Incoming Webhooks page.`, manageUrl: slackAppsLink(refusal.extra['manageUrl']) };
  }
  if (refusal.code === 'slack_app_not_connected') return { tone: 'err', words, manageUrl: null, slackAppGone: true };
  const unknown = refusal.code === 'slack_install_failed' && (reason === 'unreachable' || reason === 'malformed_reply');
  return { tone: 'err', words: unknown ? `${asSentence(words)} Slack may have made a webhook anyway; check your Slack app's Incoming Webhooks page.` : words, manageUrl: null };
}

/**
 * Whether start's refusal says the delivery settings the page read are out of
 * date: no Slack app is connected any more, or the replica that answered
 * cannot run Add to Slack. The page reads them again, so it stops offering
 * Reconnect, and Create Slack connection connects a Slack app first or takes
 * a webhook URL.
 */
export function slackInstallSettingsStale(refusal: Pick<SlackInstallRefusal, 'code'>): boolean {
  return refusal.code === 'slack_app_not_connected' || refusal.code === 'slack_install_unavailable';
}

/**
 * Whether complete's failure leaves the page unable to tell whether the
 * channel was added or reconnected: no answer reached it (`null`: the request
 * failed, or its answer could not be read), or a server error with no
 * gateway code, which a proxy or load balancer gives in the gateway's place
 * while the gateway may have saved the channel all the same. A refusal with
 * a gateway code is the gateway's own answer, given before Slack was asked or
 * saying what Slack did, so it is told as it is.
 */
export function slackInstallOutcomeUnknown(refusal: (Pick<SlackInstallRefusal, 'code'> & { readonly status: number }) | null): boolean {
  return refusal === null || (refusal.code === null && refusal.status >= 500);
}

/**
 * When the Delivery tab reads the channels again after complete's answer was
 * lost (`slackInstallOutcomeUnknown`), in ms after the failure reached it,
 * besides the read it makes at once. Complete goes on without the browser:
 * its exchange takes no signal from the request, and the gateway allows
 * complete 75 s in all (its `SLACK_INSTALL_COMPLETE_MARGIN_MS`: reading the
 * round trip and opening the Client Secret, Slack's exchange of up to 15 s,
 * then sealing the URL and the commit). The answer can be lost anywhere in
 * that, a connection dropped at its start or a proxy's timeout near its end,
 * so the last read comes after the allowance has run out even for a failure
 * seen at once. `slackInstallUnknownWords` names the last of them.
 */
export const SLACK_INSTALL_RECHECK_DELAYS_MS: readonly number[] = Object.freeze([10_000, 30_000, 90_000]);

/**
 * What finishing says when complete's answer never reached the page
 * (`slackInstallOutcomeUnknown`): that the gateway may still be saving the
 * channel, and the page reads the channels again until it would have, so
 * Add to Slack is not chosen again before then, since another round trip
 * makes a second channel; only after that may a webhook be left in Slack.
 */
export function slackInstallUnknownWords(purpose: SlackInstallPurpose): string {
  const { again } = PURPOSE_WORDS[purpose];
  if (purpose === 'reconnect') {
    return `The gateway's answer did not reach this page, so it cannot tell whether the connection was reconnected. The gateway may still be reconnecting it, which can take up to a minute and a half; this page reads the connections below again until then. Look at its card after that, before you ${again}.`;
  }
  return `The gateway's answer did not reach this page, so it cannot tell whether the connection was created. The gateway may still be creating it, which can take up to a minute and a half; this page reads Connections below again until then. Do not ${again} before that: creating it again makes a second connection. If it is still not there after that, Slack may have made a webhook anyway; check your Slack app's Incoming Webhooks page.`;
}

/**
 * When the channels were last read, for the notice that offers Check again,
 * so a read that changed nothing still shows it happened; null before any
 * read landed. The time is the reader's own (`timeZone` for a test).
 */
export function slackInstallRecheckWords(readAt: number | null, timeZone?: string): string | null {
  if (readAt === null) return null;
  const at = new Date(readAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', ...(timeZone === undefined ? {} : { timeZone }) });
  return `Connections last read at ${at}.`;
}

/**
 * What finishing says: the connection created, or reconnected (`purpose`),
 * and the Slack channel it posts to, with its Slack workspace when Slack
 * named one.
 */
export function slackInstallFinishedWords(channel: Pick<AlertChannelView, 'name' | 'slack'>, purpose: SlackInstallPurpose): string {
  const slack = channel.slack;
  const where = slack === null ? null : `#${slack.channelName}${slack.teamName === null ? '' : ` (${slack.teamName})`}`;
  if (purpose === 'reconnect') return where === null ? `Reconnected ${channel.name}.` : `Reconnected ${channel.name} to ${where}.`;
  return where === null ? `Created ${channel.name}.` : `Created a Slack connection to ${where}.`;
}

/**
 * What choosing Reconnect says before it sends the browser to Slack. A
 * channel pasted, or added through a previous Slack app, may post somewhere
 * other than the Slack workspace the current app is in, named once a channel
 * added through it said (`teamName`). `addRedirectUrl` is this gateway's
 * Redirect URL when the app in Slack may not list it yet, so Slack would
 * refuse the round trip until it is added.
 */
export function slackReconnectWords(channel: Pick<AlertChannelView, 'slack'>, teamName: string | null, addRedirectUrl: string | null): string {
  const first = 'Choose the Slack channel again in Slack. The webhook this connection uses now stops being used here; it stays in your Slack app until you remove it there.';
  const words = channel.slack?.currentApp === true ? first : `${first} It will post to the Slack channel you pick in ${teamName ?? "the Slack app's Slack workspace"}, which may not be where it posts now.`;
  return addRedirectUrl === null ? words : `${words} This gateway's address changed since the Slack app was connected: add ${addRedirectUrl} to its Redirect URLs in Slack first, or Slack refuses.`;
}

/** What the Delivery tab says once a connection was created here, with a webhook URL or as an email connection. */
export function channelAddedWords(channel: Pick<AlertChannelView, 'name'>): string {
  return `Created ${channel.name}. Send a test to check that alerts arrive.`;
}

/**
 * Sentences the gateway refuses a connection's create, edit or test with
 * that call it a channel, and the words that replace them, by code as
 * `CONTROL_COPY` keeps them.
 */
const CHANNEL_COPY: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  validation_failed: { 'an email channel names at least one person or address': 'An email connection names at least one person or address.' },
  write_conflict: {
    'the channel changed while this edit was being saved; re-read it and retry': 'The connection changed while this edit was being saved. Reopen it and try again.',
    'the channel changed while its test was being sent; re-read it and retry': 'The connection changed while its test was being sent. Send the test again.',
  },
  secret_storage_unavailable: { "the key that opens this channel's secrets is unavailable, so nothing was sent": "The key that opens this connection's secrets is unavailable, so nothing was sent." },
};

/** A test sent too soon after the last, as the gateway words it under `test_send_throttled` with the seconds left. */
const TEST_THROTTLED = /^this channel was sent a test moments ago; try again in (\d+) s$/u;

/**
 * Words for a refusal of a connection's create, edit or test: the channel
 * limit and a test sent too soon, which carry a number, those of the
 * gateway's sentences `CHANNEL_COPY` rewords, and the gateway's own for the
 * rest (a key unavailable, a fault).
 */
export function channelRefusalWords(refusal: { readonly code: string | null; readonly message: string }): string {
  const limit = refusal.code === 'validation_failed' ? CHANNEL_LIMIT.exec(refusal.message) : null;
  if (limit !== null) return `This gateway already has ${limit[1]} connections, the most it keeps. Delete one to create another.`;
  const throttled = refusal.code === 'test_send_throttled' ? TEST_THROTTLED.exec(refusal.message) : null;
  if (throttled !== null) return `This connection was sent a test moments ago; try again in ${throttled[1]} s.`;
  const copy = refusal.code === null ? undefined : CHANNEL_COPY[refusal.code];
  return copy !== undefined && Object.hasOwn(copy, refusal.message) ? copy[refusal.message]! : refusal.message;
}

/** What deleting a connection says before it is confirmed. */
export const CHANNEL_DELETE_WORDS = 'Alerts stop going to it, and those still waiting for it are cancelled. Every alert stays in the inbox.';

/** What deleting a connection created through Add to Slack adds: the gateway cannot remove its webhook from Slack. */
export const SLACK_WEBHOOK_STAYS_WORDS = 'The webhook stays in your Slack app until you remove it there.';
