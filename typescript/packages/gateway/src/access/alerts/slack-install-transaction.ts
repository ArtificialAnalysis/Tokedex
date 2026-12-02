// One Add to Slack round trip, from start to complete: a single-use
// ephemeral record of what it is for, held for as long as the code Slack
// sends back lives.
//
// Start makes two random values. The state goes to Slack and comes back on
// the browser's return; the completion key goes only to the tab that started,
// in start's reply, and that tab alone keeps it. The record sits under the
// state's digest and holds the key's digest, never either value, so neither
// the store nor anyone reading it can finish the round trip. It names who
// started it, the Slack app's connection and version, the exact Redirect URL
// Slack was sent, and what Slack's webhook is for: a new channel's draft, or
// the channel to reconnect at the version its URL had. Complete and cancel
// consume it with a compare-and-set to nothing, so it is used once.
//
// Nothing groups the records, so none has a parent: its expiry bounds it.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SLACK_INSTALL_TOKEN_PATTERN, SLACK_INSTALL_TTL_MS } from '@tokedex/gateway-dashboard/alert-slack-install-codes';
import type { AccessJson, EphemeralStore } from '@tokedex/ports';
import { isEntityId, isRecord, iso, type ActorRef, type EntityId } from '../contract/index.js';
import { ALERT_SLACK_CONNECTION_ID_PATTERN, isAlertChannelName, parseActorRef, parseAlertChannelFilter, type AlertChannelFilter } from '../../limits/entities.js';
import { DEFAULT_SLACK_TIMEOUTS } from './slack.js';

export const SLACK_INSTALL_NAMESPACE = 'alerts';
export const SLACK_INSTALL_KIND = 'slack_install';
/**
 * How much of the step-up window start needs left, so the sign-in still
 * holds when the person comes back from Slack; asked for before they go, an
 * SSO confirmation that navigates away loses nothing.
 */
export const SLACK_INSTALL_STEP_UP_MARGIN_MS = 5 * 60_000;
/**
 * How much of the step-up window the exchange and what follows it need left,
 * judged again once the Client Secret is open, just before Slack is asked:
 * the exchange's time limit, then sealing the URL and a commit's retries, so
 * a commit that judges the sign-in again does not refuse after Slack made the
 * webhook. Sealing goes through the key-encryption key, which on the `kms`
 * tier has no time limit of its own, so this is an allowance, not a bound: a
 * refusal past it still says the webhook is left in Slack.
 */
export const SLACK_INSTALL_EXCHANGE_MARGIN_MS = DEFAULT_SLACK_TIMEOUTS.totalMs + 30_000;
/**
 * How much of the step-up window complete needs left, judged before the
 * record is read, so a confirmation reruns it with the same code: the
 * exchange's margin, and reading the record and opening the Client Secret
 * before it.
 */
export const SLACK_INSTALL_COMPLETE_MARGIN_MS = SLACK_INSTALL_EXCHANGE_MARGIN_MS + 30_000;

/** What Slack's webhook is for: a new channel, or a Slack channel's URL replaced at the version start read. */
export type SlackInstallTarget =
  | { readonly kind: 'create'; readonly name: string | null; readonly enabled: boolean; readonly filter: AlertChannelFilter }
  | { readonly kind: 'reconnect'; readonly channelId: EntityId<'ach'>; readonly destinationVersion: number };

export interface SlackInstallTransaction {
  /** Who started it: only they may finish or cancel it. */
  readonly actor: ActorRef;
  /** SHA-256 of the completion key, base64url; the key is never stored. */
  readonly completionKeyHash: string;
  /** The Slack app it was started through: a change of either finds the app changed. */
  readonly app: { readonly connectionId: string; readonly version: number };
  /** The Redirect URL exactly as Slack was sent it, which the exchange must repeat. */
  readonly redirectUri: string;
  readonly target: SlackInstallTarget;
}

