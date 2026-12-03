// The spend-alert administration routes under `/control/v1`: the delivery
// settings the answering replica runs with, the channels alerts go to beyond
// the inbox, and what became of each delivery.
//
// Every row is install-wide and session-only (`SPEND_ALERT_ROUTE_ROWS`), so
// the gate has already held the caller to a person's dashboard session that
// may change server settings and read every budget and all spend, and a write
// to a recent sign-in. A channel is written through `AccessService.mutate`,
// one audited `alert_channel.*` event naming the fields it changed, never
// their values.
//
// A Slack channel's incoming-webhook URL is sealed and written through the
// channel writer (`channel-writer.ts`). The URL is the channel's credential,
// so no view shows any of it, and every refusal names the field and never
// echoes its value. A pasted URL could point anywhere, so it clears what Add
// to Slack learned of where the channel posts; an edit that leaves the URL
// alone keeps it.
//
// An address that is a person's on this gateway, verified, is refused: as an
// address it would be sent every alert the channel's filter admits, where as
// a person it is sent only what that person may see. So is one a person
// removed from the gateway held, which would be sent nothing. An unverified
// address on someone's account is nobody's (`addressHolders`).
//
// A test send goes out at once, carrying no spend, through the channel as it
// is stored. It is journaled (`alert_channel.test`, a change that writes
// nothing) before anything leaves, so a journal that cannot record it stops
// it; it is limited to one per channel every 30 seconds on each replica, and
// answers within 20 seconds. Its reply is coarse on purpose: any way of not
// reaching Slack reads as `unreachable` and a reply as its status class. The
// exact code goes to the operator's log.

import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { EnvelopeAadMismatchError, type KeyWrapper } from '@tokedex/credential-envelope';
import type {
  AlertChannelKind,
  AlertChannelTestView as DashboardAlertChannelTestView,
  AlertDeliveryErrorCode,
  AlertDeliveryStatus,
  AlertDeliveryView as DashboardAlertDeliveryView,
  AlertSettingsView as DashboardAlertSettingsView,
  AlertTestResultView,
  SmtpTlsMode,
} from '@tokedex/gateway-dashboard/user-management';
import {
  decodeSpendAlertCursor,
  entityRecordId,
  parseSpendAlertRecipient,
  type SpendAlertChannelKind,
  type SpendAlertDelivery,
  type SpendAlertDeliveryError,
  type SpendAlertDeliveryQuery,
  type SpendAlertDeliveryStatus,
  type SpendAlertStore,
} from '@tokedex/ports';
import {
  AccessApiError,
  invalid,
  isEntityId,
  iso,
  isoOrNull,
  jsonBody,
  newEntityId,
  onlyFields,
  send,
  type EntityId,
} from '../contract/index.js';
import { gateDecision } from '../control-gate.js';
import type { PublicUrl } from '../identity/http-guards.js';
import { normalizeEmail } from '../identity/records.js';
import { actorRef, type AccessService, type FoundationAccessTx } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { MAX_ALERT_CHANNELS, alertAddressRecipient, alertChannelSecretRef, type AlertChannelSecrets } from '../../limits/alert-channels.js';
import {
  ALERT_CHANNEL_KIND,
  LIMITS_NAMESPACE,
  MAX_ALERT_CHANNEL_ADDRESSES,
  MAX_ALERT_CHANNEL_PEOPLE,
  MAX_ALERT_FILTER_WORKSPACES,
  isAlertAddress,
  type AlertChannel,
  type EmailAlertChannel,
  type SlackAlertChannel,
} from '../../limits/entities.js';
import { DEFAULT_FILTER, assertFilterWorkspaces, changedCommonFields, parseEnabled, parseFilter, parseName, sameJson } from './channel-fields.js';
import { keyFaultName, openSlackUrl } from './channel-secrets.js';
import { alertChannelAudit, createAlertChannelWriter, draftOf, type AlertChannelView } from './channel-writer.js';
import type { SmtpTls, SpendAlertsConfig } from './config.js';
import type { EmailSender } from './email.js';
import { addressHolders, emailAddressOf } from './fan-out.js';
import { alertStoreError, pageLimit } from './inbox.js';
import { newTestSendId, testEmailContent, testSlackMessage } from './payload.js';
import { parseSlackWebhookUrl, type SlackSender } from './slack.js';
import { slackSettingsView } from './slack-app-routes.js';
import type { TransportResult } from './transport.js';

