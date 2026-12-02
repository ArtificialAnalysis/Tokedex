// Delivering spend alerts: the deliveries an alert was raised with, sent
// through the channel each names, at least once.
//
// Every replica that delivers claims due rows from the alert store, only as
// many as it has free slots for (four sends at once), and never more than two
// of one channel at a time: the store is told what this replica still sends
// of each, so a slow channel cannot take every slot. A claim is a lease on
// the store's clock with a fencing token: a replica that dies mid-send leaves
// its rows to be claimed again once the lease runs out, under the same
// delivery id, which is the email's Message-ID, so a mail server that
// deduplicates sees one message. Slack keeps no such id, so a Slack message
// whose send was cut off mid-way may be posted twice. A send starts only
// while the lease has room for it to finish, counted from before the claim
// was asked for (the store's lease runs from no earlier, so a slow claim
// spends it too); otherwise the row is handed back unspent. Every send
// happens outside any store transaction.
//
// Before it sends, a delivery is judged again as things are now: the channel
// read fresh from the access store (not this replica's model, which may lag),
// with a Slack channel's sealed URL. A channel deleted or disabled since
// cancels it, a filter that no longer admits the alert skips it, and a person
// or address the channel no longer lists cancels theirs. An email recipient is
// sent one copy however many channels list them, so theirs goes instead
// through another email channel that still takes the alert and lists them,
// the one with the lowest threshold floor, and ends only when none does; as
// at fan-out, a channel created after the alert was raised sends nothing
// about it. A
// person no longer active, or who may no longer see the alert, is skipped; an
// address a person on the gateway now holds, by a verified address, is that
// person, judged as one, and one a person removed from the gateway held is
// skipped. People are judged on this replica's model, so while it is staler
// than twice the propagation bound an email waits rather than reach someone
// who lost access elsewhere.
//
// A fault of this replica's own (a key that cannot open a Slack channel's
// URL, a mail server that refuses its credentials, a mail library that will
// not load, a shutdown) hands the row back without spending an attempt, for
// another replica or a later try; the give-up age still ends it. A reply
// worth another attempt is retried with backoff: 30 s, tripling, at most two
// hours, ±20 %, never sooner than the receiver's `Retry-After` (up to two
// hours). The store gives up a row after ten attempts or a day.
//
// Logs name a channel by its id alone: never a URL, an address, a header, a
// reply or an error's message. A channel that starts failing is warned about
// once, until a send through it succeeds. Give-ups are counted, those of a
// send and those the store's sweep reports for this replica's claims alike
// (best-effort: a claim that fails after its sweep loses that count, never
// the rows), and logged at most once per channel an hour; a count still
// waiting is logged on a later poll once its hour is up, whether or not
// anything else gives up.

import type { KeyWrapper } from '@tokedex/credential-envelope';
import {
  parseSpendAlertRecipient,
  type ClaimedSpendAlertDelivery,
  type SpendAlertChannelKind,
  type SpendAlertDeliveryError,
  type SpendAlertDeliveryOutcome,
  type SpendAlertStore,
} from '@tokedex/ports';
import { describeError, type UserRecord } from '../contract/index.js';
import type { AccessService } from '../service.js';
import type { AccessModel } from '../snapshot-builder.js';
import { alertAddressRecipient, parseAlertChannelSecrets, type AlertChannelSecrets } from '../../limits/alert-channels.js';
import { MAX_ALERT_CHANNELS } from '../../limits/alert-channels.js';
import { ALERT_CHANNEL_KIND, ALERT_CHANNEL_SECRET_KIND, LIMITS_NAMESPACE, parseAlertChannelBody, type AlertChannel, type EmailAlertChannel, type SlackAlertChannel } from '../../limits/entities.js';
import { openSlackUrl } from './channel-secrets.js';
import type { EmailSender } from './email.js';
import { addressHolders, channelAdmits, emailAddressOf } from './fan-out.js';
import { absoluteLink, alertLinks } from './links.js';
import { alertEmailContent, alertSlackMessage } from './payload.js';
import type { SlackSender } from './slack.js';
import type { TransportResult } from './transport.js';
import { ORG_READER, alertVisible, readerOfUser, type AlertReader } from './visibility.js';