export interface SlackInstallStore {
  /** Records a round trip, making its state and completion key: the only place either is made. */
  begin(transaction: Omit<SlackInstallTransaction, 'completionKeyHash'>, now: number): Promise<{ readonly state: string; readonly completionKey: string }>;
  /** The live record a state names and its version; undefined when there is none, or it is not of the shape written. */
  read(state: string, now: number): Promise<{ readonly transaction: SlackInstallTransaction; readonly version: number } | undefined>;
  /** Whether a completion key is the one the round trip was started with, compared in constant time. */
  keyMatches(transaction: SlackInstallTransaction, completionKey: string): boolean;
  /** Uses the record up: exactly one caller holding its version gets true. */
  consume(state: string, version: number): Promise<boolean>;
}

const DIGEST = /^[A-Za-z0-9_-]{43}$/;

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function wholeNumber(value: unknown, min: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
}

function parseTarget(raw: unknown): SlackInstallTarget | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw['kind'] === 'reconnect') {
    const { channelId, destinationVersion } = raw;
    if (typeof channelId !== 'string' || !isEntityId('ach', channelId) || !wholeNumber(destinationVersion, 1)) return undefined;
    return { kind: 'reconnect', channelId, destinationVersion };
  }
  if (raw['kind'] !== 'create') return undefined;
  const { name, enabled } = raw;
  if ((name !== null && !isAlertChannelName(name)) || typeof enabled !== 'boolean') return undefined;
  return { kind: 'create', name, enabled, filter: parseAlertChannelFilter(raw['filter']) };
}

/** A stored round trip, checked for shape; undefined when it is not one this build wrote. */
export function parseSlackInstallTransaction(body: Readonly<Record<string, unknown>>): SlackInstallTransaction | undefined {
  try {
    const { completionKeyHash, app, redirectUri } = body;
    if (typeof completionKeyHash !== 'string' || !DIGEST.test(completionKeyHash) || typeof redirectUri !== 'string') return undefined;
    if (!isRecord(app)) return undefined;
    const { connectionId, version } = app;
    if (typeof connectionId !== 'string' || !ALERT_SLACK_CONNECTION_ID_PATTERN.test(connectionId) || !wholeNumber(version, 1)) return undefined;
    const target = parseTarget(body['target']);
    if (target === undefined) return undefined;
    return { actor: parseActorRef(body['actor'], 'actor'), completionKeyHash, app: { connectionId, version }, redirectUri, target };
  } catch {
    // The actor or the filter is not of the shape written.
    return undefined;
  }
}

export function createSlackInstallStore(ephemeral: EphemeralStore): SlackInstallStore {
  return {
    async begin(transaction, now) {
      const state = randomBytes(32).toString('base64url');
      const completionKey = randomBytes(32).toString('base64url');
      const record: SlackInstallTransaction = { ...transaction, completionKeyHash: digest(completionKey) };
      const stored = await ephemeral.putIfAbsent({
        namespace: SLACK_INSTALL_NAMESPACE,
        kind: SLACK_INSTALL_KIND,
        id: digest(state),
        parentId: null,
        body: JSON.parse(JSON.stringify(record)) as { readonly [field: string]: AccessJson },
        expiresAt: iso(now + SLACK_INSTALL_TTL_MS),
      });
      if (stored === undefined) throw new Error('an Add to Slack state collided with a live one');
      return { state, completionKey };
    },
    async read(state, now) {
      const record = await ephemeral.get(SLACK_INSTALL_NAMESPACE, SLACK_INSTALL_KIND, digest(state), iso(now));
      if (record === undefined) return undefined;
      const transaction = parseSlackInstallTransaction(record.body as Readonly<Record<string, unknown>>);
      return transaction === undefined ? undefined : { transaction, version: record.version };
    },
    keyMatches(transaction, completionKey) {
      if (!SLACK_INSTALL_TOKEN_PATTERN.test(completionKey)) return false;
      return timingSafeEqual(Buffer.from(digest(completionKey), 'utf8'), Buffer.from(transaction.completionKeyHash, 'utf8'));
    },
    consume: (state, version) => ephemeral.compareAndSet(SLACK_INSTALL_NAMESPACE, SLACK_INSTALL_KIND, digest(state), version, null),
  };
}