/** One test send per channel this often across replicas, counted afresh once the channel is changed. */
export const TEST_SEND_INTERVAL_MS = 30_000;
const TEST_SEND_KIND = 'alert_channel_test';
/** A test send answers within this, whatever its recipients do. */
export const TEST_SEND_CAP_MS = 20_000;

// ── Views ────────────────────────────────────────────────────────────────────
//
// Each reply is built to the shape the dashboard reads it as
// (`@tokedex/gateway-dashboard/user-management`, where its fields are
// described), plus the `object` it names itself with. The closed
// vocabularies are the port's here and the dashboard's there, since the port
// cannot depend on the dashboard: they are held equal below, so a code added
// on either side does not compile until the other names it too.

/**
 * The failures a reply names. Every way of not reaching Slack reads as one,
 * `unreachable` (a URL refused at the send, a name that does not resolve, a
 * connection refused, a TLS failure, a timeout): which it was says something
 * of this gateway's network, so the exact code goes to the operator's log.
 */
export type AlertDeliveryErrorView = Exclude<SpendAlertDeliveryError, 'dns' | 'connect' | 'tls' | 'timeout' | 'destination_refused'> | 'unreachable';

type Agrees<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;
export type AlertViewVocabularies = [
  Holds<Agrees<SpendAlertChannelKind, AlertChannelKind>>,
  Holds<Agrees<SpendAlertDeliveryStatus, AlertDeliveryStatus>>,
  Holds<Agrees<AlertDeliveryErrorView, AlertDeliveryErrorCode>>,
  Holds<Agrees<SmtpTls, SmtpTlsMode>>,
];

export interface AlertDeliveryView extends DashboardAlertDeliveryView {
  readonly object: 'alert_delivery';
}

export interface AlertChannelTestView extends DashboardAlertChannelTestView {
  readonly object: 'alert_channel_test';
  readonly channel: AlertChannelView;
}

/** What the replica that answered runs with; another replica's environment may differ. */
export interface AlertSettingsView extends DashboardAlertSettingsView {
  readonly object: 'alert_settings';
}

const UNREACHABLE: ReadonlySet<SpendAlertDeliveryError> = new Set(['dns', 'connect', 'tls', 'timeout', 'destination_refused']);

export function deliveryErrorView(error: SpendAlertDeliveryError | null): AlertDeliveryErrorView | null {
  if (error === null) return null;
  return UNREACHABLE.has(error) ? 'unreachable' : error as AlertDeliveryErrorView;
}

export function replyClass(status: number | null): string | null {
  return status === null ? null : `${Math.floor(status / 100)}xx`;
}

// ── Requests ─────────────────────────────────────────────────────────────────

function parsePeople(raw: unknown): readonly EntityId<'usr'>[] {
  if (!Array.isArray(raw) || raw.length > MAX_ALERT_CHANNEL_PEOPLE) throw invalid('people', `people is a list of at most ${MAX_ALERT_CHANNEL_PEOPLE} people's ids`);
  const people: EntityId<'usr'>[] = [];
  raw.forEach((id: unknown, index) => {
    if (typeof id !== 'string' || !isEntityId('usr', id)) throw invalid(`people[${index}]`, `people[${index}] is a person's id (usr_…)`);
    if (people.includes(id)) throw invalid(`people[${index}]`, `people[${index}] repeats an earlier entry`);
    people.push(id);
  });
  return people;
}