/** Sends one replica runs at once. */
export const DELIVERY_CONCURRENCY = 4;
export const DEFAULT_LEASE_MS = 120_000;
/** A send starts only while its lease has at least its own time limit and this much more left. */
export const DEFAULT_LEASE_MARGIN_MS = 10_000;
/** A delivery this old is given up, sent or not. */
export const GIVE_UP_AFTER_MS = 86_400_000;
/** Sends of one channel one replica runs at once. */
const PER_CHANNEL_SENDS = 2;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 2 * 60 * 60_000;
/** How long a row handed back for a fault of this replica's waits before anyone tries it again. */
const STORE_FAULT_DELAY_MS = 30_000;
const LOCAL_FAULT_DELAY_MS = 60_000;
const SECRET_FAULT_DELAY_MS = 5 * 60_000;
const GIVE_UP_LOG_EVERY_MS = 60 * 60_000;
/** How long `close` waits for a claim and the sends in flight to end, inside the plane's five seconds. */
const CLOSE_WAIT_MS = 4_000;
/** Claim rounds one `deliverNow` runs at most. */
const MAX_ROUNDS = 50;

/**
 * When a delivery is tried again after its `attempts`-th try: 30 s, tripling,
 * at most two hours, spread ±20 % so a burst does not retry in step; never
 * sooner than a receiver's `Retry-After`, up to two hours of it.
 */
export function backoffMs(attempts: number, random: () => number, retryAfterMs?: number): number {
  const base = Math.min(BACKOFF_BASE_MS * 3 ** Math.max(0, attempts - 1), BACKOFF_MAX_MS);
  const spread = Math.round(base * (0.8 + 0.4 * random()));
  return retryAfterMs === undefined ? spread : Math.max(spread, Math.min(retryAfterMs, BACKOFF_MAX_MS));
}

