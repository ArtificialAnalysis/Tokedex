// Sealing spend alerts' secrets: a Slack channel's incoming-webhook URL, and
// the Client Secret of the Slack app channels are added through.
//
// Both are sealed with the gateway's key-encryption key, the one credential
// custody uses, under an AAD that names the purpose, what the value belongs
// to, the field, a random seal id and a version: the version its owner's
// record (in the model, beside the sealed record rather than in it) says the
// value is at. A channel's URL is bound to the channel; the app's secret to
// the connection, a random id made when an app is connected, so a secret
// sealed for an earlier connection does not open under a later one whose
// version starts again at 1. So an envelope opens only as what it was sealed
// for, under its own purpose, and only while it is current: one copied to
// another channel, another purpose or another connection, or an older one
// written back over the sealed record, is refused before the key is ever
// touched. Opening an envelope needs that version from its owner's record,
// never from the envelope.
//
// A key that cannot seal refuses the write with a code that names nothing,
// never falling back to storing the value. The operator's log gets the kind
// and code of each error along the cause, never a message: a key file's
// parser can quote what the file held.

import {
  ENVELOPE_SCHEMA_VERSION,
  deserializeEnvelope,
  openEnvelope,
  sealEnvelope,
  serializeEnvelope,
  type EnvelopeAad,
  type KeyWrapper,
  type StoredEnvelope,
} from '@tokedex/credential-envelope';
import { generateKeyId } from '../../auth/key-id.js';
import { OSS_TENANT_ID } from '../../control-plane/credential-custody.js';
import type { AlertChannelSecrets, SealedAlertField } from '../../limits/alert-channels.js';
import type { AlertSlackApp, SlackAlertChannel } from '../../limits/entities.js';
import { AccessApiError } from '../contract/index.js';

/** The slot every alert channel secret is sealed under: no provider credential's. */
export const ALERT_CHANNEL_PROVIDER_SLOT = 'gateway/spend-alert-channel';
/** The slot the Slack app's Client Secret is sealed under. */
export const ALERT_SLACK_APP_PROVIDER_SLOT = 'gateway/spend-alert-slack-app';

/**
 * What a sealed value belongs to, and the version its owner's record holds it
 * at: a channel's URL, bound to the channel, or the Slack app's Client
 * Secret, bound to the connection.
 */
export type AlertSecretBinding =
  | { readonly kind: 'channel_url'; readonly channelId: string; readonly version: number }
  | { readonly kind: 'slack_app_secret'; readonly connectionId: string; readonly version: number };

export function alertSecretAad(binding: AlertSecretBinding, sealId: string): EnvelopeAad {
  const [providerSlot, credentialBindingId] = binding.kind === 'channel_url'
    ? [ALERT_CHANNEL_PROVIDER_SLOT, `alert_channel/${binding.channelId}/url/${sealId}`]
    : [ALERT_SLACK_APP_PROVIDER_SLOT, `alert_slack_app/${binding.connectionId}/client_secret/${sealId}`];
  return {
    tenantId: OSS_TENANT_ID,
    credentialBindingId,
    providerSlot,
    credentialVersion: binding.version,
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
  };
}

/** The version a Slack channel's sealed URL must carry, read from the channel's record. */
export function alertSecretSlot(channel: Pick<SlackAlertChannel, 'channelId' | 'destinationVersion'>): AlertSecretBinding {
  return { kind: 'channel_url', channelId: channel.channelId, version: channel.destinationVersion };
}

/** The connection and version the Slack app's sealed Client Secret must carry, read from the app's record. */
export function slackAppSecretBinding(app: Pick<AlertSlackApp, 'connectionId' | 'version'>): AlertSecretBinding {
  return { kind: 'slack_app_secret', connectionId: app.connectionId, version: app.version };
}

/**
 * What a log may say of a fault in the key that seals alert secrets: each
 * error's kind and code along its causes, never a message, which can quote
 * what the key's file held.
 */
export function keyFaultName(error: unknown): string {
  const kinds: string[] = [];
  let current = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (!(current instanceof Error)) {
      kinds.push(typeof current);
      break;
    }
    const code = (current as { code?: unknown }).code;
    kinds.push(typeof code === 'string' ? `${current.name} ${code}` : current.name);
    current = (current as { cause?: unknown }).cause;
  }
  return kinds.join(', caused by ');
}

/** Thrown when the key cannot seal; the route answers it as `secret_storage_unavailable`. */
export function secretStorageUnavailable(): AccessApiError {
  return new AccessApiError('secret_storage_unavailable', 'the key that seals alert secrets is unavailable, so nothing was saved');
}

export async function sealAlertField(wrapper: () => KeyWrapper, binding: AlertSecretBinding, plaintext: string, warn: (message: string) => void): Promise<SealedAlertField> {
  const sealId = generateKeyId();
  try {
    const envelope = await sealEnvelope(new TextEncoder().encode(plaintext), alertSecretAad(binding, sealId), wrapper());
    return { sealId, envelope: serializeEnvelope(envelope) as unknown as SealedAlertField['envelope'] };
  } catch (error) {
    warn(`[tokedex] spend alerts: an alert secret could not be sealed, so the change was refused (${keyFaultName(error)}); check the gateway's key custody`);
    throw secretStorageUnavailable();
  }
}

/** The plaintext, or a rejection: a value moved from another owner or purpose, or an older one, does not open. */
export async function openAlertField(wrapper: () => KeyWrapper, binding: AlertSecretBinding, sealed: SealedAlertField): Promise<string> {
  const envelope = deserializeEnvelope(sealed.envelope as unknown as StoredEnvelope);
  return new TextDecoder().decode(await openEnvelope(envelope, alertSecretAad(binding, sealed.sealId), wrapper()));
}

/** A Slack channel's URL, opened for one send at the version the channel holds it at; rejects when the key cannot open it. */
export function openSlackUrl(wrapper: () => KeyWrapper, channel: SlackAlertChannel, secrets: AlertChannelSecrets): Promise<string> {
  return openAlertField(wrapper, alertSecretSlot(channel), secrets.url);
}
