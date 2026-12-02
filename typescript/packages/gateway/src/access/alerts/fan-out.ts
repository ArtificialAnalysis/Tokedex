// Who an alert is sent to beyond the inbox, decided when it is raised and
// recorded with it: one delivery per Slack channel, and one per email
// recipient. A channel created later is sent nothing about it.
//
// A channel takes an alert when it is enabled and its filter admits it: about
// a listed workspace (or any, the whole gateway's included, with no list),
// and, for an alert a per-key default raised, only when the channel opts in,
// since one default can raise an alert per key. Its threshold floor is left to
// the store, which applies it to the threshold the alert is finally raised at.
//
// A person is sent an alert only when they are active and may see it
// (`alertVisible`), and only at an address that is a plain mailbox. An
// address a channel lists is sent everything the filter admits, unless a
// person on this gateway holds it: then it is that person, judged as one, so
// an address typed in place of picking someone never reaches past what they
// may see. Only a verified address is held (`addressHolders`): one somebody
// merely typed, accepting an invite that named none, proves nothing about
// the mailbox, and must not quietly narrow what a listed address is sent. A
// person removed from the gateway still holds theirs, and is sent nothing, so
// removing someone never widens what reaches their mailbox. Each address is
// sent one copy of an alert however many channels list it, through whichever
// of them takes the alert at the lowest threshold (and, should that one stop
// taking it before the send, through another that does). No address is
// stored: a delivery names a person by id, an address by its digest. The
// dispatcher judges all of this again before it sends.

import { spendAlertUserRecipient, type SpendAlert, type SpendAlertDeliveryDraft } from '@tokedex/ports';
import type { UserRecord } from '../contract/index.js';
import { normalizeEmail } from '../identity/records.js';
import type { AccessModel } from '../snapshot-builder.js';
import { alertAddressRecipient } from '../../limits/alert-channels.js';
import { isAlertAddress, type AlertChannel, type AlertChannelFilter } from '../../limits/entities.js';
import { alertVisible, readerOfUser } from './visibility.js';

/** Attempts each delivery is allowed: with the backoff, about nine hours of trying. */
export const DELIVERY_MAX_ATTEMPTS = 10;

/** Whether a channel's filter admits an alert, its threshold floor aside. */
export function channelAdmits(filter: AlertChannelFilter, alert: Pick<SpendAlert, 'scope' | 'subject'>): boolean {
  if (!filter.perKeyDefaults && alert.subject.appliesVia === 'default') return false;
  if (filter.workspaceIds === null) return true;
  const workspaceId = alert.subject.workspaceId ?? alert.subject.budgetWorkspaceId;
  return workspaceId !== null && (filter.workspaceIds as readonly string[]).includes(workspaceId);
}

/** A person's address as an alert is sent to it: normalised, and a plain mailbox; null otherwise. */
export function emailAddressOf(user: Pick<UserRecord, 'email'>): string | null {
  let address: string;
  try {
    address = normalizeEmail(user.email);
  } catch {
    return null;
  }
  return isAlertAddress(address) ? address : null;
}

/**
 * Who holds each address a channel may list: the person whose address it is,
 * verified, preferring one still on the gateway to one removed from it (whose
 * address a later invite may reuse). An unverified address is nobody's.
 */
export function addressHolders(users: Iterable<UserRecord>): ReadonlyMap<string, UserRecord> {
  const held = new Map<string, UserRecord>();
  for (const user of users) {
    if (!user.emailVerified) continue;
    const address = emailAddressOf(user);
    if (address === null) continue;
    const earlier = held.get(address);
    if (earlier === undefined || (earlier.status === 'deprovisioned' && user.status !== 'deprovisioned')) held.set(address, user);
  }
  return held;
}

/** Whether a person may be sent an alert: active, and able to see it. */
export function personSees(user: UserRecord, alert: Pick<SpendAlert, 'scope' | 'subject'>, model: AccessModel, now: number): boolean {
  const reader = readerOfUser(user, model, now);
  return reader !== undefined && alertVisible(reader, alert, model, now);
}

export interface FanOutInput {
  readonly alert: Pick<SpendAlert, 'scope' | 'subject'>;
  /** Every channel this build can read, oldest first. */
  readonly channels: readonly AlertChannel[];
  readonly model: AccessModel;
  readonly now: number;
  /** A fresh delivery id (`dlv_…`). */
  readonly newId: () => string;
}

export function deliveryDrafts(input: FanOutInput): readonly SpendAlertDeliveryDraft[] {
  const { alert, model, now } = input;
  const drafts: SpendAlertDeliveryDraft[] = [];
  /** The email delivery each address gets, by address: the one with the lowest threshold floor. */
  const emails = new Map<string, SpendAlertDeliveryDraft>();
  const seen = new Map<string, boolean>();
  const sees = (user: UserRecord): boolean => {
    let held = seen.get(user.id);
    if (held === undefined) {
      held = personSees(user, alert, model, now);
      seen.set(user.id, held);
    }
    return held;
  };
  let holders: ReadonlyMap<string, UserRecord> | undefined;
  const offer = (address: string, draft: SpendAlertDeliveryDraft): void => {
    const held = emails.get(address);
    if (held === undefined || draft.minThreshold < held.minThreshold) emails.set(address, draft);
  };
  for (const channel of input.channels) {
    if (!channel.enabled || !channelAdmits(channel.filter, alert)) continue;
    const base = { channelId: channel.channelId, channelKind: channel.kind, minThreshold: channel.filter.minThreshold, maxAttempts: DELIVERY_MAX_ATTEMPTS };
    if (channel.kind === 'slack') {
      drafts.push({ ...base, deliveryId: input.newId(), recipientKind: 'endpoint', recipient: 'endpoint' });
      continue;
    }
    for (const userId of channel.people) {
      const user = model.identity.users.get(userId);
      const address = user === undefined ? null : emailAddressOf(user);
      if (user === undefined || address === null || !sees(user)) continue;
      offer(address, { ...base, deliveryId: input.newId(), recipientKind: 'user', recipient: spendAlertUserRecipient(userId) });
    }
    for (const address of channel.addresses) {
      holders ??= addressHolders(model.identity.users.values());
      const holder = holders.get(address);
      if (holder !== undefined && !sees(holder)) continue;
      offer(address, { ...base, deliveryId: input.newId(), recipientKind: 'address', recipient: alertAddressRecipient(address) });
    }
  }
  return [...drafts, ...emails.values()];
}
