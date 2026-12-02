// Spend-alert channels inside one access transaction, and the sealed half of
// a Slack channel.
//
// A channel is written like a budget: staged by the plan, committed with
// whatever else the plan stages, audited as the mutation's `alert_channel.*`
// event and replicated through the change log. Its shape and how the model
// reads it are in `entities.ts`; these are the writes, held to the same
// parser on the way in, so nothing is stored that the model would drop.
//
// A Slack channel's sealed record (`alert_channel_secret`, under the
// channel's id) is written in the same commit as the channel. It is not in the model, so a
// plan reads it only when its mutation prefetched it
// (`alertChannelSecretRef`); a write over one that was not prefetched would be
// planned as a create and lose its record race. Removing a channel removes
// its sealed record with it.
//
// At most ten channels: each takes one of ten slots as its unique key, so two
// replicas creating the tenth at once collide in the store rather than both
// passing a count.

import { createHash } from 'node:crypto';
import { spendAlertAddressRecipient, type AccessJson, type EntityRef } from '@tokedex/ports';
import { AccessApiError, isEntityId, isRecord } from '../access/contract/index.js';
import {
  ALERT_CHANNEL_KIND,
  ALERT_CHANNEL_SECRET_KIND,
  LIMITS_NAMESPACE,
  LimitsEntityError,
  parseAlertChannelBody,
  serializeAlertChannel,
  type AlertChannel,
  type EmailAlertChannel,
  type SlackAlertChannel,
} from './entities.js';
import type { LimitsTxStaging } from './limits-tx.js';

export const MAX_ALERT_CHANNELS = 10;

/** The refusal of an eleventh channel, wherever it is first noticed. */
export function alertChannelCapReached(): AccessApiError {
  return new AccessApiError('validation_failed', `an install has at most ${MAX_ALERT_CHANNELS} alert channels; remove one first`, { param: 'kind' });
}

/** One sealed value: the envelope, and the random id its AAD binds it under. */
export interface SealedAlertField {
  readonly sealId: string;
  /** A `StoredEnvelope`, opaque here: `access/alerts/channel-secrets.ts` seals and opens it. */
  readonly envelope: { readonly [field: string]: AccessJson };
}

/** A Slack channel's sealed record: its incoming-webhook URL. */
export interface AlertChannelSecrets {
  readonly url: SealedAlertField;
}

const SEAL_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** A sealed value as stored, held to its shape; `param` names it in a refusal. */
export function parseSealedField(raw: unknown, param: string): SealedAlertField {
  const sealId = isRecord(raw) ? raw['sealId'] : undefined;
  const envelope = isRecord(raw) ? raw['envelope'] : undefined;
  if (typeof sealId !== 'string' || !SEAL_ID.test(sealId) || !isRecord(envelope)) throw new LimitsEntityError(param, `${param} is a sealed value`);
  return { sealId, envelope: envelope as SealedAlertField['envelope'] };
}

export function parseAlertChannelSecrets(body: unknown): AlertChannelSecrets {
  if (!isRecord(body)) throw new LimitsEntityError('alert_channel_secret', 'a channel\'s sealed record is an object');
  return { url: parseSealedField(body['url'], 'url') };
}

/** A sealed record as stored: a channel's, or the Slack app's, each field a sealed value. */
export function serializeSealedRecord<T extends { readonly [field in keyof T]: SealedAlertField }>(secrets: T): { readonly [field: string]: AccessJson } {
  return JSON.parse(JSON.stringify(secrets)) as { readonly [field: string]: AccessJson };
}

/** What a mutation prefetches to read or rewrite a channel's sealed record. */
export function alertChannelSecretRef(channelId: string): EntityRef {
  return { namespace: LIMITS_NAMESPACE, kind: ALERT_CHANNEL_SECRET_KIND, id: channelId };
}

/**
 * How a delivery names an address: the SHA-256 of its normalised form. The
 * spend-alert store never holds the address itself.
 */
export function alertAddressRecipient(address: string): string {
  return spendAlertAddressRecipient(createHash('sha256').update(address, 'utf8').digest('hex'));
}

/** A channel as a plan hands it in: the write stamps its times. */
export type AlertChannelDraft = Omit<EmailAlertChannel, 'createdAt' | 'updatedAt'> | Omit<SlackAlertChannel, 'createdAt' | 'updatedAt'>;

export interface AlertChannelOps {
  /** Every channel this build can read, as staged. */
  list(): readonly AlertChannel[];
  get(channelId: string): AlertChannel | undefined;
  /** A Slack channel's sealed record, when the mutation prefetched it; undefined otherwise, or when it cannot be read. */
  secrets(channelId: string): AlertChannelSecrets | undefined;
  /** A Slack channel needs its sealed record; an email channel has none. */
  create(draft: AlertChannelDraft, secrets: AlertChannelSecrets | null): AlertChannel;
  /** The channel keeps its kind and creation time; `secrets` replaces a Slack channel's sealed record. */
  update(draft: AlertChannelDraft, secrets?: AlertChannelSecrets): AlertChannel;
  /** Removes the channel, readable by this build or not, and its sealed record (prefetched). */
  remove(channelId: string): void;
}