function parseAddresses(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length > MAX_ALERT_CHANNEL_ADDRESSES) throw invalid('addresses', `addresses is a list of at most ${MAX_ALERT_CHANNEL_ADDRESSES} email addresses`);
  const addresses: string[] = [];
  raw.forEach((value: unknown, index) => {
    const param = `addresses[${index}]`;
    // Only a plain mailbox: a name, a quoted part or a second address a mail
    // library's parser could find in it is refused, never interpreted.
    const address = normalizeEmail(value, param);
    if (!isAlertAddress(address)) throw invalid(param, `${param} must be a plain address such as finance@example.com`);
    if (addresses.includes(address)) throw invalid(param, `${param} repeats an earlier entry`);
    addresses.push(address);
  });
  return addresses;
}

/** A Slack channel's sealed record as the plan read it; a channel without one is damaged, not missing. */
function sealedRecord(tx: FoundationAccessTx, channelId: string): AlertChannelSecrets {
  const secrets = tx.alertChannels.secrets(channelId);
  if (secrets === undefined) throw new Error(`alert channel ${channelId} has no readable sealed record`);
  return secrets;
}

function assertPeople(tx: FoundationAccessTx, people: readonly string[]): void {
  people.forEach((id, index) => {
    const user = tx.users.user(id);
    if (user === undefined) throw invalid(`people[${index}]`, `people[${index}] is not a person on this gateway`);
    if (user.status === 'deprovisioned') throw invalid(`people[${index}]`, `people[${index}] has been removed from this gateway`);
  });
}

function assertAddressesExternal(tx: FoundationAccessTx, addresses: readonly string[]): void {
  if (addresses.length === 0) return;
  const holders = addressHolders(tx.users.users());
  addresses.forEach((address, index) => {
    const holder = holders.get(address);
    if (holder === undefined) return;
    if (holder.status === 'deprovisioned') {
      throw invalid(`addresses[${index}]`, `addresses[${index}] belongs to a person removed from this gateway, so nothing would be sent to it`);
    }
    throw invalid(`addresses[${index}]`, `addresses[${index}] belongs to a person on this gateway; add them under people, so they are sent only what they may see`);
  });
}

// ── Routes ───────────────────────────────────────────────────────────────────