export interface SpendAlertDispatcherOptions {
  readonly service: AccessService;
  readonly store: SpendAlertStore;
  readonly keyWrapper: () => KeyWrapper;
  readonly slack: SlackSender;
  /** Null on a replica without a mail server: it claims no email. */
  readonly email: EmailSender | null;
  /** This replica, on the rows it holds. */
  readonly owner: string;
  /** `TOKEDEX_PUBLIC_URL`'s origin, for absolute links; null when unset. */
  readonly publicOrigin: string | null;
  /** How far behind the store this replica's model may be: one poll, and 0 with one writer. */
  readonly propagationBoundMs: number;
  /** The longest one send may take, by kind: a lease must have room for it. */
  readonly sendCapMs: Readonly<Record<SpendAlertChannelKind, number>>;
  readonly leaseMs?: number;
  readonly leaseMarginMs?: number;
  readonly giveUpAfterMs?: number;
  /** Test seam: the backoff's spread. */
  readonly random?: () => number;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

export interface SpendAlertDispatcher {
  /** Claims as many due rows as there are free slots and starts sending them; returns at once. */
  kick(): void;
  /** Claims and sends until nothing is due; resolves with how many rows it completed. For tests, and for nothing else. */
  deliverNow(): Promise<number>;
  /** Stops claiming, ends the sends in flight (handing their rows back, and those of a claim already asked for) and waits up to four seconds for them. */
  close(): Promise<void>;
}

type Prepared =
  | { readonly outcome: SpendAlertDeliveryOutcome }
  | { readonly send: (signal: AbortSignal) => Promise<TransportResult> };

function readableSecrets(body: unknown): AlertChannelSecrets | undefined {
  try {
    return parseAlertChannelSecrets(body);
  } catch {
    return undefined;
  }
}

/** Whether an email channel lists a delivery's recipient, in the form it was stored in. */
function listsRecipient(channel: EmailAlertChannel, recipient: string): boolean {
  const parsed = parseSpendAlertRecipient(recipient);
  if (parsed?.kind === 'user') return (channel.people as readonly string[]).includes(parsed.userId);
  return parsed?.kind === 'address' && channel.addresses.some((listed) => alertAddressRecipient(listed) === recipient);
}

/** Why a channel, as it is now, no longer sends a delivery; undefined when it does. */
function stoppedOn(channel: AlertChannel | undefined, row: ClaimedSpendAlertDelivery): { readonly outcome: SpendAlertDeliveryOutcome } | undefined {
  const { delivery, alert } = row;
  if (channel === undefined || channel.kind !== delivery.channelKind) return ended('cancelled', 'channel_deleted');
  if (!channel.enabled) return ended('cancelled', 'channel_disabled');
  if (alert.threshold < channel.filter.minThreshold || !channelAdmits(channel.filter, alert)) return ended('skipped', 'filter_changed');
  if (channel.kind === 'email' && !listsRecipient(channel, delivery.recipient)) return ended('cancelled', 'recipient_removed');
  return undefined;
}

function release(delayMs: number): { readonly outcome: SpendAlertDeliveryOutcome } {
  return { outcome: { kind: 'release', delayMs } };
}

function ended(kind: 'failed' | 'skipped' | 'cancelled', error: SpendAlertDeliveryError): { readonly outcome: SpendAlertDeliveryOutcome } {
  return { outcome: { kind, error } };
}

/** What a log may say of an unexpected fault: its kind, never its message. */
function faultName(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${error.name} ${code}` : error.name;
}

export function createSpendAlertDispatcher(options: SpendAlertDispatcherOptions): SpendAlertDispatcher {
  const { service, store, warn } = options;
  const clock = options.now;
  const random = options.random ?? Math.random;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const leaseMarginMs = options.leaseMarginMs ?? DEFAULT_LEASE_MARGIN_MS;
  const giveUpAfterMs = options.giveUpAfterMs ?? GIVE_UP_AFTER_MS;
  const kinds: readonly SpendAlertChannelKind[] = options.email === null ? ['slack'] : ['email', 'slack'];
  const shutdown = new AbortController();
  const inFlight = new Set<Promise<unknown>>();
  /** Conditions warned about once, until they clear. */
  const raised = new Set<string>();
  /** Channels whose sends are failing, warned about once until one succeeds. */
  const failing = new Set<string>();
  /** Rows of each channel this replica is sending now. */
  const sending = new Map<string, number>();
  /** Per channel: give-ups not yet logged, the last one's reason, and when the last line was. */
  const givenUp = new Map<string, { pending: number; last: string; loggedAt: number }>();
  /** Who holds each address, per model: a model is immutable, so it is worked out once for it. */
  const holders = new WeakMap<AccessModel, ReadonlyMap<string, UserRecord>>();
  /** Claim rounds are running: cleared in the step that ends the last one, so a kick a moment later starts a round of its own. */
  let claiming = false;
  /** The latest claim rounds, which `close` waits for: the rows a claim returns after it began are handed back too. */
  let filling: Promise<void> | undefined;
  let again = false;
  /** The last claim filled every free slot, so more may be due. */
  let backlog = false;
  let closed = false;
  let closing: Promise<void> | undefined;

  function warnOnce(key: string, message: string): void {
    if (raised.has(key)) return;
    raised.add(key);
    warn(message);
  }

  function cleared(key: string, message?: string): void {
    if (raised.delete(key) && message !== undefined) warn(message);
  }

  /** Due rows, as many as `limit`; what the store gave up on the way is counted. */
  async function claim(limit: number): Promise<readonly ClaimedSpendAlertDelivery[]> {
    const { claimed, gaveUp } = await store.claimDeliveries({
      owner: options.owner, kinds, limit, perChannelLimit: PER_CHANNEL_SENDS, heldPerChannel: Object.fromEntries(sending), leaseMs, giveUpAfterMs,
    });
    for (const entry of gaveUp) tallyGiveUps(entry.channelId, entry.count, entry.error);
    return claimed;
  }

  /** Counts give-ups through a channel, and logs them unless its last line is under an hour old. */
  function tallyGiveUps(channelId: string, count: number, code: string): void {
    const tally = givenUp.get(channelId) ?? { pending: 0, last: code, loggedAt: Number.NEGATIVE_INFINITY };
    tally.pending += count;
    tally.last = code;
    givenUp.set(channelId, tally);
    flushGiveUps();
  }

  /** Logs each channel's waiting count whose hour is up, and forgets a channel quiet for an hour. */
  function flushGiveUps(): void {
    const now = clock();
    for (const [channelId, tally] of givenUp) {
      if (now - tally.loggedAt < GIVE_UP_LOG_EVERY_MS) continue;
      if (tally.pending === 0) {
        givenUp.delete(channelId);
        continue;
      }
      warn(`[tokedex] spend alerts: gave up on ${tally.pending} deliver${tally.pending === 1 ? 'y' : 'ies'} through channel ${channelId} (last: ${tally.last})`);
      tally.pending = 0;
      tally.loggedAt = now;
    }
  }

  function claimFailed(error: unknown): void {
    warnOnce('claim', `[tokedex] spend alerts: due deliveries could not be claimed from the alert store; trying again: ${describeError(error)}`);
  }

  /** The channel as the access store has it now: undefined when it is gone, null when this build cannot read it. */
  async function currentChannel(channelId: string): Promise<AlertChannel | null | undefined> {
    const entity = await service.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_KIND, channelId);
    if (entity === undefined || entity.deletedAt !== null) return undefined;
    try {
      return parseAlertChannelBody(entity.id, entity.body);
    } catch {
      return null;
    }
  }

  /**
   * Another email channel, as the access store has it now and made before
   * the alert, that sends this delivery: the one with the lowest threshold
   * floor. `unreadable` when none does but one this build cannot read might.
   */
  async function otherEmailChannel(row: ClaimedSpendAlertDelivery): Promise<EmailAlertChannel | 'unreadable' | undefined> {
    let taking: EmailAlertChannel | undefined;
    let unreadable = false;
    for (const entity of await service.store.listEntities(LIMITS_NAMESPACE, ALERT_CHANNEL_KIND, { limit: MAX_ALERT_CHANNELS })) {
      if (entity.id === row.delivery.channelId) continue;
      let channel: AlertChannel;
      try {
        channel = parseAlertChannelBody(entity.id, entity.body);
      } catch {
        if ((entity.body as { readonly kind?: unknown }).kind !== 'slack') unreadable = true;
        continue;
      }
      if (channel.kind !== 'email' || channel.createdAt > row.alert.createdAt || stoppedOn(channel, row) !== undefined) continue;
      if (taking === undefined || channel.filter.minThreshold < taking.filter.minThreshold) taking = channel;
    }
    return taking ?? (unreadable ? 'unreadable' : undefined);
  }

  /** The access store could not be read: the row waits, its attempt unspent. */
  function storeFault(error: unknown): { readonly outcome: SpendAlertDeliveryOutcome } {
    warnOnce('access', `[tokedex] spend alerts: the access store could not be read, so deliveries wait: ${faultName(error)}`);
    return release(STORE_FAULT_DELAY_MS);
  }

  /** Whether this replica's model may be too far behind to judge who may see what. */
  function modelBehind(now: number): boolean {
    const bound = options.propagationBoundMs;
    return bound > 0 && now - service.syncedAt() > 2 * bound;
  }

  /**
   * What a sealed record that is missing or does not open means when the
   * channel changed after it was read: deleted (its record went with it), or
   * its URL replaced (the record now holds the next version). Undefined when
   * the channel is as it was, so the fault is the record's or this replica's.
   */
  async function changedSince(channel: SlackAlertChannel): Promise<Prepared | undefined> {
    let now;
    try {
      now = await currentChannel(channel.channelId);
    } catch (error) {
      return storeFault(error);
    }
    if (now === undefined) return ended('cancelled', 'channel_deleted');
    // Read afresh on the next try, at the version the record holds.
    if (now === null || now.kind !== 'slack' || now.destinationVersion !== channel.destinationVersion) return release(STORE_FAULT_DELAY_MS);
    return undefined;
  }

  async function prepareSlack(row: ClaimedSpendAlertDelivery, channel: SlackAlertChannel): Promise<Prepared> {
    const { delivery, alert } = row;
    if (delivery.recipientKind !== 'endpoint') return ended('cancelled', 'recipient_removed');
    let entity;
    try {
      entity = await service.store.getEntity(LIMITS_NAMESPACE, ALERT_CHANNEL_SECRET_KIND, channel.channelId);
    } catch (error) {
      return storeFault(error);
    }
    const sealed = entity === undefined || entity.deletedAt !== null ? undefined : readableSecrets(entity.body);
    // Written in the commit that wrote the channel: a channel still as it was without it is damaged, on every replica.
    if (sealed === undefined) return (await changedSince(channel)) ?? ended('failed', 'secret_unavailable');
    let url: string;
    try {
      url = await openSlackUrl(options.keyWrapper, channel, sealed);
    } catch (error) {
      const changed = await changedSince(channel);
      if (changed !== undefined) return changed;
      // Another replica's key may open it.
      warnOnce(`secrets:${channel.channelId}`, `[tokedex] spend alerts: channel ${channel.channelId}'s URL could not be opened on this replica, so its deliveries are left for a replica that can: ${faultName(error)}`);
      return release(SECRET_FAULT_DELAY_MS);
    }
    cleared(`secrets:${channel.channelId}`);
    // A Slack channel is read by whoever is in it, like an address outside the gateway.
    const message = alertSlackMessage({ alert, channelName: channel.name, link: absoluteLink(options.publicOrigin, alertLinks(alert, ORG_READER).spend), gatewayOrigin: options.publicOrigin });
    return { send: (signal) => options.slack.send({ url, message, signal }) };
  }

  async function prepareEmail(row: ClaimedSpendAlertDelivery, channel: EmailAlertChannel): Promise<Prepared> {
    const { delivery, alert } = row;
    const sender = options.email;
    if (sender === null) return release(LOCAL_FAULT_DELAY_MS);
    const now = clock();
    if (modelBehind(now)) {
      warnOnce('behind', '[tokedex] spend alerts: this replica\'s access model is behind the store, so its emails wait until it catches up');
      return release(STORE_FAULT_DELAY_MS);
    }
    cleared('behind');
    const model = service.model();
    const recipient = parseSpendAlertRecipient(delivery.recipient);
    let person: UserRecord | undefined;
    let address: string | null;
    if (recipient?.kind === 'user') {
      if (!(channel.people as readonly string[]).includes(recipient.userId)) return ended('cancelled', 'recipient_removed');
      person = model.identity.users.get(recipient.userId);
      if (person === undefined || person.status !== 'active') return ended('skipped', 'recipient_inactive');
      address = emailAddressOf(person);
      if (address === null) return ended('skipped', 'recipient_invalid');
    } else if (recipient?.kind === 'address') {
      address = channel.addresses.find((listed) => alertAddressRecipient(listed) === delivery.recipient) ?? null;
      if (address === null) return ended('cancelled', 'recipient_removed');
      // An address a person on this gateway now holds is that person.
      let held = holders.get(model);
      if (held === undefined) {
        held = addressHolders(model.identity.users.values());
        holders.set(model, held);
      }
      person = held.get(address);
    } else {
      return ended('cancelled', 'recipient_removed');
    }
    let reader: AlertReader = ORG_READER;
    if (person !== undefined) {
      const theirs = readerOfUser(person, model, now);
      if (theirs === undefined) return ended('skipped', 'recipient_inactive');
      if (!alertVisible(theirs, alert, model, now)) return ended('skipped', 'not_visible');
      reader = theirs;
    }
    const links = alertLinks(alert, reader);
    const content = alertEmailContent({ alert, channelName: channel.name, link: absoluteLink(options.publicOrigin, links.spend ?? links.fallback), gatewayOrigin: options.publicOrigin });
    const to = address;
    return { send: (signal) => sender.send({ id: delivery.deliveryId, to, subject: content.subject, text: content.text, signal }) };
  }

  /** What became of the send, as the store records it; a fault of this replica's own spends no attempt. */
  function outcomeOf(result: TransportResult, row: ClaimedSpendAlertDelivery, channel: AlertChannel): SpendAlertDeliveryOutcome {
    const status = result.status === null ? {} : { status: result.status };
    switch (result.kind) {
      case 'sent':
        return { kind: 'sent', ...status };
      case 'failed':
        return { kind: 'failed', error: result.error, ...status };
      case 'retry':
        if (result.error === 'aborted') return { kind: 'release', delayMs: 0 };
        if (result.local === true) {
          warnOnce(`local:${channel.kind}`, `[tokedex] spend alerts: this replica could not send ${channel.kind} (${result.error}), so those deliveries are left for a replica that can`);
          return { kind: 'release', delayMs: LOCAL_FAULT_DELAY_MS };
        }
        if (result.error === 'smtp_auth') {
          warnOnce('smtp_auth', '[tokedex] spend alerts: the SMTP server refused this replica\'s credentials (TOKEDEX_SMTP_*), so its emails are left for a replica whose credentials it accepts');
          return { kind: 'release', delayMs: SECRET_FAULT_DELAY_MS };
        }
        return { kind: 'retry', error: result.error, ...status, delayMs: backoffMs(row.delivery.attempts, random, result.retryAfterMs) };
    }
  }

  function report(row: ClaimedSpendAlertDelivery, channel: AlertChannel, outcome: SpendAlertDeliveryOutcome): void {
    const channelId = channel.channelId;
    if (outcome.kind === 'sent') {
      if (failing.delete(channelId)) warn(`[tokedex] spend alerts: deliveries through channel ${channelId} are succeeding again`);
      cleared(`local:${channel.kind}`);
      if (channel.kind === 'email') cleared('smtp_auth', '[tokedex] spend alerts: the SMTP server accepts this replica\'s credentials again');
      return;
    }
    if (outcome.kind !== 'retry' && outcome.kind !== 'failed') return;
    const code = `${outcome.error}${outcome.status === undefined ? '' : ` ${outcome.status}`}`;
    if (!failing.has(channelId)) {
      failing.add(channelId);
      warn(`[tokedex] spend alerts: deliveries through channel ${channelId} are failing (${code}); ${outcome.kind === 'retry' ? 'retrying with backoff' : 'this one is not retried'}`);
    }
    // A retry on its last attempt is failed by the store.
    if (outcome.kind === 'retry' && row.delivery.attempts < row.delivery.maxAttempts) return;
    tallyGiveUps(channelId, 1, code);
  }

  /** The outcome, and the channel it was judged against when there was one to read. */
  async function attempt(row: ClaimedSpendAlertDelivery, claimedAt: number): Promise<{ readonly outcome: SpendAlertDeliveryOutcome; readonly channel?: AlertChannel }> {
    const { delivery, alert } = row;
    if (closed) return release(0);
    let channel: AlertChannel | null | undefined;
    try {
      channel = await currentChannel(delivery.channelId);
    } catch (error) {
      return storeFault(error);
    }
    cleared('access');
    if (channel === null) {
      // A later build's channel: one of its replicas can send it.
      warnOnce(`unreadable:${delivery.channelId}`, `[tokedex] spend alerts: channel ${delivery.channelId} cannot be read by this build, so its deliveries are left for one that can`);
      return release(LOCAL_FAULT_DELAY_MS);
    }
    const stopped = stoppedOn(channel, row);
    if (stopped !== undefined) {
      if (delivery.channelKind !== 'email') return stopped;
      // One copy per recipient: another channel that lists them sends it instead.
      let other;
      try {
        other = await otherEmailChannel(row);
      } catch (error) {
        return storeFault(error);
      }
      // A later build's channel might: one of its replicas decides.
      if (other === 'unreadable') return release(LOCAL_FAULT_DELAY_MS);
      if (other === undefined) return stopped;
      channel = other;
    }
    const taking = channel!;
    // A store it cannot read is answered inside; anything else thrown is a fault `deliver` reports as one.
    const prepared = taking.kind === 'slack' ? await prepareSlack(row, taking) : await prepareEmail(row, taking);
    if ('outcome' in prepared) return { outcome: prepared.outcome, channel: taking };
    // Only a send its lease outlasts: past it, another replica may be sending the same row.
    if (closed || leaseMs - (clock() - claimedAt) < options.sendCapMs[taking.kind] + leaseMarginMs) return release(0);
    return { outcome: outcomeOf(await prepared.send(shutdown.signal), row, taking), channel: taking };
  }

  /** Never rejects: whatever happens, the row is completed or left to its lease. */
  async function deliver(row: ClaimedSpendAlertDelivery, claimedAt: number): Promise<SpendAlertDeliveryOutcome> {
    let outcome: SpendAlertDeliveryOutcome;
    try {
      const attempted = await attempt(row, claimedAt);
      outcome = attempted.outcome;
      if (attempted.channel !== undefined) report(row, attempted.channel, outcome);
    } catch (error) {
      warnOnce(`fault:${row.delivery.channelId}`, `[tokedex] spend alerts: a delivery through channel ${row.delivery.channelId} met an unexpected fault (${faultName(error)}); it is handed back`);
      outcome = { kind: 'release', delayMs: LOCAL_FAULT_DELAY_MS };
    }
    try {
      await store.completeDelivery({ deliveryId: row.delivery.deliveryId, token: row.token }, outcome);
      cleared('complete');
    } catch (error) {
      warnOnce('complete', `[tokedex] spend alerts: a delivery's outcome could not be recorded; it is tried again once its lease runs out: ${faultName(error)}`);
    }
    return outcome;
  }

  function track(row: ClaimedSpendAlertDelivery, claimedAt: number): void {
    const { channelId } = row.delivery;
    const held = (sending.get(channelId) ?? 0) + 1;
    sending.set(channelId, held);
    const work: Promise<unknown> = deliver(row, claimedAt).then((outcome) => {
      inFlight.delete(work);
      const left = (sending.get(channelId) ?? 1) - 1;
      if (left > 0) sending.set(channelId, left);
      else sending.delete(channelId);
      // More may be due, or held back while the channel was at its cap; a
      // row handed back is not due, so it never spins.
      if ((backlog || held >= PER_CHANNEL_SENDS) && outcome.kind !== 'release') kick();
    });
    inFlight.add(work);
  }

  async function claimRounds(): Promise<void> {
    try {
      do {
        again = false;
        const free = DELIVERY_CONCURRENCY - inFlight.size;
        if (free <= 0) break;
        // Before the claim is asked for: its lease runs from no earlier.
        const claimedAt = clock();
        let claimed: readonly ClaimedSpendAlertDelivery[];
        try {
          claimed = await claim(free);
          cleared('claim', '[tokedex] spend alerts: due deliveries are being claimed again');
        } catch (error) {
          claimFailed(error);
          break;
        }
        backlog = claimed.length === free;
        // Once closed, too: `deliver` hands each back.
        for (const row of claimed) track(row, claimedAt);
      } while (again && !closed);
    } finally {
      claiming = false;
    }
  }

  function fill(): Promise<void> {
    if (closed) return Promise.resolve();
    if (claiming) {
      again = true;
      return Promise.resolve();
    }
    // Set before the rounds start: one that ends at once, with no slot free, clears it again.
    claiming = true;
    filling = claimRounds();
    return filling;
  }

  function kick(): void {
    flushGiveUps();
    fill().catch((error: unknown) => claimFailed(error));
  }

  return {
    kick,
    async deliverNow() {
      let completed = 0;
      for (let round = 0; round < MAX_ROUNDS && !closed; round += 1) {
        await Promise.allSettled([...inFlight]);
        const claimedAt = clock();
        let claimed: readonly ClaimedSpendAlertDelivery[];
        try {
          claimed = await claim(DELIVERY_CONCURRENCY);
        } catch (error) {
          claimFailed(error);
          break;
        }
        if (claimed.length === 0) break;
        const outcomes = await Promise.all(claimed.map((row) => deliver(row, claimedAt)));
        completed += claimed.length;
        // Rows handed back are due again later: nothing more to do now.
        if (outcomes.every((outcome) => outcome.kind === 'release')) break;
      }
      return completed;
    },
    close() {
      closing ??= (async () => {
        closed = true;
        shutdown.abort();
        let timer: NodeJS.Timeout | undefined;
        const lapse = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, CLOSE_WAIT_MS);
          timer.unref?.();
        });
        // A claim asked for before this began may yet return rows: they join the sends before those are waited for.
        const drained = Promise.allSettled([filling]).then(() => Promise.allSettled([...inFlight]));
        await Promise.race([drained, lapse]);
        clearTimeout(timer);
      })();
      return closing;
    },
  };
}