function refused(error: unknown): never {
  if (error instanceof LimitsEntityError) throw new AccessApiError('validation_failed', error.message, { param: error.param });
  throw error;
}

const slotKey = (slot: number): string => `slot:${slot}`;

export function createAlertChannelOps(staging: LimitsTxStaging, now: number): AlertChannelOps {
  function stored(channelId: string): AlertChannel | undefined {
    const entity = staging.current(ALERT_CHANNEL_KIND, channelId);
    if (entity === undefined) return undefined;
    try {
      return parseAlertChannelBody(entity.id, entity.body);
    } catch {
      return undefined;
    }
  }

  /** The record a write stages, checked by the parser the model reads with. */
  function checked(channel: AlertChannel): { readonly [field: string]: AccessJson } {
    const body = serializeAlertChannel(channel);
    try {
      parseAlertChannelBody(channel.channelId, body);
    } catch (error) {
      refused(error);
    }
    return body;
  }

  function stageSecrets(channelId: string, secrets: AlertChannelSecrets): void {
    const body = serializeSealedRecord(secrets);
    try {
      parseAlertChannelSecrets(body);
    } catch (error) {
      refused(error);
    }
    staging.put({ namespace: LIMITS_NAMESPACE, kind: ALERT_CHANNEL_SECRET_KIND, id: channelId, uniqueKey: null, parentId: null, status: null, body, deletedAt: null });
  }

  function stageChannel(channel: AlertChannel, uniqueKey: string | null): void {
    staging.put({ namespace: LIMITS_NAMESPACE, kind: ALERT_CHANNEL_KIND, id: channel.channelId, uniqueKey, parentId: null, status: null, body: checked(channel), deletedAt: null });
  }

  function assertSecretsFit(kind: AlertChannel['kind'], secrets: AlertChannelSecrets | null | undefined): void {
    if (kind === 'slack' && secrets === null) throw new Error('a Slack channel is created with its sealed record');
    if (kind === 'email' && secrets !== null && secrets !== undefined) throw new Error('an email channel has no sealed record');
  }

  return {
    list() {
      const channels: AlertChannel[] = [];
      for (const entity of staging.list(ALERT_CHANNEL_KIND)) {
        const channel = stored(entity.id);
        if (channel !== undefined) channels.push(channel);
      }
      return channels.sort((left, right) => (left.channelId < right.channelId ? -1 : left.channelId > right.channelId ? 1 : 0));
    },
    get: (channelId) => stored(channelId),
    secrets(channelId) {
      const entity = staging.current(ALERT_CHANNEL_SECRET_KIND, channelId);
      if (entity === undefined) return undefined;
      try {
        return parseAlertChannelSecrets(entity.body);
      } catch {
        return undefined;
      }
    },
    create(draft, secrets) {
      assertSecretsFit(draft.kind, secrets);
      if (!isEntityId('ach', draft.channelId)) throw new AccessApiError('validation_failed', 'an alert channel id is ach_<ULID>', { param: 'channelId' });
      if (staging.current(ALERT_CHANNEL_KIND, draft.channelId) !== undefined) throw new AccessApiError('unique_conflict', 'that alert channel already exists');
      // Unreadable channels hold their slots too: the cap is on what is stored.
      const taken = new Set(staging.list(ALERT_CHANNEL_KIND).map((entity) => entity.uniqueKey));
      const slot = Array.from({ length: MAX_ALERT_CHANNELS }, (_, index) => index).find((index) => !taken.has(slotKey(index)));
      if (slot === undefined) throw alertChannelCapReached();
      const channel = { ...draft, createdAt: now, updatedAt: now } as AlertChannel;
      stageChannel(channel, slotKey(slot));
      if (secrets !== null) stageSecrets(channel.channelId, secrets);
      return channel;
    },
    update(draft, secrets) {
      assertSecretsFit(draft.kind, secrets);
      const entity = staging.current(ALERT_CHANNEL_KIND, draft.channelId);
      const before = stored(draft.channelId);
      if (entity === undefined || before === undefined) throw new AccessApiError('not_found', `no alert channel ${draft.channelId}`);
      if (before.kind !== draft.kind) throw new AccessApiError('validation_failed', 'a channel\'s kind cannot change; create a new channel instead', { param: 'kind' });
      const channel = { ...draft, createdAt: before.createdAt, updatedAt: now } as AlertChannel;
      stageChannel(channel, entity.uniqueKey);
      if (secrets !== undefined) stageSecrets(channel.channelId, secrets);
      return channel;
    },
    remove(channelId) {
      if (staging.current(ALERT_CHANNEL_KIND, channelId) === undefined) throw new AccessApiError('not_found', `no alert channel ${channelId}`);
      staging.remove(ALERT_CHANNEL_KIND, channelId);
      // Purged only when prefetched (or staged here): the commit removes what its plan read.
      staging.remove(ALERT_CHANNEL_SECRET_KIND, channelId);
    },
  };
}