export interface SpendAlertRoutesOptions {
  readonly service: AccessService;
  readonly store: SpendAlertStore;
  readonly config: SpendAlertsConfig;
  /** `TOKEDEX_PUBLIC_URL`, so emails and Slack messages can carry links and a Slack app can name its Redirect URL; undefined when unset. */
  readonly publicUrl: PublicUrl | undefined;
  /** The key-encryption key channel secrets are sealed with. */
  readonly keyWrapper: () => KeyWrapper;
  readonly slack: SlackSender;
  /** What test emails go through, beside the deliveries' own; null on a replica without a mail server. */
  readonly email: EmailSender | null;
  /** Aborted when the plane closes: a test send in flight stops. */
  readonly shutdown: AbortSignal;
  readonly testSendCapMs?: number;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

function testResultView(recipient: AlertTestResultView['recipient'], result: TransportResult): AlertTestResultView {
  if (result.kind === 'sent') return { recipient, outcome: 'sent', error: null, status: replyClass(result.status) };
  return { recipient, outcome: 'failed', error: deliveryErrorView(result.error), status: replyClass(result.status) };
}

export function registerSpendAlertRoutes(app: Hono, options: SpendAlertRoutesOptions): void {
  const { service, store, config, keyWrapper, warn } = options;
  const clock = options.now;
  const publicOrigin = options.publicUrl?.origin ?? null;
  const testSendCapMs = options.testSendCapMs ?? TEST_SEND_CAP_MS;
  const writer = createAlertChannelWriter({ service, keyWrapper, now: clock, warn });

  function mutateOptions() {
    return { requestId: randomUUID() };
  }

  function channelOf(channelId: string, model: AccessModel = service.model()): AlertChannel | undefined {
    return model.limitsRecords.alertChannels.find((channel) => channel.channelId === channelId);
  }

  function existing(channelId: string): AlertChannel {
    const channel = channelOf(channelId);
    if (channel === undefined) throw new AccessApiError('not_found', 'not found');
    return channel;
  }

  function deliveryView(delivery: SpendAlertDelivery, model: AccessModel, addresses: Map<string, ReadonlyMap<string, string>>): AlertDeliveryView {
    const channel = channelOf(delivery.channelId, model);
    const parsed = parseSpendAlertRecipient(delivery.recipient);
    let recipient: AlertDeliveryView['recipient'];
    if (parsed?.kind === 'user') {
      recipient = { kind: 'user', id: parsed.userId, displayName: model.identity.users.get(parsed.userId)?.displayName ?? null };
    } else if (parsed?.kind === 'address') {
      // Only the address's digest is stored: it is named only while the channel still lists it.
      let byDigest = addresses.get(delivery.channelId);
      if (byDigest === undefined) {
        byDigest = new Map(channel?.kind === 'email' ? channel.addresses.map((address) => [alertAddressRecipient(address), address]) : []);
        addresses.set(delivery.channelId, byDigest);
      }
      recipient = { kind: 'address', address: byDigest.get(delivery.recipient) ?? null };
    } else {
      recipient = { kind: 'endpoint' };
    }
    const open = delivery.status === 'pending' || delivery.status === 'sending';
    return {
      object: 'alert_delivery',
      id: delivery.deliveryId,
      alertId: delivery.alertId,
      channelId: delivery.channelId,
      channelKind: delivery.channelKind,
      recipient,
      status: delivery.status,
      attempts: delivery.attempts,
      maxAttempts: delivery.maxAttempts,
      lastError: deliveryErrorView(delivery.lastError),
      lastStatus: replyClass(delivery.lastStatus),
      createdAt: iso(delivery.createdAt),
      updatedAt: iso(delivery.updatedAt),
      nextAttemptAt: open ? iso(delivery.nextAttemptAt) : null,
      finishedAt: isoOrNull(delivery.finishedAt),
    };
  }

  async function deliveries(c: Context, query: Pick<SpendAlertDeliveryQuery, 'alertId' | 'channelId'>): Promise<Response> {
    const search = new URL(c.req.url).searchParams;
    const cursor = search.get('cursor') ?? undefined;
    if (cursor !== undefined) {
      try {
        decodeSpendAlertCursor(cursor);
      } catch {
        throw new AccessApiError('invalid_cursor', 'cursor is not one this list issued', { param: 'cursor' });
      }
    }
    const limit = pageLimit(search.get('limit'));
    let page;
    try {
      page = await store.listDeliveries({ ...query, ...(cursor === undefined ? {} : { cursor }), limit });
    } catch (error) {
      throw alertStoreError(error, warn);
    }
    const model = service.model();
    const addresses = new Map<string, ReadonlyMap<string, string>>();
    return send(c, {
      object: 'list',
      data: page.deliveries.map((delivery) => deliveryView(delivery, model, addresses)),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    });
  }

  // Static paths first, so a later parameter route never shadows one.
  app.get('/alert-settings', (c) => {
    const smtp = config.smtp;
    const view: AlertSettingsView = {
      object: 'alert_settings',
      email: smtp === null
        ? { configured: false }
        : { configured: true, server: `${smtp.host.includes(':') ? `[${smtp.host}]` : smtp.host}:${smtp.port}`, tls: smtp.tls, from: smtp.from },
      publicUrl: publicOrigin !== null,
      evaluation: { enabled: config.evaluateIntervalMs > 0, intervalMs: config.evaluateIntervalMs },
      delivery: { enabled: config.deliveryIntervalMs > 0, intervalMs: config.deliveryIntervalMs },
      limits: { channels: MAX_ALERT_CHANNELS, people: MAX_ALERT_CHANNEL_PEOPLE, addresses: MAX_ALERT_CHANNEL_ADDRESSES, workspaces: MAX_ALERT_FILTER_WORKSPACES },
      slack: slackSettingsView(options.publicUrl, service.model(), clock()),
    };
    return send(c, view);
  });

  app.get('/alert-channels', (c) => {
    const model = service.model();
    return send(c, { object: 'list', data: model.limitsRecords.alertChannels.map((channel) => writer.view(channel, model)) });
  });

  app.post('/alert-channels', async (c) => {
    const principal = gateDecision(c).principal;
    const body = await jsonBody(c);
    onlyFields(body, ['kind', 'name', 'enabled', 'filter', 'people', 'addresses', 'url']);
    const kind = body['kind'];
    if (kind !== 'email' && kind !== 'slack') throw invalid('kind', 'kind is email or slack');
    const misplaced = (kind === 'email' ? ['url'] : ['people', 'addresses']).find((field) => body[field] !== undefined);
    if (misplaced !== undefined) throw invalid(misplaced, `${misplaced} is not a field of ${kind === 'email' ? 'an email' : 'a Slack'} channel`);
    // Deliveries are sent by replicas with a mail server of their own; one
    // created where there is none would wait for a server nobody has set.
    if (kind === 'email' && config.smtp === null) {
      throw new AccessApiError('email_not_configured', 'this gateway has no SMTP server (TOKEDEX_SMTP_*), so it cannot send email alerts');
    }
    const name = parseName(body['name']);
    const enabled = body['enabled'] === undefined ? true : parseEnabled(body['enabled']);
    const filter = parseFilter(body['filter'], DEFAULT_FILTER);

    if (kind === 'email') {
      const channelId = newEntityId('ach', clock());
      const destinationSetBy = actorRef(principal);
      const people = body['people'] === undefined ? [] : parsePeople(body['people']);
      const addresses = body['addresses'] === undefined ? [] : parseAddresses(body['addresses']);
      if (people.length + addresses.length === 0) throw invalid('people', 'an email channel names at least one person or address');
      await service.mutate(principal, {
        ...alertChannelAudit('create', channelId, ['alertChannelName', 'alertChannelEnabled', 'alertFilter', 'alertRecipients']),
        plan: (tx) => {
          assertFilterWorkspaces(tx, filter);
          assertPeople(tx, people);
          assertAddressesExternal(tx, addresses);
          tx.alertChannels.create({ channelId, kind, name, enabled, filter, destinationSetBy, people, addresses }, null);
        },
      }, mutateOptions());
      return send(c, writer.view(existing(channelId)), 201);
    }

    const url = parseSlackWebhookUrl(body['url']);
    return send(c, writer.view(await writer.createSlack(principal, { name, enabled, filter, url, slack: null })), 201);
  });

  app.get('/alert-channels/:channelId', (c) => send(c, writer.view(existing(c.req.param('channelId')))));

  app.patch('/alert-channels/:channelId', async (c) => {
    const principal = gateDecision(c).principal;
    const before = existing(c.req.param('channelId'));
    const channelId = before.channelId;
    const body = await jsonBody(c);
    onlyFields(body, ['name', 'enabled', 'filter', 'people', 'addresses', 'url']);
    const misplaced = (before.kind === 'email' ? ['url'] : ['people', 'addresses']).find((field) => body[field] !== undefined);
    if (misplaced !== undefined) throw invalid(misplaced, `${misplaced} is not a field of ${before.kind === 'email' ? 'an email' : 'a Slack'} channel`);
    const name = body['name'] === undefined ? undefined : parseName(body['name']);
    const enabled = body['enabled'] === undefined ? undefined : parseEnabled(body['enabled']);
    const filterPatch = body['filter'];
    // Refused before anything is journaled; laid over the channel the plan reads.
    if (filterPatch !== undefined) parseFilter(filterPatch, before.filter);
    /** The fields this request names, laid over the channel as the plan finds it. */
    const common = (current: AlertChannel) => ({
      name: name ?? current.name,
      enabled: enabled ?? current.enabled,
      filter: filterPatch === undefined ? current.filter : parseFilter(filterPatch, current.filter),
    });
    const commonChanges = (current: AlertChannel): string[] => changedCommonFields(current, common(current));
    /**
     * What changed is judged against the channel the plan reads, which may
     * be newer than this replica's view when the request came in, and the
     * event names those fields; an edit that changes nothing there writes and
     * journals nothing, as a budget's does.
     */
    const changesOn = <C extends AlertChannel>(kind: C['kind'], changes: (current: C) => string[]) => (model: AccessModel): readonly string[] => {
      const current = channelOf(channelId, model);
      return current?.kind === kind ? changes(current as C) : [];
    };
    const options = { ...mutateOptions(), skipIfUnchanged: true };

    if (before.kind === 'email') {
      const destinationSetBy = actorRef(principal);
      const people = body['people'] === undefined ? undefined : parsePeople(body['people']);
      const addresses = body['addresses'] === undefined ? undefined : parseAddresses(body['addresses']);
      const changes = (current: EmailAlertChannel): string[] => [
        ...commonChanges(current),
        ...((people !== undefined && !sameJson(people, current.people)) || (addresses !== undefined && !sameJson(addresses, current.addresses)) ? ['alertRecipients'] : []),
      ];
      await service.mutate(principal, {
        ...alertChannelAudit('update', channelId, changesOn('email', changes)),
        plan: (tx) => {
          const current = tx.alertChannels.get(channelId);
          if (current === undefined || current.kind !== 'email') throw new AccessApiError('not_found', 'not found');
          if (changes(current).length === 0) return;
          const next = { ...draftOf(current), ...common(current), people: people ?? current.people, addresses: addresses ?? current.addresses };
          if (next.people.length + next.addresses.length === 0) throw invalid('people', 'an email channel names at least one person or address');
          if (filterPatch !== undefined) assertFilterWorkspaces(tx, next.filter);
          if (people !== undefined) assertPeople(tx, people);
          if (addresses !== undefined) assertAddressesExternal(tx, addresses);
          const recipientsChanged = !sameJson(next.people, current.people) || !sameJson(next.addresses, current.addresses);
          tx.alertChannels.update({ ...next, destinationSetBy: recipientsChanged ? destinationSetBy : current.destinationSetBy });
        },
      }, options);
      return send(c, writer.view(existing(channelId)));
    }

    const url = body['url'] === undefined ? undefined : parseSlackWebhookUrl(body['url']);
    // A URL given is replaced even when it is the same: it is sealed, so there is nothing to compare it with.
    if (url !== undefined) {
      return send(c, writer.view(await writer.replaceSlackDestination(principal, { channelId, expectVersion: before.destinationVersion, url, slack: null, common })));
    }
    await service.mutate(principal, {
      ...alertChannelAudit('update', channelId, changesOn('slack', commonChanges)),
      plan: (tx) => {
        const current = tx.alertChannels.get(channelId);
        if (current === undefined || current.kind !== 'slack') throw new AccessApiError('not_found', 'not found');
        if (commonChanges(current).length === 0) return;
        const next: Omit<SlackAlertChannel, 'createdAt' | 'updatedAt'> = { ...draftOf(current), ...common(current) };
        if (filterPatch !== undefined) assertFilterWorkspaces(tx, next.filter);
        tx.alertChannels.update(next);
      },
    }, options);
    return send(c, writer.view(existing(channelId)));
  });

  app.delete('/alert-channels/:channelId', async (c) => {
    const principal = gateDecision(c).principal;
    const channelId = c.req.param('channelId');
    const model = service.model();
    // A channel this build cannot read can still be removed.
    if (!isEntityId('ach', channelId) || !model.entities.has(entityRecordId({ namespace: LIMITS_NAMESPACE, kind: ALERT_CHANNEL_KIND, id: channelId }))) {
      throw new AccessApiError('not_found', 'not found');
    }
    const changedFields = channelOf(channelId, model)?.kind === 'email' ? ['alertRecipients'] : ['alertDestination'];
    await service.mutate(principal, {
      ...alertChannelAudit('delete', channelId, changedFields),
      // Read so the sealed record is purged in the same commit.
      prefetch: [alertChannelSecretRef(channelId)],
      plan: (tx) => tx.alertChannels.remove(channelId),
    }, mutateOptions());
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  });

  async function testSlack(channel: SlackAlertChannel, secrets: AlertChannelSecrets, signal: AbortSignal): Promise<readonly AlertTestResultView[]> {
    let url: string;
    try {
      url = await openSlackUrl(keyWrapper, channel, secrets);
    } catch (error) {
      // Sealed for another version than the channel this replica read: its URL was replaced meanwhile.
      if (error instanceof EnvelopeAadMismatchError) throw new AccessApiError('write_conflict', 'the channel changed while its test was being sent; re-read it and retry');
      warn(`[tokedex] spend alerts: channel ${channel.channelId}'s URL could not be opened, so its test was not sent (${keyFaultName(error)})`);
      throw Object.assign(new AccessApiError('secret_storage_unavailable', 'the key that opens this channel\'s secrets is unavailable, so nothing was sent'), { cause: error });
    }
    const result = await options.slack.send({ url, message: testSlackMessage({ channelName: channel.name, gatewayOrigin: publicOrigin }), signal });
    if (result.kind !== 'sent') {
      warn(`[tokedex] spend alerts: a test send to channel ${channel.channelId} failed: ${result.error}${result.status === null ? '' : ` ${result.status}`}`);
    }
    return [testResultView({ kind: 'endpoint' }, result)];
  }

  async function testEmail(channel: EmailAlertChannel, sender: EmailSender, signal: AbortSignal, model: AccessModel): Promise<readonly AlertTestResultView[]> {
    const content = testEmailContent({ channelName: channel.name, gatewayOrigin: publicOrigin });
    // A person is sent the test at the address their record holds, held to the pattern a listed address is.
    const recipients = [
      ...channel.people.map((id) => {
        const user = model.identity.users.get(id);
        const recipient = { kind: 'user' as const, id, displayName: user?.displayName ?? null };
        if (user === undefined || user.status !== 'active') return { recipient, skipped: 'recipient_inactive' as const };
        const address = emailAddressOf(user);
        return address !== null ? { recipient, address } : { recipient, skipped: 'recipient_invalid' as const };
      }),
      ...channel.addresses.map((address) => ({ recipient: { kind: 'address' as const, address }, address })),
    ];
    const failures = new Map<string, number>();
    const results = await Promise.all(recipients.map(async (target): Promise<AlertTestResultView> => {
      if (!('address' in target)) return { recipient: target.recipient, outcome: 'skipped', error: target.skipped, status: null };
      const result = await sender.send({ id: newTestSendId(clock()), to: target.address, subject: content.subject, text: content.text, signal });
      if (result.kind !== 'sent') {
        // The log has the exact code and reply; the reply, the coarse one.
        const code = `${result.error}${result.status === null ? '' : ` ${result.status}`}`;
        failures.set(code, (failures.get(code) ?? 0) + 1);
      }
      return testResultView(target.recipient, result);
    }));
    if (failures.size > 0) {
      const codes = [...failures].map(([code, count]) => `${code} (${count})`).join(', ');
      warn(`[tokedex] spend alerts: a test email through channel ${channel.channelId} was not sent to every recipient: ${codes}`);
    }
    return results;
  }

  app.post('/alert-channels/:channelId/test', async (c) => {
    const principal = gateDecision(c).principal;
    const before = existing(c.req.param('channelId'));
    const channelId = before.channelId;
    const email = options.email;
    if (before.kind === 'email' && email === null) {
      throw new AccessApiError('email_not_configured', 'this replica has no SMTP server (TOKEDEX_SMTP_*), so it cannot send email');
    }
    // Claim in the shared store before journaling. An edit starts a new
    // cooldown because the previous result no longer describes this channel.
    const now = clock();
    const allowance = `${channelId}@${before.updatedAt}`;
    const ephemeral = service.store.ephemeral;
    const claim = await ephemeral.putIfAbsent({
      namespace: LIMITS_NAMESPACE, kind: TEST_SEND_KIND, id: allowance, parentId: null,
      body: {}, expiresAt: iso(now + TEST_SEND_INTERVAL_MS),
    });
    if (claim === undefined) {
      const readAt = clock();
      const current = await ephemeral.get(LIMITS_NAMESPACE, TEST_SEND_KIND, allowance, iso(readAt));
      const wait = current === undefined ? 1 : Math.max(1, Math.ceil((Date.parse(current.expiresAt) - readAt) / 1_000));
      c.header('Retry-After', String(wait));
      throw new AccessApiError('test_send_throttled', `this channel was sent a test moments ago; try again in ${wait} s`, { extra: { retryAfterSeconds: wait } });
    }
    let target: { readonly channel: AlertChannel; readonly secrets: AlertChannelSecrets | null };
    try {
      // The audit event is written before anything leaves. Read the channel
      // and sealed record this claim covers after refreshing the snapshot.
      target = await service.mutate(principal, {
        action: 'alert_channel.test',
        resource: { type: 'alert_channel', id: channelId },
        scope: { workspaceId: null },
        ...(before.kind === 'slack' ? { prefetch: [alertChannelSecretRef(channelId)] } : {}),
        plan: (tx) => {
          const channel = tx.alertChannels.get(channelId);
          if (channel === undefined) throw new AccessApiError('not_found', 'not found');
          if (channel.updatedAt !== before.updatedAt) throw new AccessApiError('write_conflict', 'the channel changed before its test was sent; re-read it and retry');
          return { channel, secrets: channel.kind === 'slack' ? sealedRecord(tx, channelId) : null };
        },
      }, mutateOptions());
    } catch (error) {
      await ephemeral.compareAndSet(LIMITS_NAMESPACE, TEST_SEND_KIND, allowance, claim.version, null, claim.expiresAt).catch(() => {
        warn('[tokedex] spend alerts: a failed test-send claim could not be released; it will expire');
      });
      throw error;
    }
    const signal = AbortSignal.any([AbortSignal.timeout(testSendCapMs), options.shutdown]);
    const { channel, secrets } = target;
    // The channel as the test goes through it, its people's addresses and
    // status read from the same model their test is addressed from, so the
    // dashboard shows the result only while it still lists the channel so.
    const model = service.model();
    const sentThrough = writer.view(channel, model);
    const results = channel.kind === 'slack'
      ? await testSlack(channel, secrets!, signal)
      : await testEmail(channel, email!, signal, model);
    const view: AlertChannelTestView = { object: 'alert_channel_test', channelId, channel: sentThrough, results };
    return send(c, view);
  });

  app.get('/alert-channels/:channelId/deliveries', (c) => {
    const channelId = c.req.param('channelId');
    // A removed channel's deliveries stay listed until they are pruned.
    if (!isEntityId('ach', channelId)) throw new AccessApiError('not_found', 'not found');
    return deliveries(c, { channelId });
  });

  app.get('/alerts/:alertId/deliveries', (c) => {
    const alertId = c.req.param('alertId');
    if (!isEntityId('alr', alertId)) throw new AccessApiError('not_found', 'not found');
    return deliveries(c, { alertId });
  });
}
